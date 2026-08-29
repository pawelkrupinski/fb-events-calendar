import {
  chromium,
  type Browser,
  type BrowserContext,
} from "playwright";
import { fbCookies } from "../config.js";
import { extractCity } from "../city.js";
import type { AppEvent, Organizer, SourceType } from "../models.js";

/**
 * Playwright-based scraper.
 *
 * The HTTP library `facebook-event-scraper` is blocked by Facebook (returns a
 * 400 / login-wall to plain requests even with valid cookies). A real Chromium
 * session with the same cookies renders the pages fine, so we drive a browser:
 * open each source's events tab, collect the event links, then visit each event
 * to extract details. Human-paced (sequential + jitter) to keep ban-risk low.
 */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Random pause (human-paced) to avoid hammering Facebook. */
const jitter = (min = 1200, max = 3000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/** Longer pause between sources to spread the load. */
export const sourcePause = (min = 3000, max = 6000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/**
 * Real-time progress line. Tagged with the source and timestamped because the
 * concurrent workers interleave output and the scroll/fetch steps are slow —
 * the tag + clock make it clear which source is doing what, and that the run
 * hasn't stalled during a long quiet stretch.
 */
function logStep(tag: string, msg: string): void {
  console.log(`    · ${new Date().toLocaleTimeString()} [${tag}] ${msg}`);
}

/** Short, stable label for a source URL — the path after the FB host. */
function sourceTag(source: string): string {
  return (
    source
      .replace(/^https?:\/\/(www\.)?facebook\.com\//i, "")
      .replace(/\/+$/, "") || source
  );
}

// ── Browser session ─────────────────────────────────────────────────────────

export interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  close: () => Promise<void>;
}

/** Launch one headless Chromium with the FB session cookies injected. */
export async function openSession(): Promise<BrowserSession> {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
  });
  // tsx/esbuild's keepNames transform wraps named inner functions in our
  // page.evaluate bodies with a __name(fn, "name") helper. That helper only
  // exists in the bundler's scope, not the browser's, so any evaluate that
  // declares a named inner function throws "ReferenceError: __name is not
  // defined" once Playwright serializes it into the page. Shim it as identity
  // for every page in this context. Passed as a string so esbuild doesn't
  // transform the shim itself (which would reintroduce the reference).
  await context.addInitScript({
    content: "globalThis.__name = globalThis.__name || ((fn) => fn);",
  });
  const c = fbCookies();
  if (c) {
    const base = { path: "/", httpOnly: false, secure: true } as const;
    const mk = (name: string, value: string) => ({
      name,
      value,
      domain: ".facebook.com",
      ...base,
    });
    const cookies = [mk("c_user", c.c_user), mk("xs", c.xs)];
    if (c.datr) cookies.push(mk("datr", c.datr));
    if (c.sb) cookies.push(mk("sb", c.sb));
    if (c.fr) cookies.push(mk("fr", c.fr));
    await context.addCookies(cookies);
  }
  return {
    browser,
    context,
    close: async () => {
      await browser.close();
    },
  };
}

/**
 * True if `err` is Playwright telling us the browser (or the context/page it
 * owns) died under us, rather than an ordinary page-level failure.
 *
 * Headless Chromium can exit silently mid-crawl — under memory pressure it has
 * left no crash report at all — and every call afterwards fails with one of
 * these messages. They mean "this browser is gone, get a new one", which is
 * categorically different from a slow page or a stripped response, so callers
 * must not fold them into their usual best-effort error handling: doing so
 * turns a dead browser into a source that quietly reports zero events.
 */
export function isBrowserGone(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err);
  return (
    /Target (page, context or browser )?(has been )?closed/i.test(msg) ||
    /(Browser|Browser context|Page) (has been |is )?closed/i.test(msg) ||
    /browser has (been )?(disconnected|closed)/i.test(msg) ||
    /Target crashed/i.test(msg) ||
    /(Protocol error|Connection).*(closed|disconnected)/i.test(msg)
  );
}

/** Close a page without letting a dead browser mask the real error. */
async function closeQuietly(page: { close: () => Promise<void> }): Promise<void> {
  await page.close().catch(() => {});
}

/**
 * Verify the injected cookies actually produce a logged-in session. Facebook
 * serves the email/password login form at the site root when logged out, so we
 * load it once and check for that form. Cheap insurance: an expired `xs` cookie
 * otherwise makes every source quietly return "no events" instead of failing.
 */
