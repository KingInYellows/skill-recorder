import { AgentRuntimeError, isAgentRuntimeError } from "./errors";
import type {
  AgentConnectionStatus,
  AgentModelInfo,
  AgentRunOptions,
  AgentRuntime,
  AgentSession,
  AgentSessionOptions,
  AgentTool,
  AgentToolResult,
} from "./types";

const DEFAULT_MAX_TURNS = 16;
const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 8;
const DEFAULT_MAX_REPAIR_ATTEMPTS = 2;
const DEFAULT_CONNECTION_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOOL_RESULT_TEXT_BYTES = 1024 * 1024;
const DEFAULT_MAX_IMAGES_PER_TOOL_RESULT = 8;
const DEFAULT_MAX_IMAGES_PER_RUN = 16;
const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_AGGREGATE_IMAGE_BYTES = 12 * 1024 * 1024;

const HARD_MAX_TURNS = 16;
const HARD_MAX_TOOL_CALLS_PER_TURN = 8;
const HARD_MAX_REPAIR_ATTEMPTS = 2;
const HARD_MAX_CONNECTION_TIMEOUT_MS = 60_000;
const HARD_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const HARD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const HARD_MAX_TOOL_RESULT_TEXT_BYTES = 2 * 1024 * 1024;
const HARD_MAX_IMAGES_PER_TOOL_RESULT = 8;
const HARD_MAX_IMAGES_PER_RUN = 32;
const HARD_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const HARD_MAX_AGGREGATE_IMAGE_BYTES = 24 * 1024 * 1024;

const MAX_TOOL_NAME_CHARS = 64;
const MAX_CUSTOM_TOOLS = 64;
const MAX_TOOL_DESCRIPTION_BYTES = 16 * 1024;
const MAX_BASE_URL_CHARS = 8 * 1024;
const MAX_MODEL_ID_CHARS = 512;
const MAX_API_KEY_CHARS = 8 * 1024;
const MAX_TOOL_CALL_ID_CHARS = 256;
const MAX_SCHEMA_DEPTH = 32;
const MAX_ARGUMENT_DEPTH = 64;
const MAX_ARGUMENT_NODES = 50_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SUPPORTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const CONNECTION_PROBE_TOOL = "skill_recorder_connection_probe";
const CONNECTION_PROBE_NONCE = "synthetic-skill-recorder-probe-v1";
// Public, synthetic 16x16 PNG. It contains no recording or user data and is
// large enough for strict compatible endpoints that reject one-pixel images.
const CONNECTION_PROBE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQ4jWNgGAWjYBSMAgYwAAAEEAABPVV/HQAAAABJRU5ErkJggg==";

export interface OpenAICompatibleRuntimeConfig {
  /** API root such as https://example.com/v1 or http://127.0.0.1:1234/v1. */
  baseUrl: string;
  /** Held only by the runtime. Empty is allowed for loopback services without auth. */
  apiKey?: string;
  /** Exact model identifier; model discovery is not required. */
  model: string;
  /** Reserved for future provider protocols. Only Chat Completions is implemented. */
  protocol?: "chat-completions";
  /** Images are opt-in. */
  supportsVision?: boolean;
  maxTurns?: number;
  maxToolCallsPerTurn?: number;
  maxRepairAttempts?: number;
  connectionTimeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxToolResultTextBytes?: number;
  maxImagesPerToolResult?: number;
  maxImagesPerRun?: number;
  maxImageBytes?: number;
  maxAggregateImageBytes?: number;
}

export type AgentFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

interface NormalizedConfig {
  endpoint: URL;
  apiKey?: string;
  model: string;
  supportsVision: boolean;
  limits: RuntimeLimits;
}

interface RuntimeLimits {
  maxTurns: number;
  maxToolCallsPerTurn: number;
  maxRepairAttempts: number;
  connectionTimeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxToolResultTextBytes: number;
  maxImagesPerToolResult: number;
  maxImagesPerRun: number;
  maxImageBytes: number;
  maxAggregateImageBytes: number;
}

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type ChatUserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatUserContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ActiveRun {
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
  callerSignal?: AbortSignal;
  callerAbort?: () => void;
  reason: "aborted" | "timeout" | null;
}

interface ConvertedToolResult {
  content: string;
  success: boolean;
  images: ChatUserContentPart[];
  imageCount: number;
  imageBytes: number;
}

