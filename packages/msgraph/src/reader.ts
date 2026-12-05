// Read-only shapes for a message list outside Teams and Outlook (brain scripts/hq-messages.py runs
// `cli.js threads | chat | mail-thread` for the Ming HQ panel). Nothing here writes: no mark-read, no send,
// no draft. What leaves this file is plain text cut to a size; HTML and attachment bytes never do.
import { graphFetch as graphFetchOnce } from "./teams-graph.js";

const PREVIEW_CHARS = 200;
const MESSAGE_CHARS = 4000;
const MAIL_CHARS = 12000;
const MAIL_THREAD_TOP = 25;
const IMAGE = "[图片]";
const DELETED = "[已删除]";
const NO_TEXT = "[没有正文]";
const RETRY_MS = 3000;
// cli.ts gives a read 20 s in all; a longer wait would be cut off there with no answer at all.
const MAX_RETRY_WAIT_MS = 10_000;

/**
 * Graph answers "too many requests" (429) or "busy" (503, 504) now and then, more so when the Mini's scanner and a
 * message list read the same account. One more try, after the wait Graph's Retry-After asks for (a call made while
 * throttled still counts against the limit), or a short one when it gives none. A wait longer than the read can
 * afford, anything else, and a second refusal, is the error.
 */
export async function withRetry<T>(run: () => Promise<T>, waitMs = RETRY_MS): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!/^Graph API (429|503|504)\b/.test(String((err as Error)?.message))) throw err;
    const wait = (err as { retryAfterMs?: number }).retryAfterMs ?? waitMs;
    if (wait > MAX_RETRY_WAIT_MS) throw err;
    await new Promise((resolve) => setTimeout(resolve, wait));
    return run();
  }
}

const graphFetch: typeof graphFetchOnce = (path, params, extraHeaders) => withRetry(() => graphFetchOnce(path, params, extraHeaders));

const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

/** The first `max` characters (whole ones: an emoji is never cut in half), with an ellipsis when cut. */
export function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
}

/** A Teams or Outlook HTML body as text: paragraphs stay lines, an image is a placeholder, a link keeps its address. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = /\balt="([^"]*)"/i.exec(tag);
      return /itemtype="[^"]*Emoji"/i.test(tag) && alt ? alt[1] : IMAGE;
    })
    .replace(/<emoji\b[^>]*\balt="([^"]*)"[^>]*>(?:\s*<\/emoji>)?/gi, "$1")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, "").trim();
      if (!/^https?:/i.test(href)) return text;
      return !text || text.includes("http") ? text || href : `${text} (${href})`;
    })
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|blockquote|pre)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(nbsp|lt|gt|quot|apos|#39);/g, (_, name: string) => ENTITIES[name])
    .replace(/&#(\d{1,7});/g, (_, n: string) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => codePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/\r/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function bodyText(body: any): string {
  const content = typeof body?.content === "string" ? body.content : "";
  return String(body?.contentType || "").toLowerCase() === "html" ? htmlToText(content) : content.replace(/\r/g, "").trim();
}

function eventText(detail: any): string {
  if (!detail) return "";
  const type = String(detail["@odata.type"] || "event").replace("#microsoft.graph.", "").replace(/EventMessageDetail$/, "");
  return `[${type}]`;
}

const sender = (from: any): string => from?.user?.displayName || from?.application?.displayName || "";

// --- Teams ---------------------------------------------------------------------------------------------------

export interface ReaderChat {
  id: string;
  title: string;
  kind: "1:1" | "group" | "meeting";
  lastId: string;
  lastAt: string;
  lastFrom: string;
  lastFromMe: boolean;
  lastText: string;
  unread: boolean;
  link: string;
}

function chatTitle(chat: any, myId: string): string {
  if (typeof chat.topic === "string" && chat.topic.trim()) return chat.topic.trim();
  const others: string[] = (chat.members || [])
    .filter((m: any) => m?.userId !== myId)
    .map((m: any) => m?.displayName)
    .filter((name: unknown): name is string => typeof name === "string" && name.length > 0);
  if (!others.length) return chat.chatType === "meeting" ? "会议" : "Teams 对话";
  return others.length > 4 ? `${others.slice(0, 4).join("、")} 等 ${others.length} 人` : others.join("、");
}

/** One row of the chat list, or null for a chat nobody has written in. */
export function toReaderChat(chat: any, myId: string): ReaderChat | null {
  const last = chat?.lastMessagePreview;
  if (!chat?.id || !last?.createdDateTime) return null;
  const lastFromMe = Boolean(myId) && last.from?.user?.id === myId;
  const readAt = Date.parse(chat.viewpoint?.lastMessageReadDateTime || "");
  const text = last.isDeleted ? DELETED : bodyText(last.body).replace(/\s+/g, " ") || eventText(last.eventDetail);
  return {
    id: chat.id,
    title: chatTitle(chat, myId),
    kind: chat.chatType === "oneOnOne" ? "1:1" : chat.chatType === "meeting" ? "meeting" : "group",
    lastId: typeof last.id === "string" ? last.id : "",
    lastAt: last.createdDateTime,
    lastFrom: sender(last.from),
    lastFromMe,
    lastText: cut(text, PREVIEW_CHARS),
    unread: !lastFromMe && !(Date.parse(last.createdDateTime) <= readAt),
    link: typeof chat.webUrl === "string" ? chat.webUrl : "",
  };
}

