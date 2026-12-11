// Read-only shapes of the personal mailbox for the Ming HQ panel's message list: brain scripts/hq-messages.py runs
// `cli.js threads | mail-thread | search-mail | media`. The rows have the shape msgraph's src/reader.ts gives for work
// mail, so the script reads both alike.
//
// Nothing here writes. The token this package holds can send and change mail (Mail.Send, Mail.ReadWrite), so the
// limit is in the code: every Graph call goes through readOnlyFetch, which refuses any method but GET, a body, and
// any host but Graph; and this file never imports graph.ts, where the send, reply and mark-read helpers live.
// What leaves here is plain text cut to a size and attachment names; HTML never does, and an image's bytes only through
// readMedia, one image the panel asked for, checked first.

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const PREVIEW_CHARS = 200;
const MAIL_CHARS = 12000;
const THREADS_TOP = 40;
const MAIL_THREAD_TOP = 25;
const NAME_CHARS = 120;
const FILES_MAX = 20;
// Attachment names cost one Graph call per mail: the newest few mails that have files get them, the rest a line.
const FILE_LOOKUPS = 8;
const RETRY_MS = 3000;
const NO_TEXT = "[没有正文]";
const IN_OUTLOOK = "附件在 Outlook 里看";

export interface ReadOnlyInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface ReadOnlyResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
  text(): Promise<string>;
  /** An image's bytes come through these (fetch's Response has both). */
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
}

export type Fetch = (url: string, init?: ReadOnlyInit) => Promise<ReadOnlyResponse>;

/**
 * The only way this reader reaches the network: GET to Graph, nothing else. A refusal is an error before anything
 * is sent, so a later edit that adds a POST here fails its first test instead of sending mail.
 */
export function readOnlyFetch(fetchImpl: Fetch): Fetch {
  return (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    if (method !== "GET") return Promise.reject(new Error(`read-only: ${method} refused`));
    if (init.body !== undefined && init.body !== null) return Promise.reject(new Error("read-only: a request with a body refused"));
    if (!String(url).startsWith(`${GRAPH_BASE}/`)) return Promise.reject(new Error("read-only: only Graph is read"));
    // Frozen, so nothing between this check and the network (the cli's local-Graph hop, a later wrapper) can turn
    // the GET into a write; a test also tells by it that a request came through here.
    return fetchImpl(String(url), Object.freeze({ method: "GET", headers: Object.freeze({ ...init.headers }) }));
  };
}

/**
 * Graph answers "too many requests" (429) or "busy" (503, 504) now and then. One more try after a short wait;
 * anything else, and a second refusal, is the error.
 */
export async function withRetry<T>(run: () => Promise<T>, waitMs = RETRY_MS): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!/^Graph API (429|503|504)\b/.test(String((err as Error)?.message))) throw err;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return run();
  }
}

/** The first `max` characters (whole ones: an emoji is never cut in half), with an ellipsis when cut. */
export function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
}

/** An HTML body as text, for when Graph ignores the ask for text: paragraphs stay lines, a link keeps its address. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b[^>]*>/gi, "[图片]")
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

const mailFrom = (msg: any): string => msg?.from?.emailAddress?.name || msg?.from?.emailAddress?.address || "";

// --- the inbox, one row per conversation --------------------------------------------------------------------------

export interface ReaderMail {
  id: string;
  conversationId: string;
  subject: string;
  from: string;
  people: string[];
  at: string;
  preview: string;
  unread: number;
  count: number;
  hasAttachments: boolean;
  link: string;
}

/**
 * Inbox messages, newest first, as one row per conversation: its newest mail, who wrote in it (newest first), how
 * many came and how many are unread, all inside the window that was read. The newest `top` conversations.
 */
export function toReaderMails(messages: any[], top = THREADS_TOP): ReaderMail[] {
  const rows = new Map<string, ReaderMail>();
  for (const msg of messages) {
    if (!msg?.id || !msg.receivedDateTime) continue;
    const key = msg.conversationId || msg.id;
    const who = mailFrom(msg);
    const row = rows.get(key);
    if (row) {
      row.count += 1;
      row.unread += msg.isRead === false ? 1 : 0;
      row.hasAttachments ||= Boolean(msg.hasAttachments);
      if (who && !row.people.includes(who) && row.people.length < 5) row.people.push(who);
      continue;
    }
    rows.set(key, {
      id: msg.id,
      conversationId: msg.conversationId || "",
      subject: cut(String(msg.subject || "(no subject)"), PREVIEW_CHARS),
      from: who,
      people: who ? [who] : [],
      at: msg.receivedDateTime,
      preview: cut(String(msg.bodyPreview || "").replace(/\s+/g, " ").trim(), PREVIEW_CHARS),
      unread: msg.isRead === false ? 1 : 0,
      count: 1,
      hasAttachments: Boolean(msg.hasAttachments),
      link: typeof msg.webLink === "string" ? msg.webLink : "",
    });
  }
  return [...rows.values()].slice(0, top);
}

