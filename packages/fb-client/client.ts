import cron, { type ScheduledTask } from "node-cron";
import type { BrowserContext } from "playwright";
import type { AppEvent, SourceType } from "../../src/models.js";
import {
  isBrowserGone,
  isLoggedIn,
  openSession,
  sourcePause,
  type BrowserSession,
  type FbCookies,
} from "../fb-fetch/browser.js";
import { scrapeSource, type SourceResult } from "../fb-fetch/scrape.js";
import { refreshEvent, type RefreshResult, type StoredEventRef } from "../fb-fetch/refresh.js";

/**
 * Reusable Facebook events client.
 *
 * Given a set of channels (Facebook groups / organizer pages) and a
 * {@link FbCrawlListener}, this fetches their events: opening a browser
 * session, crawling each channel with bounded concurrency, human-paced pauses
 * and throttle back-off, and a logged-out check — then notifies the listener
 * as events are discovered. It knows nothing about how events are stored, what
 * "already known" means, or where session cookies come from: callers inject
 * all of that via {@link FbClientOptions}/{@link FbCrawlInput}, so this stays
 * usable outside any one app.
 *
 * Typical use:
 * ```ts
 * const client = new FbClient({
 *   groups: [{ url, type: "group" }],
 *   organizers: [{ url, type: "organizer" }],
 *   listener: { onEvent: (ev) => console.log("new:", ev.title) },
 *   frequency: "0 *\/6 * * *",
 *   cookies: () => myCookies(), // optional — omit for anonymous/public scraping
 * });
 * client.start();                 // crawl on the schedule, notifying the listener
 * await client.crawlOnce();       // …or crawl once, ad hoc
 * ```
 */

/**
 * Thrown when a crawl can't proceed because the Facebook session is logged out
 * (an expired `xs` cookie is the usual cause). A distinct type so schedulers
 * can tell this apart from ordinary scrape errors and alert + retry on it.
 */
export class FbSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FbSessionError";
  }
}

type MaybeAsync<T> = T | Promise<T>;

/** A cookie set, or a function producing one fresh (e.g. after rotation). */
export type CookiesSource = FbCookies | undefined | (() => MaybeAsync<FbCookies | undefined>);

async function resolveCookies(src: CookiesSource): Promise<FbCookies | undefined> {
  return typeof src === "function" ? await src() : src;
}

/**
 * Owns the browser a crawl runs on, and keeps it alive across the crawl.
 *
 * A full crawl drives one headless Chromium for 20+ minutes over dozens of
 * Facebook pages, and Chromium has died silently partway through — no crash
 * report, no OS kill, just a browser that answers "target closed" to everything
 * after. Before this, that ended the crawl: the remaining sources all failed on
 * `newPage`, the run was recorded as an error, and the calendar quietly stopped
 * updating until someone noticed.
 *
 * So the crawl no longer assumes one browser lasts. This keeper hands out the
 * live context, replaces the browser when it dies and retries the work that
 * died with it, and — since the deaths follow long single-browser runs —
 * retires the browser every `recycleAfter` units of work before it gets that
 * far. Restarts are budgeted: recovering from a one-off death is worth a
 * second, but a machine that can't hold a browser up should fail loudly rather
 * than thrash through thirty more sources.
 */
class SessionKeeper {
  private session: BrowserSession | null = null;
  /** Bumped on every swap, so a caller can tell "the browser I used" from "the current one". */
  private gen = 0;
  /** In-flight swap, if any — concurrent callers ride along instead of stacking browsers. */
  private swapping: Promise<void> | null = null;
  /** Units of work run on the current browser (channels crawled, events re-checked). */
  private used = 0;
  /** Callers currently driving a page — a deliberate recycle waits for zero. */
  private inUse = 0;
  private _restarts = 0;

  constructor(
    private readonly recycleAfter: number,
    private readonly maxRestarts: number,
    /** Opens a browser session; called on every open/replace. */
    private readonly openFresh: () => Promise<BrowserSession>,
  ) {}

  /** How many times a dead browser had to be replaced. */
  get restarts(): number {
    return this._restarts;
  }

  async open(): Promise<void> {
    this.session = await this.openFresh();
  }

