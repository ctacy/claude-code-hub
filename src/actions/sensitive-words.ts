"use server";

import { revalidatePath } from "next/cache";
import { emitActionAudit } from "@/lib/audit/emit";
import { getSession } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { sensitiveWordDetector } from "@/lib/sensitive-word-detector";
import {
  compileSensitiveWordRegex,
  type SensitiveWordRegexRejection,
} from "@/lib/sensitive-word-regex";
import * as repo from "@/repository/sensitive-words";
import type { ActionResult, ErrorResult } from "./types";

const MATCH_TYPES = ["contains", "exact", "regex"];

// errorCode 由 REST 层透传，并在 api-client 中映射为 errors 命名空间的翻译 key
const REGEX_REJECTION_ERRORS: Record<
  SensitiveWordRegexRejection,
  { error: string; errorCode: string }
> = {
  invalid_syntax: {
    error: "无效的正则表达式",
    errorCode: "sensitive_word.regex_invalid",
  },
  unsupported_syntax: {
    error:
      "正则表达式无法安全执行：反向引用、前瞻断言不能与 *、+、? 或区间重复等范围量词同时使用，且重复次数不能超过 100",
    errorCode: "sensitive_word.regex_unsupported",
  },
  engine_unavailable: {
    error: "当前运行环境不支持线性时间正则引擎，无法使用含范围量词的正则",
    errorCode: "sensitive_word.regex_engine_unavailable",
  },
};

/**
 * 校验正则敏感词：必须能被安全编译（与检测器运行时使用同一编译路径）
 */
function validateRegexWord(word: string): ErrorResult | null {
  const compiled = compileSensitiveWordRegex(word);
  if (compiled.ok) {
    return null;
  }
  return { ok: false, ...REGEX_REJECTION_ERRORS[compiled.reason] };
}

/**
 * 获取所有敏感词列表
 */
export async function listSensitiveWords(): Promise<repo.SensitiveWord[]> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      logger.warn("[SensitiveWordsAction] Unauthorized access attempt");
      return [];
    }

    return await repo.getAllSensitiveWords();
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to list sensitive words:", error);
    return [];
  }
}

/**
 * 创建敏感词
 */
export async function createSensitiveWordAction(data: {
  word: string;
  matchType: "contains" | "exact" | "regex";
  description?: string;
}): Promise<ActionResult<repo.SensitiveWord>> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return {
        ok: false,
        error: "权限不足",
      };
    }

    // 验证必填字段
    if (!data.word || data.word.trim().length === 0) {
      return {
        ok: false,
        error: "敏感词不能为空",
      };
    }

    // 验证匹配类型
    if (!MATCH_TYPES.includes(data.matchType)) {
      return {
        ok: false,
        error: "无效的匹配类型",
      };
    }

    // 验证正则表达式（如果是 regex 类型）
    if (data.matchType === "regex") {
      const regexError = validateRegexWord(data.word);
      if (regexError) {
        return regexError;
      }
    }

    const result = await repo.createSensitiveWord(data);

    revalidatePath("/settings/sensitive-words");

    logger.info("[SensitiveWordsAction] Created sensitive word", {
      word: data.word,
      matchType: data.matchType,
      userId: session.user.id,
    });

    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.create",
      targetType: "sensitive_word",
      targetId: String(result.id),
      targetName: result.word,
      after: {
        id: result.id,
        word: result.word,
        matchType: result.matchType,
        description: result.description,
        isEnabled: result.isEnabled,
      },
      success: true,
    });

    return {
      ok: true,
      data: result,
    };
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to create sensitive word:", error);
    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.create",
      targetType: "sensitive_word",
      targetName: data.word ?? null,
      success: false,
      errorMessage: "CREATE_FAILED",
    });
    return {
      ok: false,
      error: "创建敏感词失败",
    };
  }
}

/**
 * 更新敏感词
 */
