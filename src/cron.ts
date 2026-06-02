import cron, { type ScheduledTask } from "node-cron";
import { config } from "./config.js";
import { runScrape, syncWatchlist, scrapeSourcesOnce } from "./scraper/run.js";
import type { Source } from "./models.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let running = false;

/** Whether a scrape (cron or admin-triggered) is currently in flight. */
export function isScraping(): boolean {
  return running;
}

/**
 * Run `fn` under the single in-process scrape lock, so cron ticks and
 * admin-triggered syncs can never run a second browser session concurrently.
 * Returns false (and skips) if a scrape is already running.
 */
async function guarded(label: string, fn: () => Promise<unknown>): Promise<boolean> {
  if (running) {
    console.log(`[${label}] a scrape is already running; skipping`);
    return false;
  }
  running = true;
  try {
    await fn();
  } catch (err) {
    console.error(`[${label}] scrape failed:`, err);
  } finally {
    running = false;
  }
  return true;
}

/** Guarded scrape — skips if a previous run is still in flight. */
async function tick(): Promise<void> {
  await guarded("cron", runScrape);
}

/**
 * Kick off an incremental sync (scrape newly-added sources, purge dropped
 * ones) in the background, sharing the cron lock. Returns whether it started
 * (false = a scrape was already running). Does not wait for completion.
 */
export function triggerSync(): boolean {
  if (running) return false;
  void guarded("admin-sync", syncWatchlist);
  return true;
}

// ── On-demand fetch queue ────────────────────────────────────────────────────

/** One queued on-demand organizer fetch. */
export interface FetchJob {
  /** Organizer id — also the dedupe key (an organizer queues at most once). */
  id: string;
  /** Display label (organizer name) for the queue UI. */
  label: string;
  url: string;
  source: Source;
  enqueuedAt: number;
}

const fetchQueue: FetchJob[] = [];
let currentFetch: { job: FetchJob; startedAt: number } | null = null;
let draining = false;

/** Snapshot of the fetch queue (the job running now + those still waiting). */
export function getFetchStatus(): {
  current: { id: string; label: string; url: string; startedAt: number } | null;
  pending: Array<{ id: string; label: string; url: string; enqueuedAt: number }>;
} {
  return {
    current: currentFetch
      ? {
          id: currentFetch.job.id,
          label: currentFetch.job.label,
          url: currentFetch.job.url,
          startedAt: currentFetch.startedAt,
        }
      : null,
    pending: fetchQueue.map((j) => ({
      id: j.id,
      label: j.label,
      url: j.url,
      enqueuedAt: j.enqueuedAt,
    })),
  };
}

/**
 * Queue an on-demand organizer fetch. Jobs run one at a time in the background,
 * each waiting out any other scrape (cron tick / admin sync) that holds the
 * lock — so clicking several "fetch" buttons lines them up instead of refusing
 * all but the first. An organizer already running or already queued is not
 * added again. Returns whether it was newly queued and its 1-based position
 * among the pending jobs (0 = it's the one running now).
 */
export function enqueueFetch(job: FetchJob): { queued: boolean; position: number } {
  if (currentFetch?.job.id === job.id) return { queued: false, position: 0 };
  const existing = fetchQueue.findIndex((j) => j.id === job.id);
  if (existing !== -1) return { queued: false, position: existing + 1 };
  fetchQueue.push(job);
  void drainFetchQueue();
  return { queued: true, position: fetchQueue.length };
}

/** Drain the queue sequentially, yielding to any in-progress cron/sync scrape. */
async function drainFetchQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (fetchQueue.length > 0) {
      // Wait out any other scrape holding the shared lock before claiming it.
      while (running) await sleep(1000);
      const job = fetchQueue.shift()!;
      currentFetch = { job, startedAt: Math.floor(Date.now() / 1000) };
      try {
        await guarded(`organizer-fetch:${job.label}`, () =>
          scrapeSourcesOnce([job.source], job.label),
        );
      } finally {
        currentFetch = null;
      }
    }
  } finally {
    draining = false;
  }
}

/**
 * Start the in-process scheduler if CRON_ENABLED. Returns the task handle
 * (or null when disabled / schedule invalid) so the server can stop it.
 */
export function startCron(): ScheduledTask | null {
  if (!config.CRON_ENABLED) {
    console.log("[cron] disabled (CRON_ENABLED=false)");
    return null;
  }
  if (!cron.validate(config.CRON_SCHEDULE)) {
    console.error(`[cron] invalid schedule "${config.CRON_SCHEDULE}"; disabled`);
    return null;
  }
  console.log(`[cron] scheduled "${config.CRON_SCHEDULE}"`);
  return cron.schedule(config.CRON_SCHEDULE, () => {
    void tick();
  });
}
