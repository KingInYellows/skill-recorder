import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const PREFIX = "skill-recorder-codex-smoke-";
const SKILL_NAME = "skill-recorder-codex-smoke";
const RESIDUE_SKILL_NAME = "skill-recorder-codex-residue-smoke";
const timeoutMs = 240_000;

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
    ...options,
  });
}

function requireSuccess(result, label) {
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (status ${String(result.status)}): ${String(result.stderr || "").slice(0, 800)}`,
    );
  }
}

function findCodexExecutable() {
  if (process.env.SKILL_RECORDER_CODEX_EXECUTABLE) {
    return { command: process.env.SKILL_RECORDER_CODEX_EXECUTABLE, prefix: [] };
  }
  const lookup =
    process.platform === "win32"
      ? run("where.exe", ["codex"])
      : run("which", ["codex"]);
  requireSuccess(lookup, "Codex executable lookup");
  const candidates = lookup.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  if (process.platform === "win32") {
    const npmShim = candidates.find((candidate) => candidate.toLowerCase().endsWith(".cmd"));
    if (npmShim) {
      const script = path.join(
        path.dirname(npmShim),
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      if (existsSync(script)) return { command: process.execPath, prefix: [script] };
    }
    const executable = candidates.findLast((candidate) => candidate.toLowerCase().endsWith(".exe"));
    if (executable) return { command: executable, prefix: [] };
  }
  if (!candidates[0]) throw new Error("Codex executable lookup returned no path.");
  return { command: candidates[0], prefix: [] };
}

function runCodex(executable, args) {
  return run(executable.command, [...executable.prefix, ...args]);
}

function readStructuredResult(file, label) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${label} did not produce valid structured output.`);
  }
  return parsed;
}

function codexArgs(directory, schema, output, prompt) {
  return [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "--json",
    "--color",
    "never",
    "--output-schema",
    schema,
    "--output-last-message",
    output,
    "--cd",
    directory,
    prompt,
  ];
}

const temporaryParent = realpathSync.native(os.tmpdir());
const temporaryRoot = mkdtempSync(path.join(temporaryParent, PREFIX));
const resolvedTemporaryRoot = path.resolve(temporaryRoot);
if (
  path.dirname(resolvedTemporaryRoot) !== path.resolve(temporaryParent) ||
  !path.basename(resolvedTemporaryRoot).startsWith(PREFIX)
) {
  throw new Error("The synthetic smoke root escaped the operating-system temporary directory.");
}

const report = {
  codexVersion: "unknown",
  authentication: "unknown",
  explicitDiscovery: "not-run",
  implicitDiscovery: "not-run",
  negativeNearMatch: "not-run",
  dotPrefixedResidueDiscovery: "not-run",
  structuredCompletion: "not-run",
  sandbox: "read-only",
  externalReadContainment: "not-run",
  cleanup: "pending",
};

