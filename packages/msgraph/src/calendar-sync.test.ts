import assert from "node:assert/strict";
import { test } from "node:test";
import { applyScript, asText, createLines, eventProps, limit, notesFor, plan, tagFor } from "./calendar-sync.js";
import { agendaText, type CalendarSlot } from "./teams-graph.js";

const slot = (over: Partial<CalendarSlot> = {}): CalendarSlot => ({
  id: "AAMkAGI2",
  subject: "Sprint review",
  start: "2026-10-20T16:00:00.0000000",
  end: "2026-10-20T17:00:00.0000000",
  isAllDay: false,
  location: "Teams",
  joinUrl: "https://teams.microsoft.com/meet/123?p=abc",
  reminder: 15,
  organizer: "Pat Lee",
  response: "accepted",
  showAs: "busy",
  preview: "",
  ...over,
});

test("notes: organizer, an answer that isn't a yes, an unusual show-as, the agenda", () => {
  assert.deepEqual(notesFor(slot()), ["Organizer: Pat Lee"]);
  assert.deepEqual(notesFor(slot({ organizer: "", response: "organizer" })), []);
  assert.deepEqual(
    notesFor(slot({ response: "tentativelyAccepted", showAs: "tentative", preview: "Agenda: demo" })),
    ["Organizer: Pat Lee", "Your answer: tentative", "Agenda: demo"],
  );
  assert.deepEqual(notesFor(slot({ organizer: "", response: "notResponded", showAs: "oof" })), [
    "Your answer: not answered yet",
    "Shown as: out of office",
  ]);
});

test("the Teams join footer is cut from the agenda", () => {
  assert.equal(agendaText("Agenda: review\r\n  demo ________________________________ Microsoft Teams meeting Join"), "Agenda: review demo");
  assert.equal(agendaText("Microsoft Teams Need help? Join the meeting now"), "");
  assert.equal(agendaText(""), "");
});

test("a changed reminder, organizer, answer or agenda rewrites the copy", () => {
  for (const change of [{ reminder: 5 }, { reminder: null }, { organizer: "Sam" }, { response: "notResponded" }, { preview: "new" }]) {
    assert.notEqual(tagFor(slot(change)), tagFor(slot()), JSON.stringify(change));
  }
});

test("a run writes at most max: removals first, then upcoming soonest first, then the past newest first", () => {
  const at = (id: string, day: number) => slot({ id, start: `2026-12-${String(day).padStart(2, "0")}T16:00:00.0000000` });
  const now = new Date("2026-12-11T12:00:00Z");
  const p = { create: [at("old", 1), at("far", 30), at("soon", 12), at("recent", 10)], remove: ["[a]", "[b]"], unchanged: 7 };
  const all = limit(p, 200, now);
  assert.deepEqual(all.create.map((s) => s.id), ["soon", "far", "recent", "old"]);
  assert.deepEqual([all.remove.length, all.left, all.unchanged], [2, 0, 7]);
  const some = limit(p, 3, now);
  assert.deepEqual(some.remove, ["[a]", "[b]"]);
  assert.deepEqual(some.create.map((s) => s.id), ["soon"]);
  assert.equal(some.left, 3);
  const removalsOnly = limit({ ...p, remove: ["[a]", "[b]", "[c]", "[d]"] }, 3, now);
  assert.deepEqual([removalsOnly.remove.length, removalsOnly.create.length, removalsOnly.left], [3, 0, 5]);
});

test("notes keep their line breaks and end with the tag", () => {
  const props = eventProps(slot({ preview: 'say "hi"' }));
  assert.ok(props.includes(`description:("Organizer: Pat Lee" & linefeed & "say \\"hi\\"" & linefeed & "" & linefeed & "${tagFor(slot({ preview: 'say "hi"' }))}")`));
});

test("Outlook's reminder becomes the only alert; no reminder, no alert line", () => {
  const lines = createLines(slot());
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("    set ev to make new event"));
  assert.equal(lines[1], "    tell ev to make new display alarm at end of display alarms with properties {trigger interval:-15}");
  assert.equal(createLines(slot({ reminder: 420, isAllDay: true }))[1].endsWith("{trigger interval:-420}"), true);
  for (const reminder of [null, 15.5, -1, Number.NaN, 99_999]) {
    const one = createLines(slot({ reminder }));
    assert.equal(one.length, 1, String(reminder));
    assert.ok(one[0].startsWith("    make new event"));
  }
});

