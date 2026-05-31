/**
 * One-off helper: list the Facebook groups you belong to, using the cookies in
 * .env, so you can choose which to add to watchlist.json.
 *
 * Facebook blocks plain HTTP for logged-in pages (returns a 400 error page), so
 * this drives a real Chromium via Playwright with your session cookies injected.
 * Not part of the app; fragile by nature (FB markup changes). If it finds
 * nothing, the cookies likely expired — refresh FB_C_USER / FB_XS in .env.
 *
 *   npx tsx src/scraper/discover-groups.ts
 */
import { chromium } from "playwright";
import { fbCookies } from "../config.js";

const maybeCookies = fbCookies();
if (!maybeCookies) {
  console.error("No FB_C_USER / FB_XS in .env — cannot list your groups.");
  process.exit(1);
}
// process.exit above guarantees this is defined; bind a non-nullable local so
// the narrowing survives into the async closure below.
const cookies = maybeCookies;

interface Group {
  id: string;
  name: string;
  url: string;
}

const GROUPS_URL = "https://www.facebook.com/groups/joins/";

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
  });

  // Inject session cookies for both apex and www so FB treats us as logged in.
  const base = { path: "/", httpOnly: false, secure: true } as const;
  await context.addCookies([
    { name: "c_user", value: cookies.c_user, domain: ".facebook.com", ...base },
    { name: "xs", value: cookies.xs, domain: ".facebook.com", ...base },
  ]);

  const page = await context.newPage();
  await page.goto(GROUPS_URL, { waitUntil: "domcontentloaded", timeout: 45000 });

  // Lazy-loaded list: scroll until the count stops growing.
  let stable = 0;
  let lastCount = 0;
  for (let i = 0; i < 40 && stable < 3; i++) {
    await page.mouse.wheel(0, 4000);
    await page.waitForTimeout(1200);
    const count = await page.evaluate(
      () => document.querySelectorAll('a[href*="/groups/"]').length,
    );
    if (count === lastCount) stable++;
    else {
      stable = 0;
      lastCount = count;
    }
  }

  // Extract group links from the rendered DOM: anchors to /groups/<id-or-slug>/
  // whose text is the group name.
  const groups = await page.evaluate(() => {
    const out = new Map<string, { id: string; name: string; url: string }>();
    const anchors = Array.from(
      document.querySelectorAll<HTMLAnchorElement>('a[href*="/groups/"]'),
    );
    for (const a of anchors) {
      const m = a.href.match(/facebook\.com\/groups\/([^/?#]+)/);
      if (!m) continue;
      const id = m[1];
      // Skip non-group nav links (feed, joins, discover, create, etc.).
      if (
        ["feed", "joins", "discover", "create", "search", "category"].includes(
          id,
        )
      )
        continue;
      const name = (a.textContent || "").trim();
      // Prefer an entry that has a real name over a bare icon link.
      const prev = out.get(id);
      if (!prev || (!prev.name && name)) {
        out.set(id, {
          id,
          name,
          url: `https://www.facebook.com/groups/${id}/`,
        });
      }
    }
    return Array.from(out.values());
  });

  await browser.close();

  const cleaned = groups
    .map((g: Group) => ({ ...g, name: cleanName(g.name) }))
    .filter((g: Group) => g.name.length > 1);

  // Dedupe by normalized name, preserving first-seen order. The feed is
  // ordered roughly most-recently-active first (FB exposes no join date), so
  // this order is the best available proxy for "recent".
  const byName = new Map<string, Group>();
  for (const g of cleaned) {
    const key = g.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, g);
  }
  const result = [...byName.values()];

  console.error(
    `\n— ${groups.length} raw link(s) → ${result.length} distinct group(s) —\n`,
  );
  console.log("###GROUPS_JSON###");
  console.log(JSON.stringify(result, null, 2));
  console.log("###END###");
}

/**
 * The /groups/joins/ feed wraps group links in notification text. Recover the
 * group's display name from the common shapes:
 *   "ŚwietliściLast active a year ago"            → "Świetliści"
 *   "UnreadDune: \"The jihad is on\".7h"          → "Dune"
 *   "UnreadX posted in Foo Bar.1h"                → "Foo Bar"
 */
function cleanName(raw: string): string {
  let s = raw.replace(/^Unread/, "").trim();
  // "... posted in <GROUP>.<time>" → take the group after "posted in".
  const posted = s.match(/posted in (.+?)\.\s*\d+\s*[smhdwy]?$/i);
  if (posted) return posted[1].trim();
  // Trailing "Last active ..." membership suffix.
  s = s.replace(/Last active.*$/i, "").trim();
  // "<GROUP>: \"...\"" notification → keep the part before the quote.
  const quoted = s.match(/^(.+?):\s*["“]/);
  if (quoted) s = quoted[1].trim();
  // Strip a trailing ".7h" / "4h" style time stamp.
  s = s.replace(/\.?\s*\d+\s*[smhdwy]$/i, "").trim();
  return s;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
