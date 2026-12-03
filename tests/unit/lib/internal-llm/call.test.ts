import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  buildSummaryRequestBody,
  callInternalLlmForSummary,
  formatInternalLlmError,
  MIN_SUMMARY_MAX_OUTPUT_TOKENS,
  parseSummaryResponse,
  resolveSummaryMaxOutputTokens,
} from "@/lib/internal-llm/call";
import type { PickedProvider } from "@/lib/internal-llm/pick-provider";

const SUMMARY_JSON = {
  tags: { debugging: 1, documentation: 0, code_gen: 2, refactor: 0, testing: 0, other: 0 },
  summary: "该用户当日围绕 1 个项目展开工作",
};
const SUMMARY_TEXT = JSON.stringify(SUMMARY_JSON);

function responsesApiOk(text = SUMMARY_TEXT) {
  return {
    object: "response",
    status: "completed",
    model: "gpt-x",
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  };
}

function provider(partial: Partial<PickedProvider>): PickedProvider {
  return {
    id: 1,
    name: "p",
    url: "https://api.example.com",
    key: "sk-test",
    providerType: "claude",
    ...partial,
  };
}

describe("resolveSummaryMaxOutputTokens", () => {
  it("日/周粒度不低于下限", () => {
    expect(resolveSummaryMaxOutputTokens(500)).toBe(MIN_SUMMARY_MAX_OUTPUT_TOKENS);
    expect(resolveSummaryMaxOutputTokens(1000)).toBe(MIN_SUMMARY_MAX_OUTPUT_TOKENS);
  });

  it("月/年粒度按字数放大", () => {
    expect(resolveSummaryMaxOutputTokens(1500)).toBe(6000);
    expect(resolveSummaryMaxOutputTokens(2000)).toBe(8000);
  });
});

describe("buildSummaryRequestBody", () => {
  it("codex 按 Responses API 构造（instructions + input + max_output_tokens）", () => {
    const body = buildSummaryRequestBody("codex", "gpt-x", "PROMPT", 4096);
    expect(body).toMatchObject({
      model: "gpt-x",
      max_output_tokens: 4096,
      stream: false,
      store: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "PROMPT" }] }],
    });
    expect(typeof body.instructions).toBe("string");
    expect(body).not.toHaveProperty("messages");
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("claude 按 Messages 构造，max_tokens 取传入值", () => {
    const body = buildSummaryRequestBody("claude", "claude-x", "PROMPT", 8000);
    expect(body).toMatchObject({
      model: "claude-x",
      max_tokens: 8000,
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "PROMPT" }],
    });
  });

  it("openai-compatible 按 Chat Completions 构造", () => {
    const body = buildSummaryRequestBody("openai-compatible", "ds", "PROMPT", 6000);
    expect(body).toMatchObject({ model: "ds", max_tokens: 6000 });
    expect(body.messages).toEqual([
      { role: "system", content: expect.any(String) },
      { role: "user", content: "PROMPT" },
    ]);
  });
});

