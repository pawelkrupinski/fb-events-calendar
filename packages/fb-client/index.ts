/**
 * fb-client: given a Facebook group/organizer source, fetch its events.
 *
 * Playwright-based browser automation built on top of `packages/fb-parser`
 * (pure HTML/JSON parsing). A plain TS module tree (no package.json/tsconfig
 * of its own) living inside the fb-events-calendar repo, structured so it
 * could be lifted into a standalone package later.
 *
 * Dependency direction is one-way: fb-client depends on fb-parser, never the
 * reverse. Nothing here imports `src/config.js` or any app database module —
 * session cookies and any other app-specific inputs are passed in by the
 * caller (see {@link FbClientOptions.cookies} and
 * {@link FbClientOptions.prepareSession}), so this package stays usable
 * outside this one app.
 */
export {
  sourcePause,
  openSession,
  isBrowserGone,
  isLoggedIn,
  type BrowserSession,
  type FbCookies,
} from "./browser.js";

export { resolveSourceName, scrapeSource, type SourceResult } from "./scrape.js";

export {
  refreshEvent,
  type StoredEventRef,
  type RefreshStatus,
  type RefreshResult,
} from "./refresh.js";

export {
  FbClient,
  FbSessionError,
  type CookiesSource,
  type FbChannel,
  type ChannelSource,
  type KnownIdsSource,
  type FbCrawlListener,
  type FbCrawlInput,
  type CrawlSummary,
  type FbClientOptions,
} from "./client.js";
