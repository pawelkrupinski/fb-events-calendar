/**
 * fb-parser: pure Facebook-page parsing.
 *
 * String/HTML in, structured data out — no I/O, no Playwright, no network. A
 * plain TS module tree (no package.json/tsconfig of its own) living inside the
 * fb-events-calendar repo, structured so it could be lifted into a standalone
 * package later.
 *
 * Nothing here may import Playwright or `src/config.js` (or anything that
 * transitively imports it) — that's the whole point of keeping this separate
 * from `src/scraper`: pure-parser tests can exercise this module without
 * paying config.js's import-time side effects (env/DB path resolution).
 */
export * from "./parser.js";
