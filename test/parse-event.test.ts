import { describe, it, expect } from "vitest";
import { parseEventPage, eventsUrl, type EventStub } from "../src/scraper/facebook.js";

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
    expect(e.coverUrl).toBe("https://img/cover.jpg");
    expect(e.description).toBe("Come along");
    expect(e.source).toBe("grp-url");
    expect(e.sourceType).toBe("group");
    expect(e.fbid).toBe("123");
    expect(e.scrapedAt).toBe(99);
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

  it("reads cover from the triple-nested cover_photo.viewer_image", () => {
    const h = `{"start_timestamp":1700000000}{"cover_photo":{"photo":{"viewer_image":{"height":1,"width":2,"uri":"https:\\/\\/img\\/c.jpg"}}}}`;
    const e = parseEventPage(h, "T", stub, "s", "group", 1)!;
    expect(e.coverUrl).toBe("https://img/c.jpg");
  });
});
