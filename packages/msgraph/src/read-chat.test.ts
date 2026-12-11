import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// teams_read_chat on the built server over stdio, the way a chat calls it, with two stand-ins loaded by
// `node --import`: a sign-in that never reads a token cache, and a Graph on this Mac that answers one chat's
// messages newest first. Nothing leaves this Mac.

const here = dirname(fileURLToPath(import.meta.url));
const hooks = typeof (nodeModule as { registerHooks?: unknown }).registerHooks === "function";
const needsHooks = { skip: !hooks && "module.registerHooks needs Node 22.15 or later" };

const FAKE_AUTH = `
export class AuthPendingError extends Error {}
export function createMsGraphAuth() {
  return {
    async getAccessToken() { return "local-stand-in"; },
    async getAccessTokenInteractive() { throw new Error("no sign-in in a test"); },
    async clearTokenCache() {},
  };
}
`;

const PRELOAD = `
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const auth = pathToFileURL(process.env.CHAT_TEST_AUTH).href;
registerHooks({
  resolve: (specifier, context, next) => (specifier === "mcp-msgraph-auth" ? { url: auth, shortCircuit: true } : next(specifier, context)),
});
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.endsWith("/messages")) return Response.json({ error: { message: "not a chat" } }, { status: 404 });
  return Response.json({ value: JSON.parse(process.env.CHAT_TEST_MESSAGES) });
};
`;

const sent = (id: string, createdDateTime: string, text: string) => ({
  id,
  createdDateTime,
  messageType: "message",
  from: { user: { displayName: "Alex Example" } },
  body: { contentType: "text", content: text },
});
// Both days are the same side of 1 December in every time zone.
const NEWEST_FIRST = [sent("2", "2026-12-03T18:00:00Z", "sent in December"), sent("1", "2026-11-20T18:00:00Z", "sent in November")];

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The tool's answer to one read of the chat with `since`. */
async function readSince(since: string): Promise<{ text: string; isError: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "msgraph-chat-"));
  made.push(dir);
  writeFileSync(join(dir, "fake-auth.mjs"), FAKE_AUTH);
  writeFileSync(join(dir, "preload.mjs"), PRELOAD);
  const client = new Client({ name: "msgraph-read-chat-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", pathToFileURL(join(dir, "preload.mjs")).href, join(here, "index.js")],
    env: { PATH: process.env.PATH ?? "", HOME: dir, CHAT_TEST_AUTH: join(dir, "fake-auth.mjs"), CHAT_TEST_MESSAGES: JSON.stringify(NEWEST_FIRST) },
    stderr: "ignore",
  }));
  try {
    const r = await client.callTool({ name: "teams_read_chat", arguments: { chatId: "19:chat@thread.v2", since } });
    return { text: (r.content as { text?: string }[]).map((c) => c.text ?? "").join(""), isError: r.isError === true };
  } finally {
    await client.close();
  }
}

test("teams_read_chat: an ISO since leaves out what was sent before it", needsHooks, async () => {
  const { text, isError } = await readSince("2026-12-01");
  assert.equal(isError, false, text);
  assert.match(text, /sent in December/);
  assert.doesNotMatch(text, /sent in November/);
});

test("teams_read_chat: a since that is not ISO is an error that names the form, never an answer", needsHooks, async () => {
  // "Dec 1" read as 2001 gave November's message as "since Dec 1"; "week 49" read as 2049 gave "No messages".
  for (const since of ["Dec 1", "week 49"]) {
    const { text, isError } = await readSince(since);
    assert.equal(isError, true, `since "${since}" answered: ${JSON.stringify(text)}`);
    assert.match(text, /since must be an ISO date \(2026-12-01\)/);
    assert.doesNotMatch(text, /sent in|No messages/);
  }
});
