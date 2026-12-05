import { afterEach, describe, expect, test, vi } from "vitest";
import type { SensitiveWord } from "@/repository/sensitive-words";

const mocks = vi.hoisted(() => ({
  getActiveSensitiveWords: vi.fn(),
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    trace: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock("@/repository/sensitive-words", () => ({
  getActiveSensitiveWords: mocks.getActiveSensitiveWords,
}));

vi.mock("@/lib/event-emitter", () => ({
  eventEmitter: { on: vi.fn(), off: vi.fn() },
}));

vi.mock("@/lib/redis/pubsub", () => ({
  CHANNEL_SENSITIVE_WORDS_UPDATED: "sensitiveWordsUpdated",
  subscribeCacheInvalidation: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));

function regexWord(id: number, word: string): SensitiveWord {
  return {
    id,
    word,
    matchType: "regex",
    description: null,
    isEnabled: true,
    createdAt: new Date("2026-12-05T00:00:00.000Z"),
    updatedAt: new Date("2026-12-05T00:00:00.000Z"),
  };
}

async function loadDetector(words: SensitiveWord[]) {
  mocks.getActiveSensitiveWords.mockResolvedValue(words);
  const { sensitiveWordDetector } = await import("@/lib/sensitive-word-detector");
  await sensitiveWordDetector.reload();
  return sensitiveWordDetector;
}

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  delete (globalThis as Record<string, unknown>).__CCH_SENSITIVE_WORD_DETECTOR__;
});

describe("SensitiveWordCache regex rules (linear engine)", () => {
  test("matches case-insensitively and reports the original casing", async () => {
    const detector = await loadDetector([regexWord(1, "hello\\s+world")]);

    expect(detector.detect("Say HELLO   World now")).toEqual({
      matched: true,
      word: "hello\\s+world",
      matchType: "regex",
      matchedText: "HELLO   World",
    });
    expect(detector.detect("hello there").matched).toBe(false);
  });

  test("keeps backtracking-safe rules on the fast engine, matching case-insensitively", async () => {
    const detector = await loadDetector([regexWord(1, "ABC|def"), regexWord(2, "(a)\\1")]);

    expect(detector.detect("xx DEF yy")).toMatchObject({ matched: true, matchedText: "DEF" });
    expect(detector.detect("say AA")).toMatchObject({ matched: true, matchedText: "AA" });
    expect(detector.getStats().rejectedRegexCount).toBe(0);
  });

  test("skips legacy rules that cannot run safely and reports them in stats", async () => {
    const detector = await loadDetector([regexWord(1, "(a+)\\1"), regexWord(2, "valid")]);

    const stats = detector.getStats();
    expect(stats.regexCount).toBe(1);
    expect(stats.rejectedRegexCount).toBe(1);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      "[SensitiveWordCache] Skipped regex sensitive word",
      expect.objectContaining({ id: 1, reason: "unsupported_syntax" })
    );
    expect(detector.detect("aa").matched).toBe(false);
    expect(detector.detect("VALID input").matched).toBe(true);
  });

  test("does not stall on quadratic patterns with a long single-line input", async () => {
    const detector = await loadDetector([regexWord(1, ".*赌博")]);
    const longLine = "这是一段普通的中文文本，没有违规内容。".repeat(10000);

    const start = performance.now();
    expect(detector.detect(longLine).matched).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);

    expect(detector.detect(`${longLine}赌博`).matched).toBe(true);
  });

  test("falls back to the lowercased match when lowercasing changes the text length", async () => {
    // "X+" has a range quantifier, so it runs on the linear engine against lowercased text.
    const detector = await loadDetector([regexWord(1, "X+")]);
    // "İ".toLowerCase() is two code units, so indexes no longer line up.
    const result = detector.detect("İX");

    expect(result.matched).toBe(true);
    expect(result.matchedText).toBe("x");
  });
});
