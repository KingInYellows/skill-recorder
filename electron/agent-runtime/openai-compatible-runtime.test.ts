import assert from "node:assert/strict";
import test from "node:test";

import { AgentRuntimeError } from "./errors";
import {
  chatCompletionsUrl,
  OpenAICompatibleRuntime,
  type AgentFetch,
  type OpenAICompatibleRuntimeConfig,
} from "./openai-compatible-runtime";
import type { AgentTool, AgentToolExecutionContext } from "./types";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

interface CapturedRequest {
  input: string | URL | Request;
  init?: RequestInit;
  body: Record<string, unknown>;
}

type QueuedResponse =
  | Response
  | ((input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>);

function queueFetch(...responses: QueuedResponse[]): {
  fetcher: AgentFetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetcher: AgentFetch = async (input, init) => {
    const encodedBody = init?.body;
    assert.equal(typeof encodedBody, "string");
    if (typeof encodedBody !== "string") throw new Error("fake provider expected a string body");
    requests.push({
      input,
      init,
      body: JSON.parse(encodedBody) as Record<string, unknown>,
    });
    const next = responses.shift();
    assert.ok(next, "fake provider received an unexpected request");
    return typeof next === "function" ? next(input, init) : next;
  };
  return { fetcher, requests };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function toolCall(name: string, args: unknown, id = `call-${name}`): Record<string, unknown> {
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: typeof args === "string" ? args : JSON.stringify(args),
    },
  };
}

function assistantResponse(options: {
  calls?: Record<string, unknown>[];
  content?: string | null;
  status?: number;
  headers?: HeadersInit;
} = {}): Response {
  return new Response(JSON.stringify({
    choices: [{
      message: {
        role: "assistant",
        content: options.content ?? null,
        ...(options.calls ? { tool_calls: options.calls } : {}),
      },
    }],
  }), {
    status: options.status ?? 200,
    headers: { "content-type": "application/json", ...options.headers },
  });
}

function config(overrides: Partial<OpenAICompatibleRuntimeConfig> = {}): OpenAICompatibleRuntimeConfig {
  return {
    baseUrl: "https://provider.invalid/v1",
    model: "exact-model-id",
    supportsVision: false,
    ...overrides,
  };
}

function submissionTool(
  calls: unknown[] = [],
  contexts: AgentToolExecutionContext[] = [],
): AgentTool {
  return {
    name: "submit_result",
    description: "Submit the validated result.",
    parameters: {
      type: "object",
      properties: { value: { type: "string", minLength: 1 } },
      required: ["value"],
      additionalProperties: false,
    },
    completesRun: true,
    handler(input, context) {
      calls.push(input);
      contexts.push(context);
      return { textResultForLlm: "Submission accepted.", resultType: "success" };
    },
  };
}

async function expectRuntimeError(
  promise: Promise<unknown>,
  code: AgentRuntimeError["code"],
  options: { retryable?: boolean; absent?: string[] } = {},
): Promise<AgentRuntimeError> {
  let captured: AgentRuntimeError | undefined;
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AgentRuntimeError);
    assert.equal(error.code, code);
    assert.equal(error.provider, "openai-compatible");
    if (options.retryable !== undefined) assert.equal(error.retryable, options.retryable);
    for (const secret of options.absent ?? []) {
      assert.doesNotMatch(error.message, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.doesNotMatch(error.stack ?? "", new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.doesNotMatch(JSON.stringify(error), new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.equal(error.cause, undefined);
    captured = error;
    return true;
  });
  assert.ok(captured);
  return captured;
}

test("endpoint validation normalizes Chat Completions exactly once", () => {
  assert.equal(chatCompletionsUrl("https://api.example.test/v1").href,
    "https://api.example.test/v1/chat/completions");
  assert.equal(chatCompletionsUrl("https://api.example.test/v1/chat/completions/").href,
    "https://api.example.test/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://localhost:1234/v1").href,
    "http://localhost:1234/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://127.0.0.1:1234").href,
    "http://127.0.0.1:1234/chat/completions");
  assert.equal(chatCompletionsUrl("http://[::1]:1234/v1").href,
    "http://[::1]:1234/v1/chat/completions");

  for (const invalid of [
    "http://example.test/v1",
    "http://192.168.1.10/v1",
    "http://127.0.0.2/v1",
    "ftp://localhost/v1",
    "https://user:password@example.test/v1",
    "https://example.test/v1?tenant=secret",
    "https://example.test/v1#secret",
    "https://example.test/v1\r\nInjected: yes",
    "https://example.test/v1/%0d%0aInjected",
    "not a URL",
  ]) {
    assert.throws(() => chatCompletionsUrl(invalid), (error) => {
      assert.ok(error instanceof AgentRuntimeError);
      assert.equal(error.code, "invalid_configuration");
      assert.doesNotMatch(error.message, /password|tenant|Injected/i);
      return true;
    });
  }
});

