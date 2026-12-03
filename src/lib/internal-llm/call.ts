/**
 * 内部 LLM 调用 — 发起请求并解析 JSON 输出
 *
 * 复用 provider-testing 里的 getTestHeaders / getTestUrl / buildProxyUrl，
 * 不走代理会话链路（无 ProxySession / usage_ledger 耦合）。
 * 期望 LLM 返回 JSON schema 格式的工作总结。
 *
 * 请求/响应格式按 provider 类型区分：
 * - claude / claude-auth：Anthropic Messages
 * - codex：OpenAI Responses API（/v1/responses）
 * - openai-compatible 及其余：OpenAI Chat Completions
 */

import { logger } from "@/lib/logger";
import { getTestHeaders, getTestUrl } from "@/lib/provider-testing/utils/test-prompts";
import type { ProviderType } from "@/types/provider";
import type { PickedProvider } from "./pick-provider";

const INTERNAL_LLM_TIMEOUT_MS = 180_000; // 单次调用最多 180 秒

/**
 * 输出 token 上限的下限。推理模型（如 deepseek 系）会把思考过程计入输出上限，
 * 过小的上限会被思考耗尽而正文为空，因此不低于该值。
 */
export const MIN_SUMMARY_MAX_OUTPUT_TOKENS = 4096;
/** 每个总结目标字数预留的 token 数（中文正文 + JSON 外壳 + 推理余量） */
const OUTPUT_TOKENS_PER_SUMMARY_CHAR = 4;

/** 错误信息截断长度：保证 provider 返回的关键原因不被截掉 */
const ERROR_MESSAGE_MAX_LEN = 300;

export interface WorkSummaryJson {
  tags: {
    debugging: number;
    documentation: number;
    code_gen: number;
    refactor: number;
    testing: number;
    other: number;
  };
  summary: string;
}

export interface InternalLlmResult {
  data: WorkSummaryJson;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export interface InternalLlmError {
  reason: "fetch_failed" | "non_200" | "empty_content" | "parse_failed" | "invalid_structure";
  detail?: string;
  status?: number;
  preview?: string;
}

/** 按总结目标字数推算输出 token 上限（日 500 / 周 1000 / 月 1500 / 年 2000 字） */
export function resolveSummaryMaxOutputTokens(charLimit: number): number {
  return Math.max(
    MIN_SUMMARY_MAX_OUTPUT_TOKENS,
    Math.ceil(charLimit * OUTPUT_TOKENS_PER_SUMMARY_CHAR)
  );
}

export function formatInternalLlmError(error: InternalLlmError): string {
  let message: string;
  switch (error.reason) {
    case "fetch_failed":
      message = `fetch_failed: ${error.detail ?? "unknown"}`;
      break;
    case "non_200":
      message = `non_200 (${error.status}): ${error.preview ?? ""}`;
      break;
    case "empty_content":
      message = error.detail
        ? `empty_content (${error.detail}): ${error.preview ?? ""}`
        : `empty_content: ${error.preview ?? ""}`;
      break;
    case "parse_failed":
      message = `parse_failed: ${error.detail ?? ""} | ${error.preview ?? ""}`;
      break;
    case "invalid_structure":
      message = `invalid_structure: ${error.preview ?? ""}`;
      break;
    default:
      message = `unknown: ${JSON.stringify(error)}`;
  }
  return message.slice(0, ERROR_MESSAGE_MAX_LEN);
}

/**
 * 调用内部 LLM 生成工作总结 JSON。
 * 返回 { ok: true, result } 或 { ok: false, error }。
 */
export async function callInternalLlmForSummary(
  provider: PickedProvider,
  promptText: string,
  modelOverride?: string | null,
  options?: { maxOutputTokens?: number }
): Promise<{ ok: true; result: InternalLlmResult } | { ok: false; error: InternalLlmError }> {
  const providerType = (provider.providerType || "claude") as ProviderType;

  const defaultModel = getDefaultModelForType(providerType);
  const model = modelOverride?.trim() || defaultModel;
  const url = getTestUrl(provider.url, providerType, model);
  const headers = getTestHeaders(providerType, provider.key, provider.url);

  const body = buildSummaryRequestBody(
    providerType,
    model,
    promptText,
    options?.maxOutputTokens ?? MIN_SUMMARY_MAX_OUTPUT_TOKENS
  );

  let responseText: string;
  let status: number;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INTERNAL_LLM_TIMEOUT_MS),
    });
    status = response.status;
    responseText = await response.text();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error("[InternalLLM] fetch failed", { providerId: provider.id, error: detail });
    return { ok: false, error: { reason: "fetch_failed", detail } };
  }

  if (status !== 200) {
    const preview = responseText.slice(0, 200);
    logger.error("[InternalLLM] non-200 response", { providerId: provider.id, status, preview });
    return { ok: false, error: { reason: "non_200", status, preview } };
  }

  return parseSummaryResponse(responseText, provider.id);
}