export async function updateSensitiveWordAction(
  id: number,
  updates: Partial<{
    word: string;
    matchType: string;
    description: string;
    isEnabled: boolean;
  }>
): Promise<ActionResult<repo.SensitiveWord>> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return {
        ok: false,
        error: "权限不足",
      };
    }

    if (updates.matchType !== undefined && !MATCH_TYPES.includes(updates.matchType)) {
      return {
        ok: false,
        error: "无效的匹配类型",
      };
    }

    if (updates.word !== undefined && updates.word.trim().length === 0) {
      return {
        ok: false,
        error: "敏感词不能为空",
      };
    }

    // 按更新后的生效值校验正则：只改 word、只把类型改成 regex、或重新启用旧规则，
    // 都可能产生一条新的正则规则，缺省字段从现有记录补齐。
    if (
      updates.word !== undefined ||
      updates.matchType !== undefined ||
      updates.isEnabled === true
    ) {
      let effectiveWord = updates.word;
      let effectiveMatchType = updates.matchType;
      if (effectiveWord === undefined || effectiveMatchType === undefined) {
        const existing = await repo.getSensitiveWordById(id);
        if (!existing) {
          return {
            ok: false,
            error: "敏感词不存在",
          };
        }
        effectiveWord ??= existing.word;
        effectiveMatchType ??= existing.matchType;
      }

      if (effectiveMatchType === "regex") {
        const regexError = validateRegexWord(effectiveWord);
        if (regexError) {
          return regexError;
        }
      }
    }

    const result = await repo.updateSensitiveWord(id, updates);

    if (!result) {
      return {
        ok: false,
        error: "敏感词不存在",
      };
    }

    revalidatePath("/settings/sensitive-words");

    logger.info("[SensitiveWordsAction] Updated sensitive word", {
      id,
      updates,
      userId: session.user.id,
    });

    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.update",
      targetType: "sensitive_word",
      targetId: String(id),
      targetName: result.word,
      after: {
        id: result.id,
        word: result.word,
        matchType: result.matchType,
        description: result.description,
        isEnabled: result.isEnabled,
      },
      success: true,
    });

    return {
      ok: true,
      data: result,
    };
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to update sensitive word:", error);
    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.update",
      targetType: "sensitive_word",
      targetId: String(id),
      success: false,
      errorMessage: "UPDATE_FAILED",
    });
    return {
      ok: false,
      error: "更新敏感词失败",
    };
  }
}

/**
 * 删除敏感词
 */
export async function deleteSensitiveWordAction(id: number): Promise<ActionResult> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return {
        ok: false,
        error: "权限不足",
      };
    }

    const deleted = await repo.deleteSensitiveWord(id);

    if (!deleted) {
      return {
        ok: false,
        error: "敏感词不存在",
      };
    }

    revalidatePath("/settings/sensitive-words");

    logger.info("[SensitiveWordsAction] Deleted sensitive word", {
      id,
      userId: session.user.id,
    });

    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.delete",
      targetType: "sensitive_word",
      targetId: String(id),
      success: true,
    });

    return {
      ok: true,
    };
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to delete sensitive word:", error);
    emitActionAudit({
      category: "sensitive_word",
      action: "sensitive_word.delete",
      targetType: "sensitive_word",
      targetId: String(id),
      success: false,
      errorMessage: "DELETE_FAILED",
    });
    return {
      ok: false,
      error: "删除敏感词失败",
    };
  }
}

/**
 * 手动刷新缓存
 */
export async function refreshCacheAction(): Promise<
  ActionResult<{ stats: ReturnType<typeof sensitiveWordDetector.getStats> }>
> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return {
        ok: false,
        error: "权限不足",
      };
    }

    await sensitiveWordDetector.reload();

    const stats = sensitiveWordDetector.getStats();

    logger.info("[SensitiveWordsAction] Cache refreshed", {
      stats,
      userId: session.user.id,
    });

    return {
      ok: true,
      data: { stats },
    };
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to refresh cache:", error);
    return {
      ok: false,
      error: "刷新缓存失败",
    };
  }
}

/**
 * 获取缓存统计信息
 */
export async function getCacheStats() {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return null;
    }

    return sensitiveWordDetector.getStats();
  } catch (error) {
    logger.error("[SensitiveWordsAction] Failed to get cache stats:", error);
    return null;
  }
}
