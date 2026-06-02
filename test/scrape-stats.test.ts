import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB so the test never touches the real events.db.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-stats-"));
process.env.DB_PATH = join(tmp, "test.db");

const {
  migrate,
  closeDb,
  startScrapeRun,
  finishScrapeRun,
  addRunEvents,
  recentScrapeRuns,
  runEvents,
} = await import("../src/db.js");

function ev(overrides: Partial<AppEvent>): AppEvent {
  return {
    fbid: "x",
    title: "Event",
    startTs: 1000,
    endTs: null,
    timezone: null,
    location: null,
    city: null,
    description: null,
    url: null,
    coverUrl: null,
    source: "s",
    sourceType: "organizer",
    attendees: null,
    scrapedAt: 1,
    tags: [],
    organizers: [],
    ...overrides,
  };
}

beforeAll(() => migrate());
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("scrape run stats", () => {
  it("records a run with its fetched events (snapshot, dedup)", () => {
    const id = startScrapeRun("organizer-fetch", "Org One", 1000, "https://fb/org.one");
    addRunEvents(id, [
      ev({ fbid: "a", title: "A", startTs: 2000, url: "https://e/a" }),
      ev({ fbid: "b", title: "B", startTs: 3000 }),
    ]);
    expect(addRunEvents(id, [ev({ fbid: "a" })])).toBe(0); // dup ignored
    finishScrapeRun(id, "ok", 1042, 2, null);

    const runs = recentScrapeRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id,
      kind: "organizer-fetch",
      label: "Org One",
      labelUrl: "https://fb/org.one",
      status: "ok",
      eventsNew: 2,
      eventsFetched: 2,
      error: null,
    });

    const evs = runEvents(id);
    expect(evs.map((e) => e.fbid).sort()).toEqual(["a", "b"]);
    // Newest start first, snapshot fields preserved.
    expect(evs[0]).toMatchObject({ fbid: "b", title: "B", startTs: 3000 });
    expect(evs[1]).toMatchObject({ fbid: "a", url: "https://e/a" });
  });

  it("orders newest-started first and records error runs", () => {
    const id2 = startScrapeRun("cron", null, 2000);
    finishScrapeRun(id2, "error", 2010, 0, "boom");

    const runs = recentScrapeRuns();
    expect(runs[0].id).toBe(id2); // started_at 2000 > 1000
    expect(runs[0]).toMatchObject({
      kind: "cron",
      label: null,
      labelUrl: null,
      status: "error",
      error: "boom",
      eventsFetched: 0,
    });
  });

  it("reports a still-running run with no finish time", () => {
    const id3 = startScrapeRun("sync", null, 3000);
    const run = recentScrapeRuns().find((r) => r.id === id3)!;
    expect(run.status).toBe("running");
    expect(run.finishedAt).toBeNull();
  });
});
