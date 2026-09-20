/**
 * Low-level string/HTML helpers used to pull data out of Facebook's rendered
 * page HTML and its embedded JSON blobs without a real HTML or JSON parser.
 * Pure string-in, string/number-out — no I/O, no DOM, no network.
 */

function decodeJsonString(s: string): string {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

export function metaContent(html: string, property: string): string | null {
  const re = new RegExp(
    `<meta[^>]+property="${property}"[^>]+content="([^"]*)"`,
    "i",
  );
  const m = html.match(re);
  return m ? decodeHtml(m[1]) : null;
}

export function firstNumber(html: string, re: RegExp): number | null {
  const m = html.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function firstString(html: string, re: RegExp): string | null {
  const m = html.match(re);
  return m ? decodeJsonString(m[1]) : null;
}

/**
 * True when an fbcdn image URL is a tiny thumbnail rather than a real event
 * cover. Facebook encodes the rendered size in the `stp` param, e.g.
 * `dst-jpg_p118x118_tt6`. Event pages expose lots of small thumbnails (host
 * avatars, related-event cards) at sizes like 118×118; grabbing one of those
 * gives many unrelated events the same wrong picture. Real covers are large
 * (≥480px) or have no size hint (the `lookaside…/media` og:image). So reject
 * anything whose largest encoded dimension is under 400px.
 */
export function isTinyThumb(url: string): boolean {
  const m = url.match(/[ps](\d{2,4})x(\d{2,4})/);
  if (!m) return false; // no size hint → assume a full-size image
  return Math.max(Number(m[1]), Number(m[2])) < 400;
}

/**
 * Find a profile URL for a given FB id by looking for an `"id":"<id>"..."url":"…"`
 * pair within the same JSON object (no `{}` between them). Skips group/event
 * URLs so a host's personal/page link is returned, never the parent group.
 */
export function urlForId(html: string, id: string): string | null {
  const re = new RegExp(
    `"id":"${id}"[^{}]{0,400}?"url":"((?:[^"\\\\]|\\\\.)*)"`,
  );
  const m = html.match(re);
  if (!m) return null;
  const url = decodeJsonString(m[1]);
  if (!url || /\/(events|groups)\//.test(url)) return null;
  return url;
}

/**
 * Given an index pointing at an opening `[` or `{`, return the balanced slice
 * through its matching close, respecting JSON string escaping (so brackets or
 * braces inside string values — e.g. a `]` in a name or `\/` in a URL — don't
 * throw off the depth count). Returns null if unbalanced. Used to carve out a
 * JSON array/object from the embedded blob without a real parser.
 */
export function balancedSlice(s: string, openIdx: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return s.slice(openIdx, i + 1);
    }
  }
  return null;
}

/** Split an array's inner text into its top-level `{…}` objects (brace-aware). */
export function topLevelObjects(inner: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "{") {
      const obj = balancedSlice(inner, i);
      if (!obj) break;
      out.push(obj);
      i += obj.length;
    } else {
      i++;
    }
  }
  return out;
}