function runtimeError(
  message: string,
  code: ConstructorParameters<typeof AgentRuntimeError>[1]["code"],
  retryable = false,
): AgentRuntimeError {
  return new AgentRuntimeError(message, {
    code,
    provider: "openai-compatible",
    retryable,
  });
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function requireBoundedInteger(
  name: string,
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0 || selected > hardMaximum) {
    throw runtimeError(
      `${name} must be a positive integer no greater than ${hardMaximum}.`,
      "invalid_configuration",
    );
  }
  return selected;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/** Validate and normalize an endpoint without ever returning credentials. */
export function chatCompletionsUrl(baseUrl: string): URL {
  if (
    typeof baseUrl !== "string" ||
    !baseUrl.trim() ||
    baseUrl.length > MAX_BASE_URL_CHARS ||
    /[\u0000-\u001f\u007f]/.test(baseUrl) ||
    /%0d|%0a/i.test(baseUrl)
  ) {
    throw runtimeError("OpenAI-compatible base URL is invalid.", "invalid_configuration");
  }
  const raw = baseUrl.trim();
  if (raw.includes("?") || raw.includes("#")) {
    throw runtimeError(
      "OpenAI-compatible base URL must not contain a query or fragment.",
      "invalid_configuration",
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw runtimeError("OpenAI-compatible base URL is invalid.", "invalid_configuration");
  }
  if (url.username || url.password) {
    throw runtimeError(
      "OpenAI-compatible base URL must not contain credentials.",
      "invalid_configuration",
    );
  }
  if (url.search || url.hash) {
    throw runtimeError(
      "OpenAI-compatible base URL must not contain a query or fragment.",
      "invalid_configuration",
    );
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw runtimeError(
      "OpenAI-compatible remote endpoints must use HTTPS; HTTP is allowed only on loopback.",
      "invalid_configuration",
    );
  }

  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/chat/completions")) path = `${path}/chat/completions`;
  url.pathname = path.replace(/^\/{2,}/, "/");
  return url;
}

function normalizeModel(value: unknown): string {
  if (typeof value !== "string") {
    throw runtimeError("OpenAI-compatible model is required.", "invalid_configuration");
  }
  const model = value.trim();
  if (!model || model.length > MAX_MODEL_ID_CHARS || /[\u0000-\u001f\u007f]/.test(model)) {
    throw runtimeError("OpenAI-compatible model is invalid.", "invalid_configuration");
  }
  return model;
}

function normalizeApiKey(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (
    typeof value !== "string" ||
    value.length > MAX_API_KEY_CHARS ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw runtimeError("OpenAI-compatible API key is invalid.", "invalid_configuration");
  }
  return value;
}

function normalizeConfig(config: OpenAICompatibleRuntimeConfig): NormalizedConfig {
  if (!config || typeof config !== "object") {
    throw runtimeError("OpenAI-compatible configuration is invalid.", "invalid_configuration");
  }
  if (config.protocol !== undefined && config.protocol !== "chat-completions") {
    throw runtimeError("OpenAI-compatible protocol is not supported.", "invalid_configuration");
  }
  const limits: RuntimeLimits = {
    maxTurns: requireBoundedInteger("maxTurns", config.maxTurns, DEFAULT_MAX_TURNS, HARD_MAX_TURNS),
    maxToolCallsPerTurn: requireBoundedInteger(
      "maxToolCallsPerTurn",
      config.maxToolCallsPerTurn,
      DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      HARD_MAX_TOOL_CALLS_PER_TURN,
    ),
    maxRepairAttempts: requireBoundedInteger(
      "maxRepairAttempts",
      config.maxRepairAttempts,
      DEFAULT_MAX_REPAIR_ATTEMPTS,
      HARD_MAX_REPAIR_ATTEMPTS,
    ),
    connectionTimeoutMs: requireBoundedInteger(
      "connectionTimeoutMs",
      config.connectionTimeoutMs,
      DEFAULT_CONNECTION_TIMEOUT_MS,
      HARD_MAX_CONNECTION_TIMEOUT_MS,
    ),
    maxRequestBytes: requireBoundedInteger(
      "maxRequestBytes",
      config.maxRequestBytes,
      DEFAULT_MAX_REQUEST_BYTES,
      HARD_MAX_REQUEST_BYTES,
    ),
    maxResponseBytes: requireBoundedInteger(
      "maxResponseBytes",
      config.maxResponseBytes,
      DEFAULT_MAX_RESPONSE_BYTES,
      HARD_MAX_RESPONSE_BYTES,
    ),
    maxToolResultTextBytes: requireBoundedInteger(
      "maxToolResultTextBytes",
      config.maxToolResultTextBytes,
      DEFAULT_MAX_TOOL_RESULT_TEXT_BYTES,
      HARD_MAX_TOOL_RESULT_TEXT_BYTES,
    ),
    maxImagesPerToolResult: requireBoundedInteger(
      "maxImagesPerToolResult",
      config.maxImagesPerToolResult,
      DEFAULT_MAX_IMAGES_PER_TOOL_RESULT,
      HARD_MAX_IMAGES_PER_TOOL_RESULT,
    ),
    maxImagesPerRun: requireBoundedInteger(
      "maxImagesPerRun",
      config.maxImagesPerRun,
      DEFAULT_MAX_IMAGES_PER_RUN,
      HARD_MAX_IMAGES_PER_RUN,
    ),
    maxImageBytes: requireBoundedInteger(
      "maxImageBytes",
      config.maxImageBytes,
      DEFAULT_MAX_IMAGE_BYTES,
      HARD_MAX_IMAGE_BYTES,
    ),
    maxAggregateImageBytes: requireBoundedInteger(
      "maxAggregateImageBytes",
      config.maxAggregateImageBytes,
      DEFAULT_MAX_AGGREGATE_IMAGE_BYTES,
      HARD_MAX_AGGREGATE_IMAGE_BYTES,
    ),
  };
  if (limits.maxImageBytes > limits.maxAggregateImageBytes) {
    throw runtimeError(
      "Per-image limit must not exceed the aggregate image limit.",
      "invalid_configuration",
    );
  }
  return {
    endpoint: chatCompletionsUrl(config.baseUrl),
    apiKey: normalizeApiKey(config.apiKey),
    model: normalizeModel(config.model),
    supportsVision: config.supportsVision === true,
    limits,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaTypeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "string": return typeof value === "string";
    default: return false;
  }
}

function equalJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function hasSafeJsonComplexity(root: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    nodes += 1;
    if (nodes > MAX_ARGUMENT_NODES || current.depth > MAX_ARGUMENT_DEPTH) return false;
    if (Array.isArray(current.value)) {
      for (const value of current.value) pending.push({ value, depth: current.depth + 1 });
    } else if (isRecord(current.value)) {
      for (const value of Object.values(current.value)) {
        pending.push({ value, depth: current.depth + 1 });
      }
    }
  }
  return true;
}

/** Deliberately small JSON-Schema evaluator for the repository's function schemas. */
function matchesSchema(value: unknown, schema: unknown, depth = 0): boolean {
  if (!isRecord(schema) || depth > MAX_SCHEMA_DEPTH) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => equalJson(value, entry))) return false;
  if (Object.hasOwn(schema, "const") && !equalJson(value, schema.const)) return false;

  if (Array.isArray(schema.allOf) && !schema.allOf.every((part) => matchesSchema(value, part, depth + 1))) {
    return false;
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((part) => matchesSchema(value, part, depth + 1))) {
    return false;
  }
  if (Array.isArray(schema.oneOf)) {
    if (schema.oneOf.filter((part) => matchesSchema(value, part, depth + 1)).length !== 1) return false;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.every((type) => typeof type === "string")) return false;
    if (!types.some((type) => schemaTypeMatches(value, type as string))) return false;
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern, "u").test(value)) return false;
      } catch {
        return false;
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items !== undefined && !value.every((item) => matchesSchema(item, schema.items, depth + 1))) {
      return false;
    }
  }

  if (isRecord(value)) {
    const required = schema.required;
    if (
      required !== undefined &&
      (!Array.isArray(required) ||
        !required.every((key) => typeof key === "string" && Object.hasOwn(value, key)))
    ) {
      return false;
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        if (!matchesSchema(entry, properties[key], depth + 1)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      } else if (
        isRecord(schema.additionalProperties) &&
        !matchesSchema(entry, schema.additionalProperties, depth + 1)
      ) {
        return false;
      }
    }
  }
  return true;
}

