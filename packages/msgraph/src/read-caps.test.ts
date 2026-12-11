import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { chatNames, lookupChat, resolveChatName, saveChats } from "./chat-map.js";
import { formatChatHits, parseSince, pickRecent, type ChatSummary } from "./teams-graph.js";
import { capBody, capNewestLines, cutAtCharBoundary } from "./text-cap.js";

// No test here reaches Graph: the chat reader, the name map and the caps are tested through their pure parts.

const sent = (id: string, createdDateTime: string) => ({ id, createdDateTime });
const NEWEST_FIRST = [
  sent("4", "2026-12-03T18:00:00Z"),
  sent("3", "2026-12-02T18:00:00Z"),
  sent("2", "2026-12-01T18:00:00Z"),
  sent("1", "2026-11-30T18:00:00Z"),
];

test("since keeps only messages sent at or after it, and says when count left some out", () => {
  const since = new Date("2026-12-02T18:00:00Z");
  assert.deepEqual(pickRecent(NEWEST_FIRST, 30, since), { picked: NEWEST_FIRST.slice(0, 2), more: false });
  assert.deepEqual(pickRecent(NEWEST_FIRST, 1, since), { picked: NEWEST_FIRST.slice(0, 1), more: true });
  assert.deepEqual(pickRecent(NEWEST_FIRST, 30, new Date("2026-12-04T00:00:00Z")).picked, []);
});

test("no since is the old read: the newest count messages, nothing filtered", () => {
  assert.deepEqual(pickRecent(NEWEST_FIRST, 3).picked, NEWEST_FIRST.slice(0, 3));
  assert.deepEqual(pickRecent(NEWEST_FIRST, 30).picked, NEWEST_FIRST);
});

test("since takes a date as local midnight or an ISO date-time, and refuses anything else", () => {
  const day = parseSince("2026-12-01");
  assert.deepEqual([day.getFullYear(), day.getMonth(), day.getDate(), day.getHours(), day.getMinutes()], [2026, 11, 1, 0, 0]);
  assert.equal(parseSince("2026-12-01T09:00:00-07:00").toISOString(), "2026-12-01T16:00:00.000Z");
  assert.throws(() => parseSince("yesterday"), /since must be an ISO date/);
});

test("since refuses what Date would read as another year or another day", () => {
  // Date reads "Dec 1" as 2001, so every message passes, and "week 49" as 2049, so none does; 30 February becomes 2 March.
  const loose = [
    "Dec 1", "1 Dec", "12/1", "12/01/2026", "December 1, 2026", "week 49", "chat 3", "7.5", "1", "",
    "2026", "2026-12", "20261201", "2026-12-01Z", "2026-02-30", "2026-11-31", "2025-02-29",
    "2026-00-10", "2026-12-00", "2026-13-01", "2026-12-01T25:00",
  ];
  for (const value of loose) assert.throws(() => parseSince(value), /since must be an ISO date/, `"${value}" is refused`);
});

test("since takes the ISO forms a person or Graph writes: no seconds, a space for the T, fractions, any zone", () => {
  const local = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
  assert.deepEqual(local(parseSince("2026-12-01T09:30")), [2026, 12, 1, 9, 30]);
  assert.deepEqual(local(parseSince(" 2026-12-01 09:30 ")), [2026, 12, 1, 9, 30]);
  assert.deepEqual(local(parseSince("2024-02-29")), [2024, 2, 29, 0, 0]);
  assert.equal(parseSince("2026-12-01T09:00:00.1234567Z").toISOString(), "2026-12-01T09:00:00.123Z");
  assert.equal(parseSince("2026-12-01t09:00:00z").toISOString(), "2026-12-01T09:00:00.000Z");
  assert.equal(parseSince("2026-12-01T09:00+0530").toISOString(), "2026-12-01T03:30:00.000Z");
});

test("a cut never splits a character: surrogate pairs and joined emoji stay whole", () => {
  assert.equal(cutAtCharBoundary("ab😀cd", 3), "ab");
  assert.equal(cutAtCharBoundary("ab😀cd", 4), "ab😀");
  const family = "👨‍👩‍👧";
  assert.equal(cutAtCharBoundary(`a${family}b`, 4), "a");
  assert.equal(cutAtCharBoundary("短一点的消息", 3), "短一点");
  assert.equal(cutAtCharBoundary("short", 50), "short");
});

test("maxChars keeps the newest messages whole, leaves older ones out first and says so", () => {
  const lines = ["[1] a: old one\n", "[2] b: middle\n", "[3] c: newest\n"];
  const fits = lines[1].length + lines[2].length;
  const capped = capNewestLines(lines, fits);
  assert.equal(capped.firstKept, 1);
  assert.deepEqual(capped.lines, lines.slice(1));
  assert.match(capped.note ?? "", new RegExp(`maxChars ${fits}: 1 older message \\(${lines[0].length} chars\\) left out`));
});

test("maxChars smaller than the newest message cuts it on a character boundary and says where", () => {
  const lines = ["[1] a: older\n", "[2] b: 1234😀6789\n"];
  const capped = capNewestLines(lines, 12);
  assert.equal(capped.firstKept, 1);
  assert.deepEqual(capped.lines, ["[2] b: 1234…\n"]);
  assert.match(capped.note ?? "", /the newest message cut after 11 of 18 chars, 1 older message \(13 chars\) left out/);
});

test("no maxChars, or one that fits, changes nothing", () => {
  const lines = ["[1] a: x\n", "[2] b: y\n"];
  assert.deepEqual(capNewestLines(lines), { firstKept: 0, lines, note: null });
  assert.deepEqual(capNewestLines(lines, 1000), { firstKept: 0, lines, note: null });
  assert.deepEqual(capNewestLines([], 10), { firstKept: 0, lines: [], note: null });
});