// --- one conversation -----------------------------------------------------------------------------------------------

/** A file or picture of a mail. `ref` is set only for an image readMedia can fetch: "{mail id}.{attachment id}". */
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

// The ids a ref is made of, as hq-messages.py and the panel check them again: no dot, nothing that starts like an
// option, one path segment once encoded.
const MAIL_ID = /^[A-Za-z0-9][A-Za-z0-9_+/=-]{19,599}$/;
/** A mail's time as the panel gives it back for an older page: an ISO time with a zone. */
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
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

/**
 * A mail's attachments as Graph lists them, inline pictures too (a mail's own pictures are attachments). Only a file
 * attachment can be fetched as bytes, so only that kind of image gets a ref.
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

// --- search -----------------------------------------------------------------------------------------------------------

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

/** Search results as hits: previews only, a draft left out, his own mail marked. */
export function toMailHits(messages: any[], myMail: string): MailHit[] {
  return messages
    .filter((m) => typeof m?.id === "string" && m.id && !m.isDraft)
    .map((m) => ({
      id: m.id,
      conversationId: m.conversationId || "",
      subject: cut(String(m.subject || "(no subject)"), PREVIEW_CHARS),
      from: mailFrom(m),
      me: Boolean(myMail) && String(m.from?.emailAddress?.address || "").toLowerCase() === myMail,
      at: m.receivedDateTime || m.sentDateTime || "",
      preview: cut(String(m.bodyPreview || "").replace(/\s+/g, " ").trim(), 300),
      link: typeof m.webLink === "string" ? m.webLink : "",
    }));
}

// --- the reader -----------------------------------------------------------------------------------------------------

export interface ReaderDeps {
  fetch: Fetch;
  /** A silent token; throws SIGN_IN_REQUIRED when the sign-in has lapsed. */
  token: () => Promise<string>;
  retryMs?: number;
}

