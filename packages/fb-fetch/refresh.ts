import type { BrowserContext } from "playwright";
import {
  canonicalEventId,
  expandEventDates,
  isEventCancelled,
  parseEventPage,
} from "../fb-parser/index.js";
import type { AppEvent, SourceType } from "../../src/models.js";
import { closeQuietly, isBrowserGone } from "./browser.js";

/**
 * Re-visit one already-known event's page to see whether Facebook's view of it
 * has changed (moved date, deleted, cancelled, newly-added date on a recurring
 * series). Playwright-based — driven from a caller-supplied browser context.
 */

/** Enough of a stored event to re-visit its page and re-file the result. */
export interface StoredEventRef {
  fbid: string;
  title: string;
  startTs: number;
  source: string;
  sourceType: SourceType;
}

/** What re-visiting a stored event's page told us about it. */
export type RefreshStatus =
  /** The page loaded and this id is still its own event. */
  | "ok"
  /** Facebook resolved this id to a different one — it's a series root/alias. */
  | "alias"
  /** No event on the page: it has been deleted (or we're being throttled). */
  | "gone"
  /** The page is intact but Facebook has marked this date cancelled. */
  | "cancelled"
  /** The fetch itself failed; tells us nothing about the event. */
  | "error";

export interface RefreshResult {
  /** The id we asked for — the stored row this verdict is about. */
  fbid: string;
  status: RefreshStatus;
  /** For "alias": the id Facebook served instead. */
  canonicalId?: string;
  /**
   * The occurrence the page belongs to, when Facebook has marked it cancelled.
   * Equals {@link fbid} for a "cancelled" verdict; on an "alias" verdict it's
   * the canonical id we were redirected to — the series root is fine, but the
   * date it resolves to is off. Either way this id must be removed and never
   * re-stored, and it's kept out of {@link events} here.
   */
  cancelledId?: string;
  /**
   * EVERY occurrence read off the page (canonical event + its siblings),
   * upcoming and past alike. Past ones are included so a caller holding a row
   * whose date moved backwards can still correct it; use {@link pastIds} to
   * tell them apart rather than storing the lot blindly.
   */
  events: AppEvent[];
  /** Which of {@link events} are already over. */
  pastIds: string[];
  message?: string;
}

/**
 * Re-visit ONE stored event's page and report what Facebook says about it now.
 *
 * This exists because the ordinary crawl deliberately never re-opens an event
 * it already has (see `knownIds` in {@link import("./scrape.js").scrapeSource})
 * — which means a date change, a deleted occurrence, or a newly-added date on
 * a recurring series can never reach us. Going straight to `/events/<id>/`
 * also makes the check independent of whether the source still lists the
 * event, which a rescheduled or newly-added occurrence often isn't.
 *
 * Every occurrence on the page is returned, not just the one asked for: the
 * sibling array is the ONLY place new dates of a recurring series surface, so
 * harvesting it here is what keeps a series from freezing on the dates it had
 * the day we first saw it.
 *
 * On "gone" the caller must not delete on this verdict alone — a throttled page
 * is stripped the same way a deleted one is.
 */
export async function refreshEvent(
  context: BrowserContext,
  ref: StoredEventRef,
  nowTs: number,
): Promise<RefreshResult> {
  const page = await context.newPage();
  const base = (): Pick<RefreshResult, "fbid" | "events" | "pastIds"> => ({
    fbid: ref.fbid,
    events: [],
    pastIds: [],
  });
  try {
    await page.goto(`https://www.facebook.com/events/${ref.fbid}/`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await page.waitForTimeout(1500);
    const html = await page.content();
    const docTitle = await page.title();
    const canonicalId = canonicalEventId(page.url()) ?? ref.fbid;

    const ev = parseEventPage(
      html,
      docTitle,
      {
        id: canonicalId,
        url: `https://www.facebook.com/events/${canonicalId}/`,
        name: ref.title,
      },
      ref.source,
      ref.sourceType,
      nowTs,
    );
    if (!ev) {
      // Distinguish "deleted" from "we got stonewalled". A live event page
      // always carries the Event node in its embedded JSON even when Facebook
      // renders a logged-out shell around it; a deleted id serves a bare login
      // wall with no event data at all. Throttling looks like the latter too,
      // which is why "gone" needs corroboration before anything is removed.
      const looksDeleted = !/"__typename":"Event"/.test(html);
      return {
        ...base(),
        status: looksDeleted ? "gone" : "error",
        message: looksDeleted
          ? "no event data on page (deleted, or throttled)"
          : "event page present but no start time parsed",
      };
    }

    // One entry per date: the canonical occurrence plus every sibling. Past
    // dates are kept in `events` (flagged via pastIds) so the caller can
    // correct a stored row whose date moved into the past.
    const events = expandEventDates(ev, html);
    const pastIds = events
      .filter((occ) => (occ.endTs ?? occ.startTs) < nowTs)
      .map((occ) => occ.fbid);

    // A cancelled date is withheld from `events` whichever id led us here, so
    // the caller's sink can't re-store the row that's about to be dropped —
    // including when we arrived via a series root, whose own verdict is
    // "alias" but whose page is the cancelled occurrence.
    const cancelled = isEventCancelled(html);
    const kept = cancelled ? events.filter((occ) => occ.fbid !== canonicalId) : events;
    const keptPast = cancelled ? pastIds.filter((id) => id !== canonicalId) : pastIds;
    if (cancelled && canonicalId === ref.fbid) {
      return {
        fbid: ref.fbid,
        status: "cancelled",
        cancelledId: canonicalId,
        events: kept,
        pastIds: keptPast,
        message: "Facebook has marked this event cancelled",
      };
    }
    return {
      fbid: ref.fbid,
      status: canonicalId === ref.fbid ? "ok" : "alias",
      canonicalId: canonicalId === ref.fbid ? undefined : canonicalId,
      cancelledId: cancelled ? canonicalId : undefined,
      events: kept,
      pastIds: keptPast,
    };
  } catch (err) {
    // As in scrapeSource: a dead browser says nothing about this event, so let
    // it out rather than recording a bogus "error" verdict against the row.
    if (isBrowserGone(err)) throw err;
    return { ...base(), status: "error", message: (err as Error).message };
  } finally {
    await closeQuietly(page);
  }
}
