import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config, loadWatchlist } from "./config.js";
import {
  type AppEvent,
  type EventRow,
  type Source,
  type SourceRow,
  fromRow,
  sourceFromRow,
  toRow,
} from "./models.js";

let db: DatabaseSync | null = null;

/** Open (and cache) the SQLite connection, creating the parent dir if needed. */
export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(dirname(config.dbPath), { recursive: true });
  db = new DatabaseSync(config.dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  return db;
}

/** Create the schema if it doesn't exist. Idempotent — safe to run repeatedly. */
export function migrate(): void {
  const d = getDb();
  d.exec(`
    CREATE TABLE IF NOT EXISTS events (
      fbid        TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      start_ts    INTEGER NOT NULL,
      end_ts      INTEGER,
      timezone    TEXT,
      location    TEXT,
      description TEXT,
      url         TEXT,
      cover_url   TEXT,
      source      TEXT NOT NULL,
      source_type TEXT NOT NULL,
      attendees   INTEGER,
      scraped_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_start ON events (start_ts);

    -- Events we fetched and found already over. We don't store them as real
    -- events (they'd never show on the calendar), but we remember their ids so
    -- future runs skip the expensive detail fetch instead of re-discovering
    -- they're in the past. Past events stay past, so these are never expired.
    CREATE TABLE IF NOT EXISTS past_events (
      fbid       TEXT PRIMARY KEY,
      scraped_at INTEGER NOT NULL
    );

    -- Watchlist sources (groups/organizers), the editable source of truth that
    -- replaces watchlist.json. 'tags' is a JSON array of the group's default
    -- tags: applied to its events on scrape and via the admin "apply" action.
    -- 'active' gates whether the scraper visits this source.
    CREATE TABLE IF NOT EXISTS sources (
      url        TEXT PRIMARY KEY,
      type       TEXT NOT NULL DEFAULT 'group',
      label      TEXT,
      tags       TEXT NOT NULL DEFAULT '[]',
      active     INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      -- When the scraper last visited this source (epoch seconds; 0 = never).
      -- Drives least-recently-scraped ordering so each run starts with the
      -- stalest groups and coverage stays fair across throttled/partial runs.
      last_scraped_at INTEGER NOT NULL DEFAULT 0
    );

    -- Per-event tags. Authoritative store ("keep tags in the event"); group
    -- tags are materialized here on scrape / apply, but rows can diverge per
    -- event. Indexed by tag for the calendar's tag filter.
    CREATE TABLE IF NOT EXISTS event_tags (
      fbid TEXT NOT NULL,
      tag  TEXT NOT NULL,
      PRIMARY KEY (fbid, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_event_tags_tag ON event_tags (tag);
  `);
  // Add columns introduced after the table first shipped (CREATE IF NOT EXISTS
  // won't backfill them on an existing DB).
  addColumnIfMissing(
    d,
    "sources",
    "last_scraped_at",
    "last_scraped_at INTEGER NOT NULL DEFAULT 0",
  );
  seedSources();
}

