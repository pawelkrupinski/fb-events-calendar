import cron, { type ScheduledTask } from "node-cron";
import { fbCookies } from "../config.js";
import type { AppEvent, SourceType } from "../models.js";
import {
  openSession,
  scrapeSource,
  refreshEvent,
  sourcePause,
  isLoggedIn,
  type RefreshResult,
  type SourceResult,
  type StoredEventRef,
} from "./facebook.js";
import { ensureFreshSession } from "./fb-session.js";

/**
 * Reusable Facebook events client.
 *
 * Given a set of groups and organizers, a {@link FbCrawlListener}, and a crawl
 * frequency, this watches those channels and notifies the listener of new
 * events as they're discovered. It owns the Facebook-specific machinery —
 * refreshing + opening the logged-in browser session, crawling each channel
 * with bounded concurrency, human-paced pauses, throttle back-off, and a
 * logged-out check — but knows nothing about how events are stored or what
 * "already known" means: callers inject that via {@link FbCrawlInput.knownIds}
 * and react to events via the listener.
 *
 * Typical use:
 * ```ts
 * const client = new FbClient({
 *   groups: [{ url, type: "group" }],
 *   organizers: [{ url, type: "organizer" }],
 *   listener: { onEvent: (ev) => console.log("new:", ev.title) },
 *   frequency: "0 *\/6 * * *",
 * });
 * client.start();                 // crawl on the schedule, notifying the listener
 * await client.crawlOnce();       // …or crawl once, ad hoc
 * ```
 *
 * The events project drives it via {@link FbClient.crawlOnce} with per-call
 * overrides (DB-backed channels, known-id set, and a persisting listener) — see
 * `run.ts`.
 */

/**
 * Thrown when a crawl can't proceed because the Facebook session is logged out
 * (an expired FB_XS is the usual cause). A distinct type so schedulers can tell
 * this apart from ordinary scrape errors and alert + retry on it.
 */
export class FbSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FbSessionError";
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
   * we recorded as over but that may have been rescheduled. See
   * `rescheduleCandidateIds`.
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
  /** True if any channel came back throttled (listed events, none parseable). */
  throttled: boolean;
  /** How many stored events the freshness pass re-visited. */
  refreshed: number;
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
}

export class FbClient {
  private readonly groups: FbChannel[];
  private readonly organizers: FbChannel[];
  private readonly listener?: FbCrawlListener;
  private readonly knownIds?: KnownIdsSource;
  private readonly frequency?: string;
  private readonly concurrency: number;
  private readonly throttleLimit: number;
  private task: ScheduledTask | null = null;
  private _running = false;

  constructor(opts: FbClientOptions = {}) {
    this.groups = opts.groups ?? [];
    this.organizers = opts.organizers ?? [];
    this.listener = opts.listener;
    this.knownIds = opts.knownIds;
    this.frequency = opts.frequency;
    this.concurrency = opts.concurrency ?? 1;
    this.throttleLimit = opts.throttleLimit ?? 2;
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
   * Opens ONE shared logged-in browser session for the whole batch and drives it
   * with {@link FbClientOptions.concurrency} workers pulling from a shared queue,
   * each owning its own page. Channels are crawled in the order given — order
   * them yourself (e.g. stalest first) before passing them in.
   *
   * @throws {FbSessionError} if FB cookies are configured but the session is
   * logged out (an expired FB_XS is the usual culprit) — otherwise every channel
   * quietly comes back empty and looks like the groups have no events.
   */
  async crawlOnce(input: FbCrawlInput = {}): Promise<CrawlSummary> {
    if (this._running) {
      throw new Error("FbClient: a crawl is already in progress");
    }
    this._running = true;
    const nowTs = input.nowTs ?? Math.floor(Date.now() / 1000);
    const listener = input.listener ?? this.listener;
    const channels = await this.resolveChannels(input.channels ?? this.channels());
    const known = await this.resolveKnown(input.knownIds ?? this.knownIds);
    const refetch = await this.resolveKnown(input.refetchIds);

    listener?.onCrawlStart?.(channels, nowTs);

    let eventsCount = 0;
    let pastCount = 0;
    let throttledCount = 0;
    let refreshedCount = 0;
    let aborted = false;
    let next = 0; // index of the next channel to claim (shared across workers)

    // Pull a freshly-rotated session out of the dedicated browser profile (if
    // logged in) and into .env + this process before opening the crawl session,
    // so an expired/rotated xs is recovered automatically. Best-effort and
    // throttled — see ensureFreshSession; if it can't help, the logged-out check
    // below still catches a dead session.
    await ensureFreshSession();

    const session = await openSession();
    try {
      // Fail fast if auth cookies are configured but the session is logged out.
      if (fbCookies() && !(await isLoggedIn(session.context))) {
        throw new FbSessionError(
          "Facebook session is not logged in — FB_XS has likely expired. Refresh " +
            "FB_C_USER/FB_XS (and optionally FB_DATR/FB_SB/FB_FR) in .env from a " +
            "browser where you're logged in, then re-run.",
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

          const res = await scrapeSource(
            session.context,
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
          );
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
          const res = await refreshEvent(session.context, ref, nowTs);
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
      await session.close();
      this._running = false;
    }

    const summary: CrawlSummary = {
      channels,
      events: eventsCount,
      pastIds: pastCount,
      throttled: throttledCount > 0,
      refreshed: refreshedCount,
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

// Re-exported so callers can wire a single import for both the engine and the
// per-source result shape it hands the listener.
export type { RefreshResult, SourceResult, StoredEventRef } from "./facebook.js";
