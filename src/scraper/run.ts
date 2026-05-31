import { pathToFileURL } from "node:url";
import { loadWatchlist } from "../config.js";
import { migrate, upsertEvents, countEvents, closeDb } from "../db.js";
import type { AppEvent, SourceType } from "../models.js";
import { scrapeSource } from "./facebook.js";

/**
 * Scrape every source in the watchlist and upsert results into SQLite.
 * Returns the number of events upserted. Safe to call from the CLI or cron;
 * never throws on a single source's failure (errors are logged).
 */
export async function runScrape(): Promise<number> {
  migrate();
  const watchlist = loadWatchlist();
  const nowTs = Math.floor(Date.now() / 1000);

  const sources: Array<{ url: string; type: SourceType }> = [
    ...watchlist.groups.map((url) => ({ url, type: "group" as const })),
    ...watchlist.organizers.map((url) => ({ url, type: "organizer" as const })),
  ];

  if (sources.length === 0) {
    console.warn(
      "⚠ Watchlist is empty (or only placeholders). Edit watchlist.json.",
    );
    return 0;
  }

  console.log(`Scraping ${sources.length} source(s)…`);
  const all: AppEvent[] = [];

  for (const { url, type } of sources) {
    const res = await scrapeSource(url, type, nowTs);
    console.log(`  • [${type}] ${url} → ${res.events.length} event(s)`);
    for (const e of res.errors) console.warn(`      ! ${e}`);
    all.push(...res.events);
  }

  const n = upsertEvents(all);
  console.log(`✓ Upserted ${n} event(s). Total in DB: ${countEvents()}.`);
  return n;
}

// Run directly via `npm run scrape`.
const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runScrape()
    .then(() => closeDb())
    .catch((err) => {
      console.error("Scrape failed:", err);
      closeDb();
      process.exit(1);
    });
}
