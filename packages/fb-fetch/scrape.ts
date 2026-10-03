import type { BrowserContext, Page } from "playwright";
import {
  canonicalEventId,
  eventsUrl,
  expandEventDates,
  feedUrl,
  isEventCancelled,
  parseEventPage,
  type EventStub,
} from "../fb-parser/index.js";
import type { AppEvent, SourceType } from "../../src/models.js";
import {
  closeQuietly,
  isBrowserGone,
  isLoggedOutHtml,
  jitter,
  logStep,
  openSession,
  sourceTag,
  type BrowserSession,
} from "./browser.js";

/**
 * Given a channel (Facebook group / page / profile), fetch its events: crawl
 * the source for event links, then visit each event page for full detail.
 * Playwright-based — driven from a caller-supplied logged-in browser context.
 */

/** Strip Facebook's title chrome down to the bare group/page/profile name. */
function cleanSourceName(raw: string): string | null {
  if (!raw) return null;
  let s = raw.trim();
  s = s.replace(/^\(\d+\+?\)\s*/, ""); // unread-count prefix, e.g. "(20+) "
  s = s.replace(/\s*[|\-–—]\s*Facebook\s*$/i, ""); // " | Facebook" / " - Facebook"
  s = s.replace(/\s*\|\s*Grupy.*$/i, ""); // " | Grupy na Facebooku"
  s = s.trim();
  if (!s || /^facebook$/i.test(s) || /log in|zaloguj/i.test(s)) return null;
  return s.slice(0, 120);
}

/**
 * Resolve the human name of a group/page/profile from its URL by loading the
 * page in a logged-in session and reading its og:title (falling back to the
 * document title). Best-effort: returns null on any failure or a generic title,
 * so the caller can fall back to a URL-derived label. Opens and closes its own
 * short-lived session, so it's safe to call independently of a scrape run.
 */
export async function resolveSourceName(
  url: string,
  open: () => Promise<BrowserSession> = () => openSession(),
): Promise<string | null> {
  const session = await open();
  try {
    const page = await session.context.newPage();
    try {
      // og:title sits in <head>, so read it as soon as navigation commits — some
      // group pages never reach a quiet "load", which would otherwise time out.
      await page
        .goto(url, { waitUntil: "commit", timeout: 25000 })
        .catch(() => {}); // tolerate a slow/never-finishing load; read what rendered
      await page.waitForTimeout(2500);
      const { og, title } = await page
        .evaluate(() => ({
          og:
            document
              .querySelector('meta[property="og:title"]')
              ?.getAttribute("content") || "",
          title: document.title || "",
        }))
        .catch(() => ({ og: "", title: "" }));
      return cleanSourceName(og) || cleanSourceName(title);
    } finally {
      await page.close();
    }
  } finally {
    await session.close();
  }
}

// ── Result type ─────────────────────────────────────────────────────────────

export interface SourceResult {
  source: string;
  sourceType: SourceType;
  /**
   * Upcoming events parsed this run. Streamed to the caller's sink via the
   * `onEvent` callback the instant each is parsed (so they're persisted even if
   * this source aborts mid-loop); also returned here for per-source reporting.
   */
  events: AppEvent[];
  /**
   * fbids of events fetched this run that turned out to be already over.
   * Streamed to the caller's sink via the `onPast` callback the instant each is
   * spotted (so they're persisted even if this source aborts mid-loop); also
   * returned here for per-source reporting.
   */
  pastIds: string[];
  /**
   * fbids of events fetched this run that Facebook has marked cancelled.
   * Streamed via the `onCancelled` callback as each is spotted; kept out of
   * {@link events} so a cancelled date is never stored.
   */
  cancelledIds: string[];
  errors: string[];
  /**
   * True when the source clearly listed events (≥3 links) but none of the
   * event pages yielded a usable start time — the signature of Facebook
   * throttling the per-event detail fetches. The caller uses this to back off.
   */
  throttled: boolean;
  /**
   * True when the source's page was rendered for a logged-out visitor. Only
   * meaningful when the caller injected auth cookies — then it means the
   * session died, and a private group's empty result is not "no events".
   */
  loggedOut?: boolean;
}

/**
 * Extract unique Facebook event IDs from a page: navigate, scroll to trigger
 * lazy-loading, then scan the raw HTML (which catches event links embedded in
 * post bodies / JSON, not just rendered <a> anchors). `maxScrolls` bounds how
 * far we page through the feed. `label` tags progress logs. Returns id→name
 * stubs (name is best-effort).
 */
