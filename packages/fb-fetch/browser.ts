import { chromium, type Browser, type BrowserContext } from "playwright";

/**
 * Browser-session plumbing: launching a cookie-injected headless Chromium,
 * telling a dead browser apart from an ordinary page failure, and the
 * logged-in check. Playwright-based; no app config — callers pass in
 * whatever session cookies they want injected.
 */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Random pause (human-paced) to avoid hammering Facebook. */
export const jitter = (min = 1200, max = 3000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/** Longer pause between sources to spread the load. */
export const sourcePause = (min = 3000, max = 6000) =>
  sleep(min + Math.floor(Math.random() * (max - min)));

/**
 * Real-time progress line. Tagged with the source and timestamped because
 * concurrent workers interleave output and the scroll/fetch steps are slow —
 * the tag + clock make it clear which source is doing what, and that the run
 * hasn't stalled during a long quiet stretch.
 */
export function logStep(tag: string, msg: string): void {
  console.log(`    · ${new Date().toLocaleTimeString()} [${tag}] ${msg}`);
}

/** Short, stable label for a source URL — the path after the FB host. */
export function sourceTag(source: string): string {
  return (
    source
      .replace(/^https?:\/\/(www\.)?facebook\.com\//i, "")
      .replace(/\/+$/, "") || source
  );
}

/** Facebook auth cookies to inject into a session. c_user + xs are required. */
export interface FbCookies {
  c_user: string;
  xs: string;
  datr?: string;
  sb?: string;
  fr?: string;
}

export interface BrowserSession {
  /** The launched browser; null for a persistent-profile session (it has none apart from its context). */
  browser: Browser | null;
  context: BrowserContext;
  close: () => Promise<void>;
}

/**
 * Launch one headless Chromium with the given FB session cookies injected (if
 * any — omitting them still works, as an anonymous/public-only session).
 */
export async function openSession(cookies?: FbCookies): Promise<BrowserSession> {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext(CONTEXT_OPTIONS);
  await shimEvaluate(context);
  if (cookies) {
    const base = { path: "/", httpOnly: false, secure: true } as const;
    const mk = (name: string, value: string) => ({
      name,
      value,
      domain: ".facebook.com",
      ...base,
    });
    const cookieList = [mk("c_user", cookies.c_user), mk("xs", cookies.xs)];
    if (cookies.datr) cookieList.push(mk("datr", cookies.datr));
    if (cookies.sb) cookieList.push(mk("sb", cookies.sb));
    if (cookies.fr) cookieList.push(mk("fr", cookies.fr));
    await context.addCookies(cookieList);
  }
  return {
    browser,
    context,
    close: async () => {
      await browser.close();
    },
  };
}

/**
 * Open a headless session on a persistent browser profile that was logged into
 * Facebook beforehand. Unlike {@link openSession}'s injected cookies, the
 * profile keeps Facebook's full cookie jar on disk and saves every rotation FB
 * makes during the session — so it stays logged in across runs instead of
 * replaying a copied `xs` that Facebook has since replaced. A profile can be
 * open in only one browser at a time; a second open fails on its lock.
 */
export async function openProfileSession(profileDir: string): Promise<BrowserSession> {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    ...CONTEXT_OPTIONS,
  });
  await shimEvaluate(context);
  return {
    browser: null,
    context,
    close: async () => {
      await context.close();
    },
  };
}

const CONTEXT_OPTIONS = {
  userAgent: USER_AGENT,
  viewport: { width: 1280, height: 900 },
  locale: "en-US",
};

async function shimEvaluate(context: BrowserContext): Promise<void> {
  // tsx/esbuild's keepNames transform wraps named inner functions in our
  // page.evaluate bodies with a __name(fn, "name") helper. That helper only
  // exists in the bundler's scope, not the browser's, so any evaluate that
  // declares a named inner function throws "ReferenceError: __name is not
  // defined" once Playwright serializes it into the page. Shim it as identity
  // for every page in this context. Passed as a string so esbuild doesn't
  // transform the shim itself (which would reintroduce the reference).
  await context.addInitScript({
    content: "globalThis.__name = globalThis.__name || ((fn) => fn);",
  });
}

/**
 * True if `err` is Playwright telling us the browser (or the context/page it
 * owns) died under us, rather than an ordinary page-level failure.
 *
 * Headless Chromium can exit silently mid-crawl — under memory pressure it has
 * left no crash report at all — and every call afterwards fails with one of
 * these messages. They mean "this browser is gone, get a new one", which is
 * categorically different from a slow page or a stripped response, so callers
 * must not fold them into their usual best-effort error handling: doing so
 * turns a dead browser into a source that quietly reports zero events.
 */
export function isBrowserGone(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err);
  return (
    /Target (page, context or browser )?(has been )?closed/i.test(msg) ||
    /(Browser|Browser context|Page) (has been |is )?closed/i.test(msg) ||
    /browser has (been )?(disconnected|closed)/i.test(msg) ||
    /Target crashed/i.test(msg) ||
    /(Protocol error|Connection).*(closed|disconnected)/i.test(msg)
  );
}

/** Close a page without letting a dead browser mask the real error. */
export async function closeQuietly(page: { close: () => Promise<void> }): Promise<void> {
  await page.close().catch(() => {});
}

/**
 * The viewer id Facebook embeds in every page's bootstrap JSON —
 * `"USER_ID":"<id>"` for a logged-in session, `"USER_ID":"0"` when logged out.
 * Null when the marker is absent (a non-page response, or a markup change).
 */
export function viewerId(html: string): string | null {
  return html.match(/"USER_ID":"(\d+)"/)?.[1] ?? null;
}

/** True when the page was clearly rendered for a logged-out visitor. */
export function isLoggedOutHtml(html: string): boolean {
  return viewerId(html) === "0";
}

/**
 * Verify the injected cookies actually produce a logged-in session. Cheap
 * insurance: an expired `xs` cookie otherwise makes every source quietly
 * return "no events" instead of failing.
 *
 * Checks the embedded viewer id rather than looking for a login form: with a
 * stale `xs` Facebook serves a root page that has no password field yet is
 * logged out (viewer id "0", `c_user` cookie dropped) — the old form check read
 * that as logged in, and private groups silently returned nothing for weeks.
 */
export async function isLoggedIn(context: BrowserContext): Promise<boolean> {
  const page = await context.newPage();
  try {
    await page.goto("https://www.facebook.com/", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.waitForTimeout(1500);
    const html = await page.content();
    const id = viewerId(html);
    if (id !== null) return id !== "0";
    // Marker missing (markup changed?): fall back to Facebook keeping the
    // c_user cookie — it clears it when it rejects the session — and the
    // absence of a login form.
    const cookies = await context.cookies("https://www.facebook.com");
    return cookies.some((c) => c.name === "c_user") && !/name="pass"/i.test(html);
  } finally {
    await closeQuietly(page);
  }
}
