/**
 * public/admin.js — the groups/tags admin page: source list + search, the
 * live tag chip editor (add/remove tags → persists immediately), the add-form
 * URL→type/name autofill, and the delete-with-confirm flow.
 */
import { describe, it, expect, vi } from "vitest";
import { loadPage, ready, flush, installFetchMock, callBody } from "./dom-helpers.js";

function source(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    url: "https://www.facebook.com/groups/dance/",
    type: "group",
    displayLabel: "Taniec Poznań",
    tags: ["taniec"],
    active: true,
    count: 3,
    ...overrides,
  };
}

function loadAdmin(sources: unknown[]) {
  const dom = loadPage("admin.html", ["nav.js", "admin.js"]);
  const calls = installFetchMock(dom.window, (url, init) => {
    if (url === "/api/admin/sources" && init?.method === "GET") return { body: sources };
    if (url === "/api/admin/sources/set-tags") {
      const { tags } = callBody({ url, init });
      return { body: { tags, tagged: 1, untagged: 0 } };
    }
    if (url === "/api/admin/sources" && init?.method === "POST") return { body: { ok: true } };
    if (url === "/api/admin/sources" && init?.method === "DELETE") return { body: { ok: true } };
    if (url.startsWith("/api/admin/sources/events")) return { body: [] };
    return undefined;
  });
  return { dom, calls };
}

describe("source list + search", () => {
  it("renders one card per source with its count and search-filters by name/url", async () => {
    const { dom } = loadAdmin([
      source({ displayLabel: "Taniec Poznań", url: "https://www.facebook.com/groups/dance/" }),
      source({ displayLabel: "Gry planszowe", url: "https://www.facebook.com/groups/games/", type: "organizer" }),
    ]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    expect(document.querySelectorAll(".source-card")).toHaveLength(2);
    expect(document.getElementById("status")!.textContent).toBe("2 źródeł");

    const search = document.getElementById("source-search");
    search.value = "gry";
    search.dispatchEvent(new dom.window.Event("input"));

    expect(document.querySelectorAll(".source-card")).toHaveLength(1);
    expect(document.getElementById("status")!.textContent).toBe("1 z 2 źródeł");
    expect(document.querySelector(".source-title")!.textContent).toBe("Gry planszowe");
  });

  it("shows an empty-state message when there are no sources at all", async () => {
    const { dom } = loadAdmin([]);
    await ready(dom);
    await flush();
    expect(dom.window.document.getElementById("status")!.textContent).toBe("0 źródeł");
    expect(dom.window.document.querySelector("#sources .admin-status")!.textContent).toContain(
      "Brak źródeł",
    );
  });
});

describe("tag chip editor (live-saves on every add/remove)", () => {
  it("adding a tag via Enter POSTs the full updated tag set", async () => {
    const { dom, calls } = loadAdmin([source({ tags: ["taniec"] })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const input = document.querySelector(".tag-editor .chip-input");
    input.value = "salsa";
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter" }));
    await flush();

    const setTagsCalls = calls.filter((c) => c.url === "/api/admin/sources/set-tags");
    expect(setTagsCalls).toHaveLength(1);
    expect(callBody(setTagsCalls[0])).toEqual({
      url: "https://www.facebook.com/groups/dance/",
      tags: ["taniec", "salsa"],
    });
    // Chip rendered for the new tag.
    expect([...document.querySelectorAll(".tag-editor .chip")].some((c: any) => c.textContent.includes("salsa"))).toBe(true);
  });

  it("removing a chip re-saves the remaining tags", async () => {
    const { dom, calls } = loadAdmin([source({ tags: ["taniec", "salsa"] })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const removeBtn = [...document.querySelectorAll(".tag-editor .chip")]
      .find((c: any) => c.textContent.includes("taniec"))!
      .querySelector("button")!;
    removeBtn.click();
    await flush();

    const setTagsCalls = calls.filter((c) => c.url === "/api/admin/sources/set-tags");
    expect(setTagsCalls).toHaveLength(1);
    expect(callBody(setTagsCalls[0]).tags).toEqual(["salsa"]);
  });
});

describe("add-source form", () => {
  it("infers type=group from a /groups/ URL and leaves it organizer otherwise", async () => {
    const { dom } = loadAdmin([]);
    await ready(dom);
    const { document } = dom.window;

    const urlEl = document.getElementById("add-url");
    const typeEl = document.getElementById("add-type");

    urlEl.value = "https://www.facebook.com/groups/dance/";
    urlEl.dispatchEvent(new dom.window.Event("input"));
    expect(typeEl.value).toBe("group");

    urlEl.value = "https://www.facebook.com/somehost/";
    urlEl.dispatchEvent(new dom.window.Event("input"));
    expect(typeEl.value).toBe("organizer");
  });

  it("submits url/type/label/tags and reloads the source list", async () => {
    const { dom, calls } = loadAdmin([]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    document.getElementById("add-url").value = "https://www.facebook.com/groups/new/";
    document.getElementById("add-label").value = "Nowa grupa";
    document.getElementById("add-tags").value = "a, b ,";
    document
      .getElementById("add-form")
      .dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await flush();

    const postCalls = calls.filter((c) => c.url === "/api/admin/sources" && c.init?.method === "POST");
    expect(postCalls).toHaveLength(1);
    expect(callBody(postCalls[0])).toEqual({
      url: "https://www.facebook.com/groups/new/",
      type: "group",
      label: "Nowa grupa",
      tags: ["a", "b"],
    });
  });
});

describe("delete source", () => {
  it("asks for confirmation and removes the card once deleted", async () => {
    const { dom, calls } = loadAdmin([source()]);
    await ready(dom);
    await flush();

    const confirmSpy = vi.spyOn(dom.window, "confirm").mockReturnValue(true);
    dom.window.document.querySelector(".btn-danger").click();
    await flush();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const delCalls = calls.filter((c) => c.url === "/api/admin/sources" && c.init?.method === "DELETE");
    expect(delCalls).toHaveLength(1);
    expect(callBody(delCalls[0])).toEqual({
      url: "https://www.facebook.com/groups/dance/",
      withEvents: true,
    });
    expect(dom.window.document.querySelectorAll(".source-card")).toHaveLength(0);
  });

  it("does nothing when the confirmation is cancelled", async () => {
    const { dom, calls } = loadAdmin([source()]);
    await ready(dom);
    await flush();

    vi.spyOn(dom.window, "confirm").mockReturnValue(false);
    dom.window.document.querySelector(".btn-danger").click();
    await flush();

    expect(calls.some((c) => c.url === "/api/admin/sources" && c.init?.method === "DELETE")).toBe(false);
    expect(dom.window.document.querySelectorAll(".source-card")).toHaveLength(1);
  });
});
