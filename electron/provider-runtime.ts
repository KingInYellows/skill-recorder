import { CopilotAgentRuntime } from "./agent-runtime/copilot-runtime";
import {
  OpenAICompatibleRuntime,
  type OpenAICompatibleRuntimeConfig,
} from "./agent-runtime/openai-compatible-runtime";
import type {
  AgentConnectionStatus,
  AgentModelInfo,
  AgentRuntime,
  AgentSession,
  AgentSessionOptions,
} from "./agent-runtime/types";
import { AgentRuntimeError } from "./agent-runtime/errors";

export const AGENT_PROVIDER_ENV = Object.freeze({
  provider: "SKILL_RECORDER_AGENT_PROVIDER",
  baseUrl: "SKILL_RECORDER_OPENAI_BASE_URL",
  apiKey: "SKILL_RECORDER_OPENAI_API_KEY",
  model: "SKILL_RECORDER_MODEL",
  vision: "SKILL_RECORDER_OPENAI_VISION",
  configFile: "SKILL_RECORDER_CONFIG_FILE",
});

export type AgentRuntimeConfiguration =
  | { provider: "copilot"; model?: string }
  | ({ provider: "openai-compatible" } & OpenAICompatibleRuntimeConfig);

/** Fail-closed startup runtime used when explicit configuration cannot be trusted. */
export function createUnavailableAgentRuntime(
  provider: "copilot" | "openai-compatible",
): AgentRuntime {
  const unavailable = () => new AgentRuntimeError(
    "Provider configuration must be repaired in Provider settings before analysis can run.",
    { code: "invalid_configuration", provider },
  );
  return {
    id: provider,
    capabilities: Object.freeze({ vision: false }),
    checkConnection: async () => { throw unavailable(); },
    listModels: async () => [],
    createSession: async () => { throw unavailable(); },
    dispose: async () => undefined,
  };
}

/** Bind an optional default model without leaking provider details into workflows. */
class DefaultModelRuntime implements AgentRuntime {
  readonly id;
  readonly capabilities;

  constructor(
    private readonly inner: AgentRuntime,
    private readonly model: string,
  ) {
    this.id = inner.id;
    this.capabilities = inner.capabilities;
  }

  checkConnection(signal?: AbortSignal): Promise<AgentConnectionStatus> {
    return this.inner.checkConnection(signal);
  }

  listModels(signal?: AbortSignal): Promise<AgentModelInfo[]> {
    return this.inner.listModels?.(signal) ?? Promise.resolve([]);
  }

  createSession(options: AgentSessionOptions): Promise<AgentSession> {
    return this.inner.createSession({ ...options, model: options.model ?? this.model });
  }

  dispose(): Promise<void> {
    return this.inner.dispose();
  }
}

/** The sole production composition point that chooses a provider adapter. */
export function createAgentRuntime(
  config: AgentRuntimeConfiguration,
  label = "SkillRecorder",
): AgentRuntime {
  if (config.provider === "copilot") {
    const runtime = new CopilotAgentRuntime(label);
    return config.model ? new DefaultModelRuntime(runtime, config.model) : runtime;
  }
  return new OpenAICompatibleRuntime({
    baseUrl: config.baseUrl,
    model: config.model,
    protocol: config.protocol ?? "chat-completions",
    supportsVision: config.supportsVision ?? false,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  });
}
