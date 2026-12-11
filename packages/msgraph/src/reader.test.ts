import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  attachmentPath, cut, getOnly, hostedContentPath, htmlToText, imageType, mailAttachments, mailMessages, mapLimit, MEDIA_MAX, readChatAround, readChatPage, readMailThread,
  readMedia, sameConversation, searchChats, searchMail, searchPhrase, toMailMessage, toReaderChat, toReaderMails, toReaderMessage, withRetry,
} from "./reader.js";

const here = dirname(fileURLToPath(import.meta.url));

const ME = "me-id";
const chat = (over: Record<string, unknown> = {}) => ({
  id: "19:abc@thread.v2",
  chatType: "oneOnOne",
  topic: null,
  webUrl: "https://teams.microsoft.com/l/chat/19%3Aabc/0",
  viewpoint: { lastMessageReadDateTime: "2026-12-04T10:00:00Z" },
  members: [{ displayName: "Me Test", userId: ME }, { displayName: "Jordan", userId: "a-id" }],
  lastMessagePreview: {
    id: "1796400000000",
    createdDateTime: "2026-12-04T11:00:00Z",
    from: { user: { id: "a-id", displayName: "Jordan" } },
    body: { contentType: "html", content: "<p>Can you look at <b>PR 12</b>?</p>" },
  },
  ...over,
});

test("htmlToText keeps paragraphs as lines, a link's address, and marks an image", () => {
  assert.equal(htmlToText("<p>one</p><p>two<br>three</p>"), "one\ntwo\nthree");
  assert.equal(htmlToText('<p>see <a href="https://x.test/pr/1">the PR</a></p>'), "see the PR (https://x.test/pr/1)");
  assert.equal(htmlToText('<a href="https://x.test/a">https://x.test/a</a>'), "https://x.test/a");
  assert.equal(htmlToText('<a href="javascript:alert(1)">click</a>'), "click");
  assert.equal(htmlToText('<p>look <img src="https://x.test/a.png" alt="shot"></p>'), "look [图片]");
  assert.equal(htmlToText('<img alt="🙂" itemtype="http://schema.skype.com/Emoji" src="x">ok'), "🙂ok");
  assert.equal(htmlToText("<ul><li>a</li><li>b</li></ul>"), "• a\n• b");
});

test("htmlToText drops style and script blocks, and decodes an entity once", () => {
  assert.equal(htmlToText("<style>p{color:red}</style><script>alert(1)</script><p>hi</p>"), "hi");
  assert.equal(htmlToText("a &amp;lt; b &lt;script&gt; &#128512; &#x4e2d; &nbsp;c"), "a &lt; b <script> 😀 中 c");
  assert.equal(htmlToText("&#55357; &#9999999; x"), "x");
});

test("cut counts characters, so an emoji is never left as half a pair", () => {
  assert.equal(cut("ab😀cd", 4), "ab😀…");
  assert.equal(cut("short", 10), "short");
});

test("a 1:1 chat is named for the other person, and is unread while his read mark is older than their message", () => {
  const row = toReaderChat(chat(), ME)!;
  assert.equal(row.title, "Jordan");
  assert.equal(row.kind, "1:1");
  assert.equal(row.lastText, "Can you look at PR 12?");
  assert.equal(row.lastId, "1796400000000");
  assert.equal(row.unread, true);
  assert.equal(row.lastFromMe, false);
  assert.equal(toReaderChat(chat({ viewpoint: { lastMessageReadDateTime: "2026-12-04T11:00:00Z" } }), ME)!.unread, false);
  assert.equal(toReaderChat(chat({ viewpoint: null }), ME)!.unread, true);
});

test("his own last message is never unread; a deleted one says so; a chat nobody wrote in is left out", () => {
  const mine = chat({ lastMessagePreview: { id: "1", createdDateTime: "2026-12-04T12:00:00Z", from: { user: { id: ME, displayName: "Me Test" } }, body: { contentType: "text", content: "ok" } } });
  assert.deepEqual([toReaderChat(mine, ME)!.unread, toReaderChat(mine, ME)!.lastFromMe], [false, true]);
  const gone = chat({ lastMessagePreview: { id: "2", createdDateTime: "2026-12-04T12:00:00Z", isDeleted: true, body: { content: "" } } });
  assert.equal(toReaderChat(gone, ME)!.lastText, "[已删除]");
  assert.equal(toReaderChat(chat({ lastMessagePreview: null }), ME), null);
});

test("a group chat uses its topic, else the others' names; a long list is counted", () => {
  assert.equal(toReaderChat(chat({ chatType: "group", topic: " 测试群一 " }), ME)!.title, "测试群一");
  const members = ["Me Test", "A", "B", "C", "D", "E"].map((n, i) => ({ displayName: n, userId: i ? `u${i}` : ME }));
  const row = toReaderChat(chat({ chatType: "group", members }), ME)!;
  assert.equal(row.title, "A、B、C、D 等 5 人");
  assert.equal(row.kind, "group");
});

