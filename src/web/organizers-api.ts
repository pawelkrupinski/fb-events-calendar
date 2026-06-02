import { z } from "zod";
import {
  listOrganizers,
  getOrganizer,
  setOrganizerTags,
  applyTagsToOrganizer,
  removeTagFromOrganizer,
  eventsForOrganizer,
  listSources,
  getSource,
  upsertSource,
} from "../db.js";
import { triggerSync, triggerFetch, isScraping } from "../cron.js";
import type { Source } from "../models.js";
import {
  BadRequest,
  normalizeTags,
  normalizeUrl,
  type AdminEvent,
} from "./admin-api.js";

/** An organizer as the organizers page sees it. */
export interface OrganizerView {
  id: string;
  name: string;
  /** Profile link (may be null when FB didn't expose one). */
  url: string | null;
  tags: string[];
  /** Events currently stored that this organizer hosts. */
  count: number;
  /** Whether this organizer is already a watchlist source (scraped on its own). */
  isSource: boolean;
}

/**
 * Every organizer hosting a stored event, most events first, flagged with
 * whether it's already on the watchlist. Drives the organizers page.
 */
export function getOrganizers(): OrganizerView[] {
  // "isSource" means actively watched. A fetch-on-demand organizer is recorded
  // as an INACTIVE source (its events are kept, but the scraper doesn't revisit
  // it), so scope this to active sources only — otherwise a one-off fetch would
  // make it look watched and disable "add to watchlist".
  const sourceUrls = new Set(listSources().filter((s) => s.active).map((s) => s.url));
  return listOrganizers().map((o) => {
    let isSource = false;
    if (o.url) {
      try {
        isSource = sourceUrls.has(normalizeUrl(o.url));
      } catch {
        isSource = false; // unparseable/non-fb url — can't be a source
      }
    }
    return { ...o, isSource };
  });
}

const eventsQuerySchema = z.object({ id: z.string().min(1) });

/** Every event an organizer hosts (newest first) with its tags, for the UI. */
export function listOrganizerEvents(query: unknown): AdminEvent[] {
  const parsed = eventsQuerySchema.safeParse(query);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  return eventsForOrganizer(parsed.data.id).map((e) => ({
    fbid: e.fbid,
    title: e.title,
    start: new Date(e.startTs * 1000).toISOString(),
    url: e.url,
    tags: e.tags,
  }));
}

const saveTagsSchema = z.object({
  id: z.string().min(1),
  tags: z.array(z.string()).max(50),
  /** When true, also materialize the new tags onto this organizer's events. */
  apply: z.boolean().optional(),
});

/** Set an organizer's default tags (optionally applying them to its events). */
export function saveOrganizerTags(input: unknown): {
  id: string;
  tags: string[];
  applied: number;
} {
  const parsed = saveTagsSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const tags = setOrganizerTags(parsed.data.id, normalizeTags(parsed.data.tags));
  if (tags === null) throw new BadRequest("Unknown organizer.");
  const applied = parsed.data.apply
    ? applyTagsToOrganizer(parsed.data.id, tags)
    : 0;
  return { id: parsed.data.id, tags, applied };
}

const applySchema = z.object({
  id: z.string().min(1),
  /** Tags to apply; when omitted, the organizer's stored default tags are used. */
  tags: z.array(z.string()).max(50).optional(),
});

/** Apply tags to all of an organizer's events (union). Returns rows inserted. */
export function applyOrganizerTags(input: unknown): {
  applied: number;
  tags: string[];
} {
  const parsed = applySchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const org = getOrganizer(parsed.data.id);
  if (!org) throw new BadRequest("Unknown organizer.");
  const tags = parsed.data.tags ? normalizeTags(parsed.data.tags) : org.tags;
  return { applied: applyTagsToOrganizer(parsed.data.id, tags), tags };
}

const addSourceSchema = z.object({
  id: z.string().min(1),
  /** When true, kick off an incremental sync right away to scrape the new source. */
  sync: z.boolean().optional(),
});

/**
 * Add an organizer to the watchlist as a source so future scrapes visit its own
 * events page. A host can be a person/Page or a Group — a `/groups/…` link is
 * scraped as a `group` source, anything else as an `organizer`. Carries the
 * organizer's name + tags onto the new source (without clobbering an existing
 * one). Optionally triggers a sync.
 */
export function addOrganizerSource(
  input: unknown,
  nowTs: number,
): { url: string; started: boolean; alreadySource: boolean } {
  const parsed = addSourceSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const org = getOrganizer(parsed.data.id);
  if (!org) throw new BadRequest("Unknown organizer.");
  if (!org.url) throw new BadRequest("This organizer has no profile link to watch.");
  const url = normalizeUrl(org.url);
  const type = /\/groups\//.test(url) ? "group" : "organizer";
  const existing = getSource(url);
  upsertSource(
    url,
    existing
      ? { active: true }
      : { type, label: org.name, tags: org.tags, active: true },
    nowTs,
  );
  const started = parsed.data.sync ? triggerSync() : false;
  return { url, started, alreadySource: existing !== null };
}

const fetchEventsSchema = z.object({ id: z.string().min(1) });

/**
 * Scrape all of an organizer's events right now, on demand — visit its own
 * events page and upsert what it yields (multi-date events expand to one row per
 * date). Unlike {@link addOrganizerSource} this does NOT add the organizer to
 * the watchlist; it's a one-off fetch. The organizer's tags are carried so they
 * get applied to the freshly-scraped events. Runs in the background under the
 * shared scrape lock; `started` is false when a scrape is already in flight.
 */
export function fetchOrganizerEvents(
  input: unknown,
  nowTs: number,
): {
  url: string;
  started: boolean;
  scraping: boolean;
} {
  const parsed = fetchEventsSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const org = getOrganizer(parsed.data.id);
  if (!org) throw new BadRequest("Unknown organizer.");
  if (!org.url) throw new BadRequest("This organizer has no profile link to fetch.");
  const url = normalizeUrl(org.url);
  // A host can be a Page/profile or a Group — scrape /groups/… as a group.
  const type = /\/groups\//.test(url) ? "group" : "organizer";
  // Register the organizer as an INACTIVE source so the events we're about to
  // fetch survive the next scheduled scrape's purge (which keeps every known
  // source) without the cron re-scraping it. Don't clobber an existing source's
  // active flag — an already-watched organizer stays watched.
  const existing = getSource(url);
  upsertSource(
    url,
    existing ? {} : { type, label: org.name, tags: org.tags, active: false },
    nowTs,
  );
  const source: Source = {
    url,
    type,
    label: org.name,
    tags: org.tags,
    active: existing?.active ?? false,
    createdAt: existing?.createdAt ?? nowTs,
    lastScrapedAt: existing?.lastScrapedAt ?? 0,
  };
  const started = triggerFetch([source]);
  return { url, started, scraping: isScraping() };
}
