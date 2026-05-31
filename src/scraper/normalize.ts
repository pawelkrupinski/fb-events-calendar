import type { EventData } from "facebook-event-scraper";
import type { AppEvent, SourceType } from "../models.js";

/** The FB location sub-object (typed loosely to survive library shape drift). */
export interface FbLocation {
  name?: string | null;
  address?: string | null;
  city?: { name?: string | null } | null;
}

/** Compose a human-readable single-line location from the FB location object. */
export function formatLocation(loc: FbLocation | null | undefined): string | null {
  if (!loc) return null;
  const parts = [loc.name, loc.address, loc.city?.name].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  // De-dup repeated fragments (FB often repeats the name inside address).
  const seen = new Set<string>();
  const unique = parts.filter((p) => {
    const k = p.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return unique.length ? unique.join(", ") : null;
}

/** Attendance count — the library only exposes `usersResponded`. */
export function attendeeCount(e: Pick<EventData, "usersResponded">): number | null {
  return typeof e.usersResponded === "number" ? e.usersResponded : null;
}

/**
 * Map a scraped FB EventData to our normalized AppEvent.
 * `source` is the watchlist entry it came from; `scrapedAt` is epoch seconds.
 */
export function normalizeEvent(
  e: EventData,
  source: string,
  sourceType: SourceType,
  scrapedAt: number,
): AppEvent {
  return {
    fbid: e.id,
    title: e.name,
    startTs: e.startTimestamp,
    endTs: e.endTimestamp ?? null,
    timezone: e.timezone ?? null,
    location: formatLocation(e.location as FbLocation | null),
    description: e.description ?? null,
    url: e.url ?? null,
    coverUrl: e.photo?.url ?? null,
    source,
    sourceType,
    attendees: attendeeCount(e),
    scrapedAt,
  };
}
