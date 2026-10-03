import { describe, it, expect } from "vitest";
import {
  parseEventPage,
  parseOrganizers,
  parseOccurrences,
  expandEventDates,
  canonicalEventId,
  eventsUrl,
  type EventStub,
} from "../packages/fb-parser/index.js";

const stub: EventStub = {
  id: "123",
  url: "https://www.facebook.com/events/123/",
  name: "Stub Name",
};

describe("eventsUrl", () => {
  it("appends /events to a bare group URL", () => {
    expect(eventsUrl("https://www.facebook.com/groups/42/")).toBe(
      "https://www.facebook.com/groups/42/events",
    );
  });
  it("leaves a URL that already ends in /events", () => {
    expect(eventsUrl("https://www.facebook.com/groups/42/events")).toBe(
      "https://www.facebook.com/groups/42/events",
    );
  });
  it("strips a trailing slash before appending", () => {
    expect(eventsUrl("https://www.facebook.com/SomePage")).toBe(
      "https://www.facebook.com/SomePage/events",
    );
  });
});

describe("parseEventPage", () => {
  const html = `
    <title>Real Event Name | Facebook</title>
    <meta property="og:image" content="https://img/cover.jpg" />
    <meta property="og:description" content="Come along" />
    {"start_timestamp":1700000000,"end_timestamp":1700003600}
    {"one_line_address":"ulica Testowa 1, Pozna\\u0144"}
  `;

  it("extracts title from <title>, stripping the Facebook suffix", () => {
    const e = parseEventPage(html, "Real Event Name | Facebook", stub, "src", "group", 99)!;
    expect(e.title).toBe("Real Event Name");
  });

  it("maps timestamps, location, cover, description and source", () => {
    const e = parseEventPage(html, "Real Event Name | Facebook", stub, "grp-url", "group", 99)!;
    expect(e.startTs).toBe(1700000000);
    expect(e.endTs).toBe(1700003600);
    expect(e.location).toBe("ulica Testowa 1, Poznań");
    expect(e.city).toBe("Poznań");
    expect(e.coverUrl).toBe("https://img/cover.jpg");
    expect(e.description).toBe("Come along");
    expect(e.source).toBe("grp-url");
    expect(e.sourceType).toBe("group");
    expect(e.fbid).toBe("123");
    expect(e.scrapedAt).toBe(99);
  });

  it("reads place coordinates from the full event_place copy", () => {
    // FB's shape: a slim event_place (no location) first, then the full one.
    const h = `{"start_timestamp":1700000000}
      {"event_place":{"__typename":"FreeformPlace","name":"Jezioro Strzeszy\\u0144skie","id":"1"}}
      {"event_place":{"__typename":"FreeformPlace","contextual_name":"Jezioro Strzeszy\\u0144skie","location":{"latitude":52.459628892298,"longitude":16.830481385307},"name":"Jezioro Strzeszy\\u0144skie"}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.lat).toBe(52.459628892298);
    expect(e.lng).toBe(16.830481385307);
  });

  it("leaves coordinates null when event_place is null", () => {
    const h = `{"start_timestamp":1700000000}{"event_place":null}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.lat).toBeNull();
    expect(e.lng).toBeNull();
  });

  it("returns null when there is no start timestamp", () => {
    expect(parseEventPage("<title>x</title>", "x", stub, "s", "group", 1)).toBeNull();
  });

  it("falls back to the stub name when the doc title is just 'Facebook'", () => {
    const h = `{"start_timestamp":1700000000}`;
    const e = parseEventPage(h, "Facebook", stub, "s", "group", 1)!;
    expect(e.title).toBe("Stub Name");
  });

  it("omits end when absent", () => {
    const h = `<title>T</title>{"start_timestamp":1700000000}`;
    const e = parseEventPage(h, "T", stub, "s", "organizer", 1)!;
    expect(e.endTs).toBeNull();
    expect(e.sourceType).toBe("organizer");
  });

  it("reads cover, description, timezone and attendees from embedded JSON", () => {
    // The real FB shapes (no og:* tags on the JS shell).
    const h = [
      `<title>JSON Event | Facebook</title>`,
      `{"start_timestamp":1700000000}`,
      `{"tz_display_name":"UTC+02"}`,
      `{"one_line_address":"ulica Kr\\u00f3tka 2, Pozna\\u0144"}`,
      `{"cover_photo":{"photo":{"viewer_image":{"height":600,"width":900,"uri":"https:\\/\\/img\\/cover.jpg"}}}}`,
      `{"event_description":{"text":"Opis wydarzenia \\u2014 zapraszamy"}}`,
      `{"interested_users_count":28}`,
      `{"event_connected_users":{"count":15}}`,
    ].join("");
    const e = parseEventPage(h, "JSON Event | Facebook", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBe("https://img/cover.jpg");
    expect(e.description).toBe("Opis wydarzenia — zapraszamy");
    expect(e.timezone).toBe("UTC+02");
    expect(e.location).toBe("ulica Krótka 2, Poznań");
    expect(e.attendees).toBe(15); // prefers connected-users over interested
  });

  it("falls back to interested_users_count for attendees", () => {
    const h = `<title>T</title>{"start_timestamp":1700000000}{"interested_users_count":7}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.attendees).toBe(7);
  });

  it("strips the FB unread-count badge prefix like '(6) '", () => {
    const h = `{"start_timestamp":1700000000}`;
    const e = parseEventPage(h, "(6) Poznańskie Halloween | Facebook", stub, "s", "group", 1)!;
    expect(e.title).toBe("Poznańskie Halloween");
  });

  it("strips the FB interested/going count badge like '(20+) '", () => {
    const h = `{"start_timestamp":1700000000}`;
    const e = parseEventPage(h, "(20+) Music Tribe Camp 2026 | Facebook", stub, "s", "group", 1)!;
    expect(e.title).toBe("Music Tribe Camp 2026");
  });

  it("reads cover from the triple-nested cover_photo.viewer_image", () => {
    const h = `{"start_timestamp":1700000000}{"cover_photo":{"photo":{"viewer_image":{"height":1,"width":2,"uri":"https:\\/\\/img\\/c.jpg"}}}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBe("https://img/c.jpg");
  });

  it("rejects a tiny 118x118 thumbnail and falls back to the og:image cover", () => {
    // An eventless cover otherwise grabs a 118x118 avatar/thumb — the bug that
    // gave many events the same picture. The real cover is the lookaside og:image.
    const h = [
      `<title>T</title>`,
      `<meta property="og:image" content="https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=123" />`,
      `{"start_timestamp":1700000000}`,
      `{"viewer_image":{"height":118,"width":118,"uri":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t39.30808-6\\/681_n.jpg?stp=dst-jpg_p118x118_tt6&oh=x"}}`,
    ].join("");
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBe(
      "https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=123",
    );
  });

  it("yields no cover when the only image is a tiny thumbnail", () => {
    const h = `<title>T</title>{"start_timestamp":1700000000}{"image":{"uri":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t39.30808-6\\/707_n.jpg?stp=dst-jpg_p118x118_tt6"}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBeNull();
  });

  it("keeps a large (960x960) cover image", () => {
    const h = `<title>T</title>{"start_timestamp":1700000000}{"viewer_image":{"height":960,"width":960,"uri":"https:\\/\\/img\\/big.jpg?stp=dst-jpg_s960x960_tt6"}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBe("https://img/big.jpg?stp=dst-jpg_s960x960_tt6");
  });

  it("attaches organizers parsed from event_creator", () => {
    const h = `<title>T</title>{"start_timestamp":1700000000}{"event_creator":{"__typename":"User","name":"Host A","id":"42","profile_picture":{}}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.organizers).toEqual([{ id: "42", name: "Host A", url: null }]);
  });
});

describe("parseOccurrences / expandEventDates (multi-date events)", () => {
  // FB "multiple dates" events list every date as a sibling event, each its own
  // node with its own id + start/end timestamps.
  const siblings =
    `"comet_neighboring_siblings":[` +
    `{"__typename":"Event","id":"111","start_timestamp":1700000000,"end_timestamp":1700003600},` +
    `{"__typename":"Event","id":"222","start_timestamp":1700604800},` + // no end
    `{"__typename":"Event","id":"333","start_timestamp":1701209600,"end_timestamp":1701213200}` +
    `]`;

  it("returns [] for an ordinary single-date event", () => {
    expect(parseOccurrences(`{"start_timestamp":1700000000}`)).toEqual([]);
  });

  it("parses each sibling's id, url and timestamps", () => {
    const occ = parseOccurrences(siblings);
    expect(occ).toEqual([
      {
        id: "111",
        startTs: 1700000000,
        endTs: 1700003600,
        url: "https://www.facebook.com/events/111/",
      },
      {
        id: "222",
        startTs: 1700604800,
        endTs: null,
        url: "https://www.facebook.com/events/222/",
      },
      {
        id: "333",
        startTs: 1701209600,
        endTs: 1701213200,
        url: "https://www.facebook.com/events/333/",
      },
    ]);
  });

  it("expands a multi-date event into one row per date, sharing details", () => {
    const html = `<title>Weekly Jam | Facebook</title>{"start_timestamp":1700000000,"end_timestamp":1700003600}${siblings}{"one_line_address":"Klub X, Pozna\\u0144"}`;
    const primary = parseEventPage(html, "Weekly Jam | Facebook", stub, "src", "organizer", 1)!;
    const rows = expandEventDates(primary, html);

    // stub id 123 (the page we landed on) + 3 siblings, deduped by id.
    expect(rows.map((r) => r.fbid).sort()).toEqual(["111", "123", "222", "333"]);
    // Every row keeps the shared details…
    for (const r of rows) {
      expect(r.title).toBe("Weekly Jam");
      expect(r.location).toBe("Klub X, Poznań");
      expect(r.source).toBe("src");
    }
    // …but each carries its own date + url.
    const byId = Object.fromEntries(rows.map((r) => [r.fbid, r]));
    expect(byId["222"].startTs).toBe(1700604800);
    expect(byId["222"].endTs).toBeNull();
    expect(byId["222"].url).toBe("https://www.facebook.com/events/222/");
  });

  it("returns just the event itself when there are no siblings", () => {
    const html = `{"start_timestamp":1700000000}`;
    const primary = parseEventPage(html, "T", stub, "src", "group", 1)!;
    expect(expandEventDates(primary, html).map((r) => r.fbid)).toEqual(["123"]);
  });
});

describe("canonicalEventId", () => {
  it("reads the id from an ordinary event URL", () => {
    expect(canonicalEventId("https://www.facebook.com/events/2050386932189246/")).toBe(
      "2050386932189246",
    );
  });

  it("prefers the occurrence over the series root in a two-segment URL", () => {
    // /events/<root>/<occurrence>/ — the root redirects here, and it's the
    // occurrence that is the real, dated event.
    expect(
      canonicalEventId("https://www.facebook.com/events/2050386918855914/2140744499820155/"),
    ).toBe("2140744499820155");
  });

  it("ignores query strings", () => {
    expect(
      canonicalEventId(
        "https://www.facebook.com/events/2050386918855914/2050386942189245/?active_tab=about",
      ),
    ).toBe("2050386942189245");
  });

  it("returns null for a URL with no event id", () => {
    expect(canonicalEventId("https://www.facebook.com/groups/123/")).toBeNull();
  });
});

describe("parseOrganizers", () => {
  // The real FB shapes: hosts live in event_hosts_that_can_view_guestlist, each
  // with __typename (User/Page/Group) + __isProfile + nested objects, fields in
  // no fixed order. Pages AND Groups are valid co-organizers and are kept; only
  // the hosts array is scanned, so attendees with the same shape are excluded.
  const html = [
    `{"event_creator":{"__typename":"User","__isProfile":"User","name":"Alan Solski","id":"1237272891"}}`,
    `"event_hosts_that_can_view_guestlist":[`,
    `{"__typename":"User","__isProfile":"User","id":"1237272891","name":"Alan Solski","profile_picture":{"uri":"x"},"url":"https:\\/\\/www.facebook.com\\/alan.solski"},`,
    `{"__typename":"User","__isProfile":"User","id":"555","name":"Co Host","url":"https:\\/\\/www.facebook.com\\/co.host"},`,
    `{"__typename":"Group","id":"999","name":"Poznań Wydarzenia","url":"https:\\/\\/www.facebook.com\\/groups\\/pozwyd\\/"}],`,
    // An ATTENDEE elsewhere on the page — same JSON shape, must NOT be captured.
    `"connected_users":[{"__typename":"User","id":"888","name":"Random Guest","url":"https:\\/\\/www.facebook.com\\/guest"}]`,
  ].join("");

  it("captures every host (multiple co-hosts + a Group), keeps the group's url, excludes attendees", () => {
    const orgs = parseOrganizers(html);
    expect(orgs.map((o) => o.id)).toEqual(["1237272891", "555", "999"]); // guest 888 excluded
    expect(orgs[0]).toEqual({
      id: "1237272891",
      name: "Alan Solski",
      url: "https://www.facebook.com/alan.solski", // resolved from the array entry
    });
    expect(orgs[1].name).toBe("Co Host");
    // A Group co-organizer is kept, with its /groups/ link intact.
    expect(orgs[2]).toEqual({
      id: "999",
      name: "Poznań Wydarzenia",
      url: "https://www.facebook.com/groups/pozwyd/",
    });
  });

  it("returns [] when no host info is present", () => {
    expect(parseOrganizers(`{"start_timestamp":1}`)).toEqual([]);
  });

  it("keeps the creator with a null url when none is exposed", () => {
    const h = `{"event_creator":{"__typename":"User","name":"Solo","id":"7","profile_picture":{}}}`;
    expect(parseOrganizers(h)).toEqual([{ id: "7", name: "Solo", url: null }]);
  });
});
