import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createReader, cut, imageType, mailAttachments, mailMessages, MEDIA_MAX, readOnlyFetch, searchPhrase, toMailMessage, toReaderMails, withRetry, type Fetch } from "./reader.js";

const here = dirname(fileURLToPath(import.meta.url));
const GRAPH = "https://graph.microsoft.com/v1.0";

interface Call { url: URL; method: string; headers: Record<string, string>; body: unknown }

/** A made-up Graph: answers by path, records every request as it reached the network. */
function fakeGraph(answer: (url: URL) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    const { status = 200, body } = answer(u);
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

const mail = (id: string, conversationId: string, at: string, over: Record<string, unknown> = {}) => ({
  id, conversationId, receivedDateTime: at, isRead: true, subject: `s-${id}`, bodyPreview: " a\r\n b ", hasAttachments: false,
  from: { emailAddress: { name: `Sender ${id}`, address: `${id}@example.test` } }, webLink: `https://outlook.live.com/owa/?ItemID=${id}`, ...over,
});

test("readOnlyFetch lets a GET to Graph through and refuses everything else before it is sent", async () => {
  const { fetch, calls } = fakeGraph(() => ({ body: { value: [] } }));
  const get = readOnlyFetch(fetch);
  await get(`${GRAPH}/me/messages`, { headers: { Authorization: "Bearer t" } });
  await get(`${GRAPH}/me/messages`, { method: "get" });
  for (const method of ["POST", "PATCH", "PUT", "DELETE", "post"]) {
    await assert.rejects(get(`${GRAPH}/me/sendMail`, { method }), /read-only/, method);
  }
  await assert.rejects(get(`${GRAPH}/me/messages`, { method: "GET", body: "{}" }), /read-only: a request with a body/);
  await assert.rejects(get("https://evil.example/v1.0/me", {}), /only Graph/, "the token never goes to another host");
  await assert.rejects(get("https://graph.microsoft.com.evil.example/v1.0/me", {}), /only Graph/);
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET"], "only the two GETs reached the network");
});

test("the inbox is one row per conversation: its newest mail, who wrote, a count, the unread ones, the newest 40", () => {
  const rows = toReaderMails([
    mail("3", "c1", "2026-12-04T12:00:00Z", { isRead: false }),
    mail("2", "c2", "2026-12-04T11:00:00Z"),
    mail("1", "c1", "2026-12-04T10:00:00Z", { isRead: false, hasAttachments: true }),
    mail("0", "c1", "2026-12-04T09:00:00Z", { from: { emailAddress: { name: "Sender 3", address: "x@example.test" } } }),
    { id: "no-date" },
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].id, rows[0].count, rows[0].unread, rows[0].hasAttachments, rows[0].preview, rows[0].people],
    ["3", 3, 2, true, "a b", ["Sender 3", "Sender 1"]]);
  assert.deepEqual([rows[1].id, rows[1].count, rows[1].unread, rows[1].link], ["2", 1, 0, "https://outlook.live.com/owa/?ItemID=2"]);
  const many = Array.from({ length: 90 }, (_, i) => mail(`m${i}`, `c${i}`, `2026-12-04T10:${String(i % 60).padStart(2, "0")}:00Z`));
  assert.equal(toReaderMails(many).length, 40);
});

