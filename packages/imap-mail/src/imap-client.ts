import { ImapFlow, type FetchMessageObject, type SearchObject } from "imapflow";
import { simpleParser, type Attachment } from "mailparser";
import { distinctFileNames } from "./save-attachment.js";

// imapflow's AuthenticationFailure class exists internally (lib/tools.js) but is NOT
// re-exported from the package's main entry — confirmed via `node -e "import('imapflow').then(m=>console.log(Object.keys(m)))"`
// (only ImapFlow/default/module.exports). Duck-type on the properties it sets instead
// of importing/instanceof-checking a class that doesn't actually exist at that path.
function isAuthFailure(err: unknown): err is Error & { authenticationFailed: true; response?: string; serverResponseCode?: string } {
  return err instanceof Error && (err as any).authenticationFailed === true;
}

export interface MailSummary {
  uid: number;
  subject: string;
  from: string;
  receivedAt: string | null;
  isRead: boolean;
  hasAttachments: boolean;
  preview: string;
}

export interface MailFull {
  uid: number;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  receivedAt: string | null;
  isRead: boolean;
  hasAttachments: boolean;
  body: string;
}

export interface MailAttachment {
  index: number;
  /** The name a download saves it as: the sender's, made safe, and numbered where two of one mail's would match */
  filename: string;
  contentType: string;
  size: number;
  content: Buffer;
}

// An mcp.json value like "${GMAIL_APP_PASSWORD}" (Claude Code) or "${env:GMAIL_APP_PASSWORD}" (VS Code) whose
// variable was unset reaches this process as that literal text. Sent as the password it fails as "Invalid
// credentials", which reads like a revoked app password. Only the variable's name is returned, never the value.
// The whole value, blanks and line breaks around it aside (env files often carry them), has to be the placeholder: a
// password may hold "${x}" in its middle, and is sent as it is. A real password that is exactly "${word}" can't be told
// from a placeholder, so it is refused with "word" named as the variable; that case is left as it is.
const PLACEHOLDER = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/;

function unexpandedVariable(value: string | undefined): string | null {
  return PLACEHOLDER.exec((value ?? "").trim())?.[1] ?? null;
}

function readConfig() {
  const host = process.env.IMAP_MCP_HOST;
  const user = process.env.IMAP_MCP_USER;
  const password = process.env.IMAP_MCP_PASSWORD;
  const label = process.env.IMAP_MCP_LABEL || host || "IMAP account";
  const port = Number(process.env.IMAP_MCP_PORT || 993);

  const missing = [
    !host && "IMAP_MCP_HOST",
    !user && "IMAP_MCP_USER",
    !password && "IMAP_MCP_PASSWORD",
  ].filter(Boolean);

  if (missing.length > 0) {
    throw new Error(
      `Missing env var(s): ${missing.join(", ")}. Set these in the mcp.json entry for this server ` +
        `(see packages/imap-mail/README.md for how to get an app password per provider).`
    );
  }

  const unexpanded = ["IMAP_MCP_HOST", "IMAP_MCP_PORT", "IMAP_MCP_USER", "IMAP_MCP_PASSWORD"].flatMap((name) => {
    const source = unexpandedVariable(process.env[name]);
    return source ? [`${name} is still the placeholder for ${source}: ${source} is not set`] : [];
  });
  if (unexpanded.length > 0) {
    throw new Error(
      `${unexpanded.join("; ")} in the environment that started this server, so the MCP client passed the ` +
        `placeholder through. Set it there and restart the server; nothing was sent to the mail server.`
    );
  }

  return { host: host!, port, user: user!, password: password!, label };
}

