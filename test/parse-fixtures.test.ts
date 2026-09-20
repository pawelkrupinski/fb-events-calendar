import { describe, it, expect } from "vitest";
import {
  parseEventPage,
  parseOrganizers,
  expandEventDates,
  type EventStub,
} from "../packages/fb-parser/index.js";
import { fixture } from "./helpers.js";

// Drives the parser end-to-end from on-disk HTML fixtures (the events analog of
// the movies project's captured-payload fixtures) — a fuller, more realistic
// page than the focused inline-HTML cases in parse-event.test.ts.

describe("parseEventPage (full event-page fixture)", () => {
  const html = fixture("event-page.html");
  const stub: EventStub = {
    id: "100",
    url: "https://www.facebook.com/events/100/",
    name: "Stub Name",
  };

  it("extracts every field from a realistic event page", () => {
    const e = parseEventPage(
      html,
      "Salsa Social Night | Facebook",
      stub,
      "https://www.facebook.com/groups/salsa/",
      "group",
      1730000500,
    )!;
    expect(e).not.toBeNull();
    expect(e.fbid).toBe("100");
    expect(e.title).toBe("Salsa Social Night");
    expect(e.startTs).toBe(1730000000);
    expect(e.endTs).toBe(1730010800);
    expect(e.timezone).toBe("Europe/Warsaw");
    expect(e.location).toBe("Klub Tango, ul. Taneczna 5, Poznań");
    expect(e.city).toBe("Poznań");
    expect(e.coverUrl).toBe("https://scontent.xx.fbcdn.net/cover_big.jpg");
    expect(e.description).toBe("Wielka impreza — zapraszamy wszystkich");
    // connected-users count is preferred over interested_users_count.
    expect(e.attendees).toBe(84);
    expect(e.source).toBe("https://www.facebook.com/groups/salsa/");
    expect(e.sourceType).toBe("group");
    expect(e.scrapedAt).toBe(1730000500);
  });

  it("attaches the hosts (creator + Page co-host), excluding attendees", () => {
    const orgs = parseOrganizers(html);
    expect(orgs.map((o) => o.id)).toEqual(["1237272891", "555"]); // guest 888 excluded
    expect(orgs[0]).toEqual({
      id: "1237272891",
      name: "Alan Solski",
      url: "https://www.facebook.com/alan.solski",
    });
    expect(orgs[1]).toEqual({
      id: "555",
      name: "Tango Klub",
      url: "https://www.facebook.com/tangoklub",
    });
  });
});

describe("expandEventDates (multi-date fixture)", () => {
  const html = fixture("multi-date-event.html");
  const stub: EventStub = {
    id: "100",
    url: "https://www.facebook.com/events/100/",
    name: "Stub Name",
  };

  it("expands a multi-date event into one row per occurrence, sharing details", () => {
    const primary = parseEventPage(
      html,
      "Weekly Jam | Facebook",
      stub,
      "src",
      "organizer",
      1,
    )!;
    const rows = expandEventDates(primary, html);

    // The landing page (stub id 100) plus its three sibling occurrences.
    expect(rows.map((r) => r.fbid).sort()).toEqual(["100", "111", "222", "333"]);
    for (const r of rows) {
      expect(r.title).toBe("Weekly Jam");
      expect(r.location).toBe("Klub X, Poznań");
      expect(r.source).toBe("src");
    }
    const byId = Object.fromEntries(rows.map((r) => [r.fbid, r]));
    expect(byId["222"].startTs).toBe(1730604800);
    expect(byId["222"].endTs).toBeNull();
    expect(byId["222"].url).toBe("https://www.facebook.com/events/222/");
    expect(byId["333"].startTs).toBe(1731209600);
    expect(byId["333"].endTs).toBe(1731213200);
  });
});
