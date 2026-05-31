import cron, { type ScheduledTask } from "node-cron";
import { config } from "./config.js";
import { runScrape } from "./scraper/run.js";

let running = false;

/** Guarded scrape — skips if a previous run is still in flight. */
async function tick(): Promise<void> {
  if (running) {
    console.log("[cron] previous scrape still running; skipping tick");
    return;
  }
  running = true;
  try {
    await runScrape();
  } catch (err) {
    console.error("[cron] scrape failed:", err);
  } finally {
    running = false;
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