test("a mail shows only what it added, its file names when they were looked up, and his own is marked", () => {
  const msg = {
    id: "9", receivedDateTime: "2026-12-04T12:00:00Z", hasAttachments: true,
    from: { emailAddress: { name: "Me Test", address: "Me@Example.test" } },
    uniqueBody: { contentType: "text", content: "Thanks.\r\n" }, body: { contentType: "text", content: "Thanks.\r\n> older" },
  };
  const plan = { name: "plan.pdf", kind: "file" as const, size: 10, ref: "" };
  assert.deepEqual(toMailMessage(msg, "me@example.test", [plan]), { id: "9", from: "Me Test", me: true, at: "2026-12-04T12:00:00Z", text: "Thanks.", attachments: [plan], system: false });
  assert.deepEqual(toMailMessage(msg, "")!.attachments, ["附件在 Outlook 里看"], "not looked up: a line says there are files");
  assert.equal(toMailMessage({ ...msg, isDraft: true }, ""), null, "a draft is not part of the conversation");
  assert.equal(toMailMessage({ id: "10", receivedDateTime: "2026-12-04T12:00:00Z" }, "")!.text, "[没有正文]");
  assert.equal(toMailMessage({ ...msg, uniqueBody: { contentType: "html", content: "<p>hi <b>there</b></p><script>x()</script>" } }, "")!.text, "hi there");
  const MAIL = "AQMkADAwATM0MDAAMS1iNTcwLWI2NTEtMDACLTAwCgBGAAAD-abc=";
  assert.deepEqual(mailAttachments(MAIL, [
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AQMkATT1=", name: "a.pdf", contentType: "application/pdf", size: 300 },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AQMkATT2=", name: "logo.png", contentType: "image/png", size: 9100, isInline: true },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AQMkATT3=", name: "IMG_1.HEIC", contentType: "application/octet-stream", size: 2_000_000 },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AQMkATT4=", name: "x.svg", contentType: "image/svg+xml", size: 5 },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "AQMkATT5=", name: "fwd.png", contentType: "image/png", size: 5 },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "-AQMk", name: "y.gif", contentType: "image/gif", size: -1 },
    { name: "" }, { name: 7 }, null, { name: "x".repeat(300), contentType: "text/plain" }]),
  [
    { name: "a.pdf", kind: "file", size: 300, ref: "" },
    { name: "logo.png", kind: "image", size: 9100, ref: `${MAIL}.AQMkATT2=` },
    { name: "IMG_1.HEIC", kind: "image", size: 2_000_000, ref: "" },
    { name: "x.svg", kind: "file", size: 5, ref: "" },
    { name: "fwd.png", kind: "image", size: 5, ref: "" },
    { name: "y.gif", kind: "image", size: 0, ref: "" },
    { name: `${"x".repeat(119)}…`, kind: "file", size: 0, ref: "" },
  ], "an inline picture is an image too; only a file attachment with ids of their shape, and not HEIC, can be fetched");
  const rows = mailMessages([mail("b", "c", "2026-12-04T11:00:00Z", { internetMessageId: "<2@x>" }), mail("b2", "c", "2026-12-04T11:00:00Z", { internetMessageId: "<2@x>" }),
    mail("a", "c", "2026-12-04T10:00:00Z", { internetMessageId: "<1@x>" })], "");
  assert.deepEqual(rows.map((r) => r.id), ["a", "b"], "oldest first, a mail in two folders once");
});

test("cut counts characters, so an emoji is never left as half a pair", () => {
  assert.equal(cut("ab😀cd", 4), "ab😀…");
});

test("threads is one GET of the inbox, newest first, the fields a row needs and no body", async () => {
  const { fetch, calls } = fakeGraph(() => ({ body: { value: [mail("2", "c2", "2026-12-04T11:00:00Z", { isRead: false })] } }));
  const reader = createReader({ fetch, token: async () => "tok", retryMs: 1 });
  const read = await reader.listThreads(80);
  assert.deepEqual(read.outlook.items.map((r) => [r.id, r.unread]), [["2", 1]]);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, "GET");
  assert.equal(call.url.pathname, "/v1.0/me/mailFolders/inbox/messages");
  assert.equal(call.url.searchParams.get("$top"), "80");
  assert.equal(call.url.searchParams.get("$orderby"), "receivedDateTime desc");
  assert.doesNotMatch(call.url.searchParams.get("$select")!, /(^|,)(body|uniqueBody)(,|$)/, "a list reads previews, not bodies");
  assert.equal(call.headers.Authorization, "Bearer tok");
  await reader.listThreads(500);
  assert.equal(calls[1].url.searchParams.get("$top"), "100", "never more than 100 mails");
});

