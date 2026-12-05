/**
 * Structure-aware request walkers (docs/security/outbound-dlp.md section 5).
 *
 * Only fields that carry user, tool or model text are masked. Everything the
 * upstream validates byte-for-byte or that cannot be masked is left alone:
 * thinking / redacted_thinking blocks and their signatures, encrypted reasoning,
 * tool call ids, model, metadata, cache_control, base64 media, tool definitions.
 * Unknown block types are skipped rather than guessed at.
 */
import type { DlpEngine } from "./engine";
import type { DlpMapping, DlpMaskStats, DlpRequestFormat } from "./types";

export interface TextSlot {
  get(): string;
  set(value: string): void;
}

type JsonRecord = Record<string, unknown>;

/** Deep tool arguments are walked to this depth at most. */
const MAX_JSON_DEPTH = 64;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addSlot(slots: TextSlot[], container: JsonRecord | unknown[], key: string | number): void {
  const record = container as Record<string | number, unknown>;
  if (typeof record[key] !== "string") return;
  slots.push({
    get: () => record[key] as string,
    set: (value) => {
      record[key] = value;
    },
  });
}

/** Every string leaf of model-produced JSON (tool_use input, functionCall args). */
function addJsonStrings(slots: TextSlot[], value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      if (typeof item === "string") addSlot(slots, value, index);
      else addJsonStrings(slots, item, depth + 1);
    });
  } else if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      if (typeof value[key] === "string") addSlot(slots, value, key);
      else addJsonStrings(slots, value[key], depth + 1);
    }
  }
}

// ---------------------------------------------------------------------------
// Claude Messages
// ---------------------------------------------------------------------------

function addClaudeBlock(slots: TextSlot[], block: unknown): void {
  if (!isRecord(block)) return;
  switch (block.type) {
    case "text":
      addSlot(slots, block, "text");
      break;
    case "tool_use":
    case "server_tool_use":
      addJsonStrings(slots, block.input);
      break;
    case "tool_result":
      if (typeof block.content === "string") addSlot(slots, block, "content");
      else if (Array.isArray(block.content)) {
        for (const inner of block.content) addClaudeBlock(slots, inner);
      }
      break;
    case "document":
      if (isRecord(block.source)) {
        if (block.source.type === "text") addSlot(slots, block.source, "data");
        else if (block.source.type === "content" && Array.isArray(block.source.content)) {
          for (const inner of block.source.content) addClaudeBlock(slots, inner);
        }
      }
      break;
    case "search_result":
      if (Array.isArray(block.content)) {
        for (const inner of block.content) addClaudeBlock(slots, inner);
      }
      break;
    default:
      // thinking, redacted_thinking (signed), image, server tool results, unknown types
      break;
  }
}

function addClaudeSlots(slots: TextSlot[], body: JsonRecord): void {
  if (typeof body.system === "string") addSlot(slots, body, "system");
  else if (Array.isArray(body.system)) {
    for (const block of body.system) addClaudeBlock(slots, block);
  }
  if (!Array.isArray(body.messages)) return;
  for (const message of body.messages) {
    if (!isRecord(message)) continue;
    if (typeof message.content === "string") addSlot(slots, message, "content");
    else if (Array.isArray(message.content)) {
      for (const block of message.content) addClaudeBlock(slots, block);
    }
  }
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions (also covers image generation prompts)
// ---------------------------------------------------------------------------

function addOpenAIChatSlots(slots: TextSlot[], body: JsonRecord): void {
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isRecord(message)) continue;
      if (typeof message.content === "string") addSlot(slots, message, "content");
      else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (isRecord(part) && part.type === "text") addSlot(slots, part, "text");
        }
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (isRecord(call) && isRecord(call.function)) addSlot(slots, call.function, "arguments");
        }
      }
      if (isRecord(message.function_call)) addSlot(slots, message.function_call, "arguments");
    }
  }
  if (typeof body.prompt === "string") addSlot(slots, body, "prompt");
  else if (Array.isArray(body.prompt)) {
    body.prompt.forEach((_, index) => addSlot(slots, body.prompt as unknown[], index));
  }
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

