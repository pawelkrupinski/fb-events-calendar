import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config.js";
import { loadWatchlist } from "../config.js";
import {
  migrate,
  upsertEvents,
  countEvents,
  closeDb,
  distinctSources,
  purgeSourcesNotIn,
  knownEventIds,
} from "../db.js";
import type { SourceType } from "../models.js";
import { openSession, scrapeSource, sourcePause } from "./facebook.js";

interface Source {
  url: string;
  type: SourceType;
}

/** Flatten the watchlist into a typed source list. */
function watchlistSources(): Source[] {
  const watchlist = loadWatchlist();
  return [
    ...watchlist.groups.map((url) => ({ url, type: "group" as const })),
    ...watchlist.organizers.map((url) => ({ url, type: "organizer" as const })),
  ];
}

/**
 * Scrape the given sources and upsert their events. Returns events upserted.
 * Opens ONE shared browser session for the whole batch (cheaper + keeps the
 * logged-in session warm across sources).
 *
 * Each source is upserted IMMEDIATELY after it's scraped, so progress is never
 * lost if the run is interrupted or Facebook starts throttling mid-batch. When
 * two sources in a row come back throttled (events listed but none parseable),
 * we stop early rather than keep hammering Facebook — the next cron run picks up
 * where this one left off.
 */
async function scrapeAndStore(sources: Source[]): Promise<number> {
  const nowTs = Math.floor(Date.now() / 1000);
  // Skip re-fetching events we already have (cheap repeat/cron runs).
  const known = knownEventIds();
  let total = 0;
  let throttledStreak = 0;
  const session = await openSession();
  try {
    for (let i = 0; i < sources.length; i++) {
      const { url, type } = sources[i];
      const res = await scrapeSource(session.context, url, type, nowTs, known);
      console.log(`  • [${type}] ${url} → ${res.events.length} event(s)`);
      for (const e of res.errors) console.warn(`      ! ${e}`);

      // Persist this source's events right away.
      total += upsertEvents(res.events);

      throttledStreak = res.throttled ? throttledStreak + 1 : 0;
      if (throttledStreak >= 2) {
        console.warn(
          "⚠ Facebook appears to be throttling (2 sources in a row returned " +
            "no parseable events). Stopping early; the next run will continue.",
        );
        break;
      }
      if (i < sources.length - 1) await sourcePause();
    }
  } finally {
    await session.close();
  }
  return total;
}

/**
 * Full scrape of every watchlist source (used by cron and `npm run scrape`).
 * Also purges events from sources no longer in the watchlist so a full run
 * leaves the DB consistent with the file.
 */
export async function runScrape(): Promise<number> {
  migrate();
  const sources = watchlistSources();
  if (sources.length === 0) {
    console.warn(
      "⚠ Watchlist is empty (or only placeholders). Edit watchlist.json.",
    );
    return 0;
  }

  const purged = purgeSourcesNotIn(sources.map((s) => s.url));
  if (purged > 0) console.log(`✓ Purged ${purged} event(s) from dropped sources.`);

  console.log(`Scraping ${sources.length} source(s)…`);
  const n = await scrapeAndStore(sources);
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
  const sources = watchlistSources();
  const wanted = new Set(sources.map((s) => s.url));
  const have = new Set(distinctSources());

  const purged = purgeSourcesNotIn([...wanted]);
  if (purged > 0)
    console.log(`✓ Purged ${purged} event(s) from dropped source(s).`);

  const toScrape = sources.filter((s) => !have.has(s.url));
  if (toScrape.length === 0) {
    console.log("No new sources to scrape.");
    console.log(`Total in DB: ${countEvents()}.`);
    return { scraped: 0, upserted: 0, purged };
  }

  console.log(`Scraping ${toScrape.length} new source(s)…`);
  const upserted = await scrapeAndStore(toScrape);
  console.log(
    `✓ Upserted ${upserted} event(s) from ${toScrape.length} new source(s). ` +
      `Total in DB: ${countEvents()}.`,
  );
  return { scraped: toScrape.length, upserted, purged };
}

/**
 * Single-run lock so two scrape processes can never run concurrently (which
 * would double Facebook request volume and raise ban risk). The lock lives next
 * to the DB and stores the owning PID; a stale lock from a dead process is
 * reclaimed automatically.
 */
function acquireLock(): string {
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