  /** The live context. Only valid between {@link open} and {@link close}. */
  get context(): BrowserContext {
    if (!this.session) throw new Error("FbClient: no browser session is open");
    return this.session.context;
  }

  async close(): Promise<void> {
    const session = this.session;
    this.session = null;
    await session?.close().catch(() => {});
  }

  /**
   * Run one unit of work on the live browser. If the browser dies mid-call,
   * replace it and retry the work once on the fresh one; anything else (and a
   * second death on the same unit) is the caller's to handle.
   */
  async run<T>(
    label: string,
    fn: (context: BrowserContext) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.recycleIfDue();
      const context = this.context;
      const gen = this.gen;
      this.used++;
      this.inUse++;
      try {
        return await fn(context);
      } catch (err) {
        if (!isBrowserGone(err)) throw err;
        console.warn(
          `[fb-client] the browser died during ${label}: ${(err as Error).message}`,
        );
        // Replace it even on the last attempt — whatever comes next needs a
        // live browser, and this is where the restart budget is enforced.
        await this.replace(gen);
        if (attempt >= 1) throw err;
        console.warn(`[fb-client] retrying ${label} on a fresh browser`);
      } finally {
        this.inUse--;
      }
    }
  }

  /** Retire a browser that has done enough work, before it dies on its own. */
  private async recycleIfDue(): Promise<void> {
    if (this.recycleAfter <= 0 || this.used < this.recycleAfter) return;
    // Never pull the browser out from under a concurrent worker; whoever
    // arrives here next with nothing else in flight does the honours.
    if (this.inUse > 0) return;
    console.log(
      `[fb-client] retiring the browser after ${this.used} unit(s) of work to keep its memory bounded`,
    );
    await this.replace(this.gen, true);
  }

  /**
   * Swap in a fresh browser, unless someone already replaced the one the caller
   * was using (`gen`) or a swap is already under way — in which case await that.
   */
  private async replace(gen: number, deliberate = false): Promise<void> {
    if (this.swapping) return this.swapping;
    if (gen !== this.gen) return; // already replaced by someone else
    if (!deliberate && ++this._restarts > this.maxRestarts) {
      throw new Error(
        `FbClient: the browser died ${this._restarts} times in one crawl (limit ` +
          `${this.maxRestarts}). The machine likely can't sustain a crawl right ` +
          "now — check memory pressure and free space, then re-run.",
      );
    }
    this.swapping = (async () => {
      const old = this.session;
      this.session = null;
      await old?.close().catch(() => {});
      this.session = await this.openFresh();
      this.gen++;
      this.used = 0;
    })();
    try {
      await this.swapping;
    } finally {
      this.swapping = null;
    }
  }
}

/** A channel to crawl — a Facebook group or organizer page/profile. */
export interface FbChannel {
  url: string;
  type: SourceType;
  /** Optional display label, passed through untouched for the listener's use. */
  label?: string | null;
  /** Optional default tags, passed through untouched for the listener's use. */
  tags?: string[];
}

/** A set of channels, or a function that produces one fresh at crawl time. */
export type ChannelSource =
  | FbChannel[]
  | (() => FbChannel[] | Promise<FbChannel[]>);

/** Provider of the ids the client should treat as already-seen (and skip). */
export type KnownIdsSource =
  | Set<string>
  | (() => Set<string> | Promise<Set<string>>);

/**
 * Callbacks the client fires during a crawl. Every method is optional. Events
 * and past-event ids are delivered the instant each is parsed (mid-crawl), so a
 * listener that persists them loses nothing if a channel aborts partway.
 */
export interface FbCrawlListener {
  /** A crawl is starting over `channels`; `nowTs` is its reference time (epoch s). */
  onCrawlStart?(channels: FbChannel[], nowTs: number): void;
  /** A new (not-yet-known) upcoming event was parsed. */
  onEvent?(ev: AppEvent): void;
  /** A fetched event turned out to be already over (id only). */
  onPast?(fbid: string): void;
  /** A fetched event turned out to be cancelled on Facebook (id only). */
  onCancelled?(fbid: string): void;
  /** Per-channel completion summary (events found, errors, throttle signal). */
  onSourceComplete?(result: SourceResult): void;
  /**
   * Verdict from re-visiting one already-stored event's page. Fired once per
   * event in the freshness pass (see {@link FbCrawlInput.refreshRefs}).
   */
  onRefresh?(result: RefreshResult): void;
  /** A non-fatal per-channel / per-event message (also logged by the client). */
  onError?(message: string): void;
  /** The crawl finished; `summary` totals what it saw. May be async. */
  onCrawlComplete?(summary: CrawlSummary): void | Promise<void>;
}

