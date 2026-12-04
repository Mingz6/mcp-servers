// Caps for read tools whose output lands in an agent's context. Every cap is opt-in and says what it cut.

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cuts `text` to at most `max` UTF-16 units without splitting a character (surrogate pair, emoji sequence). */
export function cutAtCharBoundary(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

/** The email body, cut to `maxChars` with a closing line that says how much was left out. */
export function capBody(body: string, maxChars?: number): string {
  if (maxChars === undefined || body.length <= maxChars) return body;
  const kept = cutAtCharBoundary(body, maxChars);
  const left = body.length - kept.length;
  return `${kept}…\n[Body cut: ${kept.length} of ${body.length} chars shown, ${left} left out. Call again with a larger maxChars, or none, for the rest.]`;
}

export interface CappedLines {
  /** Index in the input of the first line kept; lines before it were left out whole. */
  firstKept: number;
  lines: string[];
  /** Says what was cut, or null when everything fit. */
  note: string | null;
}

/**
 * Keeps the newest lines (the end of `lines`) whole while they fit in `maxChars` and drops older ones first.
 * When the newest line alone is over the cap, it is cut at a character boundary.
 */
export function capNewestLines(lines: string[], maxChars?: number): CappedLines {
  if (maxChars === undefined) return { firstKept: 0, lines, note: null };
  let used = 0;
  let firstKept = lines.length;
  while (firstKept > 0 && used + lines[firstKept - 1].length <= maxChars) {
    firstKept--;
    used += lines[firstKept].length;
  }
  if (firstKept === 0) return { firstKept, lines, note: null };

  const droppedChars = (from: number) => lines.slice(0, from).reduce((n, l) => n + l.length, 0);
  if (firstKept < lines.length) {
    const dropped = firstKept;
    return {
      firstKept,
      lines: lines.slice(firstKept),
      note: `[maxChars ${maxChars}: ${dropped} older message${dropped > 1 ? "s" : ""} (${droppedChars(firstKept)} chars) left out. Raise maxChars to read them.]\n`,
    };
  }

  const newest = lines[lines.length - 1];
  const kept = cutAtCharBoundary(newest, maxChars);
  const older = lines.length - 1;
  const olderPart = older > 0 ? `, ${older} older message${older > 1 ? "s" : ""} (${droppedChars(older)} chars) left out` : "";
  return {
    firstKept: older,
    lines: [`${kept}…\n`],
    note: `[maxChars ${maxChars}: the newest message cut after ${kept.length} of ${newest.length} chars${olderPart}. Raise maxChars to read more.]\n`,
  };
}
