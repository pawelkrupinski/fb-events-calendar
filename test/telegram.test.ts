import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB, set before importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-telegram-"));
process.env.DB_PATH = join(tmp, "test.db");
process.env.TELEGRAM_POST_GAP_MS = "0"; // don't pace posts in tests

const {
  migrate,
  isLinkPublished,
  recordPublishedLink,
  closeDb,
  getDb,
  upsertSource,
  upsertEvents,
  insertPublisher,
  getPublisher,
  listPublishers,
  updatePublisher,
  deletePublisher,
  upcomingEventsForSources,
} = await import("../src/db.js");
const {
  TelegramPublisher,
  publishNewEvent,
  setPublishers,
  flushPublishers,
  backfillPublisher,
} = await import("../src/telegram.js");
const { createPublisher, editPublisher, verifyBot, adminListPublishers } =
  await import("../src/web/publishers-api.js");
const { BadRequest } = await import("../src/web/admin-api.js");

const GROUP_A = "https://www.facebook.com/groups/aaa/";
const ORG_B = "https://www.facebook.com/org_bbb/";
const GROUP_C = "https://www.facebook.com/groups/ccc/";

function ev(overrides: Partial<AppEvent>): AppEvent {
  const fbid = overrides.fbid ?? "1001";
  return {
    fbid,
    title: "Jam session",
    startTs: 1_812_564_000,
    endTs: 1_812_571_200,
    timezone: "Europe/Warsaw",
    location: "Klub Dragon, Poznań",
    city: "Poznań",
    description: null,
    url: `https://www.facebook.com/events/${fbid}/`,
    coverUrl: null,
    source: GROUP_A,
    sourceType: "group",
    attendees: null,
    scrapedAt: 1,
    tags: [],
    organizers: [],
    ...overrides,
  };
}

// A fresh Response per call — a Response body can only be read once, so a single
// shared instance would fail .json() on the second send.
const okFetch = () =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

// Route Bot API calls by method (last path segment) to canned responses.
const mockBot = (byMethod: Record<string, unknown>) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const method = String(url).split("/").pop() ?? "";
    const payload = byMethod[method] ?? { ok: true };
    return new Response(JSON.stringify(payload), { status: 200 });
  });

beforeAll(() => migrate());
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  getDb().exec(
    "DELETE FROM published_links; DELETE FROM publishers; " +
      "DELETE FROM events; DELETE FROM event_tags; DELETE FROM sources;",
  );
  setPublishers([]); // reset the registry between tests
  vi.restoreAllMocks();
});

describe("TelegramPublisher.matches", () => {
  it("matches events from its groups and organizers, ignoring trailing slash / case", () => {
    const pub = new TelegramPublisher({
      botToken: "t",
      chatId: "@c",
      groups: [GROUP_A],
      organizers: [ORG_B],
    });
    expect(pub.matches(ev({ source: GROUP_A }))).toBe(true);
    expect(pub.matches(ev({ source: ORG_B.toUpperCase() }))).toBe(true); // case-insensitive
    expect(pub.matches(ev({ source: GROUP_A.replace(/\/$/, "") }))).toBe(true); // no slash
    expect(pub.matches(ev({ source: GROUP_C }))).toBe(false);
  });

  it("is disabled without a token, channel, or any sources", () => {
    expect(new TelegramPublisher({ botToken: "", chatId: "@c", groups: [GROUP_A] }).enabled).toBe(false);
    expect(new TelegramPublisher({ botToken: "t", chatId: "", groups: [GROUP_A] }).enabled).toBe(false);
    expect(new TelegramPublisher({ botToken: "t", chatId: "@c", groups: [] }).enabled).toBe(false);
    expect(new TelegramPublisher({ botToken: "t", chatId: "@c", groups: [GROUP_A] }).enabled).toBe(true);
  });
});

describe("TelegramPublisher.onEvent", () => {
  it("posts the title + link for a matching event and records it per-channel", async () => {
    const fetchMock = okFetch();
    const pub = new TelegramPublisher({
      botToken: "BOT123",
      chatId: "@chan",
      groups: [GROUP_A],
    });

    pub.onEvent(ev({ fbid: "2001", source: GROUP_A }));
    await pub.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.telegram.org/botBOT123/sendMessage");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.chat_id).toBe("@chan");
    expect(body.text).toBe("Jam session\nhttps://www.facebook.com/events/2001/");
    expect(isLinkPublished("@chan", "2001")).toBe(true);
  });

  it("ignores events from sources it doesn't watch", async () => {
    const fetchMock = okFetch();
    const pub = new TelegramPublisher({ botToken: "t", chatId: "@chan", groups: [GROUP_A] });
    pub.onEvent(ev({ fbid: "2002", source: GROUP_C }));
    await pub.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not re-post an event already published to that channel", async () => {
    const fetchMock = okFetch();
    const pub = new TelegramPublisher({ botToken: "t", chatId: "@chan", groups: [GROUP_A] });

    pub.onEvent(ev({ fbid: "2003", source: GROUP_A }));
    await pub.flush();
    pub.onEvent(ev({ fbid: "2003", source: GROUP_A })); // same event again
    await pub.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips an event already claimed by a concurrent backfill/crawl (no double-send)", async () => {
    const fetchMock = okFetch();
    // A concurrent sender already claimed this (channel, event).
    recordPublishedLink("@chan", "9001", Math.floor(Date.now() / 1000));
    const pub = new TelegramPublisher({ botToken: "t", chatId: "@chan", groups: [GROUP_A] });
    pub.onEvent(ev({ fbid: "9001", source: GROUP_A }));
    await pub.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves the event unrecorded (so it retries) when the send fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "chat not found" }), { status: 400 }),
    );
    const pub = new TelegramPublisher({ botToken: "t", chatId: "@chan", groups: [GROUP_A] });
    pub.onEvent(ev({ fbid: "2004", source: GROUP_A }));
    await pub.flush();
    expect(isLinkPublished("@chan", "2004")).toBe(false);
  });
});