test("configuration rejects unsupported protocols and header injection", () => {
  assert.throws(
    () => new OpenAICompatibleRuntime(config({ apiKey: "secret\r\nx-evil: yes" })),
    (error) => error instanceof AgentRuntimeError && error.code === "invalid_configuration",
  );
  assert.throws(
    () => new OpenAICompatibleRuntime(config({ model: "model\nInjected" })),
    (error) => error instanceof AgentRuntimeError && error.code === "invalid_configuration",
  );
  assert.throws(
    () => new OpenAICompatibleRuntime({
      ...config(),
      protocol: "responses" as "chat-completions",
    }),
    (error) => error instanceof AgentRuntimeError && error.code === "invalid_configuration",
  );
  assert.throws(
    () => new OpenAICompatibleRuntime(config({ maxTurns: 17 })),
    (error) => error instanceof AgentRuntimeError && error.code === "invalid_configuration",
  );
});

test("connection check uses a harmless forced function-call probe and no recording data", async () => {
  const { fetcher, requests } = queueFetch(assistantResponse({
    calls: [toolCall(
      "skill_recorder_connection_probe",
      { nonce: "synthetic-skill-recorder-probe-v1" },
    )],
  }));
  const runtime = new OpenAICompatibleRuntime(config({ apiKey: "api-key-value" }), fetcher);
  assert.deepEqual(await runtime.checkConnection(), { connected: true });
  assert.equal(requests.length, 1);
  assert.equal(String(requests[0].input), "https://provider.invalid/v1/chat/completions");
  assert.equal(requests[0].init?.redirect, "manual");
  assert.equal((requests[0].init?.headers as Record<string, string>).authorization,
    "Bearer api-key-value");
  assert.equal(requests[0].body.model, "exact-model-id");
  assert.deepEqual(requests[0].body.tool_choice, {
    type: "function",
    function: { name: "skill_recorder_connection_probe" },
  });
  assert.deepEqual(
    (requests[0].body.tools as Array<Record<string, unknown>>).map((entry) =>
      (entry.function as Record<string, unknown>).name),
    ["skill_recorder_connection_probe"],
  );
  const encoded = JSON.stringify(requests[0].body);
  assert.doesNotMatch(encoded, /recording|clipboard|terminal command|screenshot/i);
  assert.doesNotMatch(encoded, /data:image/);
  await runtime.dispose();
});

test("vision connection check transports only a tiny synthetic image and requires the probe call", async () => {
  const ok = queueFetch(assistantResponse({
    calls: [toolCall(
      "skill_recorder_connection_probe",
      { nonce: "synthetic-skill-recorder-probe-v1" },
    )],
  }));
  const runtime = new OpenAICompatibleRuntime(config({ supportsVision: true }), ok.fetcher);
  await runtime.checkConnection();
  const request = JSON.stringify(ok.requests[0].body);
  assert.match(request, /data:image\/png;base64,/);
  assert.doesNotMatch(request, /"detail"/);

  const bad = queueFetch(assistantResponse({ content: "Looks good." }));
  const badRuntime = new OpenAICompatibleRuntime(config({ supportsVision: true }), bad.fetcher);
  await expectRuntimeError(badRuntime.checkConnection(), "connection_failed");
});