export function createReader(deps: ReaderDeps) {
  const get = readOnlyFetch(deps.fetch);

  async function graphGet(path: string, params: Record<string, string> = {}, headers: Record<string, string> = {}): Promise<any> {
    const url = new URL(`${GRAPH_BASE}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return withRetry(async () => {
      const token = await deps.token();
      const response = await get(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...headers } });
      if (!response.ok) throw new Error(`Graph API ${response.status}: ${cut(await response.text(), 300)}`);
      return response.json();
    }, deps.retryMs ?? RETRY_MS);
  }

  /** The newest conversations of the inbox, from its newest `mailsTop` mails: one Graph call. */
  async function listThreads(mailsTop = 80): Promise<{ outlook: { ok: true; items: ReaderMail[] } }> {
    const data = await graphGet("/me/mailFolders/inbox/messages", {
      $top: String(Math.min(mailsTop, 100)),
      $select: "id,conversationId,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,webLink",
      $orderby: "receivedDateTime desc",
    });
    return { outlook: { ok: true, items: toReaderMails(data.value || []) } };
  }

  async function myMail(): Promise<string> {
    const me = await graphGet("/me", { $select: "mail,userPrincipalName" });
    return String(me.mail || me.userPrincipalName || "").toLowerCase();
  }

  /** The attachments of the newest mails that have files or pictures. A lookup that fails leaves that mail's line. */
  async function filesOf(thread: any[]): Promise<Map<string, ReaderAttachment[]>> {
    const files = new Map<string, ReaderAttachment[]>();
    const withFiles = thread
      .filter((m) => m?.id && !m.isDraft && (m.hasAttachments || INLINE_PICTURE.test(bodyText(m.uniqueBody) || bodyText(m.body))))
      .sort((a, b) => Date.parse(b.receivedDateTime || "") - Date.parse(a.receivedDateTime || ""))
      .slice(0, FILE_LOOKUPS);
    // One at a time: Outlook takes 4 requests at once per mailbox, and the Mini's readers share it.
    for (const msg of withFiles) {
      try {
        const data = await graphGet(`/me/messages/${encodeURIComponent(msg.id)}/attachments`, { $select: "id,name,contentType,size,isInline" });
        files.set(msg.id, mailAttachments(msg.id, data.value || []));
      } catch {
        // The mail keeps "附件在 Outlook 里看".
      }
    }
    return files;
  }

  /**
   * The conversation one mail belongs to, oldest first, his own replies included, each mail's file names. When Graph
   * refuses the conversation filter, the one mail alone, whole.
   */
  async function readMailThread(messageId: string, before = ""): Promise<{ subject: string; link: string; messages: ReaderMessage[]; more: boolean; oldest: string }> {
    const until = before ? (AT.test(before) ? Date.parse(before) : NaN) : 0;
    if (!Number.isFinite(until)) throw new Error("bad --before");
    const text = { Prefer: 'outlook.body-content-type="text"' };
    const [me, mail] = await Promise.all([
      myMail(),
      graphGet(`/me/messages/${encodeURIComponent(messageId)}`, {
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
          const data = await graphGet("/me/messages", { ...query, $select: select, $top: String(MAIL_THREAD_TOP) }, text);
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
      messages: mailMessages(thread, me, await filesOf(thread)),
      more,
      // The earliest time among the mails read, drafts included: the page before this one starts there.
      oldest: ((times) => (times.length ? new Date(Math.min(...times)).toISOString() : ""))(thread.map((m) => Date.parse(String(m?.receivedDateTime ?? ""))).filter(Number.isFinite)),
    };
  }

  /** Mails Graph's own search finds (any folder), the newest `top` it gives. Graph takes no sort with a search. */
  async function searchMail(q: string, top = 25): Promise<{ items: MailHit[]; more: boolean }> {
    const [me, data] = await Promise.all([
      myMail(),
      graphGet("/me/messages", {
        $search: searchPhrase(q),
        $top: String(Math.min(top, 50)),
        $select: "id,conversationId,subject,from,receivedDateTime,sentDateTime,bodyPreview,isDraft,webLink",
      }),
    ]);
    return { items: toMailHits(data.value || [], me), more: typeof data["@odata.nextLink"] === "string" };
  }

  /** One attached image's bytes and its type, or MediaRefused: one GET, read no further than 15 MB. */
  async function readMedia(messageId: string, attachmentId: string): Promise<{ mime: string; data: Buffer }> {
    const url = `${GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`;
    const response = await withRetry(async () => {
      const token = await deps.token();
      const r = await get(url, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error(`Graph API ${r.status}: ${cut(await r.text(), 300)}`);
      return r;
    }, deps.retryMs ?? RETRY_MS);
    const data = await cappedBody(response, MEDIA_MAX);
    const mime = imageType(data);
    if (!mime) throw new MediaRefused("not an image");
    return { mime, data };
  }

  /**
   * Whether a mail belongs to the conversation the page shows, named by `ref` (the mail the thread was opened from): the
   * same mail, or both carry one conversationId. Without this a caller could read a picture from any mail in the box.
   */
  async function sameConversation(ref: string, messageId: string): Promise<boolean> {
    if (ref === messageId) return true;
    const conversation = async (id: string) => {
      const mail = await graphGet(`/me/messages/${encodeURIComponent(id)}`, { $select: "conversationId" });
      return typeof mail?.conversationId === "string" ? mail.conversationId : "";
    };
    const [a, b] = await Promise.all([conversation(ref), conversation(messageId)]);
    return a !== "" && a === b;
  }

  return { listThreads, readMailThread, searchMail, readMedia, sameConversation };
}

// --- one image, for the conversation page ---------------------------------------------------------------------------

export const MEDIA_MAX = 15 * 1024 * 1024;

/** The ids `media` takes, as the reader made them. */
export const MEDIA_IDS = { mail: MAIL_ID, attachment: ATTACHMENT_ID };

/** A refusal of the image itself (too big, not an image): said as it is, never tried again. */
export class MediaRefused extends Error {}

/**
 * The image types the page shows, by their first bytes, whatever Graph's header says. SVG is refused (a script can
 * ride in it), and so is anything else: BMP, HEIC, a page.
 */
export function imageType(data: Uint8Array): string | null {
  const b = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 16));
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** The body, read no further than `max` bytes: a stated size over it is refused before a byte is read. */
async function cappedBody(response: ReadOnlyResponse, max: number): Promise<Buffer> {
  const stated = Number(response.headers?.get("content-length") ?? "");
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
