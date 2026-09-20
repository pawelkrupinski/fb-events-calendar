/**
 * Cancelled events must be identified and removed.
 *
 * A cancelled Facebook event keeps a fully intact page — title, date, location,
 * cover and attendee count all still parse — so nothing the parser reads can
 * tell it apart from a live event. It sat in the calendar until its date
 * passed, which is how a cancelled bonfire meetup stayed on the schedule for
 * the evening it was cancelled. The only signal is the embedded "is_canceled"
 * flag (Facebook's own JSON key, so it survives whatever language the account's
 * UI is in) plus a rendered notice.
 *
 * The cancellation checks below import from packages/fb-parser, which is pure
 * parsing with no config.js dependency — so they never pay config.js's
 * import-time side effect (it resolves the DB path once at import time). The
 * refreshEvent checks still need packages/fb-client, which is also config.js-
 * free (it takes a mocked Playwright context, not a real cookie/DB-backed
 * session), so this file as a whole never touches the real database. A
 * DB-backed case must still NOT live here; those live in freshness.test.ts,
 * which sets DB_PATH before anything reads it.
 */
import { describe, it, expect } from "vitest";
import { isEventCancelled, parseEventPage } from "../packages/fb-parser/index.js";
import { refreshEvent } from "../packages/fb-client/index.js";
import { fixture } from "./helpers.js";

describe("isEventCancelled", () => {
  const html = fixture("cancelled-event.html");

  it("spots the flag on a real cancelled event page", () => {
    expect(isEventCancelled(html)).toBe(true);
  });

  it("still parses the whole event — which is exactly why the flag is needed", () => {
    const ev = parseEventPage(
      html,
      "OGNISKO & CHILL w Dobrym Towarzystwie | Facebook",
      {
        id: "1068716402502795",
        url: "https://www.facebook.com/events/1068716402502795/",
        name: "stub",
      },
      "https://www.facebook.com/dobre.towarzystwo.poznan/",
      "organizer",
      1788000000,
    )!;
    // Everything looks healthy: a parser-only check could never catch this.
    expect(ev).not.toBeNull();
    expect(ev.startTs).toBe(1788015600);
    expect(ev.location).toBe("Grunwaldzki Park Społeczny");
    expect(ev.attendees).toBe(12);
  });

  it("reads a live event as not cancelled", () => {
    expect(isEventCancelled(fixture("event-page.html"))).toBe(false);
    // The flag is present-and-false on every ordinary event page, so matching
    // the key alone would condemn the entire calendar.
    expect(isEventCancelled('{"name":"x","is_canceled":false}')).toBe(false);
    expect(isEventCancelled('{"name":"x","is_canceled": true}')).toBe(true);
  });
});

/**
 * A Playwright context that serves `html` at `finalUrl` — enough of one for
 * refreshEvent, which only navigates, reads the content and asks where it
 * landed. No browser, no network.
 */
function fakeContext(html: string, finalUrl: string, title = "Event | Facebook") {
  const page = {
    goto: async () => null,
    waitForTimeout: async () => {},
    content: async () => html,
    title: async () => title,
    url: () => finalUrl,
    close: async () => {},
  };
  return { newPage: async () => page } as never;
}

describe("refreshEvent on a cancelled event", () => {
  const cancelled = fixture("cancelled-event.html");
  const CHILD = "1068716402502795";
  const ROOT = "997095222998247";
  const ref = (fbid: string) => ({
    fbid,
    title: "OGNISKO & CHILL",
    startTs: 1788015600,
    source: "https://www.facebook.com/dobre.towarzystwo.poznan/",
    sourceType: "organizer" as const,
  });

  it("reports the cancellation and withholds the event from the caller's sink", async () => {
    const res = await refreshEvent(
      fakeContext(cancelled, `https://www.facebook.com/events/${CHILD}/`),
      ref(CHILD),
      1788000000,
    );
    expect(res.status).toBe("cancelled");
    expect(res.cancelledId).toBe(CHILD);
    // Withheld deliberately: the sink flushes before the verdicts are applied,
    // so returning it here would re-store the row that's about to be deleted.
    expect(res.events).toEqual([]);
  });

  it("still flags the cancelled date when reached through the series root", async () => {
    // /events/<root>/ redirects to whichever occurrence is next — here, the
    // cancelled one. The root is an alias (it gets folded), but the date it
    // resolved to must not survive as a row either.
    const res = await refreshEvent(
      fakeContext(cancelled, `https://www.facebook.com/events/${CHILD}/`),
      ref(ROOT),
      1788000000,
    );
    expect(res.status).toBe("alias");
    expect(res.canonicalId).toBe(CHILD);
    expect(res.cancelledId).toBe(CHILD);
    expect(res.events).toEqual([]);
  });

  it("leaves a live event alone", async () => {
    const res = await refreshEvent(
      fakeContext(fixture("event-page.html"), "https://www.facebook.com/events/100/",
        "Salsa Social Night | Facebook"),
      { ...ref("100"), startTs: 1730000000 },
      1729000000,
    );
    expect(res.status).toBe("ok");
    expect(res.cancelledId).toBeUndefined();
    expect(res.events.map((e) => e.fbid)).toEqual(["100"]);
  });
});