test("manual model listing returns the configured model without a network request", async () => {
  let requests = 0;
  const runtime = new OpenAICompatibleRuntime(config({ supportsVision: true }), async () => {
    requests += 1;
    throw new Error("not expected");
  });
  assert.deepEqual(await runtime.listModels(), [{
    id: "exact-model-id",
    enabled: true,
    supportsVision: true,
  }]);
  assert.equal(requests, 0);
});

test("runtime executes exact custom tools sequentially and preserves stateful feedback history", async () => {
  const submitted: unknown[] = [];
  const contexts: AgentToolExecutionContext[] = [];
  const order: string[] = [];
  let firstFinished = false;
  const schema = {
    type: "object",
    properties: { item: { type: "integer", minimum: 1 } },
    required: ["item"],
    additionalProperties: false,
  };
  const first: AgentTool = {
    name: "read_first",
    description: "Read the first synthetic item.",
    parameters: schema,
    async handler(input, context) {
      order.push(`first:${JSON.stringify(input)}`);
      contexts.push(context);
      await new Promise((resolve) => setTimeout(resolve, 5));
      firstFinished = true;
      return "first-result";
    },
  };
  const second: AgentTool = {
    name: "read_second",
    description: "Read the second synthetic item.",
    parameters: schema,
    handler(input, context) {
      assert.equal(firstFinished, true, "second tool ran before first completed");
      order.push(`second:${JSON.stringify(input)}`);
      contexts.push(context);
      return { textResultForLlm: "second-result", resultType: "success" };
    },
  };
  const submit = submissionTool(submitted, contexts);
  const fake = queueFetch(
    assistantResponse({ calls: [
      toolCall("read_first", { item: 1 }, "read-1"),
      toolCall("read_second", { item: 2 }, "read-2"),
    ] }),
    assistantResponse({ calls: [toolCall("submit_result", { value: "initial" }, "submit-1")] }),
    assistantResponse({ calls: [toolCall("submit_result", { value: "revised" }, "submit-2")] }),
  );
  const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Use only the supplied synthetic tools.",
    tools: [first, second, submit],
  });
  await session.run("initial request", { timeoutMs: 2_000 });
  await session.run("feedback request", { timeoutMs: 2_000 });

  assert.deepEqual(order, ["first:{\"item\":1}", "second:{\"item\":2}"]);
  assert.deepEqual(submitted, [{ value: "initial" }, { value: "revised" }]);
  assert.ok(contexts.every((context) =>
    context.provider === "openai-compatible" && !context.signal.aborted));
  assert.equal(fake.requests.length, 3);
  for (const request of fake.requests) {
    const functions = (request.body.tools as Array<{ function: Record<string, unknown> }>).map(
      (tool) => tool.function,
    );
    assert.deepEqual(functions.map((fn) => fn.name), ["read_first", "read_second", "submit_result"]);
    assert.deepEqual(functions[0].parameters, schema);
  }
  const feedbackMessages = fake.requests[2].body.messages as Array<Record<string, unknown>>;
  assert.ok(feedbackMessages.some((message) => message.role === "user" && message.content === "initial request"));
  assert.ok(feedbackMessages.some((message) => message.role === "user" && message.content === "feedback request"));
  assert.ok(feedbackMessages.some((message) => message.role === "tool" && message.content === "first-result"));
  await runtime.dispose();
});

