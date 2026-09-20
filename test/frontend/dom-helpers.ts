/**
 * Test harness for public/*.js.
 *
 * Those files are loaded in the browser as plain classic `<script src="...">`
 * tags (not `type="module"`), so they use top-level function declarations and
 * run their wiring inside `DOMContentLoaded`, not ES `export`s. To test the
 * real, unmodified files we load each page's actual HTML into a real jsdom
 * window with `runScripts: "dangerously"`, splice in the file's actual source
 * as an inline <script> (so it executes exactly as a classic script would —
 * top-level `function foo(){}` declarations land on `window.foo`, same as in
 * a browser), and let jsdom's own document lifecycle fire `DOMContentLoaded`.
 * This changes zero production code.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../public");

export function readPublic(name: string): string {
  return readFileSync(join(PUBLIC_DIR, name), "utf8");
}

export interface LoadPageOptions {
  /** Called once the window exists but before any HTML/scripts are parsed —
   * install globals the real page would get from elsewhere (e.g. the Toast UI
   * CDN bundle's `tui`), confirm/alert stubs, etc. */
  beforeParse?: (window: any) => void;
}

/**
 * Load `public/<htmlFile>` into a real jsdom window. Every `<script src="...">`
 * tag is dropped; the files named in `scripts` (e.g. ["nav.js", "admin.js"])
 * are re-inserted, in order, as inline scripts holding their actual source —
 * so this runs the real production files, not a copy or a mock.
 */
export function loadPage(htmlFile: string, scripts: string[], opts: LoadPageOptions = {}): JSDOM {
  let html = readPublic(htmlFile);
  html = html.replace(/<script[^>]*src="[^"]*"[^>]*><\/script>\s*/g, "");
  const inline = scripts.map((s) => `<script>\n${readPublic(s)}\n</script>`).join("\n");
  html = html.replace("</body>", `${inline}\n</body>`);

  return new JSDOM(html, {
    url: "http://localhost/",
    runScripts: "dangerously",
    beforeParse(window: any) {
      // jsdom doesn't implement these; stub them so scripts that call them
      // (confirm() on delete buttons, fetch() for API calls) don't throw.
      window.confirm = () => true;
      window.alert = () => {};
      window.fetch = () => Promise.reject(new Error("fetch was not mocked in this test"));
      opts.beforeParse?.(window);
    },
  });
}

/**
 * Wait for the page's own DOMContentLoaded to fire (jsdom fires it once
 * parsing — including running every inline <script> — completes). Safe to
 * call any time after `loadPage` returns: if it already fired, resolves
 * immediately instead of waiting on an event that already happened.
 */
export function ready(dom: JSDOM): Promise<void> {
  const { document } = dom.window;
  if (document.readyState !== "loading") return Promise.resolve();
  return new Promise((resolve) => {
    document.addEventListener("DOMContentLoaded", () => resolve(), { once: true });
  });
}

/** Flush pending microtasks (MutationObserver callbacks, resolved promises). */
export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface FetchCall {
  url: string;
  init?: { method?: string; body?: string };
}

/**
 * Install a `window.fetch` stub. `handler` maps each call to `{status, body}`
 * (default status 200); returning `undefined` yields a 404. Records every
 * call (url + method + parsed JSON body) for assertions.
 */
export function installFetchMock(
  window: any,
  handler: (url: string, init?: FetchCall["init"]) => { status?: number; body?: unknown } | undefined,
): FetchCall[] {
  const calls: FetchCall[] = [];
  window.fetch = (url: string, init?: FetchCall["init"]) => {
    calls.push({ url, init });
    const result = handler(url, init) ?? { status: 404, body: { error: "not found" } };
    const status = result.status ?? 200;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: async () => result.body ?? null,
    });
  };
  return calls;
}

/** Parse the JSON body of a recorded fetch call (POST/DELETE bodies). */
export function callBody(call: FetchCall): any {
  return call.init?.body ? JSON.parse(call.init.body) : undefined;
}
