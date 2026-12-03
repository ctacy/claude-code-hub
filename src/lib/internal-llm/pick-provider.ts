/**
 * 内部 LLM 调用 — Provider 随机选取
 *
 * 从已启用的 providers 池里随机排序，依次跳过熔断打开、探活失败的候选，
 * 返回第一个可用者。被跳过的候选随结果一并返回（含原因），
 * 调用方据此排除并记录失败归因，不会在下一轮重复探活同一批不可用节点。
 */
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { providers } from "@/drizzle/schema";
import { isCircuitOpen } from "@/lib/circuit-breaker";
import { logger } from "@/lib/logger";

export interface PickedProvider {
  id: number;
  name: string;
  url: string;
  key: string;
  providerType: string;
}

/** 被跳过的候选（不含 key，可安全写入日志与运行结果） */
export interface RejectedProvider {
  id: number;
  name: string;
  providerType: string;
  reason: "circuit_open" | "ping_failed";
}

export interface PickProviderResult {
  provider: PickedProvider | null;
  rejected: RejectedProvider[];
}

/**
 * 随机选取一个可用 provider。
 *
 * @param excludeIds 已失败 provider id，不再选取
 * @param providerTypes 只选匹配类型的 provider（如 ["claude","claude-auth"]）；空/不传则不限制
 * @param groupTag 只选该分组标签的 provider；null/不传则不限制
 * @returns 可用的 provider（全部不可用时为 null），以及本次被跳过的候选
 */
export async function pickInternalLlmProvider(
  excludeIds: number[] = [],
  providerTypes?: string[],
  groupTag?: string | null
): Promise<PickProviderResult> {
  const candidates: PickedProvider[] = await db
    .select({
      id: providers.id,
      name: providers.name,
      url: providers.url,
      key: providers.key,
      providerType: providers.providerType,
    })
    .from(providers)
    .where(
      and(
        sql`${providers.isEnabled} = true`,
        isNull(providers.deletedAt),
        excludeIds.length > 0 ? notInArray(providers.id, excludeIds) : undefined,
        providerTypes && providerTypes.length > 0
          ? sql`${providers.providerType} IN ${providerTypes}`
          : undefined,
        groupTag != null ? eq(providers.groupTag, groupTag) : undefined
      )
    )
    .orderBy(sql`RANDOM()`);

  const rejected: RejectedProvider[] = [];

  if (candidates.length === 0) {
    logger.warn("[InternalLLM] No available providers", { excludeIds, providerTypes, groupTag });
    return { provider: null, rejected };
  }

  for (const candidate of candidates) {
    const ref = { id: candidate.id, name: candidate.name, providerType: candidate.providerType };

    // 与代理主链路一致：熔断打开的 provider 不参与选取（half-open 允许尝试）
    if (await isProviderCircuitOpen(candidate.id)) {
      logger.warn("[InternalLLM] Provider circuit open, skipping", {
        providerId: candidate.id,
        providerName: candidate.name,
      });
      rejected.push({ ...ref, reason: "circuit_open" });
      continue;
    }

    if (await pingProvider(candidate)) {
      return { provider: candidate, rejected };
    }

    logger.warn("[InternalLLM] Provider ping failed, skipping", {
      providerId: candidate.id,
      providerName: candidate.name,
    });
    rejected.push({ ...ref, reason: "ping_failed" });
  }

  logger.error("[InternalLLM] All provider candidates rejected", {
    rejected: rejected.map((r) => ({ id: r.id, reason: r.reason })),
  });
  return { provider: null, rejected };
}

/** 熔断状态读取失败时按"未熔断"处理（Fail Open），不因熔断器异常阻断总结任务 */
async function isProviderCircuitOpen(providerId: number): Promise<boolean> {
  try {
    return await isCircuitOpen(providerId);
  } catch (error) {
    logger.warn("[InternalLLM] Circuit state check failed, treating as closed", {
      providerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * 极简连通性探测：发一个 HEAD 到 provider base url，
 * 只检查是否能建立 TCP 连接 + 收到 HTTP 响应（任何状态码均可）。
 * 避免发真实 LLM 请求（有成本）。
 */
async function pingProvider(provider: { url: string }): Promise<boolean> {
  try {
    const pingUrl = provider.url.endsWith("/")
      ? `${provider.url}v1/models`
      : `${provider.url}/v1/models`;

    const response = await fetch(pingUrl, {
      method: "HEAD",
      signal: AbortSignal.timeout(5000),
    });
    // 任何 HTTP 响应（包括 401/403）都说明服务可达
    return response.status > 0;
  } catch {
    return false;
  }
}
