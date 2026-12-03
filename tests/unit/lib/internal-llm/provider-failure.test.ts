import { describe, expect, it } from "vitest";
import {
  aggregateFailedProviders,
  describeUserFailure,
  formatFailedProviderLines,
  formatProviderLabel,
  type ProviderAttemptFailure,
} from "@/lib/internal-llm/provider-failure";

function failure(partial: Partial<ProviderAttemptFailure>): ProviderAttemptFailure {
  return {
    providerId: 1,
    providerName: "p1",
    providerType: "claude",
    tier: "Claude",
    reason: "non_200 (403): quota",
    ...partial,
  };
}

describe("formatProviderLabel", () => {
  it("输出 id、名称与类型", () => {
    expect(formatProviderLabel({ providerId: 7, providerName: "cx", providerType: "codex" })).toBe(
      "#7 cx (codex)"
    );
  });
});

describe("describeUserFailure", () => {
  it("给出最后一次失败的 provider 与原因，并统计尝试过的 provider 数（去重）", () => {
    const reason = describeUserFailure([
      failure({ providerId: 1, providerName: "a", reason: "circuit_open" }),
      failure({ providerId: 2, providerName: "b", reason: "ping_failed" }),
      failure({ providerId: 3, providerName: "c", providerType: "codex", reason: "empty_content" }),
    ]);
    expect(reason).toBe("[#3 c (codex)] empty_content (tried 3 provider(s), all failed)");
  });

  it("没有任何候选时说明无可用 provider", () => {
    expect(describeUserFailure([])).toMatch(/^no available provider/);
  });
});

describe("aggregateFailedProviders", () => {
  it("跨用户按 provider 聚合计数，保留首次原因，按失败次数降序", () => {
    const result = aggregateFailedProviders([
      [
        failure({ providerId: 1, providerName: "a", reason: "first-a" }),
        failure({ providerId: 2, providerName: "b", reason: "first-b" }),
      ],
      [failure({ providerId: 2, providerName: "b", reason: "second-b" })],
      [],
    ]);
    expect(result).toEqual([
      { providerId: 2, providerName: "b", providerType: "claude", failures: 2, reason: "first-b" },
      { providerId: 1, providerName: "a", providerType: "claude", failures: 1, reason: "first-a" },
    ]);
  });

  it("失败次数相同时按 providerId 升序", () => {
    const result = aggregateFailedProviders([
      [failure({ providerId: 9 }), failure({ providerId: 4 })],
    ]);
    expect(result.map((p) => p.providerId)).toEqual([4, 9]);
  });

  it("无失败时返回空数组", () => {
    expect(aggregateFailedProviders([[], []])).toEqual([]);
  });
});

describe("formatFailedProviderLines", () => {
  it("逐行渲染 provider、次数与原因", () => {
    expect(
      formatFailedProviderLines([
        { providerId: 2, providerName: "b", providerType: "codex", failures: 19, reason: "x" },
      ])
    ).toEqual(["#2 b (codex) x19: x"]);
  });

  it("空或缺省时返回空数组", () => {
    expect(formatFailedProviderLines(undefined)).toEqual([]);
    expect(formatFailedProviderLines([])).toEqual([]);
  });
});
