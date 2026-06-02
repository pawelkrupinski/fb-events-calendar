#!/usr/bin/env bash
# Live-tail the scrape log written by `npm run scrape`.
#
# A backgrounded scrape logs here:
#   nohup npm run scrape > ~/.events-logs/scrape.log 2>&1 &
# This follows that file. Pass a path to tail a different log.
set -euo pipefail

LOG="${1:-$HOME/.events-logs/scrape.log}"

# Create the file if missing so `tail -f` doesn't error before the scrape writes.
touch "$LOG"

echo "Tailing $LOG (Ctrl-C to stop)…" >&2
exec tail -n 50 -f "$LOG"
