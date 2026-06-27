import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config.js";
import {
  migrate,
  upsertEvents,
  countEvents,
  closeDb,
  distinctSources,
  purgeSourcesNotIn,
  knownEventIds,
  knownPastEventIds,
  rescheduleCandidateIds,
  recordPastEvents,
  activeSources,
  listSources,
  applyTagsToSource,
  applyAllOrganizerTags,
  sourcesByStaleness,
  markSourceScraped,
  startScrapeRun,
  finishScrapeRun,
  addRunEvents,
  type ScrapeRunKind,
} from "../db.js";
import type { AppEvent, Source } from "../models.js";
import { FbClient, FbSessionError } from "./fb-client.js";
import { publishNewEvent, flushPublishers } from "../telegram.js";

// Re-exported for callers that catch a dead-session crawl (e.g. cron's retry).
export { FbSessionError };

/**
 * How many sources to scrape at once. Each runs on its own page within the one
 * shared (logged-in) browser context. Kept low to bound Facebook request rate
 * and ban risk — raising this makes a run faster but more conspicuous.
 */
const SCRAPE_CONCURRENCY = 1;

/**
 * The shared, reusable Facebook client that does the actual crawling — opening
 * the logged-in session, visiting each source, and notifying us of new events.
 * This module wires it to the DB (persistence, dedupe, tags, run stats); cron.ts
 * drives its {@link FbClient.start} scheduler. One instance so its in-flight
 * guard is the single source of truth for "is a crawl running".
 */
