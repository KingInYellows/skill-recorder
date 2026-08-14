import assert from "node:assert/strict";
import test from "node:test";

import { COPILOT_SIGNED_OUT_ERROR } from "../../common/ipc";
import {
  CopilotAgentRuntime,
  defaultClientFactory,
  type CopilotClientPort,
} from "./copilot-runtime";
import {
  createCopilotStderrWriteFilter,
  installCopilotStderrFilter,
  type StderrWriteTarget,
} from "./copilot-stderr-filter";
import { AgentRuntimeError } from "./errors";
import type { AgentTool, AgentToolExecutionContext } from "./types";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function model(
  id: string,
  options: { enabled?: boolean; vision?: boolean } = {},
) {
  return {
    id,
    name: id,
    capabilities: {
      supports: {
        vision: options.vision ?? false,
        reasoningEffort: false,
      },
      limits: { max_context_window_tokens: 128_000 },
    },
    policy: {
      state: options.enabled === false ? ("disabled" as const) : ("enabled" as const),
      terms: "",
    },
  };
}

function invocation(toolName: string, toolCallId: string) {
  return {
    sessionId: "sdk-session",
    toolCallId,
    toolName,
    arguments: {},
  };
}

function assertRuntimeError(
  error: unknown,
  code: AgentRuntimeError["code"],
): error is AgentRuntimeError {
  assert.ok(error instanceof AgentRuntimeError);
  assert.equal(error.code, code);
  assert.equal(error.provider, "copilot");
  assert.equal("cause" in error, false);
  return true;
}

const submitTool = (handler?: AgentTool["handler"]): AgentTool => ({
  name: "submit_result",
  description: "Submit the validated result",
  parameters: { type: "object", properties: {} },
  completesRun: true,
  handler: handler ?? (() => ({ textResultForLlm: "accepted", resultType: "success" })),
});

test("Copilot client disables SDK logging after installing its stderr boundary", () => {
  const order: string[] = [];
  const captured: { options?: { logLevel?: string; mode?: string } } = {};
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      throw new Error("not used");
    },
  };

  const created = defaultClientFactory(
    (options) => {
      order.push("construct");
      captured.options = options;
      return client;
    },
    () => order.push("filter"),
  );

  assert.equal(created, client);
  assert.deepEqual(order, ["filter", "construct"]);
  assert.equal(captured.options?.logLevel, "none");
  assert.equal(captured.options?.mode, "empty");
});

test("Copilot stderr filter removes only exact SDK-prefixed lines", () => {
  const writes: Array<{ chunk: unknown; args: unknown[]; receiver: unknown }> = [];
  const receiver = { name: "stderr" };
  const original = function (
    this: unknown,
    chunk: string | Uint8Array,
    ...args: unknown[]
  ): boolean {
    writes.push({ chunk, args, receiver: this });
    return false;
  } as typeof process.stderr.write;
  const scheduled: Array<() => void> = [];
  const filtered = createCopilotStderrWriteFilter(original, (callback) => {
    scheduled.push(callback);
  });

  const safeBuffer = Buffer.from([0, 255, 10]);
  const safeCallback = () => undefined;
  assert.equal(
    Reflect.apply(filtered, receiver, [safeBuffer, safeCallback]),
    false,
  );
  assert.equal(writes[0]?.chunk, safeBuffer);
  assert.equal(writes[0]?.args[0], safeCallback);
  assert.equal(writes[0]?.receiver, receiver);

  const mixedCallback = () => undefined;
  assert.equal(
    Reflect.apply(filtered, receiver, [
      "safe one\r\n[CLI subprocess] api_key=cli-secret\r\n" +
        "safe [copilot-sdk] text\n[copilot-sdk] sdk-secret\nlast",
      "utf8",
      mixedCallback,
    ]),
    false,
  );
  assert.equal(
    writes[1]?.chunk,
    "safe one\r\nsafe [copilot-sdk] text\nlast",
  );
  assert.deepEqual(writes[1]?.args, ["utf8", mixedCallback]);

  const mixedBytes = Buffer.concat([
    Buffer.from("[CLI subprocess] binary-secret\n", "ascii"),
    Buffer.from([255, 0, 10]),
  ]);
  assert.equal(Reflect.apply(filtered, receiver, [mixedBytes]), false);
  assert.deepEqual(writes[2]?.chunk, Buffer.from([255, 0, 10]));

  let suppressedCallbackCalls = 0;
  assert.equal(
    Reflect.apply(filtered, receiver, [
      "[CLI subprocess] only-secret\n[copilot-sdk] another-secret\n",
      "utf8",
      () => {
        suppressedCallbackCalls += 1;
      },
    ]),
    true,
  );
  assert.equal(writes.length, 3);
  assert.equal(suppressedCallbackCalls, 0);
  assert.equal(scheduled.length, 1);
  scheduled[0]?.();
  assert.equal(suppressedCallbackCalls, 1);

  const target = { write: original } as StderrWriteTarget;
  installCopilotStderrFilter(target);
  const installed = target.write;
  installCopilotStderrFilter(target);
  assert.equal(target.write, installed, "installation is idempotent");
});