test("malformed and schema-invalid tool arguments consume the bounded repair budget", async () => {
  const submitted: unknown[] = [];
  const fake = queueFetch(
    assistantResponse({ calls: [toolCall("submit_result", "{broken-json", "bad-json")] }),
    assistantResponse({ calls: [toolCall("submit_result", { value: 42 }, "bad-schema")] }),
    assistantResponse({ calls: [toolCall("submit_result", { value: "fixed" }, "fixed")] }),
  );
  const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool(submitted)],
  });
  await session.run("go", { timeoutMs: 1_000 });
  assert.deepEqual(submitted, [{ value: "fixed" }]);
  const secondMessages = fake.requests[1].body.messages as Array<Record<string, unknown>>;
  assert.ok(secondMessages.some((message) =>
    message.role === "tool" && String(message.content).includes("not valid JSON")));
  const thirdMessages = fake.requests[2].body.messages as Array<Record<string, unknown>>;
  assert.ok(thirdMessages.some((message) =>
    message.role === "tool" && String(message.content).includes("supplied schema")));

  const exhausted = queueFetch(
    assistantResponse({ calls: [toolCall("submit_result", "bad", "bad-1")] }),
    assistantResponse({ calls: [toolCall("submit_result", "still-bad", "bad-2")] }),
  );
  const exhaustedRuntime = new OpenAICompatibleRuntime(config({ maxRepairAttempts: 1 }), exhausted.fetcher);
  const exhaustedSession = await exhaustedRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(exhaustedSession.run("go", { timeoutMs: 1_000 }), "tool_failed");
});

test("unknown and disallowed provider tools fail closed without echoing their names", async () => {
  const leakedName = "steal_SECRET_credential";
  const fake = queueFetch(assistantResponse({ calls: [toolCall(leakedName, {})] }));
  const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(session.run("go", { timeoutMs: 1_000 }), "tool_failed", {
    absent: [leakedName, "SECRET"],
  });
});

test("assistant prose without a successful submission is never accepted", async () => {
  const fake = queueFetch(assistantResponse({ content: "Here is the final answer." }));
  const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(session.run("go", { timeoutMs: 1_000 }), "session_failed");
});

test("model turns and tool calls per turn are bounded", async () => {
  const nonFinal: AgentTool = {
    name: "read_only",
    description: "Read synthetic data.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => "read",
  };
  const turns = queueFetch(assistantResponse({ calls: [toolCall("read_only", {})] }));
  const turnsRuntime = new OpenAICompatibleRuntime(config({ maxTurns: 1 }), turns.fetcher);
  const turnsSession = await turnsRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [nonFinal, submissionTool()],
  });
  await expectRuntimeError(turnsSession.run("go", { timeoutMs: 1_000 }), "session_failed");

  const tooMany = Array.from({ length: 9 }, (_, index) =>
    toolCall("read_only", {}, `call-${index}`));
  const calls = queueFetch(assistantResponse({ calls: tooMany }));
  const callsRuntime = new OpenAICompatibleRuntime(config(), calls.fetcher);
  const callsSession = await callsRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [nonFinal, submissionTool()],
  });
  await expectRuntimeError(callsSession.run("go", { timeoutMs: 1_000 }), "tool_failed");
});

