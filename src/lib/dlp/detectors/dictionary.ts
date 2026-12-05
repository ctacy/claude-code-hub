/**
 * Admin-defined literal terms (project code names, internal domains, customer names).
 * Literals are escaped and joined into one alternation without quantifiers, so the
 * backtracking engine stays O(text * pattern) regardless of the terms.
 */
import type { DlpSpanSink } from "../types";
import { escapeRegExp } from "./scan";

export function createDictionaryDetector(terms: string[]) {
  const unique = [...new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0))];
  // Longer terms first so "acme.internal" wins over "acme" at the same position.
  unique.sort((a, b) => b.length - a.length);
  const lowerTerms = unique.map((term) => term.toLowerCase());
  const pattern = unique.length > 0 ? new RegExp(unique.map(escapeRegExp).join("|"), "gi") : null;

  return {
    id: "dictionary",
    detect(text: string, sink: DlpSpanSink): void {
      if (!pattern) return;
      const lowerText = text.toLowerCase();
      if (!lowerTerms.some((term) => lowerText.includes(term))) return;
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        const start = match.index ?? 0;
        sink({
          start,
          end: start + match[0].length,
          type: "CUSTOM",
          priority: 15,
          detector: "dictionary",
          value: match[0],
        });
      }
    },
  };
}