function validateToolSchema(schema: unknown, depth = 0): boolean {
  if (!isRecord(schema) || depth > MAX_SCHEMA_DEPTH) return false;
  const supportedKeywords = new Set([
    "type", "enum", "const", "allOf", "anyOf", "oneOf",
    "properties", "items", "required", "additionalProperties",
    "minLength", "maxLength", "pattern",
    "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
    "minItems", "maxItems",
    "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
  ]);
  if (Object.keys(schema).some((keyword) => !supportedKeywords.has(keyword))) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || !types.every((type) =>
      typeof type === "string" &&
      ["null", "boolean", "object", "array", "number", "integer", "string"].includes(type))) {
      return false;
    }
  }
  if (schema.required !== undefined &&
    (!Array.isArray(schema.required) || !schema.required.every((key) => typeof key === "string"))) {
    return false;
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) return false;
  for (const keyword of [
    "minLength", "maxLength", "minItems", "maxItems",
    "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  ]) {
    if (schema[keyword] !== undefined &&
      (typeof schema[keyword] !== "number" || !Number.isFinite(schema[keyword]))) {
      return false;
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string" || schema.pattern.length > 1_024) return false;
    try {
      new RegExp(schema.pattern, "u");
    } catch {
      return false;
    }
  }
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) return false;
    if (!Object.values(schema.properties).every((part) => validateToolSchema(part, depth + 1))) {
      return false;
    }
  }
  if (schema.items !== undefined && !validateToolSchema(schema.items, depth + 1)) return false;
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean" &&
    !validateToolSchema(schema.additionalProperties, depth + 1)
  ) {
    return false;
  }
  for (const combinator of ["allOf", "anyOf", "oneOf"] as const) {
    if (schema[combinator] !== undefined &&
      (!Array.isArray(schema[combinator]) ||
        (schema[combinator] as unknown[]).length === 0 ||
        !(schema[combinator] as unknown[]).every((part) => validateToolSchema(part, depth + 1)))) {
      return false;
    }
  }
  return true;
}

