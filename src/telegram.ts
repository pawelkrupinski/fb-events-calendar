import type { AppEvent, Publisher } from "./models.js";
import {
  recordPublishedLink,
  deletePublishedLink,
  listPublishers,
  getPublisher,
  updatePublisher,
  upcomingEventsForSources,
} from "./db.js";

/**
 * Publish new event links to Telegram channels.
 *
 * A {@link Publisher} (configured on the publishers screen, stored in the DB)
 * is a channel that receives new event links from a chosen set of watched
 * groups/organizers, posted via its own bot. {@link TelegramPublisher} is the
 * runtime listener for one such channel: when the app fetches a new event, it
 * posts the link — but only if the event came from one of the channel's
 * sources, and only once per channel.
 *
 * {@link publishNewEvent} fans a freshly-fetched event out to every active
 * publisher (the scraper calls it for each new event — see `scraper/run.ts`).
 * {@link backfillPublisher} seeds a new channel with the future events we
 * already have. {@link botGetMe} / {@link botGetUpdates} / {@link botGetChat}
 * back the screen's bot + channel verification.
 */

const API_BASE = "https://api.telegram.org";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pause between consecutive posts to one channel — stays under Telegram's
 *  ~20-messages-per-minute channel limit, which matters most during backfill.
 *  Overridable via TELEGRAM_POST_GAP_MS (tests set 0 to avoid the wait). */
const POST_GAP_MS = Number(process.env.TELEGRAM_POST_GAP_MS ?? 3500);

// ── Bot API ──────────────────────────────────────────────────────────────────

interface TelegramResponse<T = unknown> {
  ok: boolean;
  result?: T;
  description?: string;
  /** Extra hints Telegram returns on errors (e.g. migrate_to_chat_id, retry_after). */
  parameters?: { migrate_to_chat_id?: number; retry_after?: number };
}

/** A non-ok Bot API reply, carrying Telegram's error `parameters`. */
export class TelegramError extends Error {
  constructor(
    message: string,
    readonly parameters?: TelegramResponse["parameters"],
  ) {
    super(message);
    this.name = "TelegramError";
  }
  /** The supergroup id a basic group was upgraded to, if that's why we failed. */
  get migrateToChatId(): string | null {
    const id = this.parameters?.migrate_to_chat_id;
    return id != null ? String(id) : null;
  }
}

/** Call a Bot API method; returns its `result`, or throws on a non-ok reply. */
async function callBot<T>(
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${API_BASE}/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    // Bound the call so a hung request can't stall a crawl or a backfill.
    signal: AbortSignal.timeout(15000),
  });
  const json = (await res.json().catch(() => ({}))) as TelegramResponse<T>;
  if (!json.ok) {
    throw new TelegramError(
      `Telegram ${method} failed (${res.status}): ${json.description ?? "unknown error"}`,
      json.parameters,
    );
  }
  return json.result as T;
}

/** Post a plain-text message (Telegram renders a link preview for any URL). */
export async function sendMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<void> {
  await callBot(botToken, "sendMessage", { chat_id: chatId, text });
}

/**
 * Send to a channel, transparently following a group→supergroup upgrade: when
 * Telegram rejects the old id with `migrate_to_chat_id`, retry on the new id and
 * return whichever id actually delivered, so the caller can persist it. Other
 * errors propagate.
 */
export async function sendMessageFollowingMigration(
  botToken: string,
  chatId: string,
  text: string,
): Promise<string> {
  try {
    await sendMessage(botToken, chatId, text);
    return chatId;
  } catch (err) {
    if (err instanceof TelegramError && err.migrateToChatId) {
      const next = err.migrateToChatId;
      await sendMessage(botToken, next, text);
      return next;
    }
    throw err;
  }
}

export interface BotInfo {
  id: number;
  username: string;
  firstName: string;
}

/** Validate a bot token and return the bot's identity (getMe). */
export async function botGetMe(botToken: string): Promise<BotInfo> {
  const me = await callBot<{ id: number; username: string; first_name: string }>(
    botToken,
    "getMe",
  );
  return { id: me.id, username: me.username, firstName: me.first_name };
}

export interface ChatInfo {
  id: string;
  title: string;
  type: string;
  username: string | null;
}

const CHAT_TYPES = new Set(["channel", "supergroup", "group"]);

const toChatInfo = (c: {
  id: number | string;
  title?: string;
  type: string;
  username?: string;
}): ChatInfo => ({
  id: String(c.id),
  title: c.title ?? (c.username ? `@${c.username}` : String(c.id)),
  type: c.type,
  username: c.username ?? null,
});

