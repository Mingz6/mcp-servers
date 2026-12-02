#!/usr/bin/env bash
# Loads nvm's Node and runs the one-way work-calendar copy (src/calendar-sync.ts). launchd calls
# it with TEAMS_MCP_CLIENT_ID / TEAMS_MCP_TENANT_ID already in the environment.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

# Calendar must be a live process before osascript talks to it. After a restart macOS restores
# Calendar hidden and counts it as running with no process behind it: AppleScript's own
# "is running" check passes and every run fails with -600 (11-28 to 12-01, 64 runs). pgrep
# looks at the process list, and `open` from a shell starts it in that state.
if ! pgrep -xq Calendar; then
  open -gj -a Calendar || true
  for _ in $(seq 1 40); do pgrep -xq Calendar && break; sleep 0.5; done
  sleep 3
fi

exec node "$SCRIPT_DIR/dist/calendar-sync.js" "$@"
