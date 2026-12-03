/**
 * 工作总结的分层回退调用 —— 日报与周/月/年报共用。
 *
 * 按 tier 顺序逐层尝试；层内随机选 provider（跳过熔断打开、探活失败者），
 * 调用失败即排除并换下一个；层内耗尽再进入下一层。
 * 每一次失败（含熔断跳过、探活失败）都带 provider 记录下来，供运行结果归因。
 */
import { logger } from "@/lib/logger";
import { callInternalLlmForSummary, formatInternalLlmError, type InternalLlmResult } from "./call";
import { type PickedProvider, pickInternalLlmProvider } from "./pick-provider";
import type { ProviderAttemptFailure } from "./provider-failure";

export interface SummaryTier {
  name: string;
  groupTag: string | null;
  model: string | null;
  /** 仅选取这些类型的 provider；不传则不限制 */
  providerTypes?: string[];
}

/** 无分组配置时的内置两层（及其类型过滤） */
const FALLBACK_PROVIDER_TYPES: Record<string, string[]> = {
  Claude: ["claude", "claude-auth"],
  Codex: ["openai-compatible", "codex"],
};

/**
 * 由总结分组配置得出分层：有启用的分组则按分组（已按 sortOrder 排序），否则用内置 Claude -> Codex。
 * 分组未填 groupTag 时，若分组名恰为 Claude / Codex，沿用内置的类型过滤（保持原有行为）。
 */
export function resolveSummaryTiers(
  groups: Array<{ name: string; groupTag: string | null; model: string | null; enabled: boolean }>
): SummaryTier[] {
  const activeGroups = groups.filter((g) => g.enabled);
  if (activeGroups.length === 0) {
    return Object.entries(FALLBACK_PROVIDER_TYPES).map(([name, providerTypes]) => ({
      name,
      groupTag: null,
      model: null,
      providerTypes,
    }));
  }
  return activeGroups.map((g) => ({
    name: g.name,
    groupTag: g.groupTag,
    model: g.model,
    providerTypes: g.groupTag == null ? FALLBACK_PROVIDER_TYPES[g.name] : undefined,
  }));
}

export type SummaryGenerationOutcome =
  | {
      ok: true;
      provider: PickedProvider;
      tierName: string;
      result: InternalLlmResult;
      /** 成功之前经历的失败（可为空） */
      failures: ProviderAttemptFailure[];
    }
  | { ok: false; failures: ProviderAttemptFailure[] };

export async function generateSummaryWithFallback(params: {
  tiers: SummaryTier[];
  prompt: string;
  maxOutputTokens: number;
  /** 附加到日志的上下文（如 userName / dateStr） */
  logContext?: Record<string, unknown>;
}): Promise<SummaryGenerationOutcome> {
  const { tiers, prompt, maxOutputTokens, logContext } = params;
  const failures: ProviderAttemptFailure[] = [];

  for (const tier of tiers) {
    const excludedIds: number[] = [];

    for (;;) {
      const { provider, rejected } = await pickInternalLlmProvider(
        excludedIds,
        tier.providerTypes,
        tier.groupTag
      );

      for (const r of rejected) {
        excludedIds.push(r.id);
        failures.push({
          providerId: r.id,
          providerName: r.name,
          providerType: r.providerType,
          tier: tier.name,
          reason: r.reason,
        });
      }

      if (!provider) break;

      const result = await callInternalLlmForSummary(provider, prompt, tier.model, {
        maxOutputTokens,
      });
      if (result.ok) {
        return { ok: true, provider, tierName: tier.name, result: result.result, failures };
      }

      const reason = formatInternalLlmError(result.error);
      excludedIds.push(provider.id);
      failures.push({
        providerId: provider.id,
        providerName: provider.name,
        providerType: provider.providerType,
        tier: tier.name,
        reason,
      });
      logger.warn("[InternalLLM] Provider failed, trying next", {
        ...logContext,
        providerId: provider.id,
        providerName: provider.name,
        tier: tier.name,
        reason,
      });
    }
  }

  return { ok: false, failures };
}