function cloneAndValidateTools(tools: AgentTool[]): AgentTool[] {
  if (!Array.isArray(tools) || tools.length === 0 || tools.length > MAX_CUSTOM_TOOLS) {
    throw runtimeError("Agent session requires an explicit custom-tool allowlist.", "invalid_configuration");
  }
  if (!tools.some((tool) => tool?.completesRun === true)) {
    throw runtimeError("Agent session requires a submission tool.", "invalid_configuration");
  }
  const names = new Set<string>();
  return tools.map((tool) => {
    if (
      !tool ||
      typeof tool !== "object" ||
      typeof tool.name !== "string" ||
      !TOOL_NAME.test(tool.name) ||
      tool.name.length > MAX_TOOL_NAME_CHARS ||
      typeof tool.description !== "string" ||
      !tool.description ||
      byteLength(tool.description) > MAX_TOOL_DESCRIPTION_BYTES ||
      typeof tool.handler !== "function" ||
      (tool.completesRun !== undefined && typeof tool.completesRun !== "boolean") ||
      !validateToolSchema(tool.parameters) ||
      tool.parameters.type !== "object"
    ) {
      throw runtimeError("Agent tool configuration is invalid.", "invalid_configuration");
    }
    if (names.has(tool.name)) {
      throw runtimeError("Agent tool names must be unique.", "invalid_configuration");
    }
    names.add(tool.name);
    let parameters: Record<string, unknown>;
    try {
      parameters = JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>;
    } catch {
      throw runtimeError("Agent tool configuration is invalid.", "invalid_configuration");
    }
    return { ...tool, parameters };
  });
}

function parseToolCall(raw: unknown): ChatToolCall {
  if (!isRecord(raw) || raw.type !== "function" || !isRecord(raw.function)) {
    throw runtimeError("Provider returned an invalid tool call.", "provider_error");
  }
  const id = raw.id;
  const name = raw.function.name;
  const args = raw.function.arguments;
  if (
    typeof id !== "string" || !id || id.length > MAX_TOOL_CALL_ID_CHARS ||
    typeof name !== "string" || !TOOL_NAME.test(name) ||
    typeof args !== "string"
  ) {
    throw runtimeError("Provider returned an invalid tool call.", "provider_error");
  }
  return { id, type: "function", function: { name, arguments: args } };
}

function parseAssistantMessage(payload: unknown): Extract<ChatMessage, { role: "assistant" }> {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw runtimeError("Provider returned an invalid Chat Completions response.", "provider_error");
  }
  const first = payload.choices[0];
  const message = isRecord(first) ? first.message : undefined;
  if (!isRecord(message) || (message.role !== undefined && message.role !== "assistant")) {
    throw runtimeError("Provider returned no assistant message.", "provider_error");
  }
  const content = message.content;
  if (content !== null && content !== undefined && typeof content !== "string") {
    throw runtimeError("Provider returned unsupported assistant content.", "provider_error");
  }
  let toolCalls: ChatToolCall[] | undefined;
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) {
      throw runtimeError("Provider returned invalid tool calls.", "provider_error");
    }
    if (message.tool_calls.length > HARD_MAX_TOOL_CALLS_PER_TURN) {
      throw runtimeError("Provider requested too many tools in one turn.", "tool_failed");
    }
    toolCalls = message.tool_calls.map(parseToolCall);
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) {
      throw runtimeError("Provider returned duplicate tool-call identifiers.", "provider_error");
    }
  }
  return {
    role: "assistant",
    content: typeof content === "string" ? content : null,
    ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
  };
}

function decodedBase64(data: string, maxBytes: number): Buffer {
  if (!data || data.length > Math.ceil(maxBytes / 3) * 4 + 4 || !BASE64.test(data)) {
    throw runtimeError("A tool returned an invalid or oversized image.", "tool_failed");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength > maxBytes) {
    throw runtimeError("A tool returned an invalid or oversized image.", "tool_failed");
  }
  return bytes;
}

