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
    console.warn(
      `[notify] SMTP_USER/SMTP_PASS unset — would have emailed ${to}: ${subject}`,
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
