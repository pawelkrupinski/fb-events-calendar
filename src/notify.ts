import nodemailer from "nodemailer";
import { config } from "./config.js";

/**
 * How an alert actually left the building — returned by {@link sendAlert} so
 * `npm run alert:test` can report the truth instead of "probably fine".
 */
export type AlertOutcome =
  | { delivered: true; via: "resend" | "smtp"; detail: string }
  | { delivered: false; reason: "disabled" | "unconfigured" | "failed"; detail: string };

/** Give up on a hung mail API rather than stalling the cron tick behind it. */
const SEND_TIMEOUT_MS = 15_000;

/**
 * Deliver via Resend's HTTP API.
 *
 * Preferred over SMTP when configured: it's a single authenticated HTTPS POST,
 * so it sidesteps SMTP ports (routinely blocked on home connections) and the
 * deliverability problem entirely — mail from a residential IP with no SPF or
 * DKIM is dropped or spam-filed by Gmail, which is why the machine's local
 * `sendmail` is not a usable option here.
 */
async function sendViaResend(
  to: string,
  subject: string,
  text: string,
): Promise<Extract<AlertOutcome, { delivered: true }>> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: config.ALERT_FROM, to: [to], subject, text }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const body = await res.text();
  if (!res.ok) {
    // Surface Resend's own message — its 403 for "sender domain not verified"
    // is the one failure people actually hit, and the fix is in that text.
    throw new Error(`Resend returned ${res.status}: ${body}`);
  }
  return { delivered: true, via: "resend", detail: body };
}

/** Deliver over SMTP (Gmail app password, or any other SMTP account). */
async function sendViaSmtp(
  to: string,
  subject: string,
  text: string,
): Promise<Extract<AlertOutcome, { delivered: true }>> {
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    // 465 is implicit TLS; 587/25 upgrade via STARTTLS.
    secure: config.SMTP_PORT === 465,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
  });
  const info = await transport.sendMail({
    from: config.SMTP_FROM || config.SMTP_USER,
    to,
    subject,
    text,
  });
  return { delivered: true, via: "smtp", detail: info.messageId ?? "sent" };
}

/**
 * Send an alert email. Deliberately best-effort: any misconfiguration or
 * transport error is logged and swallowed so a broken mail setup can never
 * crash the scraper or the cron loop.
 *
 * Transport is chosen by which credential is present, Resend first — an HTTPS
 * API call is more likely to survive a home network than an SMTP connection:
 *
 * - `RESEND_API_KEY` set          → Resend HTTP API
 * - `SMTP_USER`/`SMTP_PASS` set   → SMTP
 * - neither                       → nothing is delivered; the alert is logged
 *                                   at error level, loudly (see below)
 * - `ALERT_EMAIL` blank           → alerting disabled entirely
 */
export async function sendAlert(
  subject: string,
  text: string,
): Promise<AlertOutcome> {
  const to = config.ALERT_EMAIL.trim();
  if (!to) {
    console.warn("[notify] ALERT_EMAIL unset — alert email skipped.");
    return { delivered: false, reason: "disabled", detail: "ALERT_EMAIL is blank" };
  }

  const haveResend = config.RESEND_API_KEY.trim().length > 0;
  const haveSmtp = Boolean(config.SMTP_USER && config.SMTP_PASS);
  if (!haveResend && !haveSmtp) {
    // Loud on purpose. An alert nobody receives is worse than no alerting at
    // all: it reads as "we'd have been told", so a scraper that has been dead
    // for days looks healthy. Print the whole alert at error level so it's at
    // least in the log the operator greps.
    console.error(
      `[notify] ⚠ ALERT NOT DELIVERED — no mail transport is configured, so this ` +
        `alert exists only in this log. Set RESEND_API_KEY (or SMTP_USER/SMTP_PASS) ` +
        `in .env to receive it by email.\n` +
        `         To: ${to}\n         Subject: ${subject}\n         ${text.replace(/\n/g, "\n         ")}`,
    );
    return {
      delivered: false,
      reason: "unconfigured",
      detail: "no RESEND_API_KEY and no SMTP_USER/SMTP_PASS",
    };
  }

  try {
    const out = haveResend
      ? await sendViaResend(to, subject, text)
      : await sendViaSmtp(to, subject, text);
    console.log(`[notify] alert emailed to ${to} via ${out.via}: ${subject}`);
    return out;
  } catch (err) {
    const detail = (err as Error)?.message ?? String(err);
    console.error(
      `[notify] ⚠ ALERT NOT DELIVERED — the ${haveResend ? "Resend" : "SMTP"} ` +
        `transport failed, so this alert exists only in this log: ${detail}\n` +
        `         To: ${to}\n         Subject: ${subject}\n         ${text.replace(/\n/g, "\n         ")}`,
    );
    return { delivered: false, reason: "failed", detail };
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