test("Copilot adapter maps auth, models, exact custom tools, and stateful lifecycle", async () => {
  let starts = 0;
  let stops = 0;
  let aborts = 0;
  let disconnects = 0;
  let reads = 0;
  const sent: Array<{ prompt: string; timeout?: number }> = [];
  const contexts: AgentToolExecutionContext[] = [];
  const postCompletionResults: unknown[] = [];
  let capturedConfig: Parameters<CopilotClientPort["createSession"]>[0] | undefined;

  const rawSession = {
    async sendAndWait(prompt: string, timeout?: number) {
      sent.push({ prompt, timeout });
      assert.ok(capturedConfig?.tools);
      const read = capturedConfig.tools.find((tool) => tool.name === "read_evidence");
      const submit = capturedConfig.tools.find((tool) => tool.name === "submit_result");
      assert.ok(read?.handler);
      assert.ok(submit?.handler);
      const turn = sent.length;
      assert.deepEqual(
        await read.handler({ item: turn }, invocation("read_evidence", `read-${turn}`)),
        { textResultForLlm: `evidence-${turn}`, resultType: "success" },
      );
      assert.deepEqual(
        await submit.handler({ result: turn }, invocation("submit_result", `submit-${turn}`)),
        { textResultForLlm: "accepted", resultType: "success" },
      );
      postCompletionResults.push(
        await read.handler({ item: "late" }, invocation("read_evidence", `late-${turn}`)),
      );
    },
    async abort() {
      aborts += 1;
    },
    async disconnect() {
      disconnects += 1;
    },
  };

  const client: CopilotClientPort = {
    async start() {
      starts += 1;
    },
    async stop() {
      stops += 1;
    },
    async getAuthStatus() {
      return { isAuthenticated: true, login: "octocat" };
    },
    async listModels() {
      return [
        model("text-model"),
        model("vision-model", { vision: true }),
        model("disabled-model", { enabled: false }),
      ];
    },
    async createSession(config) {
      capturedConfig = config;
      return rawSession;
    },
  };

  const runtime = new CopilotAgentRuntime("Test", () => client);
  assert.deepEqual(runtime.capabilities, { vision: true });
  const [firstStatus, secondStatus] = await Promise.all([
    runtime.checkConnection(),
    runtime.checkConnection(),
  ]);
  assert.deepEqual(firstStatus, { connected: true, login: "octocat" });
  assert.deepEqual(secondStatus, firstStatus);
  assert.equal(starts, 1);
  assert.deepEqual(await runtime.listModels(), [
    { id: "text-model", enabled: true, supportsVision: false },
    { id: "vision-model", enabled: true, supportsVision: true },
    { id: "disabled-model", enabled: false, supportsVision: false },
  ]);

  const readTool: AgentTool = {
    name: "read_evidence",
    description: "Read bounded evidence",
    parameters: {
      type: "object",
      properties: { item: { type: "number" } },
      required: ["item"],
    },
    async handler(input, context) {
      reads += 1;
      contexts.push(context);
      assert.equal(context.signal.aborted, false);
      assert.deepEqual(input, { item: reads });
      return { textResultForLlm: `evidence-${reads}`, resultType: "success" };
    },
  };
  const session = await runtime.createSession({
    systemInstructions: "Stay inside the workflow.",
    tools: [readTool, submitTool((_input, context) => {
      contexts.push(context);
      return { textResultForLlm: "accepted", resultType: "success" };
    })],
    workingDirectory: "C:\\synthetic\\recording",
    model: "vision-model",
  });

  assert.ok(capturedConfig);
  assert.deepEqual(capturedConfig.systemMessage, {
    mode: "append",
    content: "Stay inside the workflow.",
  });
  assert.equal(capturedConfig.workingDirectory, "C:\\synthetic\\recording");
  assert.equal(capturedConfig.model, "vision-model");
  assert.deepEqual(capturedConfig.tools?.map((tool) => tool.name), [
    "read_evidence",
    "submit_result",
  ]);
  assert.deepEqual(capturedConfig.availableTools, [
    "custom:read_evidence",
    "custom:submit_result",
  ]);
  assert.deepEqual(capturedConfig.excludedTools, ["builtin:*", "mcp:*"]);
  for (const tool of capturedConfig.tools ?? []) {
    assert.equal(tool.defer, "never");
    assert.equal(tool.skipPermission, true);
    assert.equal(tool.overridesBuiltInTool, false);
  }
  assert.deepEqual(
    await capturedConfig.onPermissionRequest?.({} as never, { sessionId: "sdk-session" }),
    {
      kind: "reject",
      feedback: "This session permits custom workflow tools only.",
    },
  );
  assert.equal(capturedConfig.enableConfigDiscovery, false);
  assert.equal(capturedConfig.enableHostGitOperations, false);
  assert.equal(capturedConfig.requestExtensions, false);
  assert.equal(capturedConfig.requestCanvasRenderer, false);
  assert.equal(capturedConfig.enableMcpApps, false);
  assert.equal(capturedConfig.skipCustomInstructions, true);
  assert.equal(capturedConfig.enableSkills, false);
  assert.equal(capturedConfig.enableSessionStore, false);
  assert.equal(capturedConfig.enableFileHooks, false);
  assert.equal(capturedConfig.enableOnDemandInstructionDiscovery, false);
  assert.deepEqual(capturedConfig.infiniteSessions, { enabled: false });
  assert.deepEqual(capturedConfig.memory, { enabled: false });
  assert.deepEqual(capturedConfig.mcpServers, {});
  assert.deepEqual(capturedConfig.customAgents, []);
  assert.deepEqual(capturedConfig.skillDirectories, []);
  assert.deepEqual(capturedConfig.pluginDirectories, []);
  assert.equal(capturedConfig.remoteSession, "off");
  assert.equal(capturedConfig.enableSessionTelemetry, false);

  await session.run("first turn", { timeoutMs: 42_000 });
  await session.run("feedback turn", { timeoutMs: 43_000 });
  assert.deepEqual(sent, [
    { prompt: "first turn", timeout: 42_000 },
    { prompt: "feedback turn", timeout: 43_000 },
  ]);
  assert.equal(reads, 2);
  assert.deepEqual(
    contexts.map(({ provider, toolName, toolCallId }) => ({ provider, toolName, toolCallId })),
    [
      { provider: "copilot", toolName: "read_evidence", toolCallId: "read-1" },
      { provider: "copilot", toolName: "submit_result", toolCallId: "submit-1" },
      { provider: "copilot", toolName: "read_evidence", toolCallId: "read-2" },
      { provider: "copilot", toolName: "submit_result", toolCallId: "submit-2" },
    ],
  );
  assert.ok(contexts.every((context) => context.signal.aborted));
  assert.deepEqual(postCompletionResults, [
    {
      textResultForLlm: "The validated submission has already completed this turn.",
      resultType: "rejected",
      error: "The validated submission has already completed this turn.",
    },
    {
      textResultForLlm: "The validated submission has already completed this turn.",
      resultType: "rejected",
      error: "The validated submission has already completed this turn.",
    },
  ]);

  assert.equal(aborts, 2, "each validated submission reclaims any continuing SDK turn");
  await session.abort();
  assert.equal(aborts, 2, "an idle session does not send an additional provider abort");
  await session.dispose();
  await session.dispose();
  await runtime.dispose();
  await runtime.dispose();
  assert.equal(disconnects, 1);
  assert.equal(stops, 1);
});

