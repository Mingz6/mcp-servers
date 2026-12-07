import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, sep } from "node:path";

// macOS and Linux take 255 bytes per file name; a Chinese character is 3 of them.
const NAME_BYTES = 200;
const EXT_BYTES = 16;
const FALLBACK_NAME = "attachment";

/**
 * A mail's file name as one part of a path: no folder separator, control character, leading dot or space, so ".." or
 * "a/b.pdf" can't name a folder. Letters of any language stay, so "体检报告.pdf" keeps its name. At most 200 bytes,
 * cut before the extension.
 */
export function fileName(name: string): string {
  // Also the marks that turn text around (U+202E): "photo\u202Egpj.exe" would read as "photoexe.jpg".
  const clean = name.replace(/[\u0000-\u001f\u007f/\\:\u202a-\u202e\u2066-\u2069]/g, "_").replace(/^[\s.]+/, "").trimEnd();
  if (!clean) return FALLBACK_NAME;
  if (Buffer.byteLength(clean) <= NAME_BYTES) return clean;
  const ext = Buffer.byteLength(extname(clean)) <= EXT_BYTES ? extname(clean) : "";
  const stem = Array.from(clean.slice(0, clean.length - ext.length));
  while (stem.length && Buffer.byteLength(stem.join("") + ext) > NAME_BYTES) stem.pop();
  return stem.join("").trimEnd() + ext;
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
