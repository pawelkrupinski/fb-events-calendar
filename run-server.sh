#!/bin/sh
# launchd entry point for com.kinowo.events. Starts the web server with its
# secrets pulled from the local Touch ID vault (namespace "events") instead of
# a .env/.env.local file. This shell is the vault's session anchor: it unlocks
# once (one Touch ID prompt per server start) and `secrets run` hands the keys
# to node as env vars.
#
# If the unlock is declined or times out (e.g. nobody at the Mac at login),
# the server still starts, just without alert credentials: alerts then go to
# the log only. Never exiting non-zero here keeps launchd KeepAlive from
# turning a missed prompt into a loop of prompts.
#
# Vault keys (all optional): RESEND_API_KEY, SMTP_USER, SMTP_PASS.
cd "$(dirname "$0")" || exit 1
SECRETS=/Users/pawel/.local/bin/secrets
NODE=/opt/homebrew/bin/node
TSX=node_modules/.bin/tsx

keys=""
if "$SECRETS" unlock events >/dev/null; then
  have=$("$SECRETS" list events)
  for k in RESEND_API_KEY SMTP_USER SMTP_PASS; do
    printf '%s\n' "$have" | grep -q "^$k " && keys="$keys $k"
  done
else
  echo "$(date '+%Y-%m-%dT%H:%M:%S') vault unlock for 'events' declined/failed: starting without alert credentials" >&2
fi

echo "$(date '+%Y-%m-%dT%H:%M:%S') run-server: vault keys for this start:${keys:- (none)}" >&2
if [ -n "$keys" ]; then
  # shellcheck disable=SC2086
  "$SECRETS" run events $keys -- "$NODE" "$TSX" watch src/web/server.ts
else
  "$NODE" "$TSX" watch src/web/server.ts
fi