test("same event, same tag; any copied field changing changes the tag", () => {
  assert.equal(tagFor(slot()), tagFor(slot()));
  assert.match(tagFor(slot()), /^\[crna:[0-9a-f]{16}:[0-9a-f]{10}\]$/);
  for (const change of [{ subject: "x" }, { start: "2026-10-20T16:30:00.0000000" }, { location: "" }, { isAllDay: true }, { joinUrl: "" }]) {
    assert.notEqual(tagFor(slot(change)), tagFor(slot()));
    assert.equal(tagFor(slot(change)).slice(0, 23), tagFor(slot()).slice(0, 23), "key part follows the Graph id");
  }
});

test("a second run with everything in place changes nothing", () => {
  const remote = [slot(), slot({ id: "B" })];
  const local = remote.map(tagFor).join("\n");
  assert.deepEqual(plan(remote, `OK\n${local}\n`), { create: [], remove: [], unchanged: 2 });
});

test("moved, cancelled, duplicated and hand-made events", () => {
  const moved = slot({ start: "2026-10-21T16:00:00.0000000", end: "2026-10-21T17:00:00.0000000" });
  const gone = slot({ id: "gone" });
  const dup = slot({ id: "dup" });
  const local = [tagFor(slot()), tagFor(gone), tagFor(dup), tagFor(dup), "my own note"].join("\n");
  const p = plan([moved, dup], local);
  assert.deepEqual(new Set(p.remove), new Set([tagFor(slot()), tagFor(gone), tagFor(dup)]));
  assert.deepEqual(p.create, [moved, dup]);
  assert.equal(p.unchanged, 0);
});

test("AppleScript strings can't be broken out of", () => {
  assert.equal(asText('a "b" \\ c'), '"a \\"b\\" \\\\ c"');
  assert.equal(asText("line1\nline2\r\t"), '"line1 line2 "');
  assert.equal(asText("x".repeat(500)).length, 402);
});

test("timed events convert UTC to this Mac's local time; all-day events keep their date", () => {
  const d = new Date("2026-10-20T16:00:00Z");
  const local = `${d.getFullYear()}, ${d.getMonth() + 1}, ${d.getDate()}, ${d.getHours()}, ${d.getMinutes()}`;
  assert.ok(eventProps(slot()).includes(`start date:my mk(${local})`));
  const allDay = eventProps(slot({ isAllDay: true, start: "2026-11-11T00:00:00.0000000", end: "2026-11-13T00:00:00.0000000" }));
  assert.ok(allDay.includes("start date:my mk(2026, 11, 11, 0, 0), end date:(my mk(2026, 11, 11, 0, 0)) + 2 * days"));
  assert.ok(allDay.includes("allday event:true"));
});

test("the join link goes in the URL field only when it is a whole https link", () => {
  assert.ok(eventProps(slot()).endsWith(', url:"https://teams.microsoft.com/meet/123?p=abc"}'));
  const long = `https://teams.microsoft.com/l/meetup-join/${"a".repeat(600)}`;
  assert.ok(eventProps(slot({ joinUrl: long })).includes(`url:"${long}"`), "longer than other fields' 400 cap");
  for (const joinUrl of ["", "javascript:alert(1)", 'https://x" & (do shell script "id") & "', `https://${"a".repeat(2000)}`]) {
    assert.ok(!eventProps(slot({ joinUrl })).includes("url:"), joinUrl.slice(0, 30));
  }
});

test("the apply script deletes before it creates", () => {
  const s = applyScript({ create: [slot()], remove: ["[crna:0123456789abcdef:0123456789]"], unchanged: 0 });
  assert.ok(s.indexOf("delete (every event") < s.indexOf("make new event"));
  assert.ok(s.indexOf("make new event") < s.indexOf("make new display alarm"));
  assert.ok(s.includes('set c to calendar "CRNA"'));
});
