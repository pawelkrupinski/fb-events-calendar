import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { rmSync } from "node:fs";
import { useTempDb, NOW } from "./helpers.js";

const tmp = useTempDb("fbcal-catchup-");

const {
  migrate,
  getDb,
  closeDb,
  startScrapeRun,
  finishScrapeRun,
  reapDeadRuns,
  reapStuckRuns,
  countInterruptedRuns,
  lastRunStartedAt,
  INTERRUPTED_ERROR,
} = await import("../src/db.js");

const { parseCron, firesBetween, matchesAt } = await import("../src/schedule.js");

const HOUR = 60 * 60;

migrate();

beforeEach(() => {
  getDb().exec(`DELETE FROM scrape_runs`);
});

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * Build a local-time instant. Everything the schedule matcher does is in local
 * time (as node-cron is), so constructing expectations the same way keeps these
 * tests true in any timezone.
 */
const at = (
  y: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): number => new Date(y, month - 1, day, hour, minute).getTime();

/** The project's default schedule: every 6 hours on the hour. */
const SIX_HOURLY = parseCron("0 */6 * * *")!;

describe("parseCron", () => {
  it("expands a step expression into the hours it actually fires", () => {
    expect([...SIX_HOURLY.hour].sort((a, b) => a - b)).toEqual([0, 6, 12, 18]);
    expect([...SIX_HOURLY.minute]).toEqual([0]);
  });

  it("ignores a leading seconds field, which node-cron also accepts", () => {
    // We only ever ask whether a fire fell inside a window, so sub-minute
    // precision changes nothing — but the expression must still parse.
    const withSeconds = parseCron("0 0 */6 * * *");
    expect(withSeconds).not.toBeNull();
    expect([...withSeconds!.hour].sort((a, b) => a - b)).toEqual([0, 6, 12, 18]);
  });

  it("understands weekday and month names", () => {
    const monday = parseCron("30 7 * * MON");
    expect([...monday!.dow]).toEqual([1]);
    expect([...parseCron("0 0 1 JAN *")!.month]).toEqual([1]);
  });

  it("treats day 7 as Sunday, matching getDay()", () => {
    expect([...parseCron("0 0 * * 7")!.dow]).toEqual([0]);
  });

  it("handles lists and ranges", () => {
    expect([...parseCron("0 8,20 * * *")!.hour].sort((a, b) => a - b)).toEqual([8, 20]);
    expect([...parseCron("0 9-11 * * *")!.hour].sort((a, b) => a - b)).toEqual([9, 10, 11]);
  });

  it("returns null for anything it can't read, rather than guessing", () => {
    // A schedule we misread would silently scrape at the wrong times, so the
    // caller needs to be able to tell "no fire" from "no idea".
    for (const bad of ["not a cron", "0 */6 * *", "99 * * * *", "* * * * * * *", ""])
      expect(parseCron(bad)).toBeNull();
  });
});

describe("matchesAt", () => {
  it("matches only on the scheduled minute", () => {
    expect(matchesAt(SIX_HOURLY, new Date(at(2026, 8, 3, 6, 0)))).toBe(true);
    expect(matchesAt(SIX_HOURLY, new Date(at(2026, 8, 3, 6, 1)))).toBe(false);
    expect(matchesAt(SIX_HOURLY, new Date(at(2026, 8, 3, 7, 0)))).toBe(false);
  });

  it("ORs the day fields when both are restricted, as cron does", () => {
    // "the 1st, or any Monday" — not "Mondays that fall on the 1st".
    const fields = parseCron("0 0 1 * MON")!;
    // 2026-08-03 is a Monday; 2026-08-01 is a Saturday.
    expect(matchesAt(fields, new Date(at(2026, 8, 3, 0, 0)))).toBe(true);
    expect(matchesAt(fields, new Date(at(2026, 8, 1, 0, 0)))).toBe(true);
    expect(matchesAt(fields, new Date(at(2026, 8, 4, 0, 0)))).toBe(false);
  });
});

