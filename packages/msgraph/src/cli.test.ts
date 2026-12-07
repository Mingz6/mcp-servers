import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The built cli.js run the way the panel's reader runs it, each read command through to its answer, with two stand-ins
// loaded by `node --import` before cli.js: a sign-in that never reads a token cache, and a global fetch that records
// every request and answers it here (nothing leaves this Mac). The sign-in, called by every Graph request after cli.js
// has set up its fetch, first tries a POST to sendMail through that same global fetch. Behind getOnly the POST is refused
// before it is sent; a command that runs without getOnly sends it, and the recorder sees it. That is the proof that
// every read command, media included, runs behind getOnly, whatever the line that installs it looks like.

const here = dirname(fileURLToPath(import.meta.url));
const hooks = typeof (nodeModule as { registerHooks?: unknown }).registerHooks === "function";

const FAKE_AUTH = `
import { appendFileSync } from "node:fs";
const log = (entry) => appendFileSync(process.env.CLI_TEST_LOG, JSON.stringify(entry) + "\\n");
export class AuthPendingError extends Error {}
export function createMsGraphAuth() {
  return {
    async getAccessToken() {
      try {
        await fetch("https://graph.microsoft.com/v1.0/me/sendMail", { method: "POST", body: "{}" });
        log({ probe: "sent" });
      } catch (err) {
        log({ probe: /^read-only/.test(String(err && err.message)) ? "refused" : "failed: " + String(err && err.message) });
      }
      return "local-stand-in";
    },
    async getAccessTokenInteractive() { throw new Error("no sign-in in a test"); },
    async clearTokenCache() {},
  };
}
`;

const PRELOAD = `
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const auth = pathToFileURL(process.env.CLI_TEST_AUTH).href;
registerHooks({
  resolve: (specifier, context, next) => (specifier === "mcp-msgraph-auth" ? { url: auth, shortCircuit: true } : next(specifier, context)),
});
const log = (entry) => appendFileSync(process.env.CLI_TEST_LOG, JSON.stringify(entry) + "\\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
globalThis.fetch = async (input, init = {}) => {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : String(input));
  log({ method: String(init.method ?? (request ? request.method : "GET")).toUpperCase(), url: url.href, body: (init.body ?? null) !== null || Boolean(request && request.body) });
  if (url.pathname.endsWith("/$value")) return new Response(PNG, { headers: { "content-type": "image/png" } });
  // A mail whose id says Other is of another conversation.
  const conversationId = url.pathname.includes("Other") ? "conv-2" : "conv-1";
  return Response.json({ value: [], id: "AAMkMail1=", mail: "me@example.test", displayName: "Me Test", subject: "Sample Co", conversationId });
};
`;

interface Entry { probe?: string; method?: string; url?: string; body?: boolean }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "msgraph-cli-"));
  writeFileSync(join(dir, "fake-auth.mjs"), FAKE_AUTH);
  writeFileSync(join(dir, "preload.mjs"), PRELOAD);
  let n = 0;
  /** cli.js with these args under the stand-ins; what it printed and every probe and request it made. */
  const run = (...args: string[]) => {
    const log = join(dir, `run-${++n}.log`);
    writeFileSync(log, "");
    const env = {
      PATH: process.env.PATH ?? "", HOME: dir, MSGRAPH_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", MSGRAPH_MCP_TENANT_ID: "organizations",
      MSGRAPH_MCP_CACHE_DIR: dir, CLI_TEST_LOG: log, CLI_TEST_AUTH: join(dir, "fake-auth.mjs"),
    };
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, "preload.mjs")).href, join(here, "cli.js"), ...args], { encoding: "utf8", env, timeout: 30_000 });
    const entries: Entry[] = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, probes: entries.filter((e) => e.probe).map((e) => e.probe!), requests: entries.filter((e) => e.method) };
  };
  return { dir, run };
}

const MAIL = "AAMkAGI2TG93AAA-_abcdefghijklmnop=";
const SAME = "AAMkAGI2TG93BBB-_abcdefghijklmnop=";
const OTHER = "AAMkAGI2TG93Other_abcdefghijklmn=";

test("every read command, media included, runs behind getOnly: a POST tried from inside it is refused, and only GETs to Graph go out", { skip: !hooks && "module.registerHooks needs Node 22.15 or later" }, () => {
  const { dir, run } = setup();
  const commands = [
    ["threads"],
    ["chat", "--chat", "19:abc@thread.v2"],
    ["chat", "--chat", "19:abc@thread.v2", "--at", "2026-12-04T11:00:00Z"],
    ["mail-thread", "--message-id", MAIL],
    ["search-chats", "--q", "Sample Co"],
    ["search-mail", "--q", "Sample Co"],
    ["media", "--chat", "19:abc@thread.v2", "--message", "1796400000000", "--content", "aWQ9eF8w", "--out", join(dir, "teams.png")],
    ["media", "--message", SAME, "--attachment", "AAMkATT1=", "--ref", MAIL, "--out", join(dir, "mail.png")],
  ];
  for (const args of commands) {
    const r = run(...args);
    const name = args.slice(0, 3).join(" ");
    assert.equal(r.status, 0, `${name}: ${r.stdout} ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout.trim().split("\n").pop()!).ok, true, name);
    assert.ok(r.probes.length >= 1, `${name}: the sign-in was asked`);
    assert.deepEqual([...new Set(r.probes)], ["refused"], `${name}: the POST from inside the command was refused before it was sent`);
    assert.ok(r.requests.length >= 1, name);
    for (const q of r.requests) {
      assert.equal(q.method, "GET", `${name}: ${q.method} ${q.url}`);
      assert.equal(q.body, false, name);
      assert.match(q.url!, /^https:\/\/graph\.microsoft\.com\/v1\.0\//, name);
    }
  }
  assert.equal(readFileSync(join(dir, "teams.png")).length, 12);
  assert.equal(readFileSync(join(dir, "mail.png")).length, 12);
});

test("media of a mail: the picture's mail must be --ref's conversation; another one is refused before its bytes are asked for", { skip: !hooks && "module.registerHooks needs Node 22.15 or later" }, () => {
  const { dir, run } = setup();
  const other = run("media", "--message", OTHER, "--attachment", "AAMkATT1=", "--ref", MAIL, "--out", join(dir, "other.png"));
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.deepEqual(JSON.parse(other.stdout), { ok: false, error: "not in this conversation", refused: true });
  assert.deepEqual(other.requests.filter((q) => q.url!.endsWith("/$value")), [], "no bytes asked for");
  assert.deepEqual(other.requests.map((q) => new URL(q.url!).pathname).sort(), [`/v1.0/me/messages/${encodeURIComponent(MAIL)}`, `/v1.0/me/messages/${encodeURIComponent(OTHER)}`].sort());
  assert.equal(existsSync(join(dir, "other.png")), false);

  const itself = run("media", "--message", MAIL, "--attachment", "AAMkATT1=", "--ref", MAIL, "--out", join(dir, "itself.png"));
  assert.equal(itself.status, 0, itself.stdout + itself.stderr);
  assert.deepEqual(itself.requests.map((q) => new URL(q.url!).pathname), [`/v1.0/me/messages/${encodeURIComponent(MAIL)}/attachments/AAMkATT1%3D/$value`], "the thread's own mail costs no lookup");
});
