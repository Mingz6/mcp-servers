import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMarker, MAIL_ID, markOnlyFetch } from "./mark-read.js";
import type { Fetch } from "./reader.js";

const here = dirname(fileURLToPath(import.meta.url));
const GRAPH = "https://graph.microsoft.com/v1.0";
const A = "AQMkADAwATM0MDAAMS1hYWFhAAAA-_0001=";
const B = "AQMkADAwATM0MDAAMS1hYWFhAAAA-_0002=";
const READ = '{"isRead":true}';

interface Call { url: URL; method: string; body: unknown; frozen: boolean }

function fakeGraph(answer: (url: URL, method: string) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, method: String(init.method), body: init.body, frozen: Object.isFrozen(init) && Object.isFrozen(init.headers) });
    const { status = 200, body } = answer(u, String(init.method));
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

test("markOnlyFetch lets a GET and the PATCH that sets isRead on one mail through, frozen, and refuses every other write before it is sent", async () => {
  const { fetch, calls } = fakeGraph(() => ({ body: {} }));
  const guarded = markOnlyFetch(fetch);
  await guarded(`${GRAPH}/me/messages/${encodeURIComponent(A)}?$select=id`, { headers: { Authorization: "Bearer t" } });
  await guarded(`${GRAPH}/me/messages/${encodeURIComponent(A)}`, { method: "PATCH", headers: { Authorization: "Bearer t" }, body: READ });
  assert.deepEqual(calls.map((c) => [c.method, c.body, c.frozen]), [["GET", undefined, true], ["PATCH", READ, true]]);
  const mailUrl = `${GRAPH}/me/messages/${encodeURIComponent(A)}`;
  const refused: [string, string, { method?: string; body?: string }][] = [
    ["send mail", `${GRAPH}/me/sendMail`, { method: "POST", body: "{}" }],
    ["reply", `${mailUrl}/reply`, { method: "POST", body: "{}" }],
    ["move", `${mailUrl}/move`, { method: "POST", body: '{"destinationId":"deleteditems"}' }],
    ["delete", mailUrl, { method: "DELETE" }],
    ["mark unread", mailUrl, { method: "PATCH", body: '{"isRead":false}' }],
    ["another field too", mailUrl, { method: "PATCH", body: '{"isRead":true,"subject":"x"}' }],
    ["the same meaning, other spelling", mailUrl, { method: "PATCH", body: '{ "isRead": true }' }],
    ["no body", mailUrl, { method: "PATCH" }],
    ["a query on the write", `${mailUrl}?x=1`, { method: "PATCH", body: READ }],
    ["a folder path", `${GRAPH}/me/mailFolders/inbox/messages/${encodeURIComponent(A)}`, { method: "PATCH", body: READ }],
    ["a path that climbs out", `${GRAPH}/me/messages/../sendMail`, { method: "PATCH", body: READ }],
    ["a POST of the same body", mailUrl, { method: "POST", body: READ }],
    ["a GET with a body", mailUrl, { body: "{}" }],
    ["another host", `https://evil.example/v1.0/me/messages/${encodeURIComponent(A)}`, { method: "PATCH", body: READ }],
    ["a host that starts like Graph", `https://graph.microsoft.com.evil.example/v1.0/me`, {}],
    ["no TLS", `http://graph.microsoft.com/v1.0/me`, {}],
  ];
  for (const [what, url, init] of refused) await assert.rejects(guarded(url, init), /^Error: mark-read: /, what);
  assert.equal(calls.length, 2, "nothing else reached the network");
});

test("mark-read marks the conversation's unread mails, one PATCH each; a read mail and a draft are left; the count comes back", async () => {
  const { fetch, calls } = fakeGraph((u, method) => {
    if (method === "PATCH") return { body: {} };
    if (u.pathname === "/v1.0/me/messages") return { body: { value: [{ id: A, isRead: false }, { id: B, isRead: false }, { id: "read-one", isRead: true }, { id: "draft-one", isRead: false, isDraft: true }] } };
    return { body: { id: A, conversationId: "conv'1", isRead: false } };
  });
  assert.equal(await createMarker({ fetch, token: async () => "tok" }).markMailRead(A), 2);
  const list = calls.find((c) => c.url.pathname === "/v1.0/me/messages")!;
  assert.equal(list.url.searchParams.get("$filter"), "conversationId eq 'conv''1'", "a quote in the id is doubled, so it stays one value");
  assert.deepEqual(calls.filter((c) => c.method === "PATCH").map((c) => [decodeURIComponent(c.url.pathname), c.body]),
    [[`/v1.0/me/messages/${A}`, READ], [`/v1.0/me/messages/${B}`, READ]]);
  assert.ok(calls.every((c) => c.frozen), "every request came through markOnlyFetch");
});

