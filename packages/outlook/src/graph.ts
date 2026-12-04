import type { FileAttachment } from "./attachments.js";
import { getAccessToken } from "./auth.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

async function graphFetch(
  path: string,
  params?: Record<string, string>,
  extraHeaders?: Record<string, string>
): Promise<any> {
  const token = await getAccessToken();
  const url = new URL(`${GRAPH_BASE}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }

  const response = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}`, ...(extraHeaders ?? {}) },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Graph API ${response.status}: ${body}`);
  }

  return response.json();
}

async function graphPatch(
  path: string,
  body: Record<string, unknown>
): Promise<void> {
  const token = await getAccessToken();
  const response = await fetch(`${GRAPH_BASE}${path}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Graph API PATCH ${response.status}: ${text}`);
  }
}

async function graphPost(
  path: string,
  body: Record<string, unknown>
): Promise<void> {
  const token = await getAccessToken();
  const response = await fetch(`${GRAPH_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Graph API POST ${response.status}: ${text}`);
  }
}

async function graphPostJson<T>(
  path: string,
  body: Record<string, unknown>
): Promise<T> {
  const token = await getAccessToken();
  const response = await fetch(`${GRAPH_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Graph API POST ${response.status}: ${text}`);
  }
  return (await response.json()) as T;
}

async function graphPostEmpty(path: string): Promise<void> {
  const token = await getAccessToken();
  const response = await fetch(`${GRAPH_BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Length": "0" },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Graph API POST ${response.status}: ${text}`);
  }
}

/**
 * An Outlook item ID (message, attachment, folder) as one URL path segment, in the REST form Graph
 * takes. The EWS form, the ItemID= in an Outlook web link, has "/" and "+" where the REST form has
 * "-" and "_". Encoding alone isn't enough: Graph decodes %2F back to "/" before it splits the path,
 * and a reply then 400s with "Resource not found for the segment".
 */
function idSegment(id: string): string {
  return encodeURIComponent(id.replaceAll("/", "-").replaceAll("+", "_"));
}

// --- Types ---

export interface MailMessage {
  id: string;
  subject: string;
  from: string;
  receivedAt: string;
  preview: string;
  isRead: boolean;
  hasAttachments: boolean;
  importance: string;
}

export interface MailDetail {
  id: string;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  receivedAt: string;
  body: string;
  isRead: boolean;
  hasAttachments: boolean;
  importance: string;
  conversationId: string;
}

// --- API Functions ---

export async function whoAmI(): Promise<{ upn: string; name: string }> {
  const me = await graphFetch("/me", { $select: "userPrincipalName,mail,displayName" });
  return { upn: me.userPrincipalName ?? me.mail ?? "", name: me.displayName ?? "" };
}

export async function listInbox(
  top = 15,
  filter?: string
): Promise<MailMessage[]> {
  const params: Record<string, string> = {
    $top: String(top),
    $select:
      "id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,importance",
    $orderby: "receivedDateTime desc",
  };
  if (filter) {
    params.$filter = filter;
  }

  // /me/messages spans every folder (Junk, Sent, GitHub...), so "inbox" has to name the folder.
  const data = await graphFetch("/me/mailFolders/inbox/messages", params);

  return (data.value || []).map((msg: any) => ({
    id: msg.id,
    subject: msg.subject || "(no subject)",
    from: msg.from?.emailAddress?.name || msg.from?.emailAddress?.address || "Unknown",
    receivedAt: msg.receivedDateTime,
    preview: msg.bodyPreview || "",
    isRead: msg.isRead,
    hasAttachments: msg.hasAttachments,
    importance: msg.importance,
  }));
}

export async function searchMail(
  query: string,
  top = 10
): Promise<MailMessage[]> {
  const params: Record<string, string> = {
    $top: String(top),
    $select:
      "id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,importance",
    $search: `"${query}"`,
  };

  // Graph requires ConsistencyLevel: eventual for $search; without it the request 400s.
  const data = await graphFetch("/me/messages", params, {
    ConsistencyLevel: "eventual",
  });

  return (data.value || []).map((msg: any) => ({
    id: msg.id,
    subject: msg.subject || "(no subject)",
    from: msg.from?.emailAddress?.name || msg.from?.emailAddress?.address || "Unknown",
    receivedAt: msg.receivedDateTime,
    preview: msg.bodyPreview || "",
    isRead: msg.isRead,
    hasAttachments: msg.hasAttachments,
    importance: msg.importance,
  }));
}

export async function readMessage(messageId: string): Promise<MailDetail> {
  const data = await graphFetch(
    `/me/messages/${idSegment(messageId)}`,
    {
      $select:
        "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,hasAttachments,importance,conversationId",
    }
  );

  return {
    id: data.id,
    subject: data.subject || "(no subject)",
    from:
      data.from?.emailAddress?.name || data.from?.emailAddress?.address || "Unknown",
    to: (data.toRecipients || []).map(
      (r: any) => r.emailAddress?.name || r.emailAddress?.address
    ),
    cc: (data.ccRecipients || []).map(
      (r: any) => r.emailAddress?.name || r.emailAddress?.address
    ),
    receivedAt: data.receivedDateTime,
    body: stripHtml(data.body?.content || ""),
    isRead: data.isRead,
    hasAttachments: data.hasAttachments,
    importance: data.importance,
    conversationId: data.conversationId,
  };
}

export async function listUnread(top = 15): Promise<MailMessage[]> {
  return listInbox(top, "isRead eq false");
}

// Walks a "Parent/Child" path one level at a time; a bare name only matches top-level folders.
async function resolveFolderId(path: string): Promise<string> {
  let listUrl = "/me/mailFolders";
  let id = "";
  for (const name of path.split("/").map((p) => p.trim()).filter(Boolean)) {
    const found = await graphFetch(listUrl, {
      // OData escapes single quotes by doubling them. Folders like "Mike's stuff" otherwise 400.
      $filter: `displayName eq '${name.replace(/'/g, "''")}'`,
      $select: "id,displayName",
    });
    id = (found.value || [])[0]?.id;
    if (!id) throw new Error(`Mail folder "${path}" not found (no "${name}" at that level)`);
    listUrl = `/me/mailFolders/${idSegment(id)}/childFolders`;
  }
  if (!id) throw new Error("Folder name is empty");
  return id;
}

export async function listFolderMessages(
  folderName: string,
  top = 15,
  unreadOnly = false
): Promise<MailMessage[]> {
  const folderId = await resolveFolderId(folderName);

  const params: Record<string, string> = {
    $top: String(top),
    $select:
      "id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,importance",
    $orderby: "receivedDateTime desc",
  };
  if (unreadOnly) {
    params.$filter = "isRead eq false";
  }

  const data = await graphFetch(
    `/me/mailFolders/${idSegment(folderId)}/messages`,
    params
  );

  return (data.value || []).map((msg: any) => ({
    id: msg.id,
    subject: msg.subject || "(no subject)",
    from:
      msg.from?.emailAddress?.name || msg.from?.emailAddress?.address || "Unknown",
    receivedAt: msg.receivedDateTime,
    preview: msg.bodyPreview || "",
    isRead: msg.isRead,
    hasAttachments: msg.hasAttachments,
    importance: msg.importance,
  }));
}

async function attachAll(messageId: string, files: FileAttachment[]): Promise<void> {
  for (const file of files) {
    await graphPost(`/me/messages/${idSegment(messageId)}/attachments`, {
      "@odata.type": "#microsoft.graph.fileAttachment",
      ...file,
    });
  }
}

export async function sendMail(
  to: string[],
  subject: string,
  body: string,
  cc?: string[],
  bcc?: string[],
  attachments: FileAttachment[] = []
): Promise<void> {
  if (attachments.length) {
    const draft = await createDraft(to, subject, body, cc, bcc);
    await attachAll(draft.id, attachments);
    await graphPostEmpty(`/me/messages/${idSegment(draft.id)}/send`);
    return;
  }
  const toRecipients = to.map((addr) => ({
    emailAddress: { address: addr },
  }));
  const ccRecipients = (cc || []).map((addr) => ({
    emailAddress: { address: addr },
  }));
  const bccRecipients = (bcc || []).map((addr) => ({
    emailAddress: { address: addr },
  }));

  await graphPost("/me/sendMail", {
    message: {
      subject,
      body: { contentType: "Text", content: body },
      toRecipients,
      ccRecipients,
      bccRecipients,
    },
  });
}

export async function createDraft(
  to: string[],
  subject: string,
  body: string,
  cc?: string[],
  bcc?: string[]
): Promise<{ id: string; webLink: string }> {
  const toRecipients = to.map((addr) => ({
    emailAddress: { address: addr },
  }));
  const ccRecipients = (cc || []).map((addr) => ({
    emailAddress: { address: addr },
  }));
  const bccRecipients = (bcc || []).map((addr) => ({
    emailAddress: { address: addr },
  }));

  const result = await graphPostJson<{ id: string; webLink: string }>(
    "/me/messages",
    {
      subject,
      body: { contentType: "Text", content: body },
      toRecipients,
      ccRecipients,
      bccRecipients,
    }
  );

  return {
    id: result.id,
    webLink: result.webLink,
  };
}

/**
 * Reply inside the original thread: Graph builds the reply (recipients, "RE:" subject, quoted
 * history, conversation headers), and the new text goes on top. A fresh /sendMail with the
 * same subject starts a separate thread instead.
 */
export async function replyToMessage(
  messageId: string,
  body: string,
  replyAll = true,
  draft = true,
  attachments: FileAttachment[] = []
): Promise<{ id: string; webLink: string }> {
  const action = replyAll ? "createReplyAll" : "createReply";
  const reply = await graphPostJson<{ id: string; webLink: string; body: { contentType: string; content: string } }>(
    `/me/messages/${idSegment(messageId)}/${action}`,
    {}
  );
  const quoted = reply.body?.content ?? "";
  const content =
    reply.body?.contentType?.toLowerCase() === "html"
      ? insertAfterBodyTag(quoted, textToHtml(body))
      : `${body}\r\n\r\n${quoted}`;
  await graphPatch(`/me/messages/${idSegment(reply.id)}`, {
    body: { contentType: reply.body?.contentType ?? "html", content },
  });
  await attachAll(reply.id, attachments);
  if (!draft) {
    await graphPostEmpty(`/me/messages/${idSegment(reply.id)}/send`);
  }
  return { id: reply.id, webLink: reply.webLink };
}

export interface DraftDeleteResult {
  id: string;
  subject: string;
  ok: boolean;
  error?: string;
}

/**
 * Moves unsent drafts to Deleted Items, where Outlook can still restore them. Anything that isn't
 * a draft is refused, so sent or received mail can't go through here. One at a time: parallel
 * calls hit Graph's MailboxConcurrency 429.
 */
export async function deleteDrafts(messageIds: string[]): Promise<DraftDeleteResult[]> {
  const results: DraftDeleteResult[] = [];
  for (const id of messageIds) {
    try {
      const msg = await graphFetch(`/me/messages/${idSegment(id)}`, {
        $select: "id,subject,isDraft",
      });
      const subject = msg.subject || "(no subject)";
      if (msg.isDraft !== true) {
        results.push({ id, subject, ok: false, error: "not a draft; only unsent drafts can be deleted" });
        continue;
      }
      await graphPostJson(`/me/messages/${idSegment(id)}/move`, {
        destinationId: "deleteditems",
      });
      results.push({ id, subject, ok: true });
    } catch (err) {
      results.push({ id, subject: "", ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

function insertAfterBodyTag(html: string, fragment: string): string {
  const m = /<body[^>]*>/i.exec(html);
  if (!m) return fragment + html;
  const at = m.index + m[0].length;
  return html.slice(0, at) + fragment + html.slice(at);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text (blank-line paragraphs, 4-space code blocks, [text](url) links) to Outlook HTML. */
export function textToHtml(text: string): string {
  const linkify = (escaped: string) =>
    escaped
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]*[^\s<).,;:])/g, '$1<a href="$2">$2</a>');
  const blocks = text.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  const html = blocks
    .map((block) => {
      const lines = block.split("\n");
      if (lines.every((l) => /^ {4}/.test(l) || l.trim() === "")) {
        const code = lines.map((l) => escapeHtml(l.slice(4))).join("\n");
        return `<pre style="font-family: Consolas, Menlo, monospace; font-size: 10pt">${code}</pre>`;
      }
      return `<p>${lines.map((l) => linkify(escapeHtml(l))).join("<br>")}</p>`;
    })
    .join("\n");
  return `<div style="font-family: Aptos, Calibri, Helvetica, sans-serif; font-size: 12pt; color: rgb(0, 0, 0)">${html}</div>`;
}

export interface AttachmentInfo {
  id: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
}

export interface AttachmentContent extends AttachmentInfo {
  contentBytes: string; // base64
}

export async function listAttachments(
  messageId: string
): Promise<AttachmentInfo[]> {
  const data = await graphFetch(
    `/me/messages/${idSegment(messageId)}/attachments`,
    { $select: "id,name,contentType,size,isInline" }
  );

  return (data.value || []).map((a: any) => ({
    id: a.id,
    name: a.name || "(unnamed)",
    contentType: a.contentType || "application/octet-stream",
    size: a.size || 0,
    isInline: a.isInline || false,
  }));
}

export async function downloadAttachment(
  messageId: string,
  attachmentId: string
): Promise<AttachmentContent> {
  const data = await graphFetch(
    `/me/messages/${idSegment(messageId)}/attachments/${idSegment(attachmentId)}`
  );

  return {
    id: data.id,
    name: data.name || "(unnamed)",
    contentType: data.contentType || "application/octet-stream",
    size: data.size || 0,
    isInline: data.isInline || false,
    contentBytes: data.contentBytes || "",
  };
}

export async function markAsRead(messageIds: string[]): Promise<number> {
  let count = 0;
  for (const id of messageIds) {
    await graphPatch(`/me/messages/${idSegment(id)}`, {
      isRead: true,
    });
    count++;
  }
  return count;
}

// --- Helpers ---

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gi, (_, href, text) => {
      if (text.includes("http")) return text;
      return `${text} (${href})`;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}
