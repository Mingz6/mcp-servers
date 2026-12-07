#!/bin/bash
# Run the xiaohongshu MCP server
set -euo pipefail
cd "$(dirname "$0")"

# Install when there is no venv or requirements.txt changed since the last install. Checking only for the
# folder left a venv built with mcp 2.x running past the mcp<2 pin (2026-09-20), and the server failed
# every start until 12-06. pip prints to stderr: stdout is the MCP channel.
STAMP=.venv/.requirements-installed

# Build the venv again, stamp and all, when it can't run: a `python3 -m venv` cut off before ensurepip leaves
# bin/python with no pip, and a Homebrew upgrade can remove the python that bin/python links to.
if [ ! -x .venv/bin/python ] || [ ! -x .venv/bin/pip ]; then
  python3 -m venv --clear .venv >&2
fi
if [ ! -f "$STAMP" ] || [ requirements.txt -nt "$STAMP" ]; then
  .venv/bin/pip install -q -r requirements.txt >&2
  touch "$STAMP"
fi

exec .venv/bin/python mcp_server.py
