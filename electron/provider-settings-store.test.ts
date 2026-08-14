import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AgentSettingsStore,
  safeStorageIsUsable,
  type SecretCodec,
} from "./provider-settings-store";

const codec = (available = true): SecretCodec => ({
  available: () => available,
  encrypt: (value) => Buffer.from(`encrypted:${value}`, "utf8"),
  decrypt: (value) => value.toString("utf8").replace(/^encrypted:/, ""),
});

function fixture(
  options: {
    codec?: SecretCodec;
    env?: NodeJS.ProcessEnv;
    secretPath?: string;
    secureStorageAvailable?: boolean;
  } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-settings-"));
  const configPath = path.join(root, "agent-provider.json");
  const secretPath = options.secretPath ?? path.join(root, "agent-provider.secrets.json");
  const store = new AgentSettingsStore({
    configPath,
    secretPath,
    codec: options.codec ?? codec(),
    ...(options.secureStorageAvailable === undefined
      ? {}
      : { secureStorageAvailable: options.secureStorageAvailable }),
    env: options.env ?? {},
  });
  return { root, configPath, secretPath, store };
}

const customInput = {
  provider: "openai-compatible" as const,
  protocol: "chat-completions" as const,
  baseUrl: "https://models.example.test/v1",
  model: "exact-model-id",
  vision: false,
};