/** Add `column` to `table` via ALTER if it isn't already present. Idempotent. */
function addColumnIfMissing(
  d: DatabaseSync,
  table: string,
  column: string,
  ddl: string,
): void {
  const cols = d
    .prepare(`PRAGMA table_info(${table})`)
    .all() as unknown as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    d.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/**
 * One-time import of watchlist.json into the `sources` table. Runs only when
 * the table is empty, so after the first migrate the DB is the source of truth
 * and the JSON file is just the seed. Safe to call repeatedly.
 */
function seedSources(): void {
  const d = getDb();
  const { n } = d.prepare(`SELECT COUNT(*) AS n FROM sources`).get() as {
    n: number;
  };
  if (n > 0) return;
  let wl: ReturnType<typeof loadWatchlist>;
  try {
    wl = loadWatchlist();
  } catch {
    return; // no/invalid watchlist.json — nothing to seed
  }
  const rows: SourceRow[] = [
    ...wl.groups.map((url) => ({ url, type: "group" as const })),
    ...wl.organizers.map((url) => ({ url, type: "organizer" as const })),
  ].map(({ url, type }) => ({
    url,
    type,
    label: wl.labels[url] ?? null,
    tags: "[]",
    active: 1,
    created_at: 0,
    last_scraped_at: 0,
  }));
  if (rows.length === 0) return;
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO sources (url, type, label, tags, active, created_at, last_scraped_at)
     VALUES (:url, :type, :label, :tags, :active, :created_at, :last_scraped_at)`,
  );
  d.exec("BEGIN");
  try {
    for (const r of rows) stmt.run({ ...r });
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  console.log(`✓ Seeded ${rows.length} source(s) into the DB from watchlist.json.`);
}

/**
 * Upsert events by fbid. Re-scrapes refresh existing rows in place, so the
 * archive grows monotonically (past events are kept).
 */
export function upsertEvents(events: AppEvent[]): number {
  if (events.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(`
    INSERT INTO events (
      fbid, title, start_ts, end_ts, timezone, location, description,
      url, cover_url, source, source_type, attendees, scraped_at
    ) VALUES (
      :fbid, :title, :start_ts, :end_ts, :timezone, :location, :description,
      :url, :cover_url, :source, :source_type, :attendees, :scraped_at
    )
    ON CONFLICT(fbid) DO UPDATE SET
      title=excluded.title,
      start_ts=excluded.start_ts,
      end_ts=excluded.end_ts,
      timezone=excluded.timezone,
      location=excluded.location,
      description=excluded.description,
      url=excluded.url,
      cover_url=excluded.cover_url,
      source=excluded.source,
      source_type=excluded.source_type,
      attendees=excluded.attendees,
      scraped_at=excluded.scraped_at
  `);
  d.exec("BEGIN");
  try {
    for (const e of events) stmt.run(rowParams(toRow(e)));
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return events.length;
}

/** node:sqlite named params must be a plain record of SQL-storable values. */
function rowParams(r: EventRow): Record<string, string | number | null> {
  return { ...r };
}

/**
 * Events overlapping the [startTs, endTs) window (epoch seconds). An event
 * overlaps if it starts before the window ends and ends after it begins;
 * events with no end are treated as instantaneous at their start.
 */
export function eventsInRange(startTs: number, endTs: number): AppEvent[] {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT * FROM events
       WHERE start_ts < :endTs
         AND COALESCE(end_ts, start_ts) >= :startTs
       ORDER BY start_ts ASC`,
    )
    .all({ startTs, endTs }) as unknown as EventRow[];
  const events = rows.map(fromRow);
  attachTags(events);
  return events;
}

/** Populate each event's `tags` from event_tags in one pass (in-place). */
function attachTags(events: AppEvent[]): void {
  if (events.length === 0) return;
  const d = getDb();
  const byId = new Map(events.map((e) => [e.fbid, e]));
  const placeholders = events.map((_, i) => `:f${i}`).join(", ");
  const params: Record<string, string> = {};
  events.forEach((e, i) => (params[`f${i}`] = e.fbid));
  const rows = d
    .prepare(
      `SELECT fbid, tag FROM event_tags WHERE fbid IN (${placeholders}) ORDER BY tag ASC`,
    )
    .all(params) as unknown as Array<{ fbid: string; tag: string }>;
  for (const { fbid, tag } of rows) byId.get(fbid)?.tags.push(tag);
}

export function countEvents(): number {
  const d = getDb();
  const row = d.prepare(`SELECT COUNT(*) AS n FROM events`).get() as {
    n: number;
  };
  return row.n;
}

/** Distinct `source` values currently present in the events table. */
export function distinctSources(): string[] {
  const d = getDb();
  const rows = d
    .prepare(`SELECT DISTINCT source FROM events`)
    .all() as unknown as Array<{ source: string }>;
  return rows.map((r) => r.source);
}

/** Each source with its event count, most events first. */
export function sourceCounts(): Array<{ source: string; count: number }> {
  const d = getDb();
  return d
    .prepare(
      `SELECT source, COUNT(*) AS count
       FROM events GROUP BY source ORDER BY count DESC, source ASC`,
    )
    .all() as unknown as Array<{ source: string; count: number }>;
}

/**
 * fbids of events already stored. The scraper uses this to skip the expensive
 * per-event detail page-load for events it already has, which keeps repeat /
 * cron runs cheap and well under Facebook's throttling threshold.
 */
export function knownEventIds(): Set<string> {
  const d = getDb();
  const rows = d.prepare(`SELECT fbid FROM events`).all() as unknown as Array<{
    fbid: string;
  }>;
  return new Set(rows.map((r) => r.fbid));
}

/**
 * fbids of events we previously fetched and found already over. Unioned with
 * {@link knownEventIds} by the scraper so it skips re-fetching their detail
 * pages — the whole point of remembering them.
 */
