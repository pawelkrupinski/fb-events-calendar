import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB, set before importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-dedupe-"));
process.env.DB_PATH = join(tmp, "test.db");

const { migrate, upsertEvents, eventsForSource, applyTagsToEvent, dedupeStoredEvents, getDb, closeDb } =
  await import("../src/db.js");

function ev(overrides: Partial<AppEvent>): AppEvent {
  return {
    fbid: "x",
    title: "Recurring meetup",
    startTs: 1_800_000_000,
    endTs: 1_800_003_600,
    timezone: "UTC",
    location: null,
    city: null,
    description: null,
    url: null,
    coverUrl: null,
    source: "grp",
    sourceType: "group",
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

describe("upsertEvents duplicate-occurrence guard", () => {
  it("stores one canonical row (lowest fbid) for twin occurrence ids", () => {
    upsertEvents([ev({ fbid: "777" }), ev({ fbid: "222" }), ev({ fbid: "999" })]);
    const rows = eventsForSource("grp");
    expect(rows.map((r) => r.fbid)).toEqual(["222"]);
  });

  it("is order-independent and idempotent across re-scrapes", () => {
    // Re-scrape in any order — still exactly one row, same canonical id.
    upsertEvents([ev({ fbid: "999" }), ev({ fbid: "222" })]);
    const rows = eventsForSource("grp");
    expect(rows).toHaveLength(1);
    expect(rows[0].fbid).toBe("222");
  });

  it("keeps distinct occurrences (different start) separate", () => {
    upsertEvents([ev({ fbid: "abc", startTs: 1_800_090_000, endTs: 1_800_093_600 })]);
    const rows = eventsForSource("grp");
    expect(rows.map((r) => r.fbid).sort()).toEqual(["222", "abc"]);
  });

  it("unions tags when a canonical row absorbs a higher-fbid twin", () => {
    // A higher-fbid twin arrives first and gets tagged; the canonical (lower)
    // twin then absorbs it, inheriting the tag.
    upsertEvents([ev({ fbid: "tag-hi", title: "Tagged", startTs: 1_900_000_000, endTs: 1_900_003_600 })]);
    applyTagsToEvent("tag-hi", ["climbing"]);
    upsertEvents([ev({ fbid: "tag-aa", title: "Tagged", startTs: 1_900_000_000, endTs: 1_900_003_600 })]);
    const kept = eventsForSource("grp").find((r) => r.title === "Tagged")!;
    expect(kept.fbid).toBe("tag-aa");
    expect(kept.tags).toEqual(["climbing"]);
  });

  it("merges twins found under different sources (same title+start)", () => {
    // The same occurrence surfaced by two different groups: distinct fbids,
    // distinct sources, one title+start. Must collapse to one canonical row.
    upsertEvents([
      ev({ fbid: "src-zzz", title: "Cross", startTs: 2_000_000_000, endTs: 2_000_003_600, source: "grpA" }),
      ev({ fbid: "src-aaa", title: "Cross", startTs: 2_000_000_000, endTs: 2_000_003_600, source: "grpB" }),
    ]);
    expect(eventsForSource("grpA").filter((r) => r.title === "Cross")).toHaveLength(0);
    const kept = eventsForSource("grpB").filter((r) => r.title === "Cross");
    expect(kept.map((r) => r.fbid)).toEqual(["src-aaa"]);
  });

  it("dedupeStoredEvents collapses cross-source twins from a pre-fix archive", () => {
    // Simulate the archive as it looked before this fix: two rows, same
    // title+start, different sources and fbids — inserted raw to bypass the
    // (now cross-source) upsert guard. The cleanup must fold them into one.
    const d = getDb();
    const ins = d.prepare(
      `INSERT INTO events (fbid, title, start_ts, end_ts, source, source_type, scraped_at)
       VALUES (:fbid, :title, :start, :end, :source, 'group', 1)`,
    );
    ins.run({ fbid: "leg-bbb", title: "Legacy", start: 2_100_000_000, end: 2_100_003_600, source: "grpA" });
    ins.run({ fbid: "leg-aaa", title: "Legacy", start: 2_100_000_000, end: 2_100_003_600, source: "grpB" });
    expect(dedupeStoredEvents()).toBe(1);
    const kept = eventsForSource("grpB").filter((r) => r.title === "Legacy");
    expect(kept.map((r) => r.fbid)).toEqual(["leg-aaa"]);
    expect(dedupeStoredEvents()).toBe(0); // idempotent
  });
});