test("a message becomes text with its file names; a quoted reply is not a file; an empty system row is dropped", () => {
  const msg = {
    id: "5", createdDateTime: "2026-12-04T11:00:00Z", messageType: "message",
    from: { user: { id: ME, displayName: "Me Test" } },
    body: { contentType: "html", content: '<attachment id="q1"></attachment><p>done</p>' },
    attachments: [{ id: "q1", contentType: "messageReference", name: null }, { id: "f1", contentType: "reference", name: "plan.docx" }],
  };
  assert.deepEqual(toReaderMessage(msg, ME), { id: "5", from: "Me Test", me: true, at: "2026-12-04T11:00:00Z", text: "done",
    attachments: [{ name: "plan.docx", kind: "file", size: 0, ref: "" }], system: false });
  assert.equal(toReaderMessage({ id: "6", createdDateTime: "x", messageType: "systemEventMessage", body: { content: "" } }, ME), null);
  const event = toReaderMessage({ id: "7", createdDateTime: "x", messageType: "systemEventMessage", eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } }, ME)!;
  assert.deepEqual([event.system, event.text], [true, "[callEnded]"]);
  assert.equal(toReaderMessage({ ...msg, deletedDateTime: "2026-12-04T12:00:00Z" }, ME)!.text, "[已删除]");
});

test("the inbox is one row per conversation: its newest mail, a count, the unread ones", () => {
  const mail = (id: string, conversationId: string, at: string, isRead: boolean, over: Record<string, unknown> = {}) => ({
    id, conversationId, receivedDateTime: at, isRead, subject: `s-${id}`, bodyPreview: " a\r\n b ", hasAttachments: false,
    from: { emailAddress: { name: "Morgan Reed", address: "morgan@example.org" } }, webLink: `https://outlook.office365.com/owa/?ItemID=${id}`, ...over,
  });
  const rows = toReaderMails([mail("3", "c1", "2026-12-04T12:00:00Z", false), mail("2", "c2", "2026-12-04T11:00:00Z", true), mail("1", "c1", "2026-12-04T10:00:00Z", false, { hasAttachments: true })]);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].id, rows[0].count, rows[0].unread, rows[0].hasAttachments, rows[0].preview], ["3", 2, 2, true, "a b"]);
  assert.deepEqual([rows[1].id, rows[1].count, rows[1].unread], ["2", 1, 0]);
});

test("a mail in a conversation shows only what it added; a draft is left out; his own address marks his replies", () => {
  const msg = {
    id: "9", receivedDateTime: "2026-12-04T12:00:00Z", hasAttachments: true,
    from: { emailAddress: { name: "Me Test", address: "Me@Example.test" } },
    uniqueBody: { contentType: "text", content: "Thanks, merged.\r\n" }, body: { contentType: "text", content: "Thanks, merged.\r\n> older" },
  };
  const row = toMailMessage(msg, "me@example.test")!;
  assert.deepEqual([row.text, row.me, row.attachments.length], ["Thanks, merged.", true, 1]);
  assert.equal(toMailMessage({ ...msg, isDraft: true }, "me@example.test"), null);
  assert.equal(toMailMessage({ ...msg, uniqueBody: { contentType: "text", content: "" } }, "")!.text, "Thanks, merged.\n> older");
  assert.equal(toMailMessage({ id: "10", receivedDateTime: "2026-12-04T12:00:00Z" }, "")!.text, "[没有正文]");
});

test("a conversation reads oldest first, and a mail he sent himself (in two folders) shows once", () => {
  const mail = (id: string, internetMessageId: string, at: string) => ({
    id, internetMessageId, receivedDateTime: at, from: { emailAddress: { address: "me@example.test" } }, uniqueBody: { contentType: "text", content: id },
  });
  const rows = mailMessages([mail("c", "<3@x>", "2026-12-04T12:00:00Z"), mail("b", "<2@x>", "2026-12-04T11:00:00Z"), mail("b2", "<2@x>", "2026-12-04T11:00:00Z"), mail("a", "<1@x>", "2026-12-04T10:00:00Z")], "me@example.test");
  assert.deepEqual(rows.map((r) => r.id), ["a", "b", "c"]);
});

const answers = (list: (string | Error)[]) => {
  let calls = 0;
  const run = async () => {
    const next = list[calls++];
    if (next instanceof Error) throw next;
    return next;
  };
  return { run, calls: () => calls };
};

test("a throttled or busy Graph answer is tried once more; any other error, and a second refusal, is not", async () => {
  const throttled = answers([new Error('Graph API 429: {"error":{"code":"TooManyRequests"}}'), "ok"]);
  assert.equal(await withRetry(throttled.run, 1), "ok");
  assert.equal(throttled.calls(), 2);
  const busy = answers([new Error("Graph API 503: busy"), new Error("Graph API 503: still busy"), "never"]);
  await assert.rejects(withRetry(busy.run, 1), /still busy/);
  assert.equal(busy.calls(), 2);
  const denied = answers([new Error("Graph API 403: Forbidden"), "never"]);
  await assert.rejects(withRetry(denied.run, 1), /403/);
  assert.equal(denied.calls(), 1);
  const signedOut = answers([new Error("SIGN_IN_REQUIRED: no cached token"), "never"]);
  await assert.rejects(withRetry(signedOut.run, 1), /SIGN_IN_REQUIRED/);
  assert.equal(signedOut.calls(), 1);
});

