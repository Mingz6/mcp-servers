// The one write the Ming HQ panel's reader makes (brain scripts/hq-messages.py --mark-read): a conversation he read
// in the panel is marked read in its own app, so Teams and Outlook stop showing it as new.
//
//   POST  /chats/{id}/markChatReadForUser   {"user": {"id", "tenantId"}}   the whole chat, for him
//   PATCH /me/messages/{id}                 {"isRead": true}                each unread mail of one conversation
//
// The token can also send mail and post to chats, so the limit is in the code, as for the read commands: cli.ts puts
// every fetch of `mark-read` behind markOnly, which lets a plain GET to Graph and those two exact shapes through and
// refuses everything else before it is sent.
import { getAccessToken } from "./auth.js";
import { idSegment } from "./outlook-graph.js";
import { graphError, graphFetch } from "./teams-graph.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const GRAPH_HOST = "graph.microsoft.com";
const MARK_CHAT = /^\/v1\.0\/chats\/[^/]+\/markChatReadForUser$/;
const MARK_MAIL = /^\/v1\.0\/me\/messages\/[^/]+$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A chat id and a mail id as the panel's reader checks them (brain scripts/hq-messages.py, REF). */
export const CHAT_ID = /^19:[A-Za-z0-9_.:@-]{6,200}$/;
export const MAIL_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{19,599}$/;
/** Unread mails marked in one call: a conversation with more keeps the rest for the next look. */
export const MAILS_MAX = 50;

const keysOf = (value: unknown): string[] => (value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : []);

/** {"user": {"id": GUID, "tenantId": GUID}} and nothing more. */
function isUserBody(sent: any): boolean {
  return keysOf(sent).join() === "user" && keysOf(sent.user).join() === "id,tenantId" && GUID.test(sent.user.id) && GUID.test(sent.user.tenantId);
}

/**
 * A fetch that reads Graph and may mark read, nothing else: a GET with no body, the POST that marks one chat read for
 * one user, the PATCH that sets isRead true on one mail. Any other method, path, host, query on a write, or body is
 * refused before it is sent, so a later edit that adds another write to this command fails its first run.
 */
export function markOnly(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (input instanceof Request) throw new Error("mark-read: a Request object refused");
    const method = String(init?.method ?? "GET").toUpperCase();
    const url = new URL(String(input));
    if (url.protocol !== "https:" || url.hostname !== GRAPH_HOST) throw new Error("mark-read: only Graph is reached");
    const body = init?.body ?? null;
    if (method === "GET") {
      if (body !== null) throw new Error("mark-read: a GET with a body refused");
      return fetchImpl(input, init);
    }
    let sent: unknown;
    try {
      sent = typeof body === "string" && !url.search ? JSON.parse(body) : undefined;
    } catch {
      sent = undefined;
    }
    const chat = method === "POST" && MARK_CHAT.test(url.pathname) && isUserBody(sent);
    const mail = method === "PATCH" && MARK_MAIL.test(url.pathname) && JSON.stringify(sent) === '{"isRead":true}';
    if (!chat && !mail) throw new Error(`mark-read: ${method} ${url.pathname} refused`);
    return fetchImpl(input, init);
  }) as typeof fetch;
}

/** The tenant a token was issued in (its tid claim), when it reads as one. The token is not checked here: Graph does that. */
export function tenantOfToken(token: string): string {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims?.tid === "string" && GUID.test(claims.tid) ? claims.tid : "";
  } catch {
    return "";
  }
}

async function write(method: "POST" | "PATCH", path: string, body: unknown): Promise<void> {
  const response = await fetch(`${GRAPH_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await getAccessToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await graphError(response);
}

/** Mark one chat read for him: what opening it in Teams does (the other side's read receipt included). */
export async function markChatRead(chatId: string): Promise<number> {
  if (!CHAT_ID.test(chatId)) throw new Error("bad --chat");
  const [me, token] = await Promise.all([graphFetch("/me", { $select: "id" }), getAccessToken()]);
  // The tenant is the token's own; a token that does not read as a JWT costs one more small read.
  const tenantId = tenantOfToken(token) || String((await graphFetch("/organization", { $select: "id" })).value?.[0]?.id ?? "");
  if (!GUID.test(String(me?.id ?? "")) || !GUID.test(tenantId)) throw new Error("mark-read: no user or tenant id to mark for");
  await write("POST", `/chats/${encodeURIComponent(chatId)}/markChatReadForUser`, { user: { id: me.id, tenantId } });
  return 1;
}

/**
 * Mark the unread mails of one mail's conversation read (the mail alone when the conversation cannot be listed), one
 * at a time: Outlook takes 4 requests at once per mailbox, and the Mini's readers share it. How many were marked.
 */
export async function markMailRead(messageId: string): Promise<number> {
  if (!MAIL_ID.test(messageId)) throw new Error("bad --message-id");
  const mail = await graphFetch(`/me/messages/${idSegment(messageId)}`, { $select: "id,conversationId,isRead,isDraft" });
  const unread = new Set<string>(mail?.id && mail.isRead === false && !mail.isDraft ? [mail.id] : []);
  if (mail?.conversationId) {
    try {
      const same = `conversationId eq '${String(mail.conversationId).replace(/'/g, "''")}'`;
      const data = await graphFetch("/me/messages", { $filter: same, $select: "id,isRead,isDraft", $top: String(MAILS_MAX) });
      for (const m of data.value || []) if (m?.id && m.isRead === false && !m.isDraft) unread.add(m.id);
    } catch {
      // Graph refused the conversation filter: the one mail.
    }
  }
  let marked = 0;
  for (const id of [...unread].slice(0, MAILS_MAX)) {
    await write("PATCH", `/me/messages/${idSegment(id)}`, { isRead: true });
    marked += 1;
  }
  return marked;
}
