/**
 * Global test setup — runs before any test file (and therefore before
 * src/config.ts is imported and reads process.env).
 *
 * Neutralizes every credential that would let a test reach a real external
 * service. This is not hypothetical: once config started loading `.env.local`,
 * the suite picked up a live Resend API key and `npm test` began sending real
 * emails. Tests must be hermetic on any machine, whatever is in the operator's
 * env files.
 *
 * These are SET TO EMPTY rather than deleted on purpose: dotenv skips keys that
 * are already present in process.env, so an empty string is what stops
 * `.env`/`.env.local` from re-populating them at import time. Deleting them
 * would achieve nothing.
 */
const NEUTRALIZED = [
  // Mail transports — a live key here means the suite emails the operator.
  "RESEND_API_KEY",
  "SMTP_USER",
  "SMTP_PASS",
  // Facebook session — keeps a stray scraper test off the real site.
  "FB_C_USER",
  "FB_XS",
  "FB_DATR",
  "FB_SB",
  "FB_FR",
] as const;

for (const key of NEUTRALIZED) process.env[key] = "";
