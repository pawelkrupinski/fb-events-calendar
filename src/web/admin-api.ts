import { z } from "zod";
import {
  listSources,
  getSource,
  upsertSource,
  deleteSource,
  applyTagsToSource,
  removeTagFromSource,
  eventCountsBySource,
  eventsForSource,
  setEventTags,
} from "../db.js";
import type { Source, SourceType } from "../models.js";
import { deriveLabel } from "./events-api.js";
import { resolveSourceName } from "../../packages/fb-fetch/index.js";
import { openLookupSession } from "../scraper/fb-session.js";

/** A source as the admin UI sees it: the stored row plus derived display bits. */
export interface AdminSource {
  url: string;
  type: SourceType;
  /** Stored label (may be null — the UI shows `displayLabel` then). */
  label: string | null;
  /** Label to show: stored label, else derived from the URL. */
  displayLabel: string;
  tags: string[];
  active: boolean;
  /** Events currently stored for this source. */
  count: number;
  createdAt: number;
  lastScrapedAt: number;
}

function toAdmin(s: Source, counts: Map<string, number>): AdminSource {
  return {
    url: s.url,
    type: s.type,
    label: s.label,
    displayLabel: s.label || deriveLabel(s.url),
    tags: s.tags,
    active: s.active,
    count: counts.get(s.url) ?? 0,
    createdAt: s.createdAt,
    lastScrapedAt: s.lastScrapedAt,
  };
}

/** Every source with its event count, for the admin table. */
export function adminListSources(): AdminSource[] {
  const counts = eventCountsBySource();
  return listSources().map((s) => toAdmin(s, counts));
}

// ── Validation ───────────────────────────────────────────────────────────────

/** Trim, drop blanks, and dedupe (case-insensitive, first spelling wins). */
export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim().replace(/\s+/g, " ");
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** Normalize a Facebook source URL: must be an fb.com URL; canonical trailing slash. */
export function normalizeUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new BadRequest("Not a valid URL.");
  }
  if (!/(^|\.)facebook\.com$/.test(u.hostname))
    throw new BadRequest("URL must be a facebook.com address.");
  // Drop query/hash, ensure a single trailing slash on the path.
  const path = u.pathname.replace(/\/+$/, "") + "/";
  return `https://www.facebook.com${path}`;
}

/** Thrown for client errors; the route layer maps it to a 400. */
export class BadRequest extends Error {}

const tagsField = z.array(z.string()).max(50).optional();

const upsertSchema = z.object({
  url: z.string().min(1),
  type: z.enum(["group", "organizer"]).optional(),
  label: z.string().nullable().optional(),
  tags: tagsField,
  active: z.boolean().optional(),
});

// ── Mutations ────────────────────────────────────────────────────────────────

/**
 * Create or edit a source. Returns the resulting admin row. Editing only the
 * source's default `tags` here does NOT retroactively tag existing events — use
 * {@link applyTags} for that — but those tags ARE applied to events scraped
 * afterwards.
 */
export function saveSource(input: unknown, nowTs: number): AdminSource {
  const parsed = upsertSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? "Invalid input.");
  const { url, type, label, tags, active } = parsed.data;
  const normUrl = normalizeUrl(url);
  const saved = upsertSource(
    normUrl,
    {
      ...(type !== undefined ? { type } : {}),
      ...(label !== undefined ? { label: label?.trim() || null } : {}),
      ...(tags !== undefined ? { tags: normalizeTags(tags) } : {}),
      ...(active !== undefined ? { active } : {}),
    },
    nowTs,
  );
  return toAdmin(saved, eventCountsBySource());
}

/**
 * Like {@link saveSource}, but for a brand-new source with no user-supplied
 * label it first resolves the real Facebook name (loading the page once) and
 * stores that as the label — so a numeric `/groups/<id>/` link shows the group's
 * actual name instead of "Group 123456". Best-effort: if resolution fails the
 * label is left to derive from the URL as before. Edits and labelled adds skip
 * the lookup. Kept separate from the sync {@link saveSource} so its validation
 * stays synchronous for callers/tests.
 */
export async function saveSourceResolvingName(
  input: unknown,
  nowTs: number,
): Promise<{ source: AdminSource; created: boolean }> {
  const parsed = upsertSchema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequest(parsed.error.issues[0]?.message ?? "Invalid input.");
  }
  const data = parsed.data;
  const normUrl = normalizeUrl(data.url);
  const created = !getSource(normUrl);
  const hasLabel = data.label != null && data.label.trim() !== "";
  if (created && !hasLabel) {
    const name = await resolveSourceName(normUrl, openLookupSession).catch(() => null);
    if (name) data.label = name;
  }
  return { source: saveSource(data, nowTs), created };
}

