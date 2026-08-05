import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-alert-");

const { migrate, getDb, closeDb, startScrapeRun, finishScrapeRun, reapStuckRuns, lastSuccessfulRunAt } =
  await import("../src/db.js");
const { sendAlertOnce, clearAlert } = await import("../src/notify.js");

const HOUR = 60 * 60;

migrate();

const { config } = await import("../src/config.js");

beforeEach(() => {
  getDb().exec(`DELETE FROM scrape_runs`);
  vi.restoreAllMocks();
  // Force the log-only transport regardless of what the machine's .env files
  // hold. test/setup.ts already blanks these, but asserting it here means a
  // test that pokes config can't leave a live credential set for the next one.
  config.RESEND_API_KEY = "";
  config.SMTP_USER = "";
  config.SMTP_PASS = "";
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe("reapStuckRuns", () => {
  it("closes out a run whose process died before finishing it", () => {
    // A run row is only ever closed by the process that opened it, so a crash
    // or a `tsx watch` reload mid-crawl strands it at 'running' forever.
    startScrapeRun("cron", null, NOW - 6 * HOUR);

    expect(reapStuckRuns(NOW)).toBe(1);
    const row = getDb().prepare(`SELECT status, error FROM scrape_runs`).get() as {
      status: string;
      error: string;
    };
    expect(row.status).toBe("error");
    expect(row.error).toMatch(/interrupted/i);
  });

  it("leaves a run that is genuinely still in flight alone", () => {
    startScrapeRun("cron", null, NOW - 10 * 60); // started 10 min ago
    expect(reapStuckRuns(NOW)).toBe(0);
    expect(
      (getDb().prepare(`SELECT status FROM scrape_runs`).get() as { status: string }).status,
    ).toBe("running");
  });

  it("never touches runs that already finished", () => {
    const id = startScrapeRun("cron", null, NOW - 6 * HOUR);
    finishScrapeRun(id, "ok", NOW - 5 * HOUR, 3, null);

    expect(reapStuckRuns(NOW)).toBe(0);
    expect(
      (getDb().prepare(`SELECT status FROM scrape_runs`).get() as { status: string }).status,
    ).toBe("ok");
  });

  it("preserves an error a dying run had already recorded", () => {
    const id = startScrapeRun("cron", null, NOW - 6 * HOUR);
    getDb()
      .prepare(`UPDATE scrape_runs SET error = 'original cause' WHERE id = :id`)
      .run({ id });

    reapStuckRuns(NOW);
    expect(
      (getDb().prepare(`SELECT error FROM scrape_runs`).get() as { error: string }).error,
    ).toBe("original cause");
  });
});

describe("lastSuccessfulRunAt", () => {
  it("is null when nothing has ever succeeded", () => {
    const id = startScrapeRun("cron", null, NOW - HOUR);
    finishScrapeRun(id, "error", NOW, 0, "boom");
    expect(lastSuccessfulRunAt("cron")).toBeNull();
  });

  it("ignores failed and still-running rows", () => {
    const ok = startScrapeRun("cron", null, NOW - 10 * HOUR);
    finishScrapeRun(ok, "ok", NOW - 9 * HOUR, 5, null);
    const bad = startScrapeRun("cron", null, NOW - 2 * HOUR);
    finishScrapeRun(bad, "error", NOW - HOUR, 0, "boom");
    startScrapeRun("cron", null, NOW - 30 * 60);

    expect(lastSuccessfulRunAt("cron")).toBe(NOW - 9 * HOUR);
  });

  it("is scoped per kind, so an on-demand fetch can't mask a dead scheduler", () => {
    // The staleness watchdog asks about scheduled crawls specifically: a manual
    // organizer fetch succeeding says nothing about whether cron still works.
    const fetch = startScrapeRun("organizer-fetch", "Someone", NOW - HOUR);
    finishScrapeRun(fetch, "ok", NOW - HOUR + 60, 2, null);

    expect(lastSuccessfulRunAt("cron")).toBeNull();
    expect(lastSuccessfulRunAt("organizer-fetch")).toBe(NOW - HOUR + 60);
  });
});

describe("classifyFailure", () => {
  // Imported lazily: cron.ts pulls in the scraper, which must not load before
  // useTempDb has redirected DB_PATH.
  const load = async () => (await import("../src/cron.js")).classifyFailure;

  it("recognises the missing-browser failure and names the fix", async () => {
    // The verbatim message Playwright throws when its browser cache is gone —
    // the failure that silently stopped the scraper and prompted this alerting.
    const classify = await load();
    const { key, hint } = classify(
      new Error(
        "browserType.launch: Executable doesn't exist at /Users/x/Library/Caches/" +
          "ms-playwright/chromium_headless_shell-1223/chrome-headless-shell",
      ),
    );
    expect(key).toBe("browser-missing");
    expect(hint).toContain("playwright install");
  });

  it("recognises a browser that died mid-crawl and points at memory", async () => {
    // The verbatim message from the scrape that died 24 minutes in, when
    // headless Chromium exited under memory pressure without a crash report.
    const classify = await load();
    const { key, hint } = classify(
      new Error(
        "browserContext.newPage: Target page, context or browser has been closed",
      ),
    );
    expect(key).toBe("browser-died");
    expect(hint).toContain("memory");
  });

  it("gives distinct keys to distinct faults so cooldowns don't collide", async () => {
    const classify = await load();
    const keys = [
      new Error("ENOSPC: no space left on device"),
      new Error("SQLITE_BUSY: database is locked"),
      new Error("FbClient: the browser died 3 times in one crawl (limit 2)."),
      new Error("something nobody predicted"),
    ].map((e) => classify(e).key);

    expect(new Set(keys).size).toBe(4);
  });

  it("still classifies a non-Error throw without blowing up", async () => {
    const classify = await load();
    expect(classify("just a string").key).toBe("other");
    expect(classify(undefined).key).toBe("other");
  });
});

describe("sendAlertOnce", () => {
  /** Capture what the notify layer logs, since SMTP is unset in tests. */
  function captureAlerts() {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return errors;
  }

  it("suppresses a repeat of the same fault within the cooldown", async () => {
    const errors = captureAlerts();
    clearAlert("k1");

    await sendAlertOnce("k1", "Subject", "Body");
    await sendAlertOnce("k1", "Subject", "Body");

    expect(errors.filter((e) => e.includes("Subject"))).toHaveLength(1);
  });

  it("lets a different fault through immediately", async () => {
    // A long-running fault must never mask the first report of a new one.
    const errors = captureAlerts();
    clearAlert("browser");
    clearAlert("session");

    await sendAlertOnce("browser", "Browser missing", "…");
    await sendAlertOnce("session", "Session dead", "…");

    expect(errors.some((e) => e.includes("Browser missing"))).toBe(true);
    expect(errors.some((e) => e.includes("Session dead"))).toBe(true);
  });

  it("sends again once the cooldown has passed", async () => {
    const errors = captureAlerts();
    clearAlert("k2");

    await sendAlertOnce("k2", "Subject", "Body");
    await sendAlertOnce("k2", "Subject", "Body", 0); // zero cooldown

    expect(errors.filter((e) => e.includes("Subject"))).toHaveLength(2);
  });

  it("re-arms after clearAlert, so a recurrence is reported", async () => {
    const errors = captureAlerts();
    clearAlert("k3");

    await sendAlertOnce("k3", "Subject", "Body");
    clearAlert("k3"); // fault cleared — a later recurrence is news again
    await sendAlertOnce("k3", "Subject", "Body");

    expect(errors.filter((e) => e.includes("Subject"))).toHaveLength(2);
  });

  it("reports an undelivered alert as undelivered, with the reason", async () => {
    // The outcome is what `npm run alert:test` trusts, so "no transport
    // configured" must never read as success.
    const { sendAlert } = await import("../src/notify.js");
    captureAlerts();

    const outcome = await sendAlert("Subject", "Body");
    expect(outcome).toMatchObject({ delivered: false, reason: "unconfigured" });
  });

  it("uses the Resend HTTP transport when an API key is present", async () => {
    const { config } = await import("../src/config.js");
    const { sendAlert } = await import("../src/notify.js");
    captureAlerts();

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response('{"id":"abc"}', { status: 200 }));
    const prev = config.RESEND_API_KEY;
    config.RESEND_API_KEY = "re_test_key";
    try {
      const outcome = await sendAlert("Subject", "Body");
      expect(outcome).toMatchObject({ delivered: true, via: "resend" });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.resend.com/emails");
      expect((init.headers as Record<string, string>).Authorization).toBe(
        "Bearer re_test_key",
      );
      expect(JSON.parse(init.body as string).to).toEqual([config.ALERT_EMAIL]);
    } finally {
      config.RESEND_API_KEY = prev;
    }
  });

  it("reports a rejected send as undelivered rather than swallowing it", async () => {
    // Resend's 403 for an unverified sender is the failure people actually hit;
    // it must not look like a delivered alert.
    const { config } = await import("../src/config.js");
    const { sendAlert } = await import("../src/notify.js");
    const errors = captureAlerts();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response('{"message":"domain not verified"}', { status: 403 }),
    );
    const prev = config.RESEND_API_KEY;
    config.RESEND_API_KEY = "re_test_key";
    try {
      const outcome = await sendAlert("Subject", "Body");
      expect(outcome.delivered).toBe(false);
      expect(outcome).toMatchObject({ reason: "failed" });
      expect((outcome as { detail: string }).detail).toContain("domain not verified");
      expect(errors.some((e) => e.includes("ALERT NOT DELIVERED"))).toBe(true);
    } finally {
      config.RESEND_API_KEY = prev;
    }
  });

  it("logs the whole alert at error level when SMTP can't deliver it", async () => {
    // An alert nobody receives must not look like an alert that was sent.
    const errors = captureAlerts();
    clearAlert("k4");

    await sendAlertOnce("k4", "Scrape failed", "the body text");

    const logged = errors.find((e) => e.includes("Scrape failed"));
    expect(logged).toMatch(/ALERT NOT DELIVERED/);
    expect(logged).toContain("the body text");
  });
});