// --- search and opening at a message (the Ming HQ panel's search) -------------------------------------------------

/** A made-up Graph behind the reader's own get: answers by path, writes down each call. */
function fakeGet(answer: (path: string, params: Record<string, string>) => unknown) {
  const calls: { path: string; params: Record<string, string> }[] = [];
  const get = async (path: string, params: Record<string, string> = {}) => {
    calls.push({ path, params });
    return answer(path, params);
  };
  return { get, calls };
}

const msg = (id: string, at: string, text: string, over: Record<string, unknown> = {}) => ({
  id, createdDateTime: at, messageType: "message", from: { user: { id: "a-id", displayName: "Avery" } }, body: { contentType: "text", content: text }, ...over,
});

test("getOnly lets a GET to Graph through and refuses anything else before it is sent", async () => {
  const sent: string[] = [];
  const base = (async (input: unknown, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response("{}");
  }) as typeof fetch;
  const guarded = getOnly(base);
  await guarded("https://graph.microsoft.com/v1.0/me", { headers: { Authorization: "Bearer t" } });
  await guarded(new URL("https://graph.microsoft.com/v1.0/me/chats"), { method: "get" });
  for (const method of ["POST", "PATCH", "PUT", "DELETE", "post"]) {
    await assert.rejects(guarded("https://graph.microsoft.com/v1.0/me/sendMail", { method }), /read-only/, method);
  }
  await assert.rejects(guarded("https://graph.microsoft.com/v1.0/me", { body: "{}" }), /read-only/, "a GET with a body");
  await assert.rejects(guarded(new Request("https://graph.microsoft.com/v1.0/me/sendMail", { method: "POST", body: "{}" })), /read-only/, "a Request object");
  await assert.rejects(guarded("https://evil.example/v1.0/me"), /read-only/, "the token never goes to another host");
  await assert.rejects(guarded("https://graph.microsoft.com.evil.example/v1.0/me"), /read-only/);
  await assert.rejects(guarded("http://graph.microsoft.com/v1.0/me"), /read-only/, "never without TLS");
  assert.equal(sent.length, 2, "only the two GETs reached the network");
});

// That cli.js puts every read command behind getOnly is shown by running it: src/cli.test.ts.
test("the reader names no write method", () => {
  const reader = readFileSync(join(here, "reader.js"), "utf8");
  assert.doesNotMatch(reader, /method:\s*["'](POST|PATCH|PUT|DELETE)/i);
});

test("mapLimit runs at most `limit` at once and keeps each result in its place, a failure as its own", async () => {
  let now = 0;
  let most = 0;
  const results = await mapLimit([5, 1, 4, 2, 3, 0, 6, 7, 8, 9], 3, async (n) => {
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, n));
    now--;
    if (n === 4) throw new Error("four");
    return n * 10;
  });
  assert.equal(most, 3);
  assert.deepEqual(results.map((r) => (r.status === "fulfilled" ? r.value : "x")), [50, 10, "x", 20, 30, 0, 60, 70, 80, 90]);
});

test("search-chats reads the newest chats 8 at a time, matches plain text in any case, newest first; a chat that fails is counted", async () => {
  let now = 0;
  let most = 0;
  const chats = Array.from({ length: 20 }, (_, i) => chat({ id: `19:c${i}@thread.v2`, topic: `Chat ${i}` }));
  const { get, calls } = fakeGet(async (path, params) => {
    if (path === "/me") return { id: ME, displayName: "Me Test", mail: "me@example.test" };
    if (path === "/me/chats") return { value: [...chats, { id: "19:empty@thread.v2" }] };
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 5));
    now--;
    const n = Number(/c(\d+)@/.exec(decodeURIComponent(path))![1]);
    if (n === 3) throw new Error("Graph API 403: Forbidden");
    return { value: [
      msg(`${n}a`, `2026-12-0${1 + (n % 5)}T10:${String(n).padStart(2, "0")}:00Z`, `Lunch at 50%_OFF.* "Cafe" \\ 😀 ${n}`),
      msg(`${n}b`, "2026-11-01T10:00:00Z", "nothing here", { from: { user: { id: ME, displayName: "Me Test" } } }),
      { id: `${n}c`, createdDateTime: "2026-11-01T10:00:00Z", messageType: "systemEventMessage", eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } },
    ] };
  });
  const found = await searchChats('50%_off.* "cafe" \\ 😀', { chats: 40, per: 50, max: 5 }, get);
  assert.equal(most, 8, "never more than 8 chats read at once");
  assert.deepEqual([found.chats, found.failed, found.hits.length, found.more], [20, 1, 5, true]);
  const times = found.hits.map((h) => h.message.at);
  assert.deepEqual(times, [...times].sort().reverse(), "newest first");
  assert.ok(found.hits.every((h) => h.chat.id.startsWith("19:c") && h.chat.title.startsWith("Chat ") && h.message.text.includes('"Cafe"')));
  assert.equal(calls.find((c) => c.path === "/me/chats")!.params.$top, "40");
  const reads = calls.filter((c) => c.path.endsWith("/messages"));
  assert.equal(reads.length, 20, "each chat read once");
  assert.deepEqual([reads[0].params.$top, reads[0].params.$orderby], ["50", "createdDateTime desc"]);
  assert.equal((await searchChats("50.*off", {}, get)).hits.length, 0, "the words are text, not a pattern");
  assert.equal((await searchChats("call", {}, get)).hits.length, 0, "a system row ([callEnded]) is not a message");
});