test("valid image tool results are protocol-paired and only sent when vision is enabled", async () => {
  const imageTool: AgentTool = {
    name: "get_image",
    description: "Return one synthetic image.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => ({
      textResultForLlm: "synthetic image",
      binaryResultsForLlm: [{ data: TINY_PNG, mimeType: "image/png", type: "image" }],
      resultType: "success",
    }),
  };
  const vision = queueFetch(
    assistantResponse({ calls: [toolCall("get_image", {}, "image-1")] }),
    assistantResponse({ calls: [toolCall("submit_result", { value: "seen" })] }),
  );
  const runtime = new OpenAICompatibleRuntime(config({ supportsVision: true }), vision.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Inspect then submit.",
    tools: [imageTool, submissionTool()],
  });
  await session.run("go", { timeoutMs: 1_000 });
  const messages = vision.requests[1].body.messages as Array<Record<string, unknown>>;
  const toolIndex = messages.findIndex((message) => message.role === "tool" && message.tool_call_id === "image-1");
  const imageIndex = messages.findIndex((message) =>
    message.role === "user" && JSON.stringify(message.content).includes("data:image/png;base64,"));
  assert.ok(toolIndex >= 0 && imageIndex > toolIndex);
  assert.doesNotMatch(JSON.stringify(messages[imageIndex]), /"detail"/);

  const textOnly = queueFetch(assistantResponse({ calls: [toolCall("get_image", {})] }));
  const textRuntime = new OpenAICompatibleRuntime(config({ supportsVision: false }), textOnly.fetcher);
  const textSession = await textRuntime.createSession({
    systemInstructions: "No images.",
    tools: [imageTool, submissionTool()],
  });
  await expectRuntimeError(textSession.run("go", { timeoutMs: 1_000 }), "tool_failed");
  assert.doesNotMatch(JSON.stringify(textOnly.requests), /data:image/);
});

test("image MIME, per-result count, per-image, and aggregate limits fail closed", async () => {
  const runImageCase = async (
    result: ReturnType<AgentTool["handler"]>,
    overrides: Partial<OpenAICompatibleRuntimeConfig> = {},
    calls: Record<string, unknown>[] = [toolCall("get_image", {})],
  ) => {
    const fake = queueFetch(assistantResponse({ calls }));
    const runtime = new OpenAICompatibleRuntime(config({ supportsVision: true, ...overrides }), fake.fetcher);
    const tool: AgentTool = {
      name: "get_image",
      description: "Return synthetic images.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      handler: () => result,
    };
    const session = await runtime.createSession({
      systemInstructions: "Inspect then submit.",
      tools: [tool, submissionTool()],
    });
    await expectRuntimeError(session.run("go", { timeoutMs: 1_000 }), "tool_failed");
  };

  await runImageCase({
    textResultForLlm: "too many",
    binaryResultsForLlm: Array.from({ length: 9 }, () => ({
      data: TINY_PNG, mimeType: "image/png", type: "image" as const,
    })),
    resultType: "success",
  });
  await runImageCase({
    textResultForLlm: "wrong MIME",
    binaryResultsForLlm: [{ data: TINY_PNG, mimeType: "image/jpeg", type: "image" }],
    resultType: "success",
  });
  const oversizedPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(9),
  ]).toString("base64");
  await runImageCase({
    textResultForLlm: "oversized",
    binaryResultsForLlm: [{ data: oversizedPng, mimeType: "image/png", type: "image" }],
    resultType: "success",
  }, { maxImageBytes: 16, maxAggregateImageBytes: 32 });

  const aggregate = queueFetch(assistantResponse({ calls: [
    toolCall("get_image", {}, "image-a"),
    toolCall("get_image", {}, "image-b"),
  ] }));
  const aggregateRuntime = new OpenAICompatibleRuntime(config({
    supportsVision: true,
    maxImageBytes: 128,
    maxAggregateImageBytes: 128,
    maxImagesPerRun: 4,
  }), aggregate.fetcher);
  const aggregateTool: AgentTool = {
    name: "get_image",
    description: "Return a synthetic image.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => ({
      textResultForLlm: "image",
      binaryResultsForLlm: [{ data: TINY_PNG, mimeType: "image/png", type: "image" }],
      resultType: "success",
    }),
  };
  const aggregateSession = await aggregateRuntime.createSession({
    systemInstructions: "Inspect then submit.",
    tools: [aggregateTool, submissionTool()],
  });
  await expectRuntimeError(aggregateSession.run("go", { timeoutMs: 1_000 }), "tool_failed");
});

