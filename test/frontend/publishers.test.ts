/**
 * public/publishers.js — Telegram channel admin: source picker, the create
 * form, and existing-channel cards (toggle/backfill/delete/inline edit).
 * Unlike the other admin pages, its wiring runs at the top level (not inside
 * DOMContentLoaded) since the script tag sits after the markup it needs.
 */
import { describe, it, expect, vi } from "vitest";
import { loadPage, ready, flush, installFetchMock, callBody, type FetchCall } from "./dom-helpers.js";

function adminSource(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    url: "https://www.facebook.com/groups/dance/",
    type: "group",
    displayLabel: "Taniec Poznań",
    count: 3,
    ...overrides,
  };
}

function publisher(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "pub1",
    label: "Kanał Taniec",
    active: true,
    backfilling: false,
    backfilledAt: 1_900_000_000,
    botUsername: "TaniecBot",
    chatId: "-1001",
    upcomingCount: 4,
    calendarUrl: "/c/pub1",
    sources: [{ url: "https://www.facebook.com/groups/dance/", label: "Taniec Poznań" }],
    ...overrides,
  };
}

/**
 * publishers.js calls loadSources()/loadPublishers() (and so fetch()) at the
 * top level, synchronously as the script is parsed — before loadPage() even
 * returns. So the mock must be installed from `beforeParse`, the same hook
 * used for calendar.js's fake `tui` global, not after the fact.
 */
function loadPublishers(sources: unknown[], publishers: unknown[]) {
  let calls: FetchCall[] = [];
  const dom = loadPage("publishers.html", ["nav.js", "publishers.js"], {
    beforeParse(window) {
      calls = installFetchMock(window, (url, init) => {
        if (url === "/api/admin/sources" && init?.method === "GET") return { body: sources };
        if (url === "/api/publishers" && init?.method === "GET") return { body: publishers };
        if (url === "/api/publishers" && init?.method === "POST") {
          return { body: { ...publisher(), ...callBody({ url, init }), upcomingCount: 2 } };
        }
        if (url === "/api/publishers" && init?.method === "DELETE") return { body: { ok: true } };
        if (url === "/api/publishers/toggle") return { body: { ok: true } };
        if (url === "/api/publishers/backfill") return { body: { started: true } };
        if (url === "/api/publishers/update") return { body: { ok: true } };
        return undefined;
      });
    },
  });
  return { dom, calls };
}

describe("source picker", () => {
  it("groups sources by type and filters by the search box", async () => {
    const { dom } = loadPublishers(
      [
        adminSource({ type: "group", displayLabel: "Taniec Poznań" }),
        adminSource({ type: "organizer", url: "https://www.facebook.com/host/", displayLabel: "DJ Host" }),
      ],
      [],
    );
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const picker = document.getElementById("src-picker");
    expect(picker.querySelectorAll(".src-group-head")).toHaveLength(2);
    expect(picker.querySelectorAll(".src-item")).toHaveLength(2);

    document.getElementById("src-search").value = "dj";
    document.getElementById("src-search").dispatchEvent(new dom.window.Event("input"));

    expect(picker.querySelectorAll(".src-item")).toHaveLength(1);
    expect(picker.querySelector(".src-item")!.textContent).toContain("DJ Host");
  });

  it("checking a source updates the selected count", async () => {
    const { dom } = loadPublishers([adminSource()], []);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    expect(document.getElementById("src-count")!.textContent).toBe("0");
    document.querySelector('#src-picker input[type="checkbox"]').click();
    expect(document.getElementById("src-count")!.textContent).toBe("1");
  });
});

