import { extractCity } from "../../src/city.js";
import type { AppEvent, Organizer, SourceType } from "../../src/models.js";
import {
  balancedSlice,
  firstNumber,
  firstString,
  isTinyThumb,
  metaContent,
  topLevelObjects,
  urlForId,
} from "./html.js";

/**
 * Pure Facebook-page parsing: HTML/JSON in, structured data out. No I/O, no
 * Playwright, no network — everything here operates on a page's already-
 * fetched HTML string.
 */

export interface EventStub {
  id: string;
  url: string;
  name: string;
}

/**
 * Parse the event's host(s) — its organizers — from the page HTML.
 *
 * Facebook's authoritative, COMPLETE host list lives in the
 * `event_hosts_that_can_view_guestlist` array: the creator plus every co-host,
 * each as an object carrying `__typename` (User / Page / Group), `id`, `name`
 * and `url`. Organizers are NOT only people — Pages and Groups host events too,
 * so we keep every entry regardless of type (a Group co-host's `/groups/…` URL
 * is its real link, not something to strip).
 *
 * Two things make this fiddly, both learned from real pages:
 *  - Host objects embed `"__isProfile":"User"` and nested objects
 *    (profile_picture, …), and fields aren't in a fixed order — so we slice the
 *    array brace-aware and read each object's fields individually rather than
 *    matching one rigid shape.
 *  - The exact same `{"__typename":"User",…}` shape is used all over the page
 *    for ATTENDEES / connected users. Scoping strictly to the hosts array is
 *    what keeps guests from being mistaken for organizers.
 *
 * `event_creator` is used only as a fallback when the array is absent. Deduped
 * by id, array order preserved (creator first).
 */
export function parseOrganizers(html: string): Organizer[] {
  const out = new Map<string, Organizer>();

  const marker = '"event_hosts_that_can_view_guestlist":[';
  const at = html.indexOf(marker);
  if (at !== -1) {
    const arr = balancedSlice(html, at + marker.length - 1); // at the '['
    if (arr) {
      for (const obj of topLevelObjects(arr.slice(1, -1))) {
        const id = firstString(obj, /"id":"(\d+)"/);
        const name = firstString(obj, /"name":"((?:[^"\\]|\\.)*)"/);
        if (!id || !name || out.has(id)) continue;
        const url = firstString(obj, /"url":"((?:[^"\\]|\\.)*)"/);
        out.set(id, {
          id,
          name,
          url: url && /^https?:\/\//.test(url) ? url : null,
        });
      }
    }
  }

  // Fallback: no host array on the page — take the single event_creator.
  if (out.size === 0) {
    const creatorId = firstString(html, /"event_creator":\{[^{}]*?"id":"(\d+)"/);
    const creatorName = firstString(
      html,
      /"event_creator":\{(?:[^{}]|\{[^{}]*\})*?"name":"((?:[^"\\]|\\.)*)"/,
    );
    if (creatorId && creatorName) {
      out.set(creatorId, {
        id: creatorId,
        name: creatorName,
        url: urlForId(html, creatorId),
      });
    }
  }

  return [...out.values()];
}

/**
 * Pull event fields out of a rendered event page's HTML. The start timestamp is
 * mandatory (an event with no time can't be placed on a calendar) — returns
 * null when it can't be found.
 */
