import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Repo root — config.ts lives in src/, so root is one level up. */
export const ROOT = resolve(__dirname, "..");

// ── Environment ────────────────────────────────────────────────────────────────

const envSchema = z.object({
  FB_C_USER: z.string().default(""),
  FB_XS: z.string().default(""),
  DB_PATH: z.string().default("./data/events.db"),
  PORT: z.coerce.number().int().positive().default(9000),
  HOST: z.string().default("127.0.0.1"),
  CRON_SCHEDULE: z.string().default("0 7,13,19 * * *"),
  CRON_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() !== "false"),
});

const parsedEnv = envSchema.parse(process.env);

export const config = {
  ...parsedEnv,
  /** Absolute DB path so it resolves the same from any cwd. */
  dbPath: resolve(ROOT, parsedEnv.DB_PATH),
};

/**
 * Facebook auth cookies for the scraper. The library accepts a cookie object
 * via its `cookies` option; when both are blank we return undefined so
 * public-only scraping still works.
 */
export function fbCookies(): { c_user: string; xs: string } | undefined {
  if (!config.FB_C_USER || !config.FB_XS) return undefined;
  return { c_user: config.FB_C_USER, xs: config.FB_XS };
}

// ── Watchlist ──────────────────────────────────────────────────────────────────

const watchlistSchema = z.object({
  // Tolerate the documentation key in the JSON file.
  _comment: z.string().optional(),
  groups: z.array(z.string()).default([]),
  organizers: z.array(z.string()).default([]),
  // Optional display names keyed by source URL, used for the calendar's
  // group filter. Purely cosmetic — missing entries fall back to a label
  // derived from the URL.
  labels: z.record(z.string(), z.string()).default({}),
});

export type Watchlist = z.infer<typeof watchlistSchema>;

/** Drop the placeholder EXAMPLE_* entries shipped in the template. */
const isPlaceholder = (s: string) => /EXAMPLE_/.test(s);

export function loadWatchlist(): Watchlist {
  const path = resolve(ROOT, "watchlist.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const parsed = watchlistSchema.parse(raw);
  return {
    groups: parsed.groups.filter((s) => !isPlaceholder(s)),
    organizers: parsed.organizers.filter((s) => !isPlaceholder(s)),
    labels: parsed.labels,
  };
}