describe("firesBetween", () => {
  it("spots the tick missed across the real outage", () => {
    // The incident this was built for: the last scheduled scrape started
    // 2026-08-01 18:00 and the next successful one was 2026-08-03 00:00.
    expect(
      firesBetween(SIX_HOURLY, at(2026, 8, 1, 18, 0), at(2026, 8, 3, 0, 0)),
    ).toBe(true);
  });

  it("reports no missed tick when the gap falls between fires", () => {
    expect(
      firesBetween(SIX_HOURLY, at(2026, 8, 3, 6, 5), at(2026, 8, 3, 8, 0)),
    ).toBe(false);
  });

  it("excludes the start instant, so a run doesn't count as its own missed tick", () => {
    // catchUpOnStart measures from the last run's started_at, which IS a fire
    // time. Counting it would queue a catch-up after every clean restart.
    expect(
      firesBetween(SIX_HOURLY, at(2026, 8, 3, 6, 0), at(2026, 8, 3, 6, 30)),
    ).toBe(false);
  });

  it("includes the end instant", () => {
    expect(
      firesBetween(SIX_HOURLY, at(2026, 8, 3, 5, 30), at(2026, 8, 3, 6, 0)),
    ).toBe(true);
  });

  it("clamps how far back it scans, so a long-off machine can't spin", () => {
    const yearly = parseCron("0 0 1 1 *")!;
    const from = at(2025, 12, 31, 12, 0);
    const to = at(2026, 8, 1, 0, 0);
    // Jan 1 is inside the window but far outside the default 7-day scan.
    expect(firesBetween(yearly, from, to)).toBe(false);
    expect(firesBetween(yearly, from, to, 400 * 24 * HOUR * 1000)).toBe(true);
  });

  it("is false for an empty or inverted window", () => {
    const t = at(2026, 8, 3, 6, 0);
    expect(firesBetween(SIX_HOURLY, t, t)).toBe(false);
    expect(firesBetween(SIX_HOURLY, t, t - 60_000)).toBe(false);
  });
});

/** Point a run row at a pid other than our own, as a dead process would leave. */
function setPid(id: number, pid: number): void {
  getDb().prepare(`UPDATE scrape_runs SET pid = :pid WHERE id = :id`).run({ id, pid });
}

const dead = () => false;
const alive = () => true;

describe("reapDeadRuns", () => {
  it("closes a run the instant its owner is gone, without waiting out an age limit", () => {
    // The whole point: a run killed seconds ago is provably a zombie, while the
    // age-based reaper would leave it reading as in-flight for hours.
    const id = startScrapeRun("cron", null, NOW - 30);
    setPid(id, 999_999);

    const reaped = reapDeadRuns(NOW, dead);
    expect(reaped).toEqual([{ id, kind: "cron", startedAt: NOW - 30 }]);
    expect(reapStuckRuns(NOW)).toBe(0); // nothing left for the backstop

    const row = getDb().prepare(`SELECT status, error FROM scrape_runs`).get() as {
      status: string;
      error: string;
    };
    expect(row.status).toBe("error");
    expect(row.error).toBe(INTERRUPTED_ERROR);
  });

  it("leaves a run whose process is still alive alone", () => {
    const id = startScrapeRun("cron", null, NOW - 6 * HOUR);
    setPid(id, 999_999);

    expect(reapDeadRuns(NOW, alive)).toEqual([]);
    expect(
      (getDb().prepare(`SELECT status FROM scrape_runs`).get() as { status: string })
        .status,
    ).toBe("running");
  });

  it("never reaps a run owned by this very process", () => {
    // Mid-life this is the crawl we're running right now; reaping it would mark
    // a healthy run as failed and hand the stats page a lie.
    startScrapeRun("cron", null, NOW - 30); // stamped with our own pid

    expect(reapDeadRuns(NOW, dead)).toEqual([]);
    expect(
      (getDb().prepare(`SELECT status FROM scrape_runs`).get() as { status: string })
        .status,
    ).toBe("running");
  });

  it("ignores rows with no pid, leaving them to the age-based reaper", () => {
    // Rows written before the pid column existed. We can't prove anything about
    // them, so the conservative age rule still owns them.
    const id = startScrapeRun("cron", null, NOW - 6 * HOUR);
    getDb().prepare(`UPDATE scrape_runs SET pid = NULL WHERE id = :id`).run({ id });

    expect(reapDeadRuns(NOW, dead)).toEqual([]);
    expect(reapStuckRuns(NOW)).toBe(1);
  });

  it("preserves an error a dying run had already recorded", () => {
    const id = startScrapeRun("cron", null, NOW - 30);
    setPid(id, 999_999);
    getDb()
      .prepare(`UPDATE scrape_runs SET error = 'original cause' WHERE id = :id`)
      .run({ id });

    reapDeadRuns(NOW, dead);
    expect(
      (getDb().prepare(`SELECT error FROM scrape_runs`).get() as { error: string })
        .error,
    ).toBe("original cause");
  });

  it("never touches runs that already finished", () => {
    const id = startScrapeRun("cron", null, NOW - 6 * HOUR);
    setPid(id, 999_999);
    finishScrapeRun(id, "ok", NOW - 5 * HOUR, 3, null);

    expect(reapDeadRuns(NOW, dead)).toEqual([]);
    expect(
      (getDb().prepare(`SELECT status FROM scrape_runs`).get() as { status: string })
        .status,
    ).toBe("ok");
  });

  it("reports every interrupted run, so the caller can see which kinds died", () => {
    const a = startScrapeRun("cron", null, NOW - 60);
    const b = startScrapeRun("organizer-fetch", "Someone", NOW - 50);
    setPid(a, 999_998);
    setPid(b, 999_999);

    const kinds = reapDeadRuns(NOW, dead).map((r) => r.kind);
    expect(kinds.sort()).toEqual(["cron", "organizer-fetch"]);
  });
});