export function parseEventPage(
  html: string,
  docTitle: string,
  stub: EventStub,
  source: string,
  sourceType: SourceType,
  nowTs: number,
): AppEvent | null {
  const startTs = firstNumber(html, /"start_timestamp":(\d+)/);
  if (!startTs) return null;

  const endTs = firstNumber(html, /"end_timestamp":(\d+)/);

  // On an event page the document <title> is the event name (og:title is often
  // empty); fall back to og:title, then the list-stub text. FB prepends an
  // unread-notification badge like "(6) " (or an interested/going count like
  // "(20+) ") and appends " | Facebook" — strip both.
  let title = (docTitle || metaContent(html, "og:title") || stub.name || "")
    .replace(/\s*\|\s*Facebook\s*$/i, "")
    .replace(/^\(\d+\+?\)\s*/, "")
    .trim();
  if (!title || title.toLowerCase() === "facebook") {
    title = (stub.name || "(untitled event)").replace(/^\(\d+\+?\)\s*/, "");
  }

  // FB serves a JS shell with NO og:* meta tags, so read the embedded JSON.
  // Cover lives under cover_photo.photo.viewer_image (triple-nested), so match
  // the innermost object directly rather than trying to balance braces:
  // "viewer_image":{"height":..,"width":..,"uri":".."}. Fall back to a plain
  // "image":{"uri":..} and finally og:image. Take the first candidate that
  // isn't a tiny thumbnail — an event without a real cover otherwise picks up a
  // 118×118 avatar/related-event thumb, which is how many events end up sharing
  // the same wrong picture.
  const cover =
    [
      firstString(html, /"viewer_image":\{[^{}]*?"uri":"((?:[^"\\]|\\.)*)"/),
      firstString(html, /"image":\{"uri":"((?:[^"\\]|\\.)*)"/),
      metaContent(html, "og:image"),
    ].find((u): u is string => !!u && !isTinyThumb(u)) ?? null;

  // Description lives in event_description.text (may contain \n escapes).
  const description =
    firstString(html, /"event_description":\{"text":"((?:[^"\\]|\\.)*)"/) ??
    metaContent(html, "og:description");

  // Location: try a few embedded-JSON shapes, newest first; default null.
  const location =
    firstString(html, /"one_line_address":"((?:[^"\\]|\\.)*)"/) ??
    firstString(
      html,
      /"event_place":\{(?:[^{}]|\{[^{}]*\})*?"name":"((?:[^"\\]|\\.)*)"/,
    ) ??
    firstString(html, /"contextual_name":"((?:[^"\\]|\\.)*)"/);

  // Place coordinates: the full event_place copy carries
  // "location":{"latitude":..,"longitude":..} among its top-level fields (the
  // slim copy has none). [^{}] keeps the match inside that one object. Free-
  // form places ("Jezioro Strzeszyńskie") have them too — that's what lets the
  // city filter place them by distance when the name says nothing.
  const coords = html.match(
    /"event_place":\{[^{}]*?"location":\{"latitude":(-?\d+(?:\.\d+)?),"longitude":(-?\d+(?:\.\d+)?)\}/,
  );

  const timezone = firstString(html, /"tz_display_name":"((?:[^"\\]|\\.)*)"/);

  // Attendance: prefer the combined connected-users count, then going, then
  // interested. FB exposes these as "event_connected_users":{"count":N},
  // "going_count":N and "interested_users_count":N.
  const attendees =
    firstNumber(html, /"event_connected_users":\{"count":(\d+)/) ??
    firstNumber(html, /"going_count":(\d+)/) ??
    firstNumber(html, /"interested_users_count":(\d+)/);

  return {
    fbid: stub.id,
    title,
    startTs,
    endTs: endTs ?? null,
    timezone: timezone ?? null,
    location: location ?? null,
    city: extractCity(location),
    lat: coords ? Number(coords[1]) : null,
    lng: coords ? Number(coords[2]) : null,
    description: description ?? null,
    url: stub.url,
    coverUrl: cover ?? null,
    source,
    sourceType,
    attendees: attendees ?? null,
    scrapedAt: nowTs,
    // Tags are materialized from the source's defaults after persistence, not
    // parsed off the detail page.
    tags: [],
    organizers: parseOrganizers(html),
  };
}

/**
 * Whether the event page currently open is for a CANCELLED event.
 *
 * Facebook keeps a cancelled event's page fully intact — title, date, location
 * and cover all still parse — and marks it only with `"is_canceled":true` in the
 * embedded JSON (plus a visible "This event was canceled." notice). So nothing
 * else in {@link parseEventPage} can tell the two apart: without this check a
 * cancelled event looks exactly like a live one and sits in the calendar until
 * its date passes.
 *
 * The JSON key is Facebook's own, not UI copy, so this doesn't depend on the
 * account's interface language — the Polish session that prompted this still
 * served the English key (and, oddly, an English notice).
 *
 * The flag describes ONLY the occurrence whose page was served: the
 * `comet_neighboring_siblings` entries carry `is_past` but no cancellation
 * state, so one cancelled date of a recurring series says nothing about its
 * other dates. Callers must apply it to the canonical id alone.
 */
