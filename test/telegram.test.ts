import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../src/models.js";

// Throwaway DB + Telegram creds, set before importing modules that read config.
const tmp = mkdtempSync(join(tmpdir(), "fbcal-telegram-"));
process.env.DB_PATH = join(tmp, "test.db");
process.env.TELEGRAM_BOT_TOKEN = "123:TESTTOKEN";
process.env.TELEGRAM_CHAT_ID = "@test_channel";

const { migrate, knownPublishedEventIds, closeDb, getDb } = await import("../src/db.js");
const { formatEvent, TelegramPublisher } = await import("../src/telegram.js");

function ev(overrides: Partial<AppEvent>): AppEvent {
  return {
    fbid: "1001",
    title: "Jam session",
    // 2027-06-15 18:00 UTC
    startTs: 1_812_564_000,
    endTs: 1_812_571_200,
    timezone: "Europe/Warsaw",
    location: "Klub Dragon, Poznań",
    city: "Poznań",
    description: null,
    url: "https://www.facebook.com/events/1001/",
    coverUrl: null,
    source: "grp",
    sourceType: "group",
    attendees: null,
    scrapedAt: 1,
    tags: [],
    organizers: [],
    ...overrides,
  };
}

beforeAll(() => migrate());
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  getDb().exec("DELETE FROM published_events");
  vi.restoreAllMocks();
});

describe("formatEvent", () => {
  it("includes a hyperlinked title, time and place", () => {
    const text = formatEvent(ev({}));
    expect(text).toContain('<a href="https://www.facebook.com/events/1001/">Jam session</a>');
    expect(text).toContain("📍 Klub Dragon, Poznań");
    // Rendered in the event's timezone (Warsaw = UTC+2 in June → 20:00–22:00).
    expect(text).toContain("20:00");
    expect(text).toContain("22:00");
  });

  it("escapes HTML in user-supplied fields", () => {
    const text = formatEvent(ev({ title: "Rock & <Roll>", url: null }));
    expect(text).toContain("Rock &amp; &lt;Roll&gt;");
    expect(text).not.toContain("<Roll>");
  });

  it("truncates a long description", () => {
    const text = formatEvent(ev({ description: "x".repeat(1000) }));
    expect(text).toContain("…");
    expect(text.length).toBeLessThan(600);
  });
});

describe("TelegramPublisher", () => {
  it("posts a new event and records it as published", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const pub = new TelegramPublisher();
    expect(pub.enabled).toBe(true);
    pub.onEvent(ev({ fbid: "2001" }));
    await pub.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.telegram.org/bot123:TESTTOKEN/sendMessage");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.chat_id).toBe("@test_channel");
    expect(body.parse_mode).toBe("HTML");
    expect(knownPublishedEventIds().has("2001")).toBe(true);
  });

  it("uses sendPhoto when the event has a cover, with fallback to sendMessage", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      // First call (sendPhoto) fails as Telegram rejects the cover URL…
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "wrong file" }), { status: 400 }),
      )
      // …so it falls back to sendMessage, which succeeds.
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const pub = new TelegramPublisher();
    pub.onEvent(ev({ fbid: "2002", coverUrl: "https://cdn.fb/cover.jpg" }));
    await pub.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/sendPhoto");
    expect(String(fetchMock.mock.calls[1][0])).toContain("/sendMessage");
    expect(knownPublishedEventIds().has("2002")).toBe(true);
  });

  it("does not record (so it retries next crawl) when the send fails outright", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "chat not found" }), { status: 400 }),
    );

    const pub = new TelegramPublisher();
    pub.onEvent(ev({ fbid: "2003", coverUrl: null }));
    await pub.flush();

    expect(knownPublishedEventIds().has("2003")).toBe(false);
  });

  it("is a no-op when disabled (no token/chat configured)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const pub = new TelegramPublisher({ botToken: "", chatId: "" });
    expect(pub.enabled).toBe(false);
    pub.onEvent(ev({ fbid: "2004" }));
    await pub.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