describe("countInterruptedRuns", () => {
  /** Record a run that was killed rather than one that failed on its own. */
  function interrupted(kind: "cron" | "sync", startedAt: number): void {
    const id = startScrapeRun(kind, null, startedAt);
    setPid(id, 999_999);
    reapDeadRuns(startedAt + 1, dead);
  }

  it("counts only runs that were interrupted, not ones that failed on their own", () => {
    // A crawl that threw has a real cause and its own alert; retrying it is a
    // different decision from retrying one that was simply killed.
    interrupted("cron", NOW - HOUR);
    const failed = startScrapeRun("cron", null, NOW - 2 * HOUR);
    finishScrapeRun(failed, "error", NOW - 2 * HOUR, 0, "browser missing");

    expect(countInterruptedRuns("cron", NOW - 6 * HOUR)).toBe(1);
  });

  it("only counts inside the window, so old incidents stop blocking retries", () => {
    interrupted("cron", NOW - 10 * HOUR);
    interrupted("cron", NOW - HOUR);

    expect(countInterruptedRuns("cron", NOW - 6 * HOUR)).toBe(1);
    expect(countInterruptedRuns("cron", NOW - 24 * HOUR)).toBe(2);
  });

  it("is scoped per kind", () => {
    interrupted("sync", NOW - HOUR);
    expect(countInterruptedRuns("cron", NOW - 6 * HOUR)).toBe(0);
    expect(countInterruptedRuns("sync", NOW - 6 * HOUR)).toBe(1);
  });
});

describe("lastRunStartedAt", () => {
  it("is null when the kind has never run", () => {
    expect(lastRunStartedAt("cron")).toBeNull();
  });

  it("reports the newest start whatever its outcome", () => {
    // It answers "when did the scheduler last fire", not "when did it last
    // work" — a failed run is still proof the schedule fired.
    const ok = startScrapeRun("cron", null, NOW - 10 * HOUR);
    finishScrapeRun(ok, "ok", NOW - 9 * HOUR, 5, null);
    const bad = startScrapeRun("cron", null, NOW - 2 * HOUR);
    finishScrapeRun(bad, "error", NOW - HOUR, 0, "boom");

    expect(lastRunStartedAt("cron")).toBe(NOW - 2 * HOUR);
  });

  it("is scoped per kind, so an on-demand fetch can't look like a cron tick", () => {
    const fetch = startScrapeRun("organizer-fetch", "Someone", NOW - HOUR);
    finishScrapeRun(fetch, "ok", NOW - HOUR + 60, 2, null);

    expect(lastRunStartedAt("cron")).toBeNull();
    expect(lastRunStartedAt("organizer-fetch")).toBe(NOW - HOUR);
  });
});
