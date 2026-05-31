import {
  scrapeFbEvent,
  scrapeFbEventList,
  EventType,
  type EventData,
  type ShortEventData,
} from "facebook-event-scraper";
import { fbCookies } from "../config.js";
import type { AppEvent, SourceType } from "../models.js";
import { normalizeEvent } from "./normalize.js";

/**
 * Build the library's ScrapeOptions. The `cookies` option authenticates the
 * session so private group / account events are visible. Returns {} (public
 * scraping) when cookies are absent.
 */
function scrapeOptions(): { cookies?: { c_user: string; xs: string } } {
  const c = fbCookies();
  return c ? { cookies: c } : {};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Small random pause (human-paced) to avoid hammering Facebook. */
const jitter = (min = 800, max = 2200) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

export interface SourceResult {
  source: string;
  sourceType: SourceType;
  events: AppEvent[];
  errors: string[];
}

/**
 * Scrape upcoming + past events for one source (group / page / profile).
 * The list endpoint returns stubs (id/name/url only), so we fetch full detail
 * per event. Individual failures are collected, not thrown, so one bad event
 * doesn't abort the source.
 */
export async function scrapeSource(
  source: string,
  sourceType: SourceType,
  nowTs: number,
): Promise<SourceResult> {
  const opts = scrapeOptions();
  const errors: string[] = [];
  const stubs = new Map<string, ShortEventData>();

  for (const type of [EventType.Upcoming, EventType.Past]) {
    try {
      const list = await scrapeFbEventList(source, type, opts);
      for (const item of list) stubs.set(item.id, item);
    } catch (err) {
      errors.push(`list(${EventType[type]}): ${(err as Error).message}`);
    }
    await jitter();
  }

  const events: AppEvent[] = [];
  for (const stub of stubs.values()) {
    try {
      const detail: EventData = await scrapeFbEvent(stub.url, opts);
      events.push(normalizeEvent(detail, source, sourceType, nowTs));
    } catch (err) {
      errors.push(`event(${stub.id}): ${(err as Error).message}`);
    }
    await jitter();
  }

  return { source, sourceType, events, errors };
}
