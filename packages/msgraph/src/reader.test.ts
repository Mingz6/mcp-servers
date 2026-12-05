import assert from "node:assert/strict";
import { test } from "node:test";
import { cut, htmlToText, mailMessages, toMailMessage, toReaderChat, toReaderMails, toReaderMessage, withRetry } from "./reader.js";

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
