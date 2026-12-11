// The one write the Ming HQ panel's reader makes in the personal mailbox (brain scripts/hq-messages.py --mark-read): a
// conversation he read in the panel is marked read in Outlook, so it stops showing as new there.
//
//   PATCH /me/messages/{id}   {"isRead":true}   each unread mail of one conversation
//
// The sign-in can also send mail, so the limit is in the code, as for the reader: every request here goes through
// markOnlyFetch, which lets a GET to Graph and that one PATCH through and refuses everything else before it is sent.
import { cut, type Fetch } from "./reader.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const MAIL_PATH = /^\/v1\.0\/me\/messages\/[^/]+$/;
const IS_READ = '{"isRead":true}';
/** A mail id as the panel's reader checks it (brain scripts/hq-messages.py, REF). */
export const MAIL_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{19,599}$/;
/** Unread mails marked in one call: a conversation with more keeps the rest for the next look. */
export const MAILS_MAX = 50;

/**
 * GET to Graph, or the PATCH that sets isRead true on one mail: nothing else reaches the network. What goes on is
 * frozen, so nothing between this check and the network can turn it into another write.
 */
export function markOnlyFetch(fetchImpl: Fetch): Fetch {
  return (url, init = {}) => {
    const refuse = (why: string) => Promise.reject(new Error(`mark-read: ${why}`));
    const method = String(init.method ?? "GET").toUpperCase();
    const address = String(url);
    if (!address.startsWith(`${GRAPH_BASE}/`)) return refuse("only Graph is reached");
    let target: URL;
    try {
      target = new URL(address);
    } catch {
      return refuse("bad address");
    }
    const headers = Object.freeze({ ...init.headers });
    if (method === "GET") {
      if (init.body !== undefined && init.body !== null) return refuse("a GET with a body refused");
      return fetchImpl(address, Object.freeze({ method: "GET", headers }));
    }
    if (method === "PATCH" && MAIL_PATH.test(target.pathname) && !target.search && init.body === IS_READ) {
      return fetchImpl(address, Object.freeze({ method: "PATCH", headers, body: IS_READ }));
    }
    return refuse(`${method} ${target.pathname} refused`);
  };
}

export interface MarkerDeps {
  fetch: Fetch;
  /** A silent token; throws SIGN_IN_REQUIRED when the sign-in has lapsed. */
  token: () => Promise<string>;
}

export function createMarker(deps: MarkerDeps) {
  const send = markOnlyFetch(deps.fetch);

  async function graph(method: "GET" | "PATCH", path: string, params: Record<string, string> = {}): Promise<any> {
    const url = new URL(`${GRAPH_BASE}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const token = await deps.token();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (method === "PATCH") headers["Content-Type"] = "application/json";
    const response = await send(url.toString(), method === "PATCH" ? { method, headers, body: IS_READ } : { method, headers });
    if (!response.ok) throw new Error(`Graph API ${method === "PATCH" ? "PATCH " : ""}${response.status}: ${cut(await response.text(), 300)}`);
    return method === "PATCH" ? null : response.json();
  }

  /**
   * Mark the unread mails of one mail's conversation read (the mail alone when the conversation cannot be listed), one
   * at a time: Outlook takes 4 requests at once per mailbox. How many were marked.
   */
  async function markMailRead(messageId: string): Promise<number> {
    if (!MAIL_ID.test(messageId)) throw new Error("bad --message-id");
    const mail = await graph("GET", `/me/messages/${encodeURIComponent(messageId)}`, { $select: "id,conversationId,isRead,isDraft" });
    const unread = new Set<string>(mail?.id && mail.isRead === false && !mail.isDraft ? [mail.id] : []);
    if (mail?.conversationId) {
      try {
        const same = `conversationId eq '${String(mail.conversationId).replace(/'/g, "''")}'`;
        const data = await graph("GET", "/me/messages", { $filter: same, $select: "id,isRead,isDraft", $top: String(MAILS_MAX) });
        for (const m of data.value || []) if (m?.id && m.isRead === false && !m.isDraft) unread.add(m.id);
      } catch {
        // Graph refused the conversation filter: the one mail.
      }
    }
    let marked = 0;
    for (const id of [...unread].slice(0, MAILS_MAX)) {
      await graph("PATCH", `/me/messages/${encodeURIComponent(id)}`);
      marked += 1;
    }
    return marked;
  }

  return { markMailRead };
}
