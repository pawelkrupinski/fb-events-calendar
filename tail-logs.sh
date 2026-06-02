#!/usr/bin/env bash
# Tail both stdout and stderr logs of the com.kinowo.events web server (port 9001).
set -euo pipefail

LOG_DIR="$HOME/.events-logs"
OUT="$LOG_DIR/server.out.log"
ERR="$LOG_DIR/server.err.log"

# Create files if missing so tail -f doesn't error before the server writes.
touch "$OUT" "$ERR"

exec tail -n 50 -f "$OUT" "$ERR"