/** Per-call inputs for {@link FbClient.crawlOnce}, overriding constructor defaults. */
export interface FbCrawlInput {
  channels?: ChannelSource;
  knownIds?: KnownIdsSource;
  /**
   * Subset of {@link knownIds} to re-fetch anyway (overriding the skip): events
   * we recorded as over but that may have been rescheduled.
   */
  refetchIds?: KnownIdsSource;
  /**
   * Already-stored events to re-visit after the channels are crawled, to catch
   * changes the ordinary crawl structurally cannot see (a moved date, a deleted
   * occurrence, a new date on a recurring series — see `refreshEvent`). Each
   * verdict is reported via {@link FbCrawlListener.onRefresh}. Keep the list
   * short: every entry is one more detail-page load.
   */
  refreshRefs?: StoredEventRef[] | (() => StoredEventRef[] | Promise<StoredEventRef[]>);
  listener?: FbCrawlListener;
  /** Reference time for past/upcoming classification (epoch s). Defaults to now. */
  nowTs?: number;
}

/** What a crawl saw. `events`/`pastIds` are counts of listener notifications. */
export interface CrawlSummary {
  channels: FbChannel[];
  events: number;
  pastIds: number;
  /** How many fetched events Facebook had marked cancelled (never stored). */
  cancelled: number;
  /** True if any channel came back throttled (listed events, none parseable). */
  throttled: boolean;
  /** How many stored events the freshness pass re-visited. */
  refreshed: number;
  /**
   * How many times a dead browser had to be replaced mid-crawl. Non-zero means
   * the crawl still completed, but the machine is struggling to hold Chromium
   * up — worth watching before it becomes a failed run.
   */
  browserRestarts: number;
}

export interface FbClientOptions {
  /** Groups to watch. Combined with {@link organizers} into the default channel set. */
  groups?: FbChannel[];
  /** Organizers to watch. Combined with {@link groups} into the default channel set. */
  organizers?: FbChannel[];
  /** Default listener notified of new events on each crawl. */
  listener?: FbCrawlListener;
  /** Default known-id set used to skip events we've already got. */
  knownIds?: KnownIdsSource;
  /** Cron expression used by {@link FbClient.start} to schedule crawls. */
  frequency?: string;
  /**
   * Session cookies to inject into the crawl's browser context, or a function
   * returning them fresh (called on every browser open/replace, so a rotated
   * cookie set is picked up without reconstructing the client). Omit for an
   * anonymous, public-only session. Also gates the logged-in check: when this
   * resolves to a cookie set, the crawl fails fast with {@link FbSessionError}
   * if the session turns out to be logged out.
   */
  cookies?: CookiesSource;
  /**
   * Optional hook run once at the top of every crawl, before the browser opens
   * — e.g. to refresh/rotate session cookies from some external store. Errors
   * are the caller's responsibility; this client awaits it but doesn't catch.
   */
  prepareSession?: () => Promise<unknown> | unknown;
  /**
   * Custom session opener used instead of injecting {@link cookies} into a
   * fresh browser — e.g. one that opens a persistent, already-logged-in browser
   * profile, so cookies Facebook rotates mid-crawl are kept rather than thrown
   * away. Called on every browser open/replace. Implies an authenticated
   * session: the logged-out checks apply as they do for cookies.
   */
  openSession?: () => Promise<BrowserSession>;
  /**
   * How many channels to crawl at once (default 1). Each runs on its own page
   * within the one shared logged-in context. Kept low to bound Facebook request
   * rate and ban risk — raising it makes a crawl faster but more conspicuous.
   */
  concurrency?: number;
  /**
   * Stop pulling new channels once this many come back throttled (default 2) —
   * in-flight channels finish, but no new ones start, so we don't keep hammering
   * Facebook. A scheduled crawl resumes where this one left off next time.
   */
  throttleLimit?: number;
  /**
   * Restart the browser after this many channels (default 8; 0 disables).
   *
   * A full crawl keeps one Chromium alive for 20+ minutes across dozens of
   * heavyweight Facebook pages, and its memory only ever grows. Retiring it
   * periodically costs about a second per restart and keeps the crawl well
   * clear of the pressure that has killed it outright — see
   * {@link FbClientOptions.maxBrowserRestarts}.
   */
  recycleAfter?: number;
  /**
   * How many times a crawl may replace a dead browser before giving up
   * (default 3). Restarting recovers a one-off death; needing it over and over
   * means the machine can't sustain a crawl right now, and thrashing through
   * the remaining channels would just be a slower failure.
   */
  maxBrowserRestarts?: number;
}

