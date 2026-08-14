import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AutomationPlanSchema,
  BuiltAutomationSchema,
  planToAutomationSubmission,
  renderAutomationJson,
  toBuiltAutomation,
  type AutomationPlan,
  type AutomationSubmission,
  type BuiltAutomation,
} from "../../common/automation";
import type { AutomationBuildInput, AutomationBuildProgress } from "../../common/ipc";
import { slugifySkillName, type SkillArchitecture } from "../../common/skill";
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
import { AUTOMATION_BUILDER_INSTRUCTIONS } from "./instructions";
import { createAutomationBuilderTools } from "./tools";

const log = createLogger("AutomationBuilder");

const TURN_TIMEOUT_MS = 180_000;

const KICKOFF_PROMPT =
  "Read get_analysis (and get_timeline where the tool mapping or schedule needs evidence), then call " +
  "propose_automation_plan with how you'll generalize this task, a sensible default schedule, and the " +
  "generalized prompt-steps. Stop after propose_automation_plan so the user can review it.";

const composeRedactors = (
  previous: ProviderTextRedactor,
  current: ProviderTextRedactor,
): ProviderTextRedactor => (text) => current(previous(text));

/** Root folder automation bundles are exported into (overridable for dev/tests). */
function automationsRoot(): string {
  const override = process.env.SKILL_RECORDER_AUTOMATIONS_DIR;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".copilot", "automations");
}

/**
 * Resolve an Automation export directory without trusting a persisted path.
 * Reuse requires the exact session/kind/slug/target ownership marker written
 * when this app exclusively claimed the directory.
 */
export function resolveAutomationExportDirectory(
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
    kind: "automation",
    target: "automation.json",
  });
}

interface LiveBuild extends BaseLive {
  sessionDir: string;
  architecture: SkillArchitecture;
  session: AgentSession;
  textRedaction: { current: ProviderTextRedactor };
  holder: { plan: AutomationPlan | undefined };
  /** Last plan proposed this build (kept so create can reference it). */
  lastPlan: AutomationPlan | null;
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Load a previously built + persisted automation for a session, if any. */
export function loadPersistedAutomation(sessionId: string): BuiltAutomation | null {
  if (!isValidSessionId(sessionId)) return null;
  const raw = readJson<unknown>(path.join(sessionDir(sessionId), "built-automation.json"));
  if (!raw) return null;
  const parsed = BuiltAutomationSchema.safeParse(raw);
  return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
}

/** Validate the exact persisted Automation target before passing it to Electron shell APIs. */
export function assertPersistedAutomationRevealTarget(sessionId: string): string {
  const automation = loadPersistedAutomation(sessionId);
  if (!automation?.exportedPath) throw new Error("There is no exported Automation to reveal.");
  if (/^(?:\\\\|\\\\\?\\)/u.test(automation.exportedPath)) {
    throw new Error("Network Automation reveal paths are not supported.");
  }
  return assertOwnedArtifactTarget({
    root: automationsRoot(),
    name: automation.name,
    sessionId,
    prior: path.resolve(automation.exportedPath),
    kind: "automation",
    target: "automation.json",
  });
}

/**
 * Drives a provider-neutral multi-turn agent that turns a recording's analysis
 * into a generalized Scout **automation** (a trigger + ordered prompt-steps). Shares
 * the {@link AgentBuilder} pool (one live conversation per recording) so the plan →
 * refine → create flow stays in a single session. Streams progress out via a callback
 * and writes an importable bundle (automation.json) the user imports into Scout.
 */
export class AutomationBuilder extends AgentBuilder<LiveBuild> {
  constructor(
    private readonly emitProgress: (p: AutomationBuildProgress) => void,
    runtime: AgentRuntime,
  ) {
    super("AutomationBuilder", runtime);
  }