export interface ReaderMessage {
  id: string;
  from: string;
  me: boolean;
  at: string;
  text: string;
  attachments: string[];
  system: boolean;
}

/** One message of a chat as text, or null when there is nothing to show (an empty system row). */
export function toReaderMessage(msg: any, myId: string): ReaderMessage | null {
  if (!msg?.id || !msg.createdDateTime) return null;
  const system = msg.messageType !== "message";
  const attachments: string[] = (msg.attachments || [])
    .filter((a: any) => a?.contentType !== "messageReference" && typeof a?.name === "string" && a.name)
    .map((a: any) => cut(a.name, 120));
  const text = msg.deletedDateTime ? DELETED : system ? eventText(msg.eventDetail) : bodyText(msg.body);
  if (!text && !attachments.length) return null;
  return {
    id: msg.id,
    from: sender(msg.from) || (system ? "" : "?"),
    me: Boolean(myId) && msg.from?.user?.id === myId,
    at: msg.createdDateTime,
    text: cut(text, MESSAGE_CHARS),
    attachments,
    system,
  };
}

async function myself(): Promise<{ id: string; name: string; mail: string }> {
  const me = await graphFetch("/me", { $select: "id,displayName,mail,userPrincipalName" });
  return { id: me.id || "", name: me.displayName || "", mail: String(me.mail || me.userPrincipalName || "").toLowerCase() };
}

async function listChats(top: number, myId: string): Promise<ReaderChat[]> {
  const data = await graphFetch("/me/chats", {
    $top: String(Math.min(top, 50)),
    $expand: "members,lastMessagePreview",
    $orderby: "lastMessagePreview/createdDateTime desc",
  });
  return (data.value || []).map((chat: any) => toReaderChat(chat, myId)).filter(Boolean);
}

/** The newest `top` messages of one chat, oldest first. */
export async function readChat(chatId: string, top = 40): Promise<ReaderMessage[]> {
  const [me, data] = await Promise.all([
    myself(),
    graphFetch(`/me/chats/${encodeURIComponent(chatId)}/messages`, {
      $top: String(Math.min(top, 50)),
      $orderby: "createdDateTime desc",
    }),
  ]);
  return (data.value || []).map((msg: any) => toReaderMessage(msg, me.id)).filter(Boolean).reverse();
}

// --- Outlook -------------------------------------------------------------------------------------------------

export interface ReaderMail {
  id: string;
  conversationId: string;
  subject: string;
  from: string;
  at: string;
  preview: string;
  unread: number;
  count: number;
  hasAttachments: boolean;
  link: string;
}

const mailFrom = (msg: any): string => msg?.from?.emailAddress?.name || msg?.from?.emailAddress?.address || "";

/** Inbox messages, newest first, as one row per conversation: its newest mail, how many came, how many are unread. */
export function toReaderMails(messages: any[]): ReaderMail[] {
  const rows = new Map<string, ReaderMail>();
  for (const msg of messages) {
    if (!msg?.id || !msg.receivedDateTime) continue;
    const key = msg.conversationId || msg.id;
    const row = rows.get(key);
    if (row) {
      row.count += 1;
      row.unread += msg.isRead === false ? 1 : 0;
      row.hasAttachments ||= Boolean(msg.hasAttachments);
      continue;
    }
    rows.set(key, {
      id: msg.id,
      conversationId: msg.conversationId || "",
      subject: cut(String(msg.subject || "(no subject)"), PREVIEW_CHARS),
      from: mailFrom(msg),
      at: msg.receivedDateTime,
      preview: cut(String(msg.bodyPreview || "").replace(/\s+/g, " ").trim(), PREVIEW_CHARS),
      unread: msg.isRead === false ? 1 : 0,
      count: 1,
      hasAttachments: Boolean(msg.hasAttachments),
      link: typeof msg.webLink === "string" ? msg.webLink : "",
    });
  }
  return [...rows.values()];
}

