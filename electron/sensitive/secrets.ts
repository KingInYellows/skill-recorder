// Secret/credential detection layer. Wraps `@secretlint/core` — an
// offline, in-process linter — behind a small async surface that returns
// {@link SensitiveMatch}es for a single string. The engine and rule creators are
// imported dynamically so secretlint (and its large rule set) is only loaded the
// first time a scan actually runs, not at app startup.

import type { SecretLintCoreConfig, SecretLintCoreResult } from "@secretlint/types";

import type { SensitiveMatch } from "../../common/sensitive";
import { createLogger } from "../logger";
import { buildSecretlintConfig, mapSecretlintMessage } from "./secretlint-config";

const log = createLogger("Sensitive/secrets");

type LintSource = (args: {
  source: { content: string; filePath: string; ext?: string; contentType: "text" };
  options: { config: SecretLintCoreConfig; maskSecrets?: boolean };
}) => Promise<SecretLintCoreResult>;

export interface SecretDetectorEngine {
  lintSource: LintSource;
  config: SecretLintCoreConfig;
}

export interface SecretScanOptions {
  /** Provider-bound scans fail closed; report-only scans remain best-effort. */
  strict?: boolean;
  /** Deterministic test seam. Production callers use the memoized Secretlint loader. */
  loadEngine?: () => Promise<SecretDetectorEngine | null>;
}

let enginePromise: Promise<SecretDetectorEngine> | null = null;

/** Load the core engine + rule creators once and build the config. A rejected load
 *  is not cached, so a later best-effort report or strict provider scan may retry. */
async function getEngine(): Promise<SecretDetectorEngine> {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [core, preset, pattern] = await Promise.all([
        import("@secretlint/core"),
        import("@secretlint/secretlint-rule-preset-recommend"),
        import("@secretlint/secretlint-rule-pattern"),
      ]);
      const config = buildSecretlintConfig(preset.creator, pattern.creator);
      return { lintSource: core.lintSource as LintSource, config };
    })().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

/**
 * Scan one string for secrets/credentials. Report-only callers retain the
 * historical best-effort, non-throwing behavior. Strict provider-bound callers
 * receive a static failure when the detector cannot load or execute, so no turn
 * can proceed with a partial detector set. Raw detector errors and input text are
 * never logged or included in thrown messages.
 */
export async function scanSecrets(
  text: string,
  options: SecretScanOptions = {},
): Promise<SensitiveMatch[]> {
  if (!text || !text.trim()) return [];
  const strict = options.strict === true;
  let engine: SecretDetectorEngine | null;
  try {
    engine = await (options.loadEngine ?? getEngine)();
  } catch {
    log.warn("credential detector failed to load");
    if (strict) throw new Error("The credential detector is unavailable.");
    return [];
  }
  if (!engine) {
    log.warn("credential detector is unavailable");
    if (strict) throw new Error("The credential detector is unavailable.");
    return [];
  }
  try {
    const result = await engine.lintSource({
      source: { content: text, filePath: "session.txt", ext: ".txt", contentType: "text" },
      options: { config: engine.config, maskSecrets: true },
    });
    const matches: SensitiveMatch[] = [];
    for (const message of result.messages) {
      const match = mapSecretlintMessage(message, text);
      if (match) matches.push(match);
    }
    return matches;
  } catch {
    log.warn("credential detector failed while scanning");
    if (strict) throw new Error("The credential detector failed.");
    return [];
  }
}
