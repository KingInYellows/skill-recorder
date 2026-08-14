import { homedir } from "node:os";
import path from "node:path";

import {
  CopilotClient,
  RuntimeConnection,
  type CopilotClientOptions,
  type GetAuthStatusResponse,
  type ModelInfo,
  type SessionConfig,
  type Tool,
  type ToolInvocation,
} from "@github/copilot-sdk";
import { fromJSONSchema, type ZodType } from "zod";

import { COPILOT_SIGNED_OUT_ERROR } from "../../common/ipc";
import { resolveCopilotCliPath } from "../copilot-cli-path";
import { createLogger } from "../logger";
import { installCopilotStderrFilter } from "./copilot-stderr-filter";
import { AgentRuntimeError, isAbortLike, isAgentRuntimeError } from "./errors";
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

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_CREATE_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_CUSTOM_TOOLS = 64;
const MAX_TOOL_DESCRIPTION_BYTES = 16 * 1024;
const MAX_TOOL_SCHEMA_BYTES = 256 * 1024;
const PROVIDER = "copilot" as const;

const OPERATION_ABORTED = Symbol("operation-aborted");
const OPERATION_TIMED_OUT = Symbol("operation-timed-out");

interface CopilotSessionPort {
  sendAndWait(prompt: string, timeout?: number): Promise<unknown>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

/** Minimal SDK client surface used by the adapter, kept injectable for unit tests. */
export interface CopilotClientPort {
  start(): Promise<void>;
  stop(): Promise<unknown>;
  forceStop?(): Promise<void>;
  getAuthStatus(): Promise<GetAuthStatusResponse>;
  listModels(): Promise<ModelInfo[]>;
  createSession(config: SessionConfig): Promise<CopilotSessionPort>;
}

export type CopilotClientFactory = () => CopilotClientPort;

export interface CopilotRuntimeTimeouts {
  /** Primarily injectable so timeout behavior can be tested without waiting 30 seconds. */
  startupMs?: number;
  /** Primarily injectable so timeout behavior can be tested without waiting 30 seconds. */
  sessionCreateMs?: number;
  /** Maximum best-effort wait for provider abort/stop/disconnect cleanup. */
  cleanupMs?: number;
}

interface NormalizedTimeouts {
  startupMs: number;
  sessionCreateMs: number;
  cleanupMs: number;
}

type InterruptionKind = "aborted" | "timeout";

interface ActiveRun {
  readonly controller: AbortController;
  readonly interruption: Promise<never>;
  readonly completion: Promise<void>;
  toolQueue: Promise<void>;
  interrupt(kind: InterruptionKind): void;
  markCompleted(): void;
  cleanup(): void;
  completed: boolean;
  toolFailed: boolean;
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0 && value <= MAX_TIMER_MS
    ? Math.floor(value)
    : fallback;
}

export function defaultClientFactory(
  createClient: (options: CopilotClientOptions) => CopilotClientPort =
    (options) => new CopilotClient(options),
  installStderrFilter: () => void = installCopilotStderrFilter,
): CopilotClientPort {
  // Install the stderr boundary before construction: SDK 1.0.7 registers the
  // spawned CLI stderr forwarding path while the client starts.
  installStderrFilter();
  const configuredHome = process.env.COPILOT_HOME?.trim();
  const cliPath = resolveCopilotCliPath();
  return createClient({
    ...(cliPath ? { connection: RuntimeConnection.forStdio({ path: cliPath }) } : {}),
    // Empty mode removes the CLI's ambient host/tool surface. The explicit
    // default path preserves the user's existing Copilot authentication state.
    mode: "empty",
    logLevel: "none",
    baseDirectory: configuredHome || path.join(homedir(), ".copilot"),
  });
}

function abortedError(): AgentRuntimeError {
  return new AgentRuntimeError("The GitHub Copilot operation was cancelled.", {
    code: "aborted",
    provider: PROVIDER,
  });
}

function timeoutError(operation: "connection" | "session" | "turn"): AgentRuntimeError {
  const messages = {
    connection: "GitHub Copilot did not start before the connection deadline.",
    session: "GitHub Copilot did not create a session before the deadline.",
    turn: "GitHub Copilot did not finish the turn before the deadline.",
  } as const;
  return new AgentRuntimeError(messages[operation], {
    code: "timeout",
    provider: PROVIDER,
    retryable: true,
  });
}

function disposedError(subject: "runtime" | "session"): AgentRuntimeError {
  return new AgentRuntimeError(`The GitHub Copilot ${subject} has been disposed.`, {
    code: "session_failed",
    provider: PROVIDER,
  });
}

function numericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  try {
    for (const key of ["status", "statusCode"] as const) {
      const value = Reflect.get(error, key);
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function errorTextForClassification(error: unknown): string {
  if (error instanceof Error) return `${error.name} ${error.message}`.toLowerCase();
  if (!error || typeof error !== "object") return "";
  try {
    const code = Reflect.get(error, "code");
    return typeof code === "string" ? code.toLowerCase() : "";
  } catch {
    return "";
  }
}

function isCopilotClientPort(value: unknown): value is CopilotClientPort {
  try {
    return Boolean(
      value &&
        typeof value === "object" &&
        typeof Reflect.get(value, "start") === "function" &&
        typeof Reflect.get(value, "stop") === "function" &&
        typeof Reflect.get(value, "getAuthStatus") === "function" &&
        typeof Reflect.get(value, "listModels") === "function" &&
        typeof Reflect.get(value, "createSession") === "function",
    );
  } catch {
    return false;
  }
}

function isCopilotSessionPort(value: unknown): value is CopilotSessionPort {
  try {
    return Boolean(
      value &&
        typeof value === "object" &&
        typeof Reflect.get(value, "sendAndWait") === "function" &&
        typeof Reflect.get(value, "abort") === "function" &&
        typeof Reflect.get(value, "disconnect") === "function",
    );
  } catch {
    return false;
  }
}

/** Translate provider failures without retaining or returning the raw provider error. */
function translateCopilotError(
  error: unknown,
  phase: "connection" | "models" | "session" | "turn",
): AgentRuntimeError {
  if (isAgentRuntimeError(error)) return error;
  if (isAbortLike(error)) return abortedError();

  const status = numericStatus(error);
  const text = errorTextForClassification(error);
  if (status === 401 || status === 403 || /\b(unauthenticated|authentication|signed[- ]?out)\b/.test(text)) {
    return new AgentRuntimeError(COPILOT_SIGNED_OUT_ERROR, {
      code: "authentication_required",
      provider: PROVIDER,
    });
  }
  if (status === 429 || /\b(rate.?limit|too many requests)\b/.test(text)) {
    return new AgentRuntimeError("GitHub Copilot is rate limited. Try again later.", {
      code: "rate_limited",
      provider: PROVIDER,
      retryable: true,
    });
  }
  if (/\b(timeout|timed out|etimedout|connect_timeout)\b/.test(text)) {
    return timeoutError(phase === "connection" ? "connection" : phase === "turn" ? "turn" : "session");
  }
  if (/\bmodel\b/.test(text) && /\b(unavailable|unsupported|unknown|not found|disabled)\b/.test(text)) {
    return new AgentRuntimeError("The selected GitHub Copilot model is unavailable.", {
      code: "model_unavailable",
      provider: PROVIDER,
      retryable: true,
    });
  }

  if (phase === "connection") {
    return new AgentRuntimeError(
      "GitHub Copilot could not be started. Check the bundled Copilot CLI and try again.",
      { code: "connection_failed", provider: PROVIDER, retryable: true },
    );
  }
  if (phase === "models") {
    return new AgentRuntimeError("GitHub Copilot models could not be loaded.", {
      code: "provider_error",
      provider: PROVIDER,
      retryable: true,
    });
  }
  if (phase === "session") {
    return new AgentRuntimeError("The GitHub Copilot session could not be created.", {
      code: "session_failed",
      provider: PROVIDER,
      retryable: true,
    });
  }
  return new AgentRuntimeError("The GitHub Copilot turn failed.", {
    code: "session_failed",
    provider: PROVIDER,
    retryable: true,
  });
}

function waitForOperation<T>(
  operation: Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  if (options.signal?.aborted) return Promise.reject(OPERATION_ABORTED);

  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => settleReject(OPERATION_ABORTED);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const settleResolve = (value: T) => {
      cleanup();
      resolve(value);
    };
    const settleReject = (error: unknown) => {
      cleanup();
      reject(error);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => settleReject(OPERATION_TIMED_OUT), options.timeoutMs);
      timer.unref?.();
    }
    operation.then(settleResolve, settleReject);
  });
}

