// Unattended sender for the personal mailbox, used by ~/code/brain/outbox/outbox.py when Ming presses
// Send now or a scheduled send comes due. Silent token only. The body comes on stdin; prints one JSON line.
// Exit 0 sent, 3 sign-in needed, 1 anything else.
//
//   cli.js mail --to A [--to B] [--cc C] --subject S [--attach FILE ...]
//   cli.js reply --message-id ID [--sender-only] [--attach FILE ...]
//   cli.js whoami
//
// Read-only, for the Ming HQ panel's message list (brain scripts/hq-messages.py, src/reader.ts). They mark nothing
// read, take no stdin, and reach Graph only through reader.ts's GET-only fetch:
//
//   cli.js threads [--mails N]          the inbox, one row per conversation (the newest 40, from N mails, 80 usual)
//   cli.js mail-thread --message-id ID [--before T]
//                                       the conversation one mail belongs to (its newest 25 mails), oldest first, with
//                                       file names; with --before (a mail's time) the 25 just older. `more`: older
//                                       mails may be left
//   cli.js search-mail --q Q [--top N]  Outlook's own search for Q (2 to 80 characters), previews only
//   cli.js media --message M --attachment A --ref R --out FILE
//                                       only when M is R or in R's conversation (R: the mail the thread was opened from;
//                                       else "not in this conversation", refused):
//                                       one image attached to a mail (inline ones too), written to FILE (a new file,
//                                       only he can read it) when its first bytes say PNG, JPEG, GIF or WebP and it is
//                                       at most 15 MB; prints {mime, bytes}
//
// The panel's one write (src/mark-read.ts), through its own fetch that lets a GET and one PATCH through, no other:
//
//   cli.js mark-read --message-id ID    the unread mails of that mail's conversation, marked read; prints {marked}
//
// Exit 3 with "signIn": true when the sign-in has lapsed (cli.sh login signs in again), 1 for any other failure.
//
// For src/cli.test.ts only, the read commands take two settings from the environment:
//   OUTLOOK_HQ_GRAPH_BASE=http://127.0.0.1:PORT  a fake Graph on this Mac. Anything else is refused (exit 1). With it
//                                               no sign-in is read and the token sent is a stand-in, so the real one
//                                               never goes to a local port.
//   OUTLOOK_HQ_READ_LIMIT_MS=N                    give up sooner than 20 s (never later).

import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readAttachments } from "./attachments.js";
import { emit } from "./emit.js";
import type { Fetch } from "./reader.js";

process.env.OUTLOOK_MCP_SILENT_ONLY = "1";

const READ_LIMIT_MS = 20_000;
// A search query as the panel sends it: 2 to 80 characters, no control character.
const QUERY = /^[^\u0000-\u001f\u007f]{2,80}$/u;
const GRAPH_ORIGIN = "https://graph.microsoft.com";
const LOCAL_GRAPH = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

/** 20 s, or a shorter limit from OUTLOOK_HQ_READ_LIMIT_MS; a bad or longer one is the 20 s. */
function readLimit(): number {
  const ms = Number(process.env.OUTLOOK_HQ_READ_LIMIT_MS ?? "");
  return Number.isInteger(ms) && ms > 0 ? Math.min(ms, READ_LIMIT_MS) : READ_LIMIT_MS;
}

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
    if (key === "sender-only") {
      flags.add(key);
      continue;
    }
    const value = rest[++i];
    if (value === undefined) out({ ok: false, error: `${arg} needs a value` }, 1);
    (opts[key] ??= []).push(value);
  }
  return { cmd, opts, flags };
}

async function readBody(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf-8");
  if (!body.trim()) out({ ok: false, error: "empty body" }, 1);
  return body;
}

