import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  call: vi.fn(),
}));

vi.mock("@/lib/internal-llm/pick-provider", () => ({
  pickInternalLlmProvider: mocks.pick,
}));

vi.mock("@/lib/internal-llm/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/internal-llm/call")>()),
  callInternalLlmForSummary: mocks.call,
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { InternalLlmResult } from "@/lib/internal-llm/call";
import type { PickedProvider, PickProviderResult } from "@/lib/internal-llm/pick-provider";
import {
  generateSummaryWithFallback,
  resolveSummaryTiers,
  type SummaryTier,
} from "@/lib/internal-llm/summary-fallback";

function provider(id: number, providerType = "claude"): PickedProvider {
  return { id, name: `p${id}`, url: `https://p${id}.example.com`, key: `sk-${id}`, providerType };
}

const LLM_RESULT: InternalLlmResult = {
  data: {
    tags: { debugging: 0, documentation: 0, code_gen: 1, refactor: 0, testing: 0, other: 0 },
    summary: "ok",
  },
  inputTokens: 1,
  outputTokens: 2,
  model: "m",
};

const TIERS: SummaryTier[] = [
  { name: "Claude", groupTag: null, model: null, providerTypes: ["claude"] },
  { name: "Codex", groupTag: null, model: "gpt-x", providerTypes: ["codex"] },
];

/**
 * 按层模拟选取：每层是一串 provider（null 表示被跳过的候选及原因），
 * 依次弹出，模拟 pickInternalLlmProvider 的"排除已失败者"行为。
 */
function scriptPicks(script: Record<string, PickProviderResult[]>) {
  const seenExcluded: number[][] = [];
  mocks.pick.mockImplementation(async (excluded: number[], types?: string[]) => {
    seenExcluded.push([...excluded]);
    const key = types?.[0] ?? "none";
    return script[key]?.shift() ?? { provider: null, rejected: [] };
  });
  return seenExcluded;
}

describe("resolveSummaryTiers", () => {
  it("无启用分组时使用内置 Claude -> Codex 两层及类型过滤", () => {
    const tiers = resolveSummaryTiers([{ name: "x", groupTag: "t", model: null, enabled: false }]);
    expect(tiers).toEqual([
      { name: "Claude", groupTag: null, model: null, providerTypes: ["claude", "claude-auth"] },
      { name: "Codex", groupTag: null, model: null, providerTypes: ["openai-compatible", "codex"] },
    ]);
  });

  it("有启用分组时按分组分层；未填 groupTag 且名为 Claude/Codex 时沿用内置类型过滤", () => {
    const tiers = resolveSummaryTiers([
      { name: "主力", groupTag: "summary", model: "m1", enabled: true },
      { name: "Claude", groupTag: null, model: null, enabled: true },
      { name: "其它", groupTag: null, model: null, enabled: true },
      { name: "停用", groupTag: "off", model: null, enabled: false },
    ]);
    expect(tiers).toEqual([
      { name: "主力", groupTag: "summary", model: "m1", providerTypes: undefined },
      { name: "Claude", groupTag: null, model: null, providerTypes: ["claude", "claude-auth"] },
      { name: "其它", groupTag: null, model: null, providerTypes: undefined },
    ]);
  });
});

describe("generateSummaryWithFallback", () => {
  beforeEach(() => {
    mocks.call.mockResolvedValue({ ok: true, result: LLM_RESULT });
  });

  it("首个 provider 成功时直接返回，失败列表为空，并透传模型与输出上限", async () => {
    scriptPicks({ claude: [{ provider: provider(1), rejected: [] }] });

    const outcome = await generateSummaryWithFallback({
      tiers: TIERS,
      prompt: "P",
      maxOutputTokens: 6000,
    });

    expect(outcome).toMatchObject({ ok: true, tierName: "Claude", failures: [] });
    expect(mocks.call).toHaveBeenCalledWith(provider(1), "P", null, { maxOutputTokens: 6000 });
  });

  it("调用失败则排除该 provider 换下一个，并带 provider 记录失败原因", async () => {
    const seenExcluded = scriptPicks({
      claude: [
        { provider: provider(1), rejected: [] },
        { provider: provider(2), rejected: [] },
      ],
    });
    mocks.call
      .mockResolvedValueOnce({
        ok: false,
        error: { reason: "non_200", status: 403, preview: "quota" },
      })
      .mockResolvedValueOnce({ ok: true, result: LLM_RESULT });

    const outcome = await generateSummaryWithFallback({
      tiers: TIERS,
      prompt: "P",
      maxOutputTokens: 1,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.provider.id).toBe(2);
    expect(outcome.failures).toEqual([
      {
        providerId: 1,
        providerName: "p1",
        providerType: "claude",
        tier: "Claude",
        reason: "non_200 (403): quota",
      },
    ]);
    expect(seenExcluded).toEqual([[], [1]]);
  });

  it("选取阶段被跳过的候选（熔断/探活）计入失败并加入排除名单", async () => {
    const seenExcluded = scriptPicks({
      claude: [
        {
          provider: provider(3),
          rejected: [{ id: 1, name: "p1", providerType: "claude", reason: "circuit_open" }],
        },
      ],
    });
    mocks.call.mockResolvedValueOnce({ ok: false, error: { reason: "fetch_failed", detail: "x" } });

    const outcome = await generateSummaryWithFallback({
      tiers: TIERS,
      prompt: "P",
      maxOutputTokens: 1,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.failures.map((f) => [f.providerId, f.reason])).toEqual([
      [1, "circuit_open"],
      [3, "fetch_failed: x"],
    ]);
    expect(seenExcluded).toEqual([[], [1, 3], []]);
  });

  it("本层耗尽后进入下一层，使用该层的模型；全部失败时按顺序返回所有失败", async () => {
    scriptPicks({
      claude: [
        {
          provider: null,
          rejected: [{ id: 1, name: "p1", providerType: "claude", reason: "ping_failed" }],
        },
      ],
      codex: [{ provider: provider(7, "codex"), rejected: [] }],
    });
    mocks.call.mockResolvedValueOnce({
      ok: false,
      error: { reason: "empty_content", detail: "status=incomplete", preview: "{}" },
    });

    const outcome = await generateSummaryWithFallback({
      tiers: TIERS,
      prompt: "P",
      maxOutputTokens: 1,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.failures).toEqual([
      {
        providerId: 1,
        providerName: "p1",
        providerType: "claude",
        tier: "Claude",
        reason: "ping_failed",
      },
      {
        providerId: 7,
        providerName: "p7",
        providerType: "codex",
        tier: "Codex",
        reason: "empty_content (status=incomplete): {}",
      },
    ]);
    expect(mocks.call).toHaveBeenCalledWith(provider(7, "codex"), "P", "gpt-x", {
      maxOutputTokens: 1,
    });
  });

  it("没有任何候选时返回失败且失败列表为空", async () => {
    scriptPicks({});

    const outcome = await generateSummaryWithFallback({
      tiers: TIERS,
      prompt: "P",
      maxOutputTokens: 1,
    });

    expect(outcome).toEqual({ ok: false, failures: [] });
    expect(mocks.call).not.toHaveBeenCalled();
  });
});