async function settleCleanup(operation: Promise<unknown>, timeoutMs: number): Promise<void> {
  try {
    await waitForOperation(operation, { timeoutMs });
  } catch {
    // Cleanup is best effort and provider failures must not escape disposal.
  }
}

function isSuccessfulToolResult(result: AgentToolResult): boolean {
  return typeof result === "string" || result.resultType === "success";
}

function failedToolResult(resultType: "failure" | "rejected", message: string) {
  return {
    textResultForLlm: message,
    resultType,
    error: message,
  } as const;
}

class CopilotToolDispatcher {
  private active: ActiveRun | null = null;

  constructor(
    private readonly tools: readonly AgentTool[],
    private readonly schemas: ReadonlyMap<string, ZodType>,
  ) {}

  toSdkTools(): Tool[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      defer: "never",
      skipPermission: true,
      overridesBuiltInTool: false,
      handler: (input: unknown, invocation: ToolInvocation) =>
        this.invoke(tool, input, invocation),
    }));
  }

  begin(options: AgentRunOptions): ActiveRun {
    if (this.active) {
      throw new AgentRuntimeError("A GitHub Copilot turn is already active in this session.", {
        code: "session_failed",
        provider: PROVIDER,
      });
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeCallerAbort: () => void = () => {};
    let rejectInterruption: (reason: unknown) => void = () => undefined;
    let resolveCompletion: () => void = () => undefined;
    let interrupted = false;

    const interruption = new Promise<never>((_resolve, reject) => {
      rejectInterruption = reject;
    });
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    // A losing rejection from the cancellation side of Promise.race must never
    // become an unhandled rejection after the provider turn wins.
    void interruption.catch(() => undefined);

    const run: ActiveRun = {
      controller,
      interruption,
      completion,
      toolQueue: Promise.resolve(),
      completed: false,
      toolFailed: false,
      interrupt: (kind) => {
        if (interrupted) return;
        interrupted = true;
        controller.abort();
        rejectInterruption(kind === "timeout" ? OPERATION_TIMED_OUT : OPERATION_ABORTED);
      },
      markCompleted: () => {
        if (run.completed) return;
        run.completed = true;
        resolveCompletion();
      },
      cleanup: () => {
        if (timer) clearTimeout(timer);
        removeCallerAbort();
        if (!controller.signal.aborted) controller.abort();
        if (this.active === run) this.active = null;
      },
    };

    if (options.signal) {
      const onCallerAbort = () => run.interrupt("aborted");
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
      removeCallerAbort = () => options.signal?.removeEventListener("abort", onCallerAbort);
      if (options.signal.aborted) run.interrupt("aborted");
    }
    timer = setTimeout(() => run.interrupt("timeout"), options.timeoutMs);
    timer.unref?.();
    this.active = run;
    return run;
  }

  interruptActive(kind: InterruptionKind): boolean {
    if (!this.active) return false;
    this.active.interrupt(kind);
    return true;
  }

  private invoke(
    tool: AgentTool,
    input: unknown,
    invocation: ToolInvocation,
  ): Promise<AgentToolResult> {
    const run = this.active;
    if (!run || run.controller.signal.aborted) {
      return Promise.resolve(
        failedToolResult("rejected", "The tool call arrived outside an active turn."),
      );
    }

    // The SDK may dispatch multiple requested tools concurrently. Serialize
    // their handlers so a successful completion tool becomes an atomic cutoff:
    // every later queued call is rejected before its handler can side-effect.
    const execution = run.toolQueue.then(() =>
      this.invokeSerialized(run, tool, input, invocation),
    );
    run.toolQueue = execution.then(
      () => undefined,
      () => undefined,
    );
    return execution;
  }

  private async invokeSerialized(
    run: ActiveRun,
    tool: AgentTool,
    input: unknown,
    invocation: ToolInvocation,
  ): Promise<AgentToolResult> {
    if (this.active !== run || run.controller.signal.aborted) {
      return failedToolResult("rejected", "The tool call arrived outside an active turn.");
    }
    if (run.completed) {
      return failedToolResult("rejected", "The validated submission has already completed this turn.");
    }

    try {
      const parsed = this.schemas.get(tool.name)?.safeParse(input);
      if (!parsed?.success) {
        run.toolFailed = true;
        return failedToolResult(
          "failure",
          "The tool arguments did not match the supplied schema. Return corrected arguments.",
        );
      }
      const result = await tool.handler(parsed.data, {
        provider: PROVIDER,
        toolName: tool.name,
        toolCallId:
          typeof invocation.toolCallId === "string" && invocation.toolCallId.length > 0
            ? invocation.toolCallId
            : "unknown",
        signal: run.controller.signal,
      });
      if (run.controller.signal.aborted) {
        return failedToolResult("rejected", "The tool call was cancelled.");
      }
      if (tool.completesRun && isSuccessfulToolResult(result)) run.markCompleted();
      return result;
    } catch {
      run.toolFailed = true;
      return failedToolResult("failure", "The custom tool could not complete.");
    }
  }
}

