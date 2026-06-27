import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, makeEvent, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-resched-");

const { migrate, upsertEvents, closeDb, rescheduleCandidateIds } = await import(
  "../src/db.js"
);

const DAY = 24 * 60 * 60;

beforeAll(() => {
  migrate();
  upsertEvents([
    // Upcoming — not a reschedule suspect.
    makeEvent({ fbid: "future", startTs: NOW + DAY, endTs: NOW + DAY + 3600 }),
    // Just-ended (2 days ago), still inside the default 30-day window.
    makeEvent({ fbid: "recent", startTs: NOW - 2 * DAY, endTs: NOW - 2 * DAY + 3600 }),
    // Long over (90 days ago) — outside the window, so left alone.
    makeEvent({ fbid: "ancient", startTs: NOW - 90 * DAY, endTs: NOW - 90 * DAY + 3600 }),
    // No end time: classification falls back to start. Started 1h ago → past.
    makeEvent({ fbid: "noend-past", startTs: NOW - 3600, endTs: null }),
    // No end time, starts in an hour → still upcoming.
    makeEvent({ fbid: "noend-future", startTs: NOW + 3600, endTs: null }),
  ]);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("rescheduleCandidateIds", () => {
  it("flags only recently-passed events, using end_ts then start_ts", () => {
    const ids = rescheduleCandidateIds(NOW);
    expect([...ids].sort()).toEqual(["noend-past", "recent"]);
  });

  it("excludes events whose date passed before the lookback window", () => {
    // Widen the window to 120 days and the 90-day-old event qualifies too.
    const ids = rescheduleCandidateIds(NOW, 120);
    expect(ids.has("ancient")).toBe(true);
  });

  it("never flags upcoming events", () => {
    const ids = rescheduleCandidateIds(NOW, 365);
    expect(ids.has("future")).toBe(false);
    expect(ids.has("noend-future")).toBe(false);
  });
});