describe("parseSummaryResponse", () => {
  it("解析 Responses API 的 message/output_text，并读取 usage 与 model", () => {
    const r = parseSummaryResponse(JSON.stringify(responsesApiOk()), 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.data).toEqual(SUMMARY_JSON);
    expect(r.result.inputTokens).toBe(10);
    expect(r.result.outputTokens).toBe(20);
    expect(r.result.model).toBe("gpt-x");
  });

  it("Responses API 无 message 时使用顶层 output_text", () => {
    const r = parseSummaryResponse(JSON.stringify({ output: [], output_text: SUMMARY_TEXT }), 1);
    expect(r.ok).toBe(true);
  });

  it("Responses API 未完成时报 empty_content，并带 status / incomplete_reason / reasoning_items", () => {
    const body = {
      background: false,
      completed_at: null,
      error: null,
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "reasoning", summary: [] }],
    };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.reason).toBe("empty_content");
    expect(r.error.detail).toBe(
      "status=incomplete, incomplete_reason=max_output_tokens, reasoning_items=1"
    );
  });

  it("Chat Completions 正文为空时带 finish_reason 与 reasoning_content 诊断", () => {
    const body = {
      object: "chat.completion",
      model: "deepseek-v4-pro",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "", reasoning_content: "思考中" },
          finish_reason: "length",
        },
      ],
    };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.reason).toBe("empty_content");
    expect(r.error.detail).toBe("finish_reason=length, reasoning_content=present");
  });

  it("Chat Completions 正常正文可解析（含 markdown 代码块包裹）", () => {
    const body = {
      choices: [
        { message: { content: `\`\`\`json\n${SUMMARY_TEXT}\n\`\`\`` }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.inputTokens).toBe(3);
    expect(r.result.outputTokens).toBe(4);
  });

  it("Chat Completions 的 content parts 数组也可解析", () => {
    const body = { choices: [{ message: { content: [{ type: "text", text: SUMMARY_TEXT }] } }] };
    expect(parseSummaryResponse(JSON.stringify(body), 1).ok).toBe(true);
  });

  it("JSON 被截断时 parse_failed 的 detail 附带 finish_reason", () => {
    const body = {
      choices: [{ message: { content: '{"tags": {"debugging": 1' }, finish_reason: "length" }],
    };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.reason).toBe("parse_failed");
    expect(r.error.detail).toContain("finish_reason=length");
  });

  it("Anthropic 解析 text block 并忽略 thinking block", () => {
    const body = {
      model: "claude-x",
      content: [
        { type: "thinking", thinking: "..." },
        { type: "text", text: SUMMARY_TEXT },
      ],
      usage: { input_tokens: 5, output_tokens: 6 },
    };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(true);
  });

  it("Anthropic 无正文时带 stop_reason 与 thinking_blocks 诊断", () => {
    const body = { content: [{ type: "thinking", thinking: "..." }], stop_reason: "max_tokens" };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.detail).toBe("stop_reason=max_tokens, thinking_blocks=1");
  });

  it("Gemini 格式可解析", () => {
    const body = {
      candidates: [{ content: { parts: [{ text: SUMMARY_TEXT }] }, finishReason: "STOP" }],
    };
    expect(parseSummaryResponse(JSON.stringify(body), 1).ok).toBe(true);
  });

  it("结构不符时报 invalid_structure", () => {
    const body = { choices: [{ message: { content: '{"foo": 1}' } }] };
    const r = parseSummaryResponse(JSON.stringify(body), 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.reason).toBe("invalid_structure");
  });

  it("非 JSON 响应走 regex 兜底提取 text block", () => {
    const escaped = JSON.stringify(SUMMARY_TEXT);
    const raw = `{"content":[{"type":"text","text":${escaped}}],"signature":"\u0001bad`;
    expect(parseSummaryResponse(raw, 1).ok).toBe(true);
  });
});

describe("formatInternalLlmError", () => {
  it("empty_content 带诊断信息", () => {
    expect(
      formatInternalLlmError({
        reason: "empty_content",
        detail: "finish_reason=length",
        preview: "{}",
      })
    ).toBe("empty_content (finish_reason=length): {}");
  });

  it("empty_content 无诊断时保持原格式", () => {
    expect(formatInternalLlmError({ reason: "empty_content", preview: "{}" })).toBe(
      "empty_content: {}"
    );
  });

  it("各原因均有前缀，且整体截断到 300 字符", () => {
    expect(formatInternalLlmError({ reason: "non_200", status: 403, preview: "quota" })).toBe(
      "non_200 (403): quota"
    );
    expect(formatInternalLlmError({ reason: "fetch_failed" })).toBe("fetch_failed: unknown");
    expect(formatInternalLlmError({ reason: "parse_failed", detail: "d", preview: "p" })).toBe(
      "parse_failed: d | p"
    );
    expect(formatInternalLlmError({ reason: "invalid_structure", preview: "p" })).toBe(
      "invalid_structure: p"
    );
    const long = formatInternalLlmError({
      reason: "non_200",
      status: 500,
      preview: "x".repeat(500),
    });
    expect(long.length).toBe(300);
  });
});

describe("callInternalLlmForSummary", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("codex provider 请求 /v1/responses，按传入上限构造并解析成功", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(responsesApiOk()), { status: 200 }));

    const r = await callInternalLlmForSummary(
      provider({ providerType: "codex" }),
      "PROMPT",
      "gpt-x",
      {
        maxOutputTokens: 6000,
      }
    );

    expect(r.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/v1/responses");
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: "gpt-x",
      max_output_tokens: 6000,
    });
  });

  it("未传上限时使用下限，claude provider 请求 /v1/messages", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ content: [{ type: "text", text: SUMMARY_TEXT }] }), {
        status: 200,
      })
    );

    const r = await callInternalLlmForSummary(provider({}), "PROMPT");

    expect(r.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/v1/messages");
    expect(JSON.parse(init.body as string).max_tokens).toBe(MIN_SUMMARY_MAX_OUTPUT_TOKENS);
  });

  it("非 200 返回 non_200 与预览", async () => {
    fetchMock.mockResolvedValue(new Response('{"code":"INVALID_API_KEY"}', { status: 401 }));

    const r = await callInternalLlmForSummary(provider({}), "PROMPT");

    expect(r).toEqual({
      ok: false,
      error: { reason: "non_200", status: 401, preview: '{"code":"INVALID_API_KEY"}' },
    });
  });

  it("网络异常返回 fetch_failed", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNRESET"));

    const r = await callInternalLlmForSummary(provider({}), "PROMPT");

    expect(r).toEqual({ ok: false, error: { reason: "fetch_failed", detail: "ECONNRESET" } });
  });
});
