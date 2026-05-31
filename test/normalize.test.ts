import { describe, it, expect } from "vitest";
import type { EventData } from "facebook-event-scraper";
import {
  normalizeEvent,
  formatLocation,
  attendeeCount,
} from "../src/scraper/normalize.js";

function baseEvent(overrides: Partial<EventData> = {}): EventData {
  return {
    id: "123",
    name: "Test Event",
    description: "A great time",
    location: null,
    hosts: [],
    startTimestamp: 1_700_000_000,
    endTimestamp: 1_700_003_600,
    formattedDate: "whenever",
    photo: null,
    video: null,
    onlineDetails: null,
    ticketUrl: null,
    usersResponded: 42,
    url: "https://www.facebook.com/events/123",
    parentEvent: null,
    siblingEvents: [],
    timezone: "Europe/Warsaw",
    ...overrides,
  } as unknown as EventData;
}

describe("formatLocation", () => {
  it("returns null for missing location", () => {
    expect(formatLocation(null)).toBeNull();
    expect(formatLocation(undefined)).toBeNull();
  });

  it("joins name, address and city, de-duping repeats", () => {
    // name == address, so it appears once, then city.
    expect(
      formatLocation({
        name: "Klub Hybrydy",
        address: "Klub Hybrydy",
        city: { name: "Warsaw" },
      }),
    ).toBe("Klub Hybrydy, Warsaw");
  });

  it("returns null when all fields are blank", () => {
    expect(formatLocation({ name: "", address: null, city: null })).toBeNull();
  });
});

describe("attendeeCount", () => {
  it("returns usersResponded when present", () => {
    expect(attendeeCount({ usersResponded: 5 })).toBe(5);
  });

  it("returns null when absent", () => {
    expect(
      attendeeCount({ usersResponded: undefined as unknown as number }),
    ).toBeNull();
  });
});

describe("normalizeEvent", () => {
  it("maps FB EventData to AppEvent with source context", () => {
    const e = normalizeEvent(baseEvent(), "group-url", "group", 1_700_000_500);
    expect(e).toEqual({
      fbid: "123",
      title: "Test Event",
      startTs: 1_700_000_000,
      endTs: 1_700_003_600,
      timezone: "Europe/Warsaw",
      location: null,
      description: "A great time",
      url: "https://www.facebook.com/events/123",
      coverUrl: null,
      source: "group-url",
      sourceType: "group",
      attendees: 42,
      scrapedAt: 1_700_000_500,
    });
  });

  it("handles missing end/photo/timezone", () => {
    const e = normalizeEvent(
      baseEvent({ endTimestamp: null, photo: null, timezone: undefined }),
      "org",
      "organizer",
      1,
    );
    expect(e.endTs).toBeNull();
    expect(e.coverUrl).toBeNull();
    expect(e.timezone).toBeNull();
    expect(e.sourceType).toBe("organizer");
  });

  it("extracts cover photo url", () => {
    const e = normalizeEvent(
      baseEvent({
        photo: {
          id: "p1",
          url: "https://img/cover.jpg",
          imageUri: "x",
        } as EventData["photo"],
      }),
      "org",
      "organizer",
      1,
    );
    expect(e.coverUrl).toBe("https://img/cover.jpg");
  });
});
