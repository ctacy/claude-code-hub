import { describe, expect, test } from "vitest";
import { createDlpEngine, maskRequestBody } from "@/lib/dlp";

const engine = createDlpEngine({ hmacKey: new Uint8Array(32).fill(5), scope: "k" });
const SECRET = "Xk9#mQ2$vL";
const LEAK = `DB_PASSWORD=${SECRET}`;
const PLACEHOLDER = /DLP_SECRET_[0-9a-f]{8}/;

function masked(format: Parameters<typeof maskRequestBody>[1], body: Record<string, unknown>) {
  const before = JSON.stringify(body);
  const result = maskRequestBody(engine, format, body);
  // the caller's body is never modified
  expect(JSON.stringify(body)).toBe(before);
  // deterministic: masking twice gives byte-identical output (prompt cache safety)
  expect(JSON.stringify(maskRequestBody(engine, format, body).body)).toBe(
    JSON.stringify(result.body)
  );
  return result;
}

describe("Claude Messages", () => {
  const body = {
    model: "claude-sonnet",
    system: [{ type: "text", text: `rules ${LEAK}`, cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: `read this: ${LEAK}` },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `I saw ${LEAK}`, signature: `sig-${SECRET}` },
          { type: "redacted_thinking", data: `opaque-${SECRET}` },
          { type: "text", text: "Running the query." },
          {
            type: "tool_use",
            id: `toolu_${SECRET}`,
            name: "Bash",
            input: { command: `psql -c 'select 1' # ${LEAK}`, timeout: 120 },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `toolu_${SECRET}`,
            content: [
              { type: "text", text: `.env contents:\n${LEAK}` },
              { type: "image", source: { type: "base64", data: `img-${SECRET}` } },
            ],
          },
          { type: "tool_result", tool_use_id: "toolu_2", content: LEAK },
          { type: "document", source: { type: "text", media_type: "text/plain", data: LEAK } },
        ],
      },
    ],
    metadata: { user_id: `user-${SECRET}` },
  };

  test("masks text, tool input and tool results; leaves signed and binary content alone", () => {
    const { body: out, stats } = masked("claude", body);
    const messages = out.messages as any[];

    expect((out.system as any[])[0].text).toMatch(PLACEHOLDER);
    expect(messages[0].content).toMatch(PLACEHOLDER);
    expect(messages[1].content[3].input.command).toMatch(PLACEHOLDER);
    expect(messages[1].content[3].input.timeout).toBe(120);
    expect(messages[2].content[0].content[0].text).toMatch(PLACEHOLDER);
    expect(messages[2].content[1].content).toMatch(PLACEHOLDER);
    expect(messages[2].content[2].source.data).toMatch(PLACEHOLDER);

    // signed / opaque / identifiers: byte-identical
    expect(messages[1].content[0]).toEqual(body.messages[1].content[0]);
    expect(messages[1].content[1]).toEqual(body.messages[1].content[1]);
    expect(messages[1].content[3].id).toBe(`toolu_${SECRET}`);
    expect(messages[2].content[0].tool_use_id).toBe(`toolu_${SECRET}`);
    expect(messages[2].content[0].content[1]).toEqual(body.messages[2].content[0].content[1]);
    expect(out.metadata).toEqual(body.metadata);
    expect((out.system as any[])[0].cache_control).toEqual({ type: "ephemeral" });

    expect(stats.counts.SECRET).toBe(6);
  });

  test("restoring a masked slot gives back the original text", () => {
    const { body: out, mapping } = masked("claude", body);
    const command = (out.messages as any[])[1].content[3].input.command;
    expect(engine.restore(command, mapping)).toBe(body.messages[1].content[3].input.command);
  });
});

