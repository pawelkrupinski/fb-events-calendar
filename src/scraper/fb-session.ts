/**
 * Dedicated-profile Facebook session management, shared by the CLI refresh
 * scripts (fb:login / fb:refresh) and the scrape entry point.
 *
 * A persistent Chromium profile (data/fb-profile, gitignored) is logged into
 * once via `npm run fb:login`. Reloading facebook.com in that profile keeps the
 * session alive and lets the server rotate a fresh `xs`, which we copy into
 * .env and into the running process. See refresh-session.ts for the CLI and the
 * README for the workflow.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { ROOT, applyFbCookies } from "../config.js";
import { isLoggedIn } from "../../packages/fb-client/index.js";

export const PROFILE_DIR = resolve(ROOT, "data/fb-profile");
const ENV_PATH = resolve(ROOT, ".env");
export const HOME = "https://www.facebook.com/";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** Cookie name (as FB sets it) → .env key the scraper reads. */
const COOKIE_TO_ENV: Record<string, string> = {
  c_user: "FB_C_USER",
  xs: "FB_XS",
  datr: "FB_DATR",
  sb: "FB_SB",
  fr: "FB_FR",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Open the persistent profile. headless=false shows a window (for login). */
export function launchProfile(headless: boolean): Promise<BrowserContext> {
  mkdirSync(PROFILE_DIR, { recursive: true });
  return chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
  });
}

/**
 * Pull the FB session cookies we care about out of the live browser context,
 * keyed by their .env name. Returns only cookies that exist and are non-empty.
 */
export async function readSessionCookies(
  context: BrowserContext,
): Promise<Record<string, string>> {
  const all = await context.cookies(HOME);
  const out: Record<string, string> = {};
  for (const c of all) {
    const envKey = COOKIE_TO_ENV[c.name];
    if (envKey && c.value) out[envKey] = c.value;
  }
  return out;
}

/**
 * Update the FB_* lines in .env in place, preserving every other line and the
 * file's overall shape. Keys already present are rewritten; missing ones are
 * appended. Values are written raw (FB cookies contain %/: but never spaces or
 * newlines, so they need no quoting — matching how they were stored by hand).
 */
function writeEnv(updates: Record<string, string>): void {
  let text = "";
  try {
    text = readFileSync(ENV_PATH, "utf8");
  } catch {
    text = "";
  }
  const lines = text.split("\n");
  const remaining = new Set(Object.keys(updates));

  const next = lines.map((line) => {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (m && remaining.has(m[1])) {
      const key = m[1];
      remaining.delete(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });

  // Append any keys that weren't already in the file. Drop a trailing blank
  // line first so appends land tidily, then restore it.
  if (remaining.size > 0) {
    while (next.length > 0 && next[next.length - 1] === "") next.pop();
    for (const key of remaining) next.push(`${key}=${updates[key]}`);
    next.push("");
  }

  writeFileSync(ENV_PATH, next.join("\n"));
}

/**
 * Read live cookies from a logged-in profile context, persist them to .env, and
 * apply them to the running process. Returns the env-keyed cookie map, or null
 * if the required c_user/xs pair is missing (don't clobber .env with a partial
 * read).
 */
export async function persistSession(
  context: BrowserContext,
): Promise<Record<string, string> | null> {
  const cookies = await readSessionCookies(context);
  if (!cookies.FB_C_USER || !cookies.FB_XS) return null;
  writeEnv(cookies);
  applyFbCookies(cookies);
  return cookies;
}

// ── Automatic pre-scrape refresh ─────────────────────────────────────────────

/** A session refreshed this recently is still fresh — don't relaunch a browser
 *  for every scrape in a burst (e.g. a queue of on-demand organizer fetches). */
const REFRESH_TTL_MS = 10 * 60 * 1000;
let lastAttemptAt = 0;
let inFlight: Promise<boolean> | null = null;

async function doRefresh(): Promise<boolean> {
  let context: BrowserContext | undefined;
  try {
    context = await launchProfile(true);
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(2000);
    if (!(await isLoggedIn(context))) {
      console.log(
        "    · FB session auto-refresh skipped — dedicated profile not logged " +
          "in (run `npm run fb:login`).",
      );
      return false;
    }
    const cookies = await persistSession(context);
    if (!cookies) return false;
    console.log(
      `    · Refreshed FB session from browser profile (${Object.keys(cookies).join(", ")}).`,
    );
    return true;
  } catch (err) {
    console.warn(
      `    · FB session auto-refresh failed (using existing .env cookies): ${(err as Error).message}`,
    );
    return false;
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

/**
 * Best-effort refresh run at the top of every scrape (cron, sync, on-demand
 * fetch). Reloads FB in the persistent profile so the server rotates the
 * session, then copies the live cookies into .env + the running process — so a
 * rotated/expired `xs` is picked up without manual intervention.
 *
 * Throttled (REFRESH_TTL_MS) and serialized: a burst of scrapes triggers at
 * most one browser launch. Never throws — if the dedicated profile isn't logged
 * in or anything fails, the existing .env cookies are left untouched and the
 * scrape's own logged-out check still fires the dead-session alert. Returns
 * true only if cookies were actually refreshed.
 */
export async function ensureFreshSession(): Promise<boolean> {
  if (inFlight) return inFlight;
  if (Date.now() - lastAttemptAt < REFRESH_TTL_MS) return false;
  lastAttemptAt = Date.now();
  inFlight = doRefresh();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
