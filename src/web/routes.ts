import type { FastifyInstance, FastifyReply } from "fastify";
import { countEvents } from "../db.js";
import { getCalendarEvents, getSources, getTags, getCities } from "./events-api.js";
import {
  BadRequest,
  adminListSources,
  saveSourceResolvingName,
  previewSourceName,
  removeSource,
  applyTags,
  clearTag,
  setSourceTags,
  listSourceEvents,
  saveEventTags,
} from "./admin-api.js";
import {
  getOrganizers,
  listOrganizerEvents,
  saveOrganizerTags,
  applyOrganizerTags,
  addOrganizerSource,
  setOrganizerIgnoredState,
  fetchOrganizerEvents,
  getFetchQueue,
  recentlyFetchedEvents,
} from "./organizers-api.js";
import { getRecentRuns, getRunEvents } from "./stats-api.js";
import {
  adminListPublishers,
  verifyBot,
  discoverChannels,
  verifyChat,
  createPublisher,
  editPublisher,
  removePublisher,
  togglePublisher,
  resendBackfill,
} from "./publishers-api.js";
import { getPublisher, getSource } from "../db.js";
import { triggerSync, triggerScrape, isScraping, enqueueFetch } from "../cron.js";

interface EventsQuery {
  start?: string;
  end?: string;
  /** When set, restrict the feed to this publisher's sources (its subpage). */
  publisher?: string;
}

/** Run an admin mutation, mapping BadRequest to a 400 with a JSON message. */
function guard<T>(reply: FastifyReply, fn: () => T): T | { error: string } {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BadRequest) {
      reply.code(400);
      return { error: err.message };
    }
    throw err;
  }
}

