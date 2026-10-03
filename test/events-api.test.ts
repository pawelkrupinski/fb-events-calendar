import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Point the DB at a throwaway file BEFORE importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-test-"));
process.env.DB_PATH = join(tmp, "test.db");

// Dynamic imports so the env override above is in effect at module-eval time.
const { migrate, upsertEvents, closeDb } = await import("../src/db.js");
const { getCalendarEvents } = await import("../src/web/events-api.js");

function ev(overrides: Partial<AppEvent>): AppEvent {
  return {
    fbid: "x",
    title: "Event",
    startTs: 1_700_000_000,
    endTs: 1_700_003_600,
    timezone: "UTC",
    location: "Somewhere",
    city: null,
    lat: null,
    lng: null,
    description: "desc",
    url: "https://fb/x",
    coverUrl: null,
    source: "src",
    sourceType: "group",
    attendees: 10,
    scrapedAt: 1,
    ...overrides,
  };
}

const DAY = 86_400;
const T0 = 1_700_000_000; // anchor

beforeAll(() => {
  migrate();
  upsertEvents([
    ev({ fbid: "a", startTs: T0, endTs: T0 + 3600 }),
    ev({ fbid: "b", startTs: T0 + 5 * DAY, endTs: T0 + 5 * DAY + 3600 }),
    ev({ fbid: "c", startTs: T0 + 30 * DAY, endTs: null }),
    ev({ fbid: "org1", sourceType: "organizer", startTs: T0 + DAY }),
  ]);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

const iso = (ts: number) => new Date(ts * 1000).toISOString();

describe("getCalendarEvents", () => {
  it("returns events within the requested window only", () => {
    const out = getCalendarEvents(iso(T0 - DAY), iso(T0 + 2 * DAY));
    const ids = out.map((e) => e.id).sort();
    expect(ids).toEqual(["a", "org1"]);
  });

  it("includes an event whose start is inside the window", () => {
    const out = getCalendarEvents(iso(T0 + 4 * DAY), iso(T0 + 6 * DAY));
    expect(out.map((e) => e.id)).toEqual(["b"]);
  });

  it("maps to FullCalendar shape with ISO times and extendedProps", () => {
    const out = getCalendarEvents(iso(T0 - DAY), iso(T0 + DAY));
    const a = out.find((e) => e.id === "a")!;
    expect(a.title).toBe("Event");
    expect(a.start).toBe(iso(T0));
    expect(a.end).toBe(iso(T0 + 3600));
    expect(a.url).toBe("https://fb/x");
    expect(a.extendedProps.sourceType).toBe("group");
    expect(a.extendedProps.attendees).toBe(10);
  });

  it("omits end when the event has none", () => {
    const out = getCalendarEvents(iso(T0 + 29 * DAY), iso(T0 + 31 * DAY));
    const c = out.find((e) => e.id === "c")!;
    expect(c.end).toBeUndefined();
  });

  it("collapses Facebook's duplicate occurrence ids into one event", () => {
    // Same title/start/source under two distinct fbids — FB's recurring-event
    // twin-id quirk. Should surface once, with tags unioned across the twins.
    const at = T0 + 100 * DAY;
    upsertEvents([
      ev({ fbid: "twin-b", title: "Recurring", source: "rsrc", startTs: at, endTs: at + 3600 }),
      ev({ fbid: "twin-a", title: "Recurring", source: "rsrc", startTs: at, endTs: at + 3600 }),
    ]);
    const out = getCalendarEvents(iso(at - DAY), iso(at + DAY)).filter(
      (e) => e.title === "Recurring",
    );
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("twin-a"); // lowest fbid kept for stable output
  });

  it("defaults to a wide window (now ± 1yr) when params are missing", () => {
    // The fixed T0 fixtures sit outside the default window, so seed one event
    // near "now" and assert the no-param call surfaces it.
    const now = Math.floor(Date.now() / 1000);
    upsertEvents([ev({ fbid: "near-now", startTs: now, endTs: now + 3600 })]);
    const out = getCalendarEvents();
    expect(out.map((e) => e.id)).toContain("near-now");
  });
});