test("search-chats that cannot read any chat is an error, not an empty answer", async () => {
  const { get } = fakeGet((path) => {
    if (path === "/me") return { id: ME };
    if (path === "/me/chats") return { value: [chat()] };
    throw new Error("Graph API 403: Forbidden");
  });
  await assert.rejects(searchChats("lunch", {}, get), /Graph API 403/);
});

test("search-mail asks Graph's own search for the words as one phrase, reads previews only, and leaves drafts out", async () => {
  assert.equal(searchPhrase('say "hi" \\ now'), '"say \\"hi\\" \\\\ now"');
  const mail = (id: string, over: Record<string, unknown> = {}) => ({
    id, conversationId: `c-${id}`, subject: `s-${id}`, receivedDateTime: "2026-12-04T10:00:00Z", bodyPreview: " lunch\r\n soon ",
    from: { emailAddress: { name: "Avery", address: "avery@example.test" } }, webLink: `https://outlook.office365.com/owa/?ItemID=${id}`, ...over,
  });
  const { get, calls } = fakeGet((path) => path === "/me" ? { id: ME, mail: "Me@Example.test" }
    : { value: [mail("m1"), mail("m2", { isDraft: true }), mail("m3", { from: { emailAddress: { name: "Me", address: "me@example.test" } } }), { id: "" }],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=25" });
  const found = await searchMail('say "hi" \\ now', 25, get);
  const call = calls.find((c) => c.path === "/me/messages")!;
  assert.equal(call.params.$search, '"say \\"hi\\" \\\\ now"');
  assert.equal(call.params.$top, "25");
  assert.equal(call.params.$orderby, undefined, "Graph refuses a sort with $search");
  assert.doesNotMatch(call.params.$select, /(^|,)(body|uniqueBody)(,|$)/);
  assert.deepEqual(found.items.map((m) => [m.id, m.me, m.preview, m.conversationId]), [["m1", false, "lunch soon", "c-m1"], ["m3", true, "lunch soon", "c-m3"]]);
  assert.equal(found.more, true);
  await searchMail("lunch", 500, get);
  assert.equal(calls.filter((c) => c.path === "/me/messages").at(-1)!.params.$top, "50", "never more than 50");
});

test("a chat opened at a message: the newest page when the message is in it, else the page that ends at it", async () => {
  const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => msg(`${from - i}`, new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - (50 - from + i) * 60_000).toISOString(), `m${from - i}`));
  const newest = page(50, 50); // 12:00 back to 11:11
  const { get, calls } = fakeGet((path, params) => path === "/me" ? { id: ME } : { value: params.$filter ? page(20, 50) : newest });
  const near = await readChatAround("19:c1@thread.v2", newest[30].createdDateTime, 50, get);
  assert.deepEqual([near.older, near.messages.length, near.messages[0].id, near.messages.at(-1)!.id], [false, 50, "1", "50"]);
  assert.equal(calls.filter((c) => c.path.endsWith("/messages")).length, 1);
  const hit = "2026-12-04T10:00:00.123Z";
  const far = await readChatAround("19:c1@thread.v2", hit, 50, get);
  const second = calls.filter((c) => c.path.endsWith("/messages")).at(-1)!;
  assert.equal(second.params.$filter, "createdDateTime lt 2026-12-04T10:00:00.124Z", "up to and with the message");
  assert.equal(second.params.$orderby, "createdDateTime desc", "Graph pages a chat newest first only");
  assert.deepEqual([far.older, far.messages[0].text, far.messages.at(-1)!.text], [true, "m-29", "m20"]);
  const short = fakeGet((path) => path === "/me" ? { id: ME } : { value: page(50, 10) });
  assert.equal((await readChatAround("19:c1@thread.v2", hit, 50, short.get)).older, false, "a chat with fewer messages than a page is all there");
  const none = fakeGet(() => ({ value: [] }));
  await assert.rejects(readChatAround("19:c1@thread.v2", "yesterday", 50, none.get), /bad --at/);
  assert.equal(none.calls.length, 0);
});