function getDefaultModelForType(providerType: ProviderType): string {
  switch (providerType) {
    case "claude":
    case "claude-auth":
      return "claude-opus-4-8";
    case "codex":
    case "openai-compatible":
      return "gpt-5.6-sol";
    case "gemini":
    case "gemini-cli":
      return "gemini-2.5-flash";
    default:
      return "claude-opus-4-8";
  }
}

const SUMMARY_SYSTEM_MESSAGE =
  "你是一个工作内容分析师。用户给你一批 AI 请求/响应记录，你需要分析工作类型并输出 JSON。只输出 JSON，不要有任何其他文字。";

export function buildSummaryRequestBody(
  providerType: ProviderType,
  model: string,
  promptText: string,
  maxOutputTokens: number
): Record<string, unknown> {
  if (providerType === "claude" || providerType === "claude-auth") {
    return {
      model,
      max_tokens: maxOutputTokens,
      stream: false,
      thinking: { type: "disabled" },
      system: SUMMARY_SYSTEM_MESSAGE,
      messages: [{ role: "user", content: promptText }],
    };
  }

  if (providerType === "codex") {
    // codex 走 /v1/responses，须按 Responses API 构造（instructions + input + max_output_tokens）
    return {
      model,
      instructions: SUMMARY_SYSTEM_MESSAGE,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: promptText }],
        },
      ],
      max_output_tokens: maxOutputTokens,
      store: false,
      stream: false,
    };
  }

  // openai-compatible / gemini fallback
  return {
    model,
    max_tokens: maxOutputTokens,
    stream: false,
    messages: [
      { role: "system", content: SUMMARY_SYSTEM_MESSAGE },
      { role: "user", content: promptText },
    ],
  };
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null ? (value as JsonRecord) : undefined;
}

/** 收集正文为空时的诊断要素，形如 "finish_reason=length, reasoning_content=present" */
function joinDiagnostics(parts: Array<string | null>): string | undefined {
  const filtered = parts.filter((p): p is string => Boolean(p));
  return filtered.length > 0 ? filtered.join(", ") : undefined;
}

function extractAnthropicContent(parsed: JsonRecord): { text: string; diagnostics?: string } {
  let text = "";
  let thinkingBlocks = 0;
  for (const block of parsed.content as unknown[]) {
    const b = asRecord(block);
    if (!b) continue;
    if (b.type === "text" && typeof b.text === "string") {
      text += b.text;
    } else if (b.type === "thinking" || b.type === "redacted_thinking") {
      thinkingBlocks += 1;
    }
  }
  return {
    text,
    diagnostics: joinDiagnostics([
      typeof parsed.stop_reason === "string" ? `stop_reason=${parsed.stop_reason}` : null,
      thinkingBlocks > 0 ? `thinking_blocks=${thinkingBlocks}` : null,
    ]),
  };
}

function extractChatCompletionContent(parsed: JsonRecord): { text: string; diagnostics?: string } {
  const choice = asRecord((parsed.choices as unknown[])[0]);
  const msg = asRecord(choice?.message);
  let text = "";
  if (typeof msg?.content === "string") {
    text = msg.content;
  } else if (Array.isArray(msg?.content)) {
    // 部分 OpenAI 兼容实现以 content parts 数组返回
    for (const part of msg.content) {
      const p = asRecord(part);
      if (p && typeof p.text === "string") text += p.text;
    }
  }
  const reasoning = msg?.reasoning_content ?? msg?.reasoning;
  const hasReasoning = typeof reasoning === "string" ? reasoning.length > 0 : Boolean(reasoning);
  return {
    text,
    diagnostics: joinDiagnostics([
      typeof choice?.finish_reason === "string" ? `finish_reason=${choice.finish_reason}` : null,
      hasReasoning ? "reasoning_content=present" : null,
    ]),
  };
}

