import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB, set before importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-dedupe-"));
process.env.DB_PATH = join(tmp, "test.db");

const { migrate, upsertEvents, eventsForSource, applyTagsToEvent, dedupeStoredEvents, closeDb } =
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

  it("dedupeStoredEvents is a no-op once the archive is clean", () => {
    expect(dedupeStoredEvents()).toBe(0);
  });
});
