import { config } from "./config.js";
import type { AppEvent } from "./models.js";
import {
  FbClient,
  type FbChannel,
  type FbCrawlListener,
} from "./scraper/fb-client.js";
import { knownPublishedEventIds, recordPublishedEvent } from "./db.js";

/**
 * Publish newly-discovered Facebook events to a Telegram channel via a bot.
 *
 * The reusable piece is {@link TelegramPublisher}: an {@link FbCrawlListener}
 * that posts each new event the crawler hands it and remembers what it posted
 * (in the `published_events` table) so a later crawl never announces the same
 * event twice. Drop it into any {@link FbClient} — including the main scraper's
 * crawl, so publishing adds no extra Facebook traffic.
 *
 * {@link watchAndPublish} is the batteries-included entry point the request
 * asks for: give it a set of groups, a channel id and a bot token and it builds
 * an {@link FbClient}, wires the publisher in, and starts crawling on a
 * schedule — notifying the channel of new events as they appear.
 */

// ── Bot API ──────────────────────────────────────────────────────────────────

const API_BASE = "https://api.telegram.org";

/** Telegram caption limit is 1024 chars; plain messages allow 4096. */
const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

interface TelegramResponse {
  ok: boolean;
  description?: string;
  error_code?: number;
}

async function callBot(
  botToken: string,
  method: string,
  body: Record<string, unknown>,
): Promise<TelegramResponse> {
  const res = await fetch(`${API_BASE}/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    // Bound the call so a hung request can't stall a crawl that flushes posts.
    signal: AbortSignal.timeout(15000),
  });
  const json = (await res.json().catch(() => ({}))) as TelegramResponse;
  if (!json.ok) {
    throw new Error(
      `Telegram ${method} failed (${res.status}): ${json.description ?? "unknown error"}`,
    );
  }
  return json;
}

/** Send a plain HTML message to `chatId`. */
export function sendMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<TelegramResponse> {
  return callBot(botToken, "sendMessage", {
    chat_id: chatId,
    text: text.slice(0, MESSAGE_LIMIT),
    parse_mode: "HTML",
    disable_web_page_preview: false,
  });
}

/** Send a photo with an HTML caption to `chatId`. */
export function sendPhoto(
  botToken: string,
  chatId: string,
  photoUrl: string,
  caption: string,
): Promise<TelegramResponse> {
  return callBot(botToken, "sendPhoto", {
    chat_id: chatId,
    photo: photoUrl,
    caption: caption.slice(0, CAPTION_LIMIT),
    parse_mode: "HTML",
  });
}

// ── Message formatting ─────────────────────────────────────────────────────────

/** Default timezone for date display when an event carries none. */
const DEFAULT_TZ = "Europe/Warsaw";
const LOCALE = "pl-PL";

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Human-readable date/time line, rendered in the event's timezone. */
function formatWhen(ev: AppEvent): string {
  const tz = ev.timezone || DEFAULT_TZ;
  const start = new Date(ev.startTs * 1000);
  const day = new Intl.DateTimeFormat(LOCALE, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: tz,
  }).format(start);
  const time = new Intl.DateTimeFormat(LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: tz,
  }).format(start);
  let line = `${day}, ${time}`;
  // Append the end time when it's the same calendar day (a tidy "18:00–22:00").
  if (ev.endTs) {
    const end = new Date(ev.endTs * 1000);
    const sameDay =
      new Intl.DateTimeFormat(LOCALE, { dateStyle: "short", timeZone: tz }).format(start) ===
      new Intl.DateTimeFormat(LOCALE, { dateStyle: "short", timeZone: tz }).format(end);
    if (sameDay) {
      const endTime = new Intl.DateTimeFormat(LOCALE, {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: tz,
      }).format(end);
      line += `–${endTime}`;
    }
  }
  return line;
}

/**
 * Render an event as the HTML body of a Telegram post. Kept under the caption
 * limit so the same text works whether we attach the cover photo or not.
 */
export function formatEvent(ev: AppEvent): string {
  const lines: string[] = [];
  const title = ev.url
    ? `<a href="${escapeHtml(ev.url)}">${escapeHtml(ev.title)}</a>`
    : escapeHtml(ev.title);
  lines.push(`📅 <b>${title}</b>`);
  lines.push(`🕒 ${escapeHtml(formatWhen(ev))}`);

  const place = ev.location || ev.city;
  if (place) lines.push(`📍 ${escapeHtml(place)}`);

  if (ev.description) {
    // Trim the description so the whole post stays within a photo caption.
    const max = 400;
    const desc = ev.description.trim().replace(/\s+/g, " ");
    const clipped = desc.length > max ? `${desc.slice(0, max - 1)}…` : desc;
    lines.push("");
    lines.push(escapeHtml(clipped));
  }
  return lines.join("\n");
}

// ── Publisher (FbClient listener) ────────────────────────────────────────────

export interface TelegramPublisherOptions {
  /** Bot token ("<id>:<secret>"); defaults to config.TELEGRAM_BOT_TOKEN. */
  botToken?: string;
  /** Channel id (@username or -100… numeric); defaults to config.TELEGRAM_CHAT_ID. */
  chatId?: string;
}

/**
 * An {@link FbCrawlListener} that announces each new event to a Telegram
 * channel and records it so it's never posted twice. Wire it into any
 * {@link FbClient}:
 *
 * ```ts
 * const publisher = new TelegramPublisher({ botToken, chatId });
 * new FbClient({ groups, knownIds: publisher.knownIds, listener: publisher, frequency }).start();
 * ```
 *
 * Posts are serialized through an internal queue (Telegram rate-limits a
 * channel to a few messages a second) and are best-effort: a failed send is
 * logged and the event is left unrecorded, so the next crawl retries it.
 */
export class TelegramPublisher implements FbCrawlListener {
  private readonly botToken: string;
  private readonly chatId: string;
  /** Tail of the send queue — chains posts so they go out one at a time, in order. */
  private queue: Promise<void> = Promise.resolve();
  private posted = 0;

  constructor(opts: TelegramPublisherOptions = {}) {
    this.botToken = opts.botToken ?? config.TELEGRAM_BOT_TOKEN;
    this.chatId = opts.chatId ?? config.TELEGRAM_CHAT_ID;
  }

  /** Whether a usable bot token + chat id are configured. */
  get enabled(): boolean {
    return Boolean(this.botToken && this.chatId);
  }

  /**
   * Ids already announced — pass as an {@link FbClient}'s `knownIds` so it skips
   * re-fetching (and re-posting) events we've already sent. Bound so it can be
   * handed off as a bare callback.
   */
  knownIds = (): Set<string> => knownPublishedEventIds();

  /** FbClient calls this the instant it parses a new upcoming event. */
  onEvent = (ev: AppEvent): void => {
    if (!this.enabled) return;
    // Chain onto the queue so sends never overlap, and swallow errors per-event
    // (one bad post must not stall the rest or crash the crawl).
    this.queue = this.queue.then(() => this.publish(ev)).catch((err) => {
      console.error(`[telegram] failed to publish ${ev.fbid}:`, err);
    });
  };

  /** Resolve once every queued post has been sent (or failed). */
  async flush(): Promise<void> {
    await this.queue;
  }

  private async publish(ev: AppEvent): Promise<void> {
    const text = formatEvent(ev);
    try {
      if (ev.coverUrl) await sendPhoto(this.botToken, this.chatId, ev.coverUrl, text);
      else await sendMessage(this.botToken, this.chatId, text);
    } catch (err) {
      // A bad/expired cover URL is the usual sendPhoto failure — fall back to a
      // plain message so the event still gets announced.
      if (ev.coverUrl) {
        await sendMessage(this.botToken, this.chatId, text);
      } else {
        throw err;
      }
    }
    recordPublishedEvent(ev.fbid, Math.floor(Date.now() / 1000));
    this.posted++;
    console.log(`[telegram] posted "${ev.title}" (${this.posted} this run)`);
  }
}

// ── Convenience entry point ──────────────────────────────────────────────────

export interface WatchAndPublishOptions {
  /** Groups to watch — full FB urls, or {@link FbChannel} objects. */
  groups: Array<string | FbChannel>;
  /** Organizers to watch as well (optional). */
  organizers?: Array<string | FbChannel>;
  /** Channel id; defaults to config.TELEGRAM_CHAT_ID. */
  channelId?: string;
  /** Bot token; defaults to config.TELEGRAM_BOT_TOKEN. */
  botToken?: string;
  /** Cron schedule for the crawl; defaults to config.CRON_SCHEDULE. */
  frequency?: string;
  /** Crawl immediately on start in addition to the schedule (default true). */
  crawlNow?: boolean;
}

const toChannel = (c: string | FbChannel, type: FbChannel["type"]): FbChannel =>
  typeof c === "string" ? { url: c, type } : c;

/**
 * Watch a set of Facebook groups (and optional organizers) and publish their
 * new events to a Telegram channel via a bot.
 *
 * Builds an {@link FbClient} wired to a {@link TelegramPublisher}: the client
 * crawls the channels on `frequency`, skips events already posted, and the
 * publisher announces the rest to the channel. Returns the client and publisher
 * so the caller can stop the schedule or trigger an extra crawl.
 *
 * ```ts
 * watchAndPublish({
 *   groups: ["https://www.facebook.com/groups/pozwyd/"],
 *   channelId: "@my_events",
 *   botToken: "123456:ABC...",
 *   frequency: "0 *\/6 * * *",
 * });
 * ```
 */
export function watchAndPublish(opts: WatchAndPublishOptions): {
  client: FbClient;
  publisher: TelegramPublisher;
} {
  const publisher = new TelegramPublisher({
    botToken: opts.botToken,
    chatId: opts.channelId,
  });
  if (!publisher.enabled) {
    throw new Error(
      "watchAndPublish: a bot token and channel id are required " +
        "(pass botToken/channelId, or set TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID).",
    );
  }

  const groups = opts.groups.map((g) => toChannel(g, "group"));
  const organizers = (opts.organizers ?? []).map((o) => toChannel(o, "organizer"));

  const client = new FbClient({
    groups,
    organizers,
    listener: publisher,
    knownIds: publisher.knownIds,
    frequency: opts.frequency ?? config.CRON_SCHEDULE,
  });

  client.start();
  if (opts.crawlNow !== false) {
    void client.crawlOnce().catch((err) =>
      console.error("[telegram] initial crawl failed:", err),
    );
  }
  return { client, publisher };
}