test("mail-thread reads the conversation and the file names with GETs only, his replies marked, oldest first", async () => {
  const thread = [
    mail("m3", "conv'1", "2026-12-04T12:00:00Z", { uniqueBody: { contentType: "text", content: "third" }, hasAttachments: true }),
    mail("m4", "conv'1", "2026-12-04T09:00:00Z", { uniqueBody: { contentType: "text", content: "logo [cid:image001.png@01DA0000.00000000]" } }),
    mail("m2", "conv'1", "2026-12-04T11:00:00Z", { uniqueBody: { contentType: "text", content: "mine" }, from: { emailAddress: { name: "Me", address: "me@example.test" } } }),
    mail("m1", "conv'1", "2026-12-04T10:00:00Z", { uniqueBody: { contentType: "text", content: "first" }, hasAttachments: true }),
    mail("d", "conv'1", "2026-12-04T12:30:00Z", { isDraft: true, hasAttachments: true }),
  ];
  const { fetch, calls } = fakeGraph((u) => {
    if (u.pathname === "/v1.0/me") return { body: { userPrincipalName: "Me@Example.test" } };
    if (u.pathname === "/v1.0/me/messages/m3") return { body: { ...thread[0], subject: "Plans", webLink: "https://outlook.live.com/owa/?ItemID=m3" } };
    if (u.pathname === "/v1.0/me/messages") return { body: { value: thread } };
    if (u.pathname === "/v1.0/me/messages/m3/attachments") return { body: { value: [{ name: "plan.pdf", size: 10 }, { name: "sig.png", isInline: true, contentType: "image/png" }] } };
    if (u.pathname === "/v1.0/me/messages/m4/attachments") return { body: { value: [{ name: "image001.png", isInline: true, contentType: "image/png", size: 9 }] } };
    if (u.pathname === "/v1.0/me/messages/m1/attachments") return { status: 500, body: { error: "x" } };
    return { status: 404, body: {} };
  });
  const read = await createReader({ fetch, token: async () => "tok", retryMs: 1 }).readMailThread("m3");
  assert.equal(read.subject, "Plans");
  assert.equal(read.link, "https://outlook.live.com/owa/?ItemID=m3");
  assert.deepEqual(read.messages.map((m) => [m.id, m.text, m.me, m.attachments]),
    [["m4", "logo [cid:image001.png@01DA0000.00000000]", false, [{ name: "image001.png", kind: "image", size: 9, ref: "" }]],
      ["m1", "first", false, ["附件在 Outlook 里看"]], ["m2", "mine", true, []],
      ["m3", "third", false, [{ name: "plan.pdf", kind: "file", size: 10, ref: "" }, { name: "sig.png", kind: "image", size: 0, ref: "" }]]],
    "a mail with only an inline picture is looked up too (its text says [cid:…]); ids that are not ids give no ref");
  assert.ok(calls.every((c) => c.method === "GET" && c.body === undefined), "every request was a GET with no body");
  const list = calls.find((c) => c.url.pathname === "/v1.0/me/messages")!;
  assert.match(list.url.searchParams.get("$filter")!, /conversationId eq 'conv''1'$/, "a quote in the id is doubled, so it stays one value");
  assert.equal(list.headers.Prefer, 'outlook.body-content-type="text"');
  assert.deepEqual(calls.filter((c) => c.url.pathname.endsWith("/attachments")).map((c) => c.url.searchParams.get("$select")),
    ["id,name,contentType,size,isInline", "id,name,contentType,size,isInline", "id,name,contentType,size,isInline"], "names and sizes: never contentBytes, and none for a draft");
});

test("search-mail is one GET of Graph's own search for the words as one phrase: previews only, drafts left out, his own marked", async () => {
  assert.equal(searchPhrase('say "hi" \\ now'), '"say \\"hi\\" \\\\ now"');
  const { fetch, calls } = fakeGraph((u) => u.pathname === "/v1.0/me" ? { body: { userPrincipalName: "Me@Example.test" } }
    : { body: { value: [mail("m1", "c1", "2026-12-04T10:00:00Z"), mail("m2", "c2", "2026-12-04T09:00:00Z", { isDraft: true }),
      mail("m3", "c3", "2026-12-04T08:00:00Z", { from: { emailAddress: { name: "Me", address: "me@example.test" } } }), { id: "" }],
      "@odata.nextLink": `${GRAPH}/me/messages?$skip=25` } });
  const reader = createReader({ fetch, token: async () => "tok", retryMs: 1 });
  const found = await reader.searchMail('say "hi" \\ now', 25);
  assert.deepEqual(found.items.map((m) => [m.id, m.me, m.preview, m.conversationId, m.subject]), [["m1", false, "a b", "c1", "s-m1"], ["m3", true, "a b", "c3", "s-m3"]]);
  assert.equal(found.more, true);
  const call = calls.find((c) => c.url.pathname === "/v1.0/me/messages")!;
  assert.equal(call.url.searchParams.get("$search"), '"say \\"hi\\" \\\\ now"');
  assert.equal(call.url.searchParams.get("$top"), "25");
  assert.equal(call.url.searchParams.get("$orderby"), null, "Graph refuses a sort with $search");
  assert.doesNotMatch(call.url.searchParams.get("$select")!, /(^|,)(body|uniqueBody)(,|$)/, "previews, not bodies");
  assert.ok(calls.every((c) => c.method === "GET" && c.body === undefined));
  await reader.searchMail("lunch", 500);
  assert.equal(calls.filter((c) => c.url.pathname === "/v1.0/me/messages").at(-1)!.url.searchParams.get("$top"), "50", "never more than 50");
});

