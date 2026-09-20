// @vitest-environment node
/**
 * public/calendar.js, loaded and run as the real classic script it is (see
 * dom-helpers.ts). Because its top-level `function foo(){}` declarations
 * behave exactly as they would in a browser, they land on `window` and can be
 * asserted on directly — no production code changes needed.
 */
import { describe, it, expect, vi } from "vitest";
import { loadPage, ready, flush, installFetchMock } from "./dom-helpers.js";

/** Minimal stand-in for the Toast UI Calendar global the real CDN bundle
 * provides. Only the surface calendar.js actually calls. */
function fakeTui() {
  const instances: any[] = [];
  class Calendar {
    _view = "month";
    _date = new Date("2030-06-15T00:00:00Z");
    lastCreated: any[] = [];
    lastTheme: any;
    constructor(public container: any, public options: any) {
      instances.push(this);
    }
    getDate() {
      return { toDate: () => this._date };
    }
    getViewName() {
      return this._view;
    }
    getDateRangeStart() {
      return { toDate: () => new Date("2030-06-01T00:00:00Z") };
    }
    getDateRangeEnd() {
      return { toDate: () => new Date("2030-06-30T00:00:00Z") };
    }
    clear() {
      this.lastCreated = [];
    }
    createEvents(evs: any[]) {
      this.lastCreated = evs;
    }
    prev() {}
    next() {}
    today() {}
    changeView(v: string) {
      this._view = v;
    }
    setTheme(t: any) {
      this.lastTheme = t;
    }
  }
  return { tui: { Calendar }, instances };
}

/** Load index.html with the real nav.js + calendar.js, a fake `tui` global,
 * and an /api/events response of `events` (empty by default). No sources,
 * tags or cities, so those filter panels stay empty/hidden without error. */
function loadCalendar(events: any[] = []) {
  const { tui, instances } = fakeTui();
  const dom = loadPage("index.html", ["nav.js", "calendar.js"], {
    beforeParse(window) {
      window.tui = tui;
    },
  });
  const calls = installFetchMock(dom.window, (url) => {
    if (url.startsWith("/api/events")) return { body: events };
    if (url.startsWith("/api/sources")) return { body: [] };
    if (url.startsWith("/api/tags")) return { body: [] };
    if (url.startsWith("/api/cities")) return { body: [] };
    return undefined;
  });
  return { dom, instances, calls };
}

describe("isLongEvent", () => {
  it("is false with no end date", () => {
    const { dom } = loadCalendar();
    expect(dom.window.isLongEvent({ start: "2030-01-01", end: null })).toBe(false);
  });

  it("is false for a span of exactly 3 days", () => {
    const { dom } = loadCalendar();
    const start = "2030-01-01T00:00:00Z";
    const end = "2030-01-04T00:00:00Z"; // exactly 3*24h later
    expect(dom.window.isLongEvent({ start, end })).toBe(false);
  });

  it("is true once a span exceeds 3 days", () => {
    const { dom } = loadCalendar();
    const start = "2030-01-01T00:00:00Z";
    const end = "2030-01-04T00:00:01Z"; // one second past 3 days
    expect(dom.window.isLongEvent({ start, end })).toBe(true);
  });
});

