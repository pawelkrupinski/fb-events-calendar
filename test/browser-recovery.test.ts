/**
 * The crawl must survive Chromium dying under it.
 *
 * A real scheduled run died 24 minutes in with "browserContext.newPage: Target
 * page, context or browser has been closed" — headless Chromium had exited
 * silently (no crash report, no OS kill) and every source after it failed, so
 * the calendar went stale without anything looking broken. These tests pin the
 * recovery: classify a dead browser, replace it, retry the work that died with
 * it, and retire a browser before it gets old enough to die on its own.
 *
 * facebook.js is mocked wholesale — apart from isBrowserGone, which is the real
 * thing under test — so no browser is launched and no request reaches Facebook.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { SourceType } from "../src/models.js";

/** Exactly what Playwright threw in the run that prompted this. */
const DEAD = "browserContext.newPage: Target page, context or browser has been closed";

interface FakeSession {
  context: { id: number };
  close: ReturnType<typeof vi.fn>;
}

/** Sessions handed out so far, oldest first — one per browser launch. */
const sessions: FakeSession[] = [];
/** Per-channel-URL behaviour, consumed one call at a time. */
let scrapeBehaviour: (url: string, call: number) => void = () => {};
/** How many times each channel URL was scraped. */
let calls: Map<string, number>;

vi.mock("../src/scraper/fb-session.js", () => ({
  ensureFreshSession: async () => {},
}));

vi.mock("../src/scraper/facebook.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/scraper/facebook.js")>();
  return {
    // The classifier is the real one: if it stopped recognising Playwright's
    // wording, every recovery path below would silently stop engaging.
    isBrowserGone: actual.isBrowserGone,
    openSession: async () => {
      const session: FakeSession = {
        context: { id: sessions.length + 1 },
        close: vi.fn(async () => {}),
      };
      sessions.push(session);
      return session;
    },
    isLoggedIn: async () => true,
    sourcePause: async () => {},
    refreshEvent: async (_ctx: unknown, ref: { fbid: string }) => ({
      fbid: ref.fbid,
      status: "ok",
      events: [],
      pastIds: [],
    }),
    scrapeSource: async (
      _ctx: unknown,
      source: string,
      sourceType: SourceType,
    ) => {
      const n = (calls.get(source) ?? 0) + 1;
      calls.set(source, n);
      scrapeBehaviour(source, n); // may throw to simulate a dead browser
      return {
        source,
        sourceType,
        events: [],
        pastIds: [],
        errors: [],
        throttled: false,
      };
    },
  };
});

const { FbClient } = await import("../src/scraper/fb-client.js");

const channels = (...urls: string[]) =>
  urls.map((url) => ({ url, type: "group" as SourceType }));

beforeEach(() => {
  sessions.length = 0;
  calls = new Map();
  scrapeBehaviour = () => {};
});

describe("surviving a dead browser", () => {
  it("recognises Playwright's dead-browser messages, and only those", async () => {
    const { isBrowserGone } = await import("../src/scraper/facebook.js");
    expect(isBrowserGone(new Error(DEAD))).toBe(true);
    expect(isBrowserGone(new Error("page.waitForTimeout: Target closed"))).toBe(true);
    expect(isBrowserGone(new Error("Target crashed"))).toBe(true);
    expect(isBrowserGone(new Error("Browser has been closed"))).toBe(true);
    // Ordinary scrape failures must NOT be mistaken for a dead browser —
    // they're per-source noise the crawl deliberately absorbs.
    expect(isBrowserGone(new Error("page.goto: Timeout 30000ms exceeded"))).toBe(false);
    expect(isBrowserGone(new Error("no event links found"))).toBe(false);
  });

  it("replaces the browser and retries the channel it died on", async () => {
    scrapeBehaviour = (url, call) => {
      if (url === "b" && call === 1) throw new Error(DEAD);
    };
    const client = new FbClient({ recycleAfter: 0 });
    const done: string[] = [];
    const summary = await client.crawlOnce({
      channels: channels("a", "b", "c"),
      listener: { onSourceComplete: (r) => done.push(r.source) },
    });

    // Every channel still completes, "b" on its second attempt.
    expect(done).toEqual(["a", "b", "c"]);
    expect(calls.get("b")).toBe(2);
    expect(summary.browserRestarts).toBe(1);
    // A fresh browser was launched, and the dead one was let go.
    expect(sessions).toHaveLength(2);
    expect(sessions[0].close).toHaveBeenCalled();
  });

  it("skips a channel the browser dies on twice, leaving it unstamped", async () => {
    scrapeBehaviour = (url) => {
      if (url === "b") throw new Error(DEAD);
    };
    const client = new FbClient({ recycleAfter: 0 });
    const done: string[] = [];
    const errors: string[] = [];
    const summary = await client.crawlOnce({
      channels: channels("a", "b", "c"),
      listener: {
        onSourceComplete: (r) => done.push(r.source),
        onError: (m) => errors.push(m),
      },
    });

    // "b" is never reported complete — so it's never stamped as scraped, and
    // the next crawl visits it first — but "c" is still crawled.
    expect(done).toEqual(["a", "c"]);
    expect(calls.get("b")).toBe(2);
    expect(errors.some((e) => e.includes("b") && /died twice/.test(e))).toBe(true);
    expect(summary.browserRestarts).toBe(2);
  });

  it("gives up once the browser has died more times than the budget allows", async () => {
    scrapeBehaviour = () => {
      throw new Error(DEAD);
    };
    const client = new FbClient({ recycleAfter: 0, maxBrowserRestarts: 2 });
    await expect(
      client.crawlOnce({ channels: channels("a", "b", "c", "d") }),
    ).rejects.toThrow(/died 3 times in one crawl/);
    // It stopped rather than thrashing through every remaining channel.
    expect(calls.get("d")).toBeUndefined();
  });

  it("retires the browser every `recycleAfter` channels", async () => {
    const client = new FbClient({ recycleAfter: 2 });
    const summary = await client.crawlOnce({
      channels: channels("a", "b", "c", "d", "e"),
    });

    // Initial launch plus one before "c" and one before "e".
    expect(sessions).toHaveLength(3);
    // A deliberate retirement is not a failure.
    expect(summary.browserRestarts).toBe(0);
    expect(summary.channels).toHaveLength(5);
    // Every channel crawled exactly once, across three browsers.
    expect([...calls.values()]).toEqual([1, 1, 1, 1, 1]);
  });

  it("ends the freshness pass, not the crawl, when the browser can't be kept up", async () => {
    // The channels crawl fine; the re-check afterwards hits a browser that
    // keeps dying. The crawl's own results must survive that.
    let inRefresh = false;
    scrapeBehaviour = () => {};
    const facebook = await import("../src/scraper/facebook.js");
    const refresh = vi
      .spyOn(facebook, "refreshEvent")
      .mockImplementation(async () => {
        inRefresh = true;
        throw new Error(DEAD);
      });

    const client = new FbClient({ recycleAfter: 0, maxBrowserRestarts: 1 });
    const done: string[] = [];
    const summary = await client.crawlOnce({
      channels: channels("a", "b"),
      refreshRefs: [
        { fbid: "1", title: "x", startTs: 0, source: "a", sourceType: "group" },
        { fbid: "2", title: "y", startTs: 0, source: "a", sourceType: "group" },
      ],
      listener: { onSourceComplete: (r) => done.push(r.source) },
    });

    expect(inRefresh).toBe(true);
    expect(done).toEqual(["a", "b"]); // the crawl itself is unaffected
    expect(summary.refreshed).toBe(0);
    refresh.mockRestore();
  });
});
