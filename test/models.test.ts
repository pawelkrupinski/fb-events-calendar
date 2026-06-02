import { describe, it, expect } from "vitest";
import {
  fromRow,
  toRow,
  sourceFromRow,
  toCalendarEvent,
  type SourceRow,
} from "../src/models.js";
import { makeEvent } from "./helpers.js";

describe("toRow / fromRow", () => {
  it("round-trips an event through the row shape", () => {
    const e = makeEvent({
      fbid: "42",
      title: "Round Trip",
      startTs: 1000,
      endTs: 2000,
      timezone: "Europe/Warsaw",
      location: "Klub X, Poznań",
      city: "Poznań",
      description: "desc",
      url: "https://www.facebook.com/events/42/",
      coverUrl: "https://img/c.jpg",
      source: "https://www.facebook.com/groups/x/",
      sourceType: "organizer",
      attendees: 7,
      scrapedAt: 99,
    });
    // tags + organizers live in side tables, so a row round-trip drops them.
    expect(fromRow(toRow(e))).toEqual({ ...e, tags: [], organizers: [] });
  });

  it("maps snake_case columns to camelCase and defaults side-table fields", () => {
    const e = fromRow({
      fbid: "1",
      title: "T",
      start_ts: 10,
      end_ts: null,
      timezone: null,
      location: null,
      city: null,
      description: null,
      url: null,
      cover_url: null,
      source: "s",
      source_type: "weird", // anything but 'organizer' folds to 'group'
      attendees: null,
      scraped_at: 5,
    });
    expect(e.startTs).toBe(10);
    expect(e.endTs).toBeNull();
    expect(e.sourceType).toBe("group");
    expect(e.tags).toEqual([]);
    expect(e.organizers).toEqual([]);
  });
});

describe("sourceFromRow", () => {
  const base: SourceRow = {
    url: "https://www.facebook.com/groups/x/",
    type: "group",
    label: "X",
    tags: '["a","b"]',
    active: 1,
    created_at: 5,
    last_scraped_at: 9,
  };

  it("parses a well-formed row", () => {
    const s = sourceFromRow(base);
    expect(s.tags).toEqual(["a", "b"]);
    expect(s.active).toBe(true);
    expect(s.type).toBe("group");
    expect(s.lastScrapedAt).toBe(9);
  });

  it("treats malformed tags JSON as no tags", () => {
    expect(sourceFromRow({ ...base, tags: "not json" }).tags).toEqual([]);
  });

  it("drops non-string entries from the tags array", () => {
    expect(sourceFromRow({ ...base, tags: '["a",1,null,"b"]' }).tags).toEqual([
      "a",
      "b",
    ]);
  });

  it("maps active 0 → false and unknown type → group", () => {
    const s = sourceFromRow({ ...base, active: 0, type: "page" });
    expect(s.active).toBe(false);
    expect(s.type).toBe("group");
  });

  it("keeps the organizer type", () => {
    expect(sourceFromRow({ ...base, type: "organizer" }).type).toBe("organizer");
  });
});

describe("toCalendarEvent", () => {
  it("emits a FullCalendar object with ISO times and extendedProps", () => {
    const c = toCalendarEvent(
      makeEvent({
        fbid: "9",
        title: "Cal",
        startTs: 1730000000,
        endTs: 1730003600,
        url: "https://www.facebook.com/events/9/",
        tags: ["dance"],
      }),
    );
    expect(c.id).toBe("9");
    expect(c.start).toBe(new Date(1730000000 * 1000).toISOString());
    expect(c.end).toBe(new Date(1730003600 * 1000).toISOString());
    expect(c.url).toBe("https://www.facebook.com/events/9/");
    expect(c.extendedProps.tags).toEqual(["dance"]);
  });

  it("omits end when there is no end timestamp", () => {
    const c = toCalendarEvent(makeEvent({ endTs: null }));
    expect("end" in c).toBe(false);
  });

  it("omits url when the event has none", () => {
    const c = toCalendarEvent(makeEvent({ url: null }));
    expect("url" in c).toBe(false);
  });
});