describe("publishNewEvent (fan-out)", () => {
  it("routes each event only to the publishers whose sources match", async () => {
    const fetchMock = okFetch();
    setPublishers([
      new TelegramPublisher({ label: "A", botToken: "t", chatId: "@chanA", groups: [GROUP_A] }),
      new TelegramPublisher({ label: "B", botToken: "t", chatId: "@chanB", organizers: [ORG_B] }),
    ]);

    publishNewEvent(ev({ fbid: "3001", source: GROUP_A }));
    publishNewEvent(ev({ fbid: "3002", source: ORG_B }));
    publishNewEvent(ev({ fbid: "3003", source: GROUP_C })); // matches neither
    await flushPublishers();

    const posted = fetchMock.mock.calls.map((c) => {
      const b = JSON.parse((c[1] as RequestInit).body as string);
      return `${b.chat_id}:${b.text.split("\n")[1].match(/events\/(\d+)/)![1]}`;
    });
    expect(posted.sort()).toEqual(["@chanA:3001", "@chanB:3002"]);
    expect(isLinkPublished("@chanA", "3001")).toBe(true);
    expect(isLinkPublished("@chanB", "3002")).toBe(true);
  });

  it("delivers a cross-posted event to every channel that watches its source", async () => {
    const fetchMock = okFetch();
    setPublishers([
      new TelegramPublisher({ label: "A", botToken: "t", chatId: "@chanA", groups: [GROUP_A] }),
      new TelegramPublisher({ label: "A2", botToken: "t", chatId: "@chanA2", groups: [GROUP_A] }),
    ]);
    publishNewEvent(ev({ fbid: "3004", source: GROUP_A }));
    await flushPublishers();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isLinkPublished("@chanA", "3004")).toBe(true);
    expect(isLinkPublished("@chanA2", "3004")).toBe(true);
  });
});

describe("upcomingEventsForSources", () => {
  it("returns only future events from the given sources", () => {
    const now = 1_800_000_000;
    upsertEvents([
      ev({ fbid: "f1", title: "Future A", source: GROUP_A, startTs: now + 3600, endTs: now + 7200 }),
      ev({ fbid: "p1", title: "Past A", source: GROUP_A, startTs: now - 7200, endTs: now - 3600 }),
      ev({ fbid: "f2", title: "Future C", source: GROUP_C, startTs: now + 3600, endTs: now + 7200 }),
    ]);
    expect(upcomingEventsForSources([GROUP_A], now).map((e) => e.fbid)).toEqual(["f1"]);
    expect(upcomingEventsForSources([GROUP_A, GROUP_C], now).map((e) => e.fbid).sort()).toEqual(
      ["f1", "f2"],
    );
    expect(upcomingEventsForSources([], now)).toEqual([]);
  });
});

describe("DB publishers CRUD", () => {
  it("inserts, reads, updates and deletes", () => {
    const now = 1_800_000_000;
    insertPublisher({
      id: "P1", label: "L", botToken: "t", chatId: "@c", botUsername: "b",
      sources: [GROUP_A], active: true, createdAt: now,
    });
    expect(getPublisher("P1")?.sources).toEqual([GROUP_A]);
    expect(getPublisher("P1")?.backfilledAt).toBeNull();
    expect(listPublishers().length).toBe(1);

    updatePublisher("P1", { active: false, backfilledAt: now });
    expect(getPublisher("P1")?.active).toBe(false);
    expect(getPublisher("P1")?.backfilledAt).toBe(now);

    expect(deletePublisher("P1")).toBe(true);
    expect(getPublisher("P1")).toBeNull();
  });
});