/** Look up one chat the bot can see (getChat) — verifies a typed-in channel. */
export async function botGetChat(botToken: string, chatId: string): Promise<ChatInfo> {
  const chat = await callBot<{
    id: number;
    title?: string;
    type: string;
    username?: string;
  }>(botToken, "getChat", { chat_id: chatId });
  return toChatInfo(chat);
}

/**
 * Discover channels/groups the bot has recently seen activity in (getUpdates):
 * the channels it was just added to or where a message was posted. This is how
 * the screen "prods the bot to refresh" the list of channels it knows of —
 * click after adding the bot to a channel and it shows up here. Only updates
 * from the last ~24h are retained by Telegram.
 */
export async function botGetUpdates(botToken: string): Promise<ChatInfo[]> {
  const updates = await callBot<
    Array<{
      message?: { chat: { id: number; title?: string; type: string; username?: string } };
      channel_post?: { chat: { id: number; title?: string; type: string; username?: string } };
      edited_channel_post?: { chat: { id: number; title?: string; type: string; username?: string } };
      my_chat_member?: { chat: { id: number; title?: string; type: string; username?: string } };
    }>
  >(botToken, "getUpdates", { timeout: 0 });
  const byId = new Map<string, ChatInfo>();
  for (const u of updates) {
    for (const src of [u.channel_post, u.edited_channel_post, u.my_chat_member, u.message]) {
      const chat = src?.chat;
      if (chat && CHAT_TYPES.has(chat.type)) {
        const info = toChatInfo(chat);
        byId.set(info.id, info);
      }
    }
  }
  return [...byId.values()];
}

// ── Publisher (runtime listener) ─────────────────────────────────────────────

export interface TelegramPublisherInit {
  id?: string;
  label?: string;
  botToken: string;
  chatId: string;
  /** Watched source urls. `groups`/`organizers` are merged in for convenience. */
  sources?: string[];
  groups?: string[];
  organizers?: string[];
}

/** Normalize a source url for matching (drop trailing slashes, lowercase). */
const normalizeSource = (url: string): string =>
  url.trim().replace(/\/+$/, "").toLowerCase();

/** The event's canonical link — its url, or one built from the fbid. */
const eventLink = (ev: AppEvent): string =>
  ev.url ?? `https://www.facebook.com/events/${ev.fbid}/`;

/** The text posted for an event: title then link (Telegram previews the link). */
export const eventMessage = (ev: AppEvent): string => `${ev.title}\n${eventLink(ev)}`;

/**
 * Runtime listener for one channel: publishes new events from its watched
 * groups + organizers. Posts are serialized through an internal queue (Telegram
 * rate-limits a channel) and best-effort — a failed send is logged and left
 * unrecorded, so the next crawl that re-surfaces the event retries it.
 */
export class TelegramPublisher {
  readonly id: string | undefined;
  readonly label: string;
  private readonly botToken: string;
  /** Mutable: may change if the channel migrates group→supergroup. */
  private chatId: string;
  /** Watched source urls (groups ∪ organizers), normalized for matching. */
  private readonly sources: Set<string>;
  private queue: Promise<void> = Promise.resolve();
  private posted = 0;

  constructor(init: TelegramPublisherInit) {
    this.id = init.id;
    this.label = init.label ?? init.chatId;
    this.botToken = init.botToken;
    this.chatId = init.chatId;
    this.sources = new Set(
      [...(init.sources ?? []), ...(init.groups ?? []), ...(init.organizers ?? [])].map(
        normalizeSource,
      ),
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
    this.queue = this.queue.then(() => this.publish(ev)).catch((err) => {
      console.error(`[telegram:${this.label}] failed to publish ${ev.fbid}:`, err);
    });
  };

  /** Resolve once every queued post for this route has been sent (or failed). */
  async flush(): Promise<void> {
    await this.queue;
  }

  private async publish(ev: AppEvent): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const claimChat = this.chatId;
    // Atomically claim (channel, event) BEFORE sending, so a concurrent crawl or
    // backfill posting to the same channel can't also send it. If the claim
    // already exists, someone has (or is) sending it — skip. Released on failure.
    if (!recordPublishedLink(claimChat, ev.fbid, now)) return;
    try {
      const used = await sendMessageFollowingMigration(this.botToken, claimChat, eventMessage(ev));
      if (used !== claimChat) {
        this.migrateTo(used);
        recordPublishedLink(used, ev.fbid, now); // also under the new id
      }
    } catch (err) {
      deletePublishedLink(claimChat, ev.fbid); // release so a later run retries
      throw err;
    }
    this.posted++;
    console.log(`[telegram:${this.label}] posted "${ev.title}" (${this.posted} this run)`);
    await sleep(POST_GAP_MS);
  }

