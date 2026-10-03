/**
 * Derive a city name from Facebook's free-form `location` string. FB gives us
 * one address line like "ulica Szewska 20, 61-760 Poznań, Polska" or sometimes
 * just "Poznań" / "Poznan, Poland" / "Online event". We want the city for the
 * calendar's city filter, so this pulls the city segment out heuristically:
 * drop a trailing country, take the last remaining segment, and strip a leading
 * postal code. It's lossy on messy inputs but right for the common shapes.
 */

/** Diacritic-/case-fold a string so "Poznań" and "Poznan" compare equal. */
function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip combining marks (ń→n, ó→o, …)
    .replace(/ł/g, "l")
    .replace(/Ł/g, "l") // ł/Ł have no NFD decomposition; map by hand
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Stable key for a city used to group/compare across spelling variants. So
 * "Poznań", "Poznan" and "POZNAŃ" all share one filter button.
 */
export function cityKey(city: string): string {
  return fold(city);
}

/**
 * Filter token for events with no detectable city (a Google-Maps-link location,
 * online events, junk addresses). It's the key of the calendar's "(brak miasta)"
 * chip so those events can still be included in a city-filtered view. The
 * uppercase can't collide with a real {@link cityKey}, which `fold` lowercases.
 */
export const NO_CITY_KEY = "__NO_CITY__";

// Trailing-country segments we drop before reading the city. Folded keys.
const COUNTRY_KEYS = new Set([
  "polska",
  "poland",
  "deutschland",
  "germany",
  "thailand",
  "czechia",
  "czech republic",
  "ceska republika",
  "osterreich",
  "austria",
  "slovensko",
  "slovakia",
  "espana",
  "spain",
  "france",
  "italia",
  "italy",
  "nederland",
  "netherlands",
  "united kingdom",
  "united states",
]);

/**
 * Best-effort city from a raw location string. Returns null for online/empty
 * locations or when nothing city-like can be recovered.
 */
export function extractCity(location: string | null | undefined): string | null {
  if (!location) return null;
  const raw = location.replace(/\s+/g, " ").trim();
  if (!raw) return null;
  // Online/virtual events carry no city.
  if (/^online(\s+event)?$/i.test(raw)) return null;

  const segs = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (segs.length === 0) return null;

  // Peel off trailing country segment(s).
  while (segs.length > 1 && COUNTRY_KEYS.has(cityKey(segs[segs.length - 1]))) {
    segs.pop();
  }

  // The city is normally the last remaining segment, often "<postal> <city>".
  const city = segs[segs.length - 1]
    .replace(/^\d{2}-\d{3}\b/, "") // Polish "61-760"
    .replace(/^\d{4,6}\b/, "") // generic 4–6 digit postal (e.g. German)
    .replace(/^[-–—\s]+/, "")
    .trim();

  // Must contain an actual letter to count as a city name.
  if (!/\p{L}/u.test(city)) return null;
  // Reject candidates that are clearly a street/venue, not a city: digits
  // (cities don't carry them once the postal is stripped — "to 61-890"), a
  // "|" venue separator, or a leading Polish thoroughfare word ("ulica …",
  // "Plac …"). Better to leave the city null than show a junk filter button.
  if (/\d/.test(city)) return null;
  if (city.includes("|")) return null;
  if (/^(ul\.?|ulica|al\.?|aleja|pl\.?|plac|os\.?|osiedle|rondo|skwer)\b/i.test(city))
    return null;
  return city;
}

/**
 * Metro areas whose filter chip also covers the surroundings: an event whose
 * place lies within `radiusKm` of the centre files under `city`, whatever its
 * address says ("Swarzędz", a lake, a venue name).
 */
const METRO_AREAS = [{ city: "Poznań", lat: 52.4064, lng: 16.9252, radiusKm: 20 }];

/** Great-circle distance in km between two lat/lng points (haversine). */
function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

/**
 * The city an event is filed under in the calendar's city filter: the metro
 * area it falls inside when we have its coordinates, else its parsed city.
 */
export function filterCity(
  city: string | null,
  lat: number | null,
  lng: number | null,
): string | null {
  if (lat != null && lng != null) {
    const area = METRO_AREAS.find(
      (m) => distanceKm(lat, lng, m.lat, m.lng) <= m.radiusKm,
    );
    if (area) return area.city;
  }
  return city;
}
