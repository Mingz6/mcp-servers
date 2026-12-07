import assert from "node:assert/strict";
import { test } from "node:test";
import { fileName } from "./save-attachment.js";

test("fileName keeps the mail's name, any language", () => {
  assert.equal(fileName("体检报告.pdf"), "体检报告.pdf");
  assert.equal(fileName("Invoice 2026-12 (final).pdf"), "Invoice 2026-12 (final).pdf");
  assert.equal(fileName("  report.pdf  "), "report.pdf");
});

test("fileName never names a folder, a hidden file or a path", () => {
  assert.equal(fileName(".."), "attachment");
  assert.equal(fileName("."), "attachment");
  assert.equal(fileName(""), "attachment");
  assert.equal(fileName(" . "), "attachment");
  assert.equal(fileName(". . ."), "attachment");
  assert.equal(fileName(" .. .x"), "x");
  assert.equal(fileName("photo\u202Egpj.exe"), "photo_gpj.exe");
  assert.equal(fileName(".hidden"), "hidden");
  assert.equal(fileName("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(fileName("a\\b:c\u0000d\n.pdf"), "a_b_c_d_.pdf");
});

test("fileName cuts a long name to 200 bytes before its extension, never inside a character", () => {
  const long = fileName("报".repeat(120) + ".pdf");
  // 65 characters of 3 bytes and ".pdf": 199 bytes; one more character would be 202.
  assert.equal(long, "报".repeat(65) + ".pdf");
  const odd = fileName("a".repeat(300) + ".thisisnotanextension");
  assert.equal(Buffer.byteLength(odd), 200);
  assert.equal(fileName("x".repeat(200)), "x".repeat(200));
});