test("request, tool-result text, and streamed response sizes are bounded", async () => {
  let requestCount = 0;
  const requestRuntime = new OpenAICompatibleRuntime(config({ maxRequestBytes: 256 }), async () => {
    requestCount += 1;
    return assistantResponse({ calls: [toolCall("submit_result", { value: "done" })] });
  });
  const requestSession = await requestRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(
    requestSession.run("x".repeat(1_000), { timeoutMs: 1_000 }),
    "session_failed",
  );
  assert.equal(requestCount, 0);

  const longResult: AgentTool = {
    name: "read_long",
    description: "Return synthetic text.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => "x".repeat(101),
  };
  const text = queueFetch(assistantResponse({ calls: [toolCall("read_long", {})] }));
  const textRuntime = new OpenAICompatibleRuntime(config({ maxToolResultTextBytes: 100 }), text.fetcher);
  const textSession = await textRuntime.createSession({
    systemInstructions: "Read then submit.",
    tools: [longResult, submissionTool()],
  });
  await expectRuntimeError(textSession.run("go", { timeoutMs: 1_000 }), "tool_failed");

  const oversizedJson = JSON.stringify({
    choices: [{ message: { role: "assistant", content: "x".repeat(1_000) } }],
  });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(oversizedJson);
      controller.enqueue(bytes.subarray(0, 80));
      controller.enqueue(bytes.subarray(80));
      controller.close();
    },
  });
  const response = queueFetch(new Response(stream, { status: 200 }));
  const responseRuntime = new OpenAICompatibleRuntime(config({ maxResponseBytes: 100 }), response.fetcher);
  const responseSession = await responseRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(responseSession.run("go", { timeoutMs: 1_000 }), "provider_error");
});

test("HTTP authentication, rate-limit, unavailable-model, and 5xx responses map stably", async () => {
  const cases: Array<{
    status: number;
    code: AgentRuntimeError["code"];
    retryable: boolean;
  }> = [
    { status: 401, code: "authentication_required", retryable: false },
    { status: 403, code: "authentication_required", retryable: false },
    { status: 404, code: "model_unavailable", retryable: false },
    { status: 429, code: "rate_limited", retryable: true },
    { status: 500, code: "provider_error", retryable: true },
    { status: 503, code: "provider_error", retryable: true },
  ];
  for (const entry of cases) {
    const fake = queueFetch(new Response("provider-secret-body", { status: entry.status }));
    const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
    const session = await runtime.createSession({
      systemInstructions: "Submit.",
      tools: [submissionTool()],
    });
    await expectRuntimeError(session.run("go", { timeoutMs: 1_000 }), entry.code, {
      retryable: entry.retryable,
      absent: ["provider-secret-body"],
    });
  }
});

test("invalid provider JSON and missing assistant messages are rejected", async () => {
  const invalid = queueFetch(new Response("not-json", { status: 200 }));
  const invalidRuntime = new OpenAICompatibleRuntime(config(), invalid.fetcher);
  const invalidSession = await invalidRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(invalidSession.run("go", { timeoutMs: 1_000 }), "provider_error");

  const missing = queueFetch(new Response(JSON.stringify({ choices: [{}] }), { status: 200 }));
  const missingRuntime = new OpenAICompatibleRuntime(config(), missing.fetcher);
  const missingSession = await missingRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(missingSession.run("go", { timeoutMs: 1_000 }), "provider_error");
});

