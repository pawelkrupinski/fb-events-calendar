/** Where an event came from. */
export type SourceType = "group" | "organizer";

/**
 * Normalized event — the single shape the DB, API and tests agree on.
 * Timestamps are Unix epoch SECONDS (Facebook's native unit), UTC.
 */
export interface AppEvent {
  fbid: string;
  title: string;
  startTs: number;
  endTs: number | null;
  timezone: string | null;
  location: string | null;
  description: string | null;
  url: string | null;
  coverUrl: string | null;
  /** The watchlist entry this event was scraped from. */
  source: string;
  sourceType: SourceType;
  attendees: number | null;
  /** When we last saw/updated this row (epoch seconds). */
  scrapedAt: number;
  /** Tags on this event (from its group + any per-event edits). */
  tags: string[];
}

/** A watchlist source (group/organizer) as stored in the `sources` table. */
export interface Source {
  url: string;
  type: SourceType;
  label: string | null;
  /** The group's default tags, applied to its events. */
  tags: string[];
  /** Whether the scraper visits this source. */
  active: boolean;
  createdAt: number;
  /** When the scraper last visited this source (epoch seconds; 0 = never). */
  lastScrapedAt: number;
}

/** Raw `sources` column shape. */
export interface SourceRow {
  url: string;
  type: string;
  label: string | null;
  tags: string; // JSON array
  active: number; // 0 | 1
  created_at: number;
  last_scraped_at: number;
}

export function sourceFromRow(r: SourceRow): Source {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(r.tags);
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === "string");
  } catch {
    /* malformed tags JSON — treat as none */
  }
  return {
    url: r.url,
    type: r.type === "organizer" ? "organizer" : "group",
    label: r.label,
    tags,
    active: r.active !== 0,
    createdAt: r.created_at,
    lastScrapedAt: r.last_scraped_at ?? 0,
  };
}

/** Raw column shape as stored in / read from SQLite. */
export interface EventRow {
  fbid: string;
  title: string;
  start_ts: number;
  end_ts: number | null;
  timezone: string | null;
  location: string | null;
  description: string | null;
  url: string | null;
  cover_url: string | null;
  source: string;
  source_type: string;
  attendees: number | null;
  scraped_at: number;
}

export function toRow(e: AppEvent): EventRow {
  return {
    fbid: e.fbid,
    title: e.title,
    start_ts: e.startTs,
    end_ts: e.endTs,
    timezone: e.timezone,
    location: e.location,
    description: e.description,
    url: e.url,
    cover_url: e.coverUrl,
    source: e.source,
    source_type: e.sourceType,
    attendees: e.attendees,
    scraped_at: e.scrapedAt,
  };
}

export function fromRow(r: EventRow): AppEvent {
  return {
    fbid: r.fbid,
    title: r.title,
    startTs: r.start_ts,
    endTs: r.end_ts,
    timezone: r.timezone,
    location: r.location,
    description: r.description,
    url: r.url,
    coverUrl: r.cover_url,
    source: r.source,
    sourceType: r.source_type === "organizer" ? "organizer" : "group",
    attendees: r.attendees,
    scrapedAt: r.scraped_at,
    // Tags live in event_tags, not the events row; populated by the query layer.
    tags: [],
  };
}

/** FullCalendar event-object shape returned by the API. */
export interface CalendarEvent {
  id: string;
  title: string;
  start: string; // ISO 8601
  end?: string; // ISO 8601
  url?: string;
  extendedProps: {
    location: string | null;
    description: string | null;
    source: string;
    sourceType: SourceType;
    attendees: number | null;
    coverUrl: string | null;
    tags: string[];
  };
}

export function toCalendarEvent(e: AppEvent): CalendarEvent {
  return {
    id: e.fbid,
    title: e.title,
    start: new Date(e.startTs * 1000).toISOString(),
    ...(e.endTs ? { end: new Date(e.endTs * 1000).toISOString() } : {}),
    ...(e.url ? { url: e.url } : {}),
    extendedProps: {
      location: e.location,
      description: e.description,
      source: e.source,
      sourceType: e.sourceType,
      attendees: e.attendees,
      coverUrl: e.coverUrl,
      tags: e.tags,
    },
  };
}