async function collectEventIds(
  page: Page,
  url: string,
  maxScrolls: number,
  label: string,
  upcomingOnly = false,
): Promise<Map<string, EventStub>> {
  logStep(label, `loading ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2000);

  // The events tab renders an "Upcoming events" section followed by a
  // "Past events" one. We only want the former. FB loads all upcoming cards
  // before the "Past events" heading appears, so finding that heading both
  // (a) lets us stop scrolling early and (b) marks the cut-off for collection.
  // Matches FB's English + Polish labels; tolerant since failing to find it
  // just falls back to the old collect-everything behavior (the downstream
  // date filter still drops past events from the output either way).
  const reachedPastHeading = () =>
    page.evaluate(() => {
      const isPast = (t: string) =>
        t.length > 0 &&
        t.length <= 40 &&
        (t.startsWith("past event") ||
          t.includes("minione") ||
          t.includes("przeszło"));
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,span,div"),
      )) {
        if (isPast((el.textContent || "").trim().toLowerCase())) return true;
      }
      return false;
    });

  const countLinks = () =>
    page.evaluate(
      () =>
        (document.documentElement.innerHTML.match(/\/events\/\d{6,}/g) || [])
          .length,
    );

  /**
   * Some events tabs paginate behind a "See more" button instead of (or as
   * well as) infinite scroll — without clicking it we only ever see the first
   * batch. Click any such leaf control; returns how many were clicked. Matches
   * FB's localized labels.
   */
  const clickSeeMore = () =>
    page.evaluate(() => {
      const labels = ["see more", "zobacz więcej"];
      let clicked = 0;
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>("span, div"),
      )) {
        if (el.children.length > 0) continue; // leaf nodes only
        const t = (el.textContent || "").trim().toLowerCase();
        if (labels.includes(t)) {
          const target = (el.closest('[role="button"]') as HTMLElement) ?? el;
          target.scrollIntoView();
          target.click();
          clicked++;
        }
      }
      return clicked;
    });

  // Scroll AND click "See more" until the link count stabilizes or we hit the
  // cap. Both matter: the feed lazy-loads on scroll, while some events tabs gate
  // further results behind the button.
  let stable = 0;
  let last = 0;
  let i = 0;
  for (; i < maxScrolls && stable < 5; i++) {
    await page.mouse.wheel(0, 5000);
    await page.waitForTimeout(800);
    const clicked = await clickSeeMore();
    if (clicked) await page.waitForTimeout(1500);
    const count = await countLinks();
    // On the events tab, once the "Past events" heading is in the DOM, every
    // upcoming card above it has loaded — stop here so we never page into past.
    if (upcomingOnly && (await reachedPastHeading())) {
      logStep(label, `reached "Past events" heading — stopping scroll`);
      break;
    }
    if (count === last && clicked === 0) stable++;
    else {
      stable = 0;
      last = count;
    }
    // Heartbeat every few scrolls so a long scroll loop doesn't look frozen.
    if ((i + 1) % 5 === 0)
      logStep(label, `scrolling… (${i + 1}/${maxScrolls}, ${count} link(s))`);
  }
  logStep(label, `done scrolling after ${i} scroll(s), ${last} link(s)`);

  return page.evaluate((upcomingOnly) => {
    const out = new Map<string, { id: string; url: string; name: string }>();

    // When restricting to upcoming events, find the "Past events" heading and
    // treat it as a hard boundary: only DOM content that precedes it counts.
    let boundary: HTMLElement | null = null;
    if (upcomingOnly) {
      const isPast = (t: string) =>
        t.length > 0 &&
        t.length <= 40 &&
        (t.startsWith("past event") ||
          t.includes("minione") ||
          t.includes("przeszło"));
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,span,div"),
      )) {
        if (isPast((el.textContent || "").trim().toLowerCase())) {
          boundary = el;
          break;
        }
      }
    }
    const precedesBoundary = (node: Node) =>
      !boundary ||
      (boundary.compareDocumentPosition(node) &
        Node.DOCUMENT_POSITION_PRECEDING) !==
        0;

    // Friendly names from rendered anchors, keyed by id.
    const names = new Map<string, string>();
    for (const a of Array.from(
      document.querySelectorAll<HTMLAnchorElement>('a[href*="/events/"]'),
    )) {
      if (!precedesBoundary(a)) continue;
      const m = a.href.match(/\/events\/(\d{6,})/);
      const text = (a.textContent || "").trim();
      if (m && text && !names.has(m[1])) names.set(m[1], text);
    }
    // All ids from the raw HTML (superset of the anchors above) — scoped to the
    // content before the boundary so embedded/JSON links from the past section
    // don't leak in.
    let html: string;
    if (boundary) {
      const range = document.createRange();
      range.setStart(document.body || document.documentElement, 0);
      range.setEndBefore(boundary);
      const holder = document.createElement("div");
      holder.appendChild(range.cloneContents());
      html = holder.innerHTML;
    } else {
      html = document.documentElement.innerHTML;
    }
    const re = /\/events\/(\d{6,})/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const id = m[1];
      if (!out.has(id)) {
        out.set(id, {
          id,
          url: `https://www.facebook.com/events/${id}/`,
          name: names.get(id) || "",
        });
      }
    }
    return Array.from(out.values());
  }, upcomingOnly).then((arr) => new Map(arr.map((s) => [s.id, s])));
}