test("Copilot sessions require a unique allowlist and at least one completion tool", async () => {
  let starts = 0;
  const client: CopilotClientPort = {
    async start() {
      starts += 1;
    },
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      throw new Error("not reached");
    },
  };
  const runtime = new CopilotAgentRuntime("Validation", () => client);
  const ordinary: AgentTool = {
    name: "read",
    description: "read",
    parameters: {},
    handler: () => "read",
  };

  await assert.rejects(
    runtime.createSession({ systemInstructions: "test", tools: [ordinary] }),
    (error) => assertRuntimeError(error, "invalid_configuration"),
  );
  await assert.rejects(
    runtime.createSession({
      systemInstructions: "test",
      tools: [submitTool(), submitTool()],
    }),
    (error) => assertRuntimeError(error, "invalid_configuration"),
  );
  assert.equal(starts, 0, "invalid configuration fails before starting the provider");
  await runtime.dispose();
});

test("Copilot selects and caches the first enabled vision model when none is supplied", async () => {
  let modelLists = 0;
  const sessionModels: Array<string | undefined> = [];
  let disconnects = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      modelLists += 1;
      return [
        model("disabled-vision", { enabled: false, vision: true }),
        model("text-only"),
        model("preferred-vision", { vision: true }),
        model("second-vision", { vision: true }),
      ];
    },
    async createSession(config) {
      sessionModels.push(config.model);
      return {
        async sendAndWait() {},
        async abort() {},
        async disconnect() {
          disconnects += 1;
        },
      };
    },
  };
  const runtime = new CopilotAgentRuntime("VisionSelection", () => client);

  const [firstModels, secondModels] = await Promise.all([
    runtime.listModels(),
    runtime.listModels(),
  ]);
  assert.deepEqual(firstModels, secondModels);
  assert.equal(modelLists, 1);

  const automatic = await runtime.createSession({
    systemInstructions: "test",
    tools: [submitTool()],
  });
  const explicit = await runtime.createSession({
    systemInstructions: "test",
    tools: [submitTool()],
    model: "text-only",
  });
  assert.deepEqual(sessionModels, ["preferred-vision", "text-only"]);
  assert.equal(modelLists, 1, "session creation reuses the race-safe model snapshot");
  await automatic.dispose();
  await explicit.dispose();
  await runtime.dispose();
  assert.equal(disconnects, 2);
});