async function main(): Promise<void> {
  const { cmd, opts, flags } = parse(process.argv.slice(2));
  const need = (key: string) => opts[key]?.[0] ?? out({ ok: false, error: `--${key} is required` }, 1);

  if (cmd === "mark-read") {
    const limit = readLimit();
    setTimeout(() => out({ ok: false, error: `no answer from Graph in ${limit / 1000} s` }, 1), limit).unref();
    const local = process.env.OUTLOOK_HQ_GRAPH_BASE ?? "";
    if (local && !LOCAL_GRAPH.test(local)) out({ ok: false, error: "OUTLOOK_HQ_GRAPH_BASE must be http://127.0.0.1:PORT" }, 1);
    const { createMarker, MAIL_ID } = await import("./mark-read.js");
    // The id is checked before the sign-in is looked at, so a bad one never costs a token.
    const message = MAIL_ID.test(need("message-id")) ? need("message-id") : out({ ok: false, error: "bad --message-id" }, 1);
    // The fake Graph gets the same checked calls (mark-read.ts checks each before this sees it), at its own address.
    const toLocal: Fetch = (url, init) => globalThis.fetch(local + url.slice(GRAPH_ORIGIN.length), init);
    const marker = local
      ? createMarker({ fetch: toLocal, token: async () => "local-stand-in" })
      : createMarker({ fetch: globalThis.fetch, token: (await import("./auth.js")).getAccessToken });
    out({ ok: true, marked: await marker.markMailRead(message) }, 0);
  }

  if (cmd === "threads" || cmd === "mail-thread" || cmd === "search-mail" || cmd === "media") {
    // The panel asks again in a minute or two, so a read that hangs is given up here, not left waiting on Graph.
    const limit = readLimit();
    setTimeout(() => out({ ok: false, error: `no answer from Graph in ${limit / 1000} s` }, 1), limit).unref();
    const local = process.env.OUTLOOK_HQ_GRAPH_BASE ?? "";
    if (local && !LOCAL_GRAPH.test(local)) out({ ok: false, error: "OUTLOOK_HQ_GRAPH_BASE must be http://127.0.0.1:PORT" }, 1);
    const n =Number.parseInt(opts.mails?.[0] ?? "80", 10);
    if (!Number.isInteger(n) || n < 1) out({ ok: false, error: "bad --mails" }, 1);
    const top = Number.parseInt(opts.top?.[0] ?? "25", 10);
    if (!Number.isInteger(top) || top < 1) out({ ok: false, error: "bad --top" }, 1);
    const q = cmd === "search-mail" ? need("q") : "";
    if (cmd === "search-mail" && !QUERY.test(q)) out({ ok: false, error: "bad --q" }, 1);
    const { createReader } = await import("./reader.js");
    // The fake Graph gets the same GET-only calls (reader.ts checks each before this sees it), at its own address.
    const toLocal: Fetch = (url, init) => globalThis.fetch(local + url.slice(GRAPH_ORIGIN.length), init);
    const reader = local
      ? createReader({ fetch: toLocal, token: async () => "local-stand-in" })
      : // Imported after the env above is set: auth.ts reads it when it loads.
        createReader({ fetch: globalThis.fetch, token: (await import("./auth.js")).getAccessToken });
    if (cmd === "media") {
      // Every id is checked before the sign-in is looked at, so a bad one never costs a token.
      const { MEDIA_IDS, MediaRefused } = await import("./reader.js");
      const id = (key: string, shape: RegExp) => (shape.test(need(key)) ? need(key) : out({ ok: false, error: `bad --${key}` }, 1));
      const file = isAbsolute(need("out")) ? need("out") : out({ ok: false, error: "--out must be an absolute path" }, 1);
      const message = id("message", MEDIA_IDS.mail);
      const attachment = id("attachment", MEDIA_IDS.attachment);
      // The mail the page's thread was opened from: a picture is read only from that conversation.
      const ref = id("ref", MEDIA_IDS.mail);
      try {
        if (!(await reader.sameConversation(ref, message))) throw new MediaRefused("not in this conversation");
        const { mime, data } = await reader.readMedia(message, attachment);
        // A new file only ("wx": never through a link someone left at that name), readable by him alone.
        writeFileSync(file, data, { flag: "wx", mode: 0o600 });
        out({ ok: true, mime, bytes: data.length }, 0);
      } catch (err) {
        if (err instanceof MediaRefused) out({ ok: false, error: err.message, refused: true }, 1);
        throw err;
      }
    }
    const read =
      cmd === "threads" ? await reader.listThreads(Math.min(n, 100))
      : cmd === "search-mail" ? await reader.searchMail(q, Math.min(top, 50))
      : await reader.readMailThread(need("message-id"), opts.before?.[0] ?? "");
    // A conversation can be over 64 KB: emit exits only once the whole line is in the pipe.
    emit({ ok: true, ...read });
    return;
  }

  // Imported after the env above is set: auth.ts reads it when it loads.
  const graph = await import("./graph.js");

  switch (cmd) {
    case "mail": {
      const to = opts.to ?? out({ ok: false, error: "--to is required" }, 1);
      const subject = need("subject");
      const files = readAttachments(opts.attach ?? []);
      await graph.sendMail(to, subject, await readBody(), opts.cc, undefined, files);
      out({ ok: true }, 0);
    }
    case "reply": {
      const messageId = need("message-id");
      const files = readAttachments(opts.attach ?? []);
      const sent = await graph.replyToMessage(messageId, await readBody(), !flags.has("sender-only"), false, files);
      out({ ok: true, id: sent.id }, 0);
    }
    case "whoami":
      out({ ok: true, ...(await graph.whoAmI()) }, 0);
    default:
      out({ ok: false, error: `unknown command '${cmd}' (mail | reply | whoami | threads | mail-thread | search-mail | media | mark-read)` }, 1);
  }
}

main().catch((err: Error) => {
  const signIn = err.message?.startsWith("SIGN_IN_REQUIRED") || err.name === "AuthPendingError";
  out({ ok: false, error: err.message, signIn }, signIn ? 3 : 1);
});
