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
  setOrganizerIgnoredState,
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

describe("organizer tags (live reconcile)", () => {
  const tagsOf = () =>
    Object.fromEntries(
      eventsForSource("https://www.facebook.com/groups/g/").map((e) => [
        e.fbid,
        e.tags.sort(),
      ]),
    );

  it("adding tags saves defaults AND tags all the organizer's events at once", () => {
    const r = saveOrganizerTags({ id: "o1", tags: [" jazz ", "jazz", "live"] });
    expect(r.tags).toEqual(["jazz", "live"]); // trimmed + deduped
    expect(r.tagged).toBe(4); // 2 events × 2 added tags
    expect(r.untagged).toBe(0);
    expect(getOrganizer("o1")!.tags).toEqual(["jazz", "live"]);
    const byId = tagsOf();
    expect(byId.e1).toEqual(["jazz", "live"]);
    expect(byId.e3).toEqual([]); // o2's event untouched
  });

  it("removing a tag detags the events; the same call can add another", () => {
    // Drop "jazz", add "swing" in one set.
    const r = saveOrganizerTags({ id: "o1", tags: ["live", "swing"] });
    expect(r.tags).toEqual(["live", "swing"]);
    expect(r.tagged).toBe(2); // swing → e1, e2
    expect(r.untagged).toBe(2); // jazz stripped from e1, e2
    expect(getOrganizer("o1")!.tags).toEqual(["live", "swing"]);
    expect(tagsOf().e1).toEqual(["live", "swing"]); // jazz gone, swing added
  });

  it("applyAllOrganizerTags re-materializes stored defaults (already live → 0)", () => {
    const r = saveOrganizerTags({ id: "o2", tags: ["folk"] }); // applies folk→e3 now
    expect(r.tagged).toBe(1);
    expect(tagsOf().e3).toEqual(["folk"]);
    expect(applyAllOrganizerTags()).toBe(0); // nothing new — already applied live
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

describe("ignore organizer", () => {
  const O3: Organizer = {
    id: "o3",
    name: "Spam Org",
    url: "https://www.facebook.com/spam.org",
  };

  beforeAll(() => {
    upsertEvents([
      ev({ fbid: "s1", organizers: [O3], title: "Spam A", startTs: NOW + 100 }),
      ev({ fbid: "s2", organizers: [O3], title: "Spam B", startTs: NOW + 200 }),
    ]);
  });

  it("ignoring deletes the organizer's events but keeps it listed (count 0, ignored)", () => {
    expect(listOrganizers().find((o) => o.id === "o3")!.count).toBe(2);
    const r = setOrganizerIgnoredState({ id: "o3", ignored: true }, NOW);
    expect(r.deleted).toBe(2);
    const o3 = listOrganizers().find((o) => o.id === "o3")!;
    expect(o3.ignored).toBe(true);
    expect(o3.count).toBe(0);
    expect(listOrganizerEvents({ id: "o3" })).toEqual([]); // events gone
  });

  it("future events hosted by an ignored organizer are not persisted", () => {
    upsertEvents([
      ev({ fbid: "s3", organizers: [O3], title: "Spam C", startTs: NOW + 300 }),
    ]);
    expect(listOrganizerEvents({ id: "o3" })).toEqual([]); // still none
  });

  it("un-ignoring lets its events persist again", () => {
    setOrganizerIgnoredState({ id: "o3", ignored: false }, NOW);
    upsertEvents([
      ev({ fbid: "s4", organizers: [O3], title: "Spam D", startTs: NOW + 400 }),
    ]);
    expect(listOrganizerEvents({ id: "o3" }).map((e) => e.fbid)).toEqual(["s4"]);
    expect(listOrganizers().find((o) => o.id === "o3")!.ignored).toBe(false);
  });

  it("rejects unknown organizer ids", () => {
    expect(() => setOrganizerIgnoredState({ id: "nope", ignored: true }, NOW)).toThrow();
  });
});