export const fbClient = new FbClient({
  frequency: config.CRON_SCHEDULE,
  concurrency: SCRAPE_CONCURRENCY,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Shared, concurrent sink that persists items in the background as they stream
 * in. Every worker pushes items the instant it produces them; a background loop
 * persists them in batches of {@link BatchSink.BATCH} via the `flush` function.
 * This decouples persistence from per-source completion, so items gathered
 * before a source aborts mid-loop (the 5-fail throttle bail) survive — the old
 * per-source persist dropped everything a bailed source had collected.
 *
 * Pushes are plain Array.push and the flush fns (recordPastEvents / upsertEvents)
 * are synchronous node:sqlite writes, so under single-threaded JS the background
 * flush can't interleave with a worker mid-push. `flush` returns the number of
 * rows newly persisted; close() reports the running total.
 *
 * Full batches flush as soon as they fill; a partial batch flushes once it's
 * been buffered for {@link BatchSink.MAX_HOLD_MS} (so a slow trickle — e.g. a
 * few kept events per source after dedup — still gets persisted and logged
 * promptly rather than sitting until close()).
 */
class BatchSink<T> {
  static readonly BATCH = 10;
  static readonly MAX_HOLD_MS = 5000;
  private readonly buf: T[] = [];
  private stopped = false;
  private persisted = 0;
  private seen = 0; // items pushed (for the persistence log)
  private lastFlush = Date.now();
  private readonly loop: Promise<void>;

  constructor(
    private readonly label: string,
    private readonly flush: (batch: T[]) => number,
  ) {
    this.loop = this.drain();
  }

  /** Queue an item; called from any worker the moment it's produced. */
  push(item: T): void {
    this.buf.push(item);
    this.seen++;
  }

  /** Flush one batch and log what landed (and what's still buffered). */
  private flushBatch(batch: T[]): void {
    const newRows = this.flush(batch);
    this.persisted += newRows;
    this.lastFlush = Date.now();
    console.log(
      `    · ${new Date().toLocaleTimeString()} [persist:${this.label}] ` +
        `flushed ${batch.length} (${newRows} new, ${this.persisted} persisted ` +
        `so far, ${this.buf.length} buffered)`,
    );
  }

  /**
   * Background persister: flush full batches as they accumulate, plus any
   * partial batch that's been buffered longer than MAX_HOLD_MS.
   */
  private async drain(): Promise<void> {
    while (!this.stopped) {
      while (this.buf.length >= BatchSink.BATCH) {
        this.flushBatch(this.buf.splice(0, BatchSink.BATCH));
      }
      if (
        this.buf.length > 0 &&
        Date.now() - this.lastFlush >= BatchSink.MAX_HOLD_MS
      ) {
        this.flushBatch(this.buf.splice(0));
      }
      await sleep(250);
    }
  }

  /** Stop the loop, persist the final partial batch, and return rows persisted. */
  async close(): Promise<number> {
    this.stopped = true;
    await this.loop;
    if (this.buf.length > 0) this.flushBatch(this.buf.splice(0));
    console.log(
      `    · ${new Date().toLocaleTimeString()} [persist:${this.label}] ` +
        `done — ${this.persisted} new row(s) from ${this.seen} item(s) seen`,
    );
    return this.persisted;
  }
}

/**
 * Crawl the given sources via {@link fbClient} and upsert their events. Returns
 * events upserted.
 *
 * The client opens ONE shared browser session and drives the crawl (concurrency,
 * throttle back-off, pacing, logged-out check); this function supplies the
 * DB-backed wiring through the client's listener:
 *
 * Persistence streams continuously: the listener pushes parsed events and
 * past-event ids into {@link BatchSink}s the moment the client reports them, and
 * a background loop persists every batch — so progress is never lost if the
 * crawl is interrupted or Facebook starts throttling mid-batch, down to
 * ids/events found before a source aborts mid-loop. DB writes are synchronous
 * node:sqlite calls, so concurrent workers can't interleave a transaction.
 */
async function scrapeAndStore(
  sources: Source[],
  runId?: number,
): Promise<number> {
  const nowTs = Math.floor(Date.now() / 1000);
  // Visit stalest sources first so coverage stays fair when a crawl is cut short
  // by throttling — the groups skipped last time are the ones scraped next.
  const channels = sourcesByStaleness(sources);
  const eventSink = new BatchSink<AppEvent>("events", (batch) => {
    // Snapshot what this run fetched for the stats page, then persist.
    if (runId !== undefined) addRunEvents(runId, batch);
    return upsertEvents(batch);
  });
  const pastSink = new BatchSink<string>("past", (batch) =>
    recordPastEvents(batch, nowTs),
  );
  let total = 0;

  try {
    await fbClient.crawlOnce({
      channels,
      nowTs,
      // Skip re-fetching events we already have, plus ones we previously fetched
      // and found already over — both are wasted detail-page loads.
      knownIds: () => new Set([...knownEventIds(), ...knownPastEventIds()]),
      // …but re-fetch the handful whose stored date just passed yet are still
      // listed: those are reschedule suspects, and skipping them would freeze
      // them on their old (now-past) date forever. See rescheduleCandidateIds.
      refetchIds: () => rescheduleCandidateIds(nowTs),
      listener: {
        // Events and past-event ids are streamed to their sinks the instant the
        // client parses them, mid-crawl. Each new event is also fanned out to
        // the Telegram publishers, which post the ones from their watched
        // groups/organizers (a no-op when none are configured).
        onEvent: (ev) => {
          eventSink.push(ev);
          publishNewEvent(ev);
        },
        onPast: (id) => pastSink.push(id),
        // Stamp each source as just-scraped so the next crawl orders it last. A
        // fresh per-source timestamp keeps ordering fair within a crawl too:
        // sources finished earlier read as staler than ones finished later.
        onSourceComplete: (res) =>
          markSourceScraped(res.source, Math.floor(Date.now() / 1000)),
      },
    });
  } finally {
    // Stop the persisters and flush their final partial batches. The event
    // sink's running total is this function's return value.
    total = await eventSink.close();
    await pastSink.close();
    // Now that every scraped event is persisted, materialize each source's
    // default tags onto its events (union; new events inherit the group's tags).
    let tagged = 0;
    for (const s of sources)
      if (s.tags.length) tagged += applyTagsToSource(s.url, s.tags);
    if (tagged > 0) console.log(`✓ Applied ${tagged} group tag(s) to events.`);
    // Likewise materialize each organizer's default tags onto its events, so a
    // freshly scraped event inherits the tags of its host as well as its group.
    const orgTagged = applyAllOrganizerTags();
    if (orgTagged > 0)
      console.log(`✓ Applied ${orgTagged} organizer tag(s) to events.`);
    // Wait out any queued Telegram posts so a short-lived CLI run doesn't exit
    // before they're sent (best-effort; each post bounds its own request).
    await flushPublishers();
  }
  return total;
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

/**
 * Run a scrape under a recorded {@link startScrapeRun} so the stats page can
 * show when it ran and what it pulled. Marks the run ok/error on the way out.
 */
async function recordedScrape(
  kind: ScrapeRunKind,
  label: string | null,
  sources: Source[],
): Promise<number> {
  // For a single-source fetch (group or organizer) link the label to its URL.
  const labelUrl =
    kind === "organizer-fetch" || kind === "group-fetch"
      ? (sources[0]?.url ?? null)
      : null;
  const runId = startScrapeRun(kind, label, nowSec(), labelUrl);
  try {
    const n = await scrapeAndStore(sources, runId);
    finishScrapeRun(runId, "ok", nowSec(), n, null);
    return n;
  } catch (err) {
    finishScrapeRun(runId, "error", nowSec(), 0, (err as Error)?.message ?? String(err));
    throw err;
  }
}

/**
 * Full scrape of every watchlist source (used by cron and `npm run scrape`).
 * Also purges events from sources no longer in the watchlist so a full run
 * leaves the DB consistent with the file.
 */
export async function runScrape(): Promise<number> {
  migrate();
  const sources = activeSources();
  if (sources.length === 0) {
    console.warn(
      "⚠ No active sources. Add groups/organizers on the /admin page.",
    );
    return 0;
  }

  // Keep events of every KNOWN source (active or inactive) — only events whose
  // source was removed from the sources table entirely are purged. This lets
  // inactive sources (e.g. organizers fetched on demand) retain their events
  // without being re-scraped here (we only scrape `sources`, the active ones).
  const purged = purgeSourcesNotIn(listSources().map((s) => s.url));
  if (purged > 0) console.log(`✓ Purged ${purged} event(s) from dropped sources.`);

  console.log(`Scraping ${sources.length} source(s)…`);
  const n = await recordedScrape("cron", null, sources);
  console.log(`✓ Upserted ${n} event(s). Total in DB: ${countEvents()}.`);
  return n;
}

/**
 * Incremental sync after a watchlist edit: scrape ONLY sources not yet in the
 * DB (newly added groups) and purge events from sources removed from the
 * watchlist. Avoids re-scraping unchanged groups, keeping load + ban-risk low.
 *
 * Note: a previously-scraped source that yielded zero events isn't recorded in
 * the DB, so it counts as "new" and gets retried on each sync — harmless.
 */
export async function syncWatchlist(): Promise<{
  scraped: number;
  upserted: number;
  purged: number;
}> {
  migrate();
  const sources = activeSources();
  const have = new Set(distinctSources());

  // Purge keeps events of every known source (active or inactive); only sources
  // removed from the table entirely lose their events. We still only scrape new
  // ACTIVE sources below.
  const purged = purgeSourcesNotIn(listSources().map((s) => s.url));
  if (purged > 0)
    console.log(`✓ Purged ${purged} event(s) from dropped source(s).`);

  const toScrape = sources.filter((s) => !have.has(s.url));
  if (toScrape.length === 0) {
    console.log("No new sources to scrape.");
    console.log(`Total in DB: ${countEvents()}.`);
    return { scraped: 0, upserted: 0, purged };
  }

  console.log(`Scraping ${toScrape.length} new source(s)…`);
  const upserted = await recordedScrape("sync", null, toScrape);
  console.log(
    `✓ Upserted ${upserted} event(s) from ${toScrape.length} new source(s). ` +
      `Total in DB: ${countEvents()}.`,
  );
  return { scraped: toScrape.length, upserted, purged };
}

/**
 * Scrape a one-off set of sources on demand and upsert their events, WITHOUT
 * adding them to the watchlist or purging anything. Backs the organizers page's
 * "fetch all their events" button. Reuses the shared streaming pipeline, so the
 * passed source's tags are still materialized onto the events it yields.
 */
export async function scrapeSourcesOnce(
  sources: Source[],
  label?: string,
): Promise<number> {
  migrate();
  if (sources.length === 0) return 0;
  console.log(`On-demand scrape of ${sources.length} source(s)…`);
  // Record the run under the source's type so the stats page distinguishes a
  // single group fetch ("Grupa") from an organizer fetch ("Organizator").
  const kind = sources[0].type === "group" ? "group-fetch" : "organizer-fetch";
  const n = await recordedScrape(kind, label ?? null, sources);
  console.log(`✓ Upserted ${n} event(s). Total in DB: ${countEvents()}.`);
  return n;
}

/**
 * Single-run lock so two scrape processes can never run concurrently (which
 * would double Facebook request volume and raise ban risk). The lock lives next
 * to the DB and stores the owning PID; a stale lock from a dead process is
 * reclaimed automatically.
 */
export function acquireLock(): string {
  const lockPath = join(dirname(config.dbPath), "scrape.lock");
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, "utf8").trim());
    let alive = false;
    try {
      process.kill(pid, 0); // signal 0 = existence check, doesn't kill
      alive = true;
    } catch {
      alive = false;
    }
    if (alive) {
      throw new Error(
        `Another scrape is already running (pid ${pid}). ` +
          `If that's wrong, delete ${lockPath}.`,
      );
    }
    console.warn(`Reclaiming stale scrape lock from dead pid ${pid}.`);
  }
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, String(process.pid));
  return lockPath;
}

// CLI entrypoint. `--sync` does the incremental add/purge; default = full scrape.
const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const sync = process.argv.includes("--sync");
  let lockPath: string;
  try {
    lockPath = acquireLock();
  } catch (err) {
    console.error(String((err as Error).message));
    process.exit(1);
  }
  const release = () => {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      /* ignore */
    }
  };
  (sync ? syncWatchlist() : runScrape())
    .then(() => {
      release();
      closeDb();
    })
    .catch((err) => {
      console.error("Scrape failed:", err);
      release();
      closeDb();
      process.exit(1);
    });
}
