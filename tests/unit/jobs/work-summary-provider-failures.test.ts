import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[],
  generate: vi.fn(),
  upsertDaily: vi.fn(),
  upsertPeriod: vi.fn(),
}));

vi.mock("@/drizzle/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => mocks.rows }) }),
  },
}));

vi.mock("@/lib/internal-llm/summary-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/internal-llm/summary-fallback")>()),
  generateSummaryWithFallback: mocks.generate,
}));

vi.mock("@/lib/utils/timezone", () => ({
  resolveSystemTimezone: async () => "Asia/Shanghai",
}));

vi.mock("@/repository/system-config", () => ({
  getSystemSettings: async () => ({ dailySummaryPrompt: null }),
}));

vi.mock("@/repository/daily-summary-groups", () => ({
  getDailySummaryGroups: async () => [],
}));

vi.mock("@/repository/daily-work-summary", () => ({
  upsertDailyWorkSummary: mocks.upsertDaily,
}));

vi.mock("@/repository/period-work-summary", () => ({
  upsertPeriodWorkSummary: mocks.upsertPeriod,
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runDailyWorkSummary } from "@/jobs/daily-work-summary";
import { runPeriodWorkSummary } from "@/jobs/period-work-summary";
import type { ProviderAttemptFailure } from "@/lib/internal-llm/provider-failure";

function failure(
  providerId: number,
  reason: string,
  providerType = "claude"
): ProviderAttemptFailure {
  return { providerId, providerName: `p${providerId}`, providerType, tier: "Claude", reason };
}

const QUOTA = failure(3, "non_200 (403): quota");
const EMPTY = failure(5, "empty_content (status=incomplete): {}", "codex");

const SUCCESS = {
  ok: true,
  provider: { id: 8, name: "p8", url: "u", key: "k", providerType: "claude" },
  tierName: "Claude",
  result: {
    data: {
      tags: { debugging: 0, documentation: 0, code_gen: 1, refactor: 0, testing: 0, other: 0 },
      summary: "ok",
    },
    inputTokens: 1,
    outputTokens: 2,
    model: "m",
  },
  failures: [QUOTA],
};

describe("工作总结运行结果的 provider 归因", () => {
  beforeEach(() => {
    mocks.generate.mockImplementation(
      async ({ logContext }: { logContext: { userName: string } }) =>
        logContext.userName === "alice" ? { ok: false, failures: [QUOTA, EMPTY] } : SUCCESS
    );
  });

  it("日报：失败用户的原因带 provider，failedProviders 跨用户聚合（含最终成功用户经历的失败）", async () => {
    mocks.rows = [
      { userName: "alice", requestBody: "q", responseBody: "a" },
      { userName: "bob", requestBody: "q", responseBody: "a" },
    ];

    const result = await runDailyWorkSummary({ dateOverride: "2026-12-01" });

    expect(result).toMatchObject({ dateStr: "2026-12-01", total: 2, ok: 1, failed: 1 });
    expect(result.failedUsers).toEqual([
      {
        userName: "alice",
        reason:
          "[#5 p5 (codex)] empty_content (status=incomplete): {} (tried 2 provider(s), all failed)",
      },
    ]);
    expect(result.failedProviders).toEqual([
      {
        providerId: 3,
        providerName: "p3",
        providerType: "claude",
        failures: 2,
        reason: QUOTA.reason,
      },
      {
        providerId: 5,
        providerName: "p5",
        providerType: "codex",
        failures: 1,
        reason: EMPTY.reason,
      },
    ]);
    // 日报输出上限取下限 4096
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 4096 }));
    expect(mocks.upsertDaily).toHaveBeenCalledTimes(1);
    expect(mocks.upsertDaily).toHaveBeenCalledWith(
      expect.objectContaining({ userName: "bob", providerId: 8, date: "2026-12-01" })
    );
  });

  it("日报：全部成功且无失败时不返回 failedUsers / failedProviders", async () => {
    mocks.generate.mockResolvedValue({ ...SUCCESS, failures: [] });
    mocks.rows = [{ userName: "bob", requestBody: "q", responseBody: "a" }];

    const result = await runDailyWorkSummary({ dateOverride: "2026-12-01" });

    expect(result.failedUsers).toBeUndefined();
    expect(result.failedProviders).toBeUndefined();
  });

  it("周期报：年报按 2000 字放大输出上限，并同样做 provider 归因", async () => {
    const day = {
      requestCount: 3,
      summaryText: "s",
      tagsDebugging: 0,
      tagsDocumentation: 0,
      tagsCodeGen: 1,
      tagsRefactor: 0,
      tagsTesting: 0,
      tagsOther: 0,
    };
    mocks.rows = [
      { ...day, userName: "alice", date: "2026-01-02" },
      { ...day, userName: "bob", date: "2026-01-02" },
    ];

    const result = await runPeriodWorkSummary({ periodType: "year", periodStart: "2026-01-01" });

    expect(result).toMatchObject({ total: 2, ok: 1, failed: 1 });
    expect(result.failedUsers?.[0].reason).toContain("[#5 p5 (codex)]");
    expect(result.failedProviders?.map((p) => [p.providerId, p.failures])).toEqual([
      [3, 2],
      [5, 1],
    ]);
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 8000 }));
    expect(mocks.upsertPeriod).toHaveBeenCalledWith(
      expect.objectContaining({ userName: "bob", providerId: 8, periodType: "year" })
    );
  });

  it("单个用户出现意外异常时记为失败，不影响其他用户", async () => {
    mocks.generate.mockImplementation(
      async ({ logContext }: { logContext: { userName: string } }) => {
        if (logContext.userName === "alice") throw new Error("boom");
        return { ...SUCCESS, failures: [] };
      }
    );
    mocks.rows = [
      { userName: "alice", requestBody: "q", responseBody: "a" },
      { userName: "bob", requestBody: "q", responseBody: "a" },
    ];

    const result = await runDailyWorkSummary({ dateOverride: "2026-12-01" });

    expect(result.failedUsers).toEqual([{ userName: "alice", reason: "unexpected: boom" }]);
    expect(result.ok).toBe(1);
  });
});
