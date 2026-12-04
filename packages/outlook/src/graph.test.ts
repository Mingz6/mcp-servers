import { mock, test } from "node:test";
import assert from "node:assert/strict";

// Nothing here reaches Microsoft: auth.js is swapped for a fixed token before graph.js loads it,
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
    isDraft: true,
    value: [],
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};

const graph = await import("./graph.js");

// Made up. The EWS form, the one an Outlook web link carries in ItemID=, and the REST form Graph
// knows the same mail by: "/" becomes "-", "+" becomes "_", the "=" padding stays.
const EWS_ID = "AQMkADAwATNi/ZmYAZC0x+ZGI5LTJi/NjktMDAC+LTAwCgBG==";
const REST_ID = "AQMkADAwATNi-ZmYAZC0x_ZGI5LTJi-NjktMDAC_LTAwCgBG==";
const EWS_ATTACHMENT_ID = "AAMkAGUz/Y5QK+jAAABEgAQ=";
const REST_ATTACHMENT_ID = "AAMkAGUz-Y5QK_jAAABEgAQ=";

async function pathsFor(call: () => Promise<unknown>): Promise<string[]> {
  requests.length = 0;
  await call();
  return requests.map((r) => `${r.method} ${r.path}`);
}

test("a reply to an EWS-form ID reaches Graph as one segment, the REST form of the same mail", async () => {
  const paths = await pathsFor(() => graph.replyToMessage(EWS_ID, "Thanks", true, false));
  assert.deepEqual(paths, [
    `POST /v1.0/me/messages/${REST_ID}/createReplyAll`,
    "PATCH /v1.0/me/messages/graph-reply-id",
    "POST /v1.0/me/messages/graph-reply-id/send",
  ]);
});

test("read, attachments, mark read and delete draft send the REST form too", async () => {
  assert.deepEqual(await pathsFor(() => graph.readMessage(EWS_ID)), [`GET /v1.0/me/messages/${REST_ID}`]);
  assert.deepEqual(await pathsFor(() => graph.listAttachments(EWS_ID)), [
    `GET /v1.0/me/messages/${REST_ID}/attachments`,
  ]);
  assert.deepEqual(await pathsFor(() => graph.downloadAttachment(EWS_ID, EWS_ATTACHMENT_ID)), [
    `GET /v1.0/me/messages/${REST_ID}/attachments/${REST_ATTACHMENT_ID}`,
  ]);
  assert.deepEqual(await pathsFor(() => graph.markAsRead([EWS_ID])), [`PATCH /v1.0/me/messages/${REST_ID}`]);
  assert.deepEqual(await pathsFor(() => graph.deleteDrafts([EWS_ID])), [
    `GET /v1.0/me/messages/${REST_ID}`,
    `POST /v1.0/me/messages/${REST_ID}/move`,
  ]);
});

test("an ID already in REST form goes out unchanged", async () => {
  assert.deepEqual(await pathsFor(() => graph.readMessage(REST_ID)), [`GET /v1.0/me/messages/${REST_ID}`]);
});

test("only the URL changes: delete draft still reports the ID the caller passed", async () => {
  const [result] = await graph.deleteDrafts([EWS_ID]);
  assert.equal(result.id, EWS_ID);
  assert.equal(result.ok, true);
});