function imageMatchesMime(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === "image/png") {
    return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === "image/gif") {
    const signature = bytes.subarray(0, 6).toString("ascii");
    return signature === "GIF87a" || signature === "GIF89a";
  }
  return (
    mimeType === "image/webp" &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function convertToolResult(
  result: AgentToolResult,
  supportsVision: boolean,
  limits: RuntimeLimits,
): ConvertedToolResult {
  if (typeof result === "string") {
    if (byteLength(result) > limits.maxToolResultTextBytes) {
      throw runtimeError("A tool returned too much text.", "tool_failed");
    }
    return { content: result, success: true, images: [], imageCount: 0, imageBytes: 0 };
  }
  if (!isRecord(result) || typeof result.textResultForLlm !== "string") {
    throw runtimeError("A tool returned an invalid result.", "tool_failed");
  }
  if (byteLength(result.textResultForLlm) > limits.maxToolResultTextBytes) {
    throw runtimeError("A tool returned too much text.", "tool_failed");
  }
  if (
    typeof result.resultType !== "string" ||
    !["success", "failure", "rejected", "denied", "timeout"].includes(result.resultType)
  ) {
    throw runtimeError("A tool returned an invalid result.", "tool_failed");
  }
  const binary = result.binaryResultsForLlm ?? [];
  if (!Array.isArray(binary)) {
    throw runtimeError("A tool returned an invalid image result.", "tool_failed");
  }
  if (binary.length && !supportsVision) {
    throw runtimeError("Images are disabled for the configured model.", "tool_failed");
  }
  if (binary.length > limits.maxImagesPerToolResult) {
    throw runtimeError("A tool returned too many images.", "tool_failed");
  }

  let imageBytes = 0;
  const images: ChatUserContentPart[] = [];
  for (const item of binary) {
    if (
      !isRecord(item) ||
      item.type !== "image" ||
      typeof item.mimeType !== "string" ||
      !SUPPORTED_IMAGE_TYPES.has(item.mimeType) ||
      typeof item.data !== "string"
    ) {
      throw runtimeError("A tool returned an unsupported image.", "tool_failed");
    }
    const bytes = decodedBase64(item.data, limits.maxImageBytes);
    if (!imageMatchesMime(bytes, item.mimeType)) {
      throw runtimeError("A tool returned an image whose content did not match its MIME type.", "tool_failed");
    }
    imageBytes += bytes.byteLength;
    images.push({
      type: "image_url",
      image_url: { url: `data:${item.mimeType};base64,${item.data}` },
    });
  }
  if (imageBytes > limits.maxAggregateImageBytes) {
    throw runtimeError("A tool returned an oversized image payload.", "tool_failed");
  }
  return {
    content: result.textResultForLlm,
    success: result.resultType === "success",
    images,
    imageCount: images.length,
    imageBytes,
  };
}

async function readBoundedJson(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (Number.isFinite(parsed) && parsed > maximumBytes) {
      throw runtimeError("Provider response exceeded the allowed size.", "provider_error");
    }
  }
  if (!response.body) {
    throw runtimeError("Provider returned an empty response.", "provider_error");
  }

  const reader = response.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancelReader, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw runtimeError("Provider response exceeded the allowed size.", "provider_error");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (isAgentRuntimeError(error)) throw error;
    throw runtimeError("Provider response could not be read.", "provider_error", true);
  } finally {
    signal.removeEventListener("abort", cancelReader);
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(merged)) as unknown;
  } catch {
    throw runtimeError("Provider returned invalid JSON.", "provider_error");
  }
}

function mapHttpError(status: number): AgentRuntimeError {
  if (status === 401 || status === 403) {
    return runtimeError("OpenAI-compatible provider authentication failed.", "authentication_required");
  }
  if (status === 404) {
    return runtimeError("The configured OpenAI-compatible model or endpoint is unavailable.", "model_unavailable");
  }
  if (status === 408) {
    return runtimeError("The OpenAI-compatible provider timed out.", "timeout", true);
  }
  if (status === 429) {
    return runtimeError("The OpenAI-compatible provider rate limit was reached.", "rate_limited", true);
  }
  if (status >= 500) {
    return runtimeError("The OpenAI-compatible provider is temporarily unavailable.", "provider_error", true);
  }
  return runtimeError("The OpenAI-compatible provider rejected the request.", "provider_error");
}

function raceWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(runtimeError("OpenAI-compatible request was cancelled.", "aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(runtimeError("OpenAI-compatible request was cancelled.", "aborted"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function fetchAssistant(
  fetcher: AgentFetch,
  endpoint: URL,
  apiKey: string | undefined,
  body: string,
  signal: AbortSignal,
  maxResponseBytes: number,
): Promise<Extract<ChatMessage, { role: "assistant" }>> {
  let response: Response;
  try {
    response = await raceWithSignal(fetcher(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body,
      signal,
    }), signal);
  } catch {
    if (signal.aborted) throw runtimeError("OpenAI-compatible request was cancelled.", "aborted");
    throw runtimeError(
      "Could not connect to the OpenAI-compatible provider.",
      "connection_failed",
      true,
    );
  }
  if (signal.aborted) throw runtimeError("OpenAI-compatible request was cancelled.", "aborted");
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw runtimeError("OpenAI-compatible provider redirects are not allowed.", "connection_failed");
  }
  if (!response.ok) throw mapHttpError(response.status);
  return parseAssistantMessage(
    await raceWithSignal(readBoundedJson(response, maxResponseBytes, signal), signal),
  );
}

function buildRequestBody(
  model: string,
  messages: ChatMessage[],
  tools: AgentTool[],
  toolChoice: "auto" | { type: "function"; function: { name: string } },
  maximumBytes: number,
): string {
  let body: string;
  try {
    body = JSON.stringify({
      model,
      messages,
      tools: tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      })),
      tool_choice: toolChoice,
    });
  } catch {
    throw runtimeError("OpenAI-compatible request could not be encoded.", "invalid_configuration");
  }
  if (byteLength(body) > maximumBytes) {
    throw runtimeError("OpenAI-compatible request exceeded the allowed size.", "session_failed");
  }
  return body;
}

function startOperation(timeoutMs: number, callerSignal?: AbortSignal): ActiveRun {
  const controller = new AbortController();
  const active: ActiveRun = {
    controller,
    reason: null,
    timeout: setTimeout(() => {
      if (!active.reason) active.reason = "timeout";
      controller.abort();
    }, timeoutMs),
    ...(callerSignal ? { callerSignal } : {}),
  };
  if (callerSignal) {
    active.callerAbort = () => {
      if (!active.reason) active.reason = "aborted";
      controller.abort();
    };
    if (callerSignal.aborted) active.callerAbort();
    else callerSignal.addEventListener("abort", active.callerAbort, { once: true });
  }
  return active;
}

function finishOperation(active: ActiveRun): void {
  clearTimeout(active.timeout);
  if (active.callerSignal && active.callerAbort) {
    active.callerSignal.removeEventListener("abort", active.callerAbort);
  }
}

function abortOperation(active: ActiveRun): void {
  if (!active.reason) active.reason = "aborted";
  active.controller.abort();
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw runtimeError("OpenAI-compatible request was cancelled.", "aborted");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(runtimeError("OpenAI-compatible request was cancelled.", "aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        reject(runtimeError("A custom tool failed.", "tool_failed"));
      },
    );
  });
}

class OpenAICompatibleSession implements AgentSession {
  private readonly history: ChatMessage[];
  private readonly toolsByName: Map<string, AgentTool>;
  private active: ActiveRun | null = null;
  private disposed = false;

  constructor(
    private readonly endpoint: URL,
    private readonly apiKey: string | undefined,
    private readonly model: string,
    private readonly tools: AgentTool[],
    private readonly supportsVision: boolean,
    systemInstructions: string,
    private readonly fetcher: AgentFetch,
    private readonly limits: RuntimeLimits,
    private readonly onDispose: () => void,
  ) {
    this.history = [{ role: "system", content: systemInstructions }];
    this.toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  }

  async run(prompt: string, options: AgentRunOptions): Promise<void> {
    if (this.disposed) throw runtimeError("Agent session has been disposed.", "session_failed");
    if (this.active) throw runtimeError("Agent session is already running.", "session_failed");
    if (typeof prompt !== "string") {
      throw runtimeError("Agent prompt is invalid.", "invalid_configuration");
    }
    if (byteLength(prompt) > this.limits.maxRequestBytes) {
      throw runtimeError("OpenAI-compatible request exceeded the allowed size.", "session_failed");
    }
    if (
      !options ||
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw runtimeError("Agent run timeout must be a positive integer.", "invalid_configuration");
    }

    const active = startOperation(options.timeoutMs, options.signal);
    this.active = active;
    const historyCheckpoint = this.history.length;
    this.history.push({ role: "user", content: prompt });
    try {
      active.controller.signal.throwIfAborted();
      await this.runLoop(active);
    } catch (error) {
      if (!this.disposed) this.history.length = historyCheckpoint;
      if (active.controller.signal.aborted) {
        throw runtimeError(
          active.reason === "timeout"
            ? "OpenAI-compatible agent run timed out."
            : "OpenAI-compatible agent run was cancelled.",
          active.reason === "timeout" ? "timeout" : "aborted",
          active.reason === "timeout",
        );
      }
      if (isAgentRuntimeError(error)) throw error;
      throw runtimeError("OpenAI-compatible agent session failed.", "session_failed");
    } finally {
      finishOperation(active);
      if (this.active === active) this.active = null;
    }
  }

