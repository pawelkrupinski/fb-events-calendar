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
 * fb-fetch's browser/scrape/refresh modules (which fb-client's FbClient is
 * built on) are mocked wholesale — apart from isBrowserGone, which is the
 * real thing under test — so no browser is launched and no request reaches
 * Facebook. FbClient no longer reaches into
 * any app-specific session-refresh hook on its own (that's the caller-supplied
 * `prepareSession` option, left unset here), so there's nothing app-specific
 * to mock.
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
/** Runs on every browser launch; may throw to simulate one that won't start. */
let openBehaviour: (launch: number) => void = () => {};
/** Launch attempts so far, including ones openBehaviour rejected. */
let launches = 0;
/** How many times each channel URL was scraped. */
let calls: Map<string, number>;

vi.mock("../packages/fb-fetch/browser.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../packages/fb-fetch/browser.js")>();
  return {
    // The classifier is the real one: if it stopped recognising Playwright's
    // wording, every recovery path below would silently stop engaging.
    isBrowserGone: actual.isBrowserGone,
    openSession: async () => {
      openBehaviour(++launches); // may throw: the browser won't launch
      const session: FakeSession = {
        context: { id: sessions.length + 1 },
        close: vi.fn(async () => {}),
      };
      sessions.push(session);
      return session;
    },
    isLoggedIn: async () => true,
    sourcePause: async () => {},
  };
});

vi.mock("../packages/fb-fetch/refresh.js", () => ({
  refreshEvent: async (_ctx: unknown, ref: { fbid: string }) => ({
    fbid: ref.fbid,
    status: "ok",
    events: [],
    pastIds: [],
  }),
}));

vi.mock("../packages/fb-fetch/scrape.js", () => ({
  // Unused by these tests but re-exported by index.js — must exist so that
  // re-export resolves against this mock.
  resolveSourceName: async () => null,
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
}));

const { FbClient } = await import("../packages/fb-client/index.js");

const channels = (...urls: string[]) =>
  urls.map((url) => ({ url, type: "group" as SourceType }));

beforeEach(() => {
  sessions.length = 0;
  calls = new Map();
  scrapeBehaviour = () => {};
  openBehaviour = () => {};
  launches = 0;
});

describe("surviving a dead browser", () => {
  it("recognises Playwright's dead-browser messages, and only those", async () => {
    const { isBrowserGone } = await import("../packages/fb-fetch/browser.js");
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

  it("stays usable after a crawl that fails before the browser is open", async () => {
    // The failure that prompted this: Playwright's browser was missing, so the
    // launch threw — and because the in-flight flag was only cleared by the
    // crawl body's own finally (which starts after the launch), the client
    // stayed "running" forever. Every later cron tick then failed with "a crawl
    // is already in progress" instead of retrying, and the calendar went stale.
    openBehaviour = (launch) => {
      if (launch === 1) throw new Error("Executable doesn't exist at …/chrome");
    };
    const client = new FbClient({ recycleAfter: 0 });
    await expect(client.crawlOnce({ channels: channels("a") })).rejects.toThrow(
      /Executable doesn't exist/,
    );
    expect(client.running).toBe(false);

    // The next crawl gets to run, rather than tripping the in-flight guard.
    const summary = await client.crawlOnce({ channels: channels("a") });
    expect(summary.channels).toHaveLength(1);
    expect(calls.get("a")).toBe(1);
  });

  it("releases the in-flight lock when preparing the crawl throws", async () => {
    // Same hazard, earlier still: resolving the channel list (a DB read, in the
    // app) throws before anything is opened.
    const client = new FbClient({ recycleAfter: 0 });
    await expect(
      client.crawlOnce({
        channels: () => Promise.reject(new Error("database is locked")),
      }),
    ).rejects.toThrow(/database is locked/);
    expect(client.running).toBe(false);
  });

  it("ends the freshness pass, not the crawl, when the browser can't be kept up", async () => {
    // The channels crawl fine; the re-check afterwards hits a browser that
    // keeps dying. The crawl's own results must survive that.
    let inRefresh = false;
    scrapeBehaviour = () => {};
    const refreshModule = await import("../packages/fb-fetch/refresh.js");
    const refresh = vi
      .spyOn(refreshModule, "refreshEvent")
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
