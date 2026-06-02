import { z } from "zod";
import { recentScrapeRuns, runEvents, type ScrapeRun } from "../db.js";
import { BadRequest } from "./admin-api.js";

/** Recent scrape runs (cron / sync / organizer fetch), newest first. */
export function getRecentRuns(): ScrapeRun[] {
  return recentScrapeRuns(100);
}

const runEventsSchema = z.object({ id: z.coerce.number().int().positive() });

/** Snapshot of the events one run fetched (run id from `?id=`). */
export function getRunEvents(query: unknown): Array<{
  fbid: string;
  title: string;
  start: string;
  url: string | null;
}> {
  const parsed = runEventsSchema.safeParse(query);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  return runEvents(parsed.data.id).map((e) => ({
    fbid: e.fbid,
    title: e.title,
    start: new Date(e.startTs * 1000).toISOString(),
    url: e.url,
  }));
}