test("the read commands: a query that is too short or has a control character is refused; a lapsed sign-in exits 3", () => {
  const cache = mkdtempSync(join(tmpdir(), "msgraph-cli-"));
  const env = { PATH: process.env.PATH ?? "", HOME: cache, MSGRAPH_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", MSGRAPH_MCP_TENANT_ID: "organizations", MSGRAPH_MCP_CACHE_DIR: cache };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(here, "cli.js"), ...args], { encoding: "utf8", env, timeout: 15_000 });
  for (const q of ["a", "x".repeat(81), "a\u0007b", "a\nb"]) {
    const r = run("search-mail", "--q", q);
    assert.equal(r.status, 1, JSON.stringify(q));
    assert.match(r.stdout, /bad --q/);
  }
  for (const args of [["search-chats", "--q", "--prev"], ["search-mail", "--q", "lunch"], ["chat", "--chat", "19:c1@thread.v2", "--at", "2026-12-04T10:00:00Z"]]) {
    const r = run(...args);
    assert.equal(r.status, 3, `${args[0]}: ${r.stdout} ${r.stderr}`);
    assert.deepEqual([JSON.parse(r.stdout.trim().split("\n").pop()!).signIn], [true]);
  }
});

// --- images and attachments (the Ming HQ panel's conversation page) ------------------------------------------------

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const BMP = Buffer.from([0x42, 0x4d, 0, 0, 0, 0]);
const HOSTED = "aWQ9eF8wLXd1cy1kMTAtMTIzLHR5cGU9MSx1cmw9aHR0cHM6Ly91cy1hcGkuYXNtLnNreXBlLmNvbS92MS9vYmplY3RzLzAtd3VzLWQxMC0xMjMvdmlld3MvaW1nbw==";

test("a Teams message's own pictures become images it can fetch later; a picture from elsewhere and a file link stay what they are", () => {
  const src = `https://graph.microsoft.com/v1.0/chats/19:abc@thread.v2/messages/1796400000000/hostedContents/${HOSTED}/$value`;
  const m = toReaderMessage({
    id: "1796400000000", createdDateTime: "2026-12-04T11:00:00Z", messageType: "message", from: { user: { id: "a-id", displayName: "Avery" } },
    body: { contentType: "html", content: `<p>look</p><img src="${src}" width="300"><img src="${src}"><img src="https://evil.example/pixel.png">`
      + '<img src="https://graph.microsoft.com/v1.0/chats/x/messages/1/hostedContents/bad id!/$value">' },
    attachments: [{ id: "f1", contentType: "reference", name: "plan.docx", contentUrl: "https://contoso.sharepoint.com/plan.docx" }],
  }, ME)!;
  assert.deepEqual(m.attachments, [
    { name: "图片", kind: "image", size: 0, ref: `1796400000000.${HOSTED}` },
    { name: "plan.docx", kind: "file", size: 0, ref: "" },
  ], "one image per picture of its own (the same one twice is one), never an address from elsewhere");
  assert.equal(m.text, "look\n[图片][图片][图片][图片]");
  const odd = toReaderMessage({ id: "x1", createdDateTime: "2026-12-04T11:00:00Z", messageType: "message", body: { contentType: "html", content: `<img src="${src}">` } }, ME)!;
  assert.deepEqual(odd.attachments, [], "a message id that is not a number has no image to fetch");
});

test("a mail's attachments: kind by type, a size, an inline picture too; only a file attachment that is an image can be fetched", () => {
  const list = [
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT1=", name: "photo.JPG", contentType: "image/jpeg", size: 2400000, isInline: false },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT2=", name: "image001.png", contentType: "image/png", size: 9100, isInline: true },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT3=", name: "drawing.svg", contentType: "image/svg+xml", size: 800 },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "AAMkATT4=", name: "Fwd: note", contentType: null, size: 5000 },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT5=", name: "clip.mov", contentType: "video/quicktime", size: 7 },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "../x", name: "scan.png", contentType: "image/png", size: 7 },
    { "@odata.type": "#microsoft.graph.referenceAttachment", id: "AAMkATT6=", name: "deck.png", contentType: "image/png" },
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT7=", name: "IMG_2.heic", contentType: "image/heic", size: 9 },
    { name: "" }, null, { name: 7 },
  ];
  assert.deepEqual(mailAttachments("AAMkAGI2TG93AAA-_abcdefghijklmnop=", list), [
    { name: "photo.JPG", kind: "image", size: 2400000, ref: "AAMkAGI2TG93AAA-_abcdefghijklmnop=.AAMkATT1=" },
    { name: "image001.png", kind: "image", size: 9100, ref: "AAMkAGI2TG93AAA-_abcdefghijklmnop=.AAMkATT2=" },
    { name: "drawing.svg", kind: "file", size: 800, ref: "" },
    { name: "Fwd: note", kind: "file", size: 5000, ref: "" },
    { name: "clip.mov", kind: "video", size: 7, ref: "" },
    { name: "scan.png", kind: "image", size: 7, ref: "" },
    { name: "deck.png", kind: "image", size: 0, ref: "" },
    { name: "IMG_2.heic", kind: "image", size: 9, ref: "" },
  ], "only a file attachment that is a PNG, JPEG, GIF or WebP with ids of their shape gets a ref");
  assert.deepEqual(mailAttachments("short", [list[0]])[0].ref, "", "a mail id that is not a mail id gives no ref");
});

