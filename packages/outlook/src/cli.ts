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
//   cli.js mail-thread --message-id ID  the conversation one mail belongs to, oldest first, with file names
//   cli.js search-mail --q Q [--top N]  Outlook's own search for Q (2 to 80 characters), previews only
//
// Exit 3 with "signIn": true when the sign-in has lapsed (cli.sh login signs in again), 1 for any other failure.

import { readAttachments } from "./attachments.js";
import { emit } from "./emit.js";

process.env.OUTLOOK_MCP_SILENT_ONLY = "1";

const READ_LIMIT_MS = 20_000;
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

  if (cmd === "threads" || cmd === "mail-thread" || cmd === "search-mail") {
    // The panel asks again in a minute or two, so a read that hangs is given up here, not left waiting on Graph.
    setTimeout(() => out({ ok: false, error: `no answer from Graph in ${READ_LIMIT_MS / 1000} s` }, 1), READ_LIMIT_MS).unref();
    const n = Number.parseInt(opts.mails?.[0] ?? "80", 10);
    if (!Number.isInteger(n) || n < 1) out({ ok: false, error: "bad --mails" }, 1);
    const top = Number.parseInt(opts.top?.[0] ?? "25", 10);
    if (!Number.isInteger(top) || top < 1) out({ ok: false, error: "bad --top" }, 1);
    const q = cmd === "search-mail" ? need("q") : "";
    if (cmd === "search-mail" && !QUERY.test(q)) out({ ok: false, error: "bad --q" }, 1);
    // Imported after the env above is set: auth.ts reads it when it loads.
    const { getAccessToken } = await import("./auth.js");
    const { createReader } = await import("./reader.js");
    const reader = createReader({ fetch: globalThis.fetch, token: getAccessToken });
    const read =
      cmd === "threads" ? await reader.listThreads(Math.min(n, 100))
      : cmd === "search-mail" ? await reader.searchMail(q, Math.min(top, 50))
      : await reader.readMailThread(need("message-id"));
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
      out({ ok: false, error: `unknown command '${cmd}' (mail | reply | whoami | threads | mail-thread | search-mail)` }, 1);
  }
}

main().catch((err: Error) => {
  const signIn = err.message?.startsWith("SIGN_IN_REQUIRED") || err.name === "AuthPendingError";
  out({ ok: false, error: err.message, signIn }, signIn ? 3 : 1);
});