class CopilotAgentSession implements AgentSession {
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private abortPromise: Promise<void> | null = null;
  private providerTurn: Promise<unknown> | null = null;

  constructor(
    private readonly session: CopilotSessionPort,
    private readonly dispatcher: CopilotToolDispatcher,
    private readonly onDisposed: () => void,
    private readonly cleanupTimeoutMs: number,
  ) {}

  async run(prompt: string, options: AgentRunOptions): Promise<void> {
    if (this.disposed) throw disposedError("session");
    if (typeof prompt !== "string") {
      throw new AgentRuntimeError("The GitHub Copilot prompt is invalid.", {
        code: "invalid_configuration",
        provider: PROVIDER,
      });
    }
    if (
      !options ||
      typeof options !== "object" ||
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      options.timeoutMs > MAX_TIMER_MS ||
      (options.signal !== undefined &&
        (typeof options.signal !== "object" ||
          typeof options.signal.addEventListener !== "function" ||
          typeof options.signal.removeEventListener !== "function"))
    ) {
      throw new AgentRuntimeError("The GitHub Copilot turn timeout must be a positive number.", {
        code: "invalid_configuration",
        provider: PROVIDER,
      });
    }
    if (options.signal?.aborted) throw abortedError();
    if (this.abortPromise) {
      throw new AgentRuntimeError("The previous GitHub Copilot turn is still being cancelled.", {
        code: "session_failed",
        provider: PROVIDER,
        retryable: true,
      });
    }
    if (this.providerTurn) {
      throw new AgentRuntimeError("The previous GitHub Copilot turn has not settled.", {
        code: "session_failed",
        provider: PROVIDER,
        retryable: true,
      });
    }

    const run = this.dispatcher.begin(options);
    try {
      // Enter through a microtask so a cancellation racing run() can prevent the
      // provider turn from being submitted at all, and so non-conforming test
      // ports that throw synchronously are still translated below.
      const providerTurn = Promise.resolve().then(() => {
        if (run.controller.signal.aborted) throw OPERATION_ABORTED;
        return this.session.sendAndWait(prompt, options.timeoutMs);
      });
      this.providerTurn = providerTurn;
      void providerTurn.finally(() => {
        if (this.providerTurn === providerTurn) this.providerTurn = null;
      }).catch(() => undefined);
      // Keep a late provider rejection observed if cancellation wins the race.
      void providerTurn.catch(() => undefined);
      const outcome = await Promise.race([
        providerTurn.then(() => "provider-settled" as const),
        run.completion.then(() => "completed" as const),
        run.interruption,
      ]);
      if (outcome === "completed") {
        // Let every already-dispatched handler finish (later queued handlers
        // observe completed=true and are rejected), then stop model work that
        // continued after the validated submission boundary.
        await run.toolQueue;
        await settleCleanup(this.requestProviderAbort(), this.cleanupTimeoutMs);
        return;
      }
      if (run.completed) return;
      if (run.toolFailed) {
        throw new AgentRuntimeError("A GitHub Copilot custom tool failed.", {
          code: "tool_failed",
          provider: PROVIDER,
        });
      }
      throw new AgentRuntimeError(
        "GitHub Copilot finished without a validated submission.",
        { code: "session_failed", provider: PROVIDER },
      );
    } catch (error) {
      if (error === OPERATION_ABORTED || error === OPERATION_TIMED_OUT) {
        await settleCleanup(this.requestProviderAbort(), this.cleanupTimeoutMs);
        if (run.completed) return;
        throw error === OPERATION_TIMED_OUT ? timeoutError("turn") : abortedError();
      }
      if (run.completed) return;
      throw translateCopilotError(error, "turn");
    } finally {
      run.cleanup();
    }
  }

