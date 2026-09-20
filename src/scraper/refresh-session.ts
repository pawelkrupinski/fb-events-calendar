/**
 * Keep the Facebook session in .env fresh, via a dedicated browser profile.
 *
 * The scraper authenticates with the c_user/xs/datr cookies in .env. `xs` is a
 * rolling session token: Facebook rotates it server-side and eventually expires
 * a session that goes stale, after which every source quietly returns "no
 * events". Hand-copying a new xs out of a browser each time is the recurring
 * chore this removes.
 *
 * It drives a *persistent* Chromium profile (data/fb-profile, gitignored) — a
 * real browser you log into exactly once:
 *
 *   npm run fb:login      # headed window — log in (incl. 2FA) once
 *   npm run fb:refresh    # headless — reload FB, let it rotate the session,
 *                         #   write the current cookies back into .env
 *
 * Scrapes also call ensureFreshSession() automatically (see fb-session.ts), so
 * once you've run fb:login the .env cookies stay valid on their own. fb:refresh
 * is the manual / scheduled equivalent; it exits non-zero when the login has
 * truly died, so the dead-session alert fires and you re-run fb:login once.
 */
import {
  HOME,
  launchProfile,
  persistSession,
  readSessionCookies,
} from "./fb-session.js";
import { isLoggedIn } from "../../packages/fb-client/index.js";
import type { BrowserContext } from "playwright";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  // Login needs a visible window so you can type credentials / 2FA; the
  // scheduled refresh runs headless.
  const context = await launchProfile(/* headless */ mode === "refresh");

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

    const cookies = await persistSession(context);
    if (!cookies) {
      console.error("Logged in but c_user/xs cookies were missing — aborting.");
      process.exitCode = 1;
      return;
    }

    console.log(`✓ Wrote fresh FB session to .env (${Object.keys(cookies).join(", ")}).`);
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
