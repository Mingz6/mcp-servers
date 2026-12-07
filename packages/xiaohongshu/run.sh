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
# Never when .venv is a symlink: --clear empties the folder the link points to (another clone's venv, a shared one).
if [ ! -x .venv/bin/python ] || [ ! -x .venv/bin/pip ]; then
  if [ -L .venv ]; then
    echo "run.sh: .venv is a symlink to $(readlink .venv) with no working bin/python and bin/pip; not rebuilding it," \
      "since that would empty the folder it points to. Repair that venv, or remove the link to get a venv of its own." >&2
    exit 1
  fi
  python3 -m venv --clear .venv >&2
fi
if [ ! -f "$STAMP" ] || [ requirements.txt -nt "$STAMP" ]; then
  .venv/bin/pip install -q -r requirements.txt >&2
  touch "$STAMP"
fi

exec .venv/bin/python mcp_server.py
