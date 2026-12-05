/**
 * Safe compilation for admin-configured sensitive-word regexes.
 *
 * Sensitive-word regexes run against the text of every proxied request. With
 * V8's default backtracking engine an ordinary-looking pattern such as `.*foo`
 * is quadratic on a long single-line input, and patterns such as `(a|a)+$` are
 * exponential; either one blocks the event loop for every client. Static
 * checks such as safe-regex do not catch these shapes.
 *
 * Patterns are routed to one of two engines:
 *
 * - Backtracking (`i` flag) only for shapes that cannot backtrack
 *   super-linearly per start position: no range quantifiers (`*`, `+`, `?`,
 *   `{m,n}`), only small exact counts on single-character atoms, and
 *   alternation only at the top level. Cost is O(text * pattern). This keeps
 *   the common literal and fixed-format rules on the fast engine (the linear
 *   engine is roughly 100x slower on such patterns).
 * - V8's linear-time engine (`l` flag, enabled once per process) for
 *   everything else. That engine rejects the `i` flag, backreferences,
 *   lookahead and bounded repetition above 16, so the pattern is rewritten
 *   first: capture groups become non-capturing, large bounded quantifiers are
 *   split into equivalent pieces, and literal characters are lowercased (the
 *   caller matches against lowercased text to emulate the `i` flag).
 */
import v8 from "node:v8";
import { logger } from "@/lib/logger";

export type SensitiveWordRegexRejection =
  /** Not a valid JavaScript regular expression. */
  | "invalid_syntax"
  /** Valid, but cannot be run safely (e.g. backreference with a range quantifier). */
  | "unsupported_syntax"
  /** The pattern needs V8's linear engine and the runtime does not provide it. */
  | "engine_unavailable";

export type SensitiveWordRegexEngine = "backtracking" | "linear";

export type SensitiveWordRegexCompileResult =
  | {
      ok: true;
      regex: RegExp;
      engine: SensitiveWordRegexEngine;
      /** Linear-engine regexes must be matched against lowercased text. */
      matchLowercase: boolean;
    }
  | { ok: false; reason: SensitiveWordRegexRejection };

const LINEAR_ENGINE_FLAG = "--enable-experimental-regexp-engine";
/** V8 linear engine limit for bounded repetition (replication factor). */
const LINEAR_MAX_REPLICATION = 16;
/** Largest exact count allowed on the backtracking fast path. */
const BACKTRACKING_MAX_EXACT_COUNT = 32;
/** Largest finite repetition bound accepted at all; keeps the linear program small. */
export const MAX_REPETITION_BOUND = 100;

let linearEngineAvailable: boolean | undefined;

/**
 * Enables V8's linear regex engine for this process and reports whether it works.
 * The probe runs once; the flag only affects regexes created with the `l` flag.
 */
export function isLinearRegexEngineAvailable(): boolean {
  if (linearEngineAvailable === undefined) {
    try {
      v8.setFlagsFromString(LINEAR_ENGINE_FLAG);
      // biome-ignore lint/complexity/useRegexLiterals: the "l" flag only becomes valid after the V8 flag is set at runtime; a /a/l literal would be a SyntaxError when the module is parsed
      new RegExp("a", "l");
      linearEngineAvailable = true;
    } catch (error) {
      linearEngineAvailable = false;
      logger.error(
        "[SensitiveWordRegex] V8 linear regex engine is unavailable; regex sensitive words that need it are disabled",
        { error }
      );
    }
  }
  return linearEngineAvailable;
}

/** Test hook: force engine availability, or pass undefined to probe again. */
export function setLinearRegexEngineAvailabilityForTest(value: boolean | undefined): void {
  linearEngineAvailable = value;
}

// ---------------------------------------------------------------------------
// Case folding
// ---------------------------------------------------------------------------

