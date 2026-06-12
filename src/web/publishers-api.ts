import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BadRequest, normalizeUrl } from "./admin-api.js";
import { deriveLabel } from "./events-api.js";
import {
  listPublishers,
  getPublisher,
  insertPublisher,
  updatePublisher,
  deletePublisher,
  getSource,
  upcomingEventsForSources,
} from "../db.js";
import {
  botGetMe,
  botGetChat,
  botGetUpdates,
  backfillPublisher,
  isBackfilling,
  reloadPublishers,
  type ChatInfo,
} from "../telegram.js";

/** A publisher as the screen sees it: the stored row plus derived display bits. */
export interface PublisherView {
  id: string;
  label: string;
  chatId: string;
  botUsername: string | null;
  active: boolean;
  createdAt: number;
  backfilledAt: number | null;
  /** Whether its initial (or a re-run) backfill is in flight right now. */
  backfilling: boolean;
  /** Its watched sources, with friendly labels + type for display. */
  sources: Array<{ url: string; label: string; type: "group" | "organizer" }>;
  /** Count of upcoming events across its sources (what its calendar shows). */
  upcomingCount: number;
  /** Path of its own calendar subpage. */
  calendarUrl: string;
}

function toView(id: string): PublisherView {
  const p = getPublisher(id);
  if (!p) throw new BadRequest("Unknown publisher.");
  const nowTs = Math.floor(Date.now() / 1000);
  const sources = p.sources.map((url) => {
    const s = getSource(url);
    return {
      url,
      label: s?.label || deriveLabel(url),
      type: (s?.type ?? "group") as "group" | "organizer",
    };
  });
  return {
    id: p.id,
    label: p.label,
    chatId: p.chatId,
    botUsername: p.botUsername,
    active: p.active,
    createdAt: p.createdAt,
    backfilledAt: p.backfilledAt,
    backfilling: isBackfilling(p.id),
    sources,
    upcomingCount: upcomingEventsForSources(p.sources, nowTs).length,
    calendarUrl: `/c/${p.id}`,
  };
}

/** Every publisher for the screen's list. */
export function adminListPublishers(): PublisherView[] {
  return listPublishers().map((p) => toView(p.id));
}

// ── Bot + channel verification (back the screen's buttons) ────────────────────

const tokenSchema = z.object({ botToken: z.string().min(10) });

/** Translate a Telegram/network error into a 400 the screen can show. */
async function viaTelegram<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new BadRequest((err as Error)?.message ?? "Telegram request failed.");
  }
}

/** Validate a bot token, returning the bot's @username (getMe). */
export async function verifyBot(
  input: unknown,
): Promise<{ ok: true; username: string; id: number }> {
  const parsed = tokenSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("A bot token is required.");
  const me = await viaTelegram(() => botGetMe(parsed.data.botToken));
  return { ok: true, username: me.username, id: me.id };
}

/**
 * Channels/groups the bot has recently seen (getUpdates) — the "prod it to
 * refresh" list. Click after adding the bot to a channel and it appears here.
 */
export async function discoverChannels(
  input: unknown,
): Promise<{ channels: ChatInfo[] }> {
  const parsed = tokenSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("A bot token is required.");
  const channels = await viaTelegram(() => botGetUpdates(parsed.data.botToken));
  return { channels };
}

const verifyChatSchema = tokenSchema.extend({ chatId: z.string().min(1) });

/** Verify the bot can see a specific channel (getChat) — confirms a typed id. */
export async function verifyChat(input: unknown): Promise<{ chat: ChatInfo }> {
  const parsed = verifyChatSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("A bot token and channel are required.");
  const chat = await viaTelegram(() =>
    botGetChat(parsed.data.botToken, parsed.data.chatId),
  );
  return { chat };
}

// ── Create / manage publishers ────────────────────────────────────────────────

const createSchema = z.object({
  label: z.string().optional(),
  botToken: z.string().min(10),
  chatId: z.string().min(1),
  sources: z.array(z.string()).min(1, "Pick at least one group or organizer."),
});

/**
 * Create a publisher: verify the bot and that it can reach the channel, store
 * the route, refresh the live registry, and kick off the initial backfill of
 * existing future events in the background. Returns the new publisher's view.
 */