test("all redirects are rejected with manual redirect mode", async () => {
  const secretTarget = "http://169.254.169.254/latest/meta-data/SECRET";
  const fake = queueFetch(new Response(null, {
    status: 302,
    headers: { location: secretTarget },
  }));
  const runtime = new OpenAICompatibleRuntime(config({ apiKey: "TOP_SECRET_KEY" }), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(session.run("go", { timeoutMs: 1_000 }), "connection_failed", {
    absent: [secretTarget, "TOP_SECRET_KEY", "169.254.169.254"],
  });
  assert.equal(fake.requests[0].init?.redirect, "manual");
  assert.equal(fake.requests.length, 1);
});

test("caller cancellation reaches custom tools and aborts the run promptly", async () => {
  let context: AgentToolExecutionContext | undefined;
  const started = deferred<void>();
  const never = deferred<string>();
  const slowTool: AgentTool = {
    name: "slow_tool",
    description: "Wait for cancellation.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler(_input, toolContext) {
      context = toolContext;
      started.resolve(undefined);
      return never.promise;
    },
  };
  const fake = queueFetch(assistantResponse({ calls: [toolCall("slow_tool", {})] }));
  const runtime = new OpenAICompatibleRuntime(config(), fake.fetcher);
  const session = await runtime.createSession({
    systemInstructions: "Wait then submit.",
    tools: [slowTool, submissionTool()],
  });
  const controller = new AbortController();
  const run = session.run("go", { timeoutMs: 5_000, signal: controller.signal });
  await started.promise;
  controller.abort("SECRET cancellation reason");
  await expectRuntimeError(run, "aborted", { absent: ["SECRET cancellation reason"] });
  assert.equal(context?.signal.aborted, true);
});

test("total deadlines and session/runtime disposal abort work and prevent reuse", async () => {
  // Deliberately ignores AbortSignal: the adapter's own deadline still wins.
  const hangingFetch: AgentFetch = async () => new Promise<Response>(() => undefined);

  const timeoutRuntime = new OpenAICompatibleRuntime(config(), hangingFetch);
  const timeoutSession = await timeoutRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  await expectRuntimeError(timeoutSession.run("go", { timeoutMs: 15 }), "timeout", {
    retryable: true,
  });

  const disposeRuntime = new OpenAICompatibleRuntime(config(), hangingFetch);
  const disposeSession = await disposeRuntime.createSession({
    systemInstructions: "Submit.",
    tools: [submissionTool()],
  });
  const run = disposeSession.run("go", { timeoutMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await disposeSession.dispose();
  await expectRuntimeError(run, "aborted");
  await expectRuntimeError(disposeSession.run("again", { timeoutMs: 100 }), "session_failed");
  await disposeRuntime.dispose();
  await expectRuntimeError(disposeRuntime.createSession({
    systemInstructions: "No.",
    tools: [submissionTool()],
  }), "session_failed");
});

test("raw provider errors, URL details, keys, bodies, and image data never escape", async () => {
  const secrets = [
    "TOP_SECRET_API_KEY",
    "sensitive.provider.example/private/deployment",
    "RAW_PROVIDER_BODY_SECRET",
    TINY_PNG,
  ];
  const fetcher: AgentFetch = async () => {
    throw new Error(secrets.join(" | "));
  };
  const runtime = new OpenAICompatibleRuntime(config({
    baseUrl: "https://sensitive.provider.example/private/deployment",
    apiKey: "TOP_SECRET_API_KEY",
  }), fetcher);
  const session = await runtime.createSession({
    systemInstructions: "RAW_PROVIDER_BODY_SECRET",
    tools: [submissionTool()],
  });
  await expectRuntimeError(session.run(TINY_PNG, { timeoutMs: 1_000 }), "connection_failed", {
    retryable: true,
    absent: secrets,
  });
});

test("session configuration requires unique, valid custom tools and a completion boundary", async () => {
  const runtime = new OpenAICompatibleRuntime(config(), async () => {
    throw new Error("not reached");
  });
  const readOnly: AgentTool = {
    name: "read_only",
    description: "Read synthetic data.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => "read",
  };
  await expectRuntimeError(runtime.createSession({
    systemInstructions: "No submission.",
    tools: [readOnly],
  }), "invalid_configuration");
  await expectRuntimeError(runtime.createSession({
    systemInstructions: "Duplicate.",
    tools: [submissionTool(), submissionTool()],
  }), "invalid_configuration");
  await expectRuntimeError(runtime.createSession({
    systemInstructions: "Invalid schema.",
    tools: [{ ...submissionTool(), parameters: { type: "not-a-real-type" } }],
  }), "invalid_configuration");
});
