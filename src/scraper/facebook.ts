import {
  chromium,
  type Browser,
  type BrowserContext,
} from "playwright";
import { fbCookies } from "../config.js";
import type { AppEvent, SourceType } from "../models.js";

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

/**
 * Max NEW events fetched per source in a single run. Each is a separate page
 * visit, and Facebook throttles after too many, so we bound first-time cost.
 * Already-stored events are skipped entirely (see knownIds), so repeat/cron
 * runs stay cheap and any overflow is picked up on the next run.
 */
const MAX_EVENTS_PER_SOURCE = 25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Random pause (human-paced) to avoid hammering Facebook. */
const jitter = (min = 1200, max = 3000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/** Longer pause between sources to spread the load. */
export const sourcePause = (min = 3000, max = 6000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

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
  const c = fbCookies();
  if (c) {
    const base = { path: "/", httpOnly: false, secure: true } as const;
    await context.addCookies([
      { name: "c_user", value: c.c_user, domain: ".facebook.com", ...base },
      { name: "xs", value: c.xs, domain: ".facebook.com", ...base },
    ]);
  }
  return {
    browser,
    context,
    close: async () => {
      await browser.close();
    },
  };
}

// ── Result type ─────────────────────────────────────────────────────────────

export interface SourceResult {
  source: string;
  sourceType: SourceType;
  events: AppEvent[];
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
  // unread-notification badge like "(6) " and appends " | Facebook" — strip both.
  let title = (docTitle || metaContent(html, "og:title") || stub.name || "")
    .replace(/\s*\|\s*Facebook\s*$/i, "")
    .replace(/^\(\d+\)\s*/, "")
    .trim();
  if (!title || title.toLowerCase() === "facebook") {
    title = (stub.name || "(untitled event)").replace(/^\(\d+\)\s*/, "");
  }

  // FB serves a JS shell with NO og:* meta tags, so read the embedded JSON.
  // Cover lives under cover_photo.photo.viewer_image (triple-nested), so match
  // the innermost object directly rather than trying to balance braces:
  // "viewer_image":{"height":..,"width":..,"uri":".."}. Fall back to a plain
  // "image":{"uri":..} and finally og:image.
  const cover =
    firstString(html, /"viewer_image":\{[^{}]*?"uri":"((?:[^"\\]|\\.)*)"/) ??
    firstString(html, /"image":\{"uri":"((?:[^"\\]|\\.)*)"/) ??
    metaContent(html, "og:image");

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
    description: description ?? null,
    url: stub.url,
    coverUrl: cover ?? null,
    source,
    sourceType,
    attendees: attendees ?? null,
    scrapedAt: nowTs,
  };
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
 * far we page through the feed; `maxSeeMore` bounds how many rounds of "See
 * more" expansion we do. Returns id→name stubs (name is best-effort).
 */
async function collectEventIds(
  page: import("playwright").Page,
  url: string,
  maxScrolls: number,
  maxSeeMore: number,
): Promise<Map<string, EventStub>> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2000);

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

  // Scroll AND click "See more" until the link count stabilizes or we exhaust
  // both budgets. Both matter, and they're decoupled: the feed lazy-loads on
  // scroll (few scrolls suffice), while some events tabs gate many further
  // results behind the button (so allow far more See-more rounds than scrolls).
  let stable = 0;
  let last = 0;
  let scrolls = 0;
  let seeMore = 0;
  while (stable < 3 && (scrolls < maxScrolls || seeMore < maxSeeMore)) {
    if (scrolls < maxScrolls) {
      await page.mouse.wheel(0, 5000);
      await page.waitForTimeout(800);
      scrolls++;
    }
    let clicked = 0;
    if (seeMore < maxSeeMore) {
      clicked = await clickSeeMore();
      if (clicked) {
        seeMore++;
        await page.waitForTimeout(1500);
      }
    }
    const count = await countLinks();
    if (count === last && clicked === 0) stable++;
    else {
      stable = 0;
      last = count;
    }
  }

  return page.evaluate(() => {
    const out = new Map<string, { id: string; url: string; name: string }>();
    // Friendly names from rendered anchors, keyed by id.
    const names = new Map<string, string>();
    for (const a of Array.from(
      document.querySelectorAll<HTMLAnchorElement>('a[href*="/events/"]'),
    )) {
      const m = a.href.match(/\/events\/(\d{6,})/);
      const text = (a.textContent || "").trim();
      if (m && text && !names.has(m[1])) names.set(m[1], text);
    }
    // All ids from the raw HTML (superset of the anchors above).
    const re = /\/events\/(\d{6,})/g;
    let m: RegExpExecArray | null;
    const html = document.documentElement.innerHTML;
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
  }).then((arr) => new Map(arr.map((s) => [s.id, s])));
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
): Promise<SourceResult> {
  const errors: string[] = [];
  const events: AppEvent[] = [];
  const page = await context.newPage();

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
      merge(await collectEventIds(page, eventsUrl(source), 40, 40));
    } catch (err) {
      errors.push(`events-tab: ${(err as Error).message}`);
    }
    const tabCount = stubMap.size;

    try {
      merge(await collectEventIds(page, feedUrl(source), 5, 40));
    } catch (err) {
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
    // to re-visit the (expensive, throttle-prone) detail page. Fetch only
    // genuinely new events, then cap.
    const knownCount = stubs.filter((s) => knownIds.has(s.id)).length;
    if (knownCount > 0) errors.push(`${knownCount} already stored (skipped)`);
    const fresh = stubs.filter((s) => !knownIds.has(s.id));

    const capped = fresh.slice(0, MAX_EVENTS_PER_SOURCE);
    if (fresh.length > capped.length) {
      errors.push(`capped at ${MAX_EVENTS_PER_SOURCE} of ${fresh.length} new events`);
    }

    let consecutiveFails = 0;
    for (const stub of capped) {
      await jitter();
      try {
        await page.goto(stub.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        const html = await page.content();
        const docTitle = await page.title();
        const ev = parseEventPage(
          html,
          docTitle,
          stub,
          source,
          sourceType,
          nowTs,
        );
        if (ev) {
          events.push(ev);
          consecutiveFails = 0;
        } else {
          errors.push(`event(${stub.id}): no start time found`);
          consecutiveFails++;
        }
      } catch (err) {
        errors.push(`event(${stub.id}): ${(err as Error).message}`);
        consecutiveFails++;
      }
      // Bail out of this source once it's clearly being throttled — no point
      // visiting more event pages that will all come back stripped.
      if (consecutiveFails >= 5) {
        errors.push("aborting source after 5 consecutive failures (throttled?)");
        break;
      }
    }

    // Throttle signal: we tried to fetch new events but every one came back
    // unparseable. An all-known source (capped empty) reads as done, not throttled.
    const throttled = capped.length >= 3 && events.length === 0;
    return { source, sourceType, events, errors, throttled };
  } catch (err) {
    errors.push(`load: ${(err as Error).message}`);
    return { source, sourceType, events, errors, throttled: false };
  } finally {
    await page.close();
  }
}