  async abort(): Promise<void> {
    if (this.disposed) return;
    if (!this.dispatcher.interruptActive("aborted")) return;
    await settleCleanup(this.requestProviderAbort(), this.cleanupTimeoutMs);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.onDisposed();
    const hadActiveRun = this.dispatcher.interruptActive("aborted");
    this.disposePromise = (async () => {
      if (hadActiveRun) {
        await settleCleanup(this.requestProviderAbort(), this.cleanupTimeoutMs);
      }
      const disconnect = Promise.resolve().then(() => this.session.disconnect());
      await settleCleanup(disconnect, this.cleanupTimeoutMs);
    })();
    return this.disposePromise;
  }

  private requestProviderAbort(): Promise<void> {
    if (this.abortPromise) return this.abortPromise;
    const abort = Promise.resolve()
      .then(() => this.session.abort())
      .catch(() => undefined);
    this.abortPromise = abort;
    void abort.finally(() => {
      if (this.abortPromise === abort) this.abortPromise = null;
    }).catch(() => undefined);
    return abort;
  }
}

function validateSessionOptions(options: AgentSessionOptions): ReadonlyMap<string, ZodType> {
  if (
    !options ||
    typeof options !== "object" ||
    typeof options.systemInstructions !== "string" ||
    !Array.isArray(options.tools) ||
    options.tools.length === 0 ||
    options.tools.length > MAX_CUSTOM_TOOLS
  ) {
    throw new AgentRuntimeError("The GitHub Copilot session configuration is invalid.", {
      code: "invalid_configuration",
      provider: PROVIDER,
    });
  }
  const names = new Set<string>();
  const schemas = new Map<string, ZodType>();
  let completionTools = 0;
  for (const tool of options.tools) {
    let schemaBytes = Number.POSITIVE_INFINITY;
    try {
      const encoded = JSON.stringify(tool?.parameters);
      if (typeof encoded === "string") schemaBytes = Buffer.byteLength(encoded, "utf8");
    } catch {
      // Report only the stable configuration category below.
    }
    if (
      !tool ||
      typeof tool !== "object" ||
      typeof tool.name !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) ||
      names.has(tool.name) ||
      typeof tool.description !== "string" ||
      tool.description.length === 0 ||
      Buffer.byteLength(tool.description, "utf8") > MAX_TOOL_DESCRIPTION_BYTES ||
      !tool.parameters ||
      typeof tool.parameters !== "object" ||
      Array.isArray(tool.parameters) ||
      schemaBytes > MAX_TOOL_SCHEMA_BYTES ||
      typeof tool.handler !== "function"
    ) {
      throw new AgentRuntimeError("The GitHub Copilot tool allowlist is invalid.", {
        code: "invalid_configuration",
        provider: PROVIDER,
      });
    }
    names.add(tool.name);
    try {
      schemas.set(tool.name, fromJSONSchema(tool.parameters as never));
    } catch {
      throw new AgentRuntimeError("The GitHub Copilot tool allowlist is invalid.", {
        code: "invalid_configuration",
        provider: PROVIDER,
      });
    }
    if (tool.completesRun) completionTools += 1;
  }
  if (completionTools === 0) {
    throw new AgentRuntimeError("A GitHub Copilot session requires a submission tool.", {
      code: "invalid_configuration",
      provider: PROVIDER,
    });
  }
  if (
    options.model !== undefined &&
    (typeof options.model !== "string" || options.model.trim().length === 0)
  ) {
    throw new AgentRuntimeError("The GitHub Copilot model identifier cannot be empty.", {
      code: "invalid_configuration",
      provider: PROVIDER,
    });
  }
  return schemas;
}

