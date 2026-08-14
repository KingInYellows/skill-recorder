import type {
  AgentConnectionStatus,
  AgentRunOptions,
  AgentRuntime,
  AgentSession,
  AgentSessionOptions,
  AgentToolResult,
} from "../agent-runtime/types";

export interface FakeToolCall {
  name: string;
  input?: unknown;
}

export interface FakeTurn {
  toolCalls?: readonly FakeToolCall[];
  error?: Error;
}

export interface FakeSessionScript {
  turns: readonly FakeTurn[];
}

export interface FakeSessionRecord {
  options: AgentSessionOptions;
  prompts: string[];
  toolResults: AgentToolResult[];
  aborted: boolean;
  disposed: boolean;
}

/** Deterministic provider harness for workflow tests; it never performs I/O. */
export class FakeAgentRuntime implements AgentRuntime {
  readonly id = "openai-compatible" as const;
  readonly capabilities: { readonly vision: boolean };
  readonly sessions: FakeSessionRecord[] = [];
  disposed = false;
  connectionChecks = 0;
  private readonly scripts: FakeSessionScript[];

  constructor(
    scripts: readonly FakeSessionScript[] = [],
    options: { vision?: boolean } = {},
  ) {
    this.scripts = [...scripts];
    this.capabilities = Object.freeze({ vision: options.vision ?? false });
  }

  async checkConnection(signal?: AbortSignal): Promise<AgentConnectionStatus> {
    if (signal?.aborted) throw signal.reason;
    if (this.disposed) throw new Error("Fake runtime is disposed.");
    this.connectionChecks += 1;
    return { connected: true };
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    if (this.disposed) throw new Error("Fake runtime is disposed.");
    const script = this.scripts.shift() ?? { turns: [] };
    const record: FakeSessionRecord = {
      options,
      prompts: [],
      toolResults: [],
      aborted: false,
      disposed: false,
    };
    this.sessions.push(record);
    let turnIndex = 0;
    return {
      run: async (prompt: string, runOptions: AgentRunOptions) => {
        if (record.disposed) throw new Error("Fake session is disposed.");
        if (record.aborted || runOptions.signal?.aborted) throw new Error("Fake session was aborted.");
        record.prompts.push(prompt);
        const turn = script.turns[turnIndex++];
        if (!turn) throw new Error("No fake turn was scripted.");
        if (turn.error) throw turn.error;
        const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
        for (let index = 0; index < (turn.toolCalls?.length ?? 0); index += 1) {
          const call = turn.toolCalls![index];
          const tool = tools.get(call.name);
          if (!tool) throw new Error(`Fake provider requested unknown tool: ${call.name}`);
          const controller = new AbortController();
          if (record.aborted || runOptions.signal?.aborted) controller.abort();
          record.toolResults.push(await tool.handler(call.input ?? {}, {
            provider: this.id,
            toolName: tool.name,
            toolCallId: `fake-${turnIndex}-${index}`,
            signal: controller.signal,
          }));
        }
      },
      abort: async () => {
        record.aborted = true;
      },
      dispose: async () => {
        record.disposed = true;
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const session of this.sessions) session.disposed = true;
  }
}
