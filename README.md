# FB Events Calendar

A small, **local-only** web app that scrapes Facebook events — from the **groups
you belong to** and from **organizers (pages/profiles) you choose to watch** —
and shows them in a calendar with **monthly** and **weekly** views.

Built in TypeScript: a [Fastify](https://fastify.dev) server serving a
[FullCalendar](https://fullcalendar.io) front end, a scraper built on
[`facebook-event-scraper`](https://github.com/francescov1/facebook-event-scraper),
and a SQLite store (Node's built-in `node:sqlite`).

## Why scraping (and why TypeScript)

Facebook has closed the official routes for this:

- The Graph API `/me/events` edge returns an empty set for any app not
  grandfathered in years ago, and `user_events` is no longer grantable.
- The **Facebook Groups API was removed in April 2024**, so `/{group-id}/events`
  no longer exists at any version.

The only maintained library anywhere that fetches event **lists** from groups,
pages and profiles with a logged-in session is `facebook-event-scraper`, which
is Node/TypeScript — hence the whole app is TypeScript.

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
cp .env.example .env        # then edit .env (see below)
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

## Scripts

| Script            | Purpose                                          |
| ----------------- | ------------------------------------------------ |
| `npm run dev`     | Run the web server with live reload (`tsx watch`)|
| `npm run scrape`  | One-shot scrape of the whole watchlist           |
| `npm run migrate` | Create the SQLite schema                         |
| `npm run build`   | Type-check and compile to `dist/`                |
| `npm start`       | Run the compiled server from `dist/`             |
| `npm test`        | Run the unit tests (Vitest)                      |

## How it works

```
scraper (facebook-event-scraper + your cookies)
   └─ groups[] + organizers[]  ──▶  normalize  ──▶  SQLite (upsert by fbid)
                                                       │
web (Fastify)  GET /api/events?start&end  ◀──reads────┘
               GET /            → FullCalendar page (month + week)
cron (in web process)  ──▶  re-scrape on a schedule
```

Events are upserted by Facebook event id, so re-scrapes refresh existing rows
and the archive keeps past events.

## Notes

- Facebook periodically changes its internal payloads, which can break the
  scraper; if a source suddenly returns zero events, update
  `facebook-event-scraper` to the latest version.
- Runs locally only — no deployment is configured.