  async abort(): Promise<void> {
    if (this.active) abortOperation(this.active);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.active) abortOperation(this.active);
    this.history.length = 0;
    this.onDispose();
  }

  private async runLoop(active: ActiveRun): Promise<void> {
    let repairFailures = 0;
    let imageCount = 0;
    let imageBytes = 0;

    for (let turn = 0; turn < this.limits.maxTurns; turn += 1) {
      active.controller.signal.throwIfAborted();
      const body = buildRequestBody(
        this.model,
        this.history,
        this.tools,
        "auto",
        this.limits.maxRequestBytes,
      );
      const assistant = await fetchAssistant(
        this.fetcher,
        this.endpoint,
        this.apiKey,
        body,
        active.controller.signal,
        this.limits.maxResponseBytes,
      );
      active.controller.signal.throwIfAborted();
      this.history.push(assistant);
      const calls = assistant.tool_calls ?? [];
      if (calls.length === 0) {
        throw runtimeError(
          "Provider stopped without calling a validated submission tool.",
          "session_failed",
        );
      }
      if (calls.length > this.limits.maxToolCallsPerTurn) {
        throw runtimeError("Provider requested too many tools in one turn.", "tool_failed");
      }

      const imageParts: ChatUserContentPart[] = [];
      let completed = false;
      for (const call of calls) {
        active.controller.signal.throwIfAborted();
        if (completed) {
          this.history.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Run already completed; this tool was not executed.",
          });
          continue;
        }

        const tool = this.toolsByName.get(call.function.name);
        if (!tool) {
          throw runtimeError("Provider requested a tool that was not supplied.", "tool_failed");
        }

        let args: unknown;
        try {
          args = JSON.parse(call.function.arguments || "{}") as unknown;
        } catch {
          repairFailures += 1;
          this.assertRepairBudget(repairFailures);
          this.history.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool arguments were not valid JSON. Return corrected JSON arguments.",
          });
          continue;
        }
        if (!hasSafeJsonComplexity(args) || !matchesSchema(args, tool.parameters)) {
          repairFailures += 1;
          this.assertRepairBudget(repairFailures);
          this.history.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Tool arguments did not match the supplied schema. Return corrected arguments.",
          });
          continue;
        }

        let result: AgentToolResult | undefined;
        let handlerFailed = false;
        try {
          result = await awaitWithAbort(
            Promise.resolve(tool.handler(args, {
              provider: "openai-compatible",
              toolName: tool.name,
              toolCallId: call.id,
              signal: active.controller.signal,
            })),
            active.controller.signal,
          );
        } catch (error) {
          if (active.controller.signal.aborted) throw error;
          if (isAgentRuntimeError(error) && error.code !== "tool_failed") throw error;
          handlerFailed = true;
        }
        // Provider transport policy violations in a returned result (image MIME,
        // count/size, or text size) are not repairable model mistakes. Fail
        // closed rather than sending another request that could repeat a side effect.
        const converted: ConvertedToolResult = handlerFailed
          ? {
            content: "Tool execution failed. Correct the arguments before trying again.",
            success: false,
            images: [],
            imageCount: 0,
            imageBytes: 0,
          }
          : convertToolResult(result as AgentToolResult, this.supportsVision, this.limits);

        imageCount += converted.imageCount;
        imageBytes += converted.imageBytes;
        if (
          imageCount > this.limits.maxImagesPerRun ||
          imageBytes > this.limits.maxAggregateImageBytes
        ) {
          throw runtimeError("Tool images exceeded the aggregate run limit.", "tool_failed");
        }
        if (!converted.success) {
          repairFailures += 1;
          this.assertRepairBudget(repairFailures);
        }
        this.history.push({
          role: "tool",
          tool_call_id: call.id,
          content: converted.content,
        });
        if (converted.images.length) {
          imageParts.push(
            { type: "text", text: "Synthetic tool image output for the preceding tool call:" },
            ...converted.images,
          );
        }
        if (converted.success && tool.completesRun) completed = true;
      }

      if (imageParts.length) this.history.push({ role: "user", content: imageParts });
      if (completed) return;
    }
    throw runtimeError("Provider exceeded the model-turn limit.", "session_failed");
  }

  private assertRepairBudget(failures: number): void {
    if (failures > this.limits.maxRepairAttempts) {
      throw runtimeError("Tool calls exceeded the repair-attempt limit.", "tool_failed");
    }
  }
}

/** OpenAI-compatible Chat Completions adapter shared by Analyze and both builders. */
export class OpenAICompatibleRuntime implements AgentRuntime {
  readonly id = "openai-compatible" as const;
  readonly capabilities: { readonly vision: boolean };
  private readonly config: NormalizedConfig;
  private readonly sessions = new Set<OpenAICompatibleSession>();
  private readonly connectionOperations = new Set<ActiveRun>();
  private disposed = false;

