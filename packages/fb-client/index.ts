/**
 * fb-client: the event-driven orchestrator around `packages/fb-fetch`'s
 * plain fetch-events-for-a-source functions — cron scheduling, session
 * keeping/recycling, and crawl-progress callbacks (`FbCrawlListener`) for a
 * long-running process, as opposed to a single synchronous `await`.
 *
 * A plain TS module tree (no package.json/tsconfig of its own) living inside
 * the fb-events-calendar repo, structured so it could be lifted into a
 * standalone package later.
 *
 * Dependency direction is one-way: fb-client depends on fb-fetch (and
 * transitively fb-parser), never the reverse. Nothing here imports
 * `src/config.js` or any app database module — session cookies and any
 * other app-specific inputs are passed in by the caller (see
 * {@link FbClientOptions.cookies} and {@link FbClientOptions.prepareSession}),
 * so this package stays usable outside this one app.
 */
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