test("a conversation filter Graph refuses falls back, and last the one mail alone", async () => {
  const one = mail("m1", "c", "2026-12-04T10:00:00Z", { body: { contentType: "text", content: "whole" } });
  const { fetch, calls } = fakeGraph((u) => {
    if (u.pathname === "/v1.0/me") return { body: { mail: "me@example.test" } };
    if (u.pathname === "/v1.0/me/messages/m1") return { body: one };
    return { status: 400, body: { error: { code: "InefficientFilter" } } };
  });
  const read = await createReader({ fetch, token: async () => "tok", retryMs: 1 }).readMailThread("m1");
  assert.deepEqual(read.messages.map((m) => m.text), ["whole"]);
  assert.equal(calls.filter((c) => c.url.pathname === "/v1.0/me/messages").length, 2);
});

test("a lapsed sign-in comes out as SIGN_IN_REQUIRED before any request", async () => {
  const { fetch, calls } = fakeGraph(() => ({ body: {} }));
  const reader = createReader({ fetch, token: async () => { throw new Error("SIGN_IN_REQUIRED: no cached token"); }, retryMs: 1 });
  await assert.rejects(reader.listThreads(), /^Error: SIGN_IN_REQUIRED/);
  assert.equal(calls.length, 0);
});

test("a throttled or busy Graph answer is tried once more; any other error, and a second refusal, is not", async () => {
  let n = 0;
  const { fetch, calls } = fakeGraph(() => (n++ === 0 ? { status: 429, body: { error: "TooManyRequests" } } : { body: { value: [] } }));
  await createReader({ fetch, token: async () => "tok", retryMs: 1 }).listThreads();
  assert.equal(calls.length, 2);
  const busy = fakeGraph(() => ({ status: 503, body: "busy" }));
  await assert.rejects(createReader({ fetch: busy.fetch, token: async () => "tok", retryMs: 1 }).listThreads(), /Graph API 503/);
  assert.equal(busy.calls.length, 2);
  const denied = fakeGraph(() => ({ status: 403, body: "Forbidden" }));
  await assert.rejects(createReader({ fetch: denied.fetch, token: async () => "tok", retryMs: 1 }).listThreads(), /Graph API 403/);
  assert.equal(denied.calls.length, 1);
  let tries = 0;
  await assert.rejects(withRetry(async () => { tries++; throw new Error("SIGN_IN_REQUIRED: x"); }, 1), /SIGN_IN_REQUIRED/);
  assert.equal(tries, 1);
});

