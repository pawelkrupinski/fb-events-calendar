/**
 * A logged-out Facebook session must fail the crawl, not read as "no events".
 *
 * A stale `xs` cookie made facebook.com's root render without a password field
 * while logged out, so the old form-based check passed and every private group
 * returned 0 links for weeks without an alert. These tests pin both halves of
 * the fix: detecting logged-out HTML by the embedded viewer id, and FbClient
 * turning a source that rendered logged out into an FbSessionError (which the
 * cron retries, then emails about).
 *
 * fb-fetch's browser/scrape/refresh modules are mocked, as in
 * browser-recovery.test.ts — no browser is launched, nothing reaches Facebook.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { SourceType } from "../src/models.js";

/** Channel URLs whose scrape should come back logged out. */
let loggedOutAt = new Set<string>();

vi.mock("../packages/fb-fetch/browser.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../packages/fb-fetch/browser.js")>();
  return {
    isBrowserGone: actual.isBrowserGone,
    viewerId: actual.viewerId,
    isLoggedOutHtml: actual.isLoggedOutHtml,
    openSession: async () => ({ context: {}, close: async () => {} }),
    // The up-front check passes: the session dies mid-crawl.
    isLoggedIn: async () => true,
    sourcePause: async () => {},
  };
});

vi.mock("../packages/fb-fetch/refresh.js", () => ({
  refreshEvent: async () => ({ status: "ok", events: [], pastIds: [] }),
}));

vi.mock("../packages/fb-fetch/scrape.js", () => ({
  resolveSourceName: async () => null,
  scrapeSource: async (_ctx: unknown, source: string, sourceType: SourceType) => ({
    source,
    sourceType,
    events: [],
    pastIds: [],
    cancelledIds: [],
    errors: [],
    throttled: false,
    loggedOut: loggedOutAt.has(source),
  }),
}));

const { FbClient, FbSessionError } = await import("../packages/fb-client/index.js");
const { viewerId, isLoggedOutHtml } = await import("../packages/fb-fetch/browser.js");

const channels = (...urls: string[]) =>
  urls.map((url) => ({ url, type: "group" as SourceType }));
const COOKIES = { c_user: "1", xs: "x" };

beforeEach(() => {
  loggedOutAt = new Set();
});

describe("logged-out detection", () => {
  it("reads the viewer id Facebook embeds in the page", () => {
    expect(viewerId('..."USER_ID":"655734854",...')).toBe("655734854");
    expect(viewerId('..."USER_ID":"0",...')).toBe("0");
    expect(viewerId("<html>no marker</html>")).toBeNull();
  });

  it("treats only viewer id 0 as logged out", () => {
    expect(isLoggedOutHtml('"USER_ID":"0"')).toBe(true);
    expect(isLoggedOutHtml('"USER_ID":"655734854"')).toBe(false);
    // A page without the marker is not evidence either way — don't cry wolf.
    expect(isLoggedOutHtml("<html></html>")).toBe(false);
  });
});

describe("session dying mid-crawl", () => {
  it("fails the crawl with FbSessionError when cookies were configured", async () => {
    loggedOutAt.add("b");
    const done: string[] = [];
    const client = new FbClient({ cookies: COOKIES, recycleAfter: 0 });
    await expect(
      client.crawlOnce({
        channels: channels("a", "b", "c"),
        listener: { onSourceComplete: (r) => done.push(r.source) },
      }),
    ).rejects.toBeInstanceOf(FbSessionError);
    // "b" is not reported as an empty-but-successful source, and the crawl
    // stops there rather than recording "c" as empty too.
    expect(done).toEqual(["a"]);
  });

  it("fails the crawl too when crawling in a custom (profile) session", async () => {
    loggedOutAt.add("b");
    const done: string[] = [];
    let opened = 0;
    const client = new FbClient({
      recycleAfter: 0,
      openSession: async () => {
        opened++;
        return { browser: null, context: {} as never, close: async () => {} };
      },
    });
    await expect(
      client.crawlOnce({
        channels: channels("a", "b", "c"),
        listener: { onSourceComplete: (r) => done.push(r.source) },
      }),
    ).rejects.toBeInstanceOf(FbSessionError);
    expect(opened).toBe(1);
    expect(done).toEqual(["a"]);
  });

  it("carries on for a deliberately cookie-less (public-only) crawl", async () => {
    loggedOutAt.add("b");
    const done: string[] = [];
    const client = new FbClient({ recycleAfter: 0 });
    await client.crawlOnce({
      channels: channels("a", "b", "c"),
      listener: { onSourceComplete: (r) => done.push(r.source) },
    });
    expect(done).toEqual(["a", "b", "c"]);
  });
});
