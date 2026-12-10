import { randomUUID } from "crypto";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
import type { ChatSummary } from "./teams-graph.js";

// Chat name → chat ID, saved on disk so teams_read_chat can take a name in a later session without a
// teams_find_chat round first. teams_find_chat and teams_list_chats fill it; nothing else writes it.

export interface SavedChat {
  type: string;
  names: string[];
  seen: string;
}

/** Keyed by chat ID. */
export type ChatMap = Record<string, SavedChat>;

export type ChatLookup =
  | { kind: "found"; id: string }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "unknown"; suggestions: string[] };

const MAX_SUGGESTIONS = 5;

export function chatMapPath(): string {
  return process.env.MSGRAPH_MCP_CHAT_MAP || join(homedir(), ".mcp-msgraph", "chat-names.json");
}

const normalize = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The name Teams shows for a chat: its topic, or for a 1:1 the other person. Untitled group chats have none. */
export function chatNames(chat: ChatSummary, myName?: string): string[] {
  if (chat.topic) return [chat.topic];
  if (chat.chatType !== "oneOnOne" || !myName) return [];
  return chat.members.filter((m) => normalize(m) !== normalize(myName));
}

export function rememberChats(map: ChatMap, chats: ChatSummary[], myName: string | undefined, now: Date): ChatMap {
  const next: ChatMap = { ...map };
  for (const chat of chats) {
    const names = chatNames(chat, myName);
    if (names.length > 0) next[chat.id] = { type: chat.chatType, names, seen: now.toISOString() };
  }
  return next;
}

export function lookupChat(map: ChatMap, name: string): ChatLookup {
  const wanted = normalize(name);
  const ids = Object.entries(map)
    .filter(([, chat]) => chat.names.some((n) => normalize(n) === wanted))
    .map(([id]) => id);
  if (ids.length === 1) return { kind: "found", id: ids[0] };
  if (ids.length > 1) return { kind: "ambiguous", ids };
  const suggestions = Object.values(map)
    .flatMap((chat) => chat.names)
    .filter((n) => wanted.length > 0 && normalize(n).includes(wanted))
    .slice(0, MAX_SUGGESTIONS);
  return { kind: "unknown", suggestions };
}

export async function loadChatMap(path = chatMapPath()): Promise<ChatMap> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, any>).filter(([, chat]) => Array.isArray(chat?.names))
    ) as ChatMap;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[msgraph] Chat name map ${path} unreadable (${(err as Error).message}); starting a new one.`);
    }
    return {};
  }
}

/** Read, merge, write through a temp file: two server processes (two editors), or two calls in one, can save at once. */
export async function saveChats(chats: ChatSummary[], myName: string | undefined, path = chatMapPath()): Promise<void> {
  const merged = rememberChats(await loadChatMap(path), chats, myName, new Date());
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(merged, null, 1), { mode: 0o600 });
  await rename(tmp, path);
}

/** A chat ID for `name`, or the text to return when the map can't settle it. */
export async function resolveChatName(name: string, path = chatMapPath()): Promise<{ id: string } | { message: string }> {
  const map = await loadChatMap(path);
  const hit = lookupChat(map, name);
  if (hit.kind === "found") return { id: hit.id };
  if (hit.kind === "ambiguous") {
    const list = hit.ids.map((id) => `[${map[id].type}] ${id}`).join("\n");
    return { message: `${hit.ids.length} saved chats are named "${name}". Pass chatId instead:\n${list}` };
  }
  const near = hit.suggestions.length > 0 ? ` Close names: ${hit.suggestions.map((s) => `"${s}"`).join(", ")}.` : "";
  return {
    message: `No saved chat named "${name}".${near} Run teams_find_chat with "${name}" first; it saves the names it finds.`,
  };
}