// Escapes whose meaning depends on the letter's case (\d vs \D, \b vs \B, ...)
// or that start a multi-character escape. Every other escaped letter is an
// identity escape (non-unicode mode) and is safe to lowercase.
const CASE_SENSITIVE_ESCAPES = new Set([
  "d",
  "D",
  "w",
  "W",
  "s",
  "S",
  "b",
  "B",
  "n",
  "r",
  "t",
  "v",
  "f",
  "c",
  "k",
]);
const HEX_ESCAPE_LENGTH: Record<string, number> = { x: 2, u: 4 };

function lowercaseSameLength(char: string): string {
  const lower = char.toLowerCase();
  return lower.length === char.length ? lower : char;
}

/**
 * Lowercases the literal characters of a non-unicode regex pattern so that,
 * matched against lowercased text, it behaves like the original with the `i` flag.
 * Case-sensitive escapes (\D, \W, \S, \B, ...) are kept verbatim; \xHH and \uHHHH
 * escapes that encode a cased letter are replaced by the lowercase letter.
 */
export function foldRegexLiteralCase(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      const hexLength = HEX_ESCAPE_LENGTH[next];
      if (hexLength !== undefined) {
        const hex = pattern.slice(i + 2, i + 2 + hexLength);
        if (hex.length === hexLength && /^[0-9a-fA-F]+$/.test(hex)) {
          const decoded = String.fromCharCode(Number.parseInt(hex, 16));
          const lower = lowercaseSameLength(decoded);
          if (lower !== decoded) {
            out += lower;
            i += 2 + hexLength;
            continue;
          }
        }
        out += char + next;
        i += 2;
        continue;
      }
      out += char + (CASE_SENSITIVE_ESCAPES.has(next) ? next : lowercaseSameLength(next));
      i += 2;
      continue;
    }
    // Keep surrogate pairs together so astral letters are lowercased as one character.
    const codePoint = pattern.codePointAt(i) ?? 0;
    const unit = String.fromCodePoint(codePoint);
    out += lowercaseSameLength(unit);
    i += unit.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tokenizer (non-unicode mode; the input is already known to be valid syntax)
// ---------------------------------------------------------------------------

type Token =
  /** Single-character matcher: literal, escape, character class or `.`. */
  | { kind: "atom"; raw: string }
  | { kind: "open"; raw: string; capturing: boolean; lookahead: boolean }
  | { kind: "close"; raw: ")" }
  | { kind: "alt"; raw: "|" }
  /** Zero-width assertion: ^ $ \b \B. */
  | { kind: "assert"; raw: string }
  | { kind: "quant"; raw: string; min: number; max: number; lazy: boolean };

interface Tokenized {
  tokens: Token[];
  hasBackreference: boolean;
}

