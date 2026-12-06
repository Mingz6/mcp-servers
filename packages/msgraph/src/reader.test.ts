import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cut, getOnly, htmlToText, mailMessages, mapLimit, readChatAround, searchChats, searchMail, searchPhrase, toMailMessage, toReaderChat, toReaderMails,
  toReaderMessage, withRetry,
} from "./reader.js";

const here = dirname(fileURLToPath(import.meta.url));

const ME = "me-id";
const chat = (over: Record<string, unknown> = {}) => ({
  id: "19:abc@thread.v2",
  chatType: "oneOnOne",
  topic: null,
  webUrl: "https://teams.microsoft.com/l/chat/19%3Aabc/0",
  viewpoint: { lastMessageReadDateTime: "2026-12-04T10:00:00Z" },
  members: [{ displayName: "Ming", userId: ME }, { displayName: "Anthony", userId: "a-id" }],
  lastMessagePreview: {
    id: "1796400000000",
    createdDateTime: "2026-12-04T11:00:00Z",
    from: { user: { id: "a-id", displayName: "Anthony" } },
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
  assert.equal(row.title, "Anthony");
  assert.equal(row.kind, "1:1");
  assert.equal(row.lastText, "Can you look at PR 12?");
  assert.equal(row.lastId, "1796400000000");
  assert.equal(row.unread, true);
  assert.equal(row.lastFromMe, false);
  assert.equal(toReaderChat(chat({ viewpoint: { lastMessageReadDateTime: "2026-12-04T11:00:00Z" } }), ME)!.unread, false);
  assert.equal(toReaderChat(chat({ viewpoint: null }), ME)!.unread, true);
});

test("his own last message is never unread; a deleted one says so; a chat nobody wrote in is left out", () => {
  const mine = chat({ lastMessagePreview: { id: "1", createdDateTime: "2026-12-04T12:00:00Z", from: { user: { id: ME, displayName: "Ming" } }, body: { contentType: "text", content: "ok" } } });
  assert.deepEqual([toReaderChat(mine, ME)!.unread, toReaderChat(mine, ME)!.lastFromMe], [false, true]);
  const gone = chat({ lastMessagePreview: { id: "2", createdDateTime: "2026-12-04T12:00:00Z", isDeleted: true, body: { content: "" } } });
  assert.equal(toReaderChat(gone, ME)!.lastText, "[已删除]");
  assert.equal(toReaderChat(chat({ lastMessagePreview: null }), ME), null);
});

test("a group chat uses its topic, else the others' names; a long list is counted", () => {
  assert.equal(toReaderChat(chat({ chatType: "group", topic: " Build Team PRs " }), ME)!.title, "Build Team PRs");
  const members = ["Ming", "A", "B", "C", "D", "E"].map((n, i) => ({ displayName: n, userId: i ? `u${i}` : ME }));
  const row = toReaderChat(chat({ chatType: "group", members }), ME)!;
  assert.equal(row.title, "A、B、C、D 等 5 人");
  assert.equal(row.kind, "group");
});

test("a message becomes text with its file names; a quoted reply is not a file; an empty system row is dropped", () => {
  const msg = {
    id: "5", createdDateTime: "2026-12-04T11:00:00Z", messageType: "message",
    from: { user: { id: ME, displayName: "Ming" } },
    body: { contentType: "html", content: '<attachment id="q1"></attachment><p>done</p>' },
    attachments: [{ id: "q1", contentType: "messageReference", name: null }, { id: "f1", contentType: "reference", name: "plan.docx" }],
  };
  assert.deepEqual(toReaderMessage(msg, ME), { id: "5", from: "Ming", me: true, at: "2026-12-04T11:00:00Z", text: "done", attachments: ["plan.docx"], system: false });
  assert.equal(toReaderMessage({ id: "6", createdDateTime: "x", messageType: "systemEventMessage", body: { content: "" } }, ME), null);
  const event = toReaderMessage({ id: "7", createdDateTime: "x", messageType: "systemEventMessage", eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } }, ME)!;
  assert.deepEqual([event.system, event.text], [true, "[callEnded]"]);
  assert.equal(toReaderMessage({ ...msg, deletedDateTime: "2026-12-04T12:00:00Z" }, ME)!.text, "[已删除]");
});