test("mail-thread looks up the attachments of the newest mails that have files or inline pictures, GETs only, never their bytes", async () => {
  const mail = (id: string, at: string, over: Record<string, unknown> = {}) => ({
    id, receivedDateTime: at, from: { emailAddress: { name: "Avery", address: "avery@example.test" } }, uniqueBody: { contentType: "text", content: id }, ...over,
  });
  const ids = Array.from({ length: 10 }, (_, i) => `AAMkAGI2TG93AAA-_abcdefghijk${String(i).padStart(4, "0")}=`);
  const thread = ids.map((id, i) => mail(id, `2026-12-04T1${i}:00:00Z`, { hasAttachments: true }));
  thread.push(mail("AAMkAGI2TG93AAA-_inlineonly00000=", "2026-12-04T21:00:00Z", { uniqueBody: { contentType: "text", content: "logo [cid:image001.png@01DA0000.00000000] hi" } }));
  thread.push(mail("AAMkAGI2TG93AAA-_plainmail000000=", "2026-12-04T22:00:00Z"));
  const { get, calls } = fakeGet((path) => {
    if (path === "/me") return { id: ME, mail: "me@example.test" };
    if (path.endsWith("/attachments")) return { value: [{ "@odata.type": "#microsoft.graph.fileAttachment", id: "AAMkATT1=", name: "a.png", contentType: "image/png", size: 10 }] };
    if (path === "/me/messages") return { value: thread };
    return { ...thread[0], conversationId: "c1", subject: "s", webLink: "" };
  });
  const read = await readMailThread(ids[0], get);
  const looked = calls.filter((c) => c.path.endsWith("/attachments"));
  assert.equal(looked.length, 8, "at most 8 lookups");
  assert.equal(looked[0].path, `/me/messages/${encodeURIComponent("AAMkAGI2TG93AAA-_inlineonly00000=")}/attachments`, "the newest first; an inline picture counts");
  assert.equal(looked[0].params.$select, "id,name,contentType,size,isInline", "names and sizes, never contentBytes");
  const byId = new Map(read.messages.map((m) => [m.id, m.attachments]));
  assert.deepEqual(byId.get(ids[9]), [{ name: "a.png", kind: "image", size: 10, ref: `${ids[9]}.AAMkATT1=` }]);
  assert.deepEqual(byId.get(ids[0]), ["附件在 Outlook 里看"], "past the lookups: the line that says there are files");
  assert.deepEqual(byId.get("AAMkAGI2TG93AAA-_plainmail000000="), []);
});

/** A made-up Graph answer to a bytes GET; `pulls` counts the chunks the reader took. */
function bytesAnswer(chunks: Buffer[], headers: Record<string, string> = {}, status = 200) {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[pulls++];
      if (next) controller.enqueue(new Uint8Array(next));
      else controller.close();
    },
  }, { highWaterMark: 0 });  // nothing is pulled until the reader asks
  return { response: new Response(body, { status, headers }), pulls: () => pulls };
}

test("an image is fetched as bytes and kept only when its first bytes say PNG, JPEG, GIF or WebP, whatever Graph calls it", async () => {
  for (const [bytes, mime] of [[PNG, "image/png"], [JPEG, "image/jpeg"], [GIF, "image/gif"], [WEBP, "image/webp"]] as const) {
    const paths: string[] = [];
    const got = await readMedia("/x/$value", async (path) => {
      paths.push(path);
      return bytesAnswer([bytes], { "content-type": "image/png" }).response;
    });
    assert.deepEqual([got.mime, got.data.length, paths], [mime, bytes.length, ["/x/$value"]]);
    assert.equal(imageType(bytes), mime);
  }
  for (const [bytes, why] of [[SVG, "an SVG can carry a script"], [BMP, "BMP is not shown"], [Buffer.from("<html>"), "a page is not an image"], [Buffer.alloc(0), "nothing"]] as const) {
    await assert.rejects(readMedia("/x/$value", async () => bytesAnswer([bytes], { "content-type": "image/svg+xml" }).response), /not an image/, why);
  }
  await assert.rejects(readMedia("/x/$value", async () => new Response("nope", { status: 404 })), /Graph API 404/);
});

test("an image over 15 MB is refused: by its stated size before a byte is read, else as soon as the bytes pass the cap", async () => {
  const stated = bytesAnswer([PNG], { "content-length": String(MEDIA_MAX + 1) });
  await assert.rejects(readMedia("/x/$value", async () => stated.response), /too big/);
  assert.equal(stated.pulls(), 0, "nothing read past the header");
  const mb = Buffer.alloc(1024 * 1024);
  const streamed = bytesAnswer([Buffer.concat([PNG, mb]), ...Array.from({ length: 30 }, () => mb)]);
  await assert.rejects(readMedia("/x/$value", async () => streamed.response), /too big/);
  assert.ok(streamed.pulls() <= 17, `stopped at the cap, not the end (${streamed.pulls()} chunks)`);
  const exact = await readMedia("/x/$value", async () => bytesAnswer([Buffer.concat([PNG, Buffer.alloc(MEDIA_MAX - PNG.length)])]).response);
  assert.equal(exact.data.length, MEDIA_MAX, "15 MB itself is fine");
  // The cap as a number of its own, so a cap raised in reader.ts fails here instead of moving the tests with it.
  const FIFTEEN_MB = 15 * 1024 * 1024;
  assert.equal(MEDIA_MAX, FIFTEEN_MB);
  const over = bytesAnswer([Buffer.concat([PNG, Buffer.alloc(FIFTEEN_MB + 1 - PNG.length)])]);
  await assert.rejects(readMedia("/x/$value", async () => over.response), /too big/, "one byte over 15 MB, with no stated size");
});