/** Provider adapter that preserves Copilot auth while removing ambient SDK tools. */
export class CopilotAgentRuntime implements AgentRuntime {
  readonly id = PROVIDER;
  readonly capabilities = Object.freeze({ vision: true });

  private client: CopilotClientPort | null = null;
  private connectionStatus: AgentConnectionStatus | null = null;
  private clientStart: Promise<AgentConnectionStatus> | null = null;
  private startingClient: CopilotClientPort | null = null;
  private modelSnapshot: readonly AgentModelInfo[] | null = null;
  private modelStart: Promise<readonly AgentModelInfo[]> | null = null;
  private readonly sessions = new Set<CopilotAgentSession>();
  private readonly stoppedClients = new WeakMap<CopilotClientPort, Promise<void>>();
  private readonly clientsStarting = new WeakSet<CopilotClientPort>();
  private readonly clientsStoppedWhileStarting = new WeakSet<CopilotClientPort>();
  private readonly lifecycleController = new AbortController();
  private lifecycleGeneration = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly log;
  private readonly timeouts: NormalizedTimeouts;

  constructor(
    label: string,
    private readonly createClient: CopilotClientFactory = defaultClientFactory,
    timeouts: CopilotRuntimeTimeouts = {},
  ) {
    this.log = createLogger(`${label}/Copilot`);
    this.timeouts = {
      startupMs: normalizeTimeout(timeouts.startupMs, DEFAULT_STARTUP_TIMEOUT_MS),
      sessionCreateMs: normalizeTimeout(
        timeouts.sessionCreateMs,
        DEFAULT_SESSION_CREATE_TIMEOUT_MS,
      ),
      cleanupMs: normalizeTimeout(timeouts.cleanupMs, DEFAULT_CLEANUP_TIMEOUT_MS),
    };
  }

