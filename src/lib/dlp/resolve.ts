/**
 * Overlap resolution and value propagation.
 *
 * Overlaps: higher priority wins, then the longer span. An occupancy bitmap keeps
 * this O(total span length); the prototype's pairwise check was O(n^2).
 *
 * Propagation: values recognised structurally (a host in .env) are replaced wherever
 * they reappear in the same request (an error log). Only "strong" values propagate:
 * a weak password such as "postgres" would otherwise rewrite `postgres://` and
 * `image: postgres:18` everywhere (docs/security/outbound-dlp.md appendix A.3 #2).
 */
import { isIpv4 } from "./detectors/values";
import type { DlpEntityType, DlpPropagationOptions, DlpSpan } from "./types";

export function resolveSpans(spans: DlpSpan[], textLength: number): DlpSpan[] {
  if (spans.length <= 1) return spans;
  const ordered = [...spans].sort(
    (a, b) => b.priority - a.priority || b.end - b.start - (a.end - a.start) || a.start - b.start
  );
  const occupied = new Uint8Array(textLength);
  const accepted: DlpSpan[] = [];
  outer: for (const span of ordered) {
    for (let i = span.start; i < span.end; i++) {
      if (occupied[i]) continue outer;
    }
    occupied.fill(1, span.start, span.end);
    accepted.push(span);
  }
  return accepted.sort((a, b) => a.start - b.start);
}

function characterClasses(value: string): number {
  return [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(value)).length;
}

function isStrong(span: DlpSpan, options: DlpPropagationOptions): boolean {
  switch (span.type) {
    case "SECRET":
      return (
        span.value.length >= options.secretMinLength &&
        characterClasses(span.value) >= options.secretMinClasses
      );
    case "DBHOST":
      return isIpv4(span.value) || (span.value.includes(".") && span.value.length >= 6);
    case "DBUSER":
      return span.value.length >= options.userMinLength && /[^A-Za-z]/.test(span.value);
    default:
      // DBNAME is too often a plain word; CUSTOM terms are already matched everywhere.
      return false;
  }
}

export interface PropagationValues {
  values: Map<string, DlpEntityType>;
  truncated: boolean;
}

export function collectPropagationValues(
  spans: Iterable<DlpSpan>,
  options: DlpPropagationOptions
): PropagationValues {
  const values = new Map<string, DlpEntityType>();
  let truncated = false;
  const add = (value: string, type: DlpEntityType) => {
    if (values.has(value)) return;
    if (values.size >= options.maxValues) {
      truncated = true;
      return;
    }
    values.set(value, type);
  };
  for (const span of spans) {
    if (!isStrong(span, options)) continue;
    add(span.value, span.type);
    if (span.value.includes("%")) {
      try {
        const decoded = decodeURIComponent(span.value);
        if (decoded !== span.value) add(decoded, span.type);
      } catch {
        // not valid percent-encoding; nothing to add
      }
    }
  }
  return { values, truncated };
}

const WORD_CHAR = /[A-Za-z0-9_]/;

export function propagationSpans(text: string, values: Map<string, DlpEntityType>): DlpSpan[] {
  const spans: DlpSpan[] = [];
  for (const [value, type] of values) {
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + value.length)) {
      const before = text[i - 1];
      const after = text[i + value.length];
      // Word boundaries: user "app_rw" must not match inside "app_rw_backup".
      if ((before && WORD_CHAR.test(before)) || (after && WORD_CHAR.test(after))) continue;
      spans.push({
        start: i,
        end: i + value.length,
        type,
        priority: 10,
        detector: "propagation",
        value,
      });
    }
  }
  return spans;
}
