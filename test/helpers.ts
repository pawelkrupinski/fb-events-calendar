import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppEvent, Organizer, Source } from "../src/models.js";

/**
 * Point the DB layer at a throwaway SQLite file and return its directory (pass
 * it to rmSync in afterAll). MUST be called BEFORE the first `import` of
 * src/db.js (or anything that pulls in src/config.js), because config reads
 * process.env at module-eval time. Mirrors the inline `process.env.DB_PATH`
 * idiom the older tests use, centralized so each file is one line:
 *
 *   const tmp = useTempDb("fbcal-foo-");
 *   const { migrate } = await import("../src/db.js");
 */
export function useTempDb(prefix = "fbcal-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.DB_PATH = join(dir, "test.db");
  return dir;
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/**
 * Read a fixture file from test/fixtures/ as UTF-8 text — the same file+loader
 * pattern the movies project uses for its captured payloads. Parse JSON
 * fixtures with `JSON.parse(fixture("foo.json"))`.
 */
export function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** Epoch seconds → ISO 8601 (the unit the calendar API speaks). */
export const iso = (ts: number): string => new Date(ts * 1000).toISOString();

/** Shared anchor timestamp (epoch seconds) — a fixed instant in 2030. */
export const NOW = 1_900_000_000;

/**
 * Build an {@link AppEvent} with sensible defaults; override any field. The
 * events analog of movies' `TestData` builders — defaults keep call sites terse,
 * overrides express the one thing a test cares about.
 */
export function makeEvent(overrides: Partial<AppEvent> = {}): AppEvent {
  return {
    fbid: "e1",
    title: "Event",
    startTs: NOW,
    endTs: NOW + 3600,
    timezone: "UTC",
    location: null,
    city: null,
    lat: null,
    lng: null,
    description: null,
    url: null,
    coverUrl: null,
    source: "https://www.facebook.com/groups/test/",
    sourceType: "group",
    attendees: null,
    scrapedAt: NOW,
    tags: [],
    organizers: [],
    ...overrides,
  };
}

/** Build a {@link Source} with defaults; override any field. */
export function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    url: "https://www.facebook.com/groups/test/",
    type: "group",
    label: null,
    tags: [],
    active: true,
    createdAt: NOW,
    lastScrapedAt: 0,
    ...overrides,
  };
}

/** Build an {@link Organizer} with defaults; override any field. */
export function makeOrganizer(overrides: Partial<Organizer> = {}): Organizer {
  return {
    id: "org1",
    name: "Host",
    url: "https://www.facebook.com/host/",
    ...overrides,
  };
}
