import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type {
  AgentConnectionStatus,
  AgentRunOptions,
  AgentRuntime,
  AgentSession,
  AgentSessionOptions,
} from "./agent-runtime/types";
import { ProviderController, type RuntimeConsumer } from "./provider-controller";
import { AgentSettingsStore } from "./provider-settings-store";
import type { AgentRuntimeConfiguration } from "./provider-runtime";

class MockRuntime implements AgentRuntime {
  readonly capabilities = Object.freeze({ vision: false });
  checked = 0;
  disposed = false;

  constructor(
    readonly id: "copilot" | "openai-compatible",
    readonly tag: string,
    private readonly connectionError?: Error,
  ) {}

  async checkConnection(): Promise<AgentConnectionStatus> {
    this.checked += 1;
    if (this.connectionError) throw this.connectionError;
    return { connected: true };
  }

  async createSession(_options: AgentSessionOptions): Promise<AgentSession> {
    return {
      run: async (_prompt: string, _options: AgentRunOptions) => undefined,
      abort: async () => undefined,
      dispose: async () => undefined,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

class MockConsumer implements RuntimeConsumer {
  busy = false;
  prepared = 0;
  commits = 0;

  constructor(public runtime: AgentRuntime) {}

  isBusy(): boolean { return this.busy; }
  async prepareRuntimeSwap(): Promise<void> { this.prepared += 1; }
  commitRuntimeSwap(next: AgentRuntime): AgentRuntime {
    const previous = this.runtime;
    this.runtime = next;
    this.commits += 1;
    return previous;
  }
}

function harness(options: { secretPath?: string; hasWorkflowActivity?: () => boolean } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-controller-"));
  const configPath = path.join(root, "agent-provider.json");
  const store = new AgentSettingsStore({
    configPath,
    secretPath: options.secretPath ?? path.join(root, "agent-provider.secrets.json"),
    codec: {
      available: () => true,
      encrypt: (value) => Buffer.from(`cipher:${value}`),
      decrypt: (value) => value.toString().replace(/^cipher:/, ""),
    },
    env: {},
  });
  const initial = new MockRuntime("copilot", "initial");
  const consumers = [new MockConsumer(initial), new MockConsumer(initial), new MockConsumer(initial)];
  const created: MockRuntime[] = [];
  const factory = (config: AgentRuntimeConfiguration): AgentRuntime => {
    const tag = config.provider === "copilot" ? "copilot" : config.baseUrl;
    const runtime = new MockRuntime(config.provider, tag);
    created.push(runtime);
    return runtime;
  };
  return {
    root,
    configPath,
    store,
    initial,
    consumers,
    created,
    controller: new ProviderController(
      store,
      consumers,
      factory,
      options.hasWorkflowActivity,
    ),
  };
}

const custom = (baseUrl: string) => ({
  provider: "openai-compatible" as const,
  protocol: "chat-completions" as const,
  baseUrl,
  model: "model-a",
  vision: false,
});

test("Copilot to custom, custom A to B, and custom to Copilot switch all consumers together", async () => {
  const h = harness();
  try {
    const a = await h.controller.save(custom("https://a.example.test/v1"));
    assert.equal(a.provider, "openai-compatible");
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.created[0]));
    assert.equal(h.created[0].checked, 1);
    assert.equal(h.initial.disposed, true);

    const oldA = h.created[0];
    const b = await h.controller.save(custom("https://b.example.test/v1"));
    assert.equal(b.destination.origin, "https://b.example.test");
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.created[1]));
    assert.equal(oldA.disposed, true);

    const oldB = h.created[1];
    const copilot = await h.controller.save({
      provider: "copilot",
      baseUrl: "",
      model: "",
      vision: false,
    });
    assert.equal(copilot.provider, "copilot");
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.created[2]));
    assert.equal(oldB.disposed, true);
    assert.equal(h.consumers.every((consumer) => consumer.prepared === 3), true);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a switch is refused while any workflow is active", async () => {
  const h = harness();
  try {
    h.consumers[1].busy = true;
    await assert.rejects(
      h.controller.save(custom("https://busy.example.test/v1")),
      /current analysis or build/,
    );
    assert.equal(h.created.length, 0);
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.initial));
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a switch is refused while a workflow is in its pre-send scan", async () => {
  let scanning = true;
  const h = harness({ hasWorkflowActivity: () => scanning });
  try {
    await assert.rejects(
      h.controller.save(custom("https://scan-race.example.test/v1")),
      /current analysis or build/,
    );
    assert.equal(h.created.length, 0);
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.initial));

    scanning = false;
    const saved = await h.controller.save(custom("https://scan-race.example.test/v1"));
    assert.equal(saved.provider, "openai-compatible");
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("failed validation and failed runtime activation preserve the active provider", async () => {
  const h = harness();
  try {
    await assert.rejects(
      h.controller.save(custom("http://public.example.test/v1")),
    );
    assert.equal(h.created.length, 0);

    const failingFactory = (config: AgentRuntimeConfiguration): AgentRuntime => {
      const failed = new MockRuntime(config.provider, "failed", new Error("synthetic activation failed"));
      h.created.push(failed);
      return failed;
    };
    const controller = new ProviderController(h.store, h.consumers, failingFactory);
    await assert.rejects(
      controller.save(custom("https://failure.example.test/v1")),
      /synthetic activation failed/,
    );
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.initial));
    assert.equal(h.store.snapshot().provider, "copilot");
    assert.equal(h.created.at(-1)?.disposed, true);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a runtime-factory exception never leaves provider switching wedged", async () => {
  const h = harness();
  try {
    const controller = new ProviderController(h.store, h.consumers, () => {
      throw new Error("factory rejected configuration");
    });
    await assert.rejects(
      controller.save(custom("https://factory.example.test/v1")),
      /factory rejected configuration/,
    );
    assert.equal(controller.isSwitching(), false);
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.initial));
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a persistence failure rolls every consumer back and disposes the staged runtime", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-controller-rollback-"));
  const blocker = path.join(root, "not-a-directory");
  writeFileSync(blocker, "blocked");
  const configPath = path.join(root, "agent-provider.json");
  const store = new AgentSettingsStore({
    configPath,
    secretPath: path.join(blocker, "secret.json"),
    codec: {
      available: () => true,
      encrypt: (value) => Buffer.from(value),
      decrypt: (value) => value.toString(),
    },
    env: {},
  });
  store.commitPrepared(store.prepare({
    provider: "copilot",
    baseUrl: "",
    model: "",
    vision: false,
  }));
  const priorText = readFileSync(configPath, "utf8");
  const initial = new MockRuntime("copilot", "initial");
  const consumers = [new MockConsumer(initial), new MockConsumer(initial), new MockConsumer(initial)];
  let staged: MockRuntime | undefined;
  const controller = new ProviderController(store, consumers, (config) => {
    staged = new MockRuntime(config.provider, "staged");
    return staged;
  });
  try {
    await assert.rejects(controller.save({
      ...custom("https://rollback.example.test/v1"),
      apiKey: "write-will-fail",
    }));
    assert.ok(consumers.every((consumer) => consumer.runtime === initial));
    assert.equal(staged?.disposed, true);
    assert.equal(initial.disposed, false);
    assert.equal(readFileSync(configPath, "utf8"), priorText);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("connection testing uses a synthetic runtime without changing active settings", async () => {
  const h = harness();
  try {
    const result = await h.controller.test(custom("https://probe.example.test/v1"));
    assert.equal(result.ok, true);
    assert.match(result.message, /synthetic function-call probe/);
    assert.equal(h.created[0].checked, 1);
    assert.equal(h.created[0].disposed, true);
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.initial));
    assert.equal(h.store.snapshot().provider, "copilot");
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("connection-test failures never expose provider or malformed-input details", async () => {
  const h = harness();
  const canary = "provider-settings-secret-canary";
  try {
    const malformed = {
      ...custom("https://probe.example.test/v1"),
      [canary]: canary,
    };
    const malformedResult = await h.controller.test(malformed);
    assert.equal(malformedResult.ok, false);
    assert.equal(malformedResult.message, "The provider connection test could not be completed.");
    assert.equal(malformedResult.message.includes(canary), false);

    const failing = new ProviderController(h.store, h.consumers, (config) =>
      new MockRuntime(config.provider, "failed", new Error(canary)));
    const providerResult = await failing.test(custom("https://probe.example.test/v1"));
    assert.equal(providerResult.ok, false);
    assert.equal(providerResult.message, "The provider connection test could not be completed.");
    assert.equal(providerResult.message.includes(canary), false);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("switching stays true until the old runtime is disposed", async () => {
  const h = harness();
  let releaseDisposal!: () => void;
  let markDisposalStarted!: () => void;
  const disposalHold = new Promise<void>((resolve) => { releaseDisposal = resolve; });
  const disposalStarted = new Promise<void>((resolve) => { markDisposalStarted = resolve; });
  h.initial.dispose = async () => {
    h.initial.disposed = true;
    markDisposalStarted();
    await disposalHold;
  };
  try {
    const pending = h.controller.save(custom("https://slow-cleanup.example.test/v1"));
    await disposalStarted;
    assert.equal(h.controller.isSwitching(), true);
    assert.ok(h.consumers.every((consumer) => consumer.runtime === h.created[0]));
    releaseDisposal();
    await pending;
    assert.equal(h.controller.isSwitching(), false);
  } finally {
    releaseDisposal();
    rmSync(h.root, { recursive: true, force: true });
  }
});