test("parallel SDK tool dispatch is serialized behind the completion boundary", async () => {
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  let sideEffects = 0;
  const observed: unknown[] = [];
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          const submit = config?.tools?.find((tool) => tool.name === "submit_result");
          const sideEffect = config?.tools?.find((tool) => tool.name === "side_effect");
          assert.ok(submit?.handler);
          assert.ok(sideEffect?.handler);
          observed.push(...await Promise.all([
            submit.handler({}, invocation("submit_result", "complete-first")),
            sideEffect.handler({}, invocation("side_effect", "queued-second")),
          ]));
        },
        async abort() {},
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("ParallelTools", () => client);
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [
      submitTool(),
      {
        name: "side_effect",
        description: "must not run after completion",
        parameters: {},
        handler() {
          sideEffects += 1;
          return "unexpected";
        },
      },
    ],
  });

  await session.run("run", { timeoutMs: 1_000 });
  assert.equal(sideEffects, 0);
  assert.deepEqual(observed[1], {
    textResultForLlm: "The validated submission has already completed this turn.",
    resultType: "rejected",
    error: "The validated submission has already completed this turn.",
  });
  await runtime.dispose();
});

test("a validated completion ends a run even when the SDK never becomes idle", async () => {
  const providerTurn = deferred<void>();
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  let aborts = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          const submit = config?.tools?.find((tool) => tool.name === "submit_result");
          assert.ok(submit?.handler);
          await submit.handler({}, invocation("submit_result", "complete"));
          return providerTurn.promise;
        },
        async abort() {
          aborts += 1;
        },
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("CompletionBoundary", () => client, {
    cleanupMs: 5,
  });
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [submitTool()],
  });

  await session.run("complete", { timeoutMs: 10_000 });
  assert.equal(aborts, 1, "provider work is aborted after the validated submission");
  await assert.rejects(session.run("blocked until SDK settles", { timeoutMs: 1_000 }), (error) =>
    assertRuntimeError(error, "session_failed"),
  );
  providerTurn.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.dispose();
});

