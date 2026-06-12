import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT } from "../config.js";
import { launchProfile } from "./fb-session.js";

/**
 * List the Facebook groups the logged-in account belongs to, flagging the ones
 * that look Polish.
 *
 * It drives the persistent, manually-logged-in browser profile (data/fb-profile,
 * the one `npm run fb:login` sets up) — NOT the cookie-injected scrape session.
 * Facebook serves the personalized "Groups you've joined" list only to a trusted
 * full session; the cookie session just gets the generic "Discover groups" page.
 * For the same reason this runs with a visible window by default (most reliable);
 * pass --headless to hide it.
 *
 *   npm run fb:login           # once: log in to the profile in the window
 *   npm run groups:list        # then: list your groups (Polish ones)
 *   npm run groups:list -- --all       # every group, [PL] marked
 *   npm run groups:list -- --headless  # no visible window
 *
 * Writes the full result to data/my-groups.json. "Polish" is a heuristic (Polish
 * diacritics or common Polish words in the name) — use --all to review everything.
 */

// Both surface the joined list for a logged-in account; we merge them.
const LIST_URLS = [
  "https://www.facebook.com/groups/joins/",
  "https://www.facebook.com/groups/feed/",
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Group {
  slug: string;
  url: string;
  name: string;
  polish: boolean;
}

// Non-group paths that live under /groups/ — never real groups.
const RESERVED = new Set([
  "feed", "joins", "create", "discover", "search", "category", "invites",
  "requests", "your_groups", "your_groups_archived", "browse", "saved",
]);

const PL_DIACRITICS = /[ąćęłńóśźż]/i;
// Common Polish words / place names that strongly imply a Polish-language group.
const PL_WORDS =
  /\b(polska|polskie|polski|polsce|poznań|poznan|warszawa|wrocław|wroclaw|kraków|krakow|gdańsk|gdansk|gdynia|łódź|lodz|katowice|lublin|szczecin|bydgoszcz|grupa|sprzedam|sprzedaż|sprzedaz|kupię|kupie|oddam|zamienię|zamienie|ogłoszenia|ogloszenia|społeczność|spolecznosc|mieszkańcy|mieszkancy|wynajem|praca|pracy|miłośnicy|milosnicy|dla|oraz|gdzie|jest|wydarzenia|spotkania|nieruchomości|nieruchomosci|rodzice|mamy|dzieci|używane|uzywane|za\s+darmo)\b/i;

const looksPolish = (name: string): boolean =>
  PL_DIACRITICS.test(name) || PL_WORDS.test(name);

/** Collect the group links currently in the DOM (run repeatedly while scrolling). */
async function extractInto(
  page: import("playwright").Page,
  found: Map<string, { slug: string; url: string; name: string }>,
): Promise<void> {
  const items = await page.evaluate((reserved: string[]) => {
    const skip = new Set(reserved);
    const out: Array<{ slug: string; url: string; name: string }> = [];
    for (const a of Array.from(document.querySelectorAll('a[href*="/groups/"]'))) {
      const href = a.getAttribute("href") || "";
      const m = href.match(/\/groups\/([^/?#]+)/);
      if (!m) continue;
      const slug = m[1];
      if (skip.has(slug)) continue;
      const name = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (name.length < 2 || name.length > 120) continue;
      out.push({ slug, url: `https://www.facebook.com/groups/${slug}/`, name });
    }
    return out;
  }, [...RESERVED]);

  for (const it of items) {
    const prev = found.get(it.slug);
    // Prefer the shortest non-trivial label — the bare name link, not a
    // card-wrapping anchor that also swept up member counts / "last active".
    if (!prev || it.name.length < prev.name.length) found.set(it.slug, it);
  }
}

/** Scroll a list page to the bottom, collecting groups as the (virtualized) list loads. */
async function scrapeListPage(
  page: import("playwright").Page,
  url: string,
  found: Map<string, { slug: string; url: string; name: string }>,
): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(3500);
  let stable = 0;
  let last = found.size;
  for (let i = 0; i < 80 && stable < 5; i++) {
    await extractInto(page, found);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(1500);
    if (found.size <= last) stable++;
    else {
      stable = 0;
      last = found.size;
    }
    if (i % 5 === 0) process.stdout.write(`  …${found.size} groups so far\r`);
  }
  await extractInto(page, found);
}

async function main(): Promise<void> {
  const printAll = process.argv.includes("--all");
  const headless = process.argv.includes("--headless");

  const ctx = await launchProfile(headless);
  try {
    // The personalized list needs a logged-in profile. The profile carries a
    // c_user cookie only once you've signed in via `npm run fb:login`.
    const cookies = await ctx.cookies("https://www.facebook.com");
    if (!cookies.some((c) => c.name === "c_user")) {
      console.error(
        "The Facebook profile isn't logged in (no session). Run `npm run fb:login`, " +
          "sign in once in the window that opens, then re-run `npm run groups:list`.",
      );
      process.exit(1);
    }

    const page = await ctx.newPage();
    console.log("Loading your groups…");
    const found = new Map<string, { slug: string; url: string; name: string }>();
    for (const url of LIST_URLS) await scrapeListPage(page, url, found);

    if (found.size === 0) {
      console.error(
        "\nFacebook didn't return your joined-groups list — it served the generic " +
          '"Discover groups" page instead. This usually means the profile session ' +
          "isn't fully logged in. Re-run `npm run fb:login`, then try again " +
          "(without --headless is most reliable).",
      );
      process.exit(1);
    }

    const groups: Group[] = [...found.values()]
      .map((g) => ({ ...g, polish: looksPolish(g.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, "pl"));
    const polish = groups.filter((g) => g.polish);

    console.log(
      `\nFound ${groups.length} joined group(s); ${polish.length} look Polish.\n`,
    );
    const toShow = printAll ? groups : polish;
    for (const g of toShow) {
      const tag = printAll ? (g.polish ? "[PL] " : "     ") : "";
      console.log(`  ${tag}${g.name}`);
      console.log(`       ${g.url}`);
    }
    if (!printAll && groups.length > polish.length) {
      console.log(
        `\n(${groups.length - polish.length} other group(s) hidden — run with --all to see them.)`,
      );
    }

    const outPath = join(ROOT, "data", "my-groups.json");
    if (!existsSync(dirname(outPath))) mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(
      outPath,
      JSON.stringify({ scrapedAt: Math.floor(Date.now() / 1000), groups }, null, 2),
    );
    console.log(`\nFull list written to ${outPath}`);
  } finally {
    await ctx.close();
  }
}

const isMain =
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error("Failed to list groups:", err);
    process.exit(1);
  });
}
