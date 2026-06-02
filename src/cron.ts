import cron, { type ScheduledTask } from "node-cron";
import { config } from "./config.js";
import { runScrape, syncWatchlist, scrapeSourcesOnce } from "./scraper/run.js";
import type { Source } from "./models.js";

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

/**
 * Kick off a one-off, on-demand scrape of the given sources (e.g. the
 * organizers page's "fetch all their events" button) in the background, sharing
 * the cron lock. Returns whether it started (false = a scrape is already
 * running). Does not add the sources to the watchlist.
 */
export function triggerFetch(sources: Source[]): boolean {
  if (running) return false;
  void guarded("organizer-fetch", () => scrapeSourcesOnce(sources));
  return true;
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