test("a successful completion tool is mandatory and tool failures are sanitized", async () => {
  const providerResults: unknown[] = [];
  const secret = "sk-secret-tool-payload";
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          const failing = config?.tools?.find((tool) => tool.name === "failing_tool");
          assert.ok(failing?.handler);
          providerResults.push(
            await failing.handler({ secret }, invocation("failing_tool", "call-secret")),
          );
        },
        async abort() {},
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("ToolFailure", () => client);
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [
      {
        name: "failing_tool",
        description: "fails",
        parameters: {},
        handler() {
          throw new Error(secret);
        },
      },
      submitTool(),
    ],
  });

  await assert.rejects(session.run("run", { timeoutMs: 1_000 }), (error) => {
    assertRuntimeError(error, "tool_failed");
    assert.doesNotMatch((error as AgentRuntimeError).message, new RegExp(secret));
    return true;
  });
  assert.deepEqual(providerResults, [
    {
      textResultForLlm: "The custom tool could not complete.",
      resultType: "failure",
      error: "The custom tool could not complete.",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(providerResults), new RegExp(secret));
  await runtime.dispose();
});

test("schema-invalid SDK arguments are rejected before the custom handler runs", async () => {
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  let protectedHandlerCalls = 0;
  let invalidResult: unknown;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          const protectedTool = config?.tools?.find((tool) => tool.name === "protected_tool");
          const submit = config?.tools?.find((tool) => tool.name === "submit_result");
          assert.ok(protectedTool?.handler);
          assert.ok(submit?.handler);
          invalidResult = await protectedTool.handler(
            { value: 123 },
            invocation("protected_tool", "invalid-args"),
          );
          await submit.handler({}, invocation("submit_result", "valid-submit"));
        },
        async abort() {},
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("SchemaValidation", () => client);
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [
      {
        name: "protected_tool",
        description: "accepts a bounded string",
        parameters: {
          type: "object",
          properties: { value: { type: "string", maxLength: 10 } },
          required: ["value"],
          additionalProperties: false,
        },
        handler() {
          protectedHandlerCalls += 1;
          return "unexpected";
        },
      },
      submitTool(),
    ],
  });

  await session.run("run", { timeoutMs: 1_000 });
  assert.equal(protectedHandlerCalls, 0);
  assert.deepEqual(invalidResult, {
    textResultForLlm:
      "The tool arguments did not match the supplied schema. Return corrected arguments.",
    resultType: "failure",
    error: "The tool arguments did not match the supplied schema. Return corrected arguments.",
  });
  await runtime.dispose();
});

test("cancellation reaches tool context, aborts the provider once, and preserves the session", async () => {
  const contextReady = deferred<AgentToolExecutionContext>();
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  let turns = 0;
  let aborts = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          turns += 1;
          const submit = config?.tools?.find((tool) => tool.name === "submit_result");
          assert.ok(submit?.handler);
          await submit.handler({}, invocation("submit_result", `submit-${turns}`));
        },
        async abort() {
          aborts += 1;
        },
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("Cancellation", () => client);
  let first = true;
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [
      submitTool(async (_input, context) => {
        if (!first) return { textResultForLlm: "accepted", resultType: "success" };
        first = false;
        contextReady.resolve(context);
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { textResultForLlm: "too late", resultType: "success" };
      }),
    ],
  });

  const caller = new AbortController();
  const cancelledRun = session.run("cancel me", { timeoutMs: 10_000, signal: caller.signal });
  const context = await contextReady.promise;
  caller.abort();
  await assert.rejects(cancelledRun, (error) => assertRuntimeError(error, "aborted"));
  assert.equal(context.signal.aborted, true);
  assert.equal(aborts, 1);

  await session.run("reuse stateful session", { timeoutMs: 1_000 });
  assert.equal(turns, 2);
  assert.equal(aborts, 2, "the successful completion also reclaims its provider turn");
  await runtime.dispose();
});

