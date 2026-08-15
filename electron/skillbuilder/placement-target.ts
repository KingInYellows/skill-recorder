import os from "node:os";
import path from "node:path";

import {
  requireTargetPlacement,
  type SkillArchitecture,
  type SkillCompatibilityStatus,
  type SkillHost,
  type SkillPlacement,
  type SkillRenderProfile,
  type SkillScope,
} from "../../common/skill";

export interface SkillPlacementEnvironment {
  platform: NodeJS.Platform;
  homeDir: string;
}

export type SkillPlacementSelection =
  | { placement: "copilot-user" }
  | { placement: "codex-user" }
  | { placement: "codex-repository"; repositoryDir: string }
  | { placement: "export"; exportDir: string };

export interface ResolvedSkillPlacement {
  placement: SkillPlacement;
  host: SkillHost;
  scope: SkillScope;
  hostLabel: string;
  scopeLabel: string;
  root: string;
  allowedBase: string;
  repositoryRoot?: string;
  profile: SkillRenderProfile;
  includeOpenAiMetadata: boolean;
  compatibility: SkillCompatibilityStatus;
  compatibilityLabel: string;
  requiresConfirmation: boolean;
}

export function currentSkillPlacementEnvironment(): SkillPlacementEnvironment {
  return { platform: process.platform, homeDir: os.homedir() };
}

function pathApi(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function rejectUnsafeAbsolutePath(
  input: string,
  platform: NodeJS.Platform,
  label: string,
): string {
  const api = pathApi(platform);
  if (typeof input !== "string" || !input) {
    throw new Error(`The ${label} must be an absolute local path.`);
  }
  if (input !== input.trim()) {
    throw new Error(`The ${label} must not contain leading or trailing whitespace.`);
  }
  if (!api.isAbsolute(input)) {
    throw new Error(`The ${label} must be an absolute local path.`);
  }
  const raw = input;
  if (platform === "win32" && !/^[A-Za-z]:[\\/]/u.test(raw)) {
    throw new Error(`The ${label} must be a drive-qualified local path.`);
  }
  if (platform !== "win32" && raw.startsWith("//")) {
    throw new Error(`The ${label} must not be a network path.`);
  }
  const value = api.normalize(raw);
  if (platform === "win32") {
    const normalized = value.replaceAll("/", "\\");
    if (
      normalized.startsWith("\\\\") ||
      normalized.startsWith("\\?\\") ||
      normalized.startsWith("\\.\\")
    ) {
      throw new Error(`The ${label} must not be a network or device path.`);
    }
  }
  return value;
}

export function resolveSkillPlacement(
  architecture: SkillArchitecture,
  selection: SkillPlacementSelection,
  environment: SkillPlacementEnvironment = currentSkillPlacementEnvironment(),
): ResolvedSkillPlacement {
  requireTargetPlacement(architecture, "skill", selection.placement);
  const api = pathApi(environment.platform);
  const home = rejectUnsafeAbsolutePath(environment.homeDir, environment.platform, "home directory");

  switch (selection.placement) {
    case "copilot-user": {
      const root = api.join(home, ".copilot", "skills");
      return {
        placement: selection.placement,
        host: "github-copilot",
        scope: "user",
        hostLabel: "GitHub Copilot",
        scopeLabel: "user",
        root,
        allowedBase: home,
        profile: "github-copilot",
        includeOpenAiMetadata: false,
        compatibility: "expected",
        compatibilityLabel: "Expected from current GitHub Copilot documentation; verify in the host.",
        requiresConfirmation: true,
      };
    }
    case "codex-user": {
      const root = api.join(home, ".agents", "skills");
      return {
        placement: selection.placement,
        host: "codex",
        scope: "user",
        hostLabel: "Codex / ChatGPT desktop",
        scopeLabel: "user",
        root,
        allowedBase: home,
        profile: "openai",
        includeOpenAiMetadata: true,
        compatibility: "expected",
        compatibilityLabel:
          "Expected for Codex; native ChatGPT desktop discovery remains a manual verification gate.",
        requiresConfirmation: true,
      };
    }
    case "codex-repository": {
      const repositoryRoot = rejectUnsafeAbsolutePath(
        selection.repositoryDir,
        environment.platform,
        "repository directory",
      );
      const root = api.join(repositoryRoot, ".agents", "skills");
      return {
        placement: selection.placement,
        host: "codex",
        scope: "repository",
        hostLabel: "Codex / ChatGPT desktop",
        scopeLabel: "repository",
        root,
        allowedBase: repositoryRoot,
        repositoryRoot,
        profile: "openai",
        includeOpenAiMetadata: true,
        compatibility: "expected",
        compatibilityLabel:
          "Expected for Codex repository discovery; native ChatGPT desktop remains a manual gate.",
        requiresConfirmation: true,
      };
    }
    case "export": {
      const root = rejectUnsafeAbsolutePath(
        selection.exportDir,
        environment.platform,
        "export directory",
      );
      const openAiBundle = architecture === "agent-skill";
      const copilotStyleBundle = architecture === "scout" || architecture === "cowork";
      return {
        placement: selection.placement,
        host: "portable",
        scope: "export",
        hostLabel: openAiBundle ? "Agent Skills-compatible host" : "selected target host",
        scopeLabel: "export",
        root,
        allowedBase: root,
        profile: copilotStyleBundle ? "github-copilot" : "portable",
        includeOpenAiMetadata: openAiBundle,
        compatibility: "manual-gate",
        compatibilityLabel: "Exported package; compatibility must be verified in the destination host.",
        requiresConfirmation: true,
      };
    }
  }
}