test("the reader cannot reach the send helpers: it never imports graph.ts", () => {
  const source = readFileSync(join(here, "reader.js"), "utf8");
  assert.doesNotMatch(source, /from\s+["']\.\/graph\.js["']|import\(["']\.\/graph\.js/);
  assert.doesNotMatch(source, /method:\s*["'](POST|PATCH|PUT|DELETE)/i);
});

test("an answer far over a pipe's 64 KB reaches the reading side whole", () => {
  // The child makes the 450 KB answer itself: Linux refuses any one argument over 128 KB (E2BIG), so the text can't
  // ride in -e, and CI runs on Linux.
  const chars = 150_000;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { emit } from ${JSON.stringify(join(here, "emit.js"))}; emit({ ok: true, text: "字".repeat(${chars}) });`], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  assert.equal(JSON.parse(run.stdout).text, "字".repeat(chars));
});

test("the read commands: a lapsed sign-in exits 3 with signIn, so the panel can tell it from an error", () => {
  const cache = mkdtempSync(join(tmpdir(), "outlook-cli-"));
  const env = { PATH: process.env.PATH ?? "", HOME: cache, OUTLOOK_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", OUTLOOK_MCP_TENANT_ID: "consumers", OUTLOOK_MCP_CACHE_DIR: cache };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(here, "cli.js"), ...args], { encoding: "utf8", env, timeout: 15_000 });
  for (const q of ["a", "x".repeat(81), "a\u0007b", "a\nb"]) {
    const r = run("search-mail", "--q", q);
    assert.equal(r.status, 1, JSON.stringify(q));
    assert.match(r.stdout, /bad --q/);
  }
  for (const args of [["threads"], ["mail-thread", "--message-id", "AAMkAGI2TG93AAA="], ["search-mail", "--q", "--prev"]]) {
    const r = run(...args);
    assert.equal(r.status, 3, `${args[0]}: ${r.stdout} ${r.stderr}`);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    assert.deepEqual([out.ok, out.signIn], [false, true]);
    assert.match(out.error, /^SIGN_IN_REQUIRED/);
  }
  const bad = run("mail-thread");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /--message-id is required/);
  assert.equal(run("threads", "--mails", "x").status, 1);
});

// --- one image, for the conversation page ---------------------------------------------------------------------------

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const MAIL_ID = "AQMkADAwATM0MDAAMS1iNTcwLWI2NTEtMDACLTAwCgBGAAAD-abc=";

/** A made-up Graph that answers a bytes GET; `pulls` counts the chunks the reader took. */
function bytesGraph(chunks: Buffer[], headers: Record<string, string> = {}, status = 200) {
  let pulls = 0;
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    calls.push({ url: new URL(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[pulls++];
        if (next) controller.enqueue(new Uint8Array(next));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status, headers });
  };
  return { fetch, calls, pulls: () => pulls };
}

test("an attached image: one GET of its bytes, kept only when its first bytes say PNG, JPEG, GIF or WebP", async () => {
  const g = bytesGraph([JPEG], { "content-type": "image/png" });
  const got = await createReader({ fetch: g.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMk/ATT1=");
  assert.deepEqual([got.mime, got.data.length], ["image/jpeg", JPEG.length], "by its bytes, not the header");
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].method, "GET");
  assert.equal(g.calls[0].url.href, `${GRAPH}/me/messages/${encodeURIComponent(MAIL_ID)}/attachments/AQMk-ATT1%3D/$value`);
  assert.equal(g.calls[0].headers.Authorization, "Bearer tok");
  for (const bytes of [Buffer.from("<svg onload=alert(1)>"), Buffer.from([0x42, 0x4d, 0, 0]), Buffer.alloc(0)]) {
    const bad = bytesGraph([bytes], { "content-type": "image/svg+xml" });
    await assert.rejects(createReader({ fetch: bad.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMkATT1="), /not an image/);
  }
  assert.equal(imageType(PNG), "image/png");
});

test("an attached image over 15 MB is refused: by its stated size before a byte is read, else at the cap", async () => {
  const stated = bytesGraph([PNG], { "content-length": String(MEDIA_MAX + 1) });
  await assert.rejects(createReader({ fetch: stated.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMkATT1="), /too big/);
  assert.equal(stated.pulls(), 0);
  const mb = Buffer.alloc(1024 * 1024);
  const streamed = bytesGraph([Buffer.concat([PNG, mb]), ...Array.from({ length: 30 }, () => mb)]);
  await assert.rejects(createReader({ fetch: streamed.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMkATT1="), /too big/);
  assert.ok(streamed.pulls() <= 17, `stopped at the cap (${streamed.pulls()} chunks)`);
  // The cap as a number of its own, so a cap raised in reader.ts fails here instead of moving the tests with it.
  const FIFTEEN_MB = 15 * 1024 * 1024;
  assert.equal(MEDIA_MAX, FIFTEEN_MB);
  const over = bytesGraph([Buffer.concat([PNG, Buffer.alloc(FIFTEEN_MB + 1 - PNG.length)])]);
  await assert.rejects(createReader({ fetch: over.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMkATT1="), /too big/, "one byte over, no stated size");
  const exact = bytesGraph([Buffer.concat([PNG, Buffer.alloc(FIFTEEN_MB - PNG.length)])]);
  const got = await createReader({ fetch: exact.fetch, token: async () => "tok", retryMs: 1 }).readMedia(MAIL_ID, "AQMkATT1=");
  assert.equal(got.data.length, FIFTEEN_MB, "15 MB itself is fine");
});

test("media: ids checked and --out required before any token; a lapsed sign-in exits 3 and writes no file", () => {
  const cache = mkdtempSync(join(tmpdir(), "outlook-cli-"));
  const env = { PATH: process.env.PATH ?? "", HOME: cache, OUTLOOK_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", OUTLOOK_MCP_TENANT_ID: "consumers", OUTLOOK_MCP_CACHE_DIR: cache };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(here, "cli.js"), ...args], { encoding: "utf8", env, timeout: 15_000 });
  const out = join(cache, "x.part");
  for (const args of [["media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--ref", MAIL_ID], ["media", "--message", "short", "--attachment", "AQMkATT1=", "--ref", MAIL_ID, "--out", out],
    ["media", "--message", MAIL_ID, "--attachment", "../x", "--ref", MAIL_ID, "--out", out], ["media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--ref", MAIL_ID, "--out", "rel.png"],
    ["media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--out", out], ["media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--ref", "../x", "--out", out]]) {
    const r = run(...args);
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}`);
    assert.equal(JSON.parse(r.stdout.trim().split("\n").pop()!).signIn, undefined);
  }
  assert.match(run("media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--out", out).stdout, /--ref is required/);
  const r = run("media", "--message", MAIL_ID, "--attachment", "AQMkATT1=", "--ref", MAIL_ID, "--out", out);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(existsSync(out), false);
});

