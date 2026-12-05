import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./index.js";

const HERE = fileURLToPath(new URL("./index.js", import.meta.url));

// One writer: texts of very different lengths, so a second writer on the same temp file would leave a tail.
const WRITER = `
const { writeFileAtomic } = await import(process.argv[1]);
const target = process.argv[2];
const start = Number(process.argv[3]);
while (Date.now() < start) {}
let failed = 0;
for (let i = 0; i < 150; i++) {
  const text = JSON.stringify({ pid: process.pid, i, pad: "x".repeat((i * 7919 + process.pid) % 20000) });
  try { await writeFileAtomic(target, text); } catch { failed++; }
}
process.exit(failed ? 1 : 0);
`;

function writer(target: string, start: number): Promise<number> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", WRITER, HERE, target, String(start)], (err) =>
      resolve(err ? ((err as NodeJS.ErrnoException).code as unknown as number) || 1 : 0),
    );
  });
}

test("three processes writing one file at the same moment never leave a text that cannot be parsed, and none fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "msgraph-atomic-"));
  const target = join(dir, "token-cache.json");
  const start = Date.now() + 400;
  const codes = await Promise.all([writer(target, start), writer(target, start), writer(target, start)]);
  assert.deepEqual(codes, [0, 0, 0], "a writer's rename found its temp file gone");
  const last = JSON.parse(await readFile(target, "utf-8"));
  assert.equal(typeof last.pid, "number");
  assert.deepEqual(await readdir(dir), ["token-cache.json"], "no temp file is left behind");
});

test("two writes from one process at once each use a temp file of their own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "msgraph-atomic-"));
  const target = join(dir, "cache.json");
  await Promise.all(Array.from({ length: 40 }, (_, i) => writeFileAtomic(target, JSON.stringify({ i, pad: "y".repeat(i * 500) }))));
  JSON.parse(await readFile(target, "utf-8"));
  assert.deepEqual(await readdir(dir), ["cache.json"]);
});