  async checkConnection(signal?: AbortSignal): Promise<AgentConnectionStatus> {
    if (this.disposed) throw disposedError("runtime");
    if (signal?.aborted) throw abortedError();
    if (this.client && this.connectionStatus) return this.connectionStatus;

    const start = this.clientStart ?? this.beginConnection();
    try {
      const callerWait = waitForOperation(start, { signal });
      return await waitForOperation(callerWait, { signal: this.lifecycleController.signal });
    } catch (error) {
      if (error === OPERATION_ABORTED) throw abortedError();
      throw translateCopilotError(error, "connection");
    }
  }

  async listModels(signal?: AbortSignal): Promise<AgentModelInfo[]> {
    await this.checkConnection(signal);
    if (signal?.aborted) throw abortedError();
    const operation = this.modelSnapshot ?? this.modelStart ?? this.beginModelDiscovery();
    try {
      const callerWait = waitForOperation(Promise.resolve(operation), { signal });
      const models = await waitForOperation(callerWait, {
        signal: this.lifecycleController.signal,
      });
      return models.map((model) => ({
        ...model,
      }));
    } catch (error) {
      if (error === OPERATION_ABORTED) throw abortedError();
      throw translateCopilotError(error, "models");
    }
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    if (this.disposed) throw disposedError("runtime");
    const schemas = validateSessionOptions(options);
    await this.checkConnection();
    if (this.disposed) throw disposedError("runtime");
    const createDeadline = Date.now() + this.timeouts.sessionCreateMs;
    const remainingCreateTime = () => Math.max(0, createDeadline - Date.now());

    let selectedModel = options.model;
    if (selectedModel === undefined) {
      try {
        const remaining = remainingCreateTime();
        if (remaining === 0) throw OPERATION_TIMED_OUT;
        const models = await waitForOperation(this.listModels(), {
          signal: this.lifecycleController.signal,
          timeoutMs: remaining,
        });
        selectedModel = models.find((model) => model.enabled && model.supportsVision)?.id;
      } catch (error) {
        if (error === OPERATION_TIMED_OUT) throw timeoutError("session");
        if (this.disposed) throw disposedError("runtime");
        // Model discovery was best-effort in the upstream Copilot flow. Keep
        // the CLI default if listing fails, but never log the raw SDK error.
        this.log.warn("vision model discovery failed; using the Copilot default model");
      }
    }

    const generation = this.lifecycleGeneration;
    const client = this.requireClient();
    const dispatcher = new CopilotToolDispatcher([...options.tools], schemas);
    const tools = dispatcher.toSdkTools();
    const customToolAllowlist = tools.map((tool) => `custom:${tool.name}`);
    const config: SessionConfig = {
      systemMessage: { mode: "append", content: options.systemInstructions },
      tools,
      // Source-qualified names prevent a same-name built-in or MCP tool from
      // satisfying the workflow's custom-tool allowlist.
      availableTools: customToolAllowlist,
      excludedTools: ["builtin:*", "mcp:*"],
      onPermissionRequest: () => ({ kind: "reject", feedback: "This session permits custom workflow tools only." }),
      ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      enableConfigDiscovery: false,
      requestCanvasRenderer: false,
      requestExtensions: false,
      enableMcpApps: false,
      skipCustomInstructions: true,
      customAgentsLocalOnly: true,
      coauthorEnabled: false,
      manageScheduleEnabled: false,
      mcpServers: {},
      customAgents: [],
      skillDirectories: [],
      pluginDirectories: [],
      instructionDirectories: [],
      infiniteSessions: { enabled: false },
      memory: { enabled: false },
      largeOutput: { enabled: false },
      enableHostGitOperations: false,
      enableSessionStore: false,
      enableSkills: false,
      enableOnDemandInstructionDiscovery: false,
      enableFileHooks: false,
      remoteSession: "off",
      enableSessionTelemetry: false,
      mcpOAuthTokenStorage: "in-memory",
      skipEmbeddingRetrieval: true,
      embeddingCacheStorage: "in-memory",
      enableCitations: false,
    };

    const createOperation = Promise.resolve().then(() => client.createSession(config));
    void createOperation.catch(() => undefined);
    let rawSession: CopilotSessionPort;
    try {
      const remaining = remainingCreateTime();
      if (remaining === 0) throw OPERATION_TIMED_OUT;
      rawSession = await waitForOperation(createOperation, {
        signal: this.lifecycleController.signal,
        timeoutMs: remaining,
      });
    } catch (error) {
      // The SDK does not accept an AbortSignal for createSession. If it resolves
      // late, disconnect it so cancellation/timeout cannot leak a live session.
      void createOperation.then((lateSession) => lateSession.disconnect()).catch(() => undefined);
      if (error === OPERATION_ABORTED) throw abortedError();
      if (error === OPERATION_TIMED_OUT) throw timeoutError("session");
      throw translateCopilotError(error, "session");
    }

    if (!isCopilotSessionPort(rawSession)) {
      throw new AgentRuntimeError("The GitHub Copilot session could not be created.", {
        code: "session_failed",
        provider: PROVIDER,
      });
    }

    if (this.disposed || generation !== this.lifecycleGeneration) {
      await settleCleanup(
        Promise.resolve().then(() => rawSession.disconnect()),
        this.timeouts.cleanupMs,
      );
      throw disposedError("runtime");
    }

    let wrapped!: CopilotAgentSession;
    wrapped = new CopilotAgentSession(
      rawSession,
      dispatcher,
      () => {
        this.sessions.delete(wrapped);
      },
      this.timeouts.cleanupMs,
    );
    this.sessions.add(wrapped);
    return wrapped;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.lifecycleGeneration += 1;
    this.lifecycleController.abort();

    const connected = this.client;
    const starting = this.startingClient;
    this.client = null;
    this.connectionStatus = null;
    this.clientStart = null;
    this.startingClient = null;
    this.modelSnapshot = null;
    this.modelStart = null;
    const sessions = [...this.sessions];
    this.sessions.clear();

    this.disposePromise = (async () => {
      await Promise.all(sessions.map((session) => session.dispose()));
      await Promise.all(
        [...new Set([connected, starting].filter((client): client is CopilotClientPort => Boolean(client)))]
          .map((client) => this.cleanupClient(client)),
      );
    })();
    return this.disposePromise;
  }

