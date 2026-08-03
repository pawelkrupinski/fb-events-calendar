# FB Events Calendar

A small, **local-only** web app that scrapes Facebook events — from the **groups
you belong to** and from **organizers (pages/profiles) you choose to watch** —
and shows them in a calendar with **monthly** and **weekly** views.

Built in TypeScript: a [Fastify](https://fastify.dev) server serving a
[FullCalendar](https://fullcalendar.io) front end, a [Playwright](https://playwright.dev)
browser-driven scraper, and a SQLite store (Node's built-in `node:sqlite`).

## Why scraping (and why TypeScript)

Facebook has closed the official routes for this:

- The Graph API `/me/events` edge returns an empty set for any app not
  grandfathered in years ago, and `user_events` is no longer grantable.
- The **Facebook Groups API was removed in April 2024**, so `/{group-id}/events`
  no longer exists at any version.

So the app scrapes the logged-in site directly. Plain HTTP scrapers (including
the `facebook-event-scraper` npm library) are blocked by Facebook even with
valid session cookies — they get a 400 / login wall. A real browser session
with the same cookies works, so the scraper drives **Playwright** (headless
Chromium): it opens each source's events tab, collects the event links, and
visits each event to extract details.

## ⚠️ Risk & terms

Scraping Facebook violates its Terms of Service. For a single user pulling your
own groups + a handful of organizers a few times a day — human-paced, one
persistent session, no proxies — the practical risk is **low-to-medium** (worst
realistic case: a temporary re-login checkpoint). The scraper is deliberately
sequential and jittered, and the cron default is infrequent. **Use a low-stakes
account if account loss would matter to you.** This tool is for personal use
only.

## Setup

Requires **Node ≥ 22** (uses the built-in `node:sqlite`; Node 24+ recommended).

```bash
npm install
npx playwright install chromium   # one-time: the scraper drives a real browser
cp .env.example .env              # then edit .env (see below)
```

### 1. Facebook cookies

Private group / account events need your logged-in session. In a browser logged
into Facebook: **DevTools → Application → Cookies → https://www.facebook.com**,
copy the **values** of `c_user` and `xs` into `.env`:

```
FB_C_USER=100000000000000
FB_XS=...
```

These expire periodically — if scrapes start returning nothing, re-paste them.
(Public events scrape without cookies, but groups generally won't.)

**Or let it self-refresh.** Instead of hand-copying, log in once to a dedicated
Playwright profile and let a script keep `.env` fresh:

```
npm run fb:login     # opens a Chromium window — log in once (incl. 2FA)
npm run fb:refresh   # reloads FB, writes the current c_user/xs/datr into .env
```

`fb:refresh` is headless: it reloads Facebook in the persistent profile so the
server rotates a fresh `xs`, then copies the live cookies into `.env`. It exits
non-zero if the session has truly died, so the dead-session alert still fires —
at which point re-run `fb:login` once. The profile lives in `data/fb-profile`
(gitignored) and is separate from your everyday browser.

**This runs automatically.** Once you've done `fb:login`, every scrape — the
cron run, the admin "Skanuj teraz" / sync buttons, and the organizer "Pobierz
wydarzenia" on-demand fetch — refreshes the session from the profile first
(throttled to at most once per 10 min, best-effort, never blocks the scrape).
So in normal use the `.env` cookies keep themselves valid and you only touch
`fb:login` when the underlying login finally dies. `fb:refresh` remains the
manual/scheduled trigger if you want one.

### 2. Watchlist

Edit `watchlist.json` — full URLs or bare IDs/usernames. Remove the `EXAMPLE_`
placeholders:

```json
{
  "groups": ["https://www.facebook.com/groups/123456789"],
  "organizers": ["https://www.facebook.com/SomeVenuePage"]
}
```

## Usage

```bash
npm run migrate   # create the SQLite schema (data/events.db)
npm run scrape    # scrape all watchlist sources once → upsert into SQLite
npm run dev       # start the web server (http://127.0.0.1:9000)
```

Open <http://127.0.0.1:9000>, toggle **Month** / **Week**, click an event for
details and a link back to Facebook. Events are color-coded: blue = group,
pink = organizer.

The web server also runs an in-process scheduler (`CRON_SCHEDULE`, default
07:00/13:00/19:00 daily) that re-scrapes automatically. Set `CRON_ENABLED=false`
to disable and scrape manually instead.

## Configuration (`.env`)

| Variable        | Default              | Notes                                        |
| --------------- | -------------------- | -------------------------------------------- |
| `FB_C_USER`     | —                    | Facebook `c_user` cookie value               |
| `FB_XS`         | —                    | Facebook `xs` cookie value                   |
| `DB_PATH`       | `./data/events.db`   | SQLite file location                         |
| `PORT`          | `9000`               | Web server port                              |
| `HOST`          | `127.0.0.1`          | Bind address (localhost only by default)     |
| `CRON_SCHEDULE` | `0 7,13,19 * * *`    | Standard cron expression for auto-scrapes    |
| `CRON_ENABLED`  | `true`               | `false` disables the in-process scheduler    |
| `CATCHUP_ENABLED` | `true`             | Make up ticks missed to sleep/downtime, and retry killed runs |
| `CATCHUP_DELAY_MIN` | `2`              | Minutes before a catch-up scrape starts (debounces restart bursts) |
| `ALERT_EMAIL`   | —                    | Where failure alerts go; blank disables them |
| `ALERT_STALE_HOURS` | `24`             | Alert if no scheduled scrape succeeded in this long (`0` disables) |
| `RESEND_API_KEY` | —               | Resend API key; preferred transport when set |
| `SMTP_USER` / `SMTP_PASS` | —          | SMTP fallback (Gmail app password)           |

## Scripts

| Script            | Purpose                                          |
| ----------------- | ------------------------------------------------ |
| `npm run dev`     | Run the web server with live reload (`tsx watch`)|
| `npm run scrape`  | One-shot scrape of the whole watchlist           |
| `npm run sync`    | Incremental: scrape only newly-added sources, purge dropped ones |
| `npm run refresh` | Re-check stored events for changed/deleted/new dates (see below) |
| `npm run alert:test` | Send a test failure alert and report whether it was delivered |
| `npm run migrate` | Create the SQLite schema                         |
| `npm run build`   | Type-check and compile to `dist/`                |
| `npm start`       | Run the compiled server from `dist/`             |
| `npm test`        | Run the unit tests (Vitest)                      |

## How it works

```
scraper (Playwright headless Chromium + your cookies)
   └─ groups[] + organizers[]  ──▶  parse  ──▶  SQLite (upsert by fbid)
                                                       │
web (Fastify)  GET /api/events?start&end  ◀──reads────┘
               GET /            → FullCalendar page (month + week)
cron (in web process)  ──▶  re-scrape on a schedule
```

Events are upserted by Facebook event id, so re-scrapes refresh existing rows
and the archive keeps past events.

### Keeping stored events up to date

A crawl skips the detail page of any event it already has — that's what keeps
repeat runs cheap. The cost is that nothing an organizer changes *after* we
first store an event can reach us: a moved date, a cancelled occurrence, or a
new date added to a recurring series. Left alone, a recurring event freezes on
whatever dates it had the day it was first seen.

So every scheduled crawl ends with a **freshness pass** that re-opens a bounded,
prioritized slice of stored events and reconciles what it finds:

- **Date changed** → the row is updated in place.
- **New occurrence** of a recurring series → stored. Facebook only exposes a
  series' other dates on an event's own page (`comet_neighboring_siblings`),
  so re-opening the page is the *only* way to discover dates added later.
- **Occurrence deleted** → removed, but only after two consecutive re-checks
  agree it's gone. A throttled page looks exactly like a deleted one, and
  wrongly deleting a live event is worse than carrying a dead row for one crawl.
- **Series-root id** → folded away. `/events/<root>/` redirects to whichever
  occurrence is next, so a row stored under a root shows a date that silently
  changes out from under it; rows are always keyed by the id Facebook actually
  serves.

Which events get re-checked is a budget by lead time — imminent events are
verified often, distant ones rarely, and when the batch is saturated the
imminent ones win:

| Event starts within | Re-checked if not verified for |
| ------------------- | ------------------------------ |
| 2 days              | 6 hours                        |
| 7 days              | 24 hours                       |
| 30 days             | 3 days                         |
| later               | 14 days                        |

Run it on demand with `npm run refresh`, or against specific events with
`npx tsx src/scraper/run.ts --refresh <fbid> [<fbid>…]`.

### Knowing when the scraper dies

A stale calendar looks exactly like a quiet one, so failures are alerted rather
than left in the log:

- **Any failed scheduled scrape** is emailed, with an actionable hint where the
  cause is recognisable (a missing Playwright browser, a full disk, a locked
  database). This matters because most scrape failures are environmental and
  fail *silently* — the site keeps serving whatever it last scraped.
- **A dead Facebook session** keeps its old behaviour: one automatic retry
  after 5 minutes, alerting only if that retry also fails, so a transient
  logged-out blip doesn't page anyone.
- **No successful scrape in `ALERT_STALE_HOURS`** is the catch-all for failures
  that throw nothing at all — a hung crawl, a process killed mid-run, a
  scheduler that quietly stopped firing.
- **Interrupted runs are reaped.** A run row is only closed by the process that
  opened it, so a crash or a `tsx watch` reload mid-crawl strands it at
  "running" forever. Each row records its owning process, so a run whose owner
  is gone is closed immediately rather than after a timeout; a 2-hour age rule
  still backstops rows with no pid recorded.

Repeat alerts for the same fault are throttled to one per 12 hours (a *new*
fault always gets through immediately, and a clean run re-arms everything), so
a persistent problem doesn't train you to ignore the mail.

### Catching up on scrapes that never happened

The scheduler is an in-process timer, so it only fires while the server is awake
and alive, and node-cron never makes up a tick it missed. Two gaps follow, and
neither raises an error — which is why they used to surface only as a staleness
alert a day later:

- **The machine slept, or was off, through a scheduled tick.** A heartbeat
  notices the wall clock jumping ahead of the timer, and the same check runs at
  startup against the last run the scheduler actually began. If the schedule
  would have fired during the gap, a catch-up scrape is queued.
- **A tick fired but its process was killed mid-crawl.** At startup, runs whose
  owning process is gone are closed out and the scheduled crawl is retried.

The retry is a resume in practice. Sources are crawled stalest-first and each is
stamped the moment it finishes, so the ones the killed run covered now sort last
and the ones it never reached sort first; events are persisted as they stream
in, not at the end. A retry therefore continues roughly where the kill happened
instead of repeating the whole crawl — the database is the checkpoint.

Two guards keep this from making things worse. A queued catch-up is re-armed
rather than stacked, so a burst of restarts settles into one scrape
(`CATCHUP_DELAY_MIN`) instead of a queue of crawls that each get killed by the
next reload. And after `3` interrupted runs in 6 hours the retry stops and
alerts instead — at that point something is reliably killing crawls, and more
Facebook traffic won't fix it.

#### Getting the mail delivered

Alerts need one credential — there's no zero-config path that reaches Gmail,
because mail sent straight from a home IP with no SPF/DKIM is dropped or
spam-filed. Set **one** of these in `.env`:

| Transport | Setup | Notes |
| --------- | ----- | ----- |
| **Resend** (preferred) | Sign up at [resend.com](https://resend.com), paste the key from [resend.com/api-keys](https://resend.com/api-keys) into `RESEND_API_KEY` | One HTTPS POST, so it works where SMTP ports are blocked. Free tier is far above what alerting needs. The default `ALERT_FROM` needs no DNS setup, but only delivers to the address that owns the Resend account — point it at a verified domain to mail elsewhere. |
| **Gmail SMTP** | Enable 2FA, create an app password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords), set `SMTP_USER`/`SMTP_PASS` | No new account, but tied to Google's app-password policy. |

Then confirm it actually works:

```bash
npm run alert:test   # prints the chosen transport, sends a test alert, exits non-zero if it didn't land
```

> ⚠️ **With neither set, nothing is emailed.** Every alert goes to the server
> log and nowhere else — worse than no alerting, because it reads as "we'd have
> been told". The log line says `ALERT NOT DELIVERED` in that case, and
> `npm run alert:test` exits non-zero.

## Running as a service (macOS launchd)

The web server (which also drives the scrape schedule) runs as a per-user
launchd agent, plus a watchdog that covers the one failure `KeepAlive` can't.

Both plists are kept in this repo and copied into `~/Library/LaunchAgents/` to
install:

- **`com.kinowo.events.plist`** — the server itself. `WorkingDirectory` must be
  the project root so `dotenv` finds `.env`/`.env.local`.
- **`com.kinowo.events-watchdog.plist`** — runs `events-watchdog.sh` every 30s.

> ⚠️ launchd requires **absolute** paths, so the committed copies hardcode
> `/Users/pawel/projects/events`, `/Users/pawel/.events-logs/` and Homebrew's
> `/opt/homebrew/bin/node`. On any other machine or user, edit those three
> before bootstrapping — nothing detects a mismatch, the job just fails to
> start. (`events-watchdog.sh` itself is portable and needs no edits.)

```bash
cp com.kinowo.events*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kinowo.events.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.kinowo.events-watchdog.plist
launchctl print gui/$(id -u)/com.kinowo.events     # status
launchctl bootout gui/$(id -u)/com.kinowo.events   # stop
./tail-logs.sh                                     # follow both server logs
```

**Why the watchdog exists.** The server runs under `tsx watch` for live reload
on source edits. On a *crash*, though, `tsx watch` parks
("Waiting for file changes before restarting…") without exiting — so the
watcher process is still alive, `KeepAlive` never sees a dead job, and the
server stays silently down until someone edits a file. The watchdog probes the
port instead and `kickstart -k`s the job when nothing answers. Two probes 2s
apart avoid false positives during a legitimate reload.

Note this covers the *server* being down, not the scraper failing — that's what
the alerting above is for.

## Notes

- Facebook periodically changes its page markup, which can break the scraper;
  if a source suddenly returns zero events, the selectors in
  `src/scraper/facebook.ts` likely need updating.
- Runs on one machine as a launchd agent (see above); there's no remote
  deployment, and the DB is a local SQLite file.
