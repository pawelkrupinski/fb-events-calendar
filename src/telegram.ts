import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ROOT } from "./config.js";
import type { AppEvent } from "./models.js";
import { isLinkPublished, recordPublishedLink } from "./db.js";

/**
 * Publish new event links to Telegram channels.
 *
 * Each {@link TelegramPublisher} is a listener configured with a set of groups
 * and organizers, a channel, and a bot: when the app fetches a new event, the
 * publisher posts its link to the channel — but only if the event came from one
 * of its watched sources. Several can run at once (e.g. music groups → one
 * channel, sports organizers → another), each filtering and deduping on its own.
 *
 * Routes are declared in `telegram-publishers.json` at the repo root (see
 * `telegram-publishers.example.json`); {@link publishNewEvent} fans a freshly
 * fetched event out to every matching publisher. The scraper calls it for each
 * new event it stores — see `scraper/run.ts`.
 */

// ── Bot API ──────────────────────────────────────────────────────────────────

const API_BASE = "https://api.telegram.org";

interface TelegramResponse {
  ok: boolean;
  description?: string;
}

/** Post a plain-text message (Telegram renders a link preview for any URL). */
export async function sendMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<void> {
  const res = await fetch(`${API_BASE}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
    // Bound the call so a hung request can't stall a crawl that flushes posts.
    signal: AbortSignal.timeout(15000),
  });
  const json = (await res.json().catch(() => ({}))) as TelegramResponse;
  if (!json.ok) {
    throw new Error(
      `Telegram sendMessage failed (${res.status}): ${json.description ?? "unknown error"}`,
    );
  }
}

// ── Publisher ──────────────────────────────────────────────────────────────────

export interface PublisherConfig {
  /** Human label for logs (e.g. "Music"). */
  label?: string;
  /** Bot token "<id>:<secret>" (already resolved — see {@link loadPublishers}). */
  botToken: string;
  /** Channel id: @username or numeric (e.g. -1001234567890). */
  chatId: string;
  /** Group urls whose events this route publishes. */
  groups?: string[];
  /** Organizer urls whose events this route publishes. */
  organizers?: string[];
}

/** Normalize a source url for matching (drop trailing slashes, lowercase). */
const normalizeSource = (url: string): string =>
  url.trim().replace(/\/+$/, "").toLowerCase();

/** The event's canonical link — its url, or one built from the fbid. */
const eventLink = (ev: AppEvent): string =>
  ev.url ?? `https://www.facebook.com/events/${ev.fbid}/`;

/**
 * A single route: publishes new events from its watched groups + organizers to
 * one Telegram channel. Posts are serialized through an internal queue (Telegram
 * rate-limits a channel) and best-effort — a failed send is logged and left
 * unrecorded, so the next crawl that re-surfaces the event retries it.
 */
export class TelegramPublisher {
  readonly label: string;
  private readonly botToken: string;
  private readonly chatId: string;
  /** Watched source urls (groups ∪ organizers), normalized for matching. */
  private readonly sources: Set<string>;
  private queue: Promise<void> = Promise.resolve();
  private posted = 0;

  constructor(cfg: PublisherConfig) {
    this.label = cfg.label ?? cfg.chatId;
    this.botToken = cfg.botToken;
    this.chatId = cfg.chatId;
    this.sources = new Set(
      [...(cfg.groups ?? []), ...(cfg.organizers ?? [])].map(normalizeSource),
    );
  }

  /** Whether this route is usable (has a bot token, a channel, and sources). */
  get enabled(): boolean {
    return Boolean(this.botToken && this.chatId && this.sources.size > 0);
  }

  /** Whether `ev` came from one of this route's watched sources. */
  matches(ev: AppEvent): boolean {
    return this.sources.has(normalizeSource(ev.source));
  }

  /** Offer a freshly-fetched event; published only if enabled and it matches. */
  onEvent = (ev: AppEvent): void => {
    if (!this.enabled || !this.matches(ev)) return;
    // Chain onto the queue so sends never overlap, and isolate failures per
    // event (one bad post must not stall the rest or crash the crawl).
    this.queue = this.queue.then(() => this.publish(ev)).catch((err) => {
      console.error(`[telegram:${this.label}] failed to publish ${ev.fbid}:`, err);
    });
  };

  /** Resolve once every queued post for this route has been sent (or failed). */
  async flush(): Promise<void> {
    await this.queue;
  }

  private async publish(ev: AppEvent): Promise<void> {
    if (isLinkPublished(this.chatId, ev.fbid)) return; // already announced here
    await sendMessage(this.botToken, this.chatId, `${ev.title}\n${eventLink(ev)}`);
    recordPublishedLink(this.chatId, ev.fbid, Math.floor(Date.now() / 1000));
    this.posted++;
    console.log(`[telegram:${this.label}] posted "${ev.title}" (${this.posted} this run)`);
  }
}

// ── Config + registry ────────────────────────────────────────────────────────

const ROUTE_FILE = "telegram-publishers.json";

const routeFileSchema = z
  .object({
    publishers: z
      .array(
        z.object({
          label: z.string().optional(),
          // A literal token, or "env:NAME" to read it from the environment so
          // secrets stay out of the committed config.
          botToken: z.string(),
          chatId: z.string(),
          groups: z.array(z.string()).default([]),
          organizers: z.array(z.string()).default([]),
        }),
      )
      .default([]),
  })
  .default({ publishers: [] });

const resolveToken = (token: string): string =>
  token.startsWith("env:") ? (process.env[token.slice(4)] ?? "") : token;

/**
 * Build the configured publishers from `telegram-publishers.json`. Missing file
 * → no publishers (publishing is simply off). `env:NAME` bot tokens are resolved
 * against the environment, and entries left without a usable token/channel are
 * dropped with a warning rather than silently swallowing events.
 */
export function loadPublishers(): TelegramPublisher[] {
  const path = resolve(ROOT, ROUTE_FILE);
  if (!existsSync(path)) return [];
  const parsed = routeFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const publishers: TelegramPublisher[] = [];
  for (const entry of parsed.publishers) {
    const pub = new TelegramPublisher({ ...entry, botToken: resolveToken(entry.botToken) });
    if (!pub.enabled) {
      console.warn(
        `[telegram] publisher "${pub.label}" is missing a bot token, channel, ` +
          "or sources — skipping it.",
      );
      continue;
    }
    publishers.push(pub);
  }
  return publishers;
}

// Loaded once and cached — the route file is read at startup, not per event.
let registry: TelegramPublisher[] | null = null;

/** The active publishers (lazy-loaded from the route file, then cached). */
export function publishers(): TelegramPublisher[] {
  if (registry === null) {
    registry = loadPublishers();
    if (registry.length)
      console.log(`[telegram] ${registry.length} publisher(s) configured`);
  }
  return registry;
}

/** Replace the cached registry — for tests, or after editing the route file. */
export function setPublishers(list: TelegramPublisher[]): void {
  registry = list;
}

/** Fan a freshly-fetched event out to every matching publisher. */
export function publishNewEvent(ev: AppEvent): void {
  for (const p of publishers()) p.onEvent(ev);
}

/** Wait for every publisher's queued posts to drain (best-effort). */
export async function flushPublishers(): Promise<void> {
  await Promise.all(publishers().map((p) => p.flush()));
}
