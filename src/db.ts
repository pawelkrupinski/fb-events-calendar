import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";
import { type AppEvent, type EventRow, fromRow, toRow } from "./models.js";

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
  `);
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
  return rows.map(fromRow);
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
  const info = d
    .prepare(`DELETE FROM events WHERE source IN (${placeholders})`)
    .run(params);
  return Number(info.changes);
}

/** Close the connection (used by tests/CLI to flush cleanly). */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
