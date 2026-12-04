import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "brain-mcp-indexer-test-"));
process.env["BRAIN_MCP_LOG_DIR"] = tmpDir;

// Imported AFTER the log dir is set so the indexer's logger stays out of the real log.
const { walkMarkdownFiles } = await import("./indexer.js");

test.after(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function touch(rel: string): void {
  const abs = path.join(tmpDir, "root", rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, "# note\n");
}

test("walkMarkdownFiles skips git worktree copies of repos", async () => {
  for (const rel of [
    "notes.md",
    "sam/docs/design.md",
    "network/wtf-notes/readme.md",
    "worktrees/ecdb-5465/README.md",
    "college-connect.worktrees/5655/README.md",
    "sam-wt-5679/docs/design.md",
    "ecdb-wt-5025-relogin/README.md",
  ]) {
    touch(rel);
  }

  const found = (await walkMarkdownFiles(path.join(tmpDir, "root")))
    .map((f) => f.relativePath)
    .sort();

  assert.deepEqual(found, ["network/wtf-notes/readme.md", "notes.md", "sam/docs/design.md"]);
});
