import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createDraft, deleteDrafts, downloadAttachment, listAttachments, listFolderMessages, listInbox, listUnread, markAsRead, readMessage, replyToMessage, searchMail, sendMail } from "./graph.js";
import { distinctFileNames, mimeType, saveAttachment, savedReply } from "./save-attachment.js";

const server = new McpServer({
  name: "outlook",
  version: "1.0.0",
});

function toolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

// Bidirectional controls (U+202E and the rest) are dropped: they change the order a reader sees, so a subject with
// "Invoice\u202Egnp.exe" reads "Invoiceexe.png".
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// Text from a mail's headers (subject, sender, recipients) and its preview is shown on one line. The sender picks it,
// and a line break in it could otherwise add a line of its own, such as a fake "ID:" under another mail or a second
// "--- Body ---". U+0085, U+2028 and U+2029 end a line for many readers too. imap-mail uses the same rule.
function oneLine(text: string): string {
  return text.replace(BIDI_CONTROLS, "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString();
}

// --- Tools ---

server.tool(
  "outlook_inbox",
  "List recent emails from Outlook inbox. Returns subject, sender, date, and preview.",
  {
    count: z
      .number()
      .min(1)
      .max(50)
      .default(15)
      .describe("Number of emails to return (default 15, max 50)"),
    unreadOnly: z
      .boolean()
      .default(false)
      .describe("If true, only return unread emails"),
  },
  async ({ count, unreadOnly }) => {
    try {
      const messages = unreadOnly
        ? await listUnread(count)
        : await listInbox(count);

      if (messages.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: unreadOnly ? "No unread emails." : "Inbox is empty.",
            },
          ],
        };
      }

      const lines = messages.map((m, i) => {
        const read = m.isRead ? "  " : "● ";
        const attach = m.hasAttachments ? " 📎" : "";
        const importance = m.importance === "high" ? " ❗" : "";
        return [
          `${read}${i + 1}. ${oneLine(m.subject)}${importance}${attach}`,
          `   From: ${oneLine(m.from)} — ${formatDate(m.receivedAt)}`,
          `   ${oneLine(m.preview.slice(0, 120))}`,
          `   ID: ${m.id}`,
        ].join("\n");
      });

      const unreadCount = messages.filter((m) => !m.isRead).length;
      const header = `Inbox: ${messages.length} emails shown (${unreadCount} unread)\n`;

      return {
        content: [{ type: "text" as const, text: header + lines.join("\n\n") }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_search",
  "Search Outlook emails by keyword. Searches subject, body, and sender.",
  {
    query: z
      .string()
      .describe("Search query — matches subject, body, sender name, or email address"),
    count: z
      .number()
      .min(1)
      .max(25)
      .default(10)
      .describe("Number of results to return (default 10, max 25)"),
  },
  async ({ query, count }) => {
    try {
      const messages = await searchMail(query, count);

      if (messages.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No emails found matching "${query}".`,
            },
          ],
        };
      }

      const lines = messages.map((m, i) => {
        const attach = m.hasAttachments ? " 📎" : "";
        return [
          `${i + 1}. ${oneLine(m.subject)}${attach}`,
          `   From: ${oneLine(m.from)} — ${formatDate(m.receivedAt)}`,
          `   ${oneLine(m.preview.slice(0, 120))}`,
          `   ID: ${m.id}`,
        ].join("\n");
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Search results for "${query}" (${messages.length}):\n\n${lines.join("\n\n")}`,
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_read",
  "Read the full content of a specific email by its ID. Use outlook_inbox or outlook_search first to find the ID.",
  {
    messageId: z
      .string()
      .describe("The email message ID (from outlook_inbox or outlook_search)"),
  },
  async ({ messageId }) => {
    try {
      const msg = await readMessage(messageId);

      const parts = [
        `Subject: ${oneLine(msg.subject)}`,
        `From: ${oneLine(msg.from)}`,
        `To: ${oneLine(msg.to.join(", "))}`,
        msg.cc.length > 0 ? `CC: ${oneLine(msg.cc.join(", "))}` : null,
        `Date: ${formatDate(msg.receivedAt)}`,
        `Importance: ${msg.importance}`,
        msg.hasAttachments ? "Attachments: Yes" : null,
        `Read: ${msg.isRead ? "Yes" : "No"}`,
        "",
        "--- Body ---",
        msg.body,
      ].filter(Boolean);

      return {
        content: [{ type: "text" as const, text: parts.join("\n") }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_mark_read",
  "Mark one or more emails as read by their IDs.",
  {
    messageIds: z
      .array(z.string())
      .min(1)
      .describe("Array of email message IDs to mark as read"),
  },
  async ({ messageIds }) => {
    try {
      const count = await markAsRead(messageIds);
      return {
        content: [
          {
            type: "text" as const,
            text: `Marked ${count} email${count === 1 ? "" : "s"} as read.`,
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_folder",
  "List emails from an Outlook folder. Nested folders take a path. mingz6 folders: Inbox (people, government, codes, action items), GitHub/Action (review requests and @mentions), GitHub, Finance, Finance/e-Transfer, Bills, Orders, Travel, Events, Property Listings, Newsletters, Promotions, Archive.",
  {
    folder: z
      .string()
      .describe("Folder name or path, e.g. 'Finance' or 'Finance/e-Transfer'"),
    count: z
      .number()
      .min(1)
      .max(50)
      .default(15)
      .describe("Number of emails to return (default 15, max 50)"),
    unreadOnly: z
      .boolean()
      .default(false)
      .describe("If true, only return unread emails"),
  },
  async ({ folder, count, unreadOnly }) => {
    try {
      const messages = await listFolderMessages(folder, count, unreadOnly);

      if (messages.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: unreadOnly
                ? `No unread emails in "${folder}".`
                : `No emails in "${folder}".`,
            },
          ],
        };
      }

      const lines = messages.map((m, i) => {
        const read = m.isRead ? "  " : "● ";
        const attach = m.hasAttachments ? " 📎" : "";
        const importance = m.importance === "high" ? " ❗" : "";
        return [
          `${read}${i + 1}. ${oneLine(m.subject)}${importance}${attach}`,
          `   From: ${oneLine(m.from)} — ${formatDate(m.receivedAt)}`,
          `   ${oneLine(m.preview.slice(0, 120))}`,
          `   ID: ${m.id}`,
        ].join("\n");
      });

      const unreadCount = messages.filter((m) => !m.isRead).length;
      const header = `Folder "${folder}": ${messages.length} emails shown (${unreadCount} unread)\n`;

      return {
        content: [{ type: "text" as const, text: header + lines.join("\n\n") }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_attachments",
  "List attachments on an email. Use outlook_inbox or outlook_search first to find the message ID.",
  {
    messageId: z
      .string()
      .describe("The email message ID"),
  },
  async ({ messageId }) => {
    try {
      const attachments = await listAttachments(messageId);

      if (attachments.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No attachments on this email." }],
        };
      }

      // The name a download saves the file as, and only the MIME type: the sender picks both, and an agent may build a
      // command from this list. Two files with one name get "-2", "-3" in the list, as in imap-mail: only the ID tells
      // them apart, and a pick by name could take the wrong one. The download, by ID, keeps the mail's own name.
      const names = distinctFileNames(attachments.map((a) => a.name));
      const lines = attachments.map((a, i) => {
        const sizeKb = (a.size / 1024).toFixed(1);
        const inline = a.isInline ? " (inline)" : "";
        return `${i + 1}. ${names[i]}${inline}\n   Type: ${mimeType(a.contentType)} | Size: ${sizeKb} KB\n   ID: ${a.id}`;
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Attachments (${attachments.length}):\n\n${lines.join("\n\n")}`,
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_download_attachment",
  "Download an email attachment to a local temp file. Returns the file path. Use outlook_attachments first to get the attachment ID.",
  {
    messageId: z
      .string()
      .describe("The email message ID"),
    attachmentId: z
      .string()
      .describe("The attachment ID (from outlook_attachments)"),
  },
  async ({ messageId, attachmentId }) => {
    try {
      const attachment = await downloadAttachment(messageId, attachmentId);
      const filePath = await saveAttachment("outlook-attachments", attachment.name, Buffer.from(attachment.contentBytes, "base64"));

      return {
        content: [
          {
            type: "text" as const,
            text: savedReply(filePath, attachment.contentType, attachment.size),
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_send",
  "Start a NEW email thread from the personal Outlook account, OR create a draft for user review (preferred default). To answer an email someone sent, use outlook_reply instead: this tool always starts a separate thread.",
  {
    to: z
      .array(z.string())
      .min(1)
      .describe("Array of recipient email addresses"),
    subject: z.string().describe("Email subject line"),
    body: z.string().describe("Plain text email body"),
    cc: z
      .array(z.string())
      .optional()
      .describe("Optional CC recipients"),
    bcc: z
      .array(z.string())
      .optional()
      .describe("Optional BCC recipients"),
    draft: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "DEFAULT TRUE. When true, saves to Outlook Drafts folder for user review (returns webLink to open). When false, sends immediately. Only set false after the user has explicitly approved the exact draft content."
      ),
  },
  async ({ to, subject, body, cc, bcc, draft }) => {
    try {
      if (draft) {
        const { webLink } = await createDraft(to, subject, body, cc, bcc);
        return {
          content: [
            {
              type: "text" as const,
              text: `Draft saved to Outlook Drafts folder. To: ${to.join(", ")}${cc?.length ? ` | CC: ${cc.join(", ")}` : ""}. Open for review: ${webLink}`,
            },
          ],
        };
      }
      await sendMail(to, subject, body, cc, bcc);
      return {
        content: [
          {
            type: "text" as const,
            text: `Email SENT to ${to.join(", ")}${cc?.length ? ` (CC: ${cc.join(", ")})` : ""}.`,
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_reply",
  "Reply inside an existing email thread from the personal Outlook account (reply-all by default), keeping the subject, recipients and quoted history. Use this, never outlook_send, to answer an email. Creates a draft for review by default.",
  {
    messageId: z
      .string()
      .describe("ID of the newest message in the thread (from outlook_search / outlook_read)"),
    body: z
      .string()
      .describe("Reply text. Plain text: blank lines split paragraphs, 4-space indented lines become a code block, [text](url) becomes a link"),
    replyAll: z
      .boolean()
      .optional()
      .default(true)
      .describe("DEFAULT TRUE: everyone on the thread stays on it. False replies to the sender only."),
    draft: z
      .boolean()
      .optional()
      .default(true)
      .describe("DEFAULT TRUE. Saves the reply in Drafts (returns webLink). False sends it now; only after the user approved the exact text."),
  },
  async ({ messageId, body, replyAll, draft }) => {
    try {
      const { webLink } = await replyToMessage(messageId, body, replyAll, draft);
      return {
        content: [
          {
            type: "text" as const,
            text: draft
              ? `Reply draft saved in the thread${replyAll ? " (reply-all)" : ""}. Open for review: ${webLink}`
              : `Reply SENT in the thread${replyAll ? " (reply-all)" : ""}.`,
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

server.tool(
  "outlook_delete_draft",
  "Delete unsent drafts from the personal Outlook account, e.g. ones a newer version replaced. Moves them to Deleted Items, where they can still be restored. Refuses any message that isn't a draft. Find draft IDs with outlook_folder 'Drafts' or outlook_search (drafts show From: Unknown).",
  {
    messageIds: z
      .array(z.string().min(1))
      .min(1)
      .max(25)
      .describe("IDs of the drafts to delete"),
  },
  async ({ messageIds }) => {
    try {
      const results = await deleteDrafts(messageIds);
      const moved = results.filter((r) => r.ok);
      const refused = results.filter((r) => !r.ok);
      const lines = [
        `Moved ${moved.length} of ${results.length} draft${results.length === 1 ? "" : "s"} to Deleted Items.`,
        ...moved.map((r) => `- ${oneLine(r.subject)}\n  ID: ${r.id}`),
        ...(refused.length ? ["Not deleted:", ...refused.map((r) => `- ${oneLine(r.subject || "(unknown)")}: ${r.error}\n  ID: ${r.id}`)] : []),
      ];
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        ...(moved.length === 0 ? { isError: true as const } : {}),
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Outlook MCP server started");
}

process.on("unhandledRejection", (err) => { console.error("[outlook] Unhandled rejection:", err); process.exit(1); });
process.on("uncaughtException", (err) => { console.error("[outlook] Uncaught exception:", err); process.exit(1); });

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