test("session abort, concurrent-run rejection, and turn timeout are deterministic", async () => {
  const entered = deferred<void>();
  let aborts = 0;
  let settleTurn: (() => void) | null = null;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      return {
        async sendAndWait() {
          entered.resolve();
          await new Promise<void>((resolve) => {
            settleTurn = resolve;
          });
        },
        async abort() {
          aborts += 1;
          const settle = settleTurn;
          settleTurn = null;
          settle?.();
        },
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("Abort", () => client);
  const session = await runtime.createSession({ systemInstructions: "test", tools: [submitTool()] });
  const active = session.run("active", { timeoutMs: 10_000 });
  await entered.promise;
  await assert.rejects(
    session.run("overlap", { timeoutMs: 1_000 }),
    (error) => assertRuntimeError(error, "session_failed"),
  );
  await session.abort();
  await assert.rejects(active, (error) => assertRuntimeError(error, "aborted"));
  assert.equal(aborts, 1);

  await assert.rejects(session.run("timeout", { timeoutMs: 5 }), (error) =>
    assertRuntimeError(error, "timeout"),
  );
  assert.equal(aborts, 2);
  await runtime.dispose();
});

test("a timed-out provider turn is quarantined so stale tools cannot bind to a new run", async () => {
  const firstProviderTurn = deferred<void>();
  let config: Parameters<CopilotClientPort["createSession"]>[0] | undefined;
  let providerTurns = 0;
  let submissions = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession(value) {
      config = value;
      return {
        async sendAndWait() {
          providerTurns += 1;
          if (providerTurns === 1) return firstProviderTurn.promise;
          const submit = config?.tools?.find((tool) => tool.name === "submit_result");
          assert.ok(submit?.handler);
          await submit.handler({}, invocation("submit_result", "fresh-submit"));
        },
        async abort() {},
        async disconnect() {},
      };
    },
  };
  const runtime = new CopilotAgentRuntime("StaleTurn", () => client, { cleanupMs: 5 });
  const session = await runtime.createSession({
    systemInstructions: "test",
    tools: [submitTool(() => {
      submissions += 1;
      return { textResultForLlm: "accepted", resultType: "success" };
    })],
  });

  await assert.rejects(session.run("times out", { timeoutMs: 5 }), (error) =>
    assertRuntimeError(error, "timeout"),
  );
  await assert.rejects(session.run("must stay blocked", { timeoutMs: 1_000 }), (error) =>
    assertRuntimeError(error, "session_failed"),
  );

  const staleSubmit = config?.tools?.find((tool) => tool.name === "submit_result");
  assert.ok(staleSubmit?.handler);
  assert.deepEqual(
    await staleSubmit.handler({}, invocation("submit_result", "stale-submit")),
    {
      textResultForLlm: "The tool call arrived outside an active turn.",
      resultType: "rejected",
      error: "The tool call arrived outside an active turn.",
    },
  );
  assert.equal(submissions, 0);

  firstProviderTurn.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await session.run("fresh turn", { timeoutMs: 1_000 });
  assert.equal(submissions, 1);
  await runtime.dispose();
});

test("signed-out startup retries and raw provider errors never escape", async () => {
  let clients = 0;
  let stops = 0;
  const runtime = new CopilotAgentRuntime("SignedOut", () => {
    clients += 1;
    return {
      async start() {},
      async stop() {
        stops += 1;
      },
      async getAuthStatus() {
        return { isAuthenticated: false, statusMessage: "secret auth response" };
      },
      async listModels() {
        return [];
      },
      async createSession() {
        throw new Error("not reached");
      },
    };
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(runtime.checkConnection(), (error) => {
      assertRuntimeError(error, "authentication_required");
      assert.equal((error as AgentRuntimeError).message, COPILOT_SIGNED_OUT_ERROR);
      assert.doesNotMatch((error as AgentRuntimeError).message, /secret/);
      return true;
    });
  }
  assert.equal(clients, 2);
  assert.equal(stops, 2);
  await runtime.dispose();

  const secret = "ghp_provider_raw_secret";
  const failed = new CopilotAgentRuntime("RawFailure", () => ({
    async start() {
      throw new Error(`startup response contained ${secret}`);
    },
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      throw new Error("not reached");
    },
  }));
  await assert.rejects(failed.checkConnection(), (error) => {
    assertRuntimeError(error, "connection_failed");
    assert.doesNotMatch((error as AgentRuntimeError).message, new RegExp(secret));
    assert.equal(JSON.stringify(error).includes(secret), false);
    return true;
  });
  await failed.dispose();
});

