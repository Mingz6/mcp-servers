import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, sep } from "node:path";

// macOS and Linux take 255 bytes per file name; a Chinese character is 3 of them.
const NAME_BYTES = 200;
const EXT_BYTES = 16;
const FALLBACK_NAME = "attachment";
// Marks kept after one letter. Real writing puts at most about 5 on one letter (Tibetan stacks, pointed Hebrew); APFS
// refuses a name with 32 marks in a row (EILSEQ), and Unicode's stream-safe form stops at 30. 8, plus the 3 at most
// that decomposing the letter adds, stays far below both, and a "Zalgo" name of stacked marks still saves.
const MAX_MARKS = 8;
const EXTRA_MARKS = new RegExp(`(\\p{M}{${MAX_MARKS}})\\p{M}+`, "gu");

/** Bytes a name takes on disk in either Unicode form: HFS+ stores names decomposed, so "한" takes 9 bytes, not 3. */
const nameBytes = (s: string) => Math.max(Buffer.byteLength(s), Buffer.byteLength(s.normalize("NFD")));

/** Nothing left that names a file: "", "...", "_._". */
const EMPTY = /^[._]*$/;

/**
 * A mail's file name as one part of a path that is safe in a shell line, quoted or not. The sender picks the name, and
 * the path goes back to an agent that may paste it into a command, so only what no shell reads as syntax stays:
 * letters, digits and marks of any script, ".", "_" and "-". Everything else becomes "_", space included, because an
 * unquoted path with a space splits into two words and "a -n.pdf" hands "-n" to the command. "体检报告.pdf" keeps its
 * name, "Invoice (final).pdf" becomes "Invoice__final_.pdf", "$(id).pdf" becomes "__id_.pdf".
 *
 * No leading dot, space or hyphen, so ".." can't name a folder, ".x" can't hide and "-rf" can't pass for an option.
 * Composed (NFC) form, so the two spellings of "Café" give one name; `saveAttachment` gives every save its own folder,
 * so one name never overwrites another file. At most 200 bytes in either form, cut before the extension, and at most
 * 8 marks on one letter.
 */
export function fileName(name: string): string {
  const clean = name
    .normalize("NFC")
    .replace(/^[\s.-]+/u, "")
    // trimEnd, not /\s+$/: the regex tries again at every blank of a run inside the name, 50 seconds for 300,000.
    .trimEnd()
    .replace(/[^\p{L}\p{N}\p{M}._-]/gu, "_")
    .replace(EXTRA_MARKS, "$1");
  if (EMPTY.test(clean)) return FALLBACK_NAME;
  if (nameBytes(clean) <= NAME_BYTES) return clean;
  const ext = nameBytes(extname(clean)) <= EXT_BYTES ? extname(clean) : "";
  // Every character takes a byte at least, so no more than NAME_BYTES of them can fit: a long name is cut in one pass.
  const stem = Array.from(clean.slice(0, clean.length - ext.length)).slice(0, NAME_BYTES);
  while (stem.length && nameBytes(stem.join("") + ext) > NAME_BYTES) stem.pop();
  const cut = stem.join("");
  return EMPTY.test(cut) ? FALLBACK_NAME + ext : cut + ext;
}

/** `name`, a fileName() result, with "-n" before its extension, the stem cut so the whole still fits like fileName's. */
function numberedName(name: string, n: number): string {
  const suffix = `-${n}`;
  const ext = nameBytes(extname(name)) <= EXT_BYTES ? extname(name) : "";
  // name is at most NAME_BYTES, so at most suffix's few bytes are cut and the stem never runs out.
  const stem = Array.from(name.slice(0, name.length - ext.length));
  while (nameBytes(stem.join("") + suffix + ext) > NAME_BYTES) stem.pop();
  return stem.join("") + suffix + ext;
}

/**
 * The names one mail's attachments save as: fileName() of each, then "-2", "-3"... before the extension of any name an
 * earlier one already has, so a list never shows one name for two files. Letter case is ignored in that check because
 * the Mac's file system ignores it. ["image.png", "image.png", "Image.png"] gives "image.png", "image-2.png" and
 * "Image-3.png"; a sender's own "image-2.png" keeps its name and the copy moves on to the next free number.
 */
export function distinctFileNames(names: readonly string[]): string[] {
  const clean = names.map(fileName);
  const key = (name: string) => name.toLowerCase();
  const taken = new Set(clean.map(key));
  const kept = new Set<string>();
  const lastNumber = new Map<string, number>();
  return clean.map((name) => {
    if (!kept.has(key(name))) {
      kept.add(key(name));
      return name;
    }
    // Counting on from the last number this name got keeps a mail with thousands of "image.png" linear.
    let n = lastNumber.get(key(name)) ?? 1;
    let next: string;
    do {
      next = numberedName(name, ++n);
    } while (taken.has(key(next)));
    lastNumber.set(key(name), n);
    taken.add(key(next));
    kept.add(key(next));
    return next;
  });
}

/**
 * Writes one attachment to a new folder of its own under the temp folder's `folder`, and returns its path. Two files
 * with one name (every Outlook mail's "image001.png") never land on one path, so a path handed back earlier still
 * holds its own file.
 */
export async function saveAttachment(folder: string, name: string, bytes: Uint8Array): Promise<string> {
  const base = join(tmpdir(), folder);
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(base + sep);
  const path = join(dir, fileName(name));
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  return path;
}

/** The MIME type a content type starts with: "application/pdf" of "application/pdf; name=x.pdf". */
const MIME_TYPE = /^[A-Za-z0-9][\w.+-]*\/[\w.+-]+/;

/** Only the MIME type a sender's content type starts with, so nothing after it (a line break, "$(id)") is shown. */
export function mimeType(contentType: string): string {
  return MIME_TYPE.exec(contentType)?.[0] ?? "application/octet-stream";
}

/**
 * The download tools' reply. The sender picks the attachment's name and type, so the reply shows the saved file's name
 * and only the MIME type the type starts with: "invoice.pdf\nSaved to: /Users/..." can't add a line the agent takes for
 * the path.
 */
export function savedReply(path: string, contentType: string, size: number): string {
  return `Downloaded: ${basename(path)}\nType: ${mimeType(contentType)}\nSize: ${(size / 1024).toFixed(1)} KB\nSaved to: ${path}`;
}
