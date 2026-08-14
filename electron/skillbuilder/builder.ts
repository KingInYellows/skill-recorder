import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BuiltSkillSchema,
  planToSkillSubmission,
  renderSkillMarkdown,
  requireTargetPlacement,
  SkillPlanSchema,
  toBuiltSkill,
  type BuiltSkill,
  type SkillArchitecture,
  type SkillPlan,
} from "../../common/skill";
import type { SkillBuildInput, SkillBuildProgress } from "../../common/ipc";
import { requireCatalogue } from "../architectures/catalogue-registry";
import type { AgentRuntime, AgentSession } from "../agent-runtime/types";
import { AgentBuilder, type BaseLive } from "../builders/agent-builder";
import {
  createReadTools,
  requireProviderTextRedactor,
  type ProviderTextRedactor,
} from "../builders/read-tools";
import {
  assertOwnedArtifactTarget,
  resolveOwnedArtifactDirectory,
  writeOwnedArtifactTarget,
} from "../builders/owned-artifact-path";
import { loadPersistedAnalysis } from "../describer/describer";
import { createLogger } from "../logger";
import { isValidSessionId, sessionDir } from "../recorder/session-store";
import { SKILL_BUILDER_INSTRUCTIONS } from "./instructions";
import { createSkillBuilderTools } from "./tools";

const log = createLogger("SkillBuilder");

const TURN_TIMEOUT_MS = 180_000;

const KICKOFF_PROMPT =
  "Read get_analysis (and get_timeline where the tool mapping needs evidence), then call " +
  "propose_plan with how you'll generalize this task, its fixed values (each an id + name + " +
  "value, referenced from steps as {{id}}), and its ordered steps (each a short title + " +
  "description, with the native tool it uses). Stop after propose_plan so the user can review it.";

const composeRedactors = (
  previous: ProviderTextRedactor,
  current: ProviderTextRedactor,
): ProviderTextRedactor => (text) => current(previous(text));

/** Root folder Scout auto-loads user skills from (overridable for dev/tests). */
function skillsRoot(): string {
  const override = process.env.SKILL_RECORDER_SKILLS_DIR;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".copilot", "skills");
}