test("SDK stop errors trigger forceStop without exposing cleanup diagnostics", async () => {
  const secret = "cleanup-secret-response";
  let gracefulStops = 0;
  let forcedStops = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {
      gracefulStops += 1;
      return [new Error(secret)];
    },
    async forceStop() {
      forcedStops += 1;
    },
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      throw new Error("not reached");
    },
  };
  const runtime = new CopilotAgentRuntime("StopErrors", () => client, { cleanupMs: 5 });
  await runtime.checkConnection();
  await runtime.dispose();
  assert.equal(gracefulStops, 1);
  assert.equal(forcedStops, 1);
});

test("dispose during startup force-stops a client again after late startup", async () => {
  const start = deferred<void>();
  let stops = 0;
  let authChecks = 0;
  const runtime = new CopilotAgentRuntime("StartupRace", () => ({
    async start() {
      await start.promise;
    },
    async stop() {
      stops += 1;
    },
    async getAuthStatus() {
      authChecks += 1;
      return { isAuthenticated: true };
    },
    async listModels() {
      return [];
    },
    async createSession() {
      throw new Error("not reached");
    },
  }));

  const connecting = runtime.checkConnection();
  await runtime.dispose();
  await assert.rejects(connecting, (error) => assertRuntimeError(error, "aborted"));
  assert.equal(authChecks, 0, "dispose releases the caller before a stuck startup settles");
  start.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stops, 2, "late startup receives a second stop after the early disposal stop");
  assert.equal(authChecks, 0, "a disposed startup never proceeds into authentication");
  await assert.rejects(runtime.checkConnection(), (error) =>
    assertRuntimeError(error, "session_failed"),
  );
});

test("startup timeout is not defeated by a hanging provider stop", async () => {
  const never = new Promise<never>(() => undefined);
  let stops = 0;
  const runtime = new CopilotAgentRuntime(
    "HangingStop",
    () => ({
      async start() {
        return never;
      },
      async stop() {
        stops += 1;
        return never;
      },
      async getAuthStatus() {
        return { isAuthenticated: true };
      },
      async listModels() {
        return [];
      },
      async createSession() {
        throw new Error("not reached");
      },
    }),
    { startupMs: 5, cleanupMs: 5 },
  );

  await assert.rejects(runtime.checkConnection(), (error) =>
    assertRuntimeError(error, "timeout"),
  );
  assert.equal(stops, 2, "a hanging graceful stop is retried when forceStop is unavailable");
  await runtime.dispose();
});

test("session creation timeout and runtime disposal clean up late SDK sessions", async () => {
  for (const scenario of ["timeout", "dispose"] as const) {
    const created = deferred<void>();
    const raw = deferred<{
      sendAndWait(): Promise<void>;
      abort(): Promise<void>;
      disconnect(): Promise<void>;
    }>();
    let disconnects = 0;
    const client: CopilotClientPort = {
      async start() {},
      async stop() {},
      async getAuthStatus() {
        return { isAuthenticated: true };
      },
      async listModels() {
        return [];
      },
      async createSession() {
        created.resolve();
        return raw.promise;
      },
    };
    const runtime = new CopilotAgentRuntime(
      `Create-${scenario}`,
      () => client,
      { sessionCreateMs: scenario === "timeout" ? 5 : 10_000 },
    );
    const creating = runtime.createSession({
      systemInstructions: "test",
      tools: [submitTool()],
    });
    await created.promise;
    if (scenario === "dispose") await runtime.dispose();
    await assert.rejects(creating, (error) =>
      assertRuntimeError(error, scenario === "timeout" ? "timeout" : "aborted"),
    );
    raw.resolve({
      async sendAndWait() {},
      async abort() {},
      async disconnect() {
        disconnects += 1;
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(disconnects, 1);
    await runtime.dispose();
  }
});

test("session creation deadline also bounds implicit vision-model discovery", async () => {
  const never = new Promise<never>(() => undefined);
  let creates = 0;
  const client: CopilotClientPort = {
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: true };
    },
    async listModels() {
      return never;
    },
    async createSession() {
      creates += 1;
      throw new Error("must not create after model discovery consumed the deadline");
    },
  };
  const runtime = new CopilotAgentRuntime(
    "ModelDiscoveryTimeout",
    () => client,
    { sessionCreateMs: 5, cleanupMs: 5 },
  );

  await assert.rejects(
    runtime.createSession({ systemInstructions: "test", tools: [submitTool()] }),
    (error) => assertRuntimeError(error, "timeout"),
  );
  assert.equal(creates, 0);
  await runtime.dispose();
});