test("sameConversation: the mail itself, or one with the same conversationId; a mail of another conversation, or one without, is not", async () => {
  const { fetch, calls } = fakeGraph((u) => {
    const conv: Record<string, string> = { [`/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}`]: "conv-1", "/v1.0/me/messages/B": "conv-1", "/v1.0/me/messages/C": "conv-2" };
    return { body: { conversationId: conv[u.pathname] } };
  });
  const reader = createReader({ fetch, token: async () => "tok", retryMs: 1 });
  assert.equal(await reader.sameConversation(MAIL_ID, MAIL_ID), true);
  assert.equal(calls.length, 0, "the mail itself costs no call");
  assert.equal(await reader.sameConversation(MAIL_ID, "B"), true);
  assert.deepEqual(calls.map((c) => [c.method, c.url.pathname, c.url.searchParams.get("$select")]),
    [["GET", `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}`, "conversationId"], ["GET", "/v1.0/me/messages/B", "conversationId"]]);
  assert.equal(await reader.sameConversation(MAIL_ID, "C"), false);
  assert.equal(await reader.sameConversation(MAIL_ID, "D"), false, "no conversationId is no match");
  assert.equal(await reader.sameConversation("D", "E"), false, "two without one are not one conversation");
  const gone = fakeGraph(() => ({ status: 404, body: { error: { code: "ErrorItemNotFound" } } }));
  await assert.rejects(createReader({ fetch: gone.fetch, token: async () => "tok", retryMs: 1 }).sameConversation(MAIL_ID, "B"), /Graph API 404/);
});

test("every request of every read goes through readOnlyFetch: what reaches the network carries its frozen GET", async () => {
  const seen: { path: string; method: string; frozen: boolean }[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, method: String(init.method), frozen: Object.isFrozen(init) && Object.isFrozen(init.headers) });
    if (u.pathname.endsWith("/$value")) return new Response(PNG);
    const body = u.pathname.endsWith("/attachments")
      ? { value: [{ id: "AQMkATT1=", name: "a.png", contentType: "image/png", size: 10 }] }
      : { ...mail(MAIL_ID, "conv-1", "2026-12-04T11:00:00Z", { hasAttachments: true }), mail: "me@example.test", value: [mail(MAIL_ID, "conv-1", "2026-12-04T11:00:00Z", { hasAttachments: true })] };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const reader = createReader({ fetch, token: async () => "tok", retryMs: 1 });
  await reader.listThreads();
  await reader.readMailThread(MAIL_ID);
  await reader.searchMail("Sample Co");
  await reader.readMedia(MAIL_ID, "AQMkATT1=");
  assert.equal(await reader.sameConversation(MAIL_ID, "AQMkOtherMail0000000000="), true);
  const paths = new Set(seen.map((s) => s.path));
  for (const path of ["/v1.0/me/mailFolders/inbox/messages", "/v1.0/me", `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}`, "/v1.0/me/messages",
    `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}/attachments`, `/v1.0/me/messages/${encodeURIComponent(MAIL_ID)}/attachments/AQMkATT1%3D/$value`, "/v1.0/me/messages/AQMkOtherMail0000000000%3D"]) {
    assert.ok(paths.has(path), `${path} was read`);
  }
  for (const s of seen) {
    assert.equal(s.method, "GET", s.path);
    assert.equal(s.frozen, true, `${s.path} came through readOnlyFetch`);
  }
});