const RESPONSES_TEXT_PARTS = new Set(["input_text", "output_text", "text"]);

function addResponsesContent(slots: TextSlot[], container: JsonRecord, key: string): void {
  const content = container[key];
  if (typeof content === "string") addSlot(slots, container, key);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (isRecord(part) && RESPONSES_TEXT_PARTS.has(part.type as string))
        addSlot(slots, part, "text");
    }
  }
}

function addResponsesItem(slots: TextSlot[], item: JsonRecord): void {
  switch (item.type) {
    case undefined:
    case "message":
      addResponsesContent(slots, item, "content");
      break;
    case "function_call":
      addSlot(slots, item, "arguments");
      break;
    case "function_call_output":
    case "custom_tool_call_output":
      addResponsesContent(slots, item, "output");
      break;
    case "custom_tool_call":
      addSlot(slots, item, "input");
      break;
    case "local_shell_call":
      if (isRecord(item.action) && Array.isArray(item.action.command)) {
        const command = item.action.command;
        command.forEach((_, index) => addSlot(slots, command, index));
      }
      break;
    case "local_shell_call_output":
      addSlot(slots, item, "output");
      break;
    default:
      // reasoning (encrypted), compaction, item_reference, hosted tool calls, unknown
      break;
  }
}

function addResponsesSlots(slots: TextSlot[], body: JsonRecord): void {
  if (typeof body.instructions === "string") addSlot(slots, body, "instructions");
  if (typeof body.input === "string") addSlot(slots, body, "input");
  else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (isRecord(item)) addResponsesItem(slots, item);
    }
  }
}

// ---------------------------------------------------------------------------
// Gemini (generateContent; gemini-cli wraps the same shape in `request`)
// ---------------------------------------------------------------------------

function addGeminiPart(slots: TextSlot[], part: unknown): void {
  if (!isRecord(part) || part.thought === true) return;
  addSlot(slots, part, "text");
  const call = part.functionCall ?? part.function_call;
  if (isRecord(call)) addJsonStrings(slots, call.args);
  const response = part.functionResponse ?? part.function_response;
  if (isRecord(response)) addJsonStrings(slots, response.response);
}

function addGeminiContent(slots: TextSlot[], content: unknown): void {
  if (isRecord(content) && Array.isArray(content.parts)) {
    for (const part of content.parts) addGeminiPart(slots, part);
  }
}

function addGeminiSlots(slots: TextSlot[], body: JsonRecord, depth = 0): void {
  if (Array.isArray(body.contents)) {
    for (const content of body.contents) addGeminiContent(slots, content);
  }
  addGeminiContent(slots, body.systemInstruction ?? body.system_instruction);
  if (depth === 0 && isRecord(body.request)) addGeminiSlots(slots, body.request, 1);
}

// ---------------------------------------------------------------------------

export function collectRequestSlots(format: DlpRequestFormat, body: JsonRecord): TextSlot[] {
  const slots: TextSlot[] = [];
  switch (format) {
    case "claude":
      addClaudeSlots(slots, body);
      break;
    case "openai":
      addOpenAIChatSlots(slots, body);
      break;
    case "response":
      addResponsesSlots(slots, body);
      break;
    case "gemini":
    case "gemini-cli":
      addGeminiSlots(slots, body);
      break;
  }
  return slots;
}

export interface DlpMaskRequestResult {
  /** A masked deep copy; the input body is never modified. */
  body: JsonRecord;
  mapping: DlpMapping;
  stats: DlpMaskStats;
  slotCount: number;
}

export function maskRequestBody(
  engine: DlpEngine,
  format: DlpRequestFormat,
  body: JsonRecord
): DlpMaskRequestResult {
  const copy = structuredClone(body);
  const slots = collectRequestSlots(format, copy);
  const result = engine.maskSegments(slots.map((slot) => slot.get()));
  slots.forEach((slot, index) => {
    const masked = result.segments[index];
    if (masked !== slot.get()) slot.set(masked);
  });
  return { body: copy, mapping: result.mapping, stats: result.stats, slotCount: slots.length };
}
