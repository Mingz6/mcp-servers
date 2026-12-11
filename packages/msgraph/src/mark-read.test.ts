import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CHAT_ID, MAIL_ID, markOnly, tenantOfToken } from "./mark-read.js";

const here = dirname(fileURLToPath(import.meta.url));
const USER = "11111111-2222-4333-8444-555555555555";
const TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CHAT = "https://graph.microsoft.com/v1.0/chats/19%3Aabc%40thread.v2/markChatReadForUser";
const MAIL = "https://graph.microsoft.com/v1.0/me/messages/AAMkAGI2TG93AAA-_abcdefghijklmnop%3D";
const json = (value: unknown) => JSON.stringify(value);

function guard() {
  const sent: string[] = [];
  const base = (async (input: unknown, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response("{}");
  }) as typeof fetch;
  return { sent, guarded: markOnly(base) };
}

test("markOnly lets through a GET, the POST that marks one chat read and the PATCH that sets isRead on one mail", async () => {
  const { sent, guarded } = guard();
  await guarded("https://graph.microsoft.com/v1.0/me?$select=id", { headers: { Authorization: "Bearer t" } });
  await guarded(CHAT, { method: "POST", body: json({ user: { id: USER, tenantId: TENANT } }) });
  await guarded(MAIL, { method: "PATCH", body: json({ isRead: true }) });
  assert.deepEqual(sent, ["GET https://graph.microsoft.com/v1.0/me?$select=id", `POST ${CHAT}`, `PATCH ${MAIL}`]);
});

test("markOnly refuses every other write before it is sent: another path, method, body, host, a query, a Request", async () => {
  const { sent, guarded } = guard();
  const user = json({ user: { id: USER, tenantId: TENANT } });
  const read = json({ isRead: true });
  const refused: [string, string, RequestInit][] = [
    ["send mail", "https://graph.microsoft.com/v1.0/me/sendMail", { method: "POST", body: "{}" }],
    ["post a chat message", "https://graph.microsoft.com/v1.0/chats/19%3Aabc%40thread.v2/messages", { method: "POST", body: json({ body: { content: "hi" } }) }],
    ["mark unread", "https://graph.microsoft.com/v1.0/chats/19%3Aabc%40thread.v2/markChatUnreadForUser", { method: "POST", body: user }],
    ["a path below the action", `${CHAT}/x`, { method: "POST", body: user }],
    ["a query on the action", `${CHAT}?x=1`, { method: "POST", body: user }],
    ["one more key beside user", CHAT, { method: "POST", body: json({ user: { id: USER, tenantId: TENANT }, lastMessageReadDateTime: "2026-01-01T00:00:00Z" }) }],
    ["one more key in user", CHAT, { method: "POST", body: json({ user: { id: USER, tenantId: TENANT, displayName: "x" } }) }],
    ["a user id that is not an id", CHAT, { method: "POST", body: json({ user: { id: "me", tenantId: TENANT } }) }],
    ["no body", CHAT, { method: "POST" }],
    ["a body that is not text", CHAT, { method: "POST", body: new TextEncoder().encode(user) }],
    ["the chat action as PATCH", CHAT, { method: "PATCH", body: user }],
    ["mark a mail unread", MAIL, { method: "PATCH", body: json({ isRead: false }) }],
    ["change a mail's subject too", MAIL, { method: "PATCH", body: json({ isRead: true, subject: "x" }) }],
    ["move a mail", `${MAIL}/move`, { method: "POST", body: json({ destinationId: "deleteditems" }) }],
    ["reply to a mail", `${MAIL}/reply`, { method: "POST", body: json({ comment: "x" }) }],
    ["delete a mail", MAIL, { method: "DELETE" }],
    ["a mail by POST", MAIL, { method: "POST", body: read }],
    ["a mail in a folder path", "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/AAMk", { method: "PATCH", body: read }],
    ["the beta endpoint", CHAT.replace("/v1.0/", "/beta/"), { method: "POST", body: user }],
    ["a GET with a body", "https://graph.microsoft.com/v1.0/me", { body: "{}" }],
    ["another host", "https://evil.example/v1.0/chats/19%3Aabc%40thread.v2/markChatReadForUser", { method: "POST", body: user }],
    ["a host that only starts like Graph", "https://graph.microsoft.com.evil.example/v1.0/me", {}],
    ["no TLS", "http://graph.microsoft.com/v1.0/me", {}],
  ];
  for (const [what, url, init] of refused) await assert.rejects(guarded(url, init), /^Error: mark-read: /, what);
  await assert.rejects(guarded(new Request(CHAT, { method: "POST", body: user })), /^Error: mark-read: /, "a Request object");
  assert.deepEqual(sent, [], "nothing reached the network");
});

test("the tenant comes from the token's tid claim when it reads as one, else nothing (the caller then asks Graph)", () => {
  const token = (claims: unknown) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  assert.equal(tenantOfToken(token({ tid: TENANT })), TENANT);
  assert.equal(tenantOfToken(token({ tid: "organizations" })), "");
  assert.equal(tenantOfToken(token({})), "");
  assert.equal(tenantOfToken("local-stand-in"), "");
  assert.equal(tenantOfToken(""), "");
});

test("a chat id and a mail id have the shapes the panel's reader checks", () => {
  assert.ok(CHAT_ID.test("19:abc@thread.v2") && CHAT_ID.test("19:meeting_AbC-1@thread.v2"));
  for (const bad of ["", "abc", "19:a b@thread.v2", "19:abc/../x", "19:abc?x=1", "48:notes"]) assert.equal(CHAT_ID.test(bad), false, bad);
  assert.ok(MAIL_ID.test("AAMkAGI2TG93AAA-_abcdefghijklmnop="));
  for (const bad of ["", "short", "AAMkAGI2TG93AAA-_abcdefghijklmnop=?x", "AAMkAGI2TG93AAA-_abcdefghijklmnop= x"]) assert.equal(MAIL_ID.test(bad), false, bad);
});

// The reader keeps naming no write method (reader.test.ts); the two this file names are the two markOnly allows.
test("mark-read.ts names two write methods and no send, reply, move or delete path", () => {
  const built = readFileSync(join(here, "mark-read.js"), "utf8");
  assert.deepEqual([...new Set(built.match(/write\("(POST|PATCH|PUT|DELETE)"/g))].sort(), ['write("PATCH"', 'write("POST"']);
  assert.doesNotMatch(built, /sendMail|\/reply|\/move|\/forward|\/messages`\s*,\s*\{\s*method/);
});