describe("create-form", () => {
  it("refuses to submit with no source selected", async () => {
    const { dom, calls } = loadPublishers([adminSource()], []);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    document.getElementById("bot-token").value = "123:ABC";
    document.getElementById("chat-id").value = "@chan";
    document
      .getElementById("create-form")
      .dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await flush();

    expect(document.getElementById("create-status")!.textContent).toContain("Wybierz co najmniej jedno źródło");
    expect(calls.some((c) => c.url === "/api/publishers" && c.init?.method === "POST")).toBe(false);
  });

  it("submits the selected sources, token, chat id and label, then resets", async () => {
    const { dom, calls } = loadPublishers([adminSource()], []);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    document.querySelector('#src-picker input[type="checkbox"]').click();
    document.getElementById("bot-token").value = "123:ABC";
    document.getElementById("chat-id").value = "@chan";
    document.getElementById("pub-label").value = "Mój Kanał";
    document
      .getElementById("create-form")
      .dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await flush();

    const postCalls = calls.filter((c) => c.url === "/api/publishers" && c.init?.method === "POST");
    expect(postCalls).toHaveLength(1);
    expect(callBody(postCalls[0])).toEqual({
      botToken: "123:ABC",
      chatId: "@chan",
      label: "Mój Kanał",
      sources: ["https://www.facebook.com/groups/dance/"],
    });
    expect(document.getElementById("src-count")!.textContent).toBe("0"); // selection cleared
    expect(document.getElementById("create-status")!.textContent).toContain("Utworzono");
  });
});

describe("publisher cards", () => {
  it("shows the active/paused state, backfill status and source pills", async () => {
    const { dom } = loadPublishers(
      [],
      [publisher({ active: true, backfilling: false, backfilledAt: 1_900_000_000 })],
    );
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const card = document.querySelector(".pub-card:not(#create-form)");
    expect(card.textContent).toContain("● aktywny");
    expect(card.textContent).toContain("Taniec Poznań");
    expect(card.querySelector(".pill")!.textContent).toContain("wysłano");
  });

  it("shows a 'wysyłanie…' pill while backfilling", async () => {
    const { dom } = loadPublishers([], [publisher({ backfilling: true })]);
    await ready(dom);
    await flush();
    expect(dom.window.document.querySelector(".pub-card:not(#create-form)")!.textContent).toContain(
      "wysyłanie…",
    );
  });

  it("toggle pauses/resumes the channel", async () => {
    const { dom, calls } = loadPublishers([], [publisher({ active: true })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    document.querySelector('[data-act="toggle"]').click();
    await flush();

    const toggleCalls = calls.filter((c) => c.url === "/api/publishers/toggle");
    expect(toggleCalls).toHaveLength(1);
    expect(callBody(toggleCalls[0])).toEqual({ id: "pub1", active: false });
  });

  it("delete asks for confirmation before calling the API", async () => {
    const { dom, calls } = loadPublishers([], [publisher()]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    vi.spyOn(dom.window, "confirm").mockReturnValue(false);
    document.querySelector('[data-act="delete"]').click();
    await flush();
    expect(calls.some((c) => c.url === "/api/publishers" && c.init?.method === "DELETE")).toBe(false);

    vi.spyOn(dom.window, "confirm").mockReturnValue(true);
    document.querySelector('[data-act="delete"]').click();
    await flush();
    const delCalls = calls.filter((c) => c.url === "/api/publishers" && c.init?.method === "DELETE");
    expect(delCalls).toHaveLength(1);
    expect(callBody(delCalls[0])).toEqual({ id: "pub1" });
  });

  it("the inline editor opens with existing sources pre-checked and saves changes", async () => {
    const { dom, calls } = loadPublishers([adminSource()], [publisher()]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    document.querySelector('[data-act="edit"]').click();
    const editor = document.querySelector('[data-role="editor"]');
    expect(editor.style.display).not.toBe("none");
    expect(editor.querySelector('[data-role="ed-count"]')!.textContent).toBe("1"); // pre-checked
    expect(editor.querySelector('[data-role="ed-label"]').value).toBe("Kanał Taniec");

    editor.querySelector('[data-role="ed-label"]').value = "Nowa Nazwa";
    editor.querySelector('[data-role="ed-save"]').click();
    await flush();

    const updateCalls = calls.filter((c) => c.url === "/api/publishers/update");
    expect(updateCalls).toHaveLength(1);
    expect(callBody(updateCalls[0])).toEqual({
      id: "pub1",
      label: "Nowa Nazwa",
      sources: ["https://www.facebook.com/groups/dance/"],
    });
  });
});
