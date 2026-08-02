/**
 * `npm run alert:test` — prove the alert channel actually delivers.
 *
 * Alerting that silently goes nowhere is the failure this whole path exists to
 * prevent, so this reports exactly which transport was used and what the
 * provider said, and exits non-zero when nothing was delivered. Run it after
 * changing any of the alert settings in .env.
 */
import { config } from "./config.js";
import { sendAlert } from "./notify.js";

const to = config.ALERT_EMAIL.trim();
const haveResend = config.RESEND_API_KEY.trim().length > 0;
const haveSmtp = Boolean(config.SMTP_USER && config.SMTP_PASS);

console.log("Alert configuration");
console.log(`  ALERT_EMAIL      ${to || "(blank — alerting is DISABLED)"}`);
console.log(`  RESEND_API_KEY   ${haveResend ? "set" : "(blank)"}`);
console.log(`  ALERT_FROM       ${config.ALERT_FROM}`);
console.log(`  SMTP_USER/PASS   ${haveSmtp ? "set" : "(blank)"}`);
console.log(
  `  → transport      ${haveResend ? "Resend (HTTP API)" : haveSmtp ? "SMTP" : "NONE — log only"}`,
);
console.log();

const outcome = await sendAlert(
  "Events watchdog — test alert",
  "This is a test alert from the events scraper.\n\n" +
    "If you're reading this in your inbox, failure alerts will reach you: a " +
    "failed scheduled scrape, a dead Facebook session, or the scraper going " +
    "quiet for longer than ALERT_STALE_HOURS.\n\n" +
    `Sent by \`npm run alert:test\` at ${new Date().toISOString()}.`,
);

console.log();
if (outcome.delivered) {
  console.log(`✓ Delivered to ${to} via ${outcome.via}.`);
  console.log(`  Provider said: ${outcome.detail}`);
  console.log("  Check the inbox (and the spam folder) to confirm it arrived.");
  process.exit(0);
}

console.error(`✗ NOT delivered (${outcome.reason}): ${outcome.detail}`);
if (outcome.reason === "unconfigured") {
  console.error(
    "\n  Set ONE of these in .env, then re-run:\n" +
      "    RESEND_API_KEY=re_…      from https://resend.com/api-keys (free tier)\n" +
      "    SMTP_USER / SMTP_PASS    a Gmail address + app password from\n" +
      "                             https://myaccount.google.com/apppasswords",
  );
}
process.exit(1);
