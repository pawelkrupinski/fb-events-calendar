import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rmSync } from "node:fs";
import type { AppEvent } from "../src/models.js";
import { useTempDb, fixture, makeEvent } from "./helpers.js";

const tmp = useTempDb("fbcal-aggr-");

const {
  migrate,
  upsertEvents,
  closeDb,
  countEvents,
  distinctSources,
  sourceCounts,
  eventCountsBySource,
  cityCounts,
  tagCounts,
  applyTagsToSource,
  setEventTags,
  knownEventIds,
} = await import("../src/db.js");

const A = "https://www.facebook.com/groups/aaa/";
const B = "https://www.facebook.com/groups/bbb/";
const C = "https://www.facebook.com/ccc/";

beforeAll(() => {
  migrate();
  // Seed from the JSON fixture, filling defaults through the builder — the
  // movies pattern of "fixture file + TestData builder".
  const seed = (JSON.parse(fixture("events.json")) as Partial<AppEvent>[]).map(
    (o) => makeEvent(o),
  );
  upsertEvents(seed);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("event counts", () => {
  it("countEvents totals every stored row", () => {
    expect(countEvents()).toBe(8);
  });

  it("distinctSources lists each source once", () => {
    expect(distinctSources().sort()).toEqual([C, A, B].sort());
  });

  it("sourceCounts orders by count desc, then source asc", () => {
    expect(sourceCounts()).toEqual([
      { source: A, count: 4 },
      { source: C, count: 2 }, // ties at 2 break alphabetically (ccc < groups/bbb)
      { source: B, count: 2 },
    ]);
  });

  it("eventCountsBySource maps each source to its count", () => {
    const m = eventCountsBySource();
    expect(m.get(A)).toBe(4);
    expect(m.get(B)).toBe(2);
    expect(m.get(C)).toBe(2);
  });

  it("knownEventIds returns every stored fbid", () => {
    expect([...knownEventIds()].sort()).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
      "b1",
      "b2",
      "c1",
      "c2",
    ]);
  });
});

describe("cityCounts", () => {
  it("merges spelling variants, keeps the most-used spelling, nulls in a trailing (brak) bucket", () => {
    const cities = cityCounts().map((c) => [c.city, c.count]);
    // Poznań(3) + Poznan(1) fold to one entry labelled with the common spelling;
    // the two city-less events fall into the trailing "(brak miasta)" bucket.
    expect(cities).toEqual([
      ["Poznań", 4],
      ["Kraków", 1],
      ["Warszawa", 1],
      ["(brak miasta)", 2],
    ]);
  });
});

describe("tagCounts", () => {
  it("is empty before any tags are applied", () => {
    expect(tagCounts()).toEqual([]);
  });

  it("counts events per tag, most-used first", () => {
    expect(applyTagsToSource(A, ["dance"])).toBe(4); // 4 events in group A
    setEventTags("c1", ["music"]);
    expect(tagCounts()).toEqual([
      { tag: "dance", count: 4 },
      { tag: "music", count: 1 },
    ]);
  });
});
