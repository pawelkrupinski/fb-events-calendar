import { type ScheduledTask } from "node-cron";
import { config } from "./config.js";
import {
  runScrape,
  syncWatchlist,
  scrapeSourcesOnce,
  fbClient,
  FbSessionError,
} from "./scraper/run.js";
import { sendAlertOnce, clearAlert } from "./notify.js";
import { reapStuckRuns, lastSuccessfulRunAt } from "./db.js";
import type { Source } from "./models.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * When a cron scrape dies because the FB session is dead, wait this long, then
 * kick off one more scrape — the logged-out state is occasionally a transient
 * blip that a fresh session check clears. A real cookie expiry just fails again
 * and we stop (no further retry) so we never loop.
 */
const FB_RETRY_DELAY_MS = 5 * 60_000;

/** Alert keys — one per distinct fault, so each throttles independently. */
const ALERT_SCRAPE_FAILED = "cron-failed";
const ALERT_SCRAPE_STALE = "cron-stale";

/**
 * Turn a crawl failure into an actionable alert body. Most scrape failures are
 * one of a handful of environment problems whose raw stack tells you nothing
 * about the fix, so name the fix where we recognise the fault.
 *
 * The `key` suffix keeps distinct faults on separate cooldowns: a missing
 * browser that's been alerting all week must not suppress the first alert about
 * a newly-expired cookie.
 */
export function classifyFailure(err: unknown): { key: string; hint: string } {
  const msg = (err as Error)?.message ?? String(err);
  if (/Executable doesn't exist|playwright install/i.test(msg)) {
    return {
      key: "browser-missing",
      hint:
        "Playwright's browser binary is missing — this usually follows a " +
        "Playwright upgrade or a cleared cache.\n\nFix: run `npx playwright " +
        "install chromium` in the project directory.",
    };
  }
  if (/ENOSPC|no space left/i.test(msg)) {
    return { key: "disk-full", hint: "The disk is full — free some space and re-run." };
  }
  if (/SQLITE_|database is locked|disk I\/O/i.test(msg)) {
    return {
      key: "database",
      hint:
        "The SQLite database rejected a write. Check data/events.db is intact " +
        "and no other process is holding it.",
    };
  }
  return { key: "other", hint: "See the server log for the full stack trace." };
}

/**
 * Alert when the scraper has stopped producing, however it's failing.
 *
 * Per-failure alerts only fire when a run throws — they can't catch a crawl
 * that hangs, a process killed mid-run, or a scheduler that never fires at all.
 * Those are the failure modes that stay silent longest, and "no successful
 * scrape since X" catches all of them with one check. Runs on every tick,
 * before the scrape, so it reports on the gap that has already elapsed.
 */
function checkStaleness(): void {
  const staleAfterMs = config.ALERT_STALE_HOURS * 60 * 60_000;
  if (staleAfterMs <= 0) return; // 0 disables the watchdog
  const last = lastSuccessfulRunAt("cron");
  const ageMs = last === null ? Infinity : Date.now() - last * 1000;
  if (ageMs < staleAfterMs) {
    clearAlert(ALERT_SCRAPE_STALE); // healthy again — re-arm for next time
    return;
  }
  const since =
    last === null
      ? "There is no record of a successful scheduled scrape at all."
      : `The last successful scheduled scrape finished ${new Date(
          last * 1000,
        ).toLocaleString()} — ${Math.floor(ageMs / 3_600_000)} hours ago.`;
  void sendAlertOnce(
    ALERT_SCRAPE_STALE,
    "Facebook scraper has gone quiet — calendar is going stale",
    `${since}\n\nThe schedule is "${config.CRON_SCHEDULE}", so a scrape should ` +
      `have succeeded well before now. Check the stats page and the server log; ` +
      `a crawl that hangs or a process killed mid-run leaves no error behind.`,
  );
}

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
async function guarded(
  label: string,
  fn: () => Promise<unknown>,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  if (running) {
    console.log(`[${label}] a scrape is already running; skipping`);
    return false;
  }
  running = true;
  try {
    await fn();
  } catch (err) {
    console.error(`[${label}] scrape failed:`, err);
    onError?.(err);
  } finally {
    running = false;
  }
  return true;
}