export class FbClient {
  private readonly groups: FbChannel[];
  private readonly organizers: FbChannel[];
  private readonly listener?: FbCrawlListener;
  private readonly knownIds?: KnownIdsSource;
  private readonly frequency?: string;
  private readonly cookies?: CookiesSource;
  private readonly prepareSession?: () => Promise<unknown> | unknown;
  private readonly openSession?: () => Promise<BrowserSession>;
  private readonly concurrency: number;
  private readonly throttleLimit: number;
  private readonly recycleAfter: number;
  private readonly maxBrowserRestarts: number;
  private task: ScheduledTask | null = null;
  private _running = false;

  constructor(opts: FbClientOptions = {}) {
    this.groups = opts.groups ?? [];
    this.organizers = opts.organizers ?? [];
    this.listener = opts.listener;
    this.knownIds = opts.knownIds;
    this.frequency = opts.frequency;
    this.cookies = opts.cookies;
    this.prepareSession = opts.prepareSession;
    this.openSession = opts.openSession;
    this.concurrency = opts.concurrency ?? 1;
    this.throttleLimit = opts.throttleLimit ?? 2;
    this.recycleAfter = opts.recycleAfter ?? 8;
    this.maxBrowserRestarts = opts.maxBrowserRestarts ?? 3;
  }

  /** The configured channel set (groups followed by organizers). */
  channels(): FbChannel[] {
    return [...this.groups, ...this.organizers];
  }

  /** Whether a crawl is in flight right now. */
  get running(): boolean {
    return this._running;
  }

  private async resolveChannels(src: ChannelSource): Promise<FbChannel[]> {
    return typeof src === "function" ? await src() : src;
  }

  private async resolveKnown(src: KnownIdsSource | undefined): Promise<Set<string>> {
    if (!src) return new Set();
    return typeof src === "function" ? await src() : src;
  }

  /**
   * Crawl the channels once, notifying the listener of new events as they're
   * found. Inputs default to the constructor's groups+organizers, listener and
   * known-id set; pass overrides to crawl a different set (e.g. only newly-added
   * sources, or a single organizer on demand) or persist via a different sink.
   *
   * Opens ONE shared logged-in browser session and drives it with
   * {@link FbClientOptions.concurrency} workers pulling from a shared queue,
   * each owning its own page. Channels are crawled in the order given — order
   * them yourself (e.g. stalest first) before passing them in.
   *
   * The browser is not assumed to survive the crawl: it's retired every
   * {@link FbClientOptions.recycleAfter} channels, and replaced (with the
   * interrupted channel retried once) if it dies on its own — see
   * {@link SessionKeeper}. A channel skipped after two deaths is left unstamped
   * so the next crawl picks it up first.
   *
   * @throws {FbSessionError} if cookies are configured but the session is
   * logged out (an expired session cookie is the usual culprit) — otherwise
   * every channel quietly comes back empty and looks like the groups have no
   * events.
   */
  async crawlOnce(input: FbCrawlInput = {}): Promise<CrawlSummary> {
    if (this._running) {
      throw new Error("FbClient: a crawl is already in progress");
    }
    // The flag is raised and lowered here, around the whole crawl, rather than
    // inside it: the body's own try/finally only starts once the browser is
    // open, so anything that threw before that (a missing Playwright browser,
    // a browser that won't launch, a channel/known-id lookup that failed) used
    // to leave the client permanently "running" — every later crawl, cron ticks
    // included, then died with "a crawl is already in progress".
    this._running = true;
    try {
      return await this.crawl(input);
    } finally {
      this._running = false;
    }
  }