/**
 * Scrape one source (group / page / profile) using the shared browser context:
 * open the events tab, scroll to load cards, collect event links, then visit
 * each event for full detail. Failures are collected, not thrown.
 */
export async function scrapeSource(
  context: BrowserContext,
  source: string,
  sourceType: SourceType,
  nowTs: number,
  knownIds: Set<string> = new Set(),
  refetchIds: Set<string> = new Set(),
  onPast: (id: string) => void = () => {},
  onEvent: (ev: AppEvent) => void = () => {},
  onCancelled: (id: string) => void = () => {},
): Promise<SourceResult> {
  const errors: string[] = [];
  const events: AppEvent[] = [];
  const pastIds: string[] = [];
  const cancelledIds: string[] = [];
  const tag = sourceTag(source);
  const page = await context.newPage();

  logStep(tag, `▸ start (${sourceType})`);
  try {
    // Collect event links from BOTH the events tab AND the main feed/posts.
    // Aggregator groups post event links in the feed rather than (or as well
    // as) hosting them on the events tab, and some groups have an empty events
    // tab entirely — so the feed is often the richer source. Merge the two,
    // preferring whichever yields a friendly name.
    const stubMap = new Map<string, EventStub>();
    const merge = (m: Map<string, EventStub>) => {
      for (const [id, stub] of m) {
        const prev = stubMap.get(id);
        if (!prev) stubMap.set(id, stub);
        else if (!prev.name && stub.name) stubMap.set(id, stub);
      }
    };

    try {
      // Events tab can paginate behind many "See more" clicks (100+ events in
      // big aggregator groups), so allow plenty of pages.
      merge(
        await collectEventIds(page, eventsUrl(source), 40, `${tag} tab`, true),
      );
    } catch (err) {
      if (isBrowserGone(err)) throw err;
      errors.push(`events-tab: ${(err as Error).message}`);
    }
    const tabCount = stubMap.size;

    // A logged-out render means the session died (or was never valid): a
    // private group shows only its About page, so scrolling the feed would
    // just burn two minutes on nothing. Report it and let the caller decide.
    if (isLoggedOutHtml(await page.content().catch(() => ""))) {
      logStep(tag, "page rendered logged out");
      errors.push("page rendered logged out (Facebook session not active)");
      return {
        source, sourceType, events, pastIds, cancelledIds, errors,
        throttled: false, loggedOut: true,
      };
    }

    try {
      merge(await collectEventIds(page, feedUrl(source), 30, `${tag} feed`));
    } catch (err) {
      if (isBrowserGone(err)) throw err;
      errors.push(`feed: ${(err as Error).message}`);
    }
    const feedOnly = stubMap.size - tabCount;

    const stubs = [...stubMap.values()];
    if (stubs.length === 0) {
      errors.push("no event links found (group may have none, or markup changed)");
    } else {
      errors.push(`found ${stubs.length} event link(s) (tab:${tabCount} +feed:${feedOnly})`);
    }

    // Skip events already stored — we have their details, so there's no need
    // to re-visit the (expensive, throttle-prone) detail page. Fetch every
    // genuinely new event (no per-source cap). Exception: a known event flagged
    // for re-fetch (its stored date just passed, yet it's still listed here) is
    // a reschedule suspect — re-visit it so a pushed-back date gets picked up.
    const refetch = stubs.filter((s) => knownIds.has(s.id) && refetchIds.has(s.id));
    const knownCount = stubs.filter(
      (s) => knownIds.has(s.id) && !refetchIds.has(s.id),
    ).length;
    if (knownCount > 0) errors.push(`${knownCount} already known (skipped)`);
    if (refetch.length > 0)
      errors.push(`${refetch.length} re-fetched (stored date passed, still listed)`);
    const fresh = stubs.filter((s) => !knownIds.has(s.id) || refetchIds.has(s.id));
    logStep(
      tag,
      `${stubs.length} link(s) found, ${knownCount} known → fetching ${fresh.length} new/refetch event(s)`,
    );

    let consecutiveFails = 0;
    let parsed = 0;
    for (const [idx, stub] of fresh.entries()) {
      await jitter();
      logStep(tag, `fetching event ${idx + 1}/${fresh.length} (${stub.id})…`);
      try {
        await page.goto(stub.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        const html = await page.content();
        const docTitle = await page.title();
        // Key the event by the id Facebook actually served, not the one we
        // asked for: a listing often links a recurring series by its ROOT id,
        // which redirects to the next occurrence. Storing that under the root
        // would create a duplicate row whose date drifts as the series advances.
        const canonicalId = canonicalEventId(page.url()) ?? stub.id;
        const cancelled = isEventCancelled(html);
        const ev = parseEventPage(
          html,
          docTitle,
          canonicalId === stub.id
            ? stub
            : { ...stub, id: canonicalId, url: `https://www.facebook.com/events/${canonicalId}/` },
          source,
          sourceType,
          nowTs,
        );
        if (ev) {
          parsed++;
          consecutiveFails = 0;
          // A multi-date event yields one row per date (each its own fbid);
          // ordinary events yield just themselves.
          const occurrences = expandEventDates(ev, html);
          if (occurrences.length > 1)
            logStep(tag, `  ↳ "${ev.title}" has ${occurrences.length} dates`);
          for (const occ of occurrences) {
            // Skip dates that have already ended (use end time when known,
            // otherwise the start time) — we only surface upcoming events.
            // Remember the id so the next run won't re-fetch this detail page.
            // Cancellation is known only for the date Facebook actually
            // served, so it's applied to that occurrence and no other.
            if (cancelled && occ.fbid === ev.fbid) {
              errors.push(`event(${occ.fbid}): cancelled, skipped`);
              cancelledIds.push(occ.fbid);
              onCancelled(occ.fbid); // stream to the shared sink right away
              logStep(tag, `  ↳ "${occ.title}" is cancelled, skipped`);
            } else if ((occ.endTs ?? occ.startTs) < nowTs) {
              errors.push(`event(${occ.fbid}): in the past, skipped`);
              pastIds.push(occ.fbid);
              onPast(occ.fbid); // stream to the shared sink right away
              logStep(tag, `  ↳ "${occ.title}" is in the past, skipped`);
            } else {
              events.push(occ);
              onEvent(occ); // stream to the shared sink right away
              logStep(tag, `  ↳ "${occ.title}" ✓`);
            }
          }
        } else {
          errors.push(`event(${stub.id}): no start time found`);
          consecutiveFails++;
          logStep(tag, `  ↳ no start time found`);
        }
      } catch (err) {
        if (isBrowserGone(err)) throw err;
        errors.push(`event(${stub.id}): ${(err as Error).message}`);
        consecutiveFails++;
        logStep(tag, `  ↳ error: ${(err as Error).message}`);
      }
      // Bail out of this source once it's clearly being throttled — no point
      // visiting more event pages that will all come back stripped.
      if (consecutiveFails >= 5) {
        errors.push("aborting source after 5 consecutive failures (throttled?)");
        logStep(tag, "aborting after 5 consecutive failures (throttled?)");
        break;
      }
    }
    logStep(
      tag,
      `▪ done: ${events.length} new, ${pastIds.length} past` +
        (cancelledIds.length > 0 ? `, ${cancelledIds.length} cancelled` : ""),
    );

    // Throttle signal: we tried to fetch new events but every one came back
    // unparseable. Gauge on parse success, not kept events, so a source whose
    // events are all in the past (parsed fine, just filtered) isn't misread as
    // throttled. An all-known source (no fresh events) reads as done, not throttled.
    const throttled = fresh.length >= 3 && parsed === 0;
    return { source, sourceType, events, pastIds, cancelledIds, errors, throttled };
  } catch (err) {
    // A dead browser is the caller's problem, not this source's: nothing we
    // report about this source would be true, and every later source would fail
    // the same way. Throw so the client can restart the browser and retry.
    // Whatever we already streamed via onEvent/onPast is safely persisted.
    if (isBrowserGone(err)) throw err;
    errors.push(`load: ${(err as Error).message}`);
    return { source, sourceType, events, pastIds, cancelledIds, errors, throttled: false };
  } finally {
    await closeQuietly(page);
  }
}
