/**
 * 内部 LLM（工作总结）调用的失败归因。
 *
 * 纯类型与纯函数，无任何服务端依赖：job 侧用它记录/聚合失败，
 * portal 客户端组件用它渲染「哪个 provider 出了问题」。
 */

/** 单次 provider 尝试的失败记录（调用失败、熔断跳过、探活失败均计入） */
export interface ProviderAttemptFailure {
  providerId: number;
  providerName: string;
  providerType: string;
  /** 所属分层（总结分组名，或内置的 Claude / Codex） */
  tier: string;
  reason: string;
}

/** 一次运行内按 provider 聚合的失败情况（跨用户累计） */
export interface FailedProviderSummary {
  providerId: number;
  providerName: string;
  providerType: string;
  /** 本次运行内该 provider 的失败次数 */
  failures: number;
  /** 首次失败的原因 */
  reason: string;
}

export function formatProviderLabel(p: {
  providerId: number;
  providerName: string;
  providerType: string;
}): string {
  return `#${p.providerId} ${p.providerName} (${p.providerType})`;
}

/**
 * 用户级失败原因：给出最后一次失败及其 provider，并注明共尝试了几个 provider。
 * 完整的逐 provider 明细见运行结果里的 failedProviders 聚合。
 */
export function describeUserFailure(failures: ProviderAttemptFailure[]): string {
  const last = failures.at(-1);
  if (!last) {
    return "no available provider: no enabled provider matched any summary tier";
  }
  const providerCount = new Set(failures.map((f) => f.providerId)).size;
  return `[${formatProviderLabel(last)}] ${last.reason} (tried ${providerCount} provider(s), all failed)`;
}

/** 把所有用户的尝试失败按 provider 聚合，失败次数降序 */
export function aggregateFailedProviders(
  failureLists: ProviderAttemptFailure[][]
): FailedProviderSummary[] {
  const byProvider = new Map<number, FailedProviderSummary>();
  for (const failures of failureLists) {
    for (const f of failures) {
      const existing = byProvider.get(f.providerId);
      if (existing) {
        existing.failures += 1;
      } else {
        byProvider.set(f.providerId, {
          providerId: f.providerId,
          providerName: f.providerName,
          providerType: f.providerType,
          failures: 1,
          reason: f.reason,
        });
      }
    }
  }
  return Array.from(byProvider.values()).sort(
    (a, b) => b.failures - a.failures || a.providerId - b.providerId
  );
}

/** 渲染为逐行文本（不含标题），供 portal 结果提示使用 */
export function formatFailedProviderLines(list: FailedProviderSummary[] | undefined): string[] {
  if (!list || list.length === 0) return [];
  return list.map((p) => `${formatProviderLabel(p)} x${p.failures}: ${p.reason}`);
}