/** True when `dir` is `root` or nested inside it. */
function isInside(root: string, dir: string): boolean {
  const rel = path.relative(root, dir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a Skill directory without trusting a persisted `exportedPath`.
 * Reuse requires an exact session/kind/slug/target ownership marker.
 */
export function resolveSkillInstallDirectory(
  rootInput: string,
  nameInput: string,
  sessionId: string,
  priorExportedPath?: string,
): string {
  return resolveOwnedArtifactDirectory({
    root: rootInput,
    name: nameInput,
    sessionId,
    prior: priorExportedPath,
    kind: "skill",
    target: "SKILL.md",
  });
}

/**
 * Where {@link SkillBuilder.create} writes the finished SKILL.md:
 * - **install** — into the agent's live skills folder ({@link skillsRoot}), auto-loaded.
 * - **export** — into a user-picked folder (a "download"), as `<dir>/<name>/SKILL.md`.
 */
export type SkillTarget = { kind: "install" } | { kind: "export"; dir: string };

interface LiveBuild extends BaseLive {
  sessionDir: string;
  architecture: SkillArchitecture;
  session: AgentSession;
  textRedaction: { current: ProviderTextRedactor };
  holder: { plan: SkillPlan | undefined };
  /** Last plan proposed in this provider session, used only as the review fallback. */
  lastPlan: SkillPlan | null;
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Load a previously built + persisted skill for a session, if any. */
export function loadPersistedSkill(sessionId: string): BuiltSkill | null {
  if (!isValidSessionId(sessionId)) return null;
  const raw = readJson<unknown>(path.join(sessionDir(sessionId), "skill.json"));
  if (!raw) return null;
  const parsed = BuiltSkillSchema.safeParse(raw);
  return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
}

/** Validate the exact persisted Skill target before passing it to Electron shell APIs. */
export function assertPersistedSkillRevealTarget(sessionId: string): string {
  const skill = loadPersistedSkill(sessionId);
  if (!skill?.exportedPath) throw new Error("There is no exported Skill to reveal.");
  const prior = path.resolve(skill.exportedPath);
  if (/^(?:\\\\|\\\\\?\\)/u.test(skill.exportedPath)) {
    throw new Error("Network Skill reveal paths are not supported.");
  }
  const installRoot = skillsRoot();
  const candidateDir = path.dirname(prior);
  const root = isInside(path.resolve(installRoot), candidateDir)
    ? installRoot
    : path.dirname(candidateDir);
  return assertOwnedArtifactTarget({
    root,
    name: skill.name,
    sessionId,
    prior,
    kind: "skill",
    target: "SKILL.md",
  });
}

/**
 * Drives a provider-neutral multi-turn agent that turns a recording's analysis
 * into a generalized, native-tool-first skill for a target architecture. Shares the
 * {@link AgentBuilder} pool (one live conversation per recording) so the plan →
 * refine → build flow stays in a single session. Streams progress out via a
 * callback and writes the final SKILL.md into the target agent's skills folder.
 */
export class SkillBuilder extends AgentBuilder<LiveBuild> {
  constructor(
    private readonly emitProgress: (p: SkillBuildProgress) => void,
    runtime: AgentRuntime,
  ) {
    super("SkillBuilder", runtime);
  }

  /** Propose a plan (first pass) or refine the current one with NL feedback. */
  async build(
    input: SkillBuildInput,
    redactText: ProviderTextRedactor,
  ): Promise<SkillPlan> {
    const currentRedactor = requireProviderTextRedactor(redactText);
    const { sessionId, architecture, feedback } = input;
    if (this.active.has(sessionId)) throw new Error("A build is already running for this session.");
    requireCatalogue(architecture, "skill");
    const analysis = loadPersistedAnalysis(sessionId);
    if (!analysis) throw new Error("There is no analysis for this recording yet.");

    this.active.add(sessionId);
    try {
      const refining = Boolean(feedback && feedback.trim());
      this.emit(sessionId, "start", refining ? "Refining the plan…" : "Planning the skill…");
      let live = this.live.get(sessionId);
      if (!refining || !live) {
        await this.disposeLive(sessionId); // fresh conversation for a fresh plan
        live = await this.createLive(sessionId, architecture, currentRedactor);
      } else {
        // Preserve every prior turn's masks while adding the freshly scanned input.
        live.textRedaction.current = composeRedactors(live.textRedaction.current, currentRedactor);
      }
      const prompt = refining
        ? live.textRedaction.current(renderRefinePrompt(feedback!.trim(), live.lastPlan))
        : KICKOFF_PROMPT;
      return await this.runProposeTurn(live, prompt);
    } finally {
      this.active.delete(sessionId);
    }
  }

  /** Finalize the reviewed plan locally and deterministically. No provider turn is
   *  created or resumed after approval. `target` selects install or user export. */
  async create(
    sessionId: string,
    editedPlan: SkillPlan,
    target: SkillTarget = { kind: "install" },
  ): Promise<{ skill: BuiltSkill; path: string }> {
    if (this.active.has(sessionId)) throw new Error("Wait for the current step to finish.");
    // A reviewed plan is mandatory. Never fall back to provider-authored live
    // state when a malformed or stale caller omits the human-authority payload.
    const plan = SkillPlanSchema.parse(editedPlan);
    requireTargetPlacement(plan.architecture, "skill", target.kind);

    this.active.add(sessionId);
    try {
      this.emit(sessionId, "drafting", "Writing the reviewed skill…");
      const built = toBuiltSkill(
        sessionId,
        plan.architecture,
        planToSkillSubmission(plan),
        plan,
      );
      const exportPath =
        target.kind === "export" ? this.exportSkillTo(built, target.dir) : this.exportSkill(built);
      const finalSkill: BuiltSkill = { ...built, exportedPath: exportPath, exportedAt: Date.now() };
      this.persist(sessionDir(sessionId), finalSkill);
      this.emit(
        sessionId,
        "done",
        target.kind === "export" ? `Skill exported to ${exportPath}` : `Skill added: ${exportPath}`,
      );
      await this.disposeLive(sessionId);
      return { skill: finalSkill, path: exportPath };
    } finally {
      this.active.delete(sessionId);
    }
  }

  // --- internals -----------------------------------------------------------

  private emit(sessionId: string, phase: SkillBuildProgress["phase"], message: string): void {
    this.emitProgress({ sessionId, phase, message });
  }

  private async createLive(
    sessionId: string,
    architecture: SkillArchitecture,
    redactText: ProviderTextRedactor,
  ): Promise<LiveBuild> {
    const dir = sessionDir(sessionId);
    const analysis = loadPersistedAnalysis(sessionId);
    if (!analysis) throw new Error("There is no analysis for this recording yet.");

    const holder: LiveBuild["holder"] = { plan: undefined };
    const textRedaction = { current: requireProviderTextRedactor(redactText) };
    const tools = [
      ...createReadTools({
        sessionDir: dir,
        analysis,
        redactText: (text) => textRedaction.current(text),
        onProgress: (m) => this.emit(sessionId, "working", m),
      }),
      ...createSkillBuilderTools({
        architecture,
        onProgress: (m) => this.emit(sessionId, "working", m),
        onPlan: (p) => {
          holder.plan = p;
        },
      }),
    ];

    const catalogue = requireCatalogue(architecture, "skill").content;
    const systemContent = `${SKILL_BUILDER_INSTRUCTIONS}\n\n${catalogue}`.trim();

    const session = await this.runtime.createSession({
      systemInstructions: systemContent,
      tools,
      workingDirectory: dir,
    });

    const live: LiveBuild = {
      sessionId,
      sessionDir: dir,
      architecture,
      session,
      textRedaction,
      holder,
      lastPlan: null,
    };
    this.registerLive(live);
    return live;
  }

  private async runProposeTurn(live: LiveBuild, prompt: string): Promise<SkillPlan> {
    live.holder.plan = undefined;
    this.emit(live.sessionId, "working", "Thinking…");
    try {
      await live.session.run(prompt, { timeoutMs: TURN_TIMEOUT_MS });
    } catch (err) {
      await live.session.abort().catch(() => undefined);
      throw new Error("Skill planning failed before a validated plan was produced.");
    }
    const plan = live.holder.plan;
    if (!plan) throw new Error("The agent finished without proposing a plan.");
    live.lastPlan = plan;
    this.emit(live.sessionId, "done", "Plan ready for your review.");
    return plan;
  }

  /** Write the SKILL.md into the target agent's live skills folder; returns its path. */
  private exportSkill(skill: BuiltSkill): string {
    const root = skillsRoot();
    const prior = loadPersistedSkill(skill.sessionId);
    const dir = resolveSkillInstallDirectory(
      root,
      skill.name,
      skill.sessionId,
      prior?.exportedPath,
    );
    const file = path.join(dir, "SKILL.md");
    writeOwnedArtifactTarget(file, renderSkillMarkdown(skill));
    return file;
  }

  /** Export (download) the SKILL.md into a user-picked folder as `<baseDir>/<name>/SKILL.md`;
   *  returns its path. Always picks a fresh, non-colliding subfolder within `baseDir`. */
  private exportSkillTo(skill: BuiltSkill, baseDir: string): string {
    const prior = loadPersistedSkill(skill.sessionId);
    const dir = resolveSkillInstallDirectory(
      baseDir,
      skill.name,
      skill.sessionId,
      prior?.exportedPath,
    );
    const file = path.join(dir, "SKILL.md");
    writeOwnedArtifactTarget(file, renderSkillMarkdown(skill));
    return file;
  }

  private persist(dir: string, skill: BuiltSkill): void {
    try {
      writeFileSync(path.join(dir, "skill.json"), JSON.stringify(skill, null, 2));
    } catch {
      log.warn("failed to persist Skill metadata.");
    }
  }
}

function renderRefinePrompt(feedback: string, prior: SkillPlan | null): string {
  const lines = [
    "The user reviewed your proposed plan and wants changes. Revise the plan and call",
    "propose_plan again (do not write the skill yet).",
    "",
  ];
  if (prior) {
    lines.push(`Current plan: ${prior.title} (${prior.name})`);
    lines.push(`- generalization: ${prior.generalization || "(none)"}`);
    if (prior.values.length) {
      lines.push(`- values: ${prior.values.map((v) => v.name || v.id).join(", ")}`);
    }
    lines.push("");
  }
  lines.push(`Their feedback: ${feedback}`);
  return lines.join("\n");
}