test("sameConversation: the mail itself, or one with the same conversationId; a mail of another conversation, or one without, is not", async () => {
  const asked: string[] = [];
  const get = async (path: string, params?: Record<string, string>) => {
    asked.push(`${path} ${params?.$select}`);
    const conv: Record<string, unknown> = { "/me/messages/A%2Fref%3D": "conv-1", "/me/messages/B": "conv-1", "/me/messages/C": "conv-2", "/me/messages/D": undefined };
    return { id: path, conversationId: conv[path] };
  };
  assert.equal(await sameConversation("A/ref=", "A/ref=", get), true);
  assert.deepEqual(asked, [], "the mail itself costs no call");
  assert.equal(await sameConversation("A/ref=", "B", get), true);
  assert.deepEqual(asked, ["/me/messages/A%2Fref%3D conversationId", "/me/messages/B conversationId"]);
  assert.equal(await sameConversation("A/ref=", "C", get), false);
  assert.equal(await sameConversation("A/ref=", "D", get), false, "no conversationId is no match");
  assert.equal(await sameConversation("D", "D2", async () => ({})), false, "two without one are not one conversation");
  await assert.rejects(sameConversation("A/ref=", "B", async () => { throw new Error("Graph API 404: gone"); }), /Graph API 404/);
});

test("the image paths: each id is one encoded path segment", () => {
  assert.equal(hostedContentPath("19:abc@thread.v2", "1796400000000", "a/b=="), "/chats/19%3Aabc%40thread.v2/messages/1796400000000/hostedContents/a%2Fb%3D%3D/$value");
  assert.equal(attachmentPath("AAMk/x+y=", "AAMk/z="), "/me/messages/AAMk%2Fx%2By%3D/attachments/AAMk%2Fz%3D/$value");
});

