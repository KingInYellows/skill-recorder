import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  AgentProviderConfigFileSchema,
  AgentProviderIdSchema,
  type AgentProviderConfigFile,
  type AgentProviderSettings,
  type AgentProviderSettingsInput,
  type ProviderDestination,
} from "../common/provider-settings";
import { chatCompletionsUrl } from "./agent-runtime/openai-compatible-runtime";
import { AGENT_PROVIDER_ENV, type AgentRuntimeConfiguration } from "./provider-runtime";

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_SECRET_FILE_BYTES = 64 * 1024;
const MAX_API_KEY_BYTES = 8 * 1024;
const SECRET_VERSION = 2;

const SettingsInputSchema = z.object({
  provider: AgentProviderIdSchema,
  protocol: z.literal("chat-completions").optional(),
  baseUrl: z.string().max(8_192),
  model: z.string().max(512),
  vision: z.boolean(),
  apiKey: z.string().max(MAX_API_KEY_BYTES).optional(),
  clearApiKey: z.boolean().optional(),
}).strict().superRefine((input, context) => {
  if (input.clearApiKey && input.apiKey?.trim()) {
    context.addIssue({
      code: "custom",
      path: ["apiKey"],
      message: "Choose either a replacement API key or Remove, not both.",
    });
  }
  if (input.apiKey && /[\r\n]/.test(input.apiKey)) {
    context.addIssue({
      code: "custom",
      path: ["apiKey"],
      message: "API keys cannot contain line breaks.",
    });
  }
});

const SecretSchema = z.object({
  version: z.literal(SECRET_VERSION),
  endpoint: z.string().min(1).max(8_192),
  ciphertext: z.string().min(1).max(MAX_SECRET_FILE_BYTES),
}).strict();