/** Async variant of {@link guard} for handlers that hit the network (Telegram). */
async function guardAsync<T>(
  reply: FastifyReply,
  fn: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BadRequest) {
      reply.code(400);
      return { error: err.message };
    }
    throw err;
  }
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // FullCalendar event feed for the visible range (optionally one publisher's).
  app.get<{ Querystring: EventsQuery }>("/api/events", async (req) => {
    const { start, end, publisher } = req.query;
    return getCalendarEvents(start, end, publisher);
  });

  // Sources (groups/organizers) with labels + counts, for the group filter.
  app.get("/api/sources", async () => getSources());

  // Tags in use with counts, for the calendar's tag filter.
  app.get("/api/tags", async () => getTags());

  // Cities in use with counts, for the calendar's city filter.
  app.get("/api/cities", async () => getCities());

  app.get("/health", async () => ({ status: "ok", events: countEvents() }));

  // ── Admin: manage sources + tags ───────────────────────────────────────────
  const now = () => Math.floor(Date.now() / 1000);

  app.get("/api/admin/sources", async () => adminListSources());

  // Create or edit a source (idempotent upsert keyed by URL). On a new add with
  // no label, resolves the group's real Facebook name to use as the label, and
  // immediately queues a one-off scrape so its events populate without waiting
  // for the next sync.
  app.post("/api/admin/sources", async (req, reply) =>
    guardAsync(reply, async () => {
      const { source, created } = await saveSourceResolvingName(req.body, now());
      if (created) {
        const src = getSource(source.url);
        if (src)
          enqueueFetch({
            id: src.url,
            label: source.displayLabel,
            url: src.url,
            source: src,
            enqueuedAt: now(),
          });
      }
      return source;
    }),
  );

  // Resolve a URL's real Facebook name without saving — for the add form's live
  // name fill (body: { url }).
  app.post("/api/admin/sources/resolve-name", async (req, reply) =>
    guardAsync(reply, () => previewSourceName(req.body)),
  );

  // Delete a source (body: { url, withEvents? }).
  app.delete("/api/admin/sources", async (req, reply) =>
    guard(reply, () => removeSource(req.body)),
  );

  // Apply tags to all of a source's existing events (body: { url, tags? }).
  app.post("/api/admin/sources/apply-tags", async (req, reply) =>
    guard(reply, () => applyTags(req.body)),
  );

  // Remove one tag from all of a source's events (body: { url, tag }).
  app.post("/api/admin/sources/remove-tag", async (req, reply) =>
    guard(reply, () => clearTag(req.body)),
  );

  // Reconcile a source's default tags + tag/detag its events (body: { url, tags }).
  app.post("/api/admin/sources/set-tags", async (req, reply) =>
    guard(reply, () => setSourceTags(req.body, now())),
  );

  // A source's events (newest first) with their tags, for per-event tagging.
  app.get<{ Querystring: { url?: string } }>(
    "/api/admin/sources/events",
    async (req, reply) => guard(reply, () => listSourceEvents(req.query)),
  );

  // Replace one event's tags (body: { fbid, tags }).
  app.post("/api/admin/events/tags", async (req, reply) =>
    guard(reply, () => saveEventTags(req.body)),
  );

  // Kick off a background sync (scrape newly-added sources, purge dropped).
  app.post("/api/admin/sync", async () => {
    const started = triggerSync();
    return { started, scraping: isScraping() };
  });

  // Kick off the full scheduled scrape now (same run the cron fires).
  app.post("/api/admin/scrape-now", async () => {
    const started = triggerScrape();
    return { started, scraping: isScraping() };
  });

  // ── Organizers ─────────────────────────────────────────────────────────────

  // All organizers (event hosts) with counts, ordered by number of events.
  app.get("/api/organizers", async () => getOrganizers());

  // An organizer's events (newest first) with their tags, for per-event tagging.
  app.get<{ Querystring: { id?: string } }>(
    "/api/admin/organizers/events",
    async (req, reply) => guard(reply, () => listOrganizerEvents(req.query)),
  );

  // Set an organizer's default tags (body: { id, tags, apply? }).
  app.post("/api/admin/organizers/tags", async (req, reply) =>
    guard(reply, () => saveOrganizerTags(req.body)),
  );

  // Apply an organizer's tags to all its events (body: { id, tags? }).
  app.post("/api/admin/organizers/apply-tags", async (req, reply) =>
    guard(reply, () => applyOrganizerTags(req.body)),
  );

  // Add an organizer to the watchlist as a source (body: { id, sync? }).
  app.post("/api/admin/organizers/add-source", async (req, reply) =>
    guard(reply, () => addOrganizerSource(req.body, now())),
  );

  // Ignore / un-ignore an organizer (body: { id, ignored }). Ignoring deletes
  // its events and stops future ones being persisted.
  app.post("/api/admin/organizers/ignore", async (req, reply) =>
    guard(reply, () => setOrganizerIgnoredState(req.body, now())),
  );

  // Scrape all of an organizer's events on demand, once (body: { id }).
  app.post("/api/admin/organizers/fetch-events", async (req, reply) =>
    guard(reply, () => fetchOrganizerEvents(req.body, now())),
  );

  // The on-demand fetch queue (job running now + those waiting).
  app.get("/api/admin/organizers/fetch-queue", async () => getFetchQueue());

  // Events upserted in the last hour, for the "recently fetched" panel.
  app.get("/api/admin/organizers/recent-events", async () =>
    recentlyFetchedEvents(now()),
  );

  // ── Stats ──────────────────────────────────────────────────────────────────

  // Recent scrape runs (cron / sync / organizer fetch), newest first.
  app.get("/api/stats/runs", async () => getRecentRuns());

  // The events a given run fetched (query: { id }).
  app.get<{ Querystring: { id?: string } }>(
    "/api/stats/run-events",
    async (req, reply) => guard(reply, () => getRunEvents(req.query)),
  );

  // ── Publishers (Telegram channels) ───────────────────────────────────────────

  // All configured publishers, for the publishers screen.
  app.get("/api/publishers", async () => adminListPublishers());

  // Validate a bot token (body: { botToken }) → { username }.
  app.post("/api/publishers/verify-bot", async (req, reply) =>
    guardAsync(reply, () => verifyBot(req.body)),
  );

  // Channels the bot has recently seen (body: { botToken }) → { channels }.
  app.post("/api/publishers/discover-channels", async (req, reply) =>
    guardAsync(reply, () => discoverChannels(req.body)),
  );

  // Verify the bot can reach a channel (body: { botToken, chatId }) → { chat }.
  app.post("/api/publishers/verify-chat", async (req, reply) =>
    guardAsync(reply, () => verifyChat(req.body)),
  );

  // Create a publisher (body: { label?, botToken, chatId, sources[] }) and kick
  // off its initial backfill of existing future events.
  app.post("/api/publishers", async (req, reply) =>
    guardAsync(reply, () => createPublisher(req.body, now())),
  );

  // Edit a publisher's label / sources (body: { id, label?, sources? }).
  app.post("/api/publishers/update", async (req, reply) =>
    guard(reply, () => editPublisher(req.body)),
  );

  // Delete a publisher (body: { id }).
  app.delete("/api/publishers", async (req, reply) =>
    guard(reply, () => removePublisher(req.body)),
  );

  // Pause / resume a publisher (body: { id, active }).
  app.post("/api/publishers/toggle", async (req, reply) =>
    guard(reply, () => togglePublisher(req.body)),
  );

  // Re-run a publisher's backfill (body: { id }).
  app.post("/api/publishers/backfill", async (req, reply) =>
    guard(reply, () => resendBackfill(req.body)),
  );

  // A publisher's own calendar subpage. Serves the calendar shell; calendar.js
  // reads the id from the path and loads only this publisher's events. Unknown
  // ids 404 so stale links don't render an empty calendar silently.
  app.get<{ Params: { id: string } }>("/c/:id", async (req, reply) => {
    if (!getPublisher(req.params.id)) {
      reply.code(404);
      return reply.type("text/html").send("<h1>404 — no such channel</h1>");
    }
    return reply.sendFile("index.html");
  });
}
