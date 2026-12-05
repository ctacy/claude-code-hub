import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createSensitiveWord: vi.fn(),
  updateSensitiveWord: vi.fn(),
  getSensitiveWordById: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getSession: mocks.getSession }));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/audit/emit", () => ({ emitActionAudit: vi.fn() }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("@/lib/sensitive-word-detector", () => ({
  sensitiveWordDetector: { reload: vi.fn(async () => {}), getStats: vi.fn(() => ({})) },
}));

vi.mock("@/repository/sensitive-words", () => ({
  createSensitiveWord: mocks.createSensitiveWord,
  updateSensitiveWord: mocks.updateSensitiveWord,
  getSensitiveWordById: mocks.getSensitiveWordById,
  deleteSensitiveWord: vi.fn(),
  getAllSensitiveWords: vi.fn(async () => []),
}));

import { createSensitiveWordAction, updateSensitiveWordAction } from "@/actions/sensitive-words";
import { setLinearRegexEngineAvailabilityForTest } from "@/lib/sensitive-word-regex";

function row(overrides: Partial<{ word: string; matchType: string; isEnabled: boolean }> = {}) {
  return {
    id: 7,
    word: "赌博",
    matchType: "contains",
    description: null,
    isEnabled: true,
    createdAt: new Date("2026-12-05T00:00:00.000Z"),
    updatedAt: new Date("2026-12-05T00:00:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ user: { id: 1, role: "admin" } });
  mocks.createSensitiveWord.mockImplementation(async (data) => row(data));
  mocks.updateSensitiveWord.mockImplementation(async (_id, data) => row(data));
});

afterEach(() => {
  setLinearRegexEngineAvailabilityForTest(undefined);
});

describe("createSensitiveWordAction regex validation", () => {
  test("rejects a backreference combined with a range quantifier", async () => {
    const result = await createSensitiveWordAction({ word: "(a+)\\1", matchType: "regex" });

    expect(result).toMatchObject({ ok: false, errorCode: "sensitive_word.regex_unsupported" });
    expect(mocks.createSensitiveWord).not.toHaveBeenCalled();
  });

  test("rejects invalid syntax with an i18n error code", async () => {
    const result = await createSensitiveWordAction({ word: "(", matchType: "regex" });

    expect(result).toMatchObject({ ok: false, errorCode: "sensitive_word.regex_invalid" });
    expect(mocks.createSensitiveWord).not.toHaveBeenCalled();
  });

  test("accepts patterns that were quadratic under backtracking but are linear now", async () => {
    const result = await createSensitiveWordAction({ word: ".*赌博.*", matchType: "regex" });

    expect(result.ok).toBe(true);
    expect(mocks.createSensitiveWord).toHaveBeenCalledOnce();
  });

  test("refuses regex rules that need the linear engine when it is unavailable", async () => {
    setLinearRegexEngineAvailabilityForTest(false);
    const result = await createSensitiveWordAction({ word: ".*赌博", matchType: "regex" });

    expect(result).toMatchObject({
      ok: false,
      errorCode: "sensitive_word.regex_engine_unavailable",
    });
    expect(mocks.createSensitiveWord).not.toHaveBeenCalled();
  });

  test("does not run regex validation for non-regex rules", async () => {
    const result = await createSensitiveWordAction({ word: "(a+)\\1", matchType: "contains" });

    expect(result.ok).toBe(true);
  });
});

describe("updateSensitiveWordAction validates the effective rule", () => {
  test("changing only the word of an existing regex rule is validated", async () => {
    mocks.getSensitiveWordById.mockResolvedValue(row({ word: "ok", matchType: "regex" }));

    const result = await updateSensitiveWordAction(7, { word: "(a+)\\1" });

    expect(result).toMatchObject({ ok: false, errorCode: "sensitive_word.regex_unsupported" });
    expect(mocks.updateSensitiveWord).not.toHaveBeenCalled();
  });

  test("switching an existing word to regex is validated against the stored word", async () => {
    mocks.getSensitiveWordById.mockResolvedValue(row({ word: "(a+)\\1", matchType: "contains" }));

    const result = await updateSensitiveWordAction(7, { matchType: "regex" });

    expect(result).toMatchObject({ ok: false, errorCode: "sensitive_word.regex_unsupported" });
    expect(mocks.updateSensitiveWord).not.toHaveBeenCalled();
  });

  test("re-enabling a legacy regex rule that cannot run in linear time is rejected", async () => {
    mocks.getSensitiveWordById.mockResolvedValue(
      row({ word: "(a+)\\1", matchType: "regex", isEnabled: false })
    );

    const result = await updateSensitiveWordAction(7, { isEnabled: true });

    expect(result).toMatchObject({ ok: false, errorCode: "sensitive_word.regex_unsupported" });
    expect(mocks.updateSensitiveWord).not.toHaveBeenCalled();
  });

  test("does not read the stored rule when both word and matchType are provided", async () => {
    const result = await updateSensitiveWordAction(7, {
      word: "代开.{0,20}发票",
      matchType: "regex",
    });

    expect(result.ok).toBe(true);
    expect(mocks.getSensitiveWordById).not.toHaveBeenCalled();
    expect(mocks.updateSensitiveWord).toHaveBeenCalledOnce();
  });

  test("description-only updates skip regex validation entirely", async () => {
    const result = await updateSensitiveWordAction(7, { description: "note" });

    expect(result.ok).toBe(true);
    expect(mocks.getSensitiveWordById).not.toHaveBeenCalled();
  });

  test("rejects an unknown match type and an empty word", async () => {
    expect(await updateSensitiveWordAction(7, { matchType: "glob" })).toMatchObject({ ok: false });
    expect(await updateSensitiveWordAction(7, { word: "   " })).toMatchObject({ ok: false });
    expect(mocks.updateSensitiveWord).not.toHaveBeenCalled();
  });

  test("reports a missing rule when a partial update needs the stored values", async () => {
    mocks.getSensitiveWordById.mockResolvedValue(null);

    const result = await updateSensitiveWordAction(7, { word: "x" });

    expect(result).toMatchObject({ ok: false, error: "敏感词不存在" });
  });
});
