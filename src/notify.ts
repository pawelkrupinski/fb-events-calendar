import nodemailer from "nodemailer";
import { config } from "./config.js";

/**
 * Send an alert email — used when a scrape dies because the Facebook session
 * is no longer valid. Deliberately best-effort: any misconfiguration or SMTP
 * error is logged and swallowed so a broken mail setup can never crash the
 * scraper or the cron loop.
 *
 * - ALERT_EMAIL blank        → skip (alerting disabled).
 * - SMTP_USER/SMTP_PASS blank → log what *would* have been sent, don't send.
 */
export async function sendAlert(subject: string, text: string): Promise<void> {
  const to = config.ALERT_EMAIL.trim();
  if (!to) {
    console.warn("[notify] ALERT_EMAIL unset — alert email skipped.");
    return;
  }
  if (!config.SMTP_USER || !config.SMTP_PASS) {
    // Loud on purpose. An alert nobody receives is worse than no alerting at
    // all: it reads as "we'd have been told", so a scraper that has been dead
    // for days looks healthy. Print the whole alert at error level so it's at
    // least in the log the operator greps.
    console.error(
      `[notify] ⚠ ALERT NOT DELIVERED — SMTP_USER/SMTP_PASS are unset, so this ` +
        `alert exists only in this log. Set them in .env to receive it by email.\n` +
        `         To: ${to}\n         Subject: ${subject}\n         ${text.replace(/\n/g, "\n         ")}`,
    );
    return;
  }
  try {
    const transport = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      // 465 is implicit TLS; 587/25 upgrade via STARTTLS.
      secure: config.SMTP_PORT === 465,
      auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
    });
    await transport.sendMail({
      from: config.SMTP_FROM || config.SMTP_USER,
      to,
      subject,
      text,
    });
    console.log(`[notify] alert emailed to ${to}: ${subject}`);
  } catch (err) {
    console.error("[notify] failed to send alert email:", err);
  }
}

/**
 * When each alert key was last sent, so a persistent fault doesn't email on
 * every tick. In memory by design: a restart re-arms every alert, which is the
 * behaviour you want — after a restart you'd rather hear about a fault again
 * than assume the previous process already told someone.
 */
const lastSentAt = new Map<string, number>();

/** Default gap between repeats of the same alert. */
const ALERT_COOLDOWN_MS = 12 * 60 * 60_000;

/**
 * Send an alert at most once per `cooldownMs` for a given `key`.
 *
 * Faults here are persistent by nature — a missing browser binary or an expired
 * cookie fails identically on every scheduled run — so an unthrottled alert
 * would email several times a day until fixed, which trains you to ignore it.
 * Keys should identify the FAULT, not the occurrence (e.g. "cron-failed:launch"),
 * so a new kind of failure still gets through immediately while the old one
 * stays quiet.
 */
export async function sendAlertOnce(
  key: string,
  subject: string,
  text: string,
  cooldownMs = ALERT_COOLDOWN_MS,
): Promise<void> {
  const now = Date.now();
  const last = lastSentAt.get(key);
  if (last !== undefined && now - last < cooldownMs) {
    console.log(
      `[notify] suppressed repeat alert "${key}" ` +
        `(last sent ${Math.round((now - last) / 60_000)} min ago)`,
    );
    return;
  }
  lastSentAt.set(key, now);
  await sendAlert(subject, text);
}

/**
 * Re-arm `key` so the next {@link sendAlertOnce} for it sends immediately.
 * Called when a fault clears, so a recurrence is reported rather than silently
 * swallowed by a cooldown started before the fault was fixed.
 */
export function clearAlert(key: string): void {
  lastSentAt.delete(key);
}
