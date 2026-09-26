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
import {
  reapStuckRuns,
  reapDeadRuns,
  countInterruptedRuns,
  lastSuccessfulRunAt,
  lastRunStartedAt,
} from "./db.js";
import { parseCron, firesBetween, type CronFields } from "./schedule.js";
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

const nowSec = (): number => Math.floor(Date.now() / 1000);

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
  if (/the browser died \d+ times|Target (page, context or browser )?(has been )?closed/i.test(msg)) {
    return {
      key: "browser-died",
      hint:
        "Headless Chromium kept dying mid-crawl. A crawl already restarts the " +
        "browser and retries the source it died on, so reaching this means the " +
        "machine couldn't hold a browser up at all.\n\nFix: check free memory " +
        "and swap (a long crawl on battery with Spotlight re-indexing has done " +
        "it before), free some space, and re-run `npm run scrape`.",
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
    const ts = nowSec();
    // Rows whose owner is gone are provably zombies, so close them at once —
    // this catches a CLI scrape someone Ctrl-C'd, which would otherwise sit at
    // 'running' until the age-based reaper's grace period expired. Age still
    // backstops rows with no pid recorded.
    const dead = reapDeadRuns(ts);
    if (dead.length > 0)
      console.warn(
        `[cron] closed ${dead.length} run(s) whose process is no longer alive.`,
      );
    const reaped = reapStuckRuns(ts);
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
        "Facebook scraper is logged out — log in again",
        `${err.message}\n\nThe automatic retry also failed. While logged out, ` +
          "private groups return no events at all.\n\n" +
          "Fix: run `npm run fb:login` in the events project and log into " +
          "Facebook in the window that opens. The next scheduled scrape picks " +
          "up the new session.",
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
    // Whatever gap a catch-up was queued to fill, this run just filled it.
    cancelCatchUp();
    for (const k of [
      "browser-missing",
      "disk-full",
      "database",
      "other",
      "session",
      "interrupted",
    ])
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

// ── Catch-up: missed ticks and interrupted runs ──────────────────────────────
//
// The scheduler only fires while this process is awake and alive, and node-cron
// never makes up a tick it missed. Two gaps follow from that, and both end the
// same way — a scrape that should have happened didn't:
//
//   · the machine slept (or was off) through a scheduled tick, so it never fired
//   · a tick fired but its process was killed mid-crawl, so it never finished
//
// Neither raises an error, which is exactly why they used to go unnoticed until
// the staleness watchdog complained a day later. The machinery below closes
// both by running one catch-up scrape once the gap is detected.

/** How often the heartbeat checks whether wall-clock time ran away from us. */
const HEARTBEAT_MS = 60_000;

/**
 * A heartbeat gap longer than this means time jumped without our timer keeping
 * up — the machine slept or the process was suspended. Three beats' slack, so
 * ordinary event-loop lag during a crawl never reads as a wake.
 */
const WAKE_GAP_MS = HEARTBEAT_MS * 3;

/** Window over which repeated interruptions are counted. */
const INTERRUPT_WINDOW_SEC = 6 * 60 * 60;

/**
 * Stop auto-retrying after this many interrupted runs inside that window. Past
 * it, something is reliably killing crawls (a reload loop, a machine that keeps
 * shutting down) and starting another is throwing Facebook requests at a
 * problem that needs a person.
 */
const MAX_INTERRUPTED_RETRIES = 3;

let schedule: CronFields | null = null;
let heartbeat: NodeJS.Timeout | null = null;
let lastBeatMs = 0;
let catchUpTimer: NodeJS.Timeout | null = null;

/**
 * Queue one catch-up scrape, `CATCHUP_DELAY_MIN` from now.
 *
 * The delay is load-bearing, not politeness: a pending catch-up is re-armed
 * rather than stacked, so a burst of restarts (a `tsx watch` reload storm while
 * someone edits a source file — the very thing that killed the run we're
 * recovering) collapses into a single scrape once the edits stop, instead of
 * starting a crawl that the next reload kills.
 */
function scheduleCatchUp(reason: string): void {
  if (running) {
    console.log(`[cron] ${reason}, but a scrape is already in flight — leaving it to run.`);
    return;
  }
  const delayMs = config.CATCHUP_DELAY_MIN * 60_000;
  if (catchUpTimer) clearTimeout(catchUpTimer);
  console.warn(
    `[cron] ${reason} — running a catch-up scrape in ` +
      `${config.CATCHUP_DELAY_MIN} min.`,
  );
  catchUpTimer = setTimeout(() => {
    catchUpTimer = null;
    void tick();
  }, delayMs);
}

/** Drop a pending catch-up — the gap it was queued to fill has been filled. */
function cancelCatchUp(): void {
  if (!catchUpTimer) return;
  clearTimeout(catchUpTimer);
  catchUpTimer = null;
}

/**
 * Close out runs killed with their process, and retry the scheduled crawl if
 * one of them was a cron run. Returns how many rows were closed.
 *
 * The retry is a resume in all but name. Sources are crawled stalest-first and
 * each is stamped the moment it completes, so the ones the killed run got
 * through now sort last and the ones it never reached sort first; events are
 * persisted as they stream in, not at the end. The retry therefore continues
 * roughly where the kill happened rather than repeating the whole crawl —
 * which is also why there's nothing to checkpoint: the DB already is the
 * checkpoint.
 *
 * Only meaningful at startup: a cron crawl runs inside this process, so the
 * only thing that can interrupt one is the process itself dying.
 */
export function resumeInterruptedRuns(nowTs = nowSec()): number {
  let reaped;
  try {
    reaped = reapDeadRuns(nowTs);
  } catch (err) {
    console.error("[cron] could not check for interrupted runs:", err);
    return 0;
  }
  if (reaped.length === 0) return 0;
  for (const r of reaped)
    console.warn(
      `[cron] run ${r.id} (${r.kind}, started ` +
        `${new Date(r.startedAt * 1000).toLocaleString()}) was interrupted — ` +
        "its process is gone.",
    );
  if (!reaped.some((r) => r.kind === "cron")) return reaped.length;

  // Interruptions are counted by when the run STARTED, so the count measures
  // recent kill activity rather than how long a corpse sat unreaped — a crawl
  // killed days ago is history, not evidence of a problem now. The rows just
  // reaped are already in that count if they started inside the window; the
  // floor covers the ones that didn't, so we never report fewer interruptions
  // than we're currently acting on.
  const windowHours = INTERRUPT_WINDOW_SEC / 3600;
  const justReaped = reaped.filter((r) => r.kind === "cron").length;
  const recent = Math.max(
    justReaped,
    countInterruptedRuns("cron", nowTs - INTERRUPT_WINDOW_SEC),
  );
  if (recent > MAX_INTERRUPTED_RETRIES) {
    void sendAlertOnce(
      `${ALERT_SCRAPE_FAILED}:interrupted`,
      "Facebook scrapes keep being interrupted — not retrying any more",
      `${recent} scheduled scrapes have been killed mid-crawl in the last ` +
        `${windowHours} hours, so the automatic retry has ` +
        "stopped to avoid hammering Facebook.\n\n" +
        "Something is reliably killing the server mid-run — a restart loop, a " +
        "machine shutting down, or an out-of-memory kill. Check the server log " +
        "around the times above.",
    );
    return reaped.length;
  }
  scheduleCatchUp(
    recent > 1
      ? `a scheduled scrape was interrupted (${recent} in the last ${windowHours}h)`
      : "a scheduled scrape was interrupted",
  );
  return reaped.length;
}

/**
 * Catch up on a tick that came due while this process wasn't running. Measured
 * from the last run the scheduler actually STARTED: that's the newest proof it
 * fired, so anything the schedule owed since then was owed to a machine that
 * was off, asleep, or between restarts.
 */
function catchUpOnStart(): void {
  if (!schedule) return;
  const last = lastRunStartedAt("cron");
  // Never scraped: the first scheduled tick will do it, and a fresh install
  // shouldn't start a crawl the moment the server comes up.
  if (last === null) return;
  if (!firesBetween(schedule, last * 1000, Date.now())) return;
  scheduleCatchUp("a scheduled scrape came due while the server was down");
}

/**
 * Watch for the wall clock jumping ahead of our timer, which is what sleeping
 * looks like from inside the process, and catch up if a tick was due during the
 * gap. Unref'd so it never holds the process open on its own.
 */
function startHeartbeat(): void {
  lastBeatMs = Date.now();
  heartbeat = setInterval(() => {
    const now = Date.now();
    const since = lastBeatMs;
    const gap = now - since;
    lastBeatMs = now;
    if (gap < WAKE_GAP_MS) return;
    console.warn(
      `[cron] woke after a ${Math.round(gap / 60_000)} min gap — ` +
        "the machine was probably asleep.",
    );
    if (!schedule || !firesBetween(schedule, since, now)) return;
    scheduleCatchUp("a scheduled scrape was missed while the machine slept");
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
}

/**
 * Start the in-process scheduler if CRON_ENABLED. The recurring crawl is driven
 * by {@link fbClient} (it owns the frequency, set from config.CRON_SCHEDULE);
 * each tick runs our full scrape with the dead-session retry + alerting. Returns
 * the task handle (or null when disabled / schedule invalid) so the server can
 * stop it.
 *
 * Unless CATCHUP_ENABLED is off, this also recovers the two gaps the scheduler
 * can't see on its own — a run killed with its process, and a tick missed while
 * the machine slept or the server was down.
 */
export function startCron(): ScheduledTask | null {
  if (!config.CRON_ENABLED) {
    console.log("[cron] disabled (CRON_ENABLED=false)");
    return null;
  }
  const task = fbClient.start(() => tick());
  if (!config.CATCHUP_ENABLED) {
    console.log("[cron] catch-up disabled (CATCHUP_ENABLED=false)");
    return task;
  }
  // Parsed once: the heartbeat consults it every minute, and a schedule we
  // can't read should say so at startup rather than on every beat.
  schedule = parseCron(config.CRON_SCHEDULE);
  if (!schedule)
    console.warn(
      `[cron] could not parse "${config.CRON_SCHEDULE}" for catch-up — missed ` +
        "ticks won't be made up. ALERT_STALE_HOURS still reports the gap.",
    );
  resumeInterruptedRuns();
  catchUpOnStart();
  startHeartbeat();
  return task;
}

/** Stop the scheduler, the wake heartbeat, and any queued catch-up scrape. */
export function stopCron(): void {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  cancelCatchUp();
  fbClient.stop();
}
