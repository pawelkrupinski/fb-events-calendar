import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, makeEvent, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-apix-");

const { migrate, upsertEvents, closeDb } = await import("../src/db.js");
const { getCalendarEvents, getCities, deriveLabel } = await import(
  "../src/web/events-api.js"
);
const { recentlyFetchedEvents, getFetchQueue } = await import(
  "../src/web/organizers-api.js"
);

const nowSec = Math.floor(Date.now() / 1000);

beforeAll(() => {
  migrate();
  upsertEvents([
    // Within the default ±1y window (anchored at real now) + a distinctive city.
    makeEvent({
      fbid: "recent-now",
      title: "Now",
      source: "https://www.facebook.com/groups/now/",
      startTs: nowSec,
      endTs: nowSec + 3600,
      city: "Gdańsk",
    }),
    // Far outside the default window (year ~2036).
    makeEvent({
      fbid: "far-future",
      title: "Far",
      source: "https://www.facebook.com/groups/far/",
      startTs: 2_100_000_000,
      endTs: null,
    }),
  ]);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("deriveLabel", () => {
  it("labels a numeric group id by its last 6 digits", () => {
    expect(deriveLabel("https://www.facebook.com/groups/123456789/")).toBe(
      "Group 456789",
    );
  });

  it("turns a slug's dots/underscores into spaces", () => {
    expect(deriveLabel("https://www.facebook.com/salsa.poznan/")).toBe(
      "salsa poznan",
    );
    expect(deriveLabel("https://www.facebook.com/groups/dance_party/")).toBe(
      "dance party",
    );
  });
});

describe("getCalendarEvents default window", () => {
  it("spans roughly now ±1 year when no range is given", () => {
    const ids = getCalendarEvents().map((e) => e.id);
    expect(ids).toContain("recent-now"); // near today → inside the window
    expect(ids).not.toContain("far-future"); // ~2036 → outside the window
  });
});

describe("getCities", () => {
  it("surfaces a stored city with a stable filter key", () => {
    const gd = getCities().find((c) => c.city === "Gdańsk");
    expect(gd).toBeDefined();
    expect(gd!.count).toBeGreaterThanOrEqual(1);
    expect(typeof gd!.key).toBe("string");
  });
});

describe("recentlyFetchedEvents", () => {
  const SRC = "https://www.facebook.com/groups/fetched/";
  const T = 1_000_000;

  beforeAll(() => {
    upsertEvents([
      makeEvent({ fbid: "rf-new", source: SRC, title: "fresh", startTs: NOW, scrapedAt: T - 100 }),
      makeEvent({ fbid: "rf-old", source: SRC, title: "stale", startTs: NOW + 1, scrapedAt: T - 7200 }),
    ]);
  });

  it("returns events scraped within the last hour, with source + ISO start", () => {
    const recent = recentlyFetchedEvents(T);
    const fresh = recent.find((e) => e.fbid === "rf-new");
    expect(fresh).toBeDefined();
    expect(fresh!.source).toBe(SRC);
    expect(typeof fresh!.start).toBe("string"); // ISO
    expect(fresh!.scrapedAt).toBe(T - 100);
    expect(recent.some((e) => e.fbid === "rf-old")).toBe(false); // >1h ago
  });
});

describe("getFetchQueue", () => {
  it("reports an idle queue when nothing is enqueued", () => {
    expect(getFetchQueue()).toEqual({ current: null, pending: [] });
  });
});