export function knownPastEventIds(): Set<string> {
  const d = getDb();
  const rows = d
    .prepare(`SELECT fbid FROM past_events`)
    .all() as unknown as Array<{ fbid: string }>;
  return new Set(rows.map((r) => r.fbid));
}

/**
 * Remember `ids` as past events so future runs skip them. INSERT OR IGNORE, so
 * re-recording an already-known id is a no-op. Returns rows newly inserted.
 */
export function recordPastEvents(ids: string[], scrapedAt: number): number {
  if (ids.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO past_events (fbid, scraped_at) VALUES (:fbid, :scraped_at)`,
  );
  let inserted = 0;
  d.exec("BEGIN");
  try {
    for (const fbid of ids)
      inserted += Number(stmt.run({ fbid, scraped_at: scrapedAt }).changes);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return inserted;
}

/**
 * Delete every event whose `source` is NOT in `keep`. Used to purge events
 * from groups/organizers removed from the watchlist. Returns rows deleted.
 */
export function purgeSourcesNotIn(keep: string[]): number {
  const d = getDb();
  const existing = distinctSources();
  const drop = existing.filter((s) => !keep.includes(s));
  if (drop.length === 0) return 0;
  const placeholders = drop.map((_, i) => `:s${i}`).join(", ");
  const params: Record<string, string> = {};
  drop.forEach((s, i) => (params[`s${i}`] = s));
  d.exec("BEGIN");
  try {
    d.prepare(
      `DELETE FROM event_tags WHERE fbid IN
         (SELECT fbid FROM events WHERE source IN (${placeholders}))`,
    ).run(params);
    const info = d
      .prepare(`DELETE FROM events WHERE source IN (${placeholders})`)
      .run(params);
    d.exec("COMMIT");
    return Number(info.changes);
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

// ── Sources (watchlist) ──────────────────────────────────────────────────────

/** Every source, groups before organizers, then alphabetical by label/url. */
export function listSources(): Source[] {
  const d = getDb();
  const rows = d
    .prepare(`SELECT * FROM sources`)
    .all() as unknown as SourceRow[];
  return rows
    .map(sourceFromRow)
    .sort(
      (a, b) =>
        a.type.localeCompare(b.type) ||
        (a.label ?? a.url).localeCompare(b.label ?? b.url),
    );
}

/** Active sources only — what the scraper visits. */
export function activeSources(): Source[] {
  return listSources().filter((s) => s.active);
}

/**
 * Sources ordered least-recently-scraped first (never-scraped, last_scraped_at=0,
 * come first), tie-broken by url. The scraper visits sources in this order so
 * each run starts with the stalest groups — over repeated runs (including ones
 * that bail early on Facebook throttling) every source gets revisited fairly
 * instead of the front of the list being re-scraped every time.
 */
export function sourcesByStaleness(sources: Source[]): Source[] {
  return [...sources].sort(
    (a, b) => a.lastScrapedAt - b.lastScrapedAt || a.url.localeCompare(b.url),
  );
}

/** Record that `url` was just scraped, for least-recently-scraped ordering. */
export function markSourceScraped(url: string, scrapedAt: number): void {
  getDb()
    .prepare(`UPDATE sources SET last_scraped_at = :ts WHERE url = :url`)
    .run({ ts: scrapedAt, url });
}

export function getSource(url: string): Source | null {
  const d = getDb();
  const row = d
    .prepare(`SELECT * FROM sources WHERE url = :url`)
    .get({ url }) as unknown as SourceRow | undefined;
  return row ? sourceFromRow(row) : null;
}

/**
 * Insert or update a source. Partial updates are merged onto the existing row
 * (so the admin UI can PATCH just `tags` or just `active`). `createdAt` is set
 * once on first insert. Returns the resulting row.
 */
export function upsertSource(
  url: string,
  patch: Partial<Pick<Source, "type" | "label" | "tags" | "active">>,
  nowTs: number,
): Source {
  const d = getDb();
  const existing = getSource(url);
  const next: Source = {
    url,
    type: patch.type ?? existing?.type ?? "group",
    label: patch.label !== undefined ? patch.label : (existing?.label ?? null),
    tags: patch.tags ?? existing?.tags ?? [],
    active: patch.active ?? existing?.active ?? true,
    createdAt: existing?.createdAt ?? nowTs,
    lastScrapedAt: existing?.lastScrapedAt ?? 0,
  };
  d.prepare(
    `INSERT INTO sources (url, type, label, tags, active, created_at)
     VALUES (:url, :type, :label, :tags, :active, :created_at)
     ON CONFLICT(url) DO UPDATE SET
       type=excluded.type, label=excluded.label,
       tags=excluded.tags, active=excluded.active`,
  ).run({
    url: next.url,
    type: next.type,
    label: next.label,
    tags: JSON.stringify(next.tags),
    active: next.active ? 1 : 0,
    created_at: next.createdAt,
  });
  return next;
}

/**
 * Delete a source. By default leaves its already-scraped events in place; pass
 * `withEvents` to also remove them (and their tags). Returns whether a source
 * row was removed.
 */
export function deleteSource(url: string, withEvents = false): boolean {
  const d = getDb();
  d.exec("BEGIN");
  try {
    if (withEvents) {
      d.prepare(
        `DELETE FROM event_tags WHERE fbid IN
           (SELECT fbid FROM events WHERE source = :url)`,
      ).run({ url });
      d.prepare(`DELETE FROM events WHERE source = :url`).run({ url });
    }
    const info = d.prepare(`DELETE FROM sources WHERE url = :url`).run({ url });
    d.exec("COMMIT");
    return Number(info.changes) > 0;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

// ── Event tags ───────────────────────────────────────────────────────────────

/**
 * Add `tags` to every event of `source` (union — existing event tags are kept).
 * Used both by the scraper (apply a group's default tags to freshly scraped
 * events) and the admin "apply tags to all events" action. Returns the number
 * of (event, tag) rows newly inserted.
 */
export function applyTagsToSource(source: string, tags: string[]): number {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  if (clean.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO event_tags (fbid, tag)
     SELECT fbid, :tag FROM events WHERE source = :source`,
  );
  let inserted = 0;
  d.exec("BEGIN");
  try {
    for (const tag of clean)
      inserted += Number(stmt.run({ source, tag }).changes);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return inserted;
}

/** Add `tags` to a single event (union). Returns rows newly inserted. */
export function applyTagsToEvent(fbid: string, tags: string[]): number {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  if (clean.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO event_tags (fbid, tag) VALUES (:fbid, :tag)`,
  );
  let inserted = 0;
  d.exec("BEGIN");
  try {
    for (const tag of clean) inserted += Number(stmt.run({ fbid, tag }).changes);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return inserted;
}

/** Remove a tag from every event of `source`. Returns rows deleted. */
export function removeTagFromSource(source: string, tag: string): number {
  const d = getDb();
  const info = d
    .prepare(
      `DELETE FROM event_tags WHERE tag = :tag AND fbid IN
         (SELECT fbid FROM events WHERE source = :source)`,
    )
    .run({ source, tag });
  return Number(info.changes);
}

/** Distinct tags currently in use, each with its event count, most-used first. */
export function tagCounts(): Array<{ tag: string; count: number }> {
  const d = getDb();
  return d
    .prepare(
      `SELECT tag, COUNT(*) AS count FROM event_tags
       GROUP BY tag ORDER BY count DESC, tag ASC`,
    )
    .all() as unknown as Array<{ tag: string; count: number }>;
}

/**
 * All events stored for one source, newest first, with their tags attached.
 * Used by the admin page to unfold a group's events for per-event tagging.
 */
export function eventsForSource(source: string): AppEvent[] {
  const d = getDb();
  const rows = d
    .prepare(`SELECT * FROM events WHERE source = :source ORDER BY start_ts DESC`)
    .all({ source }) as unknown as EventRow[];
  const events = rows.map(fromRow);
  attachTags(events);
  return events;
}

/**
 * Replace one event's tags with exactly `tags` (set semantics) — adds the
 * missing ones, removes the rest. Used by the admin per-event tag editor.
 * Returns the resulting tag set.
 */
export function setEventTags(fbid: string, tags: string[]): string[] {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  const d = getDb();
  d.exec("BEGIN");
  try {
    d.prepare(`DELETE FROM event_tags WHERE fbid = :fbid`).run({ fbid });
    const ins = d.prepare(
      `INSERT OR IGNORE INTO event_tags (fbid, tag) VALUES (:fbid, :tag)`,
    );
    for (const tag of clean) ins.run({ fbid, tag });
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return clean;
}

/** Number of events stored per source url. */
export function eventCountsBySource(): Map<string, number> {
  const d = getDb();
  const rows = d
    .prepare(`SELECT source, COUNT(*) AS count FROM events GROUP BY source`)
    .all() as unknown as Array<{ source: string; count: number }>;
  return new Map(rows.map((r) => [r.source, r.count]));
}

/** Close the connection (used by tests/CLI to flush cleanly). */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