  private beginModelDiscovery(): Promise<readonly AgentModelInfo[]> {
    const generation = this.lifecycleGeneration;
    const client = this.requireClient();
    const operation: Promise<ModelInfo[]> = Promise.resolve().then(() => client.listModels());
    void operation.catch(() => undefined);

    const attempt = (async (): Promise<readonly AgentModelInfo[]> => {
      try {
        const rawModels = await operation;
        if (this.disposed || generation !== this.lifecycleGeneration) throw OPERATION_ABORTED;
        if (!Array.isArray(rawModels)) throw new Error("invalid model list");
        const models = rawModels.map((model) => {
          if (!model || typeof model.id !== "string" || model.id.length === 0) {
            throw new Error("invalid model");
          }
          return Object.freeze({
            id: model.id,
            enabled: model.policy?.state !== "disabled",
            supportsVision: Boolean(model.capabilities?.supports?.vision),
          });
        });
        this.modelSnapshot = Object.freeze(models);
        return this.modelSnapshot;
      } catch (error) {
        if (error === OPERATION_ABORTED) throw abortedError();
        throw translateCopilotError(error, "models");
      }
    })();

    this.modelStart = attempt;
    void attempt.finally(() => {
      if (this.modelStart === attempt) this.modelStart = null;
    }).catch(() => undefined);
    return attempt;
  }

