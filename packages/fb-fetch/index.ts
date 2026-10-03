/**
 * fb-fetch: given a Facebook group/organizer source, fetch its events —
 * synchronously (a plain `await`, no callbacks, no scheduling, no ongoing
 * process). Playwright-based browser automation built on top of
 * `packages/fb-parser` (pure HTML/JSON parsing).
 *
 * A plain TS module tree (no package.json/tsconfig of its own) living inside
 * the fb-events-calendar repo, structured so it could be lifted into a
 * standalone package later.
 *
 * Dependency direction is one-way: fb-fetch depends on fb-parser, never the
 * reverse. Nothing here imports `src/config.js` or any app database module —
 * session cookies and any other app-specific inputs are passed in by the
 * caller, so this package stays usable outside this one app.
 *
 * The event-driven orchestrator built on top of these functions (cron
 * scheduling, session-keeping, crawl-progress callbacks) lives in
 * `packages/fb-client`, which depends on this package rather than the
 * reverse.
 */
export {
  sourcePause,
  openSession,
  openProfileSession,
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
