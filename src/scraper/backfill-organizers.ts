import { pathToFileURL } from "node:url";
import { rmSync } from "node:fs";
import { fbCookies } from "../config.js";
import {
  migrate,
  closeDb,
  eventsMissingOrganizers,
  persistEventOrganizers,
  applyAllOrganizerTags,
} from "../db.js";
import { openSession, isLoggedIn } from "../../packages/fb-client/index.js";
import { parseOrganizers } from "../../packages/fb-parser/index.js";
import { acquireLock } from "./run.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Human-paced pause between event fetches to keep Facebook ban-risk low. */
const jitter = (min = 1200, max = 3000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/**
 * One-off backfill: for every stored event that has no organizer recorded yet,
 * re-fetch its detail page and extract its host(s). The normal scraper skips
 * events it already has (it never re-visits their detail pages), so existing
 * events never get organizers from a regular run — this fills that gap. Run it
 * manually after deploying the organizers feature: `npm run backfill:organizers`.
 *
 * Shares the scrape lock so it can't run alongside a cron/admin scrape (which
 * would double Facebook request volume). Pass a numeric arg to cap how many
 * events to process in one run (e.g. `npm run backfill:organizers -- 200`).
 */
async function backfillOrganizers(limit: number | null): Promise<void> {
  migrate();
  let todo = eventsMissingOrganizers();
  if (limit != null) todo = todo.slice(0, limit);
  if (todo.length === 0) {
    console.log("No events missing organizers — nothing to backfill.");
    return;
  }
  console.log(`Backfilling organizers for ${todo.length} event(s)…`);

  const session = await openSession(fbCookies());
  if (fbCookies() && !(await isLoggedIn(session.context))) {
    await session.close();
    throw new Error(
      "Facebook session is not logged in — refresh FB_C_USER/FB_XS in .env.",
    );
  }

  const page = await session.context.newPage();
  const nowTs = Math.floor(Date.now() / 1000);
  let withOrg = 0;
  let none = 0;
  let failed = 0;
  let consecutiveFails = 0;
  try {
    for (const [idx, ev] of todo.entries()) {
      await jitter();
      try {
        await page.goto(ev.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        const html = await page.content();
        const organizers = parseOrganizers(html);
        consecutiveFails = 0;
        if (organizers.length === 0) {
          none++;
        } else {
          persistEventOrganizers(ev.fbid, organizers, nowTs);
          withOrg++;
        }
        if ((idx + 1) % 10 === 0 || idx + 1 === todo.length)
          console.log(
            `  · ${idx + 1}/${todo.length} — ${withOrg} with host, ` +
              `${none} none, ${failed} failed`,
          );
      } catch (err) {
        failed++;
        consecutiveFails++;
        console.warn(`  ! ${ev.url}: ${(err as Error).message}`);
        // Bail if Facebook starts refusing requests (looks like throttling) —
        // the next run resumes where this one stopped (those events still have
        // no organizer, so they're re-queued).
        if (consecutiveFails >= 5) {
          console.warn("Aborting after 5 consecutive failures (throttled?).");
          break;
        }
      }
    }
  } finally {
    await page.close();
    await session.close();
  }

  const applied = applyAllOrganizerTags();
  console.log(
    `✓ Backfill done: ${withOrg} event(s) got a host, ${none} had none, ` +
      `${failed} failed. Applied ${applied} organizer tag(s).`,
  );
}

const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const arg = process.argv.slice(2).find((a) => /^\d+$/.test(a));
  const limit = arg ? Number(arg) : null;
  let lockPath: string;
  try {
    lockPath = acquireLock();
  } catch (err) {
    console.error(String((err as Error).message));
    process.exit(1);
  }
  const release = () => {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      /* ignore */
    }
  };
  backfillOrganizers(limit)
    .then(() => {
      release();
      closeDb();
    })
    .catch((err) => {
      console.error("Backfill failed:", err);
      release();
      closeDb();
      process.exit(1);
    });
}