describe("backfillPublisher", () => {
  it("posts future events, records + marks them, and skips on re-run", async () => {
    const fetchMock = okFetch();
    const now = Math.floor(Date.now() / 1000);
    upsertSource(GROUP_A, { type: "group" }, now);
    upsertEvents([
      ev({ fbid: "b1", title: "E1", source: GROUP_A, startTs: now + 3600, endTs: now + 7200 }),
      ev({ fbid: "b2", title: "E2", source: GROUP_A, startTs: now + 3600, endTs: now + 7200 }),
      ev({ fbid: "old", title: "Past", source: GROUP_A, startTs: now - 7200, endTs: now - 3600 }),
    ]);
    insertPublisher({
      id: "P1", label: "L", botToken: "t", chatId: "@c", botUsername: "b",
      sources: [GROUP_A], active: true, createdAt: now,
    });

    const r = await backfillPublisher("P1");
    expect(r.posted).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isLinkPublished("@c", "b1")).toBe(true);
    expect(isLinkPublished("@c", "old")).toBe(false); // past — not sent
    expect(getPublisher("P1")?.backfilledAt).not.toBeNull();

    const r2 = await backfillPublisher("P1");
    expect(r2.posted).toBe(0);
    expect(r2.skipped).toBe(2);
  });

  it("follows a group→supergroup migration and persists the new chat id", async () => {
    const now = Math.floor(Date.now() / 1000);
    upsertSource(GROUP_A, { type: "group" }, now);
    upsertEvents([
      ev({ fbid: "m1", title: "M1", source: GROUP_A, startTs: now + 3600, endTs: now + 7200 }),
    ]);
    insertPublisher({
      id: "PM", label: "L", botToken: "t", chatId: "-111", botUsername: "b",
      sources: [GROUP_A], active: true, createdAt: now,
    });
    // The old id is rejected with migrate_to_chat_id; the new id accepts.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      if (String(body.chat_id) === "-111") {
        return new Response(
          JSON.stringify({
            ok: false,
            description: "group chat was upgraded to a supergroup chat",
            parameters: { migrate_to_chat_id: -1001999 },
          }),
          { status: 400 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const r = await backfillPublisher("PM");
    expect(r.posted).toBe(1);
    expect(getPublisher("PM")?.chatId).toBe("-1001999"); // persisted
    expect(isLinkPublished("-1001999", "m1")).toBe(true);
  });
});

describe("publishers-api", () => {
  it("verifyBot maps a Telegram error to BadRequest", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 }),
    );
    await expect(verifyBot({ botToken: "bad-token" })).rejects.toBeInstanceOf(BadRequest);
  });

  it("createPublisher verifies bot+chat, stores it, and routes new events to it", async () => {
    const now = Math.floor(Date.now() / 1000);
    upsertSource(GROUP_A, { type: "group" }, now);
    const fetchMock = mockBot({
      getMe: { ok: true, result: { id: 1, username: "mybot", first_name: "Bot" } },
      getChat: { ok: true, result: { id: -100, title: "My Channel", type: "channel" } },
      sendMessage: { ok: true },
    });

    const view = await createPublisher(
      { botToken: "123456:ABCDEF-token", chatId: "-100", sources: [GROUP_A] },
      now,
    );
    expect(view.label).toBe("My Channel"); // defaulted to the channel title
    expect(view.botUsername).toBe("mybot");
    expect(adminListPublishers().length).toBe(1);

    // The live registry now includes it — a new GROUP_A event gets posted.
    publishNewEvent(ev({ fbid: "n1", source: GROUP_A }));
    await flushPublishers();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/sendMessage"))).toBe(true);
  });

  it("editPublisher updates label + sources and re-routes new events", async () => {
    const fetchMock = okFetch();
    const now = Math.floor(Date.now() / 1000);
    upsertSource(GROUP_A, { type: "group" }, now);
    upsertSource(GROUP_C, { type: "group" }, now);
    insertPublisher({
      id: "P1", label: "Old", botToken: "t", chatId: "@c", botUsername: "b",
      sources: [GROUP_A], active: true, createdAt: now,
    });

    const view = editPublisher({ id: "P1", label: "New", sources: [GROUP_A, GROUP_C] });
    expect(view.label).toBe("New");
    expect(getPublisher("P1")?.sources.slice().sort()).toEqual([GROUP_A, GROUP_C].sort());

    // The newly-added source now routes — an event from GROUP_C gets posted.
    publishNewEvent(ev({ fbid: "x1", source: GROUP_C }));
    await flushPublishers();
    expect(isLinkPublished("@c", "x1")).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("createPublisher rejects an unknown source", async () => {
    const now = Math.floor(Date.now() / 1000);
    mockBot({
      getMe: { ok: true, result: { id: 1, username: "b", first_name: "B" } },
      getChat: { ok: true, result: { id: 1, title: "C", type: "channel" } },
    });
    await expect(
      createPublisher(
        { botToken: "123456:ABCDEF-token", chatId: "@c", sources: ["https://www.facebook.com/groups/nope/"] },
        now,
      ),
    ).rejects.toBeInstanceOf(BadRequest);
  });
});