test("media: ids, a mail's --ref and --out checked before any token; a lapsed sign-in exits 3", () => {
  const cache = mkdtempSync(join(tmpdir(), "msgraph-cli-"));
  const env = { PATH: process.env.PATH ?? "", HOME: cache, MSGRAPH_MCP_CLIENT_ID: "00000000-0000-0000-0000-000000000000", MSGRAPH_MCP_TENANT_ID: "organizations", MSGRAPH_MCP_CACHE_DIR: cache };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(here, "cli.js"), ...args], { encoding: "utf8", env, timeout: 15_000 });
  const out = join(cache, "x.part");
  for (const args of [["media", "--chat", "19:abc@thread.v2", "--message", "1796400000000", "--content", HOSTED],
    ["media", "--chat", "19:abc@thread.v2", "--message", "../x", "--content", HOSTED, "--out", out],
    ["media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "-x", "--ref", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--out", out],
    ["media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "AAMkATT1=", "--ref", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--out", "relative.png"],
    ["media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "AAMkATT1=", "--out", out],
    ["media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "AAMkATT1=", "--ref", "../x", "--out", out],
    ["media", "--out", out]]) {
    const r = run(...args);
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}`);
    assert.equal(JSON.parse(r.stdout.trim().split("\n").pop()!).signIn, undefined, "refused before the sign-in is looked at");
  }
  assert.match(run("media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "AAMkATT1=", "--out", out).stdout, /--ref is required/);
  const r = run("media", "--message", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--attachment", "AAMkATT1=", "--ref", "AAMkAGI2TG93AAA-_abcdefghijklmnop=", "--out", out);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(existsSync(out), false, "no file without bytes");
});

// Graph's throttling guidance: wait the Retry-After seconds, because a call made while throttled still counts
// against the limit (learn.microsoft.com/graph/throttling). The 2026-12-04 chat list 429 cleared within 20 s.
test("a throttled read waits as long as Graph's Retry-After asks, and skips a retry it could not wait for", async () => {
  const throttled = (retryAfterMs: number) =>
    Object.assign(new Error('Graph API 429: {"error":{"code":"TooManyRequests"}}'), { retryAfterMs });
  const asked = answers([throttled(400), "ok"]);
  const start = Date.now();
  assert.equal(await withRetry(asked.run, 1), "ok");
  assert.ok(Date.now() - start >= 390, `retried after ${Date.now() - start} ms, Graph asked for 400`);
  assert.equal(asked.calls(), 2);
  const tooLong = answers([throttled(60_000), "never"]);
  const before = Date.now();
  await assert.rejects(withRetry(tooLong.run, 1), /429/);
  assert.equal(tooLong.calls(), 1);
  assert.ok(Date.now() - before < 1000, "a wait past the read's limit is not started");
});

test("a chat's page: the newest, or the one just older than a time; more only while a page comes back full", async () => {
  const page = (n: number) => Array.from({ length: n }, (_, i) => msg(`${100 - i}`, new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - i * 60_000).toISOString(), `m${100 - i}`));
  const { get, calls } = fakeGet((path, params) => path === "/me" ? { id: ME } : { value: params.$filter ? page(7) : page(40) });
  const newest = await readChatPage("19:c1@thread.v2", 40, "", get);
  assert.deepEqual([newest.more, newest.messages.length, newest.messages[0].id, newest.messages.at(-1)!.id], [true, 40, "61", "100"]);
  assert.equal(newest.oldest, "2026-12-04T11:21:00.000Z", "the page's oldest time, the cursor for the page before it");
  assert.equal(calls.at(-1)!.params.$filter, undefined);
  const older = await readChatPage("19:c1@thread.v2", 40, "2026-12-04T11:21:00.000Z", get);
  const asked = calls.filter((c) => c.path.endsWith("/messages")).at(-1)!;
  assert.equal(asked.params.$filter, "createdDateTime lt 2026-12-04T11:21:00.000Z", "strictly older than the oldest message shown");
  assert.equal(asked.params.$orderby, "createdDateTime desc");
  assert.deepEqual([older.more, older.messages.length], [false, 7], "a short page is the start of the chat");
  const none = fakeGet(() => ({ value: [] }));
  await assert.rejects(readChatPage("19:c1@thread.v2", 40, "last week", none.get), /bad --before/);
  assert.equal(none.calls.length, 0, "a bad time costs no read");
});

test("a chat opened at a message says whether older messages may be left", async () => {
  const page = (n: number) => Array.from({ length: n }, (_, i) => msg(`${n - i}`, new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - i * 60_000).toISOString(), "x"));
  const full = fakeGet((path) => path === "/me" ? { id: ME } : { value: page(50) });
  assert.equal((await readChatAround("19:c1@thread.v2", "2026-12-04T11:59:00Z", 50, full.get)).more, true);
  const short = fakeGet((path) => path === "/me" ? { id: ME } : { value: page(10) });
  assert.equal((await readChatAround("19:c1@thread.v2", "2026-12-04T11:59:00Z", 50, short.get)).more, false);
});

test("mail-thread: more while the sorted page is full; --before reads the 25 just older and nothing when there are none", async () => {
  const mail = (i: number) => ({
    id: `AAMkAGI2TG93AAA-_abcdefghijk${String(i).padStart(4, "0")}=`, receivedDateTime: new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - i * 3_600_000).toISOString(),
    from: { emailAddress: { name: "Avery", address: "avery@example.test" } }, uniqueBody: { contentType: "text", content: `mail ${i}` },
  });
  const first = mail(0).id;
  const answers = (list: unknown[], refuseSort = false) => fakeGet((path, params) => {
    if (path === "/me") return { id: ME, mail: "me@example.test" };
    if (path === "/me/messages") {
      if (refuseSort && params.$orderby) throw new Error("Graph API 400: InefficientFilter");
      return { value: list };
    }
    return { ...mail(0), conversationId: "c'1", subject: "s", webLink: "" };
  });
  const full = answers(Array.from({ length: 25 }, (_, i) => mail(i)));
  const newest = await readMailThread(first, full.get);
  assert.deepEqual([newest.more, newest.messages.length], [true, 25]);
  assert.equal(newest.oldest, "2026-12-03T12:00:00.000Z");
  const older = await readMailThread(first, full.get, "2026-12-03T11:00:00Z");
  const asked = full.calls.filter((c) => c.path === "/me/messages").at(-1)!;
  assert.equal(asked.params.$filter, "receivedDateTime lt 2026-12-03T11:00:00.000Z and conversationId eq 'c''1'");
  assert.equal(asked.params.$orderby, "receivedDateTime desc");
  assert.equal(older.more, true);
  const last = answers([mail(30), mail(31)]);
  assert.deepEqual([(await readMailThread(first, last.get, "2026-12-03T11:00:00Z")).messages.length, (await readMailThread(first, last.get)).more], [2, false]);
  const empty = answers([]);
  assert.deepEqual((await readMailThread(first, empty.get, "2026-12-03T11:00:00Z")).messages, [], "the opened mail is not shown again as an older one");
  // The unsorted fallback cannot be paged: the newest read says no more, an older page is the error.
  const unsorted = answers(Array.from({ length: 25 }, (_, i) => mail(i)), true);
  assert.equal((await readMailThread(first, unsorted.get)).more, false);
  await assert.rejects(readMailThread(first, unsorted.get, "2026-12-03T11:00:00Z"), /InefficientFilter/);
  await assert.rejects(readMailThread(first, unsorted.get, "soon"), /bad --before/);
});
