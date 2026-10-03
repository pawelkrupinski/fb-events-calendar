import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config, loadWatchlist } from "./config.js";
import { cityKey, extractCity, filterCity, NO_CITY_KEY } from "./city.js";
import {
  type AppEvent,
  type EventRow,
  type Organizer,
  type Publisher,
  type PublisherRow,
  type Source,
  type SourceRow,
  type SourceType,
  fromRow,
  publisherFromRow,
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
      city        TEXT,
      description TEXT,
      url         TEXT,
      cover_url   TEXT,
      source      TEXT NOT NULL,
      source_type TEXT NOT NULL,
      attendees   INTEGER,
      scraped_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_start ON events (start_ts);
    -- Drives the duplicate-occurrence guard: the same occurrence reaches us
    -- under several fbids sharing one (title, start) — both from Facebook's
    -- recurring-event quirk and from the same event being surfaced by more than
    -- one watched group/organizer. We keep a single canonical row per
    -- occurrence regardless of which source found it; this index makes the
    -- per-upsert twin lookup cheap.
    CREATE INDEX IF NOT EXISTS idx_events_occurrence
      ON events (title, start_ts);

    -- Events we fetched and found already over. We don't store them as real
    -- events (they'd never show on the calendar), but we remember their ids so
    -- future runs skip the expensive detail fetch instead of re-discovering
    -- they're in the past. Past events stay past, so these are never expired.
    CREATE TABLE IF NOT EXISTS past_events (
      fbid       TEXT PRIMARY KEY,
      scraped_at INTEGER NOT NULL
    );

    -- Events already announced to a Telegram channel, keyed by (channel, event)
    -- so each publisher route dedupes independently — a re-discovered event is
    -- never posted twice to the same channel, but distinct channels each get it.
    DROP TABLE IF EXISTS published_events; -- superseded by published_links
    CREATE TABLE IF NOT EXISTS published_links (
      chat_id      TEXT NOT NULL,
      fbid         TEXT NOT NULL,
      published_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, fbid)
    );

    -- Telegram publishers: each posts new event links from a chosen set of
    -- watched sources to one channel via its own bot. 'sources' is a JSON array
    -- of source urls; 'backfilled_at' marks when the initial send of existing
    -- future events finished (null = still pending / running).
    CREATE TABLE IF NOT EXISTS publishers (
      id            TEXT PRIMARY KEY,
      label         TEXT NOT NULL,
      bot_token     TEXT NOT NULL,
      chat_id       TEXT NOT NULL,
      bot_username  TEXT,
      sources       TEXT NOT NULL DEFAULT '[]',
      active        INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      backfilled_at INTEGER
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

    -- Event hosts/organizers parsed off the event page (FB 'event_creator' and
    -- co-hosts), keyed by FB profile id. 'tags' is a JSON array of the
    -- organizer's default tags, applied to its events on apply / on scrape.
    CREATE TABLE IF NOT EXISTS organizers (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      url        TEXT,
      tags       TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL DEFAULT 0,
      -- When 1, this organizer is ignored: its events are deleted and future
      -- events it hosts are never persisted (the upsert skips them).
      ignored    INTEGER NOT NULL DEFAULT 0
    );

    -- Which organizer(s) host which event (many-to-many).
    CREATE TABLE IF NOT EXISTS event_organizers (
      fbid         TEXT NOT NULL,
      organizer_id TEXT NOT NULL,
      PRIMARY KEY (fbid, organizer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_event_organizers_org
      ON event_organizers (organizer_id);
    CREATE INDEX IF NOT EXISTS idx_event_organizers_fbid
      ON event_organizers (fbid);

    -- One row per scrape run (cron tick, admin sync, or on-demand organizer
    -- fetch). Powers the /stats page: when it ran, how it went, how much it
    -- pulled. 'kind' is cron|sync|organizer-fetch; 'label' names the organizer
    -- for fetches. 'status' is running|ok|error.
    CREATE TABLE IF NOT EXISTS scrape_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,
      label       TEXT,
      -- Optional link for the label (the organizer's profile URL for fetches),
      -- so the stats page can render the label as a clickable link.
      label_url   TEXT,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER,
      status      TEXT NOT NULL DEFAULT 'running',
      events_new  INTEGER NOT NULL DEFAULT 0,
      error       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_scrape_runs_started
      ON scrape_runs (started_at);

    -- Which events a run fetched, snapshotted (title/start/url denormalized) so
    -- the stats survive later purges/edits of the events themselves.
    CREATE TABLE IF NOT EXISTS scrape_run_events (
      run_id   INTEGER NOT NULL,
      fbid     TEXT NOT NULL,
      title    TEXT NOT NULL,
      start_ts INTEGER NOT NULL,
      url      TEXT,
      PRIMARY KEY (run_id, fbid)
    );
    CREATE INDEX IF NOT EXISTS idx_scrape_run_events_run
      ON scrape_run_events (run_id);
  `);
  // Add columns introduced after the table first shipped (CREATE IF NOT EXISTS
  // won't backfill them on an existing DB).
  addColumnIfMissing(
    d,
    "sources",
    "last_scraped_at",
    "last_scraped_at INTEGER NOT NULL DEFAULT 0",
  );
  addColumnIfMissing(d, "events", "city", "city TEXT");
  addColumnIfMissing(d, "events", "lat", "lat REAL");
  addColumnIfMissing(d, "events", "lng", "lng REAL");
  addColumnIfMissing(
    d,
    "organizers",
    "ignored",
    "ignored INTEGER NOT NULL DEFAULT 0",
  );
  addColumnIfMissing(d, "scrape_runs", "label_url", "label_url TEXT");
  // PID of the process that opened the run. A run row is only ever closed by
  // that process, so the pid is what tells a restarted server which 'running'
  // rows are zombies (owner gone) rather than work genuinely still in flight —
  // see reapDeadRuns. NULL on rows written before this column existed.
  addColumnIfMissing(d, "scrape_runs", "pid", "pid INTEGER");
  // Freshness bookkeeping for the re-check pass (see refreshDueRefs). Kept off
  // AppEvent deliberately — these describe our verification of a row, not the
  // event itself. `checked_at` is NULL on rows that predate the pass; the query
  // falls back to scraped_at for those.
  addColumnIfMissing(d, "events", "checked_at", "checked_at INTEGER");
  addColumnIfMissing(
    d,
    "events",
    "refresh_misses",
    "refresh_misses INTEGER NOT NULL DEFAULT 0",
  );
  backfillCities();
  dedupeStoredEvents();
  seedSources();
}

/**
 * Populate `city` for rows that don't have one yet by re-deriving it from their
 * stored `location`. Runs on migrate so the column the scraper now fills also
 * gets backfilled for events scraped before the column existed. Idempotent —
 * only touches rows where city IS NULL.
 */
function backfillCities(): void {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT fbid, location FROM events WHERE city IS NULL AND location IS NOT NULL`,
    )
    .all() as unknown as Array<{ fbid: string; location: string | null }>;
  if (rows.length === 0) return;
  const stmt = d.prepare(`UPDATE events SET city = :city WHERE fbid = :fbid`);
  let updated = 0;
  d.exec("BEGIN");
  try {
    for (const r of rows) {
      const city = extractCity(r.location);
      if (city == null) continue;
      stmt.run({ city, fbid: r.fbid });
      updated++;
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  if (updated > 0) console.log(`✓ Backfilled city for ${updated} event(s).`);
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
 * Fold the duplicate occurrence `drop` into the canonical `keep`: move its tags
 * and organizer links over (union) and delete the duplicate event row. Used by
 * both the upsert guard and the one-time {@link dedupeStoredEvents} cleanup.
 * Caller is responsible for the surrounding transaction.
 */
function mergeTwinInto(d: DatabaseSync, keep: string, drop: string): void {
  d.prepare(
    `INSERT OR IGNORE INTO event_tags (fbid, tag)
     SELECT :keep, tag FROM event_tags WHERE fbid = :drop`,
  ).run({ keep, drop });
  d.prepare(`DELETE FROM event_tags WHERE fbid = :drop`).run({ drop });
  d.prepare(
    `INSERT OR IGNORE INTO event_organizers (fbid, organizer_id)
     SELECT :keep, organizer_id FROM event_organizers WHERE fbid = :drop`,
  ).run({ keep, drop });
  d.prepare(`DELETE FROM event_organizers WHERE fbid = :drop`).run({ drop });
  d.prepare(`DELETE FROM events WHERE fbid = :drop`).run({ drop });
}

/**
 * Collapse already-stored duplicate occurrences. The same occurrence reaches
 * us under several distinct fbids sharing one (title, start) — Facebook exposes
 * recurring-event occurrences under multiple ids, and the same event surfaces
 * from more than one watched group/organizer. Dedup-by-PK can't catch them, so
 * the archive can hold twins. Keep one canonical row per occurrence (lowest
 * fbid, matching the calendar's display dedup) and fold the rest into it,
 * regardless of which source found each twin. Idempotent — a no-op once there
 * are no duplicates. Returns the number of rows removed.
 */
export function dedupeStoredEvents(): number {
  const d = getDb();
  const groups = d
    .prepare(
      `SELECT group_concat(fbid) AS fbids FROM events
       GROUP BY title, start_ts HAVING COUNT(*) > 1`,
    )
    .all() as unknown as Array<{ fbids: string }>;
  if (groups.length === 0) return 0;
  let removed = 0;
  d.exec("BEGIN");
  try {
    for (const { fbids } of groups) {
      const ids = fbids.split(",").sort(); // lexicographic — keep the smallest
      const [keep, ...drops] = ids;
      for (const drop of drops) {
        mergeTwinInto(d, keep, drop);
        removed++;
      }
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  if (removed > 0) console.log(`✓ Removed ${removed} duplicate occurrence(s).`);
  return removed;
}

/**
 * Upsert events by fbid. Re-scrapes refresh existing rows in place, so the
 * archive grows monotonically (past events are kept).
 *
 * Guards against duplicate occurrences: the same occurrence arrives under
 * several fbids sharing one (title, start) — from Facebook's recurring-event
 * quirk and from the same event being surfaced by more than one watched
 * group/organizer. We keep a single canonical row per occurrence (lowest fbid)
 * regardless of source — a later twin is dropped, and an incoming canonical
 * absorbs any higher-fbid twin already stored. Returns the number of rows
 * actually written (skipped duplicates don't count).
 */
export function upsertEvents(events: AppEvent[]): number {
  if (events.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(`
    INSERT INTO events (
      fbid, title, start_ts, end_ts, timezone, location, city, lat, lng,
      description, url, cover_url, source, source_type, attendees, scraped_at,
      checked_at, refresh_misses
    ) VALUES (
      :fbid, :title, :start_ts, :end_ts, :timezone, :location, :city, :lat, :lng,
      :description,
      :url, :cover_url, :source, :source_type, :attendees, :scraped_at,
      :scraped_at, 0
    )
    ON CONFLICT(fbid) DO UPDATE SET
      title=excluded.title,
      start_ts=excluded.start_ts,
      end_ts=excluded.end_ts,
      timezone=excluded.timezone,
      location=excluded.location,
      city=excluded.city,
      lat=excluded.lat,
      lng=excluded.lng,
      description=excluded.description,
      url=excluded.url,
      cover_url=excluded.cover_url,
      source=excluded.source,
      source_type=excluded.source_type,
      attendees=excluded.attendees,
      scraped_at=excluded.scraped_at,
      -- A successful fetch is also a successful freshness check: stamp it and
      -- clear any accumulated "looks gone" misses.
      checked_at=excluded.scraped_at,
      refresh_misses=0
  `);
  const orgStmt = d.prepare(
    `INSERT INTO organizers (id, name, url, created_at)
     VALUES (:id, :name, :url, :created_at)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name,
       url=COALESCE(excluded.url, organizers.url)`,
  );
  const linkStmt = d.prepare(
    `INSERT OR IGNORE INTO event_organizers (fbid, organizer_id)
     VALUES (:fbid, :organizer_id)`,
  );
  // Other fbids already stored for this event's (title, start) — the signature
  // of a duplicate occurrence, whether from Facebook's recurring-event ids or
  // the same event surfaced by a different watched group/organizer.
  const twinStmt = d.prepare(
    `SELECT fbid FROM events
     WHERE title = :title AND start_ts = :start_ts
       AND fbid != :fbid`,
  );
  // Drop events hosted by an ignored organizer — they must never be persisted.
  const ignored = ignoredOrganizerIds();
  d.exec("BEGIN");
  let stored = 0;
  try {
    for (const e of events) {
      if ((e.organizers ?? []).some((o) => ignored.has(o.id))) continue;
      const twins = (
        twinStmt.all({
          title: e.title,
          start_ts: e.startTs,
          fbid: e.fbid,
        }) as unknown as Array<{ fbid: string }>
      ).map((r) => r.fbid);
      // A lower (canonical) fbid already owns this occurrence — drop the twin.
      if (twins.some((f) => f < e.fbid)) continue;
      stmt.run(rowParams(toRow(e)));
      stored++;
      // This event is canonical: absorb any higher-fbid twins already stored.
      for (const f of twins) if (f > e.fbid) mergeTwinInto(d, e.fbid, f);
      // `organizers` is absent on events built by older callers/tests — guard.
      for (const o of e.organizers ?? []) {
        orgStmt.run({
          id: o.id,
          name: o.name,
          url: o.url,
          created_at: e.scrapedAt,
        });
        linkStmt.run({ fbid: e.fbid, organizer_id: o.id });
      }
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return stored;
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
 * fbids of stored events whose date has *just* passed (within `lookbackDays`).
 * These are reschedule suspects: an event we recorded as over but that Facebook
 * still surfaces as a live link almost certainly had its date pushed back by the
 * organizer. The scraper unions this with — and lets it override — the
 * "already known, skip" set, so such an event is re-fetched and its new date
 * picked up. Bounded to a recent window so genuinely-finished events that linger
 * in the table (before purge) aren't re-fetched on every crawl forever; an event
 * that truly happened drops out of the group's listing, so the bound only caps
 * the rare feed-resurfacing case.
 */
export function rescheduleCandidateIds(
  nowTs: number,
  lookbackDays = 30,
): Set<string> {
  const d = getDb();
  const floor = nowTs - lookbackDays * 24 * 60 * 60;
  const rows = d
    .prepare(
      `SELECT fbid FROM events
       WHERE COALESCE(end_ts, start_ts) < :nowTs
         AND COALESCE(end_ts, start_ts) >= :floor`,
    )
    .all({ nowTs, floor }) as unknown as Array<{ fbid: string }>;
  return new Set(rows.map((r) => r.fbid));
}

// ── Freshness re-check ───────────────────────────────────────────────────────

/**
 * Enough of a stored event for the scraper to re-visit its page and put the
 * result back under the right source. Deliberately not a full AppEvent — the
 * re-check re-reads every other field off Facebook anyway.
 */
export interface StoredEventRef {
  fbid: string;
  title: string;
  startTs: number;
  source: string;
  sourceType: SourceType;
}

/**
 * How stale an upcoming event may get before we re-visit its page, by how soon
 * it starts. Imminent events are re-checked far more often than distant ones:
 * a date/venue change matters most (and is most likely to have just happened)
 * in the last days before an event, while something three months out can drift
 * for a fortnight without anyone being misled.
 *
 * Tuple order matters — first matching window wins.
 */
const REFRESH_TIERS: Array<{ withinDays: number; maxAgeHours: number }> = [
  { withinDays: 2, maxAgeHours: 6 },
  { withinDays: 7, maxAgeHours: 24 },
  { withinDays: 30, maxAgeHours: 72 },
  { withinDays: Infinity, maxAgeHours: 24 * 14 },
];

/**
 * Upcoming stored events that are due a freshness re-check, most-overdue first
 * and capped at `limit`.
 *
 * This is the answer to the failure this pass exists for: once an event is
 * stored, the ordinary crawl skips its detail page forever (see
 * `knownEventIds`), so an organizer moving the date, deleting an occurrence, or
 * adding new dates to a recurring series never reaches us. Re-visiting a
 * bounded, prioritized slice of stored events each crawl keeps them honest
 * without materially raising our Facebook request volume.
 *
 * "Due" = the row hasn't been verified within the {@link REFRESH_TIERS} budget
 * for its lead time.
 *
 * Ordering is by TIER first, then by how overdue the row is within that tier.
 * Sorting purely on how overdue each row is would be perverse under saturation:
 * overdue-ness is measured in seconds, so a distant event neglected for a month
 * (16 days past its 14-day budget) would outrank an event happening tomorrow
 * that's 12h past its 6h budget — starving exactly the events where a wrong
 * date does damage. Tier-first means imminent events are always served first,
 * and only leftover budget goes to the long tail.
 */
export function refreshDueRefs(nowTs: number, limit = 40): StoredEventRef[] {
  const d = getDb();
  // Build the tier ladder as a CASE so the whole policy runs in one query. Arms
  // are emitted in REFRESH_TIERS order and SQL takes the first match, so the
  // ladder reads exactly as the table declares it; the open-ended final tier
  // becomes the ELSE.
  const finite = REFRESH_TIERS.filter((t) => Number.isFinite(t.withinDays));
  const fallback = (REFRESH_TIERS.find((t) => !Number.isFinite(t.withinDays)) ??
    REFRESH_TIERS[REFRESH_TIERS.length - 1]).maxAgeHours * 3600;
  const budget =
    `CASE ${finite
      .map(
        (t) =>
          `WHEN (start_ts - :nowTs) < ${t.withinDays * 86400} THEN ${t.maxAgeHours * 3600}`,
      )
      .join(" ")} ELSE ${fallback} END`;
  const rows = d
    .prepare(
      `SELECT * FROM (
         SELECT fbid, title, start_ts, source, source_type,
                ${budget} AS tier_budget,
                (:nowTs - COALESCE(checked_at, scraped_at)) - ${budget} AS overdue_by
         FROM events
         WHERE COALESCE(end_ts, start_ts) >= :nowTs
       )
       WHERE overdue_by >= 0
       ORDER BY tier_budget ASC, overdue_by DESC
       LIMIT :limit`,
    )
    .all({ nowTs, limit }) as unknown as Array<{
    fbid: string;
    title: string;
    start_ts: number;
    source: string;
    source_type: SourceType;
  }>;
  return rows.map((r) => ({
    fbid: r.fbid,
    title: r.title,
    startTs: r.start_ts,
    source: r.source,
    sourceType: r.source_type,
  }));
}

/**
 * Refs for specific stored events, whatever their freshness. Backs re-checking
 * one event someone has reported as wrong, bypassing the due-by-tier policy.
 * Unknown ids are silently skipped.
 */
export function refsForIds(ids: string[]): StoredEventRef[] {
  if (ids.length === 0) return [];
  const d = getDb();
  const placeholders = ids.map((_, i) => `:f${i}`).join(", ");
  const params: Record<string, string> = {};
  ids.forEach((id, i) => (params[`f${i}`] = id));
  const rows = d
    .prepare(
      `SELECT fbid, title, start_ts, source, source_type FROM events
       WHERE fbid IN (${placeholders})`,
    )
    .all(params) as unknown as Array<{
    fbid: string;
    title: string;
    start_ts: number;
    source: string;
    source_type: SourceType;
  }>;
  return rows.map((r) => ({
    fbid: r.fbid,
    title: r.title,
    startTs: r.start_ts,
    source: r.source,
    sourceType: r.source_type,
  }));
}

/**
 * Stamp `fbid` as verified-present right now and clear its miss counter.
 * Used when a re-check reached the page but produced no event rows of its own
 * (an upsert already does this for rows it writes).
 */
export function markEventChecked(fbid: string, checkedAt: number): void {
  getDb()
    .prepare(
      `UPDATE events SET checked_at = :checkedAt, refresh_misses = 0
       WHERE fbid = :fbid`,
    )
    .run({ fbid, checkedAt });
}

/**
 * Record that a re-check found no event at `fbid`, returning the new
 * consecutive-miss count. Deliberately does NOT delete: a stripped page is also
 * what Facebook throttling looks like, so the caller waits for corroboration
 * (see {@link deleteEventIfMissing}) rather than trusting one bad reading.
 */
export function markEventMissed(fbid: string, checkedAt: number): number {
  const d = getDb();
  d.prepare(
    `UPDATE events
     SET checked_at = :checkedAt, refresh_misses = refresh_misses + 1
     WHERE fbid = :fbid`,
  ).run({ fbid, checkedAt });
  const row = d
    .prepare(`SELECT refresh_misses AS n FROM events WHERE fbid = :fbid`)
    .get({ fbid }) as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * Drop `fbid` once it has gone missing `threshold` re-checks in a row — i.e.
 * Facebook has independently told us more than once that the event no longer
 * exists. Returns whether the row was removed.
 */
export function deleteEventIfMissing(fbid: string, threshold = 2): boolean {
  const d = getDb();
  const row = d
    .prepare(`SELECT refresh_misses AS n FROM events WHERE fbid = :fbid`)
    .get({ fbid }) as { n: number } | undefined;
  if (!row || row.n < threshold) return false;
  return deleteEvent(fbid);
}

/**
 * Drop `fbid` and its tag/organizer rows outright. Returns whether a row was
 * removed.
 *
 * Unlike {@link deleteEventIfMissing} this needs no corroboration, so it's for
 * verdicts Facebook states positively — a cancelled event, whose page loads
 * perfectly and says so. "Not found" is never that: it's indistinguishable from
 * throttling, which is why it goes through the miss counter instead.
 */
export function deleteEvent(fbid: string): boolean {
  const d = getDb();
  const exists = d.prepare(`SELECT 1 FROM events WHERE fbid = :fbid`).get({ fbid });
  if (!exists) return false;
  d.exec("BEGIN");
  try {
    d.prepare(`DELETE FROM event_tags WHERE fbid = :fbid`).run({ fbid });
    d.prepare(`DELETE FROM event_organizers WHERE fbid = :fbid`).run({ fbid });
    d.prepare(`DELETE FROM events WHERE fbid = :fbid`).run({ fbid });
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return true;
}

/**
 * Retire `aliasId` — an fbid that Facebook resolves to a different event, which
 * is how a recurring series' ROOT id behaves: `/events/<root>/` redirects to
 * whichever occurrence is next, so a row stored under the root shows a date
 * that silently changes out from under it and duplicates the real occurrence.
 *
 * Unlike a missing event this needs no corroboration — the redirect target is
 * unambiguous. Any tags/organizers on the alias are folded into `canonicalId`
 * when we hold that row, so a hand-tagged alias doesn't lose its tags. Returns
 * whether a row was removed.
 */
export function foldAliasEvent(aliasId: string, canonicalId: string): boolean {
  const d = getDb();
  const exists = d
    .prepare(`SELECT 1 FROM events WHERE fbid = :fbid`)
    .get({ fbid: aliasId });
  if (!exists) return false;
  const haveCanonical =
    d.prepare(`SELECT 1 FROM events WHERE fbid = :fbid`).get({ fbid: canonicalId }) !==
    undefined;
  d.exec("BEGIN");
  try {
    if (haveCanonical) {
      mergeTwinInto(d, canonicalId, aliasId);
    } else {
      d.prepare(`DELETE FROM event_tags WHERE fbid = :fbid`).run({ fbid: aliasId });
      d.prepare(`DELETE FROM event_organizers WHERE fbid = :fbid`).run({
        fbid: aliasId,
      });
      d.prepare(`DELETE FROM events WHERE fbid = :fbid`).run({ fbid: aliasId });
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return true;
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

/** Whether `fbid` was already published to the channel `chatId`. */
export function isLinkPublished(chatId: string, fbid: string): boolean {
  const d = getDb();
  const row = d
    .prepare(`SELECT 1 FROM published_links WHERE chat_id = :c AND fbid = :f`)
    .get({ c: chatId, f: fbid });
  return row !== undefined;
}

/**
 * Mark `fbid` as published to channel `chatId`. INSERT OR IGNORE, so re-marking
 * is a no-op. Returns true if this was the first time (a row was inserted).
 */
export function recordPublishedLink(
  chatId: string,
  fbid: string,
  publishedAt: number,
): boolean {
  const d = getDb();
  const res = d
    .prepare(
      `INSERT OR IGNORE INTO published_links (chat_id, fbid, published_at)
       VALUES (:c, :f, :t)`,
    )
    .run({ c: chatId, f: fbid, t: publishedAt });
  return Number(res.changes) > 0;
}

/** Release a published-link claim (used to roll back when a send fails). */
export function deletePublishedLink(chatId: string, fbid: string): void {
  getDb()
    .prepare(`DELETE FROM published_links WHERE chat_id = :c AND fbid = :f`)
    .run({ c: chatId, f: fbid });
}

// ── Publishers (Telegram channels) ───────────────────────────────────────────

/** Every publisher, newest first. */
export function listPublishers(): Publisher[] {
  const rows = getDb()
    .prepare(`SELECT * FROM publishers ORDER BY created_at DESC`)
    .all() as unknown as PublisherRow[];
  return rows.map(publisherFromRow);
}

export function getPublisher(id: string): Publisher | null {
  const row = getDb()
    .prepare(`SELECT * FROM publishers WHERE id = :id`)
    .get({ id }) as unknown as PublisherRow | undefined;
  return row ? publisherFromRow(row) : null;
}

/** Insert a new publisher (backfill pending). Returns the stored row. */
export function insertPublisher(
  p: Omit<Publisher, "backfilledAt">,
): Publisher {
  getDb()
    .prepare(
      `INSERT INTO publishers
         (id, label, bot_token, chat_id, bot_username, sources, active, created_at)
       VALUES (:id, :label, :bot_token, :chat_id, :bot_username, :sources, :active, :created_at)`,
    )
    .run({
      id: p.id,
      label: p.label,
      bot_token: p.botToken,
      chat_id: p.chatId,
      bot_username: p.botUsername,
      sources: JSON.stringify(p.sources),
      active: p.active ? 1 : 0,
      created_at: p.createdAt,
    });
  return getPublisher(p.id)!;
}

/** Patch a publisher's mutable fields. Returns the updated row (or null). */
export function updatePublisher(
  id: string,
  patch: Partial<Pick<Publisher, "label" | "chatId" | "sources" | "active" | "backfilledAt">>,
): Publisher | null {
  const existing = getPublisher(id);
  if (!existing) return null;
  const next = { ...existing, ...patch };
  getDb()
    .prepare(
      `UPDATE publishers SET label = :label, chat_id = :chat_id, sources = :sources,
         active = :active, backfilled_at = :backfilled_at WHERE id = :id`,
    )
    .run({
      id,
      label: next.label,
      chat_id: next.chatId,
      sources: JSON.stringify(next.sources),
      active: next.active ? 1 : 0,
      backfilled_at: next.backfilledAt,
    });
  return getPublisher(id);
}

/** Delete a publisher. Returns whether a row existed. Its published_links stay
 *  so re-creating a channel for the same chat won't re-spam already-posted events. */
export function deletePublisher(id: string): boolean {
  const res = getDb().prepare(`DELETE FROM publishers WHERE id = :id`).run({ id });
  return Number(res.changes) > 0;
}

/**
 * Upcoming events (not yet ended) whose `source` is one of `sources`, soonest
 * first — the set a publisher backfills and shows on its calendar subpage.
 */
export function upcomingEventsForSources(
  sources: string[],
  nowTs: number,
): AppEvent[] {
  if (sources.length === 0) return [];
  const d = getDb();
  const placeholders = sources.map((_, i) => `:s${i}`).join(", ");
  const params: Record<string, string | number> = { now: nowTs };
  sources.forEach((s, i) => (params[`s${i}`] = s));
  const rows = d
    .prepare(
      `SELECT * FROM events
       WHERE source IN (${placeholders})
         AND COALESCE(end_ts, start_ts) >= :now
       ORDER BY start_ts ASC`,
    )
    .all(params) as unknown as EventRow[];
  const events = rows.map(fromRow);
  attachTags(events);
  return events;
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
    d.prepare(
      `DELETE FROM event_organizers WHERE fbid IN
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
      d.prepare(
        `DELETE FROM event_organizers WHERE fbid IN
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

/**
 * Cities currently in use, each with its event count, most events first.
 * Spelling variants are merged by {@link cityKey} (so "Poznań"/"Poznan" count
 * as one) and the most common spelling wins as the display label. The `key` is
 * the stable filter token shared with the calendar's per-event matching.
 */
export function cityCounts(): Array<{ city: string; key: string; count: number }> {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT city, lat, lng, COUNT(*) AS count FROM events GROUP BY city, lat, lng`,
    )
    .all() as unknown as Array<{
      city: string | null;
      lat: number | null;
      lng: number | null;
      count: number;
    }>;
  // Merge spelling variants under one folded key, keeping the most-used spelling.
  const merged = new Map<
    string,
    { key: string; count: number; labels: Map<string, number> }
  >();
  // Each row is filed under its filter city (a metro area when its coordinates
  // fall inside one), the same mapping the calendar's per-event matching uses.
  let noCityCount = 0;
  for (const row of rows) {
    const city = filterCity(row.city, row.lat, row.lng);
    const count = row.count;
    if (!city) {
      noCityCount += count;
      continue;
    }
    const key = cityKey(city);
    const entry = merged.get(key) ?? { key, count: 0, labels: new Map() };
    entry.count += count;
    entry.labels.set(city, (entry.labels.get(city) ?? 0) + count);
    merged.set(key, entry);
  }
  const cities = [...merged.values()]
    .map((e) => {
      const city = [...e.labels.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      )[0][0];
      return { city, key: e.key, count: e.count };
    })
    .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city));

  // Events whose location yields no city (Google-Maps links, online, junk) get
  // a trailing "(brak miasta)" chip so they can still be included when filtering.
  if (noCityCount > 0) {
    cities.push({ city: "(brak miasta)", key: NO_CITY_KEY, count: noCityCount });
  }
  return cities;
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
 * All events hosted by one organizer, newest first, with their tags attached.
 * Mirrors {@link eventsForSource} but joins via event_organizers — used to
 * unfold an organizer's events for per-event tagging on the organizers page.
 */
export function eventsForOrganizer(id: string): AppEvent[] {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT e.* FROM events e
       JOIN event_organizers eo ON eo.fbid = e.fbid
       WHERE eo.organizer_id = :id
       ORDER BY e.start_ts DESC`,
    )
    .all({ id }) as unknown as EventRow[];
  const events = rows.map(fromRow);
  attachTags(events);
  return events;
}

/**
 * Events upserted at or after `sinceTs` (epoch seconds), most-recently-scraped
 * first. Drives the organizers page's "fetched in the last hour" panel.
 */
export function eventsScrapedSince(sinceTs: number): AppEvent[] {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT * FROM events WHERE scraped_at >= :since
       ORDER BY scraped_at DESC, start_ts DESC`,
    )
    .all({ since: sinceTs }) as unknown as EventRow[];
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

// ── Organizers ───────────────────────────────────────────────────────────────

/** An organizer plus its current event count + default tags. */
export interface OrganizerCount {
  id: string;
  name: string;
  url: string | null;
  tags: string[];
  /** Events currently stored that this organizer hosts. */
  count: number;
  /** When true, the organizer is ignored (events deleted, future ones dropped). */
  ignored: boolean;
}

/** Parse a JSON-array tags column into a clean string[] (malformed → []). */
function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t) => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Organizers that host at least one currently-stored event (most events first),
 * PLUS any ignored organizer even with zero events — so an ignored organizer
 * (whose events were deleted) still shows on the page and can be restored.
 * Ignored ones sort last. `count` is the number of currently-stored events.
 */
export function listOrganizers(): OrganizerCount[] {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT o.id AS id, o.name AS name, o.url AS url, o.tags AS tags,
              o.ignored AS ignored,
              (SELECT COUNT(*) FROM event_organizers eo
               JOIN events e ON e.fbid = eo.fbid
               WHERE eo.organizer_id = o.id) AS count
       FROM organizers o
       WHERE o.ignored = 1
          OR EXISTS (SELECT 1 FROM event_organizers eo
                     JOIN events e ON e.fbid = eo.fbid
                     WHERE eo.organizer_id = o.id)
       ORDER BY o.ignored ASC, count DESC, o.name ASC`,
    )
    .all() as unknown as Array<{
    id: string;
    name: string;
    url: string | null;
    tags: string;
    ignored: number;
    count: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    url: r.url,
    tags: parseTagsJson(r.tags),
    count: r.count,
    ignored: r.ignored !== 0,
  }));
}

/** One organizer with its default tags + ignored flag, or null. */
export function getOrganizer(id: string): {
  id: string;
  name: string;
  url: string | null;
  tags: string[];
  ignored: boolean;
} | null {
  const d = getDb();
  const row = d
    .prepare(`SELECT id, name, url, tags, ignored FROM organizers WHERE id = :id`)
    .get({ id }) as unknown as
    | { id: string; name: string; url: string | null; tags: string; ignored: number }
    | undefined;
  return row
    ? {
        id: row.id,
        name: row.name,
        url: row.url,
        tags: parseTagsJson(row.tags),
        ignored: row.ignored !== 0,
      }
    : null;
}

/**
 * Set an organizer's `ignored` flag. When ignoring, also delete every event it
 * hosts (cascading their tags and organizer links) — an ignored organizer's
 * events are removed from the calendar. Returns the number of events deleted,
 * or null when the organizer is unknown. (Future events it hosts are dropped at
 * persist time; see {@link ignoredOrganizerIds} + {@link upsertEvents}.)
 */
export function setOrganizerIgnored(
  id: string,
  ignored: boolean,
): { deleted: number } | null {
  const d = getDb();
  const exists = d.prepare(`SELECT 1 FROM organizers WHERE id = :id`).get({ id });
  if (!exists) return null;
  let deleted = 0;
  d.exec("BEGIN");
  try {
    d.prepare(`UPDATE organizers SET ignored = :ig WHERE id = :id`).run({
      ig: ignored ? 1 : 0,
      id,
    });
    if (ignored) {
      const fbids = (
        d
          .prepare(`SELECT fbid FROM event_organizers WHERE organizer_id = :id`)
          .all({ id }) as unknown as Array<{ fbid: string }>
      ).map((r) => r.fbid);
      if (fbids.length > 0) {
        const ph = fbids.map((_, i) => `:f${i}`).join(", ");
        const params: Record<string, string> = {};
        fbids.forEach((f, i) => (params[`f${i}`] = f));
        d.prepare(`DELETE FROM event_tags WHERE fbid IN (${ph})`).run(params);
        d.prepare(`DELETE FROM event_organizers WHERE fbid IN (${ph})`).run(params);
        deleted = Number(
          d.prepare(`DELETE FROM events WHERE fbid IN (${ph})`).run(params).changes,
        );
      }
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return { deleted };
}

/** Ids of organizers currently ignored — used by the upsert to drop their events. */
export function ignoredOrganizerIds(): Set<string> {
  const rows = getDb()
    .prepare(`SELECT id FROM organizers WHERE ignored = 1`)
    .all() as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/** Replace an organizer's default tags. Returns the cleaned set (or null if unknown). */
export function setOrganizerTags(id: string, tags: string[]): string[] | null {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  const info = getDb()
    .prepare(`UPDATE organizers SET tags = :tags WHERE id = :id`)
    .run({ tags: JSON.stringify(clean), id });
  return Number(info.changes) > 0 ? clean : null;
}

/**
 * Add `tags` to every event this organizer hosts (union — existing event tags
 * are kept). Mirrors {@link applyTagsToSource} but joins via event_organizers.
 * Returns the number of (event, tag) rows newly inserted.
 */
export function applyTagsToOrganizer(id: string, tags: string[]): number {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  if (clean.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO event_tags (fbid, tag)
     SELECT fbid, :tag FROM event_organizers WHERE organizer_id = :id`,
  );
  let inserted = 0;
  d.exec("BEGIN");
  try {
    for (const tag of clean) inserted += Number(stmt.run({ id, tag }).changes);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return inserted;
}

/** Remove a tag from every event this organizer hosts. Returns rows deleted. */
export function removeTagFromOrganizer(id: string, tag: string): number {
  const info = getDb()
    .prepare(
      `DELETE FROM event_tags WHERE tag = :tag AND fbid IN
         (SELECT fbid FROM event_organizers WHERE organizer_id = :id)`,
    )
    .run({ id, tag });
  return Number(info.changes);
}

/**
 * Materialize every organizer's default tags onto its events (union). Called at
 * the end of a scrape so newly scraped events inherit their host's tags, the
 * same way source tags are applied. Returns total (event, tag) rows inserted.
 */
export function applyAllOrganizerTags(): number {
  const d = getDb();
  const rows = d
    .prepare(`SELECT id, tags FROM organizers WHERE tags != '[]'`)
    .all() as unknown as Array<{ id: string; tags: string }>;
  let inserted = 0;
  for (const r of rows) inserted += applyTagsToOrganizer(r.id, parseTagsJson(r.tags));
  return inserted;
}

/**
 * Events that have a URL but no organizer recorded yet — the work-list for the
 * organizer backfill, which re-fetches each detail page to extract its host(s).
 */
export function eventsMissingOrganizers(): Array<{ fbid: string; url: string }> {
  const d = getDb();
  return d
    .prepare(
      `SELECT fbid, url FROM events
       WHERE url IS NOT NULL
         AND fbid NOT IN (SELECT fbid FROM event_organizers)
       ORDER BY start_ts DESC`,
    )
    .all() as unknown as Array<{ fbid: string; url: string }>;
}

/** Upsert organizers + their links for a single event (used by the backfill). */
export function persistEventOrganizers(
  fbid: string,
  organizers: Organizer[],
  nowTs: number,
): number {
  if (organizers.length === 0) return 0;
  const d = getDb();
  const orgStmt = d.prepare(
    `INSERT INTO organizers (id, name, url, created_at)
     VALUES (:id, :name, :url, :created_at)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name,
       url=COALESCE(excluded.url, organizers.url)`,
  );
  const linkStmt = d.prepare(
    `INSERT OR IGNORE INTO event_organizers (fbid, organizer_id)
     VALUES (:fbid, :organizer_id)`,
  );
  let linked = 0;
  d.exec("BEGIN");
  try {
    for (const o of organizers) {
      orgStmt.run({ id: o.id, name: o.name, url: o.url, created_at: nowTs });
      linked += Number(linkStmt.run({ fbid, organizer_id: o.id }).changes);
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return linked;
}

// ── Scrape run stats ─────────────────────────────────────────────────────────

export type ScrapeRunKind =
  | "cron"
  | "sync"
  | "organizer-fetch"
  | "group-fetch"
  | "refresh";
export type ScrapeRunStatus = "running" | "ok" | "error";

/** A scrape run with its fetched-event count, for the stats page. */
export interface ScrapeRun {
  id: number;
  kind: ScrapeRunKind;
  label: string | null;
  /** Link for the label (organizer profile URL for fetches); null otherwise. */
  labelUrl: string | null;
  startedAt: number;
  finishedAt: number | null;
  status: ScrapeRunStatus;
  /** Rows newly inserted into `events` by this run. */
  eventsNew: number;
  error: string | null;
  /** How many events this run fetched (snapshot rows). */
  eventsFetched: number;
}

/** A snapshot of one event a run fetched (survives later event purges/edits). */
export interface RunEvent {
  fbid: string;
  title: string;
  startTs: number;
  url: string | null;
}

/** Open a new scrape-run record (status 'running'); returns its id. */
export function startScrapeRun(
  kind: ScrapeRunKind,
  label: string | null,
  startedAt: number,
  labelUrl: string | null = null,
): number {
  const info = getDb()
    .prepare(
      `INSERT INTO scrape_runs (kind, label, label_url, started_at, status, pid)
       VALUES (:kind, :label, :label_url, :started_at, 'running', :pid)`,
    )
    .run({
      kind,
      label,
      label_url: labelUrl,
      started_at: startedAt,
      pid: process.pid,
    });
  return Number(info.lastInsertRowid);
}

/** Close out a scrape-run record with its outcome. */
export function finishScrapeRun(
  id: number,
  status: ScrapeRunStatus,
  finishedAt: number,
  eventsNew: number,
  error: string | null,
): void {
  getDb()
    .prepare(
      `UPDATE scrape_runs
       SET status = :status, finished_at = :finished_at,
           events_new = :events_new, error = :error
       WHERE id = :id`,
    )
    .run({ id, status, finished_at: finishedAt, events_new: eventsNew, error });
}

/**
 * Close out scrape runs still marked 'running' that started more than
 * `maxAgeSec` ago — they're zombies, not work in progress.
 *
 * A run row is only ever closed by the process that opened it, so anything
 * that kills that process mid-crawl (a `tsx watch` reload on a source edit, a
 * crash, a reboot) strands the row at 'running' forever. Left alone those rows
 * make the stats page claim a scrape is in flight and, worse, hide the fact
 * that a scheduled crawl never actually completed. Returns rows reaped.
 */
export function reapStuckRuns(nowTs: number, maxAgeSec = 2 * 60 * 60): number {
  const info = getDb()
    .prepare(
      `UPDATE scrape_runs
       SET status = 'error', finished_at = :nowTs,
           error = COALESCE(error, :err)
       WHERE status = 'running' AND started_at < :cutoff`,
    )
    .run({ nowTs, cutoff: nowTs - maxAgeSec, err: INTERRUPTED_ERROR });
  return Number(info.changes);
}

/**
 * The error text a reaped run carries. Also the marker
 * {@link countInterruptedRuns} matches on, so the two must agree — an
 * interruption is the one failure with no stack of its own to record.
 */
export const INTERRUPTED_ERROR =
  "interrupted — the process died before the run finished";

/** A run closed out by {@link reapDeadRuns}. */
export interface ReapedRun {
  id: number;
  kind: ScrapeRunKind;
  startedAt: number;
}

/** Whether a process id is still running. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 = existence check, doesn't kill
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to another user — alive, just not ours.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Close out 'running' rows whose owning process is gone, and return them.
 *
 * This is {@link reapStuckRuns}'s precise counterpart. The age-based reaper has
 * to wait out its grace period before it can tell a zombie from a long crawl,
 * which means a run killed seconds into a restart still reads as in-flight for
 * hours. The pid answers it immediately: a run whose owner no longer exists can
 * never be finished, whatever its age. Age remains the backstop for rows with
 * no pid (written before the column existed) and for the vanishing case of a
 * recycled pid.
 *
 * Rows owned by THIS process are never touched — mid-life that's the crawl
 * we're running right now.
 *
 * `isAlive` is injectable for tests; it defaults to a real liveness check.
 */
export function reapDeadRuns(
  nowTs: number,
  isAlive: (pid: number) => boolean = pidAlive,
): ReapedRun[] {
  const d = getDb();
  const rows = d
    .prepare(
      `SELECT id, kind, started_at AS startedAt, pid FROM scrape_runs
       WHERE status = 'running' AND pid IS NOT NULL`,
    )
    .all() as unknown as Array<ReapedRun & { pid: number }>;
  const dead = rows.filter((r) => r.pid !== process.pid && !isAlive(r.pid));
  if (dead.length === 0) return [];

  const stmt = d.prepare(
    `UPDATE scrape_runs
     SET status = 'error', finished_at = :nowTs, error = COALESCE(error, :err)
     WHERE id = :id AND status = 'running'`,
  );
  d.exec("BEGIN");
  try {
    for (const r of dead) stmt.run({ nowTs, err: INTERRUPTED_ERROR, id: r.id });
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return dead.map(({ id, kind, startedAt }) => ({ id, kind, startedAt }));
}

/**
 * How many runs of `kind` since `sinceTs` were interrupted rather than failing
 * on their own. Bounds the automatic retry: something that kills every crawl
 * (a reload loop, a machine shutting down repeatedly) must not have us start a
 * fresh crawl each time it happens.
 */
export function countInterruptedRuns(
  kind: ScrapeRunKind,
  sinceTs: number,
): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM scrape_runs
       WHERE kind = :kind AND status = 'error' AND started_at >= :since
         AND error = :err`,
    )
    .get({ kind, since: sinceTs, err: INTERRUPTED_ERROR }) as { n: number };
  return Number(row.n);
}

/**
 * When the newest run of `kind` STARTED (epoch seconds), successful or not, or
 * null if there has never been one. The catch-up check measures from here
 * rather than from the last success: a run that started is proof the scheduler
 * fired, which is the thing we're looking for gaps in.
 */
export function lastRunStartedAt(kind: ScrapeRunKind = "cron"): number | null {
  const row = getDb()
    .prepare(`SELECT MAX(started_at) AS ts FROM scrape_runs WHERE kind = :kind`)
    .get({ kind }) as { ts: number | null } | undefined;
  return row?.ts ?? null;
}

/**
 * When the newest successful run of `kind` finished (epoch seconds), or null if
 * there has never been one. Drives the staleness watchdog: a scraper that has
 * stopped producing is the failure that matters, however it's failing.
 */
export function lastSuccessfulRunAt(kind: ScrapeRunKind = "cron"): number | null {
  const row = getDb()
    .prepare(
      `SELECT MAX(finished_at) AS ts FROM scrape_runs
       WHERE kind = :kind AND status = 'ok' AND finished_at IS NOT NULL`,
    )
    .get({ kind }) as { ts: number | null } | undefined;
  return row?.ts ?? null;
}

/** Snapshot the events a run fetched. INSERT OR IGNORE (idempotent per batch). */
export function addRunEvents(runId: number, events: AppEvent[]): number {
  if (events.length === 0) return 0;
  const d = getDb();
  const stmt = d.prepare(
    `INSERT OR IGNORE INTO scrape_run_events (run_id, fbid, title, start_ts, url)
     VALUES (:run_id, :fbid, :title, :start_ts, :url)`,
  );
  let added = 0;
  d.exec("BEGIN");
  try {
    for (const e of events)
      added += Number(
        stmt.run({
          run_id: runId,
          fbid: e.fbid,
          title: e.title,
          start_ts: e.startTs,
          url: e.url,
        }).changes,
      );
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  return added;
}

/** Recent scrape runs, newest first, each with its fetched-event count. */
export function recentScrapeRuns(limit = 50): ScrapeRun[] {
  const rows = getDb()
    .prepare(
      `SELECT r.id, r.kind, r.label, r.label_url, r.started_at, r.finished_at,
              r.status, r.events_new, r.error,
              (SELECT COUNT(*) FROM scrape_run_events e WHERE e.run_id = r.id)
                AS events_fetched
       FROM scrape_runs r
       ORDER BY r.started_at DESC, r.id DESC
       LIMIT :limit`,
    )
    .all({ limit }) as unknown as Array<{
    id: number;
    kind: ScrapeRunKind;
    label: string | null;
    label_url: string | null;
    started_at: number;
    finished_at: number | null;
    status: ScrapeRunStatus;
    events_new: number;
    error: string | null;
    events_fetched: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    label: r.label,
    labelUrl: r.label_url,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    status: r.status,
    eventsNew: r.events_new,
    error: r.error,
    eventsFetched: r.events_fetched,
  }));
}

/** The events one run fetched (snapshot), newest start first. */
export function runEvents(runId: number): RunEvent[] {
  const rows = getDb()
    .prepare(
      `SELECT fbid, title, start_ts, url FROM scrape_run_events
       WHERE run_id = :run_id ORDER BY start_ts DESC`,
    )
    .all({ run_id: runId }) as unknown as Array<{
    fbid: string;
    title: string;
    start_ts: number;
    url: string | null;
  }>;
  return rows.map((r) => ({
    fbid: r.fbid,
    title: r.title,
    startTs: r.start_ts,
    url: r.url,
  }));
}

/** Close the connection (used by tests/CLI to flush cleanly). */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