test("the body cap says how much it left out; no cap or a long enough one returns the body as is", () => {
  const body = "x".repeat(100);
  assert.equal(capBody(body), body);
  assert.equal(capBody(body, 100), body);
  const cut = capBody(body, 40);
  assert.ok(cut.startsWith(`${"x".repeat(40)}…\n`));
  assert.match(cut, /\[Body cut: 40 of 100 chars shown, 60 left out\./);
  assert.match(capBody("ab😀cd", 3), /^ab…\n\[Body cut: 2 of 6 chars shown, 4 left out\./);
});

const chat = (id: string, chatType: string, topic: string | null, members: string[], lastMessage?: string): ChatSummary => ({
  id,
  chatType,
  topic,
  members,
  lastMessage,
  lastUpdated: "2026-12-03T18:00:00Z",
});
const ME = "Ming Zhang";
const ONE_ON_ONE = chat("19:a_b@unq.gbl.spaces", "oneOnOne", null, [ME, "Anthony Ho"], "see you at 3");
const NAMED_GROUP = chat("19:dev@thread.v2", "group", "Build Team PRs", [ME, "Anthony Ho", "Jane Doe"], "two reviews please");
const UNTITLED = chat("19:x@thread.v2", "group", null, [ME, "A", "B", "C", "D", "E", "F", "G"]);

const dir = await mkdtemp(join(tmpdir(), "msgraph-chat-map-"));
after(() => rm(dir, { recursive: true, force: true }));

test("a chat's name is its topic, or the other person in a 1:1; untitled groups and my own name are not names", () => {
  assert.deepEqual(chatNames(NAMED_GROUP, ME), ["Build Team PRs"]);
  assert.deepEqual(chatNames(ONE_ON_ONE, ME), ["Anthony Ho"]);
  assert.deepEqual(chatNames(ONE_ON_ONE, undefined), []);
  assert.deepEqual(chatNames(UNTITLED, ME), []);
});

test("a chat name resolves through the saved map, in any case, across a reload", async () => {
  const path = join(dir, "resolve.json");
  await saveChats([ONE_ON_ONE, NAMED_GROUP, UNTITLED], ME, path);
  assert.deepEqual(await resolveChatName("anthony ho", path), { id: ONE_ON_ONE.id });
  assert.deepEqual(await resolveChatName("  Build  Team PRs ", path), { id: NAMED_GROUP.id });
  assert.equal(Object.keys(JSON.parse(await readFile(path, "utf-8"))).length, 2);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("an unknown chat name says so, offers close names and the tool that saves them", async () => {
  const path = join(dir, "unknown.json");
  await saveChats([ONE_ON_ONE, NAMED_GROUP], ME, path);
  const miss = await resolveChatName("Build Team", path);
  assert.ok("message" in miss);
  assert.match(miss.message, /No saved chat named "Build Team"\. Close names: "Build Team PRs"\. Run teams_find_chat/);
  const none = await resolveChatName(ME, path);
  assert.ok("message" in none && none.message.startsWith(`No saved chat named "${ME}".`));
  const empty = await resolveChatName("Anthony Ho", join(dir, "never-written.json"));
  assert.ok("message" in empty && empty.message.includes("Run teams_find_chat"));
});

test("two chats with one name ask for the chat ID; a later save merges with what's on disk", async () => {
  const path = join(dir, "merge.json");
  await saveChats([NAMED_GROUP], ME, path);
  const twin = chat("19:dev2@thread.v2", "group", "Build Team PRs", [ME]);
  await saveChats([twin], ME, path);
  const hit = await resolveChatName("Build Team PRs", path);
  assert.ok("message" in hit);
  assert.match(hit.message, /2 saved chats are named "Build Team PRs"\. Pass chatId instead/);
  assert.deepEqual(lookupChat({}, ""), { kind: "unknown", suggestions: [] });
});

test("a map file that isn't a map, or has a broken entry, is read around instead of failing the read", async () => {
  const path = join(dir, "broken.json");
  await writeFile(path, JSON.stringify({ "19:ok": { type: "group", names: ["Ok"], seen: "" }, "19:bad": { type: "group" } }));
  assert.deepEqual(await resolveChatName("ok", path), { id: "19:ok" });
  await writeFile(path, "[not json");
  const miss = await resolveChatName("ok", path);
  assert.ok("message" in miss && miss.message.startsWith('No saved chat named "ok".'));
});

test("teams_find_chat lists ID, type and name only; details gives the old output byte for byte", () => {
  const hits = [ONE_ON_ONE, NAMED_GROUP, UNTITLED];
  assert.equal(
    formatChatHits(hits, { myName: ME }),
    [
      `1. [oneOnOne] Anthony Ho\n   ID: ${ONE_ON_ONE.id}`,
      `2. [group] "Build Team PRs"\n   ID: ${NAMED_GROUP.id}`,
      `3. [group] A, B, C, D, E +2 more\n   ID: ${UNTITLED.id}`,
    ].join("\n"),
  );
  assert.equal(formatChatHits([ONE_ON_ONE]), `1. [oneOnOne] Ming Zhang, Anthony Ho\n   ID: ${ONE_ON_ONE.id}`);
  assert.equal(
    formatChatHits(hits, { details: true, myName: ME }),
    [
      `1. [oneOnOne] Ming Zhang, Anthony Ho\n   Last: see you at 3\n   ID: ${ONE_ON_ONE.id}`,
      `2. [group] Ming Zhang, Anthony Ho, Jane Doe — "Build Team PRs"\n   Last: two reviews please\n   ID: ${NAMED_GROUP.id}`,
      `3. [group] Ming Zhang, A, B, C, D, E, F, G\n   ID: ${UNTITLED.id}`,
    ].join("\n\n"),
  );
});