/**
 * Guarded cron scrape — skips if a previous run is still in flight.
 *
 * Every failure is alerted, not just a dead session: the failure that hurt most
 * in practice was a missing Playwright browser, which threw on launch, was
 * recorded as a failed run, and told nobody — the calendar simply stopped
 * updating. A dead session keeps its special handling (a distinct message plus
 * one automatic retry), because it's the one fault that's often transient.
 *
 * Housekeeping runs first: zombie run rows are reaped and the staleness
 * watchdog gets a chance to fire before this tick's own outcome is known.
 */
async function tick(isRetry = false): Promise<void> {
  try {
    const reaped = reapStuckRuns(Math.floor(Date.now() / 1000));
    if (reaped > 0)
      console.warn(`[cron] reaped ${reaped} interrupted scrape run(s).`);
    checkStaleness();
  } catch (err) {
    console.error("[cron] pre-tick housekeeping failed:", err);
  }

  // `guarded` reports whether it got the lock, not whether the scrape worked —
  // it swallows the error into onError — so track the outcome ourselves.
  let failed = false;
  const ran = await guarded("cron", runScrape, (err) => {
    failed = true;
    if (!(err instanceof FbSessionError)) {
      const { key, hint } = classifyFailure(err);
      void sendAlertOnce(
        `${ALERT_SCRAPE_FAILED}:${key}`,
        "Facebook scrape failed — the calendar has stopped updating",
        `The scheduled scrape ("${config.CRON_SCHEDULE}") failed:\n\n` +
          `${(err as Error)?.stack ?? String(err)}\n\n${hint}\n\n` +
          "Until this is fixed the calendar keeps serving whatever it last " +
          "scraped, so events will drift out of date without looking wrong.",
      );
      return;
    }
    if (isRetry) {
      void sendAlertOnce(
        `${ALERT_SCRAPE_FAILED}:session`,
        "Facebook scrape failed again — session still dead",
        `${err.message}\n\nThe automatic retry also failed. ` +
          "Refresh the FB_* cookies in .env from a logged-in browser, then re-run.",
      );
      return;
    }
    // The first failure of a pair: don't alert yet. The retry below usually
    // clears a transient logged-out blip, and alerting on both halves of one
    // incident is how an alert channel earns being ignored. If the retry fails
    // too, the branch above reports it.
    console.warn(
      `[cron] FB session looks dead; retrying in ` +
        `${Math.round(FB_RETRY_DELAY_MS / 60_000)} min before alerting.`,
    );
    // running is reset in guarded's finally before this delay elapses, so the
    // retry tick re-acquires the lock cleanly.
    setTimeout(() => void tick(true), FB_RETRY_DELAY_MS);
  });

  // A clean run re-arms every fault alert, so if the same problem returns next
  // week it's reported then rather than being swallowed by a stale cooldown.
  if (ran && !failed) {
    for (const k of ["browser-missing", "disk-full", "database", "other", "session"])
      clearAlert(`${ALERT_SCRAPE_FAILED}:${k}`);
  }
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
 * Kick off the full scheduled scrape on demand — the exact same `tick()` the
 * cron fires, so it shares the lock, logs to the same place, and inherits the
 * dead-FB-session retry + alerting. Returns whether it started (false = a
 * scrape was already running). Does not wait for completion.
 */
export function triggerScrape(): boolean {
  if (running) return false;
  void tick();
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
 * Start the in-process scheduler if CRON_ENABLED. The recurring crawl is driven
 * by {@link fbClient} (it owns the frequency, set from config.CRON_SCHEDULE);
 * each tick runs our full scrape with the dead-session retry + alerting. Returns
 * the task handle (or null when disabled / schedule invalid) so the server can
 * stop it.
 */
export function startCron(): ScheduledTask | null {
  if (!config.CRON_ENABLED) {
    console.log("[cron] disabled (CRON_ENABLED=false)");
    return null;
  }
  return fbClient.start(() => tick());
}
