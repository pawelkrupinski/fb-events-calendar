import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, makeEvent, makeOrganizer, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-mut-");

const {
  migrate,
  upsertEvents,
  closeDb,
  recordPastEvents,
  knownPastEventIds,
  knownEventIds,
  distinctSources,
  purgeSourcesNotIn,
  upsertSource,
  getSource,
  deleteSource,
  applyTagsToSource,
  tagCounts,
  eventsMissingOrganizers,
  persistEventOrganizers,
  eventsForOrganizer,
  setOrganizerTags,
  applyAllOrganizerTags,
  eventsScrapedSince,
} = await import("../src/db.js");

beforeAll(() => migrate());

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("past events", () => {
  it("records ids and reads them back", () => {
    expect(recordPastEvents(["p1", "p2"], 100)).toBe(2);
    expect([...knownPastEventIds()].sort()).toEqual(["p1", "p2"]);
  });

  it("re-recording is idempotent (only new ids count)", () => {
    expect(recordPastEvents(["p2", "p3"], 100)).toBe(1); // only p3 is new
    expect([...knownPastEventIds()].sort()).toEqual(["p1", "p2", "p3"]);
  });

  it("recording nothing is a no-op", () => {
    expect(recordPastEvents([], 100)).toBe(0);
  });
});

describe("purgeSourcesNotIn", () => {
  const KEEP = "https://www.facebook.com/groups/keep/";
  const DROP = "https://www.facebook.com/groups/drop/";

  beforeAll(() => {
    upsertEvents([
      makeEvent({ fbid: "k1", source: KEEP, title: "K1", startTs: NOW }),
      makeEvent({ fbid: "d1", source: DROP, title: "D1", startTs: NOW }),
      makeEvent({ fbid: "d2", source: DROP, title: "D2", startTs: NOW + 3600 }),
    ]);
    applyTagsToSource(DROP, ["doomed"]);
  });

  it("deletes events whose source isn't kept, cascading their tags", () => {
    expect(tagCounts().some((t) => t.tag === "doomed")).toBe(true);
    // Keep everything currently stored except DROP, so other suites' events
    // (seeded into this shared DB) survive.
    const keep = distinctSources().filter((s) => s !== DROP);
    expect(purgeSourcesNotIn(keep)).toBe(2); // d1, d2

    const ids = knownEventIds();
    expect(ids.has("k1")).toBe(true);
    expect(ids.has("d1")).toBe(false);
    expect(ids.has("d2")).toBe(false);
    expect(tagCounts().some((t) => t.tag === "doomed")).toBe(false);
  });

  it("returns 0 when every source is kept", () => {
    expect(purgeSourcesNotIn(distinctSources())).toBe(0);
  });
});

describe("deleteSource", () => {
  const KEEP_EV = "https://www.facebook.com/groups/del-keep/";
  const WITH_EV = "https://www.facebook.com/groups/del-with/";

  beforeAll(() => {
    for (const url of [KEEP_EV, WITH_EV])
      upsertSource(url, { type: "group" }, NOW);
    upsertEvents([
      makeEvent({ fbid: "dk1", source: KEEP_EV, title: "DK1", startTs: NOW }),
      makeEvent({ fbid: "dw1", source: WITH_EV, title: "DW1", startTs: NOW }),
    ]);
    applyTagsToSource(WITH_EV, ["gone"]);
  });

  it("removes the source row but keeps events by default", () => {
    expect(deleteSource(KEEP_EV)).toBe(true);
    expect(getSource(KEEP_EV)).toBeNull();
    expect(knownEventIds().has("dk1")).toBe(true); // event survives
  });

  it("removes the source AND its events + tags with withEvents", () => {
    expect(deleteSource(WITH_EV, true)).toBe(true);
    expect(getSource(WITH_EV)).toBeNull();
    expect(knownEventIds().has("dw1")).toBe(false);
    expect(tagCounts().some((t) => t.tag === "gone")).toBe(false);
  });

  it("returns false for an unknown source", () => {
    expect(deleteSource("https://www.facebook.com/groups/nope/")).toBe(false);
  });
});

describe("organizer backfill", () => {
  const OS = "https://www.facebook.com/groups/backfill/";

  beforeAll(() => {
    upsertEvents([
      // url present, no host → on the work-list.
      makeEvent({
        fbid: "m1",
        source: OS,
        title: "M1",
        startTs: NOW,
        url: "https://www.facebook.com/events/m1/",
      }),
      // already has a host → not on the work-list.
      makeEvent({
        fbid: "m2",
        source: OS,
        title: "M2",
        startTs: NOW + 3600,
        url: "https://www.facebook.com/events/m2/",
        organizers: [makeOrganizer({ id: "o-known", name: "Known" })],
      }),
      // no url → can't be re-fetched, so never on the work-list.
      makeEvent({ fbid: "m3", source: OS, title: "M3", startTs: NOW + 7200, url: null }),
    ]);
  });

  it("eventsMissingOrganizers lists url'd events without a host", () => {
    const missing = eventsMissingOrganizers().map((e) => e.fbid);
    expect(missing).toContain("m1");
    expect(missing).not.toContain("m2"); // already linked
    expect(missing).not.toContain("m3"); // no url
  });

  it("persistEventOrganizers links a host and clears it from the work-list", () => {
    expect(
      persistEventOrganizers("m1", [makeOrganizer({ id: "o-new", name: "New Host" })], NOW),
    ).toBe(1);
    expect(eventsMissingOrganizers().map((e) => e.fbid)).not.toContain("m1");
    expect(eventsForOrganizer("o-new").map((e) => e.fbid)).toEqual(["m1"]);
  });

  it("applyAllOrganizerTags materializes each organizer's default tags onto its events", () => {
    setOrganizerTags("o-new", ["host-tag"]);
    expect(applyAllOrganizerTags()).toBe(1); // host-tag → m1
    const tags = eventsForOrganizer("o-new")[0].tags;
    expect(tags).toContain("host-tag");
  });
});

describe("eventsScrapedSince", () => {
  const SS = "https://www.facebook.com/groups/recent/";

  beforeAll(() => {
    upsertEvents([
      makeEvent({ fbid: "s-recent", source: SS, title: "recent", startTs: NOW, scrapedAt: 5000 }),
      makeEvent({ fbid: "s-old", source: SS, title: "old", startTs: NOW + 3600, scrapedAt: 1000 }),
    ]);
  });

  it("returns only events upserted at/after the cutoff", () => {
    const ids = eventsScrapedSince(4000).map((e) => e.fbid);
    expect(ids).toContain("s-recent");
    expect(ids).not.toContain("s-old");
  });
});
