import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB so the test never touches the real events.db.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-srctags-"));
process.env.DB_PATH = join(tmp, "test.db");

const {
  migrate,
  upsertEvents,
  closeDb,
  listSources,
  getSource,
  upsertSource,
  applyTagsToSource,
  sourcesByStaleness,
  markSourceScraped,
  activeSources,
} = await import("../src/db.js");
const { getCalendarEvents, getSources, getTags } = await import(
  "../src/web/events-api.js"
);
const {
  saveSource,
  removeSource,
  applyTags,
  setSourceTags,
  adminListSources,
  listSourceEvents,
  saveEventTags,
} = await import("../src/web/admin-api.js");

const GROUP = "https://www.facebook.com/groups/dance/";
const NOW = 1_900_000_000;
const iso = (ts: number) => new Date(ts * 1000).toISOString();
/** Window straddling NOW so getCalendarEvents surfaces the fixtures. */
const inWindow = () => getCalendarEvents(iso(NOW - 86_400), iso(NOW + 86_400));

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
    url: null,
    coverUrl: null,
    source: GROUP,
    sourceType: "group",
    attendees: null,
    scrapedAt: 1,
    tags: [],
    ...overrides,
  };
}

beforeAll(() => {
  migrate();
  upsertEvents([
    ev({ fbid: "e1" }),
    // Distinct start so the duplicate-occurrence guard treats it as its own
    // event, not a twin of e1 (same title/source).
    ev({ fbid: "e2", startTs: NOW + 3600, endTs: NOW + 7200 }),
    // Distinct start too: otherwise it shares e1's (title, start) and the
    // cross-source occurrence guard would (correctly) merge it into e1.
    ev({
      fbid: "e3",
      startTs: NOW + 7200,
      endTs: NOW + 10800,
      source: "https://www.facebook.com/groups/other/",
    }),
  ]);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("source CRUD", () => {
  it("upserts and reads back a source with tags + active", () => {
    upsertSource(GROUP, { type: "group", label: "Dance", tags: ["dance"] }, NOW);
    const s = getSource(GROUP)!;
    expect(s.label).toBe("Dance");
    expect(s.tags).toEqual(["dance"]);
    expect(s.active).toBe(true);
  });

  it("merges partial updates (toggling active keeps tags)", () => {
    upsertSource(GROUP, { active: false }, NOW);
    const s = getSource(GROUP)!;
    expect(s.active).toBe(false);
    expect(s.tags).toEqual(["dance"]); // unchanged
  });
});

describe("tag application", () => {
  it("applies group tags to all its events and surfaces them on the calendar", () => {
    const inserted = applyTagsToSource(GROUP, ["dance", "social"]);
    expect(inserted).toBe(4); // 2 events × 2 tags

    const out = inWindow();
    const e1 = out.find((e) => e.id === "e1")!;
    expect(e1.extendedProps.tags.sort()).toEqual(["dance", "social"]);
    // The other group's event is untouched.
    const e3 = out.find((e) => e.id === "e3")!;
    expect(e3.extendedProps.tags).toEqual([]);
  });

  it("re-applying is idempotent (union, no duplicate rows)", () => {
    expect(applyTagsToSource(GROUP, ["dance"])).toBe(0);
  });

  it("getTags reports counts per tag", () => {
    const tags = Object.fromEntries(getTags().map((t) => [t.tag, t.count]));
    expect(tags.dance).toBe(2);
    expect(tags.social).toBe(2);
  });
});

describe("admin-api", () => {
  it("normalizes URL + tags on save and rejects non-fb URLs", () => {
    const saved = saveSource(
      { url: "https://facebook.com/groups/Yoga?ref=x", tags: [" Yoga ", "yoga", ""] },
      NOW,
    );
    expect(saved.url).toBe("https://www.facebook.com/groups/Yoga/");
    expect(saved.tags).toEqual(["Yoga"]); // trimmed, deduped (case-insensitive), blanks dropped
    expect(() => saveSource({ url: "https://evil.com/x" }, NOW)).toThrow();
  });

  it("applyTags via admin uses stored tags when none given", () => {
    const r = applyTags({ url: GROUP });
    expect(r.tags).toEqual(["dance"]); // GROUP's stored default tags
    expect(r.applied).toBe(0); // already applied above
  });

  it("getSources lists DB sources with counts", () => {
    const byUrl = Object.fromEntries(getSources().map((s) => [s.source, s]));
    expect(byUrl[GROUP].count).toBe(2);
    expect(byUrl[GROUP].tags).toEqual(["dance"]);
  });

  it("adminListSources includes active + derived display label", () => {
    const yoga = adminListSources().find((s) =>
      s.url.includes("/groups/Yoga/"),
    )!;
    expect(yoga.displayLabel).toBeTruthy();
    expect(yoga.count).toBe(0);
  });

  it("listSourceEvents returns the source's events with their tags", () => {
    const events = listSourceEvents({ url: GROUP });
    expect(events.map((e) => e.fbid).sort()).toEqual(["e1", "e2"]);
    expect(events[0].tags.sort()).toEqual(["dance", "social"]);
    expect(typeof events[0].start).toBe("string"); // ISO
  });

  it("saveEventTags replaces just that event's tags (set semantics)", () => {
    const r = saveEventTags({ fbid: "e1", tags: ["solo", " solo ", "lead"] });
    expect(r.tags.sort()).toEqual(["lead", "solo"]); // deduped + trimmed
    const byId = Object.fromEntries(
      listSourceEvents({ url: GROUP }).map((e) => [e.fbid, e.tags.sort()]),
    );
    expect(byId.e1).toEqual(["lead", "solo"]); // replaced, dance/social gone
    expect(byId.e2).toEqual(["dance", "social"]); // sibling untouched
  });

  it("deletes a source and its events", () => {
    removeSource({ url: GROUP, withEvents: true });
    expect(getSource(GROUP)).toBeNull();
    expect(inWindow().some((e) => e.id === "e1")).toBe(false);
    // event_tags for the deleted events are gone too.
    expect(getTags().some((t) => t.tag === "social")).toBe(false);
    expect(listSources().some((s) => s.url === GROUP)).toBe(false);
  });
});

describe("least-recently-scraped ordering", () => {
  const A = "https://www.facebook.com/groups/stale-a/";
  const B = "https://www.facebook.com/groups/stale-b/";
  const C = "https://www.facebook.com/groups/stale-c/";

  it("orders never-scraped first, then ascending by last_scraped_at", () => {
    for (const url of [A, B, C]) upsertSource(url, { type: "group" }, NOW);
    // A scraped most recently, B earlier, C never.
    markSourceScraped(A, 9000);
    markSourceScraped(B, 5000);

    const mine = [getSource(A)!, getSource(B)!, getSource(C)!];
    const order = sourcesByStaleness(mine).map((s) => s.url);
    expect(order).toEqual([C, B, A]); // 0 (never) < 5000 < 9000
  });

  it("markSourceScraped advances a source to the back on the next pass", () => {
    markSourceScraped(C, 12_000); // C was the stalest; now it's the freshest
    const mine = [getSource(A)!, getSource(B)!, getSource(C)!];
    const order = sourcesByStaleness(mine).map((s) => s.url);
    expect(order).toEqual([B, A, C]); // 5000 < 9000 < 12000
  });

  it("ties on last_scraped_at break by url", () => {
    markSourceScraped(A, 7000);
    markSourceScraped(B, 7000);
    const order = sourcesByStaleness([getSource(B)!, getSource(A)!]).map(
      (s) => s.url,
    );
    expect(order).toEqual([A, B]); // stable, alphabetical by url
  });

  it("activeSources carries lastScrapedAt for ordering whole-run", () => {
    const a = activeSources().find((s) => s.url === A)!;
    expect(a.lastScrapedAt).toBe(7000);
  });
});

describe("setSourceTags (live reconcile)", () => {
  const S = "https://www.facebook.com/groups/reconcile/";

  beforeAll(() => {
    // Distinct (title, start) so the recurring-occurrence dedupe keeps them as
    // two separate rows.
    upsertEvents([
      ev({ fbid: "r1", source: S, title: "R one", startTs: NOW }),
      ev({ fbid: "r2", source: S, title: "R two", startTs: NOW + 7200 }),
    ]);
    upsertSource(S, { type: "group" }, NOW);
  });

  it("adding tags saves the defaults AND tags every event", () => {
    const r = setSourceTags({ url: S, tags: [" a ", "a", "b"] }, NOW);
    expect(r.tags).toEqual(["a", "b"]); // trimmed + deduped
    expect(r.tagged).toBe(4); // 2 events × 2 tags
    expect(r.untagged).toBe(0);
    expect(getSource(S)!.tags).toEqual(["a", "b"]); // stored default updated
  });

  it("removing a tag detags the events; the same call can add another", () => {
    const r = setSourceTags({ url: S, tags: ["a", "c"] }, NOW); // drop b, add c
    expect(r.tags).toEqual(["a", "c"]);
    expect(r.tagged).toBe(2); // c → r1, r2
    expect(r.untagged).toBe(2); // b stripped from r1, r2
    const tags = listSourceEvents({ url: S }).map((e) => e.tags.sort());
    expect(tags).toEqual([
      ["a", "c"],
      ["a", "c"],
    ]);
  });

  it("rejects an unknown source", () => {
    expect(() =>
      setSourceTags({ url: "https://www.facebook.com/groups/nope/", tags: ["x"] }, NOW),
    ).toThrow();
  });
});

describe("calendar group filter contract", () => {
  // The calendar builds one checkbox per getSources() entry, keyed by `source`,
  // and hides an event when its `extendedProps.source` is in the disabled set.
  // That only works if the two keys are the SAME string — this guards it, plus
  // the show/hide behaviour of the disabled-set predicate the calendar uses.
  const F = "https://www.facebook.com/groups/filterkey/";

  beforeAll(() => {
    upsertSource(F, { type: "group" }, NOW);
    upsertEvents([
      ev({ fbid: "fk1", source: F, title: "FK one", startTs: NOW }),
      ev({ fbid: "fk2", source: F, title: "FK two", startTs: NOW + 7200 }),
    ]);
  });

  it("a group's filter key matches its events' source", () => {
    const keys = new Set(getSources().map((s) => s.source));
    expect(keys.has(F)).toBe(true); // the calendar renders a checkbox for F
    const fEvents = inWindow().filter((e) => e.extendedProps.source === F);
    expect(fEvents.length).toBe(2);
    // Every one of F's events carries exactly the checkbox's key.
    expect(fEvents.every((e) => keys.has(e.extendedProps.source))).toBe(true);
  });

  it("disabling the source hides exactly its events; re-enabling shows them", () => {
    const events = inWindow();
    const total = events.length;
    const fCount = events.filter((e) => e.extendedProps.source === F).length;
    expect(fCount).toBe(2);

    // Disabled-set filter (the predicate calendar.js's refresh() applies).
    const disabled = new Set([F]);
    const hidden = events.filter((e) => !disabled.has(e.extendedProps.source));
    expect(hidden.some((e) => e.extendedProps.source === F)).toBe(false); // F gone
    expect(hidden.length).toBe(total - fCount);

    // Re-enabled (empty disabled set) → F's events are back.
    const shown = events.filter((e) => !new Set().has(e.extendedProps.source));
    expect(shown.filter((e) => e.extendedProps.source === F).length).toBe(2);
    expect(shown.length).toBe(total);
  });
});
