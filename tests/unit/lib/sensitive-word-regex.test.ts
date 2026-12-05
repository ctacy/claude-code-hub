import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  compileSensitiveWordRegex,
  foldRegexLiteralCase,
  isLinearRegexEngineAvailable,
  setLinearRegexEngineAvailabilityForTest,
} from "@/lib/sensitive-word-regex";

type Compiled = Extract<ReturnType<typeof compileSensitiveWordRegex>, { ok: true }>;

function compileOrThrow(pattern: string): Compiled {
  const compiled = compileSensitiveWordRegex(pattern);
  if (!compiled.ok) {
    throw new Error(`expected ${pattern} to compile, got ${compiled.reason}`);
  }
  return compiled;
}

function matches(compiled: Compiled, input: string): boolean {
  return compiled.regex.test(compiled.matchLowercase ? input.toLowerCase() : input);
}

afterEach(() => {
  setLinearRegexEngineAvailabilityForTest(undefined);
});

describe("sensitive word regex: engines", () => {
  test("runtime provides V8's linear regex engine (required for range quantifiers)", () => {
    expect(isLinearRegexEngineAvailable()).toBe(true);
  });

  test.each([
    "赌博违法|博彩平台|六合彩开奖",
    "1[3-9]\\d{9}",
    "\\d{17}[\\dXx]",
    "^ABC$",
    "(?:代开)发票",
    "(a)\\1",
  ])("backtracking-safe pattern %s stays on the fast engine", (pattern) => {
    const compiled = compileOrThrow(pattern);
    expect(compiled.engine).toBe("backtracking");
    expect(compiled.regex.flags).toBe("i");
    expect(compiled.matchLowercase).toBe(false);
  });

  test.each([".*赌博", "赌.{0,5}博", "colou?r", "(?:代开|代办)发票", "\\d{40}", "(a|a)+$"])(
    "pattern %s with choice points runs on the linear engine",
    (pattern) => {
      const compiled = compileOrThrow(pattern);
      expect(compiled.engine).toBe("linear");
      expect(compiled.regex.flags).toBe("l");
      expect(compiled.matchLowercase).toBe(true);
    }
  );
});

describe("foldRegexLiteralCase", () => {
  test.each([
    ["ABC", "abc"],
    ["[A-Z]+", "[a-z]+"],
    ["\\D\\W\\S\\B\\d\\w\\s\\b", "\\D\\W\\S\\B\\d\\w\\s\\b"],
    ["\\n\\t\\r\\v\\f", "\\n\\t\\r\\v\\f"],
    ["\\u0041\\x42", "ab"],
    // hex digits are case-insensitive, so \x2E and \x2e are the same escape
    ["\\u0030\\x2E", "\\u0030\\x2e"],
    ["\\P\\Q", "\\p\\q"],
    ["\\cJ", "\\cj"],
    ["赌博", "赌博"],
  ])("%s -> %s", (input, expected) => {
    expect(foldRegexLiteralCase(input)).toBe(expected);
  });
});

describe("compileSensitiveWordRegex: semantics match the historical i-flag behavior", () => {
  const patterns = [
    "赌博",
    "Hello\\s+World",
    "^ABC$",
    "[A-F]{2}\\d",
    "\\bFoo\\b",
    "x\\u0041y",
    "(?:代开|代办).{0,20}发票",
    "\\D+",
    "^[^A-Z]+$",
    "ABC|def",
    "\\cJ",
    "\\d{17}[\\dXx]",
    "[A-Z]{20}",
    "(?<Word>ab){2,20}",
    "colou?r",
    "a{17,}",
    "(a)\\1",
    "(?<!x)ABC",
  ];
  const inputs = [
    "hello   WORLD",
    "abc",
    "ABC",
    "aB1",
    "Foo bar",
    "foobar",
    "XAY",
    "代开增值税发票",
    `代办${"很".repeat(20)}发票`,
    `代办${"很".repeat(21)}发票`,
    "123",
    "Z",
    "zz",
    "DEF",
    "line1\nline2",
    "11010519491231002X",
    "ABCDEFGHIJKLMNOPQRST",
    "ABCDEFGHIJKLMNOPQRS",
    "ABAB",
    "ab".repeat(20),
    "ab".repeat(21),
    "Color and colour",
    "a".repeat(16),
    "a".repeat(17),
    "AA",
    "xABC",
    "",
  ];

  test.each(patterns)("pattern %s", (pattern) => {
    const compiled = compileOrThrow(pattern);
    const legacy = new RegExp(pattern, "i");
    for (const input of inputs) {
      expect({ input, matched: matches(compiled, input) }).toEqual({
        input,
        matched: legacy.test(input),
      });
    }
  });
});

describe("compileSensitiveWordRegex: rejections", () => {
  test("rejects invalid syntax", () => {
    expect(compileSensitiveWordRegex("(")).toEqual({ ok: false, reason: "invalid_syntax" });
    expect(compileSensitiveWordRegex("[z-a]")).toEqual({ ok: false, reason: "invalid_syntax" });
  });

  test.each([
    ["backreference with a range quantifier", "(a+)\\1"],
    ["lookahead with a range quantifier", "(?=a).*b"],
    ["repetition bound above the limit", ".{0,101}"],
    ["large unbounded minimum", "a{101,}"],
    ["nested repetition beyond the engine limit", "(?:a{0,5}){0,4}"],
  ])("rejects %s", (_label, pattern) => {
    expect(compileSensitiveWordRegex(pattern)).toEqual({
      ok: false,
      reason: "unsupported_syntax",
    });
  });

  test("reports an unavailable engine only for patterns that need it", () => {
    setLinearRegexEngineAvailabilityForTest(false);
    expect(compileSensitiveWordRegex(".*赌博")).toEqual({
      ok: false,
      reason: "engine_unavailable",
    });
    expect(compileSensitiveWordRegex("赌博|博彩").ok).toBe(true);
  });
});

describe("compileSensitiveWordRegex: ReDoS regressions", () => {
  // Under the backtracking engine these took 45 s (quadratic) or grew exponentially.
  const singleLine = "这是一段普通的中文文本，没有违规内容。".repeat(10000);

  test.each([
    [".*赌博", singleLine],
    [".*代开.*发票", singleLine],
    ["(a|a)+$", `${"a".repeat(5000)}!`],
    ["(a+)+$", `${"a".repeat(5000)}!`],
    ["(\\w|\\d)+$", `${"1".repeat(5000)}!`],
    ["\\d+\\d+\\d+$", `${"1".repeat(5000)}!`],
    ["x.{0,100}y", `x${"z".repeat(3000)}`.repeat(30)],
  ])("%s finishes quickly on adversarial input", (pattern, input) => {
    const compiled = compileOrThrow(pattern);
    const start = performance.now();
    expect(matches(compiled, input)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