/** Returns null for syntax this module does not model (e.g. inline modifiers). */
function tokenize(pattern: string): Tokenized | null {
  const tokens: Token[] = [];
  let hasBackreference = false;
  let i = 0;

  const pushQuant = (raw: string, min: number, max: number) => {
    const lazy = pattern[i + raw.length] === "?";
    tokens.push({ kind: "quant", raw: lazy ? `${raw}?` : raw, min, max, lazy });
    i += raw.length + (lazy ? 1 : 0);
  };

  while (i < pattern.length) {
    const char = pattern[i];

    if (char === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return null;
      if (next === "b" || next === "B") {
        tokens.push({ kind: "assert", raw: `\\${next}` });
        i += 2;
        continue;
      }
      // Treat every \1-\9 and \k<name> as a backreference (conservative: legacy
      // octal escapes are reported as unsupported rather than silently rewritten).
      if (/[1-9]/.test(next) || (next === "k" && pattern[i + 2] === "<")) {
        hasBackreference = true;
      }
      let length = 2;
      if (next === "x" && /^[0-9a-fA-F]{2}$/.test(pattern.slice(i + 2, i + 4))) length = 4;
      else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(pattern.slice(i + 2, i + 6))) length = 6;
      else if (next === "c" && /^[A-Za-z]$/.test(pattern[i + 2] ?? "")) length = 3;
      else if (next === "k" && pattern[i + 2] === "<") {
        const end = pattern.indexOf(">", i + 3);
        if (end < 0) return null;
        length = end + 1 - i;
      }
      tokens.push({ kind: "atom", raw: pattern.slice(i, i + length) });
      i += length;
      continue;
    }

    if (char === "[") {
      let j = i + 1;
      if (pattern[j] === "^") j++;
      while (j < pattern.length && pattern[j] !== "]") {
        j += pattern[j] === "\\" ? 2 : 1;
      }
      if (j >= pattern.length) return null;
      tokens.push({ kind: "atom", raw: pattern.slice(i, j + 1) });
      i = j + 1;
      continue;
    }

    if (char === "(") {
      let raw = "(";
      let capturing = true;
      let lookahead = false;
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        if (rest.startsWith(":")) {
          raw = "(?:";
          capturing = false;
        } else if (rest.startsWith("=") || rest.startsWith("!")) {
          raw = pattern.slice(i, i + 3);
          capturing = false;
          lookahead = true;
        } else if (rest.startsWith("<=") || rest.startsWith("<!")) {
          raw = pattern.slice(i, i + 4);
          capturing = false;
        } else if (rest.startsWith("<")) {
          const end = pattern.indexOf(">", i + 3);
          if (end < 0) return null;
          raw = pattern.slice(i, end + 1);
        } else {
          return null;
        }
      }
      tokens.push({ kind: "open", raw, capturing, lookahead });
      i += raw.length;
      continue;
    }

    if (char === ")") {
      tokens.push({ kind: "close", raw: ")" });
      i += 1;
      continue;
    }
    if (char === "|") {
      tokens.push({ kind: "alt", raw: "|" });
      i += 1;
      continue;
    }
    if (char === "^" || char === "$") {
      tokens.push({ kind: "assert", raw: char });
      i += 1;
      continue;
    }
    if (char === "*") {
      pushQuant("*", 0, Number.POSITIVE_INFINITY);
      continue;
    }
    if (char === "+") {
      pushQuant("+", 1, Number.POSITIVE_INFINITY);
      continue;
    }
    if (char === "?") {
      pushQuant("?", 0, 1);
      continue;
    }
    if (char === "{") {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (match) {
        const min = Number(match[1]);
        const max =
          match[2] === undefined
            ? min
            : match[3] === ""
              ? Number.POSITIVE_INFINITY
              : Number(match[3]);
        pushQuant(match[0], min, max);
        continue;
      }
      // Not a quantifier: a literal "{" in non-unicode mode.
    }

    const unit = String.fromCodePoint(pattern.codePointAt(i) ?? 0);
    tokens.push({ kind: "atom", raw: unit });
    i += unit.length;
  }

  return { tokens, hasBackreference };
}

/**
 * True when backtracking cost per start position is bounded by the pattern length:
 * no choice points other than top-level alternation.
 */
function isBacktrackingSafe(tokens: Token[]): boolean {
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (token.kind === "open") depth++;
    else if (token.kind === "close") depth--;
    else if (token.kind === "alt" && depth > 0) return false;
    else if (token.kind === "quant") {
      if (token.min !== token.max || token.max > BACKTRACKING_MAX_EXACT_COUNT) return false;
      if (tokens[k - 1]?.kind !== "atom") return false;
    }
  }
  return true;
}