  constructor(
    config: OpenAICompatibleRuntimeConfig,
    private readonly fetcher: AgentFetch = globalThis.fetch.bind(globalThis),
  ) {
    this.config = normalizeConfig(config);
    this.capabilities = Object.freeze({ vision: this.config.supportsVision });
  }

  async checkConnection(signal?: AbortSignal): Promise<AgentConnectionStatus> {
    this.assertUsable();
    const active = startOperation(this.config.limits.connectionTimeoutMs, signal);
    this.connectionOperations.add(active);
    try {
      active.controller.signal.throwIfAborted();
      const probeTool: AgentTool = {
        name: CONNECTION_PROBE_TOOL,
        description: "Report that a synthetic Skill Recorder connection probe was received.",
        parameters: {
          type: "object",
          properties: { nonce: { type: "string", const: CONNECTION_PROBE_NONCE } },
          required: ["nonce"],
          additionalProperties: false,
        },
        completesRun: true,
        handler: () => "unused",
      };
      const prompt = "Call the supplied connection-probe tool with its required synthetic nonce.";
      const userContent: string | ChatUserContentPart[] = this.capabilities.vision
        ? [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${CONNECTION_PROBE_PNG}` },
            },
          ]
        : prompt;
      const body = buildRequestBody(
        this.config.model,
        [
          {
            role: "system",
            content: "This is a synthetic connection test. Do not request or infer user data.",
          },
          { role: "user", content: userContent },
        ],
        [probeTool],
        { type: "function", function: { name: CONNECTION_PROBE_TOOL } },
        this.config.limits.maxRequestBytes,
      );
      const assistant = await fetchAssistant(
        this.fetcher,
        this.config.endpoint,
        this.config.apiKey,
        body,
        active.controller.signal,
        this.config.limits.maxResponseBytes,
      );
      const probeCalls = assistant.tool_calls ?? [];
      const expected = probeCalls.length === 1 && probeCalls[0].function.name === CONNECTION_PROBE_TOOL
        ? probeCalls[0]
        : undefined;
      if (!expected) {
        throw runtimeError("Provider did not complete the synthetic function-call probe.", "connection_failed");
      }
      let args: unknown;
      try {
        args = JSON.parse(expected.function.arguments) as unknown;
      } catch {
        throw runtimeError("Provider returned invalid synthetic probe arguments.", "connection_failed");
      }
      if (!matchesSchema(args, probeTool.parameters)) {
        throw runtimeError("Provider returned invalid synthetic probe arguments.", "connection_failed");
      }
      return { connected: true };
    } catch (error) {
      if (active.controller.signal.aborted) {
        throw runtimeError(
          active.reason === "timeout"
            ? "OpenAI-compatible connection test timed out."
            : "OpenAI-compatible connection test was cancelled.",
          active.reason === "timeout" ? "timeout" : "aborted",
          active.reason === "timeout",
        );
      }
      if (isAgentRuntimeError(error)) throw error;
      throw runtimeError("OpenAI-compatible connection test failed.", "connection_failed", true);
    } finally {
      finishOperation(active);
      this.connectionOperations.delete(active);
    }
  }

  async listModels(signal?: AbortSignal): Promise<AgentModelInfo[]> {
    this.assertUsable();
    if (signal?.aborted) {
      throw runtimeError("OpenAI-compatible model listing was cancelled.", "aborted");
    }
    return [{
      id: this.config.model,
      enabled: true,
      supportsVision: this.capabilities.vision,
    }];
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    this.assertUsable();
    if (!options || typeof options.systemInstructions !== "string") {
      throw runtimeError("Agent session instructions are invalid.", "invalid_configuration");
    }
    if (byteLength(options.systemInstructions) > this.config.limits.maxRequestBytes) {
      throw runtimeError("Agent session instructions are too large.", "invalid_configuration");
    }
    const tools = cloneAndValidateTools(options.tools);
    const model = options.model === undefined ? this.config.model : normalizeModel(options.model);
    let session!: OpenAICompatibleSession;
    session = new OpenAICompatibleSession(
      new URL(this.config.endpoint.href),
      this.config.apiKey,
      model,
      tools,
      this.capabilities.vision,
      options.systemInstructions,
      this.fetcher,
      this.config.limits,
      () => this.sessions.delete(session),
    );
    this.sessions.add(session);
    return session;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const active of this.connectionOperations) abortOperation(active);
    await Promise.all([...this.sessions].map((session) => session.dispose()));
    this.sessions.clear();
    this.connectionOperations.clear();
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw runtimeError("Agent runtime has been disposed.", "session_failed");
    }
  }
}
