import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent, Organizer } from "../src/models.js";

// Throwaway DB so the test never touches the real events.db.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-org-"));
process.env.DB_PATH = join(tmp, "test.db");

const {
  migrate,
  upsertEvents,
  closeDb,
  listOrganizers,
  getOrganizer,
  setOrganizerTags,
  applyAllOrganizerTags,
  eventsMissingOrganizers,
  eventsForSource,
  listSources,
  upsertSource,
} = await import("../src/db.js");
const {
  getOrganizers,
  listOrganizerEvents,
  saveOrganizerTags,
  applyOrganizerTags,
  addOrganizerSource,
  fetchOrganizerEvents,
} = await import("../src/web/organizers-api.js");

const O1: Organizer = {
  id: "o1",
  name: "Org One",
  url: "https://www.facebook.com/org.one/",
};
const O2: Organizer = {
  id: "o2",
  name: "Org Two",
  url: "https://www.facebook.com/org.two",
};

const NOW = 1_900_000_000;

function ev(overrides: Partial<AppEvent>): AppEvent {
  return {
    fbid: "x",
    title: "Event",
    startTs: NOW,
    endTs: NOW + 3600,
    timezone: "UTC",
    location: null,
    city: null,
    description: null,
    url: "https://www.facebook.com/events/x/",
    coverUrl: null,
    source: "https://www.facebook.com/groups/g/",
    sourceType: "group",
    attendees: null,
    scrapedAt: 1,
    tags: [],
    organizers: [],
    ...overrides,
  };
}

beforeAll(() => {
  migrate();
  // Distinct starts so the recurring-occurrence dedup (keyed on
  // title+start+source) keeps them as separate rows.
  upsertEvents([
    ev({ fbid: "e1", startTs: NOW, organizers: [O1] }),
    ev({ fbid: "e2", startTs: NOW + 3600, organizers: [O1] }),
    ev({ fbid: "e3", startTs: NOW + 7200, organizers: [O2] }),
    // Has a URL but no host — the backfill work-list should include it.
    ev({ fbid: "e4", startTs: NOW + 10800, organizers: [] }),
  ]);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("organizer persistence + listing", () => {
  it("lists organizers by event count, most first", () => {
    const orgs = listOrganizers();
    expect(orgs.map((o) => [o.id, o.count])).toEqual([
      ["o1", 2],
      ["o2", 1],
    ]);
    expect(orgs[0].name).toBe("Org One");
    expect(orgs[0].url).toBe("https://www.facebook.com/org.one/");
  });

  it("queues events with no organizer for backfill", () => {
    const missing = eventsMissingOrganizers().map((e) => e.fbid);
    expect(missing).toEqual(["e4"]);
  });

  it("lists an organizer's own events for unfolding", () => {
    const evs = listOrganizerEvents({ id: "o1" });
    expect(evs.map((e) => e.fbid).sort()).toEqual(["e1", "e2"]);
    expect(evs[0]).toMatchObject({ title: "Event" });
    expect(typeof evs[0].start).toBe("string"); // ISO 8601
    expect(listOrganizerEvents({ id: "o2" }).map((e) => e.fbid)).toEqual(["e3"]);
    expect(() => listOrganizerEvents({ id: "" })).toThrow();
  });
});

describe("organizer tags", () => {
  it("saves tags and applies them to the organizer's events", () => {
    const saved = setOrganizerTags("o1", [" jazz ", "jazz", "live"]);
    expect(saved).toEqual(["jazz", "live"]); // trimmed + deduped
    expect(getOrganizer("o1")!.tags).toEqual(["jazz", "live"]);

    const r = applyOrganizerTags({ id: "o1" }); // uses stored tags
    expect(r.applied).toBe(4); // 2 events × 2 tags
    const byId = Object.fromEntries(
      eventsForSource("https://www.facebook.com/groups/g/").map((e) => [
        e.fbid,
        e.tags.sort(),
      ]),
    );
    expect(byId.e1).toEqual(["jazz", "live"]);
    expect(byId.e3).toEqual([]); // o2's event untouched
  });

  it("applyAllOrganizerTags materializes every organizer's tags", () => {
    saveOrganizerTags({ id: "o2", tags: ["folk"] });
    const inserted = applyAllOrganizerTags();
    expect(inserted).toBe(1); // only e3 gains "folk" (o1's already applied)
    const e3 = eventsForSource("https://www.facebook.com/groups/g/").find(
      (e) => e.fbid === "e3",
    )!;
    expect(e3.tags).toEqual(["folk"]);
  });

  it("rejects unknown organizer ids", () => {
    expect(() => saveOrganizerTags({ id: "nope", tags: ["x"] })).toThrow();
  });
});

describe("add organizer to watchlist", () => {
  it("flags isSource and creates an organizer source", () => {
    expect(getOrganizers().find((o) => o.id === "o2")!.isSource).toBe(false);

    const r = addOrganizerSource({ id: "o2" }, NOW);
    expect(r.url).toBe("https://www.facebook.com/org.two/");
    expect(r.alreadySource).toBe(false);

    const src = listSources().find((s) => s.url === r.url)!;
    expect(src.type).toBe("organizer");
    expect(src.label).toBe("Org Two");
    expect(src.tags).toEqual(["folk"]); // carried from the organizer

    expect(getOrganizers().find((o) => o.id === "o2")!.isSource).toBe(true);
  });

  it("is idempotent (already a source)", () => {
    const r = addOrganizerSource({ id: "o2" }, NOW);
    expect(r.alreadySource).toBe(true);
  });
});

describe("fetch organizer events on demand", () => {
  it("rejects unknown organizer ids before touching the scraper", () => {
    expect(() => fetchOrganizerEvents({ id: "nope" }, NOW)).toThrow();
  });

  it('"watched" reflects only ACTIVE sources, not inactive fetch-only ones', () => {
    // An organizer fetched on demand is recorded as an INACTIVE source so its
    // events survive purge — but it must NOT read as watched.
    upsertSource(
      "https://www.facebook.com/org.one/",
      { type: "organizer", active: false },
      NOW,
    );
    expect(getOrganizers().find((o) => o.id === "o1")!.isSource).toBe(false);

    // Promoting it to active flips the flag.
    upsertSource("https://www.facebook.com/org.one/", { active: true }, NOW);
    expect(getOrganizers().find((o) => o.id === "o1")!.isSource).toBe(true);
  });
});
