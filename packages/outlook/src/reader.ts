// Read-only shapes of the personal mailbox for the Ming HQ panel's message list: brain scripts/hq-messages.py runs
// `cli.js threads | mail-thread | search-mail`. The rows have the shape msgraph's src/reader.ts gives for work mail, so the
// script reads both alike.
//
// Nothing here writes. The token this package holds can send and change mail (Mail.Send, Mail.ReadWrite), so the
// limit is in the code: every Graph call goes through readOnlyFetch, which refuses any method but GET, a body, and
// any host but Graph; and this file never imports graph.ts, where the send, reply and mark-read helpers live.
// What leaves here is plain text cut to a size and attachment names; HTML and attachment bytes never do.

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
    return fetchImpl(String(url), { method: "GET", headers: init.headers });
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

export interface ReaderMessage {
  id: string;
  from: string;
  me: boolean;
  at: string;
  text: string;
  attachments: string[];
  system: boolean;
}

/** A mail's file names, never an inline picture (those are part of its body); null when they were not looked up. */
export function fileNames(attachments: any[]): string[] {
  return attachments
    .filter((a) => a && a.isInline !== true && typeof a.name === "string" && a.name.trim())
    .map((a) => cut(a.name.trim(), NAME_CHARS))
    .slice(0, FILES_MAX);
}

/** One mail as a message of its conversation: only what this mail added (Graph's uniqueBody), as text. */
export function toMailMessage(msg: any, myMail: string, files?: string[]): ReaderMessage | null {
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
export function mailMessages(thread: any[], myMail: string, files: Map<string, string[]> = new Map()): ReaderMessage[] {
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

  /** The file names of the newest mails that have files. A lookup that fails leaves that mail's fixed line. */
  async function filesOf(thread: any[]): Promise<Map<string, string[]>> {
    const files = new Map<string, string[]>();
    const withFiles = thread
      .filter((m) => m?.id && m.hasAttachments && !m.isDraft)
      .sort((a, b) => Date.parse(b.receivedDateTime || "") - Date.parse(a.receivedDateTime || ""))
      .slice(0, FILE_LOOKUPS);
    // One at a time: Outlook takes 4 requests at once per mailbox, and the Mini's readers share it.
    for (const msg of withFiles) {
      try {
        const data = await graphGet(`/me/messages/${encodeURIComponent(msg.id)}/attachments`, { $select: "name,isInline,contentType" });
        files.set(msg.id, fileNames(data.value || []));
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
  async function readMailThread(messageId: string): Promise<{ subject: string; link: string; messages: ReaderMessage[] }> {
    const text = { Prefer: 'outlook.body-content-type="text"' };
    const [me, mail] = await Promise.all([
      myMail(),
      graphGet(`/me/messages/${encodeURIComponent(messageId)}`, {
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
          const data = await graphGet("/me/messages", { ...query, $select: select, $top: String(MAIL_THREAD_TOP) }, text);
          if ((data.value || []).length) thread = data.value;
          break;
        } catch {
          // Try the next way.
        }
      }
    }
    return {
      subject: String(mail.subject || "(no subject)"),
      link: typeof mail.webLink === "string" ? mail.webLink : "",
      messages: mailMessages(thread, me, await filesOf(thread)),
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

  return { listThreads, readMailThread, searchMail };
}
