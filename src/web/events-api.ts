import { eventsInRange, sourceCounts } from "../db.js";
import { loadWatchlist } from "../config.js";
import { type CalendarEvent, toCalendarEvent } from "../models.js";

export interface SourceInfo {
  /** The source URL, used as the stable filter key. */
  source: string;
  /** Friendly display name. */
  label: string;
  /** Number of events currently stored for this source. */
  count: number;
}

/** Derive a readable label from a Facebook source URL as a fallback. */
function deriveLabel(source: string): string {
  const m = source.match(/\/groups\/([^/?#]+)/) ?? source.match(/facebook\.com\/([^/?#]+)/);
  const slug = m ? m[1] : source;
  if (/^\d+$/.test(slug)) return `Group ${slug.slice(-6)}`;
  return decodeURIComponent(slug).replace(/[._]/g, " ");
}

/**
 * The list of sources for the group filter: every source present in the DB,
 * with its event count and a friendly label (from watchlist `labels`, else
 * derived from the URL).
 */
export function getSources(): SourceInfo[] {
  const labels = loadWatchlist().labels;
  return sourceCounts().map(({ source, count }) => ({
    source,
    count,
    label: labels[source] ?? deriveLabel(source),
  }));
}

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
