# mcp-flywheel

MCP server for flywheel knowledge aggregation — repo tracking, change detection, and growth-score discovery.

## Tools

| Tool | Purpose |
|------|---------|
| `flywheel_list_repos` | List all tracked repos (active + retired sections) |
| `flywheel_check_updates` | Check repos for new commits since last check |
| `flywheel_get_changes` | Get detailed diff/changelog for a specific repo |
| `flywheel_add_repo` | Add a new GitHub repo to the watchlist |
| `flywheel_remove_repo` | Hard-delete a repo (prefer retire) |
| `flywheel_retire_repo` | Retire a repo — stop checking, keep history |
| `flywheel_scout` | Full scout cycle: check all repos + discover new ones |
| `flywheel_search` | Search GitHub ranked by growth score (stars/day) |

## Setup

The GitHub tools need a `GITHUB_TOKEN` env var with `public_repo` scope: set it in the server's `mcp.json` entry, or in `packages/flywheel/.env`, which `run.sh` reads. Without it the server still starts: `flywheel_list_repos`, `flywheel_retire_repo` and `flywheel_remove_repo` work, and a tool that calls GitHub returns an error that says the token is missing.

```bash
npm run build
# Add to mcp.json or run directly:
GITHUB_TOKEN=ghp_xxx node dist/index.js
```

Tests: `npm test`. Each test starts the server over stdio with GitHub stubbed and a temp `HOME`, so nothing reaches the network or your real watchlist.

## Config

Watchlist stored at `~/.config/flywheel/repos.json`. The server manages this file — add/remove/retire repos via the MCP tools. Writes go to a temp file and are renamed into place, one change at a time per server. A repo is tracked once, under `https://github.com/{owner}/{repo}`, whatever spelling of its URL was added, and each name is used by one repo only.

## Growth Score

`growth_score = total_stars / days_since_creation`

Filters out repos younger than 7 days (noise) and below 50 stars (weekend projects). Both thresholds are configurable per-search.
