/**
 * public/stats.js — the scrape-run history: per-run status/duration, the
 * expandable list of events fetched by that run, and the poll-driven
 * re-render that's skipped when nothing actually changed (keeps expanded
 * rows from collapsing every 5s).
 */
import { describe, it, expect } from "vitest";
import { loadPage, ready, flush, installFetchMock } from "./dom-helpers.js";

function run(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    kind: "sync",
    status: "ok",
    startedAt: 1_900_000_000,
    finishedAt: 1_900_000_030,
    eventsFetched: 3,
    eventsNew: 2,
    label: null,
    labelUrl: null,
    error: null,
    ...overrides,
  };
}

function loadStats(runs: unknown[], eventsByRun: Record<number, unknown[]> = {}) {
  const dom = loadPage("stats.html", ["nav.js", "stats.js"]);
  const calls = installFetchMock(dom.window, (url) => {
    if (url === "/api/stats/runs") return { body: runs };
    const m = url.match(/^\/api\/stats\/run-events\?id=(\d+)$/);
    if (m) return { body: eventsByRun[Number(m[1])] ?? [] };
    return undefined;
  });
  return { dom, calls };
}

describe("run list", () => {
  it("renders a card per run with kind label, status and counts", async () => {
    const { dom } = loadStats([
      run({ kind: "cron", status: "ok" }),
      run({ id: 2, kind: "organizer-fetch", status: "error", error: "timeout", eventsFetched: 0 }),
    ]);
    await ready(dom);
    await flush();
    const { document } = dom.window;

    expect(document.getElementById("status")!.textContent).toBe("2 ostatnich pobrań");
    const cards = document.querySelectorAll(".source-card");
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain("Cykliczny");
    expect(cards[0].textContent).toContain("✓ ok");
    expect(cards[1].textContent).toContain("Organizator");
    expect(cards[1].textContent).toContain("błąd");
    expect(cards[1].textContent).toContain("timeout");
  });

  it("shows an empty-state message with no runs yet", async () => {
    const { dom } = loadStats([]);
    await ready(dom);
    await flush();
    expect(dom.window.document.getElementById("status")!.textContent).toBe("0 pobrań");
    expect(dom.window.document.querySelector("#runs .admin-status")!.textContent).toContain(
      "Brak pobrań",
    );
  });

  it("formats duration in minutes+seconds once past 60s, and shows 'w toku…' while running", async () => {
    const { dom } = loadStats([
      run({ id: 1, startedAt: 1000, finishedAt: 1000 + 125 }), // 2m 5s
      run({ id: 2, startedAt: 2000, finishedAt: null, status: "running" }),
    ]);
    await ready(dom);
    await flush();
    const cards = dom.window.document.querySelectorAll(".source-card");
    expect(cards[0].textContent).toContain("2m 5s");
    expect(cards[1].textContent).toContain("w toku…");
  });
});

describe("expandable event list", () => {
  it("expands a run with events fetched and lazy-loads its events once", async () => {
    const { dom, calls } = loadStats(
      [run({ id: 7, eventsFetched: 2 })],
      { 7: [{ title: "A", start: "2030-01-01T00:00:00Z", url: null }] },
    );
    await ready(dom);
    await flush();
    const { document } = dom.window;

    const head = document.querySelector(".source-head.clickable");
    expect(head).not.toBeNull();
    head.click();
    await flush();

    expect(document.querySelectorAll(".event-row")).toHaveLength(1);
    expect(document.querySelector(".event-row-title")!.textContent).toBe("A");
    expect(calls.filter((c) => c.url === "/api/stats/run-events?id=7")).toHaveLength(1);

    // Collapsing and re-expanding must not refetch (already loaded).
    head.click(); // collapse
    head.click(); // expand again
    await flush();
    expect(calls.filter((c) => c.url === "/api/stats/run-events?id=7")).toHaveLength(1);
  });

  it("a run with zero events fetched is not expandable", async () => {
    const { dom } = loadStats([run({ id: 8, eventsFetched: 0 })]);
    await ready(dom);
    await flush();
    const { document } = dom.window;
    expect(document.querySelector(".source-head.clickable")).toBeNull();
    expect(document.querySelector(".expand-caret")).toBeNull();
  });
});

describe("polling re-render", () => {
  it("skips re-rendering (and so preserves an expanded row) when the run signature hasn't changed", async () => {
    const dom = loadPage("stats.html", ["nav.js", "stats.js"]);
    let runsResponse = [run({ id: 9, eventsFetched: 1 })];
    installFetchMock(dom.window, (url) => {
      if (url === "/api/stats/runs") return { body: runsResponse };
      if (url === "/api/stats/run-events?id=9") return { body: [{ title: "Ev", start: "2030-01-01T00:00:00Z", url: null }] };
      return undefined;
    });
    await ready(dom);
    await flush();
    const { document, loadRuns } = dom.window as any;

    document.querySelector(".source-head.clickable").click();
    await flush();
    expect(document.querySelectorAll(".event-row")).toHaveLength(1);

    // Same data, a fresh (unforced) poll — the DOM node identity should be
    // preserved rather than torn down and rebuilt from scratch.
    const before = document.querySelector(".events-box");
    await loadRuns(false);
    expect(document.querySelector(".events-box")).toBe(before);

    // A real change (new run) does force a re-render, collapsing everything.
    runsResponse = [run({ id: 9, eventsFetched: 1 }), run({ id: 10, eventsFetched: 0 })];
    await loadRuns(false);
    expect(document.querySelectorAll(".source-card")).toHaveLength(2);
  });
});
