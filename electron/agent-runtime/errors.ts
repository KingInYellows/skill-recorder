import type { AgentProviderId } from "./types";

/** Stable categories that UI and diagnostics can handle without parsing messages. */
export type AgentRuntimeErrorCode =
  | "aborted"
  | "authentication_required"
  | "connection_failed"
  | "invalid_configuration"
  | "model_unavailable"
  | "provider_error"
  | "rate_limited"
  | "session_failed"
  | "timeout"
  | "tool_failed";

export interface AgentRuntimeErrorOptions {
  code: AgentRuntimeErrorCode;
  provider: AgentProviderId;
  retryable?: boolean;
}

/**
 * Provider-neutral error containing only a reviewed user-facing message.
 *
 * Raw provider errors are deliberately not retained as `cause`: response bodies,
 * endpoint URLs, authorization values, captured text, and images must not escape
 * through error inspection, logging, IPC serialization, or crash diagnostics.
 */
export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode;
  readonly provider: AgentProviderId;
  readonly retryable: boolean;

  constructor(message: string, options: AgentRuntimeErrorOptions) {
    super(message);
    this.name = "AgentRuntimeError";
    this.code = options.code;
    this.provider = options.provider;
    this.retryable = options.retryable ?? false;
  }
}

export function isAgentRuntimeError(error: unknown): error is AgentRuntimeError {
  return error instanceof AgentRuntimeError;
}

export function isAbortLike(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}
