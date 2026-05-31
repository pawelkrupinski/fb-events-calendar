import { eventsInRange } from "../db.js";
import { type CalendarEvent, toCalendarEvent } from "../models.js";

/**
 * Resolve the [start, end) window the client asked for. FullCalendar sends
 * ISO timestamps for the visible range; we fall back to a wide window
 * (±1 year) when params are missing or unparseable.
 */
function resolveRange(
  start?: string,
  end?: string,
): { startTs: number; endTs: number } {
  const now = Date.now();
  const parse = (s: string | undefined, fallback: number): number => {
    if (!s) return fallback;
    const t = Date.parse(s);
    return Number.isNaN(t) ? fallback : t;
  };
  const oneYear = 365 * 24 * 60 * 60 * 1000;
  const startMs = parse(start, now - oneYear);
  const endMs = parse(end, now + oneYear);
  return {
    startTs: Math.floor(startMs / 1000),
    endTs: Math.floor(endMs / 1000),
  };
}

/** Query events overlapping the requested range, as FullCalendar objects. */
export function getCalendarEvents(
  start?: string,
  end?: string,
): CalendarEvent[] {
  const { startTs, endTs } = resolveRange(start, end);
  return eventsInRange(startTs, endTs).map(toCalendarEvent);
}
