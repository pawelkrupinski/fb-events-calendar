import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

const __dirname = dirname(fileURLToPath(import.meta.url));
/**
 * Repo root. Walked up from this file rather than hardcoded as a fixed
 * number of ".." segments, because that depth differs between running the
 * TS source directly (src/config.ts, one level under root) and the tsc
 * build output (dist/src/config.js, two levels under root — tsc's rootDir
 * spans both src/ and packages/, so it nests src/ under dist/).
 */
function findRoot(dir: string): string {
  if (existsSync(resolve(dir, "package.json"))) return dir;
  const parent = resolve(dir, "..");
  if (parent === dir) throw new Error("Could not locate repo root (no package.json found)");
  return findRoot(parent);
}
export const ROOT = findRoot(__dirname);

// `.env.local` first, then `.env`. dotenv never overwrites a variable that's
// already set, so loading the local file first is what gives it precedence —
// the usual convention: `.env` carries the shape and the non-secret defaults,
// `.env.local` the machine-specific secrets. Both are gitignored; neither has
// to exist. Paths are resolved against the repo root, not the cwd, so a CLI
// run from another directory still finds them.
dotenv.config({ path: resolve(ROOT, ".env.local") });
dotenv.config({ path: resolve(ROOT, ".env") });

// ── Environment ────────────────────────────────────────────────────────────────

const envSchema = z.object({
  FB_C_USER: z.string().default(""),
  FB_XS: z.string().default(""),
  // Optional extra session cookies. Facebook increasingly ties session
  // validity to the `datr` device cookie, so a session with only c_user + xs
  // may be rejected as logged-out; supplying datr (and sometimes sb/fr) makes
  // it stick. All optional — grab them from the same logged-in browser.
  FB_DATR: z.string().default(""),
  FB_SB: z.string().default(""),
  FB_FR: z.string().default(""),
  DB_PATH: z.string().default("./data/events.db"),
  PORT: z.coerce.number().int().positive().default(9000),
  HOST: z.string().default("127.0.0.1"),
  CRON_SCHEDULE: z.string().default("0 */6 * * *"),
  CRON_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() !== "false"),
  // ── Catch-up ───────────────────────────────────────────────────────────────
  // node-cron fires from an in-process timer, so a tick that comes due while
  // the machine is asleep (or while the server is down) is never fired and
  // never made up. With this on, the server notices such a gap — at startup and
  // on waking — and runs one catch-up scrape; it also retries a scheduled
  // scrape whose process was killed mid-crawl. false disables both, leaving
  // ALERT_STALE_HOURS to report the gap instead of closing it.
  CATCHUP_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() !== "false"),
  // How long to wait before a catch-up scrape starts. The delay is what makes a
  // burst of restarts settle into ONE scrape: each restart re-arms the timer, so
  // editing under `tsx watch` doesn't start a crawl that the next reload kills.
  CATCHUP_DELAY_MIN: z.coerce.number().nonnegative().default(2),
  // ── Failure alerts ─────────────────────────────────────────────────────────
  // Where to email when a scheduled scrape fails, or when the scraper has gone
  // quiet for too long. Blank disables alerting. SMTP_* configure the sender
  // (Gmail defaults); leaving SMTP_USER/SMTP_PASS blank turns the email into a
  // logged warning instead — the alert is then only in the server log.
  ALERT_EMAIL: z.string().default("pawel.krupinski@gmail.com"),
  // Alert when no scheduled scrape has SUCCEEDED for this many hours — the
  // catch-all for failures that throw nothing (a hung crawl, a process killed
  // mid-run, a scheduler that stopped firing). Should comfortably exceed the
  // CRON_SCHEDULE interval so a single skipped run isn't reported; 0 disables.
  ALERT_STALE_HOURS: z.coerce.number().nonnegative().default(24),
  // Resend (https://resend.com) API key. When set it's used in preference to
  // SMTP: one authenticated HTTPS POST, so it works where SMTP ports are
  // blocked and needs no local mail configuration. Blank falls back to SMTP.
  RESEND_API_KEY: z.string().default(""),
  // From: address used by the Resend transport. Resend's shared
  // `onboarding@resend.dev` sender needs no DNS setup but may only deliver to
  // the address that owns the Resend account; point this at a verified domain
  // to mail anywhere else.
  ALERT_FROM: z.string().default("Events Watchdog <onboarding@resend.dev>"),
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  // Optional From: header; falls back to SMTP_USER when blank.
  SMTP_FROM: z.string().default(""),
});

const parsedEnv = envSchema.parse(process.env);

export const config = {
  ...parsedEnv,
  /** Absolute DB path so it resolves the same from any cwd. */
  dbPath: resolve(ROOT, parsedEnv.DB_PATH),
};

/** The .env keys this app reads as Facebook session cookies. */
const FB_ENV_KEYS = [
  "FB_C_USER",
  "FB_XS",
  "FB_DATR",
  "FB_SB",
  "FB_FR",
] as const;

/**
 * Push freshly-fetched FB cookies into the running process. `config` is parsed
 * once at import, so the long-lived web server (9001) won't see a rewritten
 * .env mid-flight — this updates both `config` and `process.env` so the next
 * fbCookies() call returns the new values, no restart needed. Keyed by .env
 * name (FB_C_USER, FB_XS, …); unknown keys are ignored.
 */
export function applyFbCookies(updates: Record<string, string>): void {
  const target = config as { [k: string]: unknown };
  for (const key of FB_ENV_KEYS) {
    const value = updates[key];
    if (value === undefined) continue;
    target[key] = value;
    process.env[key] = value;
  }
}

export interface FbCookies {
  c_user: string;
  xs: string;
  datr?: string;
  sb?: string;
  fr?: string;
}

/**
 * Facebook auth cookies for the scraper. c_user + xs are required; datr/sb/fr
 * are injected when present. When the required pair is blank we return
 * undefined so public-only scraping still works.
 */
export function fbCookies(): FbCookies | undefined {
  if (!config.FB_C_USER || !config.FB_XS) return undefined;
  return {
    c_user: config.FB_C_USER,
    xs: config.FB_XS,
    ...(config.FB_DATR ? { datr: config.FB_DATR } : {}),
    ...(config.FB_SB ? { sb: config.FB_SB } : {}),
    ...(config.FB_FR ? { fr: config.FB_FR } : {}),
  };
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