  /** Propose a plan (first pass) or refine the current one with NL feedback. */
  async build(
    input: AutomationBuildInput,
    redactText: ProviderTextRedactor,
  ): Promise<AutomationPlan> {
    const currentRedactor = requireProviderTextRedactor(redactText);
    const { sessionId, architecture, feedback } = input;
    if (this.active.has(sessionId)) throw new Error("A build is already running for this session.");
    requireCatalogue(architecture, "automation");
    const analysis = loadPersistedAnalysis(sessionId);
    if (!analysis) throw new Error("There is no analysis for this recording yet.");

    this.active.add(sessionId);
    try {
      const refining = Boolean(feedback && feedback.trim());
      this.emit(sessionId, "start", refining ? "Refining the plan…" : "Planning the automation…");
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

  /** Finalize the user-edited plan into an automation bundle and export it. The reviewed
   *  plan fully determines the bundle, so this is deterministic — no agent turn. Each step
   *  prompt's `{{id}}` value tokens are substituted for their literals at render time
   *  ({@link toAutomationImport}), so what the user reviewed is exactly what ships. Throws
   *  if the plan has no steps (a bundle needs ≥1). */
  async create(
    sessionId: string,
    editedPlan: AutomationPlan,
  ): Promise<{ automation: BuiltAutomation; path: string }> {
    if (this.active.has(sessionId)) throw new Error("Wait for the current step to finish.");
    // A reviewed plan is mandatory. Never fall back to provider-authored live
    // state when a malformed or stale caller omits the human-authority payload.
    const plan = AutomationPlanSchema.parse(editedPlan);
    // The reviewed tiles are the whole payload: validate ≥1 step and carry the
    // trigger/schedule/name/description/model/values verbatim. No second agent turn.
    const submission: AutomationSubmission = planToAutomationSubmission(plan);
    this.active.add(sessionId);
    try {
      this.emit(sessionId, "drafting", "Writing the automation…");
      const built = toBuiltAutomation(sessionId, plan.architecture, submission, plan);
      const exportPath = this.exportAutomation(built);
      const finalAutomation: BuiltAutomation = { ...built, exportedPath: exportPath, exportedAt: Date.now() };
      this.persist(sessionDir(sessionId), finalAutomation);
      this.emit(sessionId, "done", `Automation exported to ${exportPath}`);
      await this.disposeLive(sessionId);
      return { automation: finalAutomation, path: exportPath };
    } finally {
      this.active.delete(sessionId);
    }
  }

  // --- internals -----------------------------------------------------------

  private emit(sessionId: string, phase: AutomationBuildProgress["phase"], message: string): void {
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
      ...createAutomationBuilderTools({
        architecture,
        onProgress: (m) => this.emit(sessionId, "working", m),
        onPlan: (p) => {
          holder.plan = p;
        },
      }),
    ];

    const catalogue = requireCatalogue(architecture, "automation").content;
    const systemContent = `${AUTOMATION_BUILDER_INSTRUCTIONS}\n\n${catalogue}`.trim();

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

  private async runProposeTurn(live: LiveBuild, prompt: string): Promise<AutomationPlan> {
    live.holder.plan = undefined;
    this.emit(live.sessionId, "working", "Thinking…");
    try {
      await live.session.run(prompt, { timeoutMs: TURN_TIMEOUT_MS });
    } catch (err) {
      await live.session.abort().catch(() => undefined);
      throw new Error("Automation planning failed before a validated plan was produced.");
    }
    const plan = live.holder.plan;
    if (!plan) throw new Error("The agent finished without proposing a plan.");
    live.lastPlan = plan;
    this.emit(live.sessionId, "done", "Plan ready for your review.");
    return plan;
  }

  /** Write the importable bundle (automation.json) to disk; returns its path. */
  private exportAutomation(automation: BuiltAutomation): string {
    const root = automationsRoot();
    const name = slugifySkillName(automation.name);
    const prior = loadPersistedAutomation(automation.sessionId);
    // Re-export only after proving the persisted path is still inside the root;
    // a missing prior path gets a fresh, non-colliding directory under that root.
    const dir = resolveAutomationExportDirectory(
      root,
      name,
      automation.sessionId,
      prior?.exportedPath,
    );
    const file = path.join(dir, "automation.json");
    writeOwnedArtifactTarget(file, renderAutomationJson(automation));
    return file;
  }

  private persist(dir: string, automation: BuiltAutomation): void {
    try {
      writeFileSync(path.join(dir, "built-automation.json"), JSON.stringify(automation, null, 2));
    } catch {
      log.warn("failed to persist Automation metadata.");
    }
  }
}

/** Render the current plan into a compact spec for the refine prompt (the propose turn). */
function renderRefinePrompt(feedback: string, prior: AutomationPlan | null): string {
  const lines = [
    "The user reviewed your proposed plan and wants changes. Revise the plan and call",
    "propose_automation_plan again (do not submit the automation yet).",
    "",
  ];
  if (prior) {
    lines.push(`Current plan: ${prior.title} (${prior.name})`);
    lines.push(`- generalization: ${prior.generalization || "(none)"}`);
    lines.push(`- trigger: ${prior.trigger.type}, schedule "${prior.trigger.schedule.naturalLanguage || "(unset)"}"`);
    if (prior.steps.length) {
      lines.push(`- steps: ${prior.steps.map((s) => s.label || s.prompt.slice(0, 32)).join("; ")}`);
    }
    lines.push("");
  }
  lines.push(`Their feedback: ${feedback}`);
  return lines.join("\n");
}