export async function isLoggedIn(context: BrowserContext): Promise<boolean> {
  const page = await context.newPage();
  try {
    await page.goto("https://www.facebook.com/", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.waitForTimeout(1500);
    const html = await page.content();
    // The logged-out root renders the login form (password field); a logged-in
    // session renders the feed shell with no such field.
    return !/name="pass"/i.test(html);
  } finally {
    await closeQuietly(page);
  }
}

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
 * page in the logged-in session and reading its og:title (falling back to the
 * document title). Best-effort: returns null on any failure or a generic title,
 * so the caller can fall back to a URL-derived label. Opens and closes its own
 * short-lived session, so it's safe to call independently of a scrape run.
 */
export async function resolveSourceName(url: string): Promise<string | null> {
  const session = await openSession();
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
}

export interface EventStub {
  id: string;
  url: string;
  name: string;
}

// ── Extraction helpers (run over page HTML) ──────────────────────────────────

function decodeJsonString(s: string): string {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function metaContent(html: string, property: string): string | null {
  const re = new RegExp(
    `<meta[^>]+property="${property}"[^>]+content="([^"]*)"`,
    "i",
  );
  const m = html.match(re);
  return m ? decodeHtml(m[1]) : null;
}

function firstNumber(html: string, re: RegExp): number | null {
  const m = html.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function firstString(html: string, re: RegExp): string | null {
  const m = html.match(re);
  return m ? decodeJsonString(m[1]) : null;
}

/**
 * True when an fbcdn image URL is a tiny thumbnail rather than a real event
 * cover. Facebook encodes the rendered size in the `stp` param, e.g.
 * `dst-jpg_p118x118_tt6`. Event pages expose lots of small thumbnails (host
 * avatars, related-event cards) at sizes like 118×118; grabbing one of those
 * gives many unrelated events the same wrong picture. Real covers are large
 * (≥480px) or have no size hint (the `lookaside…/media` og:image). So reject
 * anything whose largest encoded dimension is under 400px.
 */
function isTinyThumb(url: string): boolean {
  const m = url.match(/[ps](\d{2,4})x(\d{2,4})/);
  if (!m) return false; // no size hint → assume a full-size image
  return Math.max(Number(m[1]), Number(m[2])) < 400;
}

/**
 * Find a profile URL for a given FB id by looking for an `"id":"<id>"..."url":"…"`
 * pair within the same JSON object (no `{}` between them). Skips group/event
 * URLs so a host's personal/page link is returned, never the parent group.
 */
function urlForId(html: string, id: string): string | null {
  const re = new RegExp(
    `"id":"${id}"[^{}]{0,400}?"url":"((?:[^"\\\\]|\\\\.)*)"`,
  );
  const m = html.match(re);
  if (!m) return null;
  const url = decodeJsonString(m[1]);
  if (!url || /\/(events|groups)\//.test(url)) return null;
  return url;
}

/**
 * Given an index pointing at an opening `[` or `{`, return the balanced slice
 * through its matching close, respecting JSON string escaping (so brackets or
 * braces inside string values — e.g. a `]` in a name or `\/` in a URL — don't
 * throw off the depth count). Returns null if unbalanced. Used to carve out a
 * JSON array/object from the embedded blob without a real parser.
 */
function balancedSlice(s: string, openIdx: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return s.slice(openIdx, i + 1);
    }
  }
  return null;
}

/** Split an array's inner text into its top-level `{…}` objects (brace-aware). */
function topLevelObjects(inner: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "{") {
      const obj = balancedSlice(inner, i);
      if (!obj) break;
      out.push(obj);
      i += obj.length;
    } else {
      i++;
    }
  }
  return out;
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

// ── Per-source scrape ────────────────────────────────────────────────────────

/** Normalize a source URL to its events tab. */
export function eventsUrl(source: string): string {
  const base = source.replace(/\/+$/, "");
  return /\/events$/.test(base) ? base : `${base}/events`;
}

/** The source's main feed (posts) — strip a trailing /events if present. */
export function feedUrl(source: string): string {
  return source.replace(/\/+$/, "").replace(/\/events$/, "");
}

/**
 * Extract unique Facebook event IDs from a page: navigate, scroll to trigger
 * lazy-loading, then scan the raw HTML (which catches event links embedded in
 * post bodies / JSON, not just rendered <a> anchors). `maxScrolls` bounds how
 * far we page through the feed. `label` tags progress logs. Returns id→name
 * stubs (name is best-effort).
 */
async function collectEventIds(
  page: import("playwright").Page,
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

// ── Freshness re-check ───────────────────────────────────────────────────────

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
 * it already has (see `knownIds` in {@link scrapeSource}) — which means a date
 * change, a deleted occurrence, or a newly-added date on a recurring series can
 * never reach us. Going straight to `/events/<id>/` also makes the check
 * independent of whether the source still lists the event, which a rescheduled
 * or newly-added occurrence often isn't.
 *
 * Every occurrence on the page is returned, not just the one asked for: the
 * sibling array is the ONLY place new dates of a recurring series surface, so
 * harvesting it here is what keeps a series from freezing on the dates it had
 * the day we first saw it.
 *
 * On "gone" the caller must not delete on this verdict alone — a throttled page
 * is stripped the same way a deleted one is. See `markEventMissed`.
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