function splitQuantifier(atom: string, min: number, max: number, lazy: boolean): string {
  const lazyMark = lazy ? "?" : "";
  const pieces: string[] = [];
  let remainingMin = min;

  if (max === Number.POSITIVE_INFINITY) {
    // An unbounded quantifier replicates its body min + 1 times.
    while (remainingMin >= LINEAR_MAX_REPLICATION) {
      pieces.push(`${atom}{${LINEAR_MAX_REPLICATION - 1}}`);
      remainingMin -= LINEAR_MAX_REPLICATION - 1;
    }
    pieces.push(`${atom}{${remainingMin},}${lazyMark}`);
    return pieces.join("");
  }

  // Concatenated pieces of the same atom match exactly the counts [sum(min), sum(max)].
  let remainingMax = max;
  while (remainingMax > 0) {
    const pieceMax = Math.min(LINEAR_MAX_REPLICATION, remainingMax);
    const pieceMin = Math.min(remainingMin, pieceMax);
    pieces.push(
      pieceMin === pieceMax ? `${atom}{${pieceMax}}` : `${atom}{${pieceMin},${pieceMax}}${lazyMark}`
    );
    remainingMax -= pieceMax;
    remainingMin -= pieceMin;
  }
  return pieces.join("");
}

function needsSplit(token: Extract<Token, { kind: "quant" }>): boolean {
  return token.max === Number.POSITIVE_INFINITY
    ? token.min + 1 > LINEAR_MAX_REPLICATION
    : token.max > LINEAR_MAX_REPLICATION;
}

/**
 * Rewrites a pattern for the linear engine. Capture groups are not observable to
 * the detector (only match[0] and the index are used, and backreferences are
 * rejected), so turning them into non-capturing groups preserves matching.
 */
function toLinearSource(tokens: Token[]): string {
  const out: string[] = [];
  const groupStarts: number[] = [];
  let unitStart = -1;

  for (const token of tokens) {
    switch (token.kind) {
      case "atom":
        unitStart = out.length;
        out.push(token.raw);
        break;
      case "open":
        groupStarts.push(out.length);
        out.push(token.capturing ? "(?:" : token.raw);
        unitStart = -1;
        break;
      case "close":
        unitStart = groupStarts.pop() ?? -1;
        out.push(")");
        break;
      case "quant":
        if (unitStart >= 0 && needsSplit(token)) {
          const atom = out.splice(unitStart).join("");
          out.push(splitQuantifier(atom, token.min, token.max, token.lazy));
        } else {
          out.push(token.raw);
        }
        unitStart = -1;
        break;
      default:
        out.push(token.raw);
        unitStart = -1;
    }
  }

  return foldRegexLiteralCase(out.join(""));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compiles a sensitive-word regex without ever exposing the backtracking engine
 * to a pattern that can backtrack super-linearly. Never executes the pattern.
 */
export function compileSensitiveWordRegex(pattern: string): SensitiveWordRegexCompileResult {
  try {
    // Syntax check with the historical semantics; constructing does not execute.
    new RegExp(pattern, "i");
  } catch {
    return { ok: false, reason: "invalid_syntax" };
  }

  const tokenized = tokenize(pattern);
  if (!tokenized) {
    return { ok: false, reason: "unsupported_syntax" };
  }
  const { tokens, hasBackreference } = tokenized;

  if (isBacktrackingSafe(tokens)) {
    return {
      ok: true,
      regex: new RegExp(pattern, "i"),
      engine: "backtracking",
      matchLowercase: false,
    };
  }

  const exceedsBound = tokens.some(
    (token) =>
      token.kind === "quant" &&
      (token.max === Number.POSITIVE_INFINITY ? token.min : token.max) > MAX_REPETITION_BOUND
  );
  const hasLookahead = tokens.some((token) => token.kind === "open" && token.lookahead);
  if (hasBackreference || hasLookahead || exceedsBound) {
    return { ok: false, reason: "unsupported_syntax" };
  }

  if (!isLinearRegexEngineAvailable()) {
    return { ok: false, reason: "engine_unavailable" };
  }

  try {
    return {
      ok: true,
      regex: new RegExp(toLinearSource(tokens), "l"),
      engine: "linear",
      matchLowercase: true,
    };
  } catch {
    // e.g. nested bounded repetition whose combined replication exceeds the engine limit
    return { ok: false, reason: "unsupported_syntax" };
  }
}