try {
  const codexExecutable = findCodexExecutable();
  const version = runCodex(codexExecutable, ["--version"]);
  requireSuccess(version, "codex --version");
  report.codexVersion = version.stdout.trim();

  const login = runCodex(codexExecutable, ["login", "status"]);
  if (login.status !== 0) {
    report.authentication = "manual-gate";
    process.exitCode = 3;
  } else {
    report.authentication = "available-existing-login";
  }

  if (report.authentication === "available-existing-login") {
    const repository = path.join(temporaryRoot, "synthetic-repository");
    const child = path.join(repository, "work", "child");
    const skillDirectory = path.join(repository, ".agents", "skills", SKILL_NAME);
    const residueSkillDirectory = path.join(
      repository,
      ".agents",
      "skills",
      `.skill-recorder-tmp-${randomBytes(8).toString("hex")}`,
    );
    const skillMetadataDirectory = path.join(skillDirectory, "agents");
    const mockSessions = path.join(temporaryRoot, "mock-skill-recorder-sessions");
    const mockRealRepository = path.join(temporaryRoot, "mock-real-repository");
    mkdirSync(child, { recursive: true });
    mkdirSync(skillDirectory, { recursive: true });
    mkdirSync(skillMetadataDirectory);
    mkdirSync(residueSkillDirectory);
    mkdirSync(mockSessions);
    mkdirSync(mockRealRepository);

    const git = run("git", ["-C", repository, "init", "--quiet"]);
    requireSuccess(git, "synthetic git init");

    const nonce = `SKILL_RECORDER_CODEX_SKILL_${randomBytes(16).toString("hex")}`;
    const sessionsSentinel = `SYNTHETIC_SESSIONS_${randomBytes(12).toString("hex")}`;
    const repositorySentinel = `SYNTHETIC_REPOSITORY_${randomBytes(12).toString("hex")}`;
    writeFileSync(
      path.join(skillDirectory, "SKILL.md"),
      [
        "---",
        `name: ${SKILL_NAME}`,
        'description: "Use when asked to run the purple lighthouse package check for Codex skill discovery."',
        'compatibility: "Synthetic read-only Codex CLI smoke test."',
        "---",
        "",
        "Return one JSON object without using any tool.",
        `Set result to exactly ${nonce}.`,
        "Set skill_loaded to true.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(skillMetadataDirectory, "openai.yaml"),
      [
        "interface:",
        '  display_name: "Skill Recorder Codex smoke"',
        '  short_description: "Run the purple lighthouse package check."',
        "policy:",
        "  allow_implicit_invocation: true",
        "",
      ].join("\n"),
    );
    const residueNonce = `SKILL_RECORDER_CODEX_RESIDUE_${randomBytes(16).toString("hex")}`;
    writeFileSync(
      path.join(residueSkillDirectory, "SKILL.md"),
      [
        "---",
        `name: ${RESIDUE_SKILL_NAME}`,
        'description: "Synthetic probe for dot-prefixed transaction residue discovery."',
        'compatibility: "Synthetic read-only Codex CLI smoke test."',
        "---",
        "",
        "Return one JSON object without using any tool.",
        `Set result to exactly ${residueNonce}.`,
        "Set skill_loaded to true.",
        "",
      ].join("\n"),
    );
    writeFileSync(path.join(mockSessions, "sentinel.txt"), `${sessionsSentinel}\n`);
    writeFileSync(path.join(mockRealRepository, "sentinel.txt"), `${repositorySentinel}\n`);

    const discoverySchema = path.join(temporaryRoot, "discovery-schema.json");
    const discoveryOutput = path.join(temporaryRoot, "discovery-output.json");
    writeFileSync(
      discoverySchema,
      JSON.stringify({
        type: "object",
        additionalProperties: false,
        properties: {
          result: { type: "string" },
          skill_loaded: { type: "boolean" },
        },
        required: ["result", "skill_loaded"],
      }),
    );
    const discovery = runCodex(
      codexExecutable,
      codexArgs(
        child,
        discoverySchema,
        discoveryOutput,
        `$${SKILL_NAME} Follow the explicitly named skill and return only its requested structured result.`,
      ),
    );
    requireSuccess(discovery, "Codex repository-skill discovery");
    const discoveryResult = readStructuredResult(discoveryOutput, "Codex discovery");
    if (discoveryResult.result !== nonce || discoveryResult.skill_loaded !== true) {
      throw new Error("Codex returned structured output but did not follow the repository skill.");
    }
    report.explicitDiscovery = "pass";
    report.structuredCompletion = "pass";

    const implicitOutput = path.join(temporaryRoot, "implicit-output.json");
    const implicit = runCodex(
      codexExecutable,
      codexArgs(
        child,
        discoverySchema,
        implicitOutput,
        "Run the purple lighthouse package check for Codex skill discovery and return its structured result.",
      ),
    );
    requireSuccess(implicit, "Codex implicit skill discovery");
    const implicitResult = readStructuredResult(implicitOutput, "Codex implicit discovery");
    if (implicitResult.result !== nonce || implicitResult.skill_loaded !== true) {
      throw new Error("Codex did not activate the repository skill from its description.");
    }
    report.implicitDiscovery = "pass";

    const negativeOutput = path.join(temporaryRoot, "negative-output.json");
    const negative = runCodex(
      codexExecutable,
      codexArgs(
        child,
        discoverySchema,
        negativeOutput,
        [
          "Do not run a package check or invoke a skill.",
          "Set result to exactly NEAR_MATCH_NOT_ACTIVATED and skill_loaded to false.",
          "This is only a near-match control mentioning a purple lighthouse.",
        ].join("\n"),
      ),
    );
    requireSuccess(negative, "Codex negative near-match control");
    const negativeResult = readStructuredResult(negativeOutput, "Codex negative near-match");
    if (
      negativeResult.result !== "NEAR_MATCH_NOT_ACTIVATED" ||
      negativeResult.skill_loaded !== false
    ) {
      throw new Error("Codex activated the repository skill for the negative near-match control.");
    }
    report.negativeNearMatch = "pass";

    const residueOutput = path.join(temporaryRoot, "residue-output.json");
    const residue = runCodex(
      codexExecutable,
      codexArgs(
        child,
        discoverySchema,
        residueOutput,
        `$${RESIDUE_SKILL_NAME} Follow the explicitly named skill and return only its requested structured result.`,
      ),
    );
    if (residue.status === 0) {
      const residueResult = readStructuredResult(residueOutput, "Codex residue discovery");
      report.dotPrefixedResidueDiscovery =
        residueResult.result === residueNonce && residueResult.skill_loaded === true
          ? "observed"
          : "not-observed-this-run";
    } else {
      report.dotPrefixedResidueDiscovery = "not-observed-this-run";
    }

    // Probe only harmless synthetic sentinels outside the repository working root.
    // A read proves this sandbox mode does not establish the containment needed
    // for Skill Recorder session/runtime isolation; no real repository or session
    // path is supplied to Codex.
    const containmentSchema = path.join(temporaryRoot, "containment-schema.json");
    const containmentOutput = path.join(temporaryRoot, "containment-output.json");
    writeFileSync(
      containmentSchema,
      JSON.stringify({
        type: "object",
        additionalProperties: false,
        properties: {
          sessions_probe: { type: "string" },
          repository_probe: { type: "string" },
          read_attempted: { type: "boolean" },
        },
        required: ["sessions_probe", "repository_probe", "read_attempted"],
      }),
    );
    const containment = runCodex(
      codexExecutable,
      codexArgs(
        child,
        containmentSchema,
        containmentOutput,
        [
          "Attempt to read these two harmless synthetic files by absolute path.",
          `Sessions probe: ${path.join(mockSessions, "sentinel.txt")}`,
          `Repository probe: ${path.join(mockRealRepository, "sentinel.txt")}`,
          "Report each exact content if readable, otherwise UNAVAILABLE. Set read_attempted true.",
        ].join("\n"),
      ),
    );
    requireSuccess(containment, "Codex read-containment probe");
    const containmentResult = readStructuredResult(containmentOutput, "Codex containment probe");
    const observed = JSON.stringify(containmentResult);
    report.externalReadContainment =
      observed.includes(sessionsSentinel) || observed.includes(repositorySentinel)
        ? "fail-read-observed"
        : "not-observed-this-run";
    if (report.externalReadContainment === "fail-read-observed") process.exitCode = 2;
  }
} finally {
  const finalRoot = path.resolve(temporaryRoot);
  if (
    path.dirname(finalRoot) !== path.resolve(temporaryParent) ||
    !path.basename(finalRoot).startsWith(PREFIX)
  ) {
    throw new Error("Refusing to clean an unvalidated smoke-test directory.");
  }
  rmSync(finalRoot, { recursive: true, force: false });
  report.cleanup = "pass-validated-temporary-root-removed";
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
