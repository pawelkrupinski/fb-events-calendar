import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB, set before importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-telegram-"));
process.env.DB_PATH = join(tmp, "test.db");

const { migrate, isLinkPublished, closeDb, getDb } = await import("../src/db.js");
const { TelegramPublisher, publishNewEvent, setPublishers, flushPublishers } =
  await import("../src/telegram.js");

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

beforeAll(() => migrate());
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  getDb().exec("DELETE FROM published_links");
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
