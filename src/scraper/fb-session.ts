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
import {
  openProfileSession,
  openSession,
  type BrowserSession,
} from "../../packages/fb-fetch/index.js";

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

// ── Scraping sessions ───────────────────────────────────────────────────────

/**
 * Whether this process has the profile open for scraping. Chromium locks a
 * profile to one browser, so a second open would fail; tracking it lets
 * best-effort callers fall back instead of erroring.
 */
let profileInUse = false;

/**
 * Open a headless scraping session on the dedicated, logged-in profile.
 *
 * All Facebook traffic goes through this one profile. It used to be copied:
 * the profile's cookies went into .env and every scrape replayed them in a
 * fresh browser. Facebook rotates `xs` as it's used, so the scraper's copy
 * moved on while the profile still held the replaced one — and loading FB
 * with a superseded session token reads as a stolen cookie, so FB revoked the
 * whole session (about once a day). Scraping in the profile itself keeps one
 * client and one cookie jar, with every rotation saved to disk.
 */
export async function openFbSession(): Promise<BrowserSession> {
  if (profileInUse) {
    throw new Error("The Facebook browser profile is already open in this process.");
  }
  profileInUse = true;
  try {
    const session = await openProfileSession(PROFILE_DIR);
    return {
      ...session,
      close: async () => {
        try {
          await session.close();
        } finally {
          profileInUse = false;
        }
      },
    };
  } catch (err) {
    profileInUse = false;
    throw err;
  }
}

/**
 * Session for a one-off, best-effort page read (e.g. a source's name): the
 * profile when it's free, otherwise an anonymous browser — public pages still
 * resolve, and a crawl holding the profile isn't disturbed.
 */
export async function openLookupSession(): Promise<BrowserSession> {
  if (profileInUse) return openSession();
  return openFbSession().catch(() => openSession());
}
