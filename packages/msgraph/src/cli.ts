// Unattended sender for ~/code/brain/scripts/send-queue.py. Same sign-in cache as the msgraph MCP
// server, but silent token only: nobody is at the keyboard at 07:00. The body comes on stdin.
// Prints one JSON line. Exit 0 sent, 3 sign-in needed, 1 anything else.
//
//   cli.js teams --chat ID [--format markdown|html] [--reply-to MESSAGE_ID]
//   cli.js mail --to A [--to B] [--cc C] --subject S
//   cli.js reply (--internet-message-id ID | --message-id ID) [--sender-only] [--draft]
//   cli.js mail-info --message-id ID
//
// Read-only, for a message list outside Teams and Outlook (brain scripts/hq-messages.py, src/reader.ts).
// They mark nothing read, take no stdin, and every fetch they make goes through reader.ts's getOnly:
//
//   cli.js threads [--chats N] [--mails N]     the chat list and the inbox, one row per conversation
//   cli.js chat --chat ID [--top N] [--at T | --before T]
//                                              the newest messages of one chat, oldest first; with --at (a message's
//                                              time) the page that holds that message; with --before the page just
//                                              older than that time. `more`: older messages may be left
//   cli.js mail-thread --message-id ID [--before T]
//                                              the conversation one mail belongs to (its newest 25 mails); with
//                                              --before the 25 just older than that time
//   cli.js search-chats --q Q [--chats N] [--per N] [--max N]
//                                              Q in the newest N messages of the newest N chats, newest first
//   cli.js search-mail --q Q [--top N]         Outlook's own search for Q, previews only
//   cli.js media --chat ID --message M --content C --out FILE    one picture of a Teams message
//   cli.js media --message M --attachment A --ref R --out FILE   one image attached to a mail (inline ones too), only
//                                              when M is R or in R's conversation (R: the mail the thread was opened
//                                              from; else "not in this conversation", refused)
//                                              written to FILE (a new file, only he can read it) when its first bytes
//                                              say PNG, JPEG, GIF or WebP and it is at most 15 MB; prints {mime, bytes}
//
// The panel's one write (src/mark-read.ts): a conversation he read there is marked read in its own app. Its fetch
// goes through markOnly: a GET, the POST that marks one chat read, the PATCH that sets isRead on one mail, no other.
//
//   cli.js mark-read --chat ID                 the chat, for him (what opening it in Teams does)
//   cli.js mark-read --message-id ID           the unread mails of that mail's conversation; prints {marked}

import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

process.env.MSGRAPH_MCP_CLIENT_ID ||= process.env.TEAMS_MCP_CLIENT_ID;
process.env.MSGRAPH_MCP_TENANT_ID ||= process.env.TEAMS_MCP_TENANT_ID;
process.env.MSGRAPH_MCP_SILENT_ONLY = "1";

const BOOLEAN_FLAGS = new Set(["sender-only", "draft"]);
const READ_LIMIT_MS = 20_000;
const READS = new Set(["threads", "chat", "mail-thread", "search-chats", "search-mail", "media"]);
// A search query as the panel sends it: 2 to 80 characters, no control character.
const QUERY = /^[^\u0000-\u001f\u007f]{2,80}$/u;

function out(result: Record<string, unknown>, code: number): never {
  console.log(JSON.stringify(result));
  process.exit(code);
}

