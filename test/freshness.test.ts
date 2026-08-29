import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, makeEvent, makeOrganizer, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-fresh-");

const {
  migrate,
  upsertEvents,
  closeDb,
  getDb,
  refreshDueRefs,
  markEventChecked,
  markEventMissed,
  deleteEventIfMissing,
  deleteEvent,
  foldAliasEvent,
  eventsInRange,
  setEventTags,
} = await import("../src/db.js");

const DAY = 24 * 60 * 60;
const HOUR = 60 * 60;

migrate();

/** Wipe every table so each test starts from a known-empty DB. */
beforeEach(() => {
  const d = getDb();
  for (const t of ["events", "event_tags", "event_organizers", "organizers"]) {
    d.exec(`DELETE FROM ${t}`);
  }
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

/** Store `ev` and backdate its freshness stamp to `checkedAt`. */
function storeChecked(ev: ReturnType<typeof makeEvent>, checkedAt: number): void {
  upsertEvents([ev]);
  getDb()
    .prepare(`UPDATE events SET checked_at = :c WHERE fbid = :f`)
    .run({ c: checkedAt, f: ev.fbid });
}

describe("refreshDueRefs", () => {
  it("re-checks imminent events far sooner than distant ones", () => {
    // Both were verified 8 hours ago. Only the one starting tomorrow is due:
    // its tier allows 6h of staleness, the June one allows 14 days.
    storeChecked(
      makeEvent({ fbid: "soon", startTs: NOW + DAY, endTs: NOW + DAY + HOUR }),
      NOW - 8 * HOUR,
    );
    storeChecked(
      makeEvent({ fbid: "distant", startTs: NOW + 90 * DAY, endTs: null }),
      NOW - 8 * HOUR,
    );

    expect(refreshDueRefs(NOW).map((r) => r.fbid)).toEqual(["soon"]);
  });

  it("leaves a just-verified event alone at every tier", () => {
    storeChecked(makeEvent({ fbid: "soon", startTs: NOW + DAY }), NOW - HOUR);
    storeChecked(makeEvent({ fbid: "week", startTs: NOW + 5 * DAY }), NOW - HOUR);
    storeChecked(makeEvent({ fbid: "far", startTs: NOW + 90 * DAY }), NOW - HOUR);

    expect(refreshDueRefs(NOW)).toEqual([]);
  });

  it("never re-checks events that are already over", () => {
    storeChecked(
      makeEvent({ fbid: "past", startTs: NOW - 5 * DAY, endTs: NOW - 5 * DAY + HOUR }),
      NOW - 365 * DAY,
    );
    expect(refreshDueRefs(NOW)).toEqual([]);
  });

  it("serves imminent events first even when a distant one is more overdue", () => {
    // In raw seconds "far" is far more overdue (20d stale vs a 14d budget = 6
    // days over) than "soon" (1d stale vs a 6h budget = 18h over). Ordering on
    // that alone would starve the event happening tomorrow whenever the batch
    // is saturated — which is precisely where a wrong date does damage.
    storeChecked(makeEvent({ fbid: "soon", startTs: NOW + DAY }), NOW - DAY);
    storeChecked(makeEvent({ fbid: "far", startTs: NOW + 90 * DAY }), NOW - 20 * DAY);

    expect(refreshDueRefs(NOW).map((r) => r.fbid)).toEqual(["soon", "far"]);
  });

  it("orders by overdue-ness within a tier", () => {
    // Distinct titles: same (title, start) would make them duplicate
    // occurrences of one event and the upsert would collapse them.
    storeChecked(makeEvent({ fbid: "a", title: "A", startTs: NOW + DAY }), NOW - 12 * HOUR);
    storeChecked(makeEvent({ fbid: "b", title: "B", startTs: NOW + DAY }), NOW - 3 * DAY);
    storeChecked(makeEvent({ fbid: "c", title: "C", startTs: NOW + DAY }), NOW - 8 * HOUR);

    expect(refreshDueRefs(NOW).map((r) => r.fbid)).toEqual(["b", "a", "c"]);
  });

  it("a saturated batch spends its whole budget on the most imminent events", () => {
    for (let i = 0; i < 5; i++) {
      storeChecked(
        makeEvent({ fbid: `soon${i}`, title: `S${i}`, startTs: NOW + DAY }),
        NOW - 5 * DAY,
      );
    }
    storeChecked(
      makeEvent({ fbid: "far", title: "F", startTs: NOW + 90 * DAY }),
      NOW - 100 * DAY,
    );

    expect(refreshDueRefs(NOW, 3).every((r) => r.fbid.startsWith("soon"))).toBe(true);
  });

  it("caps the batch so a crawl's request volume stays bounded", () => {
    for (let i = 0; i < 10; i++) {
      storeChecked(
        makeEvent({ fbid: `e${i}`, title: `E${i}`, startTs: NOW + DAY }),
        NOW - 10 * DAY,
      );
    }
    expect(refreshDueRefs(NOW, 3)).toHaveLength(3);
  });

  it("carries the source through so the re-check re-files the event correctly", () => {
    storeChecked(
      makeEvent({
        fbid: "e1",
        startTs: NOW + DAY,
        source: "https://www.facebook.com/org/",
        sourceType: "organizer",
      }),
      NOW - 10 * DAY,
    );
    expect(refreshDueRefs(NOW)[0]).toMatchObject({
      fbid: "e1",
      source: "https://www.facebook.com/org/",
      sourceType: "organizer",
    });
  });

  it("treats a row that predates the freshness columns as due", () => {
    // checked_at is NULL on pre-existing rows; scraped_at is the fallback.
    upsertEvents([makeEvent({ fbid: "old", startTs: NOW + DAY, scrapedAt: NOW - 30 * DAY })]);
    getDb().exec(`UPDATE events SET checked_at = NULL`);
    expect(refreshDueRefs(NOW).map((r) => r.fbid)).toEqual(["old"]);
  });
});

describe("miss accounting", () => {
  it("keeps an event that has gone missing only once", () => {
    upsertEvents([makeEvent({ fbid: "e1", startTs: NOW + DAY })]);

    expect(markEventMissed("e1", NOW)).toBe(1);
    expect(deleteEventIfMissing("e1")).toBe(false);
    expect(eventsInRange(NOW, NOW + 2 * DAY)).toHaveLength(1);
  });

  it("removes an event only once Facebook has corroborated it's gone", () => {
    upsertEvents([makeEvent({ fbid: "e1", startTs: NOW + DAY })]);

    markEventMissed("e1", NOW);
    expect(markEventMissed("e1", NOW + HOUR)).toBe(2);
    expect(deleteEventIfMissing("e1")).toBe(true);
    expect(eventsInRange(NOW, NOW + 2 * DAY)).toHaveLength(0);
  });

  it("clears the miss count when the event turns up again", () => {
    upsertEvents([makeEvent({ fbid: "e1", startTs: NOW + DAY })]);

    markEventMissed("e1", NOW);
    markEventChecked("e1", NOW + HOUR);
    // A later miss starts from scratch, so one bad crawl can't combine with an
    // unrelated one months earlier to delete a live event.
    expect(markEventMissed("e1", NOW + 2 * HOUR)).toBe(1);
    expect(deleteEventIfMissing("e1")).toBe(false);
  });

  it("re-storing an event clears its misses", () => {
    const ev = makeEvent({ fbid: "e1", startTs: NOW + DAY });
    upsertEvents([ev]);
    markEventMissed("e1", NOW);

    upsertEvents([ev]);
    expect(deleteEventIfMissing("e1", 1)).toBe(false);
  });

  it("takes the whole event with it — no orphaned tags or organizer links", () => {
    upsertEvents([
      makeEvent({ fbid: "e1", startTs: NOW + DAY, organizers: [makeOrganizer()] }),
    ]);
    setEventTags("e1", ["muzyka"]);

    markEventMissed("e1", NOW);
    markEventMissed("e1", NOW);
    expect(deleteEventIfMissing("e1")).toBe(true);

    const d = getDb();
    expect(d.prepare(`SELECT COUNT(*) AS n FROM event_tags`).get()).toEqual({ n: 0 });
    expect(d.prepare(`SELECT COUNT(*) AS n FROM event_organizers`).get()).toEqual({ n: 0 });
  });
});

describe("foldAliasEvent", () => {
  it("drops a series-root row and moves its tags onto the real occurrence", () => {
    // The root row and the occurrence it currently resolves to. Distinct titles,
    // so the (title, start) twin guard can't collapse them — this is exactly the
    // duplicate that guard misses.
    upsertEvents([
      makeEvent({ fbid: "root", title: "Walk (series)", startTs: NOW + DAY }),
      makeEvent({ fbid: "occ", title: "Walk", startTs: NOW + DAY }),
    ]);
    setEventTags("root", ["spacer"]);

    expect(foldAliasEvent("root", "occ")).toBe(true);

    const rows = eventsInRange(NOW, NOW + 2 * DAY);
    expect(rows.map((r) => r.fbid)).toEqual(["occ"]);
    expect(rows[0].tags).toEqual(["spacer"]);
  });

  it("still removes the alias when we don't hold the canonical event", () => {
    upsertEvents([makeEvent({ fbid: "root", startTs: NOW + DAY })]);

    expect(foldAliasEvent("root", "occ-we-dont-have")).toBe(true);
    expect(eventsInRange(NOW, NOW + 2 * DAY)).toHaveLength(0);
  });

  it("is a no-op when the alias isn't stored", () => {
    expect(foldAliasEvent("nope", "occ")).toBe(false);
  });
});

describe("deleteEvent", () => {
  it("drops the event and everything hanging off it, with no miss counter", () => {
    // What a cancelled event needs: Facebook states the cancellation outright
    // on a page that parsed fine, so unlike a page that came back empty (which
    // is also what throttling looks like) there is nothing to corroborate.
    upsertEvents([
      makeEvent({ fbid: "cancelled", title: "Ognisko" }),
      makeEvent({ fbid: "keeper", title: "Kajaki" }),
    ]);
    setEventTags("cancelled", ["taniec"]);

    expect(deleteEvent("cancelled")).toBe(true);
    const d = getDb();
    expect(d.prepare(`SELECT fbid FROM events`).all()).toEqual([{ fbid: "keeper" }]);
    expect(d.prepare(`SELECT fbid FROM event_tags`).all()).toEqual([]);
  });

  it("reports nothing removed for an id it doesn't hold", () => {
    expect(deleteEvent("never-stored")).toBe(false);
  });
});