describe("OpenAI Chat Completions", () => {
  test("masks message text and raw tool-call arguments without breaking their JSON", () => {
    const body = {
      model: "gpt",
      messages: [
        { role: "system", content: LEAK },
        {
          role: "user",
          content: [
            { type: "text", text: LEAK },
            { type: "image_url", image_url: { url: `data:${SECRET}` } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${SECRET}`,
              type: "function",
              function: { name: "run", arguments: JSON.stringify({ env: LEAK }) },
            },
          ],
        },
        { role: "tool", tool_call_id: `call_${SECRET}`, content: LEAK },
      ],
    };
    const { body: out } = masked("openai", body);
    const messages = out.messages as any[];

    expect(messages[0].content).toMatch(PLACEHOLDER);
    expect(messages[1].content[0].text).toMatch(PLACEHOLDER);
    expect(messages[1].content[1]).toEqual(body.messages[1].content[1]);
    const args = messages[2].tool_calls[0].function.arguments;
    expect(JSON.parse(args).env).toMatch(PLACEHOLDER);
    expect(messages[2].tool_calls[0].id).toBe(`call_${SECRET}`);
    expect(messages[3].content).toMatch(PLACEHOLDER);
    expect(messages[3].tool_call_id).toBe(`call_${SECRET}`);
  });

  test("image generation prompts", () => {
    const { body: out } = masked("openai", { model: "img", prompt: `a poster saying ${LEAK}` });
    expect(out.prompt).toMatch(PLACEHOLDER);
  });
});

describe("OpenAI Responses", () => {
  test("masks instructions, messages, tool calls and outputs; skips encrypted reasoning", () => {
    const body = {
      model: "gpt-5",
      instructions: LEAK,
      input: [
        { role: "user", content: [{ type: "input_text", text: LEAK }] },
        {
          type: "reasoning",
          id: "rs_1",
          encrypted_content: `enc-${SECRET}`,
          summary: [{ type: "summary_text", text: LEAK }],
        },
        {
          type: "function_call",
          call_id: `call_${SECRET}`,
          name: "shell",
          arguments: JSON.stringify({ cmd: LEAK }),
        },
        { type: "function_call_output", call_id: `call_${SECRET}`, output: LEAK },
        { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: `+${LEAK}` },
        {
          type: "local_shell_call",
          call_id: "c3",
          action: { type: "exec", command: ["bash", "-lc", `echo ${LEAK}`] },
        },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: LEAK }] },
      ],
    };
    const { body: out } = masked("response", body);
    const input = out.input as any[];

    expect(out.instructions).toMatch(PLACEHOLDER);
    expect(input[0].content[0].text).toMatch(PLACEHOLDER);
    expect(input[1]).toEqual(body.input[1]);
    expect(JSON.parse(input[2].arguments).cmd).toMatch(PLACEHOLDER);
    expect(input[2].call_id).toBe(`call_${SECRET}`);
    expect(input[3].output).toMatch(PLACEHOLDER);
    expect(input[4].input).toMatch(PLACEHOLDER);
    expect(input[5].action.command.slice(0, 2)).toEqual(["bash", "-lc"]);
    expect(input[5].action.command[2]).toMatch(PLACEHOLDER);
    expect(input[6].content[0].text).toMatch(PLACEHOLDER);
  });

  test("string input", () => {
    const { body: out } = masked("response", { model: "m", input: LEAK });
    expect(out.input).toMatch(PLACEHOLDER);
  });
});

describe("Gemini", () => {
  const content = {
    contents: [
      {
        role: "user",
        parts: [{ text: LEAK }, { inlineData: { mimeType: "image/png", data: `b64-${SECRET}` } }],
      },
      {
        role: "model",
        parts: [
          { text: `thinking about ${LEAK}`, thought: true },
          { functionCall: { name: "run", args: { cmd: LEAK } }, thoughtSignature: `sig-${SECRET}` },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "run", response: { output: LEAK } } }] },
    ],
    systemInstruction: { parts: [{ text: LEAK }] },
  };

  test("masks text and function payloads; skips thoughts and inline data", () => {
    const { body: out } = masked("gemini", content);
    const contents = out.contents as any[];

    expect(contents[0].parts[0].text).toMatch(PLACEHOLDER);
    expect(contents[0].parts[1]).toEqual(content.contents[0].parts[1]);
    expect(contents[1].parts[0]).toEqual(content.contents[1].parts[0]);
    expect(contents[1].parts[1].functionCall.args.cmd).toMatch(PLACEHOLDER);
    expect(contents[1].parts[1].thoughtSignature).toBe(`sig-${SECRET}`);
    expect(contents[2].parts[0].functionResponse.response.output).toMatch(PLACEHOLDER);
    expect((out.systemInstruction as any).parts[0].text).toMatch(PLACEHOLDER);
  });

  test("gemini-cli wraps the same shape in `request`", () => {
    const { body: out } = masked("gemini-cli", { model: "gemini", request: content });
    expect((out.request as any).contents[0].parts[0].text).toMatch(PLACEHOLDER);
  });
});

describe("cross-slot behaviour", () => {
  test("a value learned in one slot is replaced in every other slot", () => {
    const body = {
      messages: [
        { role: "user", content: "DB_HOST=10.20.30.40" },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t", content: "timeout connecting to 10.20.30.40" },
          ],
        },
      ],
    };
    const { body: out } = masked("claude", body);
    const messages = out.messages as any[];
    const placeholder = (messages[0].content as string).slice("DB_HOST=".length);
    expect(messages[1].content[0].content).toBe(`timeout connecting to ${placeholder}`);
  });

  test("unknown formats or empty bodies are a no-op", () => {
    const { body: out, slotCount } = masked("claude", { model: "x" });
    expect(out).toEqual({ model: "x" });
    expect(slotCount).toBe(0);
  });
});
