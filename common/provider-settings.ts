import { z } from "zod";

export const AgentProviderIdSchema = z.enum(["copilot", "openai-compatible"]);
export type AgentProviderId = z.infer<typeof AgentProviderIdSchema>;

export const AgentProviderConfigFileSchema = z.object({
  version: z.literal(1),
  provider: AgentProviderIdSchema,
  openaiCompatible: z.object({
    protocol: z.literal("chat-completions"),
    baseUrl: z.string().max(8_192),
    model: z.string().max(512),
    vision: z.boolean(),
  }).strict(),
}).strict();

/** Persisted non-secret configuration. API keys never belong in this file. */
export type AgentProviderConfigFile = z.infer<typeof AgentProviderConfigFileSchema>;

export const DEFAULT_AGENT_PROVIDER_CONFIG: AgentProviderConfigFile = Object.freeze({
  version: 1,
  provider: "copilot",
  openaiCompatible: Object.freeze({
    protocol: "chat-completions",
    baseUrl: "",
    model: "",
    // Custom-provider image transport is explicit opt-in.
    vision: false,
  }),
});

export interface ProviderDestination {
  kind: "copilot-cloud" | "loopback" | "remote-https" | "unavailable";
  label: string;
  /** Sanitized origin only; never a credential, query, fragment, or deployment path. */
  origin?: string;
  framesMayBeSent: boolean;
}

/** Renderer-safe effective settings. Secret values are intentionally absent. */
export interface AgentProviderSettings {
  /** False means configuration is visible/editable but no provider request may run. */
  available: boolean;
  provider: AgentProviderId;
  protocol: "chat-completions";
  baseUrl: string;
  model: string;
  vision: boolean;
  hasApiKey: boolean;
  apiKeySource: "none" | "secure-storage" | "environment";
  secureStorageAvailable: boolean;
  configPath: string;
  configError?: string;
  environmentOverrides: readonly ("provider" | "baseUrl" | "model" | "vision" | "apiKey")[];
  destination: ProviderDestination;
}

/** Untrusted renderer input. It is parsed again in the main process. */
export interface AgentProviderSettingsInput {
  provider: AgentProviderId;
  protocol?: "chat-completions";
  baseUrl: string;
  model: string;
  vision: boolean;
  /** Blank/omitted preserves an existing encrypted key. */
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface AgentProviderSettingsResult {
  ok: boolean;
  settings?: AgentProviderSettings;
  error?: string;
}

export interface AgentProviderTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface AgentProviderRevealResult {
  ok: boolean;
  error?: string;
}