test("settings default to Copilot with custom vision disabled", () => {
  const { root, store } = fixture();
  try {
    const settings = store.snapshot();
    assert.equal(settings.provider, "copilot");
    assert.equal(settings.vision, false);
    assert.equal(settings.destination.kind, "copilot-cloud");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a known native-storage capability avoids a startup credential probe", () => {
  const { root, store } = fixture({
    secureStorageAvailable: true,
    codec: {
      available: () => {
        throw new Error("native credential service should not be probed");
      },
      encrypt: (value) => Buffer.from(value, "utf8"),
      decrypt: () => {
        throw new Error("no stored key should be decrypted");
      },
    },
  });
  try {
    assert.equal(store.snapshot().secureStorageAvailable, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-secret settings and an encrypted key are stored separately", () => {
  const { root, configPath, secretPath, store } = fixture();
  const sentinel = "sk-secret-never-render";
  try {
    const prepared = store.prepare({ ...customInput, apiKey: sentinel });
    const snapshot = store.commitPrepared(prepared);
    const configText = readFileSync(configPath, "utf8");
    const secretText = readFileSync(secretPath, "utf8");
    assert.equal(configText.includes(sentinel), false);
    assert.equal(configText.includes("apiKey"), false);
    assert.equal(secretText.includes(sentinel), false);
    assert.equal(snapshot.hasApiKey, true);
    assert.equal(snapshot.apiKeySource, "secure-storage");
    assert.equal(JSON.stringify(snapshot).includes(sentinel), false);
    assert.equal("apiKey" in snapshot, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plaintext fallback is refused before any file is written", () => {
  const { root, configPath, store } = fixture({ codec: codec(false) });
  try {
    assert.throws(
      () => store.prepare({ ...customInput, apiKey: "must-not-land-on-disk" }),
      /Secure credential storage is unavailable/,
    );
    assert.throws(() => readFileSync(configPath), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("environment values have explicit precedence without exposing the key", () => {
  const env = {
    SKILL_RECORDER_AGENT_PROVIDER: "openai-compatible",
    SKILL_RECORDER_OPENAI_BASE_URL: "http://127.0.0.1:11434/v1",
    SKILL_RECORDER_MODEL: "env-model",
    SKILL_RECORDER_OPENAI_VISION: "true",
    SKILL_RECORDER_OPENAI_API_KEY: "environment-secret",
  };
  const { root, store } = fixture({ env });
  try {
    const snapshot = store.snapshot();
    assert.equal(snapshot.provider, "openai-compatible");
    assert.equal(snapshot.baseUrl, env.SKILL_RECORDER_OPENAI_BASE_URL);
    assert.equal(snapshot.model, "env-model");
    assert.equal(snapshot.vision, true);
    assert.equal(snapshot.apiKeySource, "environment");
    assert.deepEqual(snapshot.environmentOverrides, ["provider", "baseUrl", "model", "vision", "apiKey"]);
    assert.equal(snapshot.destination.kind, "loopback");
    assert.equal(JSON.stringify(snapshot).includes("environment-secret"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an endpoint-bound environment key does not decrypt an unused stored key", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-env-no-decrypt-"));
  const configPath = path.join(root, "agent-provider.json");
  const secretPath = path.join(root, "agent-provider.secrets.json");
  const baseUrl = "http://127.0.0.1:11434/v1";
  let decryptCalls = 0;
  writeFileSync(secretPath, JSON.stringify({
    version: 2,
    endpoint: "http://127.0.0.1:11434/v1/chat/completions",
    ciphertext: Buffer.from("unused-ciphertext", "utf8").toString("base64"),
  }));
  try {
    const store = new AgentSettingsStore({
      configPath,
      secretPath,
      codec: {
        available: () => true,
        encrypt: (value) => Buffer.from(value, "utf8"),
        decrypt: () => {
          decryptCalls += 1;
          throw new Error("stored credential should not be touched");
        },
      },
      env: {
        SKILL_RECORDER_AGENT_PROVIDER: "openai-compatible",
        SKILL_RECORDER_OPENAI_BASE_URL: baseUrl,
        SKILL_RECORDER_MODEL: "env-model",
        SKILL_RECORDER_OPENAI_API_KEY: "environment-secret",
      },
    });
    assert.equal(store.snapshot().apiKeySource, "environment");
    assert.equal(decryptCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid hand edits preserve the previously active configuration", () => {
  const { root, configPath, store } = fixture();
  try {
    store.commitPrepared(store.prepare(customInput));
    const before = store.snapshot();
    const canary = `settings-secret-${"X".repeat(40)}`;
    writeFileSync(configPath, `{ invalid-json ${canary}`, "utf8");
    assert.throws(
      () => store.prepareReload(),
      (error: unknown) => error instanceof Error && !error.message.includes(canary),
    );
    const after = store.noteReloadError(new Error(`invalid JSON ${canary}`));
    assert.equal(after.provider, before.provider);
    assert.equal(after.baseUrl, before.baseUrl);
    assert.match(after.configError ?? "", /Could not reload/);
    assert.equal(JSON.stringify(after).includes(canary), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup parse errors never expose malformed configuration content", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-parse-error-"));
  const canary = `startup-secret-${"Y".repeat(40)}`;
  const configPath = path.join(root, "agent-provider.json");
  writeFileSync(configPath, `{ "apiKey": "${canary}"`, "utf8");
  try {
    const store = new AgentSettingsStore({
      configPath,
      secretPath: path.join(root, "secret.json"),
      codec: codec(),
      env: {},
    });
    const snapshot = store.snapshot();
    assert.equal(snapshot.available, false);
    assert.equal(JSON.stringify(snapshot).includes(canary), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a partial two-file write is rolled back to the prior valid config", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-rollback-"));
  const configPath = path.join(root, "agent-provider.json");
  const blocker = path.join(root, "blocked-parent");
  writeFileSync(blocker, "not a directory", "utf8");
  const store = new AgentSettingsStore({
    configPath,
    secretPath: path.join(blocker, "secret.json"),
    codec: codec(),
    env: {},
  });
  try {
    store.commitPrepared(store.prepare({
      provider: "copilot",
      baseUrl: "",
      model: "",
      vision: false,
    }));
    const prior = readFileSync(configPath, "utf8");
    assert.throws(() => store.commitPrepared(store.prepare({
      ...customInput,
      apiKey: "encrypted-before-write",
    })));
    assert.equal(readFileSync(configPath, "utf8"), prior);
    assert.equal(store.snapshot().provider, "copilot");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stored keys can be removed without entering a replacement", () => {
  const { root, secretPath, store } = fixture();
  try {
    store.commitPrepared(store.prepare({ ...customInput, apiKey: "one-time-key" }));
    assert.equal(store.snapshot().hasApiKey, true);
    store.commitPrepared(store.prepare({ ...customInput, clearApiKey: true }));
    assert.equal(store.snapshot().hasApiKey, false);
    assert.throws(() => readFileSync(secretPath), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("configuration files are strict and bounded", () => {
  const { root, configPath, store } = fixture();
  try {
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      provider: "copilot",
      openaiCompatible: {
        protocol: "chat-completions",
        baseUrl: "",
        model: "",
        vision: false,
      },
      unexpected: true,
    }));
    assert.throws(() => store.prepareReload());
    writeFileSync(configPath, "x".repeat(64 * 1024 + 1));
    assert.throws(() => store.prepareReload(), /invalid or exceeds safe limits/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a semantically invalid startup file blocks provider requests until repaired", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-startup-"));
  const configPath = path.join(root, "agent-provider.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    provider: "openai-compatible",
    openaiCompatible: {
      protocol: "chat-completions",
      baseUrl: "http://public.example.test/v1",
      model: "model-a",
      vision: false,
    },
  }));
  try {
    const store = new AgentSettingsStore({
      configPath,
      secretPath: path.join(root, "agent-provider.secrets.json"),
      codec: codec(),
      env: {},
    });
    const snapshot = store.snapshot();
    assert.equal(snapshot.provider, "openai-compatible");
    assert.equal(snapshot.available, false);
    assert.equal(snapshot.destination.kind, "unavailable");
    assert.match(snapshot.configError ?? "", /Could not read provider configuration/);
    assert.throws(() => store.runtimeConfiguration(), /must be repaired/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicitly selected missing config file blocks instead of defaulting to Copilot", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-required-"));
  try {
    const store = new AgentSettingsStore({
      configPath: path.join(root, "missing.json"),
      secretPath: path.join(root, "secret.json"),
      codec: codec(),
      env: {},
      requireConfigFile: true,
    });
    assert.equal(store.snapshot().available, false);
    assert.throws(() => store.runtimeConfiguration(), /must be repaired/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stored API keys are reused only for their exact canonical endpoint", () => {
  const { root, store } = fixture();
  try {
    store.commitPrepared(store.prepare({ ...customInput, apiKey: "endpoint-a-secret" }));
    const same = store.prepare(customInput).runtime;
    assert.equal(same.provider, "openai-compatible");
    assert.equal(same.apiKey, "endpoint-a-secret");

    const changed = store.prepare({
      ...customInput,
      baseUrl: "https://other.example.test/v1",
    }).runtime;
    assert.equal(changed.provider, "openai-compatible");
    assert.equal("apiKey" in changed, false);

    store.commitPrepared(store.prepare({
      ...customInput,
      baseUrl: "https://other.example.test/v1",
    }));
    assert.equal(store.snapshot().hasApiKey, false);
    const returned = store.prepare(customInput).runtime;
    assert.equal(returned.provider, "openai-compatible");
    assert.equal(returned.apiKey, "endpoint-a-secret");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an environment API key is bound to its initial canonical endpoint", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-provider-env-binding-"));
  const configPath = path.join(root, "agent-provider.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    provider: "openai-compatible",
    openaiCompatible: {
      protocol: "chat-completions",
      baseUrl: customInput.baseUrl,
      model: customInput.model,
      vision: false,
    },
  }));
  try {
    const store = new AgentSettingsStore({
      configPath,
      secretPath: path.join(root, "secret.json"),
      codec: codec(),
      env: { SKILL_RECORDER_OPENAI_API_KEY: "environment-a-secret" },
    });
    const changed = store.prepare({
      ...customInput,
      baseUrl: "https://other.example.test/v1",
    }).runtime;
    assert.equal(changed.provider, "openai-compatible");
    assert.equal("apiKey" in changed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("settings reject a key larger than the runtime header limit", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.prepare({ ...customInput, apiKey: "k".repeat(8 * 1024 + 1) }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safeStorage rejects unavailable and Linux basic_text backends", () => {
  assert.equal(safeStorageIsUsable({ isEncryptionAvailable: () => false }, "win32"), false);
  assert.equal(safeStorageIsUsable({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "basic_text",
  }, "linux"), false);
  assert.equal(safeStorageIsUsable({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "kwallet6",
  }, "linux"), true);
});
