import type { FastifyInstance, FastifyReply } from "fastify";
import { countEvents } from "../db.js";
import { getCalendarEvents, getSources, getTags } from "./events-api.js";
import {
  BadRequest,
  adminListSources,
  saveSource,
  removeSource,
  applyTags,
  clearTag,
  listSourceEvents,
  saveEventTags,
} from "./admin-api.js";
import { triggerSync, isScraping } from "../cron.js";

interface EventsQuery {
  start?: string;
  end?: string;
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

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // FullCalendar event feed for the visible range.
  app.get<{ Querystring: EventsQuery }>("/api/events", async (req) => {
    const { start, end } = req.query;
    return getCalendarEvents(start, end);
  });

  // Sources (groups/organizers) with labels + counts, for the group filter.
  app.get("/api/sources", async () => getSources());

  // Tags in use with counts, for the calendar's tag filter.
  app.get("/api/tags", async () => getTags());

  app.get("/health", async () => ({ status: "ok", events: countEvents() }));

  // ── Admin: manage sources + tags ───────────────────────────────────────────
  const now = () => Math.floor(Date.now() / 1000);

  app.get("/api/admin/sources", async () => adminListSources());

  // Create or edit a source (idempotent upsert keyed by URL).
  app.post("/api/admin/sources", async (req, reply) =>
    guard(reply, () => saveSource(req.body, now())),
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
}