function extractResponsesApiContent(parsed: JsonRecord): { text: string; diagnostics?: string } {
  let text = "";
  let reasoningItems = 0;
  const output = Array.isArray(parsed.output) ? parsed.output : [];
  for (const item of output) {
    const it = asRecord(item);
    if (!it) continue;
    if (it.type === "reasoning") {
      reasoningItems += 1;
      continue;
    }
    if (it.type !== "message" || !Array.isArray(it.content)) continue;
    for (const part of it.content) {
      const p = asRecord(part);
      if (p && (p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
        text += p.text;
      }
    }
  }
  // 部分网关额外提供聚合后的 output_text
  if (!text && typeof parsed.output_text === "string") {
    text = parsed.output_text;
  }
  const incompleteReason = asRecord(parsed.incomplete_details)?.reason;
  return {
    text,
    diagnostics: joinDiagnostics([
      typeof parsed.status === "string" ? `status=${parsed.status}` : null,
      typeof incompleteReason === "string" ? `incomplete_reason=${incompleteReason}` : null,
      reasoningItems > 0 ? `reasoning_items=${reasoningItems}` : null,
    ]),
  };
}

function extractGeminiContent(parsed: JsonRecord): { text: string; diagnostics?: string } {
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const first = asRecord(candidates[0]);
  const parts = asRecord(first?.content)?.parts;
  const firstPart = Array.isArray(parts) ? asRecord(parts[0]) : undefined;
  return {
    text: typeof firstPart?.text === "string" ? firstPart.text : "",
    diagnostics: joinDiagnostics([
      typeof first?.finishReason === "string" ? `finish_reason=${first.finishReason}` : null,
    ]),
  };
}

export function parseSummaryResponse(
  responseText: string,
  providerId: number
): { ok: true; result: InternalLlmResult } | { ok: false; error: InternalLlmError } {
  // 第一步：尝试 JSON.parse；若失败（thinking block signature 含非法 JSON 字符），走 regex fallback
  let parsed: JsonRecord | null = null;
  try {
    parsed = asRecord(JSON.parse(responseText)) ?? null;
  } catch {
    // fall through to regex path
  }

  let contentText = "";
  let diagnostics: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let model = "";

  if (parsed) {
    const usage = parsed.usage as Record<string, number> | undefined;
    inputTokens = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
    outputTokens = usage?.output_tokens ?? usage?.completion_tokens ?? 0;
    model = typeof parsed.model === "string" ? parsed.model : "";

    let extracted: { text: string; diagnostics?: string } | undefined;
    if (Array.isArray(parsed.content)) {
      // Anthropic format（含/不含 type:"message" 包装，过滤掉 thinking blocks）
      extracted = extractAnthropicContent(parsed);
    } else if (Array.isArray(parsed.choices)) {
      // OpenAI Chat Completions format
      extracted = extractChatCompletionContent(parsed);
    } else if (Array.isArray(parsed.output) || typeof parsed.output_text === "string") {
      // OpenAI Responses API format
      extracted = extractResponsesApiContent(parsed);
    } else if (typeof parsed.candidates !== "undefined") {
      // Gemini format (simplified)
      extracted = extractGeminiContent(parsed);
    }
    contentText = extracted?.text ?? "";
    diagnostics = extracted?.diagnostics;
  } else {
    // JSON.parse 失败：thinking block signature 含非法字符，用 regex 提取 text blocks
    logger.warn("[InternalLLM] JSON.parse failed, falling back to regex text extraction", {
      providerId,
      preview: responseText.slice(0, 100),
    });
    const textBlockRe = /\{"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\}/g;
    let m: RegExpExecArray | null;
    while ((m = textBlockRe.exec(responseText)) !== null) {
      try {
        contentText += JSON.parse(`"${m[1]}"`);
      } catch {
        contentText += m[1];
      }
    }
  }

  if (!contentText.trim()) {
    logger.warn("[InternalLLM] empty content in response", { providerId, diagnostics });
    return {
      ok: false,
      error: { reason: "empty_content", detail: diagnostics, preview: responseText.slice(0, 200) },
    };
  }

  try {
    // 解析 JSON（有时 LLM 会在 JSON 前后加 markdown 代码块）
    const jsonMatch =
      contentText.match(/```(?:json)?\s*([\s\S]+?)```/) ?? contentText.match(/(\{[\s\S]+\})/);
    const jsonStr = jsonMatch ? jsonMatch[1] : contentText.trim();

    const data = JSON.parse(jsonStr) as WorkSummaryJson;

    // 基本结构校验
    if (!data.tags || typeof data.tags !== "object" || typeof data.summary !== "string") {
      logger.warn("[InternalLLM] invalid JSON structure", { providerId, data });
      return {
        ok: false,
        error: {
          reason: "invalid_structure",
          preview: JSON.stringify(data).slice(0, 200),
        },
      };
    }

    // 保证 tags 字段都是数字
    const tags = data.tags;
    (["debugging", "documentation", "code_gen", "refactor", "testing", "other"] as const).forEach(
      (k) => {
        if (typeof tags[k] !== "number") tags[k] = 0;
      }
    );

    return { ok: true, result: { data, inputTokens, outputTokens, model } };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error("[InternalLLM] failed to parse LLM response", { providerId, error: detail });
    return {
      ok: false,
      error: {
        reason: "parse_failed",
        detail: joinDiagnostics([detail, diagnostics ?? null]),
        preview: responseText.slice(0, 200),
      },
    };
  }
}
