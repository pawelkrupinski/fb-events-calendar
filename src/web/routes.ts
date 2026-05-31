import type { FastifyInstance } from "fastify";
import { countEvents } from "../db.js";
import { getCalendarEvents } from "./events-api.js";

interface EventsQuery {
  start?: string;
  end?: string;
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // FullCalendar event feed for the visible range.
  app.get<{ Querystring: EventsQuery }>("/api/events", async (req) => {
    const { start, end } = req.query;
    return getCalendarEvents(start, end);
  });

  app.get("/health", async () => ({ status: "ok", events: countEvents() }));
}