describe("escapeHtml", () => {
  it("escapes the five HTML-sensitive characters", () => {
    const { dom } = loadCalendar();
    expect(dom.window.escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });
});

describe("adaptEvent / detailBody", () => {
  it("builds a Toast UI event with the source-type color and a detail body", () => {
    const { dom } = loadCalendar();
    const ev = {
      id: "e1",
      title: "Salsa Night",
      start: "2030-06-10T18:00:00Z",
      end: "2030-06-10T21:00:00Z",
      url: "https://www.facebook.com/events/1/",
      extendedProps: {
        sourceType: "organizer",
        source: "https://www.facebook.com/host/",
        location: "Klub X",
        attendees: 42,
        tags: ["taniec", "salsa"],
        description: "Wpadnij!",
        coverUrl: "https://img/c.jpg",
      },
    };
    const adapted = dom.window.adaptEvent(ev);
    expect(adapted).toMatchObject({
      id: "e1",
      calendarId: "organizer",
      title: "Salsa Night",
      backgroundColor: "#e1306c", // COLORS.organizer
      borderColor: "#e1306c",
      location: "Klub X",
      isReadOnly: true,
    });
    // detailBody() output, exercised through adaptEvent's `body` field.
    expect(adapted.body).toContain('<img class="event-cover" src="https://img/c.jpg"');
    expect(adapted.body).toContain("👥 42 odpowiedziało");
    expect(adapted.body).toContain("Organizator: https://www.facebook.com/host/");
    expect(adapted.body).toContain('<span class="event-tag">taniec</span>');
    expect(adapted.body).toContain('<span class="event-tag">salsa</span>');
    expect(adapted.body).toContain("Wpadnij!");
    expect(adapted.body).toContain('href="https://www.facebook.com/events/1/"');
  });

  it("falls back to the group color and skips absent optional fields", () => {
    const { dom } = loadCalendar();
    const adapted = dom.window.adaptEvent({
      id: "e2",
      title: "Group Meetup",
      start: "2030-06-11T00:00:00Z",
      end: null,
      url: null,
      extendedProps: { sourceType: "group", source: "https://www.facebook.com/groups/g/" },
    });
    expect(adapted.calendarId).toBe("group");
    expect(adapted.backgroundColor).toBe("#3b5998"); // COLORS.group
    expect(adapted.end).toBe(adapted.start); // falls back to start
    expect(adapted.body).not.toContain("event-cover");
    expect(adapted.body).not.toContain("odpowiedziało");
    expect(adapted.body).not.toContain("event-link");
    expect(adapted.body).toContain("Grupa: https://www.facebook.com/groups/g/");
  });

  it("escapes untrusted event fields in the detail body", () => {
    const { dom } = loadCalendar();
    const body = dom.window.detailBody({
      extendedProps: {
        sourceType: "group",
        source: "s",
        description: '<img src=x onerror="alert(1)">',
      },
    });
    expect(body).not.toContain("<img src=x");
    expect(body).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});

describe("matchesTags / matchesCity (no filter selected)", () => {
  it("pass every event when nothing is selected", () => {
    const { dom } = loadCalendar();
    expect(dom.window.matchesTags({ extendedProps: { tags: ["x"] } })).toBe(true);
    expect(dom.window.matchesTags({ extendedProps: {} })).toBe(true);
    expect(dom.window.matchesCity({ extendedProps: { city: "Poznań" } })).toBe(true);
    expect(dom.window.matchesCity({ extendedProps: {} })).toBe(true);
  });
});

describe("dark mode toggle", () => {
  it("defaults off, and toggling persists + applies the theme", async () => {
    const { dom, instances } = loadCalendar();
    await ready(dom);
    const { document, localStorage } = dom.window;

    const darkEl = document.getElementById("dark-mode");
    expect(darkEl.checked).toBe(false);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(instances[0].lastTheme.common.backgroundColor).toBe("white"); // LIGHT_THEME

    darkEl.checked = true;
    darkEl.dispatchEvent(new dom.window.Event("change"));

    expect(localStorage.getItem("fbcal.dark")).toBe("1");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(instances[0].lastTheme.common.backgroundColor).toBe("#242526"); // DARK_THEME
  });

  it("starts dark when fbcal.dark was already persisted", async () => {
    const { tui } = fakeTui();
    const dom = loadPage("index.html", ["nav.js", "calendar.js"], {
      beforeParse(window) {
        window.tui = tui;
        window.localStorage.setItem("fbcal.dark", "1");
      },
    });
    installFetchMock(dom.window, () => ({ body: [] }));
    await ready(dom);
    expect(dom.window.document.documentElement.classList.contains("dark")).toBe(true);
    expect(dom.window.document.getElementById("dark-mode").checked).toBe(true);
  });
});

describe("detail popup close button (commit b58f44a)", () => {
  /** Simulate Toast UI opening its detail popup: it appends the overlay +
   * popup container to <body> once a calendar cell is clicked. */
  function openPopup(document: Document) {
    const overlay = document.createElement("div");
    overlay.className = "toastui-calendar-popup-overlay";
    const popup = document.createElement("div");
    popup.className = "toastui-calendar-popup-container";
    document.body.append(overlay, popup);
    return { overlay, popup };
  }

  it("injects one close (x) button into the popup, wired to the overlay's click handler", async () => {
    const { dom } = loadCalendar();
    await ready(dom);
    const { document } = dom.window;

    const { overlay, popup } = openPopup(document);
    const overlayClicked = vi.fn();
    overlay.addEventListener("click", overlayClicked);

    await flush(); // let the MutationObserver callback run

    const closeBtn = popup.querySelector(".event-popup-close") as HTMLButtonElement | null;
    expect(closeBtn).not.toBeNull();
    expect(closeBtn!.textContent).toBe("×");
    expect(closeBtn!.getAttribute("aria-label")).toBe("Zamknij");

    closeBtn!.click();
    expect(overlayClicked).toHaveBeenCalledTimes(1);
  });

  it("injects the button only once per popup even as further DOM mutations occur", async () => {
    const { dom } = loadCalendar();
    await ready(dom);
    const { document } = dom.window;

    const { popup } = openPopup(document);
    await flush();
    expect(popup.querySelectorAll(".event-popup-close")).toHaveLength(1);

    // Any further mutation re-runs the observer callback; the guard
    // (`popup.querySelector(".event-popup-close")`) must stop a second insert.
    popup.appendChild(document.createElement("span"));
    await flush();
    expect(popup.querySelectorAll(".event-popup-close")).toHaveLength(1);
  });
});

describe("nav-prev / nav-next / nav-today", () => {
  it("drive the calendar and refetch events", async () => {
    const { dom, instances, calls } = loadCalendar();
    await ready(dom);
    const before = calls.filter((c) => c.url.startsWith("/api/events")).length;

    const prev = vi.spyOn(instances[0], "prev");
    dom.window.document.getElementById("nav-prev").click();
    await flush();

    expect(prev).toHaveBeenCalledTimes(1);
    const after = calls.filter((c) => c.url.startsWith("/api/events")).length;
    expect(after).toBe(before + 1);
  });
});

describe("name search filter", () => {
  it("re-filters the already-loaded events without an extra fetch", async () => {
    const events = [
      {
        id: "1",
        title: "Salsa Night",
        start: "2030-06-10T18:00:00Z",
        end: "2030-06-10T20:00:00Z",
        extendedProps: { sourceType: "group", source: "https://www.facebook.com/groups/a/" },
      },
      {
        id: "2",
        title: "Board Games",
        start: "2030-06-11T18:00:00Z",
        end: "2030-06-11T20:00:00Z",
        extendedProps: { sourceType: "group", source: "https://www.facebook.com/groups/a/" },
      },
    ];
    const { dom, instances, calls } = loadCalendar(events);
    await ready(dom);
    await flush(); // let the initial refresh()'s fetch + draw() settle
    expect(instances[0].lastCreated).toHaveLength(2);

    const before = calls.filter((c) => c.url.startsWith("/api/events")).length;
    const searchEl = dom.window.document.getElementById("event-search");
    searchEl.value = "salsa";
    searchEl.dispatchEvent(new dom.window.Event("input"));

    expect(instances[0].lastCreated).toHaveLength(1);
    expect(instances[0].lastCreated[0].id).toBe("1");
    // No new /api/events call — filtering is client-side.
    expect(calls.filter((c) => c.url.startsWith("/api/events"))).toHaveLength(before);
  });
});