function parse(argv: string[]): { cmd: string; opts: Record<string, string[]>; flags: Set<string> } {
  const [cmd = "", ...rest] = argv;
  const opts: Record<string, string[]> = {};
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) out({ ok: false, error: `unexpected argument ${arg}` }, 1);
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags.add(key);
      continue;
    }
    const value = rest[++i];
    if (value === undefined) out({ ok: false, error: `${arg} needs a value` }, 1);
    (opts[key] ??= []).push(value);
  }
  return { cmd, opts, flags };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function main(): Promise<void> {
  const { cmd, opts, flags } = parse(process.argv.slice(2));
  const one = (key: string) => opts[key]?.[0];
  const need = (key: string) => one(key) ?? out({ ok: false, error: `--${key} is required` }, 1);
  const count = (key: string, usual: number, max: number): number => {
    const n = Number.parseInt(one(key) ?? String(usual), 10);
    return Number.isInteger(n) && n > 0 ? Math.min(n, max) : out({ ok: false, error: `bad --${key}` }, 1);
  };

  if (cmd === "mark-read") {
    setTimeout(() => out({ ok: false, error: `no answer from Graph in ${READ_LIMIT_MS / 1000} s` }, 1), READ_LIMIT_MS).unref();
    const marker = await import("./mark-read.js");
    // Each id is checked before the sign-in is looked at, and the command reaches Graph only through markOnly.
    const chat = one("chat");
    const mail = one("message-id");
    if ((chat === undefined) === (mail === undefined)) out({ ok: false, error: "mark-read takes --chat or --message-id, one of them" }, 1);
    if (chat !== undefined && !marker.CHAT_ID.test(chat)) out({ ok: false, error: "bad --chat" }, 1);
    if (mail !== undefined && !marker.MAIL_ID.test(mail)) out({ ok: false, error: "bad --message-id" }, 1);
    globalThis.fetch = marker.markOnly(globalThis.fetch);
    out({ ok: true, marked: chat !== undefined ? await marker.markChatRead(chat) : await marker.markMailRead(mail!) }, 0);
  }

  if (READS.has(cmd)) {
    // A read is asked for again in a minute or two, so one that hangs is given up here. Without this a caller that
    // was itself killed left this process waiting on Graph for hours, one more for each later read.
    setTimeout(() => out({ ok: false, error: `no answer from Graph in ${READ_LIMIT_MS / 1000} s` }, 1), READ_LIMIT_MS).unref();
    const reader = await import("./reader.js");
    // The token can send; these commands must not. The sign-in itself does not use fetch (MSAL has its own client).
    globalThis.fetch = reader.getOnly(globalThis.fetch);
    const query = () => (QUERY.test(need("q")) ? need("q") : out({ ok: false, error: "bad --q" }, 1));
    const at = one("at");
    const before = one("before");
    if (at !== undefined && before !== undefined) out({ ok: false, error: "--at or --before, not both" }, 1);
    if (cmd === "media") {
      // Every id is checked before the sign-in is looked at, so a bad one never costs a token.
      const id = (key: string, shape: RegExp) => (shape.test(need(key)) ? need(key) : out({ ok: false, error: `bad --${key}` }, 1));
      const file = isAbsolute(need("out")) ? need("out") : out({ ok: false, error: "--out must be an absolute path" }, 1);
      const S = reader.MEDIA_IDS;
      const teams = one("chat") !== undefined;
      const path = teams
        ? reader.hostedContentPath(need("chat"), id("message", S.teamsMessage), id("content", S.content))
        : reader.attachmentPath(id("message", S.mail), id("attachment", S.attachment));
      // A Teams path holds its chat; a mail's does not, so --ref names the conversation the page shows.
      const ref = teams ? "" : id("ref", S.mail);
      try {
        if (!teams && !(await reader.sameConversation(ref, need("message")))) throw new reader.MediaRefused("not in this conversation");
        const { mime, data } = await reader.readMedia(path);
        // A new file only ("wx": never through a link someone left at that name), readable by him alone.
        writeFileSync(file, data, { flag: "wx", mode: 0o600 });
        out({ ok: true, mime, bytes: data.length }, 0);
      } catch (err) {
        if (err instanceof reader.MediaRefused) out({ ok: false, error: err.message, refused: true }, 1);
        throw err;
      }
    }
    const read =
      cmd === "threads" ? await reader.listThreads(count("chats", 30, 50), count("mails", 40, 100))
      : cmd === "chat" && at ? await reader.readChatAround(need("chat"), at, count("top", 50, 50))
      : cmd === "chat" ? await reader.readChatPage(need("chat"), count("top", 40, 50), before ?? "")
      : cmd === "search-chats" ? await reader.searchChats(query(), { chats: count("chats", 40, 50), per: count("per", 50, 50), max: count("max", 20, 50) })
      : cmd === "search-mail" ? await reader.searchMail(query(), count("top", 25, 50))
      : await reader.readMailThread(need("message-id"), undefined, before ?? "");
    // A conversation can be over 64 KB, more than a pipe takes at once: exit only after the whole line is written
    // (out() exits at once, which cut a long mail thread off mid-string).
    process.stdout.write(JSON.stringify({ ok: true, ...read }) + "\n", () => process.exit(0));
    return;
  }

  // Imported after the env above is set: auth.ts picks its token cache folder at import time.
  const outlook = await import("./outlook-graph.js");

  switch (cmd) {
    case "teams": {
      const teams = await import("./teams-graph.js");
      // "text" used to collapse paragraph breaks in the Teams client — banned here too, not just
      // in the two callers (outbox.py, send-queue.py) that used to be able to request it.
      const format = (one("format") ?? "markdown") as "markdown" | "html";
      if (!(["markdown", "html"] as string[]).includes(format)) out({ ok: false, error: `bad --format ${format}` }, 1);
      const chat = need("chat");
      const body = await readStdin();
      if (!body.trim()) out({ ok: false, error: "empty body" }, 1);
      out({ ok: true, id: await teams.sendMessage(chat, body, format, one("reply-to")) }, 0);
    }
    case "mail": {
      const to = opts.to ?? out({ ok: false, error: "--to is required" }, 1);
      const subject = need("subject");
      const body = await readStdin();
      if (!body.trim()) out({ ok: false, error: "empty body" }, 1);
      await outlook.sendMail(to, subject, body, opts.cc);
      out({ ok: true }, 0);
    }
    case "reply": {
      const internetId = one("internet-message-id");
      let messageId = one("message-id");
      if (internetId) messageId = await outlook.findMessageId(internetId);
      if (!messageId) out({ ok: false, error: "--internet-message-id or --message-id is required" }, 1);
      const body = await readStdin();
      if (!body.trim()) out({ ok: false, error: "empty body" }, 1);
      const draft = flags.has("draft");
      const sent = await outlook.replyToMessage(messageId, body, !flags.has("sender-only"), draft);
      out({ ok: true, id: sent.id, ...(draft ? { webLink: sent.webLink } : {}) }, 0);
    }
    case "mail-info": {
      out({ ok: true, ...(await outlook.getMessageRef(need("message-id"))) }, 0);
    }
    default:
      out({ ok: false, error: `unknown command '${cmd}' (teams | mail | reply | mail-info | threads | chat | mail-thread | search-chats | search-mail | media | mark-read)` }, 1);
  }
}

main().catch((err: Error) => {
  const signIn = err.message?.startsWith("SIGN_IN_REQUIRED") || err.name === "AuthPendingError";
  out({ ok: false, error: err.message, signIn }, signIn ? 3 : 1);
});