const resolveNameSchema = z.object({ url: z.string().min(1) });

/**
 * Resolve a source URL's real Facebook name without saving anything — backs the
 * add form's live "fill the name as you paste the link" behavior. Returns null
 * when it can't be resolved (the form then leaves the field for the user).
 */
export async function previewSourceName(input: unknown): Promise<{ name: string | null }> {
  const parsed = resolveNameSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("A URL is required.");
  const url = normalizeUrl(parsed.data.url); // throws BadRequest for non-fb URLs
  const name = await resolveSourceName(url, openLookupSession).catch(() => null);
  return { name };
}

const deleteSchema = z.object({
  url: z.string().min(1),
  withEvents: z.boolean().optional(),
});

/** Remove a source (optionally its events too). Returns whether it existed. */
export function removeSource(input: unknown): { removed: boolean } {
  const parsed = deleteSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const removed = deleteSource(normalizeUrl(parsed.data.url), parsed.data.withEvents ?? false);
  return { removed };
}

const applySchema = z.object({
  url: z.string().min(1),
  /** Tags to apply; when omitted, the source's stored default tags are used. */
  tags: tagsField,
});

/**
 * Apply tags to all of a source's existing events (union — existing event tags
 * are kept). With no `tags`, applies the source's stored default tags. Returns
 * the number of (event, tag) rows newly added.
 */
export function applyTags(input: unknown): { applied: number; tags: string[] } {
  const parsed = applySchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const url = normalizeUrl(parsed.data.url);
  const src = getSource(url);
  if (!src) throw new BadRequest("Unknown source.");
  const tags = parsed.data.tags ? normalizeTags(parsed.data.tags) : src.tags;
  return { applied: applyTagsToSource(url, tags), tags };
}

const removeTagSchema = z.object({
  url: z.string().min(1),
  tag: z.string().min(1),
});

/** Remove one tag from all of a source's events. Returns rows deleted. */
export function clearTag(input: unknown): { removed: number } {
  const parsed = removeTagSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  return { removed: removeTagFromSource(normalizeUrl(parsed.data.url), parsed.data.tag.trim()) };
}

const setTagsSchema = z.object({
  url: z.string().min(1),
  tags: z.array(z.string()).max(50),
});

/**
 * Reconcile a source's default tags to exactly `tags`, and mirror the change
 * onto its events: tags newly added are applied to every event of the source,
 * tags removed are stripped from those events. This makes the group tag box
 * live — adding/removing a chip immediately tags/detags the group's events,
 * with no separate save/apply step. Returns the new set + (event,tag) rows
 * added/removed.
 */
export function setSourceTags(
  input: unknown,
  nowTs: number,
): { tags: string[]; tagged: number; untagged: number } {
  const parsed = setTagsSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const url = normalizeUrl(parsed.data.url);
  const src = getSource(url);
  if (!src) throw new BadRequest("Unknown source.");
  const next = normalizeTags(parsed.data.tags);
  const has = (arr: string[], t: string) =>
    arr.some((x) => x.toLowerCase() === t.toLowerCase());
  const added = next.filter((t) => !has(src.tags, t));
  const removed = src.tags.filter((t) => !has(next, t));
  upsertSource(url, { tags: next }, nowTs);
  let tagged = 0;
  for (const t of added) tagged += applyTagsToSource(url, [t]);
  let untagged = 0;
  for (const t of removed) untagged += removeTagFromSource(url, t);
  return { tags: next, tagged, untagged };
}

// ── Per-event tagging ──────────────────────────────────────────────────────

/** One event in the admin's unfolded source list. */
export interface AdminEvent {
  fbid: string;
  title: string;
  /** Event start, ISO 8601. */
  start: string;
  url: string | null;
  tags: string[];
}

const eventsQuerySchema = z.object({ url: z.string().min(1) });

/** Every event of a source (newest first) with its tags, for the admin UI. */
export function listSourceEvents(query: unknown): AdminEvent[] {
  const parsed = eventsQuerySchema.safeParse(query);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  return eventsForSource(normalizeUrl(parsed.data.url)).map((e) => ({
    fbid: e.fbid,
    title: e.title,
    start: new Date(e.startTs * 1000).toISOString(),
    url: e.url,
    tags: e.tags,
  }));
}

const eventTagsSchema = z.object({
  fbid: z.string().min(1),
  tags: z.array(z.string()).max(50),
});

/** Set one event's tags (replace). Returns the resulting tag set. */
export function saveEventTags(input: unknown): { fbid: string; tags: string[] } {
  const parsed = eventTagsSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const tags = setEventTags(parsed.data.fbid, normalizeTags(parsed.data.tags));
  return { fbid: parsed.data.fbid, tags };
}
