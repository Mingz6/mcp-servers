import { mock, test } from "node:test";
import assert from "node:assert/strict";

// Nothing here reaches Microsoft: auth.js is swapped for a fixed token before the Graph modules load it,
// and fetch only records the request and answers with a canned body.
mock.module(new URL("./auth.js", import.meta.url).href, {
  namedExports: { getAccessToken: async () => "test-token" },
});

const requests: { method: string; path: string }[] = [];
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  // Graph percent-decodes the path before it splits it on "/", so %2F counts as a "/".
  requests.push({ method: init?.method ?? "GET", path: decodeURIComponent(new URL(String(input)).pathname) });
  const body = {
    id: "graph-reply-id",
    webLink: "https://outlook.invalid/draft",
    body: { contentType: "html", content: "<html><body><p>quoted</p></body></html>" },
    subject: "Quote",
    value: [],
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};

const outlook = await import("./outlook-graph.js");
const reader = await import("./reader.js");

// Made up. The EWS form, the one an Outlook web link carries in ItemID= (the draft and reply-draft tools print
// that link), and the REST form Graph knows the same mail by: "/" becomes "-", "+" becomes "_", "=" stays.
const EWS_ID = "AQMkADAwATNi/ZmYAZC0x+ZGI5LTJi/NjktMDAC+LTAwCgBG==";
const REST_ID = "AQMkADAwATNi-ZmYAZC0x_ZGI5LTJi-NjktMDAC_LTAwCgBG==";
const EWS_ATTACHMENT_ID = "AAMkAGUz/Y5QK+jAAABEgAQ=";
const REST_ATTACHMENT_ID = "AAMkAGUz-Y5QK_jAAABEgAQ=";

async function pathsFor(call: () => Promise<unknown>): Promise<string[]> {
  requests.length = 0;
  await call();
  return requests.map((r) => `${r.method} ${r.path}`);
}

test("a work reply to an EWS-form ID reaches Graph as one segment, the REST form of the same mail", async () => {
  assert.deepEqual(await pathsFor(() => outlook.replyToMessage(EWS_ID, "Thanks", true, false)), [
    `POST /v1.0/me/messages/${REST_ID}/createReplyAll`,
    "PATCH /v1.0/me/messages/graph-reply-id",
    "POST /v1.0/me/messages/graph-reply-id/send",
  ]);
});

test("read, mail-info, attachments and mark read send the REST form too", async () => {
  assert.deepEqual(await pathsFor(() => outlook.readMessage(EWS_ID)), [`GET /v1.0/me/messages/${REST_ID}`]);
  assert.deepEqual(await pathsFor(() => outlook.getMessageRef(EWS_ID)), [`GET /v1.0/me/messages/${REST_ID}`]);
  assert.deepEqual(await pathsFor(() => outlook.listAttachments(EWS_ID)), [
    `GET /v1.0/me/messages/${REST_ID}/attachments`,
  ]);
  assert.deepEqual(await pathsFor(() => outlook.downloadAttachment(EWS_ID, EWS_ATTACHMENT_ID)), [
    `GET /v1.0/me/messages/${REST_ID}/attachments/${REST_ATTACHMENT_ID}`,
  ]);
  assert.deepEqual(await pathsFor(() => outlook.markAsRead([EWS_ID])), [`PATCH /v1.0/me/messages/${REST_ID}`]);
});

test("the message list's mail-thread reads the REST form too", async () => {
  const paths = await pathsFor(() => reader.readMailThread(EWS_ID));
  assert.ok(paths.includes(`GET /v1.0/me/messages/${REST_ID}`), paths.join("\n"));
  assert.ok(!paths.some((p) => p.includes("/ZmYAZC0x+")), paths.join("\n"));
});

test("an ID already in REST form goes out unchanged", async () => {
  assert.deepEqual(await pathsFor(() => outlook.readMessage(REST_ID)), [`GET /v1.0/me/messages/${REST_ID}`]);
});
