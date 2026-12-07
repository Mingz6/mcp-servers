#!/usr/bin/env bash
# Loads nvm's Node and the account settings in .env (untracked, same values as the outlook-mingz6
# entry in mcp.json), then runs the unattended personal-mail sender (src/cli.ts) for outbox.py, and its two
# read commands (threads, mail-thread, search-mail, media) for the Ming HQ panel.
#
#   cli.sh login    sign in again, in a terminal (device code): what the panel says to run when the sign-in lapsed.
#                   `npm run login` alone does not load .env.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
if [ -f "$SCRIPT_DIR/.env" ]; then
    set -a
    \. "$SCRIPT_DIR/.env"
    set +a
fi

if [ "${1:-}" = "login" ]; then
    exec node "$SCRIPT_DIR/dist/login.js"
fi
exec node "$SCRIPT_DIR/dist/cli.js" "$@"