export async function createPublisher(
  input: unknown,
  nowTs: number,
): Promise<PublisherView> {
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequest(parsed.error.issues[0]?.message ?? "Invalid input.");
  }
  const { botToken, chatId } = parsed.data;

  // Sources must be ones we already track.
  const sources = parsed.data.sources.map(normalizeUrl);
  for (const url of sources) {
    if (!getSource(url)) throw new BadRequest(`Not a tracked source: ${url}`);
  }

  // Verify the bot, then that it can actually reach the channel — fail now with
  // a clear message rather than silently never posting.
  const me = await viaTelegram(() => botGetMe(botToken));
  const chat = await viaTelegram(() => botGetChat(botToken, chatId)).catch(() => {
    throw new BadRequest(
      "The bot can't see that channel. Add it to the channel as an admin, " +
        'then use "Find channels" to pick it.',
    );
  });

  const id = randomUUID();
  const label = parsed.data.label?.trim() || chat.title;
  insertPublisher({
    id,
    label,
    botToken,
    chatId,
    botUsername: me.username,
    sources,
    active: true,
    createdAt: nowTs,
  });
  reloadPublishers();
  // Backfill runs in the background — don't block the HTTP response on it.
  void backfillPublisher(id).catch((err) =>
    console.error(`[publishers] backfill of ${id} failed:`, err),
  );
  return toView(id);
}

const idSchema = z.object({ id: z.string().min(1) });

/** Delete a publisher (its already-posted links are kept). */
export function removePublisher(input: unknown): { removed: boolean } {
  const parsed = idSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const removed = deletePublisher(parsed.data.id);
  if (removed) reloadPublishers();
  return { removed };
}

const toggleSchema = idSchema.extend({ active: z.boolean() });

/** Pause or resume a publisher (stops/starts posting new events). */
export function togglePublisher(input: unknown): PublisherView {
  const parsed = toggleSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  const updated = updatePublisher(parsed.data.id, { active: parsed.data.active });
  if (!updated) throw new BadRequest("Unknown publisher.");
  reloadPublishers();
  return toView(parsed.data.id);
}

const editSchema = idSchema.extend({
  label: z.string().optional(),
  sources: z.array(z.string()).min(1, "Pick at least one group or organizer.").optional(),
});

/**
 * Edit a publisher's label and/or its watched source set (the bot + channel are
 * fixed — delete and recreate to change those). Refreshes the live registry so
 * routing reflects the new sources immediately; when sources are added, kicks a
 * backfill so the newly-covered groups' future events are sent too (already-sent
 * events are skipped, so removing then re-adding a source never re-spams).
 */
export function editPublisher(input: unknown): PublisherView {
  const parsed = editSchema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequest(parsed.error.issues[0]?.message ?? "Invalid input.");
  }
  const current = getPublisher(parsed.data.id);
  if (!current) throw new BadRequest("Unknown publisher.");

  const patch: { label?: string; sources?: string[] } = {};
  if (parsed.data.label !== undefined) patch.label = parsed.data.label.trim() || current.label;

  let added: string[] = [];
  if (parsed.data.sources !== undefined) {
    const sources = parsed.data.sources.map(normalizeUrl);
    for (const url of sources) {
      if (!getSource(url)) throw new BadRequest(`Not a tracked source: ${url}`);
    }
    patch.sources = sources;
    added = sources.filter((s) => !current.sources.includes(s));
  }

  updatePublisher(parsed.data.id, patch);
  reloadPublishers();
  // Newly-added sources may bring future events we haven't posted — send them.
  if (added.length > 0 && !isBackfilling(parsed.data.id)) {
    void backfillPublisher(parsed.data.id).catch((err) =>
      console.error(`[publishers] backfill of ${parsed.data.id} failed:`, err),
    );
  }
  return toView(parsed.data.id);
}

/** Re-run a publisher's backfill (sends any future events it hasn't posted). */
export function resendBackfill(input: unknown): { started: boolean } {
  const parsed = idSchema.safeParse(input);
  if (!parsed.success) throw new BadRequest("Invalid input.");
  if (!getPublisher(parsed.data.id)) throw new BadRequest("Unknown publisher.");
  if (isBackfilling(parsed.data.id)) return { started: false };
  void backfillPublisher(parsed.data.id).catch((err) =>
    console.error(`[publishers] backfill of ${parsed.data.id} failed:`, err),
  );
  return { started: true };
}