export interface SecretCodec {
  available(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

export interface SafeStorageAvailability {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?: () => string;
}

/** Refuse Electron's explicitly plaintext Linux fallback. */
export function safeStorageIsUsable(
  storage: SafeStorageAvailability,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!storage.isEncryptionAvailable()) return false;
  if (platform !== "linux") return true;
  return typeof storage.getSelectedStorageBackend === "function" &&
    storage.getSelectedStorageBackend() !== "basic_text";
}

export interface AgentSettingsStoreOptions {
  configPath: string;
  secretPath: string;
  codec: SecretCodec;
  /** Known platform capability used to avoid probing native credentials at startup. */
  secureStorageAvailable?: boolean;
  env?: NodeJS.ProcessEnv;
  /** An explicitly selected config path must exist; absence is not a first run. */
  requireConfigFile?: boolean;
}

type SecretMutation =
  | { kind: "keep" }
  | { kind: "clear" }
  | { kind: "set"; value: string; endpoint: string };

/** Opaque main-process transaction prepared before any runtime or disk mutation. */
export interface PreparedAgentConfiguration {
  readonly config: AgentProviderConfigFile;
  readonly runtime: AgentRuntimeConfiguration;
  readonly secretMutation: SecretMutation;
}

function cloneDefault(): AgentProviderConfigFile {
  return {
    version: 1,
    provider: "copilot",
    openaiCompatible: {
      protocol: "chat-completions",
      baseUrl: "",
      model: "",
      vision: false,
    },
  };
}

function parseVision(raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw new Error(`${AGENT_PROVIDER_ENV.vision} must be true or false.`);
}

function atomicWrite(file: string, bytes: Buffer | string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`,
  );
  try {
    writeFileSync(temporary, bytes, { mode: 0o600 });
    renameSync(temporary, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // POSIX modes are not implemented on Windows; safeStorage still encrypts secrets.
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function restoreFile(file: string, prior: Buffer | null): void {
  if (prior) atomicWrite(file, prior);
  else if (existsSync(file)) unlinkSync(file);
}

function readBounded(file: string, maximumBytes: number): string {
  const bytes = readFileSync(file);
  if (bytes.byteLength > maximumBytes) throw new Error("The file exceeds its size limit.");
  return bytes.toString("utf8");
}

function validateConfiguredEndpoint(config: AgentProviderConfigFile): void {
  if (config.provider !== "openai-compatible") return;
  chatCompletionsUrl(config.openaiCompatible.baseUrl);
  if (!config.openaiCompatible.model.trim()) throw new Error("An exact model ID is required.");
}

function destinationFor(
  provider: "copilot" | "openai-compatible",
  baseUrl: string,
  vision: boolean,
): ProviderDestination {
  if (provider === "copilot") {
    return {
      kind: "copilot-cloud",
      label: "GitHub Copilot cloud",
      framesMayBeSent: true,
    };
  }
  const endpoint = chatCompletionsUrl(baseUrl);
  const loopback = endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1" ||
    endpoint.hostname === "[::1]" || endpoint.hostname === "::1";
  return {
    kind: loopback ? "loopback" : "remote-https",
    label: loopback ? "Local loopback endpoint" : "Custom remote HTTPS endpoint",
    origin: endpoint.origin,
    framesMayBeSent: vision,
  };
}

/**
 * Owns the strict non-secret JSON file and a separate safeStorage-encrypted key.
 * Preparing settings is side-effect free. Callers first activate a replacement
 * runtime, then commit; a persistence failure can therefore roll the runtime back.
 */
export class AgentSettingsStore {
  private fileConfig: AgentProviderConfigFile = cloneDefault();
  private configError: string | undefined;
  private configurationBlocked = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly environmentApiKey: string | undefined;
  private environmentApiKeyEndpoint: string | undefined;

  constructor(private readonly options: AgentSettingsStoreOptions) {
    this.env = options.env ?? process.env;
    this.environmentApiKey = this.env[AGENT_PROVIDER_ENV.apiKey];
    if (this.env === process.env) delete process.env[AGENT_PROVIDER_ENV.apiKey];
    if (existsSync(options.configPath)) {
      try {
        const candidate = this.readConfigFile();
        this.fileConfig = candidate;
        validateConfiguredEndpoint(candidate);
      } catch {
        this.configError =
          "Could not read provider configuration. Repair the file before provider requests can run.";
        this.configurationBlocked = true;
      }
    } else if (options.requireConfigFile) {
      this.configError = "The explicitly configured provider settings file does not exist.";
      this.configurationBlocked = true;
    }
    if (!this.configurationBlocked) {
      try {
        const effective = this.effectiveValues(this.fileConfig);
        this.environmentApiKeyEndpoint = this.endpointBinding(effective.baseUrl);
      } catch {
        this.configError =
          "Could not apply provider environment configuration. Repair the environment overrides before provider requests can run.";
        this.configurationBlocked = true;
      }
    }
  }

  snapshot(): AgentProviderSettings {
    const effective = this.displayValues(this.fileConfig);
    const endpoint = this.endpointBinding(effective.baseUrl);
    const hasEnvironmentKey = Boolean(
      this.environmentApiKey && endpoint && endpoint === this.environmentApiKeyEndpoint,
    );
    // An endpoint-bound environment key wins. Avoid decrypting an unused stored
    // key, which can wake a native credential prompt before any key is needed.
    const secureKey = hasEnvironmentKey ? undefined : this.readSecureApiKey();
    const hasSecureKey = Boolean(secureKey && endpoint && secureKey.endpoint === endpoint);
    return {
      available: !this.configurationBlocked,
      provider: effective.provider,
      protocol: "chat-completions",
      baseUrl: effective.baseUrl,
      model: effective.model,
      vision: effective.vision,
      hasApiKey: Boolean(hasEnvironmentKey || hasSecureKey),
      apiKeySource: hasEnvironmentKey
        ? "environment"
        : hasSecureKey
          ? "secure-storage"
          : "none",
      secureStorageAvailable:
        this.options.secureStorageAvailable ?? this.options.codec.available(),
      configPath: this.options.configPath,
      ...(this.configError ? { configError: this.configError } : {}),
      environmentOverrides: this.environmentOverrides(),
      destination: this.configurationBlocked
        ? {
            kind: "unavailable",
            label: "Configuration error — provider requests are blocked",
            framesMayBeSent: false,
          }
        : destinationFor(
            effective.provider,
            effective.baseUrl,
            effective.vision,
          ),
    };
  }

  runtimeConfiguration(): AgentRuntimeConfiguration {
    if (this.configurationBlocked) {
      throw new Error("Provider configuration must be repaired before analysis can run.");
    }
    return this.runtimeFor(this.fileConfig, this.currentApiKey(this.fileConfig));
  }

  prepare(input: AgentProviderSettingsInput): PreparedAgentConfiguration {
    const parsed = SettingsInputSchema.parse(input);
    const config: AgentProviderConfigFile = {
      version: 1,
      provider: parsed.provider,
      openaiCompatible: {
        protocol: "chat-completions",
        baseUrl: parsed.baseUrl.trim(),
        model: parsed.model.trim(),
        vision: parsed.vision,
      },
    };
    validateConfiguredEndpoint(config);

    const typedKey = parsed.apiKey?.trim() ? parsed.apiKey : undefined;
    if (typedKey && !this.options.codec.available()) {
      throw new Error(
        `Secure credential storage is unavailable. Use ${AGENT_PROVIDER_ENV.apiKey} instead.`,
      );
    }
    const effectiveEndpoint = this.endpointBinding(this.effectiveValues(config).baseUrl);
    if (typedKey && !effectiveEndpoint) {
      throw new Error("Enter a valid custom endpoint before storing an API key.");
    }
    const secretMutation: SecretMutation = typedKey
      ? { kind: "set", value: typedKey, endpoint: effectiveEndpoint as string }
      : parsed.clearApiKey
        ? { kind: "clear" }
        : { kind: "keep" };
    const key = typedKey ?? (parsed.clearApiKey ? undefined : this.currentApiKey(config));
    return { config, runtime: this.runtimeFor(config, key), secretMutation };
  }

  /** Parse a hand-edited file without replacing the active configuration. */
  prepareReload(): PreparedAgentConfiguration {
    const config = this.readConfigFile();
    validateConfiguredEndpoint(config);
    return {
      config,
      runtime: this.runtimeFor(config, this.currentApiKey(config)),
      secretMutation: { kind: "keep" },
    };
  }

  /** Persist a UI save atomically enough to restore both files on a partial failure. */
  commitPrepared(prepared: PreparedAgentConfiguration): AgentProviderSettings {
    const configPrior = existsSync(this.options.configPath)
      ? readFileSync(this.options.configPath)
      : null;
    const secretPrior = existsSync(this.options.secretPath)
      ? readFileSync(this.options.secretPath)
      : null;
    let encryptedSecret: string | undefined;
    if (prepared.secretMutation.kind === "set") {
      encryptedSecret = this.options.codec.encrypt(prepared.secretMutation.value).toString("base64");
    }

    try {
      atomicWrite(
        this.options.configPath,
        `${JSON.stringify(prepared.config, null, 2)}\n`,
      );
      if (prepared.secretMutation.kind === "set") {
        atomicWrite(
          this.options.secretPath,
          `${JSON.stringify({
            version: SECRET_VERSION,
            endpoint: prepared.secretMutation.endpoint,
            ciphertext: encryptedSecret,
          }, null, 2)}\n`,
        );
      } else if (prepared.secretMutation.kind === "clear" && existsSync(this.options.secretPath)) {
        unlinkSync(this.options.secretPath);
      }
    } catch (error) {
      try {
        restoreFile(this.options.configPath, configPrior);
        restoreFile(this.options.secretPath, secretPrior);
      } catch {
        throw new Error("Provider settings could not be saved or fully restored.");
      }
      throw error;
    }

    this.fileConfig = prepared.config;
    this.configError = undefined;
    this.configurationBlocked = false;
    return this.snapshot();
  }

  /** Accept an already-read hand edit only after its replacement runtime activated. */
  acceptReload(prepared: PreparedAgentConfiguration): AgentProviderSettings {
    this.fileConfig = prepared.config;
    this.configError = undefined;
    this.configurationBlocked = false;
    return this.snapshot();
  }

  noteReloadError(_error: unknown): AgentProviderSettings {
    this.configError =
      "Could not reload provider configuration. The previous valid configuration remains active.";
    return this.snapshot();
  }

  private readConfigFile(): AgentProviderConfigFile {
    try {
      const raw = readBounded(this.options.configPath, MAX_CONFIG_BYTES);
      return AgentProviderConfigFileSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("The provider configuration file is invalid or exceeds safe limits.");
    }
  }

  private effectiveValues(config: AgentProviderConfigFile): {
    provider: "copilot" | "openai-compatible";
    baseUrl: string;
    model: string;
    vision: boolean;
  } {
    const envProvider = this.env[AGENT_PROVIDER_ENV.provider]?.trim();
    if (envProvider && envProvider !== "copilot" && envProvider !== "openai-compatible") {
      throw new Error(`${AGENT_PROVIDER_ENV.provider} must be "copilot" or "openai-compatible".`);
    }
    const provider = envProvider === "copilot" || envProvider === "openai-compatible"
      ? envProvider
      : config.provider;
    const baseUrl = this.env[AGENT_PROVIDER_ENV.baseUrl]?.trim() ||
      config.openaiCompatible.baseUrl;
    const model = this.env[AGENT_PROVIDER_ENV.model]?.trim() ||
      config.openaiCompatible.model;
    const vision = parseVision(
      this.env[AGENT_PROVIDER_ENV.vision],
      config.openaiCompatible.vision,
    );
    if (provider === "openai-compatible") {
      validateConfiguredEndpoint({
        version: 1,
        provider,
        openaiCompatible: { protocol: "chat-completions", baseUrl, model, vision },
      });
    }
    return { provider, baseUrl, model, vision };
  }

  /** Renderer display values for a blocked configuration; never used to build a runtime. */
  private displayValues(config: AgentProviderConfigFile): {
    provider: "copilot" | "openai-compatible";
    baseUrl: string;
    model: string;
    vision: boolean;
  } {
    if (!this.configurationBlocked) return this.effectiveValues(config);
    const rawProvider = this.env[AGENT_PROVIDER_ENV.provider]?.trim();
    const provider = rawProvider === "copilot" || rawProvider === "openai-compatible"
      ? rawProvider
      : config.provider;
    let vision = config.openaiCompatible.vision;
    try {
      vision = parseVision(this.env[AGENT_PROVIDER_ENV.vision], vision);
    } catch {
      // The blocking error already tells the renderer that no request may run.
    }
    return {
      provider,
      baseUrl: this.env[AGENT_PROVIDER_ENV.baseUrl]?.trim() || config.openaiCompatible.baseUrl,
      model: this.env[AGENT_PROVIDER_ENV.model]?.trim() || config.openaiCompatible.model,
      vision,
    };
  }

  private runtimeFor(
    config: AgentProviderConfigFile,
    apiKey: string | undefined,
  ): AgentRuntimeConfiguration {
    const effective = this.effectiveValues(config);
    if (effective.provider === "copilot") {
      return {
        provider: "copilot",
        ...(this.env[AGENT_PROVIDER_ENV.model]?.trim() ? { model: effective.model } : {}),
      };
    }
    return {
      provider: "openai-compatible",
      protocol: "chat-completions",
      baseUrl: effective.baseUrl,
      model: effective.model,
      supportsVision: effective.vision,
      ...(apiKey ? { apiKey } : {}),
    };
  }

  private environmentOverrides(): AgentProviderSettings["environmentOverrides"] {
    const fields: ("provider" | "baseUrl" | "model" | "vision" | "apiKey")[] = [];
    if (this.env[AGENT_PROVIDER_ENV.provider]?.trim()) fields.push("provider");
    if (this.env[AGENT_PROVIDER_ENV.baseUrl]?.trim()) fields.push("baseUrl");
    if (this.env[AGENT_PROVIDER_ENV.model]?.trim()) fields.push("model");
    if (this.env[AGENT_PROVIDER_ENV.vision]?.trim()) fields.push("vision");
    if (this.environmentApiKey) fields.push("apiKey");
    return fields;
  }

  private endpointBinding(baseUrl: string): string | undefined {
    if (!baseUrl.trim()) return undefined;
    try {
      return chatCompletionsUrl(baseUrl).href;
    } catch {
      return undefined;
    }
  }

  private currentApiKey(config: AgentProviderConfigFile): string | undefined {
    const endpoint = this.endpointBinding(this.effectiveValues(config).baseUrl);
    if (!endpoint) return undefined;
    if (this.environmentApiKey && endpoint === this.environmentApiKeyEndpoint) {
      return this.environmentApiKey;
    }
    const secure = this.readSecureApiKey();
    return secure?.endpoint === endpoint ? secure.value : undefined;
  }

  private readSecureApiKey(): { endpoint: string; value: string } | undefined {
    // File existence is cheap and avoids probing the native credential service
    // when the user has never persisted a key.
    if (!existsSync(this.options.secretPath) || !this.options.codec.available()) return undefined;
    try {
      const parsed = SecretSchema.parse(
        JSON.parse(readBounded(this.options.secretPath, MAX_SECRET_FILE_BYTES)),
      );
      return {
        endpoint: parsed.endpoint,
        value: this.options.codec.decrypt(Buffer.from(parsed.ciphertext, "base64")),
      };
    } catch {
      return undefined;
    }
  }
}