async function listMails(top: number): Promise<ReaderMail[]> {
  const data = await graphFetch("/me/mailFolders/inbox/messages", {
    $top: String(Math.min(top, 100)),
    $select: "id,conversationId,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,webLink",
    $orderby: "receivedDateTime desc",
  });
  return toReaderMails(data.value || []);
}

export type Listed<T> = { ok: true; items: T[] } | { ok: false; error: string };

const listed = <T>(r: PromiseSettledResult<T[]>): Listed<T> =>
  r.status === "fulfilled" ? { ok: true, items: r.value } : { ok: false, error: cut(String(r.reason?.message || r.reason), 300) };

/** The chat list and the inbox in one go. One of them failing leaves the other; no sign-in fails both (it throws). */
export async function listThreads(chatsTop = 30, mailsTop = 40): Promise<{ me: string; teams: Listed<ReaderChat>; outlook: Listed<ReaderMail> }> {
  const me = await myself();
  const [chats, mails] = await Promise.allSettled([listChats(chatsTop, me.id), listMails(mailsTop)]);
  return { me: me.name, teams: listed(chats), outlook: listed(mails) };
}

/** One mail as a message of its conversation: only what this mail added (Graph's uniqueBody), as text. */
export function toMailMessage(msg: any, myMail: string): ReaderMessage | null {
  if (!msg?.id || msg.isDraft) return null;
  const text = bodyText(msg.uniqueBody) || bodyText(msg.body) || String(msg.bodyPreview || "").trim() || NO_TEXT;
  return {
    id: msg.id,
    from: mailFrom(msg) || "?",
    me: Boolean(myMail) && String(msg.from?.emailAddress?.address || "").toLowerCase() === myMail,
    at: msg.receivedDateTime || msg.sentDateTime || "",
    text: cut(text, MAIL_CHARS),
    attachments: msg.hasAttachments ? ["附件在 Outlook 里看"] : [],
    system: false,
  };
}

/**
 * The conversation one mail belongs to, oldest first, his own replies included. When Graph refuses the
 * conversation filter, the one mail alone, whole.
 */
export async function readMailThread(messageId: string): Promise<{ subject: string; link: string; messages: ReaderMessage[] }> {
  const text = { Prefer: 'outlook.body-content-type="text"' };
  const [me, mail] = await Promise.all([
    myself(),
    graphFetch(`/me/messages/${encodeURIComponent(messageId)}`, {
      $select: "id,conversationId,subject,from,receivedDateTime,sentDateTime,body,bodyPreview,hasAttachments,isDraft,webLink",
    }, text),
  ]);
  let thread: any[] = [mail];
  if (mail.conversationId) {
    const same = `conversationId eq '${String(mail.conversationId).replace(/'/g, "''")}'`;
    const select = "id,internetMessageId,subject,from,receivedDateTime,sentDateTime,uniqueBody,bodyPreview,hasAttachments,isDraft";
    // Newest first, so a long conversation keeps its latest mails. Graph sorts a filtered list only when the sort
    // field leads the filter; where it still refuses, the unsorted list, and last the one mail alone.
    const tries: Record<string, string>[] = [
      { $filter: `receivedDateTime ge 1900-01-01T00:00:00Z and ${same}`, $orderby: "receivedDateTime desc" },
      { $filter: same },
    ];
    for (const query of tries) {
      try {
        const data = await graphFetch("/me/messages", { ...query, $select: select, $top: String(MAIL_THREAD_TOP) }, text);
        if ((data.value || []).length) thread = data.value;
        break;
      } catch {
        // Try the next way.
      }
    }
  }
  return { subject: String(mail.subject || "(no subject)"), link: typeof mail.webLink === "string" ? mail.webLink : "", messages: mailMessages(thread, me.mail) };
}

/** A conversation's mails oldest first. A mail he sent to himself sits in two folders: shown once. */
export function mailMessages(thread: any[], myMail: string): ReaderMessage[] {
  const seen = new Set<string>();
  const messages: ReaderMessage[] = [];
  for (const msg of thread) {
    const row = toMailMessage(msg, myMail);
    const key = msg?.internetMessageId || msg?.id;
    if (!row || seen.has(key)) continue;
    seen.add(key);
    messages.push(row);
  }
  return messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
