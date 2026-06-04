/**
 * Keep the Facebook session in .env fresh automatically.
 *
 * The scraper authenticates with the c_user/xs/datr cookies in .env. `xs` is a
 * rolling session token: Facebook rotates it server-side and eventually expires
 * a session that goes stale, after which every source quietly returns "no
 * events". Hand-copying a new xs out of a browser each time is the recurring
 * chore this script removes.
 *
 * It drives a *persistent* Chromium profile (data/fb-profile, gitignored) — a
 * real browser you log into exactly once:
 *
 *   npm run fb:login      # headed window — log in (incl. 2FA) once
 *   npm run fb:refresh    # headless — reload FB, let it rotate the session,
 *                         #   write the current cookies back into .env
 *
 * Because the profile is persistent, loading facebook.com in it keeps the
 * session alive and lets FB hand us a freshly-rotated xs, which we copy into
 * .env. Run `fb:refresh` on a schedule (e.g. before each scrape) and the .env
 * cookies stay valid until the underlying login truly dies — at which point
 * `fb:refresh` exits non-zero so the existing dead-session alert fires, and you
 * re-run `fb:login` once to recover.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { ROOT } from "../config.js";
import { isLoggedIn } from "./facebook.js";

const PROFILE_DIR = resolve(ROOT, "data/fb-profile");
const ENV_PATH = resolve(ROOT, ".env");
const HOME = "https://www.facebook.com/";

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

function launchProfile(headless: boolean): Promise<BrowserContext> {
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
async function readSessionCookies(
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

/** Headed: open a window, wait for the user to finish logging in. */
async function login(context: BrowserContext): Promise<void> {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 60000 });

  console.log(
    "\n  A Chromium window has opened. Log into Facebook (including any 2FA).\n" +
      "  This window uses a dedicated profile — your everyday browser is untouched.\n" +
      "  Waiting for a logged-in session…\n",
  );

  // Poll for the c_user + xs cookie pair FB sets once login (and 2FA) completes.
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    const c = await readSessionCookies(context);
    if (c.FB_C_USER && c.FB_XS) {
      console.log("  ✓ Detected a logged-in session.");
      return;
    }
    await sleep(2000);
  }
  throw new Error("Timed out waiting for login (5 min).");
}

async function main(): Promise<void> {
  const mode = process.argv.includes("--login") ? "login" : "refresh";
  const context = await launchProfile(mode === "login");

  try {
    if (mode === "login") {
      await login(context);
    } else {
      // Reload FB so the server rotates the session into the persistent profile
      // before we read it back.
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 60000 });
      await sleep(2000);
    }

    if (!(await isLoggedIn(context))) {
      console.error(
        "Facebook session is not logged in. Run `npm run fb:login` to sign in " +
          "once in the dedicated profile, then retry.",
      );
      process.exitCode = 1;
      return;
    }

    const cookies = await readSessionCookies(context);
    if (!cookies.FB_C_USER || !cookies.FB_XS) {
      console.error("Logged in but c_user/xs cookies were missing — aborting.");
      process.exitCode = 1;
      return;
    }

    writeEnv(cookies);
    const names = Object.keys(cookies).join(", ");
    console.log(`✓ Wrote fresh FB session to .env (${names}).`);
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
