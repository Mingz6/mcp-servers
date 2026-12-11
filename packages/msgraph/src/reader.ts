// Read-only shapes for a message list outside Teams and Outlook (brain scripts/hq-messages.py runs
// `cli.js threads | chat | mail-thread | search-chats | search-mail | media` for the Ming HQ panel). Nothing here
// writes: no mark-read, no send, no draft (the panel's one write, marking a conversation read, is mark-read.ts). What leaves this file is plain text cut to a size and attachment names;
// HTML never does, and an image's bytes only through `media`, one image the panel asked for, checked first.
//
// The token these commands use can also send mail and post to chats, so the limit is in the code: cli.ts puts every
// fetch of a read command behind getOnly, which refuses any method but GET, a body, and any host but Graph.
import { getAccessToken } from "./auth.js";
import { idSegment } from "./outlook-graph.js";
import { graphFetch as graphFetchOnce } from "./teams-graph.js";

const PREVIEW_CHARS = 200;
const MESSAGE_CHARS = 4000;
const MAIL_CHARS = 12000;
const MAIL_THREAD_TOP = 25;
const NAME_CHARS = 120;
const FILES_MAX = 20;
// Attachment lists cost one Graph call per mail: the newest few mails with files get them, the rest a line.
const FILE_LOOKUPS = 8;
const IN_OUTLOOK = "附件在 Outlook 里看";
const IMAGE = "[图片]";
const IMAGE_NAME = "图片";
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

/** How this file reads Graph; a test hands in a made-up one. */
export type Get = (path: string, params?: Record<string, string>, extraHeaders?: Record<string, string>) => Promise<any>;

const GRAPH_HOST = "graph.microsoft.com";

/**
 * A fetch that only reads: GET to Graph over TLS with no body. Anything else is refused before it is sent, so a later
 * edit that adds a write to a read command fails its first run instead of sending.
 */
export function getOnly(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const method = String(init?.method ?? request?.method ?? "GET").toUpperCase();
    const url = new URL(request ? request.url : String(input));
    if (method !== "GET") throw new Error(`read-only: ${method} refused`);
    if ((init?.body ?? null) !== null || request?.body) throw new Error("read-only: a request with a body refused");
    if (url.protocol !== "https:" || url.hostname !== GRAPH_HOST) throw new Error("read-only: only Graph is read");
    return fetchImpl(input, init);
  }) as typeof fetch;
}

/** fn over every item, at most `limit` at once; each result in its item's place, a failure as its own. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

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

/**
 * A file or picture of a message. `ref` is set only for an image `media` can fetch: for a Teams picture
 * "{message id}.{hosted content id}", for a mail's "{mail id}.{attachment id}". Neither id has a dot in it.
 */
export interface ReaderAttachment {
  name: string;
  kind: "image" | "video" | "audio" | "file";
  size: number;
  ref: string;
}

export interface ReaderMessage {
  id: string;
  from: string;
  me: boolean;
  at: string;
  text: string;
  /** A string where only a line can be said ("附件在 Outlook 里看": the attachments were not looked up). */
  attachments: (ReaderAttachment | string)[];
  system: boolean;
}

// The ids a ref is made of, as hq-messages.py and the panel check them again: no dot, no slash at the start, no dash
// at the start (so never an option), one path segment once encoded.
const TEAMS_MESSAGE_ID = /^\d{6,24}$/;
const PART_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{0,1199}$/;
const MAIL_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{19,599}$/;
const ATTACHMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{0,799}$/;
const EXTENSIONS: [RegExp, ReaderAttachment["kind"]][] = [
  [/\.(jpe?g|png|gif|webp|heic|heif)$/i, "image"],
  [/\.(mov|mp4|m4v|avi|webm)$/i, "video"],
  [/\.(m4a|mp3|wav|aac|caf|amr|ogg)$/i, "audio"],
];

/** What a file is, by its type and else its name. An SVG is a file: it can carry a script, and the page never shows one. */
export function kindOf(contentType: unknown, name: unknown): ReaderAttachment["kind"] {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("svg") || /\.svgz?$/i.test(String(name || ""))) return "file";
  for (const kind of ["image", "video", "audio"] as const) if (type.startsWith(`${kind}/`)) return kind;
  return EXTENSIONS.find(([ext]) => ext.test(String(name || "")))?.[1] ?? "file";
}