  /** Persist a group→supergroup id change so future sends use the new id. */
  private migrateTo(newChatId: string): void {
    console.log(`[telegram:${this.label}] channel migrated → ${newChatId}`);
    this.chatId = newChatId;
    if (this.id) {
      updatePublisher(this.id, { chatId: newChatId });
      reloadPublishers(); // rebuild the registry so other entries pick it up too
    }
  }
}

// ── Registry (active publishers) ─────────────────────────────────────────────

const publisherFor = (p: Publisher): TelegramPublisher =>
  new TelegramPublisher({
    id: p.id,
    label: p.label,
    botToken: p.botToken,
    chatId: p.chatId,
    sources: p.sources,
  });

/** Build runtime publishers from the active DB rows. */
export function loadPublishers(): TelegramPublisher[] {
  return listPublishers()
    .filter((p) => p.active)
    .map(publisherFor)
    .filter((p) => p.enabled);
}

// Loaded once and cached; reloadPublishers() rebuilds it after a config change.
let registry: TelegramPublisher[] | null = null;

/** The active publishers (lazy-loaded from the DB, then cached). */
export function publishers(): TelegramPublisher[] {
  if (registry === null) registry = loadPublishers();
  return registry;
}

/** Rebuild the cached registry — call after creating/editing/deleting a publisher. */
export function reloadPublishers(): void {
  registry = loadPublishers();
}

/** Replace the cached registry — for tests. */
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

// ── Backfill (seed a new channel with existing future events) ────────────────

/** Collapse recurring/cross-posted twins (same title+start) to one, lowest fbid. */
function dedupeOccurrences(events: AppEvent[]): AppEvent[] {
  const byKey = new Map<string, AppEvent>();
  for (const e of events) {
    const key = `${e.title} ${e.startTs}`;
    const kept = byKey.get(key);
    if (!kept || e.fbid < kept.fbid) byKey.set(key, e);
  }
  return [...byKey.values()];
}

/** Publisher ids with a backfill in flight, for status + re-entrancy guard. */
const backfilling = new Set<string>();

export function isBackfilling(id: string): boolean {
  return backfilling.has(id);
}

/**
 * Send every future event we already have for a publisher's sources to its
 * channel, then mark it backfilled. Skips events already posted there, paces
 * sends, and is best-effort per event. Runs at most once per publisher at a
 * time; returns counts. Safe to call again later to send anything missed.
 */
export async function backfillPublisher(
  id: string,
): Promise<{ posted: number; skipped: number; failed: number }> {
  if (backfilling.has(id)) return { posted: 0, skipped: 0, failed: 0 };
  backfilling.add(id);
  let posted = 0;
  let skipped = 0;
  let failed = 0;
  try {
    const pub = getPublisher(id);
    if (!pub) throw new Error(`unknown publisher ${id}`);
    let chatId = pub.chatId; // may change if the channel migrates mid-backfill
    const nowTs = Math.floor(Date.now() / 1000);
    const events = dedupeOccurrences(upcomingEventsForSources(pub.sources, nowTs));
    console.log(
      `[telegram:${pub.label}] backfilling ${events.length} future event(s)…`,
    );
    for (const ev of events) {
      const now = Math.floor(Date.now() / 1000);
      const claimChat = chatId;
      // Claim before sending (see publish()) so a concurrent crawl/live-post to
      // this same channel can't double-send during the backfill.
      if (!recordPublishedLink(claimChat, ev.fbid, now)) {
        skipped++;
        continue;
      }
      try {
        const used = await sendMessageFollowingMigration(pub.botToken, claimChat, eventMessage(ev));
        if (used !== claimChat) {
          console.log(`[telegram:${pub.label}] channel migrated → ${used}`);
          chatId = used;
          updatePublisher(id, { chatId });
          reloadPublishers();
          recordPublishedLink(used, ev.fbid, now); // also under the new id
        }
        posted++;
        await sleep(POST_GAP_MS);
      } catch (err) {
        deletePublishedLink(claimChat, ev.fbid); // release so a re-run retries
        failed++;
        console.error(`[telegram:${pub.label}] backfill failed for ${ev.fbid}:`, err);
      }
    }
    updatePublisher(id, { backfilledAt: Math.floor(Date.now() / 1000) });
    console.log(
      `[telegram:${pub.label}] backfill done — ${posted} posted, ${skipped} already there, ${failed} failed`,
    );
  } finally {
    backfilling.delete(id);
  }
  return { posted, skipped, failed };
}
