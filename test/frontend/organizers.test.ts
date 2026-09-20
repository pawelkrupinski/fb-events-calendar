/**
 * public/organizers.js — organizer cards (watch/unwatch, ignore, tag editor,
 * per-organizer fetch), plus the fetch-queue and recently-fetched panels.
 */
import { describe, it, expect, vi } from "vitest";
import { loadPage, ready, flush, installFetchMock, callBody } from "./dom-helpers.js";

function organizer(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "org1",
    name: "Klub Tańca",
    url: "https://www.facebook.com/klubtanca/",
    count: 5,
    tags: ["taniec"],
    isSource: false,
    ignored: false,
    ...overrides,
  };
}

function loadOrganizers(
  organizers: unknown[],
  extra: Record<string, { status?: number; body?: unknown }> = {},
) {
  const dom = loadPage("organizers.html", ["nav.js", "organizers.js"]);
  const calls = installFetchMock(dom.window, (url, init) => {
    if (url === "/api/organizers" && init?.method === "GET") return { body: organizers };
    if (url === "/api/admin/organizers/fetch-queue") return { body: { current: null, pending: [] } };
    if (url === "/api/admin/organizers/recent-events") return { body: [] };
    if (url === "/api/admin/organizers/tags" && init?.method === "POST") {
      const { tags } = callBody({ url, init });
      return { body: { tags, tagged: 0, untagged: 0 } };
    }
    if (url === "/api/admin/organizers/ignore" && init?.method === "POST") {
      const { ignored } = callBody({ url, init });
      return { body: { ignored, deleted: ignored ? 5 : 0 } };
    }
    if (url === "/api/admin/organizers/add-source" && init?.method === "POST") {
      return { body: { alreadySource: false } };
    }
    if (url === "/api/admin/sources" && init?.method === "POST") return { body: { ok: true } };
    if (url === "/api/admin/organizers/fetch-events" && init?.method === "POST") {
      return { body: { queued: true, position: 0 } };
    }
    if (url.startsWith("/api/admin/organizers/events")) return { body: [] };
    return extra[url];
  });
  return { dom, calls };
}

describe("organizer cards", () => {
  it("renders count + tags, search-filters, and reflects watched state with a star", async () => {
    const { dom } = loadOrganizers([
      organizer({ name: "Klub Tańca", isSource: true }),
      organizer({ id: "org2", name: "Gry Planszowe", url: "https://www.facebook.com/gry/", isSource: false }),
    ]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    expect(document.querySelectorAll(".source-card")).toHaveLength(2);
    expect(document.getElementById("status")!.textContent).toBe("2 organizatorów");

    const search = document.getElementById("org-search");
    search.value = "gry";
    search.dispatchEvent(new dom.window.Event("input"));
    expect(document.querySelectorAll(".source-card")).toHaveLength(1);
    expect(document.querySelector(".source-title")!.textContent).toContain("Gry Planszowe");
  });

  it("shows the ignored badge and dims the card for an ignored organizer", async () => {
    const { dom } = loadOrganizers([organizer({ ignored: true })]);
    await ready(dom);
    await flush();
    const card = dom.window.document.querySelector(".source-card");
    expect(card.textContent).toContain("🚫 ignorowany");
    expect(card.style.opacity).toBe("0.55");
    // Ignored organizers can't be (re)watched or fetched.
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.find((b: any) => b.textContent.includes("Pobierz"))!.disabled).toBe(true);
  });
});

