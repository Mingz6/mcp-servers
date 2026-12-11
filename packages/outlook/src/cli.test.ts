import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The built cli.js run the way the panel's reader runs it: a child process whose one JSON line comes back through a
// pipe, against a made-up Graph on 127.0.0.1. No sign-in is read (HOME and the token cache are a new empty folder)
// and nothing leaves this Mac.

const here = dirname(fileURLToPath(import.meta.url));

interface Seen { method: string; path: string; auth: string }

/** A Graph on a free local port; `answer` replies (or never does) by path. Every request is recorded. */
async function fakeGraph(answer: (path: string, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    seen.push({ method: req.method ?? "", path, auth: String(req.headers.authorization ?? "") });
    answer(path, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
  return { base, seen, close };
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

interface Run { code: number | null; stdout: string; stderr: string; ms: number }

/** cli.js with these args and settings; stdout read from the pipe as it comes. Killed after 30 s whatever happens. */
function cli(args: string[], settings: Record<string, string>): Promise<Run> {
  const home = mkdtempSync(join(tmpdir(), "outlook-cli-"));
  const env = { PATH: process.env.PATH ?? "", HOME: home, OUTLOOK_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", OUTLOOK_MCP_TENANT_ID: "consumers", OUTLOOK_MCP_CACHE_DIR: home, ...settings };
  const started = Date.now();
  const child = spawn(process.execPath, [join(here, "cli.js"), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  return new Promise((done) => child.on("close", (code) => {
    clearTimeout(killer);
    done({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), ms: Date.now() - started });
  }));
}

const MAIL_ID = "AAMkAGI2TG93AAA=";
const body = (i: number) => `第${i}封：` + "测试正文，Avery Stone 写给 Jordan Pike。".repeat(250);
const from = { emailAddress: { name: "Avery Stone", address: "avery@example.com" } };
const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 8, i)).toISOString();

test("mail-thread: a conversation far over a pipe's 64 KB reaches the reading side whole and parses", async () => {
  const thread = Array.from({ length: 25 }, (_, i) => ({
    id: `m${i}`, internetMessageId: `<m${i}@example.test>`, subject: "Sample Co 测试", from, receivedDateTime: at(i), sentDateTime: at(i),
    uniqueBody: { contentType: "text", content: body(i) }, bodyPreview: "", hasAttachments: false, isDraft: false,
  }));
  const graph = await fakeGraph((path, res) => {
    if (path === "/v1.0/me") return json(res, { mail: "me@example.test" });
    if (path === `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}`) {
      return json(res, { ...thread[24], id: MAIL_ID, conversationId: "conv-1", body: { contentType: "text", content: body(24) }, webLink: "https://outlook.live.com/owa/?ItemID=x" });
    }
    if (path === "/v1.0/me/messages") return json(res, { value: thread });
    json(res, { error: { code: "NotFound" } }, 404);
  });
  try {
    const run = await cli(["mail-thread", "--message-id", MAIL_ID], { OUTLOOK_HQ_GRAPH_BASE: graph.base });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(Buffer.byteLength(run.stdout) > 4 * 64 * 1024, `${Buffer.byteLength(run.stdout)} bytes`);
    assert.ok(run.stdout.endsWith("}\n"), "the line ends where it should");
    const read = JSON.parse(run.stdout);
    assert.equal(read.ok, true);
    assert.equal(read.messages.length, 25);
    assert.deepEqual(new Set(read.messages.map((m: { text: string }) => m.text)), new Set(thread.map((_, i) => body(i))));
    assert.ok(graph.seen.length >= 3);
    for (const s of graph.seen) {
      assert.equal(s.method, "GET");
      assert.equal(s.auth, "Bearer local-stand-in", "a stand-in, never a real token");
      assert.match(s.path, /^\/v1\.0\/me/);
    }
  } finally {
    await graph.close();
  }
});

test("mail-thread: a conversation Graph fails to list is exit 1 with the reason, not the one mail as the whole conversation", async () => {
  const graph = await fakeGraph((path, res) => {
    if (path === "/v1.0/me") return json(res, { mail: "me@example.test" });
    if (path === `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}`) {
      return json(res, { id: MAIL_ID, conversationId: "conv-1", subject: "Sample Co 测试", from, receivedDateTime: at(0), body: { contentType: "text", content: body(0) }, hasAttachments: false, isDraft: false, webLink: "" });
    }
    json(res, { error: { code: "InternalServerError" } }, 500);
  });
  try {
    const run = await cli(["mail-thread", "--message-id", MAIL_ID], { OUTLOOK_HQ_GRAPH_BASE: graph.base });
    assert.equal(run.code, 1, run.stdout + run.stderr);
    const answer = JSON.parse(run.stdout);
    assert.equal(answer.ok, false);
    assert.match(answer.error, /^Graph API 500/);
    assert.equal(answer.messages, undefined, "no part of the conversation is handed over as if it were all of it");
  } finally {
    await graph.close();
  }
});

test("a Graph that never answers is given up within the limit: exit 1 with the reason, no wait of 20 s", async () => {
  const graph = await fakeGraph(() => {
    // Never answers.
  });
  try {
    const run = await cli(["threads"], { OUTLOOK_HQ_GRAPH_BASE: graph.base, OUTLOOK_HQ_READ_LIMIT_MS: "500" });
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.match(JSON.parse(run.stdout).error, /^no answer from Graph in 0\.5 s$/);
    assert.ok(run.ms < 5000, `gave up after ${run.ms} ms`);
    assert.equal(graph.seen.length, 1, "it did ask");
  } finally {
    await graph.close();
  }
});

test("the fake Graph address is refused unless it is http://127.0.0.1:PORT, before any request or sign-in", async () => {
  const graph = await fakeGraph((_, res) => json(res, { value: [] }));
  const port = graph.base.split(":").pop();
  try {
    for (const base of ["https://graph.example.test", `http://localhost:${port}`, `http://127.0.0.2:${port}`, `https://127.0.0.1:${port}`,
      `${graph.base}/v1.0`, `${graph.base}@example.test`, "http://127.0.0.1", ` ${graph.base}`]) {
      const run = await cli(["threads"], { OUTLOOK_HQ_GRAPH_BASE: base, OUTLOOK_HQ_READ_LIMIT_MS: "3000" });
      assert.equal(run.code, 1, `${base}: ${run.stdout}`);
      const out = JSON.parse(run.stdout);
      assert.match(out.error, /OUTLOOK_HQ_GRAPH_BASE must be http:\/\/127\.0\.0\.1:PORT/, base);
      assert.equal(out.signIn, undefined, base);
    }
    assert.equal(graph.seen.length, 0);
  } finally {
    await graph.close();
  }
});

test("media: a picture of the conversation --ref names is written; one of another conversation is refused before its bytes are asked for", async () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  // A media id is 20 characters or more, like a real mail id.
  const REF = "AAMkAGI2TG93AAA-0000000=";
  const SAME = "AAMkAGI2TG93BBB-0000000=";
  const OTHER = "AAMkAGI2TG93CCC-0000000=";
  const conv: Record<string, string> = { [REF]: "conv-1", [SAME]: "conv-1", [OTHER]: "conv-2" };
  const graph = await fakeGraph((path, res) => {
    if (path.endsWith("/$value")) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(PNG);
    }
    const id = decodeURIComponent(path.replace(/^\/v1\.0\/me\/messages\//, ""));
    if (conv[id]) return json(res, { id, conversationId: conv[id] });
    json(res, { error: { code: "NotFound" } }, 404);
  });
  const dir = mkdtempSync(join(tmpdir(), "outlook-media-"));
  try {
    const ok = await cli(["media", "--message", SAME, "--attachment", "AQMkATT1=", "--ref", REF, "--out", join(dir, "same.png")], { OUTLOOK_HQ_GRAPH_BASE: graph.base });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { ok: true, mime: "image/png", bytes: PNG.length });
    assert.deepEqual(readFileSync(join(dir, "same.png")), PNG);
    assert.equal(graph.seen.filter((s) => s.path.endsWith("/$value")).length, 1);

    graph.seen.length = 0;
    const other = await cli(["media", "--message", OTHER, "--attachment", "AQMkATT1=", "--ref", REF, "--out", join(dir, "other.png")], { OUTLOOK_HQ_GRAPH_BASE: graph.base });
    assert.equal(other.code, 1, other.stdout + other.stderr);
    assert.deepEqual(JSON.parse(other.stdout), { ok: false, error: "not in this conversation", refused: true });
    assert.deepEqual(graph.seen.map((s) => [s.method, s.path]).sort(), [["GET", `/v1.0/me/messages/${encodeURIComponent(REF)}`], ["GET", `/v1.0/me/messages/${encodeURIComponent(OTHER)}`]].sort(),
      "the two conversation lookups, never the picture");
    assert.equal(existsSync(join(dir, "other.png")), false);
  } finally {
    await graph.close();
  }
});