/** The pictures a Teams message carries itself (hosted contents), by id, each once. A picture from anywhere else is not one. */
export function hostedContentIds(html: string): string[] {
  const ids = [...html.matchAll(/https:\/\/graph\.microsoft\.com\/v1\.0\/chats\/[^"'\s<>/]+\/messages\/\d+\/hostedContents\/([^"'\s<>/]+)\/\$value/g)].map((m) => m[1]);
  return [...new Set(ids)].filter((id) => PART_ID.test(id));
}

/** One message of a chat as text, or null when there is nothing to show (an empty system row). */
export function toReaderMessage(msg: any, myId: string): ReaderMessage | null {
  if (!msg?.id || !msg.createdDateTime) return null;
  const system = msg.messageType !== "message";
  const html = typeof msg.body?.content === "string" && String(msg.body?.contentType).toLowerCase() === "html" ? msg.body.content : "";
  const pictures: ReaderAttachment[] = msg.deletedDateTime || !TEAMS_MESSAGE_ID.test(String(msg.id)) ? []
    : hostedContentIds(html).map((id) => ({ name: IMAGE_NAME, kind: "image", size: 0, ref: `${msg.id}.${id}` }));
  // A file sent in a chat is a link to SharePoint: its name only, opened in Teams.
  const files: ReaderAttachment[] = (msg.attachments || [])
    .filter((a: any) => a?.contentType !== "messageReference" && typeof a?.name === "string" && a.name)
    .map((a: any) => ({ name: cut(a.name, NAME_CHARS), kind: kindOf("", a.name), size: 0, ref: "" }));
  const attachments = [...pictures, ...files].slice(0, FILES_MAX);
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

async function myself(get: Get = graphFetch): Promise<{ id: string; name: string; mail: string }> {
  const me = await get("/me", { $select: "id,displayName,mail,userPrincipalName" });
  return { id: me.id || "", name: me.displayName || "", mail: String(me.mail || me.userPrincipalName || "").toLowerCase() };
}

async function listChats(top: number, myId: string, get: Get = graphFetch): Promise<ReaderChat[]> {
  const data = await get("/me/chats", {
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

/**
 * One page of a chat, oldest first: the newest `top`, or with `before` (a message's time) the `top` just older than
 * it. `more`: the page came back full, so older messages may be left (a full last page costs one empty read).
 * `oldest`: the time of the page's oldest message as Graph gave it, rows this reader leaves out included, so the page
 * before it starts there.
 */
export async function readChatPage(chatId: string, top = 40, before = "", get: Get = graphFetch): Promise<{ messages: ReaderMessage[]; more: boolean; oldest: string }> {
  const until = before ? (AT.test(before) ? Date.parse(before) : NaN) : 0;
  if (!Number.isFinite(until)) throw new Error("bad --before");
  const size = Math.min(top, 50);
  const page: Record<string, string> = { $top: String(size), $orderby: "createdDateTime desc" };
  if (before) page.$filter = `createdDateTime lt ${new Date(until).toISOString()}`;
  const [me, data] = await Promise.all([myself(get), get(`/me/chats/${encodeURIComponent(chatId)}/messages`, page)]);
  const value: any[] = data.value || [];
  return {
    messages: value.map((m) => toReaderMessage(m, me.id)).filter((m): m is ReaderMessage => m !== null).reverse(),
    more: value.length >= size,
    oldest: oldestOf(value, "createdDateTime"),
  };
}

/** The earliest time among Graph's rows, as an ISO time, or "" when none reads as one. */
function oldestOf(rows: any[], field: string): string {
  const times = rows.map((r) => Date.parse(String(r?.[field] ?? ""))).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : "";
}

/** A message's time as a search hit gives it: an ISO time with a zone, nothing Date.parse would guess at. */
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * One chat opened at a message (its time, `at`): the newest `top` when the message is among them, else the `top` up
 * to and with it. Graph pages a chat newest first only (a later-than filter with that order is refused), so an older
 * message ends its page; `older` says the page does not reach the newest.
 */
export async function readChatAround(chatId: string, at: string, top = 50, get: Get = graphFetch): Promise<{ messages: ReaderMessage[]; older: boolean; more: boolean; oldest: string }> {
  const hit = AT.test(at) ? Date.parse(at) : NaN;
  if (!Number.isFinite(hit)) throw new Error("bad --at");
  const path = `/me/chats/${encodeURIComponent(chatId)}/messages`;
  const page = { $top: String(Math.min(top, 50)), $orderby: "createdDateTime desc" };
  const [me, newest] = await Promise.all([myself(get), get(path, page)]);
  const shown = (list: any[]) => list.map((m) => toReaderMessage(m, me.id)).filter((m): m is ReaderMessage => m !== null).reverse();
  const value: any[] = newest.value || [];
  const oldest = Date.parse(value[value.length - 1]?.createdDateTime ?? "");
  const full = (list: any[]) => list.length >= Number(page.$top);
  if (!full(value) || !(oldest > hit)) return { messages: shown(value), older: false, more: full(value), oldest: oldestOf(value, "createdDateTime") };
  const data = await get(path, { ...page, $filter: `createdDateTime lt ${new Date(hit + 1).toISOString()}` });
  return { messages: shown(data.value || []), older: true, more: full(data.value || []), oldest: oldestOf(data.value || [], "createdDateTime") };
}

export interface ChatHit {
  chat: ReaderChat;
  message: ReaderMessage;
}

/** Chats read at once by a search: enough to finish in a few seconds, few enough that Graph rarely says 429. */
export const SEARCH_AT_ONCE = 8;

/**
 * The words in the newest `per` messages of the newest `chats` chats, as plain text in any case, newest first.
 * Graph's own chat search is closed to this app (403), so this reads and matches here. A chat that cannot be read is
 * counted in `failed`; when none can, that is the error.
 */
export async function searchChats(q: string, opts: { chats?: number; per?: number; max?: number } = {}, get: Get = graphFetch):
    Promise<{ hits: ChatHit[]; chats: number; failed: number; more: boolean }> {
  const needle = q.toLowerCase();
  const max = opts.max ?? 20;
  const me = await myself(get);
  const chats = await listChats(opts.chats ?? 40, me.id, get);
  const reads = await mapLimit(chats, SEARCH_AT_ONCE, (c) =>
    get(`/me/chats/${encodeURIComponent(c.id)}/messages`, { $top: String(Math.min(opts.per ?? 50, 50)), $orderby: "createdDateTime desc" }));
  const hits: ChatHit[] = [];
  let failed = 0;
  let firstError: unknown;
  reads.forEach((read, i) => {
    if (read.status === "rejected") {
      failed += 1;
      firstError ??= read.reason;
      return;
    }
    for (const raw of read.value?.value || []) {
      const message = toReaderMessage(raw, me.id);
      if (message && !message.system && message.text.toLowerCase().includes(needle)) hits.push({ chat: chats[i], message });
    }
  });
  if (chats.length && failed === chats.length) throw firstError;
  hits.sort((a, b) => Date.parse(b.message.at) - Date.parse(a.message.at));
  return { hits: hits.slice(0, max), chats: chats.length, failed, more: hits.length > max };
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

/**
 * A mail's attachments as Graph lists them, inline pictures too (a mail's own pictures are attachments). Only a
 * file attachment can be fetched as bytes, so only that kind of image gets a ref.
 */
export function mailAttachments(mailId: string, list: any[]): ReaderAttachment[] {
  return list
    .filter((a) => a && typeof a.name === "string" && a.name.trim())
    .map((a): ReaderAttachment => {
      const kind = kindOf(a.contentType, a.name);
      const file = (a["@odata.type"] ?? "#microsoft.graph.fileAttachment") === "#microsoft.graph.fileAttachment";
      // A phone's HEIC photo is an image the page cannot show (media takes PNG, JPEG, GIF, WebP): a name, no button.
      const shown = !/hei[cf]/i.test(`${a.contentType || ""} ${a.name}`);
      const ref = kind === "image" && file && shown && MAIL_ID.test(mailId) && typeof a.id === "string" && ATTACHMENT_ID.test(a.id) ? `${mailId}.${a.id}` : "";
      return { name: cut(a.name.trim(), NAME_CHARS), kind, size: Number.isInteger(a.size) && a.size > 0 ? a.size : 0, ref };
    })
    .slice(0, FILES_MAX);
}

// In a body read as text, a picture the mail carries is "[cid:image001.png@01DA…]": Graph's hasAttachments leaves those out.
const INLINE_PICTURE = /\[cid:[^\]\s]{1,200}\]/;

/** One mail as a message of its conversation: only what this mail added (Graph's uniqueBody), as text. */
export function toMailMessage(msg: any, myMail: string, files?: ReaderAttachment[]): ReaderMessage | null {
  if (!msg?.id || msg.isDraft) return null;
  const text = bodyText(msg.uniqueBody) || bodyText(msg.body) || String(msg.bodyPreview || "").trim() || NO_TEXT;
  return {
    id: msg.id,
    from: mailFrom(msg) || "?",
    me: Boolean(myMail) && String(msg.from?.emailAddress?.address || "").toLowerCase() === myMail,
    at: msg.receivedDateTime || msg.sentDateTime || "",
    text: cut(text, MAIL_CHARS),
    attachments: files ?? (msg.hasAttachments ? [IN_OUTLOOK] : []),
    system: false,
  };
}

/** The attachments of the newest mails that have files or pictures. A lookup that fails leaves that mail's line. */
async function attachmentsOf(thread: any[], get: Get): Promise<Map<string, ReaderAttachment[]>> {
  const found = new Map<string, ReaderAttachment[]>();
  const withFiles = thread
    .filter((m) => m?.id && !m.isDraft && (m.hasAttachments || INLINE_PICTURE.test(bodyText(m.uniqueBody) || bodyText(m.body))))
    .sort((a, b) => Date.parse(b.receivedDateTime || "") - Date.parse(a.receivedDateTime || ""))
    .slice(0, FILE_LOOKUPS);
  // One at a time: Outlook takes 4 requests at once per mailbox, and the Mini's readers share it.
  for (const m of withFiles) {
    try {
      const data = await get(`/me/messages/${encodeURIComponent(m.id)}/attachments`, { $select: "id,name,contentType,size,isInline" });
      found.set(m.id, mailAttachments(m.id, data.value || []));
    } catch {
      // The mail keeps "附件在 Outlook 里看".
    }
  }
  return found;
}

/**
 * The conversation one mail belongs to, oldest first, his own replies included, with the attachments of its newest
 * mails. When Graph refuses the conversation filter, the one mail alone, whole.
 */
export async function readMailThread(messageId: string, get: Get = graphFetch, before = ""): Promise<{ subject: string; link: string; messages: ReaderMessage[]; more: boolean; oldest: string }> {
  const until = before ? (AT.test(before) ? Date.parse(before) : NaN) : 0;
  if (!Number.isFinite(until)) throw new Error("bad --before");
  const text = { Prefer: 'outlook.body-content-type="text"' };
  const [me, mail] = await Promise.all([
    myself(get),
    get(`/me/messages/${idSegment(messageId)}`, {
      $select: "id,conversationId,subject,from,receivedDateTime,sentDateTime,body,bodyPreview,hasAttachments,isDraft,webLink",
    }, text),
  ]);
  // With `before` (a mail's time): the 25 mails of the conversation just older than it, and nothing when there are none.
  let thread: any[] = before ? [] : [mail];
  let more = false;
  if (mail.conversationId) {
    const same = `conversationId eq '${String(mail.conversationId).replace(/'/g, "''")}'`;
    const select = "id,internetMessageId,subject,from,receivedDateTime,sentDateTime,uniqueBody,bodyPreview,hasAttachments,isDraft";
    // Newest first, so a long conversation keeps its latest mails. Graph sorts a filtered list only when the sort
    // field leads the filter; where it still refuses, the unsorted list, and last the one mail alone.
    // An older page needs the sorted list: without the sort there is no "just older", so its refusal is the error.
    const tries: Record<string, string>[] = before
      ? [{ $filter: `receivedDateTime lt ${new Date(until).toISOString()} and ${same}`, $orderby: "receivedDateTime desc" }]
      : [
        { $filter: `receivedDateTime ge 1900-01-01T00:00:00Z and ${same}`, $orderby: "receivedDateTime desc" },
        { $filter: same },
      ];
    for (const query of tries) {
      try {
        const data = await get("/me/messages", { ...query, $select: select, $top: String(MAIL_THREAD_TOP) }, text);
        if ((data.value || []).length) thread = data.value;
        // Only the sorted list can be paged: a full page of it may have older mails behind it.
        more = Boolean(query.$orderby) && (data.value || []).length >= MAIL_THREAD_TOP;
        break;
      } catch (err) {
        if (before) throw err;
        // Try the next way.
      }
    }
  }
  return {
    subject: String(mail.subject || "(no subject)"),
    link: typeof mail.webLink === "string" ? mail.webLink : "",
    messages: mailMessages(thread, me.mail, await attachmentsOf(thread, get)),
    more,
    oldest: oldestOf(thread, "receivedDateTime"),
  };
}

/** A conversation's mails oldest first. A mail he sent to himself sits in two folders: shown once. */
export function mailMessages(thread: any[], myMail: string, files: Map<string, ReaderAttachment[]> = new Map()): ReaderMessage[] {
  const seen = new Set<string>();
  const messages: ReaderMessage[] = [];
  for (const msg of thread) {
    const row = toMailMessage(msg, myMail, files.get(msg?.id));
    const key = msg?.internetMessageId || msg?.id;
    if (!row || seen.has(key)) continue;
    seen.add(key);
    messages.push(row);
  }
  return messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// --- search ---------------------------------------------------------------------------------------------------------

export interface MailHit {
  id: string;
  conversationId: string;
  subject: string;
  from: string;
  me: boolean;
  at: string;
  preview: string;
  link: string;
}

/** The words as one phrase of Graph's search: inside its quotes a backslash and a quote are escaped, so no word becomes syntax. */
export function searchPhrase(q: string): string {
  return `"${q.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Mails Graph's own search finds (any folder), newest `top`, previews only, drafts left out. */
export async function searchMail(q: string, top = 25, get: Get = graphFetch): Promise<{ items: MailHit[]; more: boolean }> {
  const [me, data] = await Promise.all([
    myself(get),
    get("/me/messages", {
      $search: searchPhrase(q),
      $top: String(Math.min(top, 50)),
      $select: "id,conversationId,subject,from,receivedDateTime,sentDateTime,bodyPreview,isDraft,webLink",
    }),
  ]);
  const items: MailHit[] = (data.value || [])
    .filter((m: any) => typeof m?.id === "string" && m.id && !m.isDraft)
    .map((m: any) => ({
      id: m.id,
      conversationId: m.conversationId || "",
      subject: cut(String(m.subject || "(no subject)"), PREVIEW_CHARS),
      from: mailFrom(m),
      me: Boolean(me.mail) && String(m.from?.emailAddress?.address || "").toLowerCase() === me.mail,
      at: m.receivedDateTime || m.sentDateTime || "",
      preview: cut(String(m.bodyPreview || "").replace(/\s+/g, " ").trim(), 300),
      link: typeof m.webLink === "string" ? m.webLink : "",
    }));
  return { items, more: typeof data["@odata.nextLink"] === "string" };
}

// --- one image, for the conversation page ---------------------------------------------------------------------------

export const MEDIA_MAX = 15 * 1024 * 1024;

/** A refusal of the image itself (too big, not an image): said as it is, never tried again. */
export class MediaRefused extends Error {}

/**
 * The image types the page shows, by their first bytes, whatever Graph's header says (it has said PNG for WebP).
 * SVG is refused (a script can ride in it), and so is anything else: BMP, HEIC, a page.
 */
export function imageType(data: Uint8Array): string | null {
  const b = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 16));
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** A GET whose answer is bytes; a test hands in a made-up one. */
export type GetBytes = (path: string) => Promise<Response>;

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

// The global fetch at call time: cli.ts has put getOnly in front of it by then.
const graphBytes: GetBytes = async (path) => fetch(`${GRAPH_BASE}${path}`, { headers: { Authorization: `Bearer ${await getAccessToken()}` } });

/** The body, read no further than `max` bytes: a stated size over it is refused before a byte is read. */
async function cappedBody(response: Response, max: number): Promise<Buffer> {
  const stated = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(stated) && stated > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaRefused("too big");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new MediaRefused("too big");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** One image's bytes and its type, or MediaRefused. */
export async function readMedia(path: string, get: GetBytes = graphBytes): Promise<{ mime: string; data: Buffer }> {
  const response = await withRetry(async () => {
    const r = await get(path);
    if (!r.ok) throw new Error(`Graph API ${r.status}: ${cut(await r.text(), 300)}`);
    return r;
  });
  const data = await cappedBody(response, MEDIA_MAX);
  const mime = imageType(data);
  if (!mime) throw new MediaRefused("not an image");
  return { mime, data };
}

const segment = (id: string) => encodeURIComponent(id);

/** A picture a Teams message carries. */
export const hostedContentPath = (chatId: string, messageId: string, contentId: string) =>
  `/chats/${segment(chatId)}/messages/${segment(messageId)}/hostedContents/${segment(contentId)}/$value`;

/** A file attached to a mail, or one of its inline pictures. */
export const attachmentPath = (messageId: string, attachmentId: string) => `/me/messages/${segment(messageId)}/attachments/${segment(attachmentId)}/$value`;

/** The ids `media` takes, as the reader made them. */
export const MEDIA_IDS = { teamsMessage: TEAMS_MESSAGE_ID, content: PART_ID, mail: MAIL_ID, attachment: ATTACHMENT_ID };

/**
 * Whether a mail belongs to the conversation the page shows, named by `ref` (the mail the thread was opened from): the
 * same mail, or both carry one conversationId. Without this a caller could read a picture from any mail in the box.
 */
export async function sameConversation(ref: string, messageId: string, get: Get = graphFetch): Promise<boolean> {
  if (ref === messageId) return true;
  const conversation = async (id: string) => {
    const mail = await get(`/me/messages/${segment(id)}`, { $select: "conversationId" });
    return typeof mail?.conversationId === "string" ? mail.conversationId : "";
  };
  const [a, b] = await Promise.all([conversation(ref), conversation(messageId)]);
  return a !== "" && a === b;
}