  private beginConnection(): Promise<AgentConnectionStatus> {
    const generation = this.lifecycleGeneration;
    let client: CopilotClientPort;
    try {
      const candidate: unknown = this.createClient();
      if (!isCopilotClientPort(candidate)) throw new Error("invalid client");
      client = candidate;
    } catch (error) {
      return Promise.reject(translateCopilotError(error, "connection"));
    }
    this.startingClient = client;
    this.clientsStarting.add(client);
    const attemptController = new AbortController();

    const operation = (async () => {
      await client.start();
      if (
        attemptController.signal.aborted ||
        this.disposed ||
        generation !== this.lifecycleGeneration
      ) {
        throw OPERATION_ABORTED;
      }
      return client.getAuthStatus();
    })();
    void operation.catch(() => undefined);
    void operation.finally(() => {
      this.clientsStarting.delete(client);
      if (this.clientsStoppedWhileStarting.has(client)) {
        this.clientsStoppedWhileStarting.delete(client);
        return this.cleanupClient(client, true);
      }
      return undefined;
    }).catch(() => undefined);

    const attempt = (async (): Promise<AgentConnectionStatus> => {
      try {
        const auth = await waitForOperation(operation, {
          timeoutMs: this.timeouts.startupMs,
        });
        if (this.disposed || generation !== this.lifecycleGeneration) throw OPERATION_ABORTED;
        if (!auth.isAuthenticated) {
          throw new AgentRuntimeError(COPILOT_SIGNED_OUT_ERROR, {
            code: "authentication_required",
            provider: PROVIDER,
          });
        }

        const status: AgentConnectionStatus = {
          connected: true,
          ...(typeof auth.login === "string" && auth.login.length > 0
            ? { login: auth.login }
            : {}),
        };
        this.client = client;
        this.connectionStatus = status;
        if (resolveCopilotCliPath()) this.log.info("CLI path resolved from node_modules");
        this.log.info("Copilot ready");
        return status;
      } catch (error) {
        attemptController.abort();
        await this.cleanupClient(client);
        if (error === OPERATION_ABORTED) throw abortedError();
        if (error === OPERATION_TIMED_OUT) throw timeoutError("connection");
        throw translateCopilotError(error, "connection");
      } finally {
        if (this.startingClient === client) this.startingClient = null;
      }
    })();

    this.clientStart = attempt;
    void attempt.finally(() => {
      if (this.clientStart === attempt) this.clientStart = null;
    }).catch(() => undefined);
    return attempt;
  }

  private stopClient(client: CopilotClientPort, force = false): Promise<void> {
    if (this.clientsStarting.has(client)) this.clientsStoppedWhileStarting.add(client);
    if (force) this.stoppedClients.delete(client);
    const existing = this.stoppedClients.get(client);
    if (existing) return existing;
    const stop = Promise.resolve()
      .then(() => client.stop())
      .then((errors) => {
        if (Array.isArray(errors) && errors.length > 0) {
          throw new Error("Copilot client reported cleanup failures");
        }
      });
    this.stoppedClients.set(client, stop);
    void stop.catch(() => {
      if (this.stoppedClients.get(client) === stop) this.stoppedClients.delete(client);
    });
    return stop;
  }

  private async cleanupClient(client: CopilotClientPort, restartCleanup = false): Promise<void> {
    const graceful = this.stopClient(client, restartCleanup);
    try {
      await waitForOperation(graceful, { timeoutMs: this.timeouts.cleanupMs });
      return;
    } catch {
      // Fall through to the SDK's force-stop path. No provider cleanup error is
      // retained or surfaced because it may contain sensitive diagnostics.
    }

    this.stoppedClients.delete(client);
    const forced = typeof client.forceStop === "function"
      ? Promise.resolve().then(() => client.forceStop?.())
      : this.stopClient(client, true);
    await settleCleanup(forced, this.timeouts.cleanupMs);
  }

  private requireClient(): CopilotClientPort {
    if (!this.client || this.disposed) throw disposedError("runtime");
    return this.client;
  }
}