export function isEventCancelled(html: string): boolean {
  return /"is_canceled":\s*true/.test(html);
}

// ── Multi-date events ────────────────────────────────────────────────────────

/** One date of a multi-date event: its own FB event id, url and timestamps. */
export interface Occurrence {
  id: string;
  startTs: number;
  endTs: number | null;
  url: string;
}

/**
 * Facebook "multiple dates" events expose every date as a sibling event under
 * `comet_neighboring_siblings`: an array of nodes, each its own event with its
 * own `id` and `start_timestamp` (+ optional `end_timestamp`). Parse them so
 * the scraper can store one row per date instead of just the date you happen to
 * land on. The array normally includes the event being viewed; the caller
 * dedupes by id. Ordinary single-date events have no such array → returns [].
 */
export function parseOccurrences(html: string): Occurrence[] {
  const marker = '"comet_neighboring_siblings":[';
  const at = html.indexOf(marker);
  if (at === -1) return [];
  const arr = balancedSlice(html, at + marker.length - 1); // at the '['
  if (!arr) return [];
  const out: Occurrence[] = [];
  const seen = new Set<string>();
  for (const obj of topLevelObjects(arr.slice(1, -1))) {
    const id = firstString(obj, /"id":"(\d+)"/);
    const startTs = firstNumber(obj, /"start_timestamp":(\d+)/);
    if (!id || !startTs || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      startTs,
      endTs: firstNumber(obj, /"end_timestamp":(\d+)/),
      url: `https://www.facebook.com/events/${id}/`,
    });
  }
  return out;
}

/**
 * The event id Facebook actually served, read off the URL we ended up on.
 *
 * A recurring series has a ROOT id plus one id per occurrence, and
 * `/events/<root>/` redirects to `/events/<root>/<next-occurrence>/` — so the
 * id we asked for is not always the id we got. Taking the LAST numeric path
 * segment yields the occurrence in that two-segment form and the plain id for
 * an ordinary event. Returns null if the URL has no event id at all.
 *
 * Getting this right matters: storing a row under the root id gives it a date
 * that silently changes whenever the series' next occurrence does, which both
 * duplicates the real occurrence row and leaves a stale date behind when that
 * occurrence passes.
 */
export function canonicalEventId(finalUrl: string): string | null {
  const m = finalUrl.match(/\/events\/(\d{6,})(?:\/(\d{6,}))?/);
  if (!m) return null;
  return m[2] ?? m[1];
}

/**
 * Expand a parsed event into one {@link AppEvent} per date. A multi-date event
 * shares all its details (title, location, cover, organizers…) across dates and
 * differs only in id/url/timestamps, so we clone the primary event and override
 * those per occurrence. Single-date events (no siblings) return just `[primary]`.
 * The primary is always kept (keyed by its own id) even if FB omits it from the
 * sibling array — callers must therefore hand us a primary keyed by its
 * {@link canonicalEventId}, never by a series root.
 */
export function expandEventDates(primary: AppEvent, html: string): AppEvent[] {
  const occ = parseOccurrences(html);
  if (occ.length === 0) return [primary];
  const byId = new Map<string, AppEvent>([[primary.fbid, primary]]);
  for (const o of occ) {
    byId.set(o.id, {
      ...primary,
      fbid: o.id,
      startTs: o.startTs,
      endTs: o.endTs,
      url: o.url,
    });
  }
  return [...byId.values()];
}

// ── Source URLs ─────────────────────────────────────────────────────────────

/** Normalize a source URL to its events tab. */
export function eventsUrl(source: string): string {
  const base = source.replace(/\/+$/, "");
  return /\/events$/.test(base) ? base : `${base}/events`;
}

/** The source's main feed (posts) — strip a trailing /events if present. */
export function feedUrl(source: string): string {
  return source.replace(/\/+$/, "").replace(/\/events$/, "");
}