// Made up. The EWS form, the one an Outlook web link carries in ItemID=, and the REST form Graph knows the same mail
// by: "/" becomes "-", "+" becomes "_". Graph decodes %2F back to "/" before it splits the path, so an ID that still
// has "/" or "+" in it 400s with "Resource not found for the segment".
const EWS_MAIL = "AQMkADAwATNi/ZmYAZC0x+ZGI5LTJi/NjktMDAC+LTAwCgBG==";
const REST_MAIL = "AQMkADAwATNi-ZmYAZC0x_ZGI5LTJi-NjktMDAC_LTAwCgBG==";
const EWS_OTHER = "AQMkADAwATNi/OTHER+ZGI5LTJi/NjktMDAC+LTAwCgBG==";
const REST_OTHER = "AQMkADAwATNi-OTHER_ZGI5LTJi-NjktMDAC_LTAwCgBG==";
const EWS_FILE = "AAMkAGUz/Y5QK+jAAABEgAQ=";
const REST_FILE = "AAMkAGUz-Y5QK_jAAABEgAQ=";

/** The paths a call sent, percent-decoded the way Graph does before it splits them on "/". */
const sentPaths = (calls: Call[]) => calls.map((c) => decodeURIComponent(c.url.pathname));

test("mail-thread sends the REST form of an ID with / and +: the mail, and its attachment list", async () => {
  const { fetch, calls } = fakeGraph((u) => {
    const path = decodeURIComponent(u.pathname);
    if (path === "/v1.0/me") return { body: { userPrincipalName: "me@example.test" } };
    if (path === `/v1.0/me/messages/${REST_MAIL}`) return { body: mail(REST_MAIL, "c1", "2026-12-04T10:00:00Z", { hasAttachments: true, uniqueBody: { contentType: "text", content: "hi" } }) };
    if (path === "/v1.0/me/messages") return { body: { value: [mail(REST_MAIL, "c1", "2026-12-04T10:00:00Z", { hasAttachments: true, uniqueBody: { contentType: "text", content: "hi" } })] } };
    if (path === `/v1.0/me/messages/${REST_MAIL}/attachments`) return { body: { value: [{ id: "A1", name: "a.pdf", size: 5 }] } };
    return { status: 400, body: { error: { message: "Resource not found for the segment" } } };
  });
  const read = await createReader({ fetch, token: async () => "tok", retryMs: 1 }).readMailThread(EWS_MAIL);
  assert.equal(read.messages.length, 1);
  assert.equal(read.messages[0].attachments.length, 1, "the attachment lookup reached Graph");
  for (const path of sentPaths(calls)) assert.doesNotMatch(path.replace(/^\/v1\.0\/me\/messages\//, "").split("/")[0], /[/+]/, path);
  assert.ok(sentPaths(calls).includes(`/v1.0/me/messages/${REST_MAIL}`));
  assert.ok(sentPaths(calls).includes(`/v1.0/me/messages/${REST_MAIL}/attachments`));
  assert.ok(calls.every((c) => !/%2F|\+/i.test(c.url.pathname)), "no / or + survives in any request path");
});

test("media sends the REST form of both the mail ID and the attachment ID", async () => {
  const g = bytesGraph([JPEG], {});
  await createReader({ fetch: g.fetch, token: async () => "tok", retryMs: 1 }).readMedia(EWS_MAIL, EWS_FILE);
  assert.equal(g.calls.length, 1);
  assert.equal(decodeURIComponent(g.calls[0].url.pathname), `/v1.0/me/messages/${REST_MAIL}/attachments/${REST_FILE}/$value`);
  assert.doesNotMatch(g.calls[0].url.pathname, /%2F|\+/i);
});

test("the conversation check sends the REST form of both mail IDs", async () => {
  const { fetch, calls } = fakeGraph((u) => ({ body: { conversationId: "conv-1" } }));
  const reader = createReader({ fetch, token: async () => "tok", retryMs: 1 });
  assert.equal(await reader.sameConversation(EWS_MAIL, EWS_OTHER), true);
  assert.deepEqual(sentPaths(calls).sort(), [`/v1.0/me/messages/${REST_MAIL}`, `/v1.0/me/messages/${REST_OTHER}`].sort());
  assert.ok(calls.every((c) => !/%2F|\+/i.test(c.url.pathname)));
});
