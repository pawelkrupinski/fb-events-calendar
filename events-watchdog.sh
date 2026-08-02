#!/bin/sh
# Health check for com.kinowo.events.
#
# The main job runs `tsx watch src/web/server.ts` under launchd KeepAlive.
# `tsx watch` gives live reload on source edits, but on a CRASH it parks
# ("Waiting for file changes before restarting...") without exiting -- so
# the watcher process stays alive, KeepAlive never sees a dead job, and the
# server is silently down until someone edits a file.
#
# This script (run periodically via com.kinowo.events-watchdog) detects that
# state by probing the port. If the server isn't accepting connections, it
# kickstarts (-k = kill + restart) the whole job, which respawns tsx fresh
# and rebinds the port. Two probes 2s apart avoid false positives during the
# brief window of a legitimate reload.

# Match the server's .env defaults; override from the environment if you've
# changed HOST/PORT there. Absolute tool paths because launchd hands a script a
# minimal environment, not a login shell's.
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-9001}"
LABEL="${LABEL:-com.kinowo.events}"
# The GUI domain is per-user, so derive the uid rather than hardcoding it —
# otherwise this only ever works on the machine it was written on.
UID_="$(/usr/bin/id -u)"

check() { /usr/bin/nc -z -G 1 "$HOST" "$PORT" >/dev/null 2>&1; }

if check; then exit 0; fi
sleep 2
if check; then exit 0; fi

echo "$(date '+%Y-%m-%dT%H:%M:%S') ${HOST}:${PORT} down -> kickstart ${LABEL}"
/bin/launchctl kickstart -k "gui/${UID_}/${LABEL}"