  /** The body of {@link crawlOnce}, run under its in-flight lock. */
  private async crawl(input: FbCrawlInput): Promise<CrawlSummary> {
    const nowTs = input.nowTs ?? Math.floor(Date.now() / 1000);
    const listener = input.listener ?? this.listener;
    const channels = await this.resolveChannels(input.channels ?? this.channels());
    const known = await this.resolveKnown(input.knownIds ?? this.knownIds);
    const refetch = await this.resolveKnown(input.refetchIds);

    listener?.onCrawlStart?.(channels, nowTs);

    let eventsCount = 0;
    let pastCount = 0;
    let cancelledCount = 0;
    let throttledCount = 0;
    let refreshedCount = 0;
    let browserRestarts = 0;
    let aborted = false;
    let next = 0; // index of the next channel to claim (shared across workers)

    // Best-effort external hook (e.g. rotate/refresh session cookies) run once
    // before opening the crawl session, so an expired/rotated cookie is
    // recovered automatically. The logged-out check below still catches a dead
    // session regardless of whether this helped.
    if (this.prepareSession) await this.prepareSession();

    const openFresh =
      this.openSession ?? (async () => openSession(await resolveCookies(this.cookies)));
    const keeper = new SessionKeeper(this.recycleAfter, this.maxBrowserRestarts, openFresh);
    await keeper.open();
    try {
      // Fail fast if the session is meant to be authenticated but is logged out.
      const authenticated =
        this.openSession != null || (await resolveCookies(this.cookies)) != null;
      if (authenticated && !(await isLoggedIn(keeper.context))) {
        throw new FbSessionError(
          "Facebook session is not logged in — the session cookie has likely " +
            "expired. Refresh the configured cookies, then re-run.",
        );
      }

      // One worker: claim the next channel, crawl it, repeat until the queue is
      // drained or we've decided to stop. `next++`/counter mutations are
      // synchronous, so single-threaded JS makes them race-free between awaits.
      const worker = async (): Promise<void> => {
        while (!aborted) {
          const i = next++;
          if (i >= channels.length) return;
          const ch = channels[i];

          // A channel the browser died on twice is skipped rather than
          // reported: nothing we'd say about it is true, and leaving it
          // unstamped keeps it at the front of the next crawl's queue. Note
          // that a retried channel re-streams whatever it had already found —
          // harmless, since events are upserted by id.
          let res: SourceResult;
          try {
            res = await keeper.run(`[${ch.type}] ${ch.url}`, (context) =>
              scrapeSource(
                context,
                ch.url,
                ch.type,
                nowTs,
                known,
                refetch,
                (id) => {
                  pastCount++;
                  listener?.onPast?.(id);
                },
                (ev) => {
                  eventsCount++;
                  listener?.onEvent?.(ev);
                },
                (id) => {
                  cancelledCount++;
                  listener?.onCancelled?.(id);
                },
              ),
            );
          } catch (err) {
            // Out of restart budget (or the browser wouldn't launch) — that's
            // fatal for the crawl, so let it out. Anything else cost us just
            // this one channel.
            if (!isBrowserGone(err)) throw err;
            const msg = `${ch.url}: the browser died twice here; skipping this source`;
            console.warn(`      ! ${msg}`);
            listener?.onError?.(msg);
            if (!aborted && next < channels.length) await sourcePause();
            continue;
          }
          // The session can die mid-crawl (FB rotates/revokes xs). Carrying on
          // would record every private group as empty, so fail the crawl like
          // the up-front check does — schedulers retry, then alert.
          if (res.loggedOut && authenticated) {
            throw new FbSessionError(
              `Facebook session logged out mid-crawl (at ${ch.url}) — the ` +
                "session cookie has likely expired. Run `npm run fb:login`, then re-run.",
            );
          }
          console.log(`  • [${ch.type}] ${ch.url} → ${res.events.length} event(s)`);
          for (const e of res.errors) {
            console.warn(`      ! ${e}`);
            listener?.onError?.(e);
          }
          listener?.onSourceComplete?.(res);

          if (res.throttled && ++throttledCount >= this.throttleLimit && !aborted) {
            aborted = true;
            console.warn(
              `⚠ Facebook appears to be throttling (${this.throttleLimit} channels ` +
                "returned no parseable events). Stopping early; the next crawl will continue.",
            );
          }
          // Pace requests; skip the pause if we're stopping or out of work.
          if (!aborted && next < channels.length) await sourcePause();
        }
      };

      const workers = Math.min(this.concurrency, channels.length);
      await Promise.all(Array.from({ length: workers }, () => worker()));

      // Freshness pass: re-visit a bounded slice of already-stored events to
      // catch edits the crawl above structurally cannot see. Runs last, in the
      // same session, sequentially and paced — it's pure extra request volume,
      // so it must never compete with discovering genuinely new events. Skipped
      // entirely when the crawl already looked throttled.
      const refs = input.refreshRefs
        ? typeof input.refreshRefs === "function"
          ? await input.refreshRefs()
          : input.refreshRefs
        : [];
      if (refs.length > 0 && throttledCount === 0) {
        console.log(`Re-checking ${refs.length} stored event(s) for changes…`);
        for (const ref of refs) {
          // Best-effort by design: the channels are already crawled and
          // persisted, so a browser that can't be kept alive for the re-check
          // ends the pass rather than the crawl. The rest stay due and get
          // re-checked next time.
          let res: RefreshResult;
          try {
            res = await keeper.run(`re-check of event ${ref.fbid}`, (context) =>
              refreshEvent(context, ref, nowTs),
            );
          } catch (err) {
            console.warn(
              `⚠ Stopping the freshness re-check after ${refreshedCount} of ` +
                `${refs.length} event(s): ${(err as Error).message}`,
            );
            listener?.onError?.(
              `freshness re-check stopped early: ${(err as Error).message}`,
            );
            break;
          }
          refreshedCount++;
          listener?.onRefresh?.(res);
          await sourcePause(1500, 3500);
        }
      } else if (refs.length > 0) {
        console.warn(
          `⚠ Skipping the freshness re-check of ${refs.length} event(s) — ` +
            "this crawl looked throttled.",
        );
      }
    } finally {
      browserRestarts = keeper.restarts;
      await keeper.close();
    }

    if (browserRestarts > 0)
      console.warn(
        `⚠ The browser had to be restarted ${browserRestarts} time(s) during this crawl.`,
      );

    const summary: CrawlSummary = {
      channels,
      events: eventsCount,
      pastIds: pastCount,
      cancelled: cancelledCount,
      throttled: throttledCount > 0,
      refreshed: refreshedCount,
      browserRestarts,
    };
    await listener?.onCrawlComplete?.(summary);
    return summary;
  }

  /**
   * Schedule recurring crawls at the configured {@link FbClientOptions.frequency}.
   * Each tick runs `onTick` (default: {@link crawlOnce} with the constructor
   * defaults). Returns the node-cron task handle, or null if no/invalid
   * frequency is set. Overlapping ticks are skipped while a crawl is in flight.
   */
  start(onTick?: () => unknown | Promise<unknown>): ScheduledTask | null {
    if (!this.frequency) {
      console.error("[fb-client] no frequency configured; not scheduling");
      return null;
    }
    if (!cron.validate(this.frequency)) {
      console.error(`[fb-client] invalid schedule "${this.frequency}"; not scheduling`);
      return null;
    }
    const tick = onTick ?? (() => this.crawlOnce());
    console.log(`[fb-client] scheduled "${this.frequency}"`);
    this.task = cron.schedule(this.frequency, () => {
      if (this._running) {
        console.log("[fb-client] a crawl is already running; skipping this tick");
        return;
      }
      void Promise.resolve(tick()).catch((err) =>
        console.error("[fb-client] scheduled crawl failed:", err),
      );
    });
    return this.task;
  }

  /** Stop the scheduled crawls started by {@link start}. */
  stop(): void {
    void this.task?.stop();
    this.task = null;
  }
}
