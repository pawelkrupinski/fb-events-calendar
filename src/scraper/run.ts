import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config, fbCookies } from "../config.js";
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
  refreshDueRefs,
  refsForIds,
  markEventChecked,
  markEventMissed,
  deleteEventIfMissing,
  deleteEvent,
  foldAliasEvent,
  markSourceScraped,
  startScrapeRun,
  finishScrapeRun,
  addRunEvents,
  type ScrapeRunKind,
} from "../db.js";
import type { AppEvent, Source } from "../models.js";
import { FbClient, FbSessionError } from "../../packages/fb-client/index.js";
import { type RefreshResult } from "../../packages/fb-fetch/index.js";
import { publishNewEvent, flushPublishers } from "../telegram.js";
import { ensureFreshSession } from "./fb-session.js";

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
 * This module wires it to the DB (persistence, dedupe, tags, run stats) and to
 * this app's config (session cookies, auto-refreshing them via the dedicated
 * browser profile — see fb-session.ts); cron.ts drives its {@link
 * FbClient.start} scheduler. One instance so its in-flight guard is the single
 * source of truth for "is a crawl running".
 */
export const fbClient = new FbClient({
  frequency: config.CRON_SCHEDULE,
  concurrency: SCRAPE_CONCURRENCY,
  // Read fresh on every browser open/replace, so a session rotated mid-crawl
  // (by prepareSession below, or externally) is picked up without restarting
  // this process.
  cookies: fbCookies,
  // Best-effort refresh from the dedicated login profile at the top of every
  // crawl, so an expired/rotated session cookie is recovered automatically.
  prepareSession: ensureFreshSession,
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
 * How many stored events one crawl re-checks for changes. Each is an extra
 * detail-page load on top of the crawl itself, so this is the knob that trades
 * calendar accuracy against Facebook request volume (and ban risk).
 *
 * Sized against demand rather than picked round: with the default 6-hourly
 * cron (4 crawls/day) and the tiers in `refreshDueRefs`, a calendar of ~200
 * upcoming events needs roughly 150 re-checks a day — dominated by the
 * <2-days tier, which comes due every crawl. 60 per crawl leaves comfortable
 * headroom as the calendar grows; if demand ever outruns it the tier-first
 * ordering degrades gracefully, delaying distant events rather than imminent
 * ones.
 */
const REFRESH_BATCH = 60;

/**
 * Delete a stored event only after this many consecutive re-checks found no
 * event at its id. One reading isn't enough: a throttled page is stripped of
 * event data exactly like a deleted one, and wrongly deleting a real event is
 * far worse than carrying a dead row for one more crawl.
 */
const MISS_THRESHOLD = 2;

/**
 * Apply the freshness pass's verdicts to the DB.
 *
 * Called after the event sink has flushed, so every occurrence the re-check
 * discovered (updated dates, brand-new dates of a recurring series) is already
 * stored — this function only handles the parts that need the whole batch or
 * that remove rows.
 *
 * The batch-level guard matters: if EVERY verdict came back gone/error we're
 * almost certainly looking at throttling or a session that died mid-crawl, not
 * at a group whose entire calendar was deleted. In that case we record nothing
 * and let the next crawl decide.
 */
function reconcileRefresh(results: RefreshResult[], nowTs: number): void {
  if (results.length === 0) return;
  // "cancelled" counts as conclusive: it comes from a page that parsed fully,
  // which is exactly what a throttled reply never does.
  const conclusive = results.filter(
    (r) => r.status === "ok" || r.status === "alias" || r.status === "cancelled",
  );
  if (conclusive.length === 0 && results.length >= 3) {
    console.warn(
      `⚠ Freshness re-check: all ${results.length} event(s) came back empty — ` +
        "treating as throttling, not deleting anything.",
    );
    return;
  }

  let removed = 0;
  let cancelled = 0;
  let folded = 0;
  let suspect = 0;
  for (const res of results) {
    // A cancelled occurrence reached through a series root: the root's own
    // verdict is "alias", but the page we were served is the cancelled date,
    // and no other verdict in this batch need mention it.
    if (res.cancelledId && res.status !== "cancelled") {
      if (deleteEvent(res.cancelledId)) {
        cancelled++;
        console.log(`  ↳ ${res.cancelledId} was cancelled on Facebook — removed.`);
      }
      recordPastEvents([res.cancelledId], nowTs);
    }
    switch (res.status) {
      case "ok":
        // The upsert already stamped checked_at for any row it wrote; this
        // covers the case where the event's own date is now in the past, so no
        // upcoming row was written for it.
        markEventChecked(res.fbid, nowTs);
        break;
      case "alias":
        // Facebook resolved this id to a different event — it's a series root,
        // never a real occurrence. The occurrence rows are already stored, so
        // retire the alias (folding its tags into the canonical row).
        if (res.canonicalId && foldAliasEvent(res.fbid, res.canonicalId)) {
          folded++;
          console.log(
            `  ↳ ${res.fbid} is an alias of ${res.canonicalId} — folded (series root).`,
          );
        }
        break;
      case "gone": {
        const misses = markEventMissed(res.fbid, nowTs);
        if (deleteEventIfMissing(res.fbid, MISS_THRESHOLD)) {
          removed++;
          console.log(`  ↳ ${res.fbid} no longer exists on Facebook — removed.`);
        } else {
          suspect++;
          console.log(
            `  ↳ ${res.fbid} not found (miss ${misses}/${MISS_THRESHOLD}) — kept for now.`,
          );
        }
        break;
      }
      case "cancelled":
        // Facebook states this positively on an otherwise intact page, so it
        // needs no corroboration — unlike "gone", which is indistinguishable
        // from being stonewalled. Remember the id in the past ledger too, or
        // the next crawl would see an unknown event still listed by its source
        // and put it straight back.
        if (deleteEvent(res.fbid)) {
          cancelled++;
          console.log(`  ↳ ${res.fbid} was cancelled on Facebook — removed.`);
        }
        recordPastEvents([res.fbid], nowTs);
        break;
      case "error":
        // Tells us nothing about the event; leave checked_at alone so it stays
        // due and gets retried on the next crawl.
        break;
    }
  }
  console.log(
    `✓ Freshness re-check: ${results.length} checked, ${folded} alias(es) folded, ` +
      `${removed} removed, ${cancelled} cancelled, ${suspect} suspect.`,
  );
}

/**
 * Crawl the given sources via {@link fbClient} and upsert their events. Returns
 * events upserted.
 *
 * The client owns the browser and drives the crawl (concurrency, throttle
 * back-off, pacing, logged-out check, and restarting a browser that dies
 * mid-crawl); this function supplies the DB-backed wiring through the client's
 * listener:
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
  refreshFresh = false,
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
  // Verdicts from the freshness pass. Collected rather than applied inline
  // because the delete decisions need to weigh the batch as a whole (see
  // reconcileRefresh) and must run after the event sink has flushed.
  const refreshResults: RefreshResult[] = [];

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
      // Re-visit a prioritized slice of events we already hold. Only a full
      // crawl does this: an on-demand or sync run is about a specific source,
      // and shouldn't spend its request budget re-checking unrelated events.
      refreshRefs: refreshFresh ? () => refreshDueRefs(nowTs, REFRESH_BATCH) : [],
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
        // Cancelled events are removed, not stored. The id also goes into the
        // past ledger — it's the crawl's "already dealt with, don't fetch
        // again" set, so without it every crawl would re-open the cancelled
        // page for as long as the source keeps listing it. (The trade: an event
        // Facebook later un-cancels won't come back on its own.)
        onCancelled: (id) => {
          if (deleteEvent(id)) console.log(`  ↳ ${id} is cancelled — removed.`);
          pastSink.push(id);
        },
        // A re-check's occurrences go through the same sinks as a fresh crawl's,
        // so corrected dates and newly-discovered dates of a recurring series
        // are persisted identically. Only occurrences that are still upcoming
        // become rows; a past one is stored ONLY if we already hold that row,
        // so an event whose date moved backwards gets corrected rather than
        // frozen, while past siblings never enter the calendar as new rows.
        onRefresh: (res) => {
          refreshResults.push(res);
          const past = new Set(res.pastIds);
          for (const ev of res.events) {
            if (!past.has(ev.fbid) || ev.fbid === res.fbid) eventSink.push(ev);
          }
          for (const id of res.pastIds) pastSink.push(id);
        },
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
    // Every occurrence the re-check found is now stored, so it's safe to apply
    // the verdicts that remove rows (alias folds merge into the canonical row).
    reconcileRefresh(refreshResults, nowTs);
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
  refreshFresh = false,
): Promise<number> {
  // For a single-source fetch (group or organizer) link the label to its URL.
  const labelUrl =
    kind === "organizer-fetch" || kind === "group-fetch"
      ? (sources[0]?.url ?? null)
      : null;
  const runId = startScrapeRun(kind, label, nowSec(), labelUrl);
  try {
    const n = await scrapeAndStore(sources, runId, refreshFresh);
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
  // Only the full scheduled crawl runs the freshness re-check — it's the one
  // that owns the whole calendar and runs on a predictable cadence.
  const n = await recordedScrape("cron", null, sources, true);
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
 * Run ONLY the freshness re-check, without crawling any source. Backs
 * `npm run refresh` and is handy right after noticing a wrong date: the pass
 * normally rides along with the scheduled crawl, but this lets it run now.
 *
 * `ids` re-checks exactly those events (ignoring the due-by-tier policy) —
 * useful for a specific event someone reports as wrong. Omit it to take the
 * next `limit` events the policy says are due.
 */
export async function refreshStoredEvents(
  limit = REFRESH_BATCH,
  ids?: string[],
): Promise<number> {
  migrate();
  const nowTs = nowSec();
  const refs = ids?.length ? refsForIds(ids) : refreshDueRefs(nowTs, limit);
  if (refs.length === 0) {
    console.log("Nothing due for a freshness re-check.");
    return 0;
  }

  const runId = startScrapeRun("refresh", `${refs.length} wydarzeń`, nowTs, null);
  const results: RefreshResult[] = [];
  const eventSink = new BatchSink<AppEvent>("events", (batch) => {
    addRunEvents(runId, batch);
    return upsertEvents(batch);
  });
  const pastSink = new BatchSink<string>("past", (batch) =>
    recordPastEvents(batch, nowTs),
  );
  let stored = 0;
  try {
    await fbClient.crawlOnce({
      channels: [],
      nowTs,
      refreshRefs: refs,
      listener: {
        onRefresh: (res) => {
          results.push(res);
          const past = new Set(res.pastIds);
          for (const ev of res.events) {
            if (!past.has(ev.fbid) || ev.fbid === res.fbid) eventSink.push(ev);
          }
          for (const id of res.pastIds) pastSink.push(id);
        },
      },
    });
    finishScrapeRun(runId, "ok", nowSec(), 0, null);
  } catch (err) {
    finishScrapeRun(runId, "error", nowSec(), 0, (err as Error)?.message ?? String(err));
    throw err;
  } finally {
    stored = await eventSink.close();
    await pastSink.close();
    reconcileRefresh(results, nowTs);
    await flushPublishers();
  }
  console.log(`✓ Re-checked ${refs.length} event(s); ${stored} row(s) written.`);
  return stored;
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

// CLI entrypoint. `--sync` does the incremental add/purge, `--refresh [ids…]`
// runs only the freshness re-check; default = full scrape.
const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const sync = process.argv.includes("--sync");
  const refresh = process.argv.includes("--refresh");
  // Anything after --refresh that looks like an fbid re-checks just that event.
  const refreshIds = process.argv.slice(2).filter((a) => /^\d{6,}$/.test(a));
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
  const job = refresh
    ? refreshStoredEvents(REFRESH_BATCH, refreshIds)
    : sync
      ? syncWatchlist()
      : runScrape();
  job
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