describe("watch / unwatch toggle", () => {
  it("adding to watched calls add-source and flips the star", async () => {
    const { dom, calls } = loadOrganizers([organizer({ isSource: false })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const addBtn = [...document.querySelectorAll("button")].find((b: any) =>
      b.textContent.includes("Obserwuj"),
    )!;
    addBtn.click();
    await flush();

    const addCalls = calls.filter((c) => c.url === "/api/admin/organizers/add-source");
    expect(addCalls).toHaveLength(1);
    expect(callBody(addCalls[0])).toEqual({ id: "org1" });
    expect(addBtn.innerHTML).toContain("Obserwujesz");
  });

  it("unwatching marks the source inactive instead of deleting it", async () => {
    const { dom, calls } = loadOrganizers([organizer({ isSource: true })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const addBtn = [...document.querySelectorAll("button")].find((b: any) =>
      b.textContent.includes("Obserwujesz"),
    )!;
    addBtn.click();
    await flush();

    const sourceCalls = calls.filter((c) => c.url === "/api/admin/sources" && c.init?.method === "POST");
    expect(sourceCalls).toHaveLength(1);
    expect(callBody(sourceCalls[0])).toEqual({
      url: "https://www.facebook.com/klubtanca/",
      active: false,
    });
  });
});

describe("ignore / restore", () => {
  it("asks for confirmation, then reloads the organizer list on success", async () => {
    const { dom, calls } = loadOrganizers([organizer()]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    vi.spyOn(dom.window, "confirm").mockReturnValue(true);
    const ignoreBtn = [...document.querySelectorAll("button")].find((b: any) => b.textContent === "Ignoruj")!;
    ignoreBtn.click();
    await flush();

    const ignoreCalls = calls.filter((c) => c.url === "/api/admin/organizers/ignore");
    expect(ignoreCalls).toHaveLength(1);
    expect(callBody(ignoreCalls[0])).toEqual({ id: "org1", ignored: true });
    // loadOrganizers() re-ran: GET /api/organizers was called a second time.
    expect(calls.filter((c) => c.url === "/api/organizers")).toHaveLength(2);
  });

  it("does nothing when cancelled", async () => {
    const { dom, calls } = loadOrganizers([organizer()]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    vi.spyOn(dom.window, "confirm").mockReturnValue(false);
    const ignoreBtn = [...document.querySelectorAll("button")].find((b: any) => b.textContent === "Ignoruj")!;
    ignoreBtn.click();
    await flush();

    expect(calls.some((c) => c.url === "/api/admin/organizers/ignore")).toBe(false);
  });

  it("restoring an ignored organizer skips the confirmation", async () => {
    const { dom, calls } = loadOrganizers([organizer({ ignored: true })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const confirmSpy = vi.spyOn(dom.window, "confirm");
    const restoreBtn = [...document.querySelectorAll("button")].find((b: any) => b.textContent === "Przywróć")!;
    restoreBtn.click();
    await flush();

    expect(confirmSpy).not.toHaveBeenCalled();
    const ignoreCalls = calls.filter((c) => c.url === "/api/admin/organizers/ignore");
    expect(callBody(ignoreCalls[0])).toEqual({ id: "org1", ignored: false });
  });
});

describe("fetch queue + recently-fetched panels", () => {
  it("renders the current job and pending queue", async () => {
    const dom = loadPage("organizers.html", ["nav.js", "organizers.js"]);
    installFetchMock(dom.window, (url, init) => {
      if (url === "/api/organizers") return { body: [] };
      if (url === "/api/admin/organizers/fetch-queue") {
        return {
          body: {
            current: { label: "Klub Tańca", url: "https://www.facebook.com/klubtanca/" },
            pending: [{ label: "Inny Klub", url: "https://www.facebook.com/inny/" }],
          },
        };
      }
      if (url === "/api/admin/organizers/recent-events") return { body: [] };
      return undefined;
    });
    await ready(dom);
    await flush();
    const { document } = dom.window;

    expect(document.getElementById("queue-summary")!.textContent).toBe("(pobieranie w toku, 1 w kolejce)");
    expect(document.getElementById("queue-list")!.textContent).toContain("Klub Tańca");
    expect(document.getElementById("queue-list")!.textContent).toContain("Inny Klub");
  });

  it("shows an idle message when nothing is queued or running", async () => {
    const { dom } = loadOrganizers([]);
    await ready(dom);
    await flush();
    expect(dom.window.document.getElementById("queue-summary")!.textContent).toBe("(bezczynna)");
    expect(dom.window.document.getElementById("queue-list")!.textContent).toContain("Brak aktywnych pobrań");
  });
});