async function withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const { host, port, user, password, label } = readConfig();
  const client = new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user, pass: password },
    logger: false,
  });

  // A socket error after connect is emitted as 'error'; with no listener Node throws it and the
  // whole MCP server exits. The command in flight still rejects, so the tool call reports it.
  client.on("error", (err) => console.error(`[imap-mail] connection error: ${err instanceof Error ? err.message : err}`));

  try {
    await client.connect();
  } catch (err) {
    // A refused login leaves imapflow's socket open; close it, or every failed call holds a connection until exit.
    client.close();
    if (isAuthFailure(err)) {
      throw new Error(
        `Could not sign in to ${label} (${user}) via IMAP — server said: "${err.response || err.message}"` +
          (err.serverResponseCode ? ` [${err.serverResponseCode}]` : "") +
          `. Check IMAP_MCP_PASSWORD is a current app password/authorization code (no extra spaces), and that ` +
          `IMAP access is actually enabled in the account's mail settings — see README.md.`
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not connect to ${label} (${user}) via IMAP: ${message}. ` +
        `Check IMAP_MCP_HOST/IMAP_MCP_PORT are correct and the network allows the connection.`
    );
  }

  try {
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      // best-effort — connection may already be closed
    }
  }
}

// imapflow leaves an unparseable Date header as the raw string. Fall back to INTERNALDATE (when
// the server got the mail) instead of throwing on it or showing the time of the call.
function receivedAt(msg: FetchMessageObject): string | null {
  for (const value of [msg.envelope?.date, msg.internalDate]) {
    if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString();
  }
  return null;
}

const SUMMARY_QUERY = { envelope: true, flags: true, bodyStructure: true, internalDate: true, uid: true } as const;

function summarize(msg: FetchMessageObject): MailSummary {
  const envelope = msg.envelope;
  const fromAddr = envelope?.from?.[0];
  const from = fromAddr ? `${fromAddr.name ? `${fromAddr.name} ` : ""}<${fromAddr.address}>` : "Unknown";
  const bodyText = msg.bodyStructure ? "" : "";

  return {
    uid: msg.uid,
    subject: envelope?.subject || "(no subject)",
    from,
    receivedAt: receivedAt(msg),
    isRead: msg.flags ? msg.flags.has("\\Seen") : false,
    hasAttachments: !!msg.bodyStructure && hasAttachmentPart(msg.bodyStructure),
    preview: bodyText.slice(0, 150),
  };
}

// bodyStructure is a nested tree; a part counts as an attachment if it has a
// filename or an explicit "attachment" disposition.
function hasAttachmentPart(part: any): boolean {
  if (!part) return false;
  if (part.disposition === "attachment" || part.dispositionParameters?.filename || part.parameters?.name) {
    if (part.disposition === "attachment" || part.dispositionParameters?.filename) return true;
  }
  const children = part.childNodes as any[] | undefined;
  if (children) {
    return children.some(hasAttachmentPart);
  }
  return false;
}

// imapflow's search() returns false when the server refuses the command, and undefined when no mailbox is selected any
// more (the connection closed after the lock). Neither is "no mail".
export function checkSearch(uids: number[] | false | undefined, what: string): number[] {
  if (!Array.isArray(uids)) throw new Error(`The ${what} search failed: the server refused it or it could not be sent.`);
  return uids;
}

// Servers answer FETCH in mailbox order whatever order the UIDs were asked in: put the newest first.
// Called with the UIDs a search just found, so no rows back is never "no mail": imapflow's fetch() returns nothing when
// the mailbox is gone (the connection closed), and a server returns nothing for mail deleted since the search.
async function fetchNewestFirst(client: ImapFlow, uids: number[]): Promise<MailSummary[]> {
  const results: MailSummary[] = [];
  for await (const msg of client.fetch(uids, SUMMARY_QUERY, { uid: true })) {
    results.push(summarize(msg));
  }
  if (results.length === 0) {
    throw new Error(
      `The search found ${uids.length} email${uids.length === 1 ? "" : "s"} but the server returned none of them: ` +
        `the connection closed or they were deleted just now. Try again.`
    );
  }
  return results.sort((a, b) => b.uid - a.uid);
}

export async function listInbox(count: number, unreadOnly: boolean): Promise<MailSummary[]> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const total = client.mailbox && typeof client.mailbox !== "boolean" ? client.mailbox.exists : 0;
      if (total === 0) return [];

      const searchCriteria: SearchObject = unreadOnly ? { seen: false } : { all: true };
      const uids = checkSearch(await client.search(searchCriteria, { uid: true }), "inbox");
      if (uids.length === 0) return [];
      return await fetchNewestFirst(client, uids.slice(-count));
    } finally {
      lock.release();
    }
  });
}

export async function searchMail(query: string, count: number): Promise<MailSummary[]> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = checkSearch(
        await client.search({ or: [{ subject: query }, { from: query }, { body: query }] }, { uid: true }),
        "keyword"
      );
      if (uids.length === 0) return [];
      return await fetchNewestFirst(client, uids.slice(-count));
    } finally {
      lock.release();
    }
  });
}

export async function readMessage(uid: number): Promise<MailFull> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(
        String(uid),
        { envelope: true, flags: true, bodyStructure: true, internalDate: true, source: true },
        { uid: true }
      );
      if (!msg || !msg.source) {
        throw new Error(`Message with UID ${uid} not found.`);
      }

      const parsed = await simpleParser(msg.source);
      const body = parsed.text || (parsed.html ? parsed.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "(empty body)");

      const toList = Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [];
      const ccList = Array.isArray(parsed.cc) ? parsed.cc : parsed.cc ? [parsed.cc] : [];

      return {
        uid,
        subject: parsed.subject || "(no subject)",
        from: parsed.from?.text || "Unknown",
        to: toList.map((a) => a.text),
        cc: ccList.map((a) => a.text),
        // not parsed.date: mailparser puts the time of parsing in for a missing or broken Date header
        receivedAt: receivedAt(msg),
        isRead: msg.flags ? msg.flags.has("\\Seen") : false,
        hasAttachments: (parsed.attachments || []).length > 0,
        body,
      };
    } finally {
      lock.release();
    }
  });
}

// The list and the download both name every attachment of the mail, so the two always agree on each one's name.
function savedNames(attachments: Attachment[]): string[] {
  return distinctFileNames(attachments.map((a, i) => a.filename || `attachment-${i}`));
}

export async function listAttachments(uid: number): Promise<Omit<MailAttachment, "content">[]> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) {
        throw new Error(`Message with UID ${uid} not found.`);
      }
      const attachments = (await simpleParser(msg.source)).attachments || [];
      const names = savedNames(attachments);
      return attachments.map((a, i) => ({
        index: i,
        filename: names[i],
        contentType: a.contentType,
        size: a.size,
      }));
    } finally {
      lock.release();
    }
  });
}

export async function downloadAttachment(uid: number, index: number): Promise<MailAttachment> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) {
        throw new Error(`Message with UID ${uid} not found.`);
      }
      const attachments = (await simpleParser(msg.source)).attachments || [];
      const attachment = attachments[index];
      if (!attachment) {
        throw new Error(`No attachment at index ${index}. Use imap_attachments first to list valid indices.`);
      }
      return {
        index,
        filename: savedNames(attachments)[index],
        contentType: attachment.contentType,
        size: attachment.size,
        content: attachment.content as Buffer,
      };
    } finally {
      lock.release();
    }
  });
}

export interface MarkReadResult {
  marked: number[];
  notFound: number[];
}

export async function markAsRead(uids: number[]): Promise<MarkReadResult> {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const asked = [...new Set(uids)];
      const found = new Set(checkSearch(await client.search({ uid: asked.join(",") }, { uid: true }), "UID"));
      const marked = asked.filter((uid) => found.has(uid));
      const notFound = asked.filter((uid) => !found.has(uid));
      if (marked.length > 0 && !(await client.messageFlagsAdd(marked, ["\\Seen"], { uid: true }))) {
        throw new Error(`The server refused to mark UID ${marked.join(", ")} as read.`);
      }
      return { marked, notFound };
    } finally {
      lock.release();
    }
  });
}

export function accountLabel(): string {
  return process.env.IMAP_MCP_LABEL || process.env.IMAP_MCP_HOST || "IMAP account";
}