test("mark-read: a conversation Graph will not list marks the one mail; one already read marks nothing; a bad id asks nothing", async () => {
  const refuses = fakeGraph((u, method) => {
    if (method === "PATCH") return { body: {} };
    if (u.pathname === "/v1.0/me/messages") return { status: 400, body: { error: { code: "InefficientFilter" } } };
    return { body: { id: A, conversationId: "c1", isRead: false } };
  });
  assert.equal(await createMarker({ fetch: refuses.fetch, token: async () => "tok" }).markMailRead(A), 1);
  const read = fakeGraph((u) => (u.pathname === "/v1.0/me/messages" ? { body: { value: [{ id: A, isRead: true }] } } : { body: { id: A, conversationId: "c1", isRead: true } }));
  assert.equal(await createMarker({ fetch: read.fetch, token: async () => "tok" }).markMailRead(A), 0);
  assert.deepEqual(read.calls.filter((c) => c.method !== "GET"), []);
  const none = fakeGraph(() => ({ body: {} }));
  await assert.rejects(createMarker({ fetch: none.fetch, token: async () => "tok" }).markMailRead("short"), /bad --message-id/);
  assert.equal(none.calls.length, 0);
  assert.equal(MAIL_ID.test(A), true);
});

test("mark-read: a lapsed sign-in comes out as SIGN_IN_REQUIRED before any request; a refused PATCH is the error", async () => {
  const { fetch, calls } = fakeGraph(() => ({ body: {} }));
  await assert.rejects(createMarker({ fetch, token: async () => { throw new Error("SIGN_IN_REQUIRED: no cached token"); } }).markMailRead(A), /^Error: SIGN_IN_REQUIRED/);
  assert.equal(calls.length, 0);
  const denied = fakeGraph((u, method) => (method === "PATCH" ? { status: 403, body: { error: { code: "ErrorAccessDenied" } } } : { body: { id: A, isRead: false } }));
  await assert.rejects(createMarker({ fetch: denied.fetch, token: async () => "tok" }).markMailRead(A), /Graph API PATCH 403/);
});

test("mark-read cannot reach the send helpers: it never imports graph.ts, and names one write method", () => {
  const source = readFileSync(join(here, "mark-read.js"), "utf8");
  assert.doesNotMatch(source, /from\s+["']\.\/graph\.js["']|import\(["']\.\/graph\.js/);
  assert.doesNotMatch(source, /["'](POST|PUT|DELETE)["']/);
});

test("cli mark-read against a made-up Graph: the PATCHes it sends carry isRead true and nothing else; a bad id is refused before any request", async () => {
  const seen: { method: string; path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      seen.push({ method: req.method ?? "", path, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "PATCH") return res.end("{}");
      res.end(JSON.stringify(path === "/v1.0/me/messages" ? { value: [{ id: A, isRead: false }, { id: B, isRead: false }] } : { id: A, conversationId: "c1", isRead: false }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = (args: string[]) => new Promise<{ code: number | null; stdout: string }>((done) => {
    const home = mkdtempSync(join(tmpdir(), "outlook-mark-"));
    const env = { PATH: process.env.PATH ?? "", HOME: home, OUTLOOK_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", OUTLOOK_MCP_TENANT_ID: "consumers", OUTLOOK_MCP_CACHE_DIR: home, OUTLOOK_HQ_GRAPH_BASE: base };
    const child = spawn(process.execPath, [join(here, "cli.js"), ...args], { env, stdio: ["ignore", "pipe", "ignore"] });
    const out: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (code) => {
      clearTimeout(killer);
      done({ code, stdout: Buffer.concat(out).toString("utf8") });
    });
  });
  try {
    const ok = await run(["mark-read", "--message-id", A]);
    assert.equal(ok.code, 0, ok.stdout);
    assert.deepEqual(JSON.parse(ok.stdout), { ok: true, marked: 2 });
    assert.deepEqual(seen.filter((s) => s.method !== "GET"), [
      { method: "PATCH", path: `/v1.0/me/messages/${encodeURIComponent(A)}`, body: READ },
      { method: "PATCH", path: `/v1.0/me/messages/${encodeURIComponent(B)}`, body: READ },
    ]);
    const asked = seen.length;
    for (const bad of [["mark-read"], ["mark-read", "--message-id", "short"], ["mark-read", "--message-id", `${A}/../../sendMail`]]) {
      const r = await run(bad);
      assert.equal(r.code, 1, bad.join(" "));
      assert.equal(JSON.parse(r.stdout).ok, false);
    }
    assert.equal(seen.length, asked, "a bad id asked nothing");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
