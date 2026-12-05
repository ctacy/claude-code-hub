/**
 * Scanning helpers shared by detectors. Every detector must gate its regexes
 * behind a cheap literal check (docs/security/outbound-dlp.md section 6.3):
 * DLP runs on every request, so a detector that can be driven super-linear is
 * itself a denial-of-service hole.
 */

/** Calls `visit(line, offset)` for each line accepted by `gate`. */
export function forEachGatedLine(
  text: string,
  gate: (line: string) => boolean,
  visit: (line: string, offset: number) => void
): void {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    if (gate(line)) visit(line, start);
    start = end + 1;
  }
}

export interface LineIndex {
  lineOf(position: number): number;
  lineStart(line: number): number;
  lineCount: number;
}

export function buildLineIndex(text: string): LineIndex {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return {
    lineCount: starts.length,
    lineStart: (line) => starts[line],
    lineOf(position) {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= position) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },
  };
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Index of `char` in `text` that is not inside a `${...}` template reference. */
export function indexOutsideTemplate(text: string, char: string, from = 0): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "$" && text[i + 1] === "{") {
      depth++;
      i++;
      continue;
    }
    if (text[i] === "}" && depth > 0) {
      depth--;
      continue;
    }
    if (depth === 0 && text[i] === char) return i;
  }
  return -1;
}
