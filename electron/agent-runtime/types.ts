/** Provider-neutral JSON Schema accepted by every agent runtime. */
export type AgentJsonSchema = Record<string, unknown>;

export type AgentProviderId = "copilot" | "openai-compatible";

export type AgentToolResultType =
  | "success"
  | "failure"
  | "rejected"
  | "denied"
  | "timeout";

export interface AgentToolBinaryResult {
  /** Unprefixed base64 data. Providers must never include it in errors or logs. */
  data: string;
  mimeType: string;
  type: "image" | "resource";
  description?: string;
}

export interface AgentToolResultObject {
  textResultForLlm: string;
  binaryResultsForLlm?: AgentToolBinaryResult[];
  resultType: AgentToolResultType;
  /** Model-facing, already-sanitized repair guidance. */
  error?: string;
}

export type AgentToolResult = string | AgentToolResultObject;

/** Cancellation and correlation metadata supplied to each custom-tool handler. */
export interface AgentToolExecutionContext {
  readonly provider: AgentProviderId;
  readonly toolName: string;
  readonly toolCallId: string;
  /** Aborted on user cancellation, deadline expiry, or session/runtime disposal. */
  readonly signal: AbortSignal;
}

/** A custom tool exposed to exactly one model workflow. */
export interface AgentTool {
  name: string;
  description: string;
  /** The exact function schema sent to the provider and enforced before dispatch. */
  parameters: AgentJsonSchema;
  /** A successful, validated call is the only normal completion boundary. */
  completesRun?: boolean;
  handler(
    input: unknown,
    context: AgentToolExecutionContext,
  ): AgentToolResult | Promise<AgentToolResult>;
}

export interface AgentRuntimeCapabilities {
  /** Whether inline image results can be transported to this provider/model. */
  vision: boolean;
}

export interface AgentConnectionStatus {
  connected: true;
  login?: string;
}

export interface AgentModelInfo {
  id: string;
  enabled: boolean;
  supportsVision: boolean;
}

export interface AgentSessionOptions {
  systemInstructions: string;
  tools: AgentTool[];
  workingDirectory?: string;
  model?: string;
}

export interface AgentRunOptions {
  /** Total wall-clock deadline for the whole model/tool loop. */
  timeoutMs: number;
  /** Optional caller cancellation in addition to the total deadline. */
  signal?: AbortSignal;
}

/** One provider-owned, stateful conversation. */
export interface AgentSession {
  run(prompt: string, options: AgentRunOptions): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

/** The only provider surface business workflows are allowed to depend on. */
export interface AgentRuntime {
  readonly id: AgentProviderId;
  readonly capabilities: AgentRuntimeCapabilities;
  checkConnection(signal?: AbortSignal): Promise<AgentConnectionStatus>;
  listModels?(signal?: AbortSignal): Promise<AgentModelInfo[]>;
  createSession(options: AgentSessionOptions): Promise<AgentSession>;
  dispose(): Promise<void>;
}