test("the inbox is one row per conversation: its newest mail, a count, the unread ones", () => {
  const mail = (id: string, conversationId: string, at: string, isRead: boolean, over: Record<string, unknown> = {}) => ({
    id, conversationId, receivedDateTime: at, isRead, subject: `s-${id}`, bodyPreview: " a\r\n b ", hasAttachments: false,
    from: { emailAddress: { name: "Jack", address: "jack@x.test" } }, webLink: `https://outlook.office365.com/owa/?ItemID=${id}`, ...over,
  });
  const rows = toReaderMails([mail("3", "c1", "2026-12-04T12:00:00Z", false), mail("2", "c2", "2026-12-04T11:00:00Z", true), mail("1", "c1", "2026-12-04T10:00:00Z", false, { hasAttachments: true })]);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].id, rows[0].count, rows[0].unread, rows[0].hasAttachments, rows[0].preview], ["3", 2, 2, true, "a b"]);
  assert.deepEqual([rows[1].id, rows[1].count, rows[1].unread], ["2", 1, 0]);
});

test("a mail in a conversation shows only what it added; a draft is left out; his own address marks his replies", () => {
  const msg = {
    id: "9", receivedDateTime: "2026-12-04T12:00:00Z", hasAttachments: true,
    from: { emailAddress: { name: "Ming", address: "Ming@X.test" } },
    uniqueBody: { contentType: "text", content: "Thanks, merged.\r\n" }, body: { contentType: "text", content: "Thanks, merged.\r\n> older" },
  };
  const row = toMailMessage(msg, "ming@x.test")!;
  assert.deepEqual([row.text, row.me, row.attachments.length], ["Thanks, merged.", true, 1]);
  assert.equal(toMailMessage({ ...msg, isDraft: true }, "ming@x.test"), null);
  assert.equal(toMailMessage({ ...msg, uniqueBody: { contentType: "text", content: "" } }, "")!.text, "Thanks, merged.\n> older");
  assert.equal(toMailMessage({ id: "10", receivedDateTime: "2026-12-04T12:00:00Z" }, "")!.text, "[没有正文]");
});

test("a conversation reads oldest first, and a mail he sent himself (in two folders) shows once", () => {
  const mail = (id: string, internetMessageId: string, at: string) => ({
    id, internetMessageId, receivedDateTime: at, from: { emailAddress: { address: "ming@x.test" } }, uniqueBody: { contentType: "text", content: id },
  });
  const rows = mailMessages([mail("c", "<3@x>", "2026-12-04T12:00:00Z"), mail("b", "<2@x>", "2026-12-04T11:00:00Z"), mail("b2", "<2@x>", "2026-12-04T11:00:00Z"), mail("a", "<1@x>", "2026-12-04T10:00:00Z")], "ming@x.test");
  assert.deepEqual(rows.map((r) => r.id), ["a", "b", "c"]);
});

test("a throttled or busy Graph answer is tried once more; any other error, and a second refusal, is not", async () => {
  const answers = (list: (string | Error)[]) => {
    let calls = 0;
    const run = async () => {
      const next = list[calls++];
      if (next instanceof Error) throw next;
      return next;
    };
    return { run, calls: () => calls };
  };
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

test("the read commands run behind getOnly, so a later edit that writes fails instead of sending", () => {
  const source = readFileSync(join(here, "cli.js"), "utf8");
  assert.match(source, /globalThis\.fetch = reader\.getOnly\(globalThis\.fetch\)/);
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
    if (path === "/me") return { id: ME, displayName: "Ming", mail: "me@example.test" };
    if (path === "/me/chats") return { value: [...chats, { id: "19:empty@thread.v2" }] };
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 5));
    now--;
    const n = Number(/c(\d+)@/.exec(decodeURIComponent(path))![1]);
    if (n === 3) throw new Error("Graph API 403: Forbidden");
    return { value: [
      msg(`${n}a`, `2026-12-0${1 + (n % 5)}T10:${String(n).padStart(2, "0")}:00Z`, `Lunch at 50%_OFF.* "Cafe" \\ 😀 ${n}`),
      msg(`${n}b`, "2026-11-01T10:00:00Z", "nothing here", { from: { user: { id: ME, displayName: "Ming" } } }),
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
