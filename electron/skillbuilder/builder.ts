import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BuiltSkillSchema,
  MAX_SKILL_DELIVERIES,
  assertSkillPlanCompatibleWithProfile,
  assertValidRenderedSkillPackage,
  planToSkillSubmission,
  renderSkillPackage,
  requireTargetPlacement,
  SkillPlanSchema,
  toBuiltSkill,
  type BuiltSkill,
  type RenderedSkillPackageFile,
  type SkillArchitecture,
  type SkillDelivery,
  type SkillPlacement,
  type SkillPlan,
} from "../../common/skill";
import type {
  SkillBuildInput,
  SkillBuildProgress,
  SkillPlacementPreview,
} from "../../common/ipc";
import { requireCatalogue } from "../architectures/catalogue-registry";
import type { AgentRuntime, AgentSession } from "../agent-runtime/types";
import { AgentBuilder, type BaseLive } from "../builders/agent-builder";
import { assertOwnedArtifactTarget } from "../builders/owned-artifact-path";
import {
  createReadTools,
  requireProviderTextRedactor,
  type ProviderTextRedactor,
} from "../builders/read-tools";
import { loadPersistedAnalysis } from "../describer/describer";
import { createLogger } from "../logger";
import { isValidSessionId, sessionDir, sessionsRoot } from "../recorder/session-store";
import { scanSecrets } from "../sensitive/secrets";
import {
  OWNED_SKILL_PACKAGE_MARKER,
  assertOwnedSkillDelivery,
  beginOwnedSkillPackageTransaction,
  beginOwnedSkillRemoval,
  inspectOwnedSkillPackage,
  type OwnedSkillPackagePreview,
} from "./owned-skill-package";
import {
  currentSkillPlacementEnvironment,
  resolveSkillPlacement,
  type ResolvedSkillPlacement,
  type SkillPlacementEnvironment,
  type SkillPlacementSelection,
} from "./placement-target";
import { SKILL_BUILDER_INSTRUCTIONS } from "./instructions";
import { createSkillBuilderTools } from "./tools";

const log = createLogger("SkillBuilder");

const TURN_TIMEOUT_MS = 180_000;
const PREVIEW_TTL_MS = 10 * 60_000;
const PREVIEW_MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
const PREVIEW_CACHE_MAX_ENTRIES = 16;
const REGISTRY_MAX_BYTES = 4 * 1024 * 1024;

const KICKOFF_PROMPT =
  "Read get_analysis (and get_timeline where capability mapping needs evidence), then call " +
  "propose_plan with how you'll generalize this task, its fixed values (each an id + name + " +
  "value, referenced from steps as {{id}}), and its ordered steps. Stop after propose_plan " +
  "so the user can review it.";

const PACKAGE_SECRET_REFUSAL =
  "The reviewed skill package contains a credential-shaped value and was not written.";

const composeRedactors = (
  previous: ProviderTextRedactor,
  current: ProviderTextRedactor,
): ProviderTextRedactor => (text) => current(previous(text));

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function legacySkillsRoot(): string {
  const override = process.env.SKILL_RECORDER_SKILLS_DIR;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".copilot", "skills");
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

interface LiveBuild extends BaseLive {
  sessionDir: string;
  architecture: SkillArchitecture;
  placement: SkillPlacement;
  session: AgentSession;
  textRedaction: { current: ProviderTextRedactor };
  holder: { plan: SkillPlan | undefined };
  lastPlan: SkillPlan | null;
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > REGISTRY_MAX_BYTES) {
      return null;
    }
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Load a previously built and strictly parsed skill for a session. */
export function loadPersistedSkill(sessionId: string): BuiltSkill | null {
  if (!isValidSessionId(sessionId)) return null;
  const raw = readJson<unknown>(path.join(sessionDir(sessionId), "skill.json"));
  if (!raw) return null;
  const parsed = BuiltSkillSchema.safeParse(raw);
  return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
}

function registryFingerprint(skill: BuiltSkill | null): string {
  return sha256(skill === null ? "null" : JSON.stringify(BuiltSkillSchema.parse(skill)));
}

function writePersistedSkillAtomic(skill: BuiltSkill): void {
  const parsed = BuiltSkillSchema.parse(skill);
  const directory = sessionDir(parsed.sessionId);
  const directoryStat = lstatSync(directory);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error("The skill registry directory is unsafe.");
  }
  const canonicalDirectory = realpathSync.native(directory);
  const sessionsRootStat = lstatSync(sessionsRoot());
  if (sessionsRootStat.isSymbolicLink() || !sessionsRootStat.isDirectory()) {
    throw new Error("The skill registry root is unsafe.");
  }
  const canonicalSessionsRoot = realpathSync.native(sessionsRoot());
  const relativeSession = path.relative(canonicalSessionsRoot, canonicalDirectory);
  if (
    relativeSession === "" ||
    relativeSession === ".." ||
    relativeSession.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeSession) ||
    path.dirname(relativeSession) !== "." ||
    path.basename(canonicalDirectory) !== parsed.sessionId
  ) {
    throw new Error("The skill registry directory changed.");
  }
  const target = path.join(directory, "skill.json");
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error("The skill registry file is unsafe.");
    }
  }

  const temporary = path.join(directory, `.skill.json.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify(parsed, null, 2)}\n`);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, target);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Validate a persisted new delivery (or a legacy v1 artifact) before reveal. */
export function assertPersistedSkillRevealTarget(
  sessionId: string,
  deliveryId?: string,
): string {
  const skill = loadPersistedSkill(sessionId);
  if (!skill) throw new Error("There is no persisted Skill to reveal.");
  if (deliveryId) {
    const delivery = skill.deliveries.find((candidate) => candidate.id === deliveryId);
    if (!delivery) throw new Error("The owned Skill delivery was not found.");
    return assertOwnedSkillDelivery(delivery, sessionId);
  }
  const latestDelivery = skill.deliveries.at(-1);
  if (latestDelivery) return assertOwnedSkillDelivery(latestDelivery, sessionId);

  // Preserve read-only reveal for a same-session legacy v1 Copilot artifact. It
  // is never treated as authority for a new update or removal transaction.
  if (!skill.exportedPath) throw new Error("There is no owned Skill delivery to reveal.");
  const prior = path.resolve(skill.exportedPath);
  const installRoot = legacySkillsRoot();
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

export type SkillPackageSecretScanner = (
  files: readonly RenderedSkillPackageFile[],
) => Promise<void>;

async function scanRenderedPackage(files: readonly RenderedSkillPackageFile[]): Promise<void> {
  const input = files.map((file) => `--- ${file.path} ---\n${file.content}`).join("\n");
  const findings = await scanSecrets(input, { strict: true });
  if (findings.length > 0) throw new Error(PACKAGE_SECRET_REFUSAL);
}

export interface SkillBuilderOptions {
  placementEnvironment?: SkillPlacementEnvironment;
  scanPackage?: SkillPackageSecretScanner;
  previewTtlMs?: number;
  /** Test seam that can lower, but never raise, the production byte limit. */
  previewPackageMaxBytes?: number;
  /** Test seam that can lower, but never raise, the production entry limit. */
  previewCacheMaxEntries?: number;
  /** Deterministic failure seam for registry transaction tests. */
  registryWriter?: (skill: BuiltSkill) => void;
}

export interface SkillNativeConfirmationFile {
  path: SkillPlacementPreview["files"][number]["path"];
  sha256: string;
  bytes: number;
  content: string;
  ownedMetadata?: boolean;
}

export interface SkillNativeConfirmation {
  preview: SkillPlacementPreview & { previewId: string };
  files: readonly SkillNativeConfirmationFile[];
}

interface CachedPreview {
  state: "ready" | "confirming";
  expiresAt: number;
  sessionId: string;
  built: BuiltSkill;
  priorSkill: BuiltSkill | null;
  registryFingerprint: string;
  placement: ResolvedSkillPlacement;
  packageFiles: readonly RenderedSkillPackageFile[];
  priorDelivery?: SkillDelivery;
  ownedPreview: OwnedSkillPackagePreview;
  confirmationFiles: readonly SkillNativeConfirmationFile[];
  publicPreview: SkillPlacementPreview & { previewId: string };
}

function boundedPreviewLimit(value: number | undefined, hardMaximum: number): number {
  if (value === undefined) return hardMaximum;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("The Skill preview cache limit is invalid.");
  }
  return Math.min(value, hardMaximum);
}

function renderedPackageBytes(files: readonly RenderedSkillPackageFile[]): number {
  return files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0);
}

/** Render only main-owned cached bytes into the trusted native confirmation. */
export function renderSkillNativeConfirmationDetail(
  confirmation: SkillNativeConfirmation,
): string {
  const { preview, files } = confirmation;
  const sections = files.map(
    (file) =>
      `===== BEGIN ${file.path} · ${file.bytes} bytes · SHA-256 ${file.sha256} =====\n` +
      `${file.content}` +
      `===== END ${file.path} =====`,
  );
  return [
    `${preview.hostLabel} · ${preview.scopeLabel}`,
    preview.canonicalDestination,
    `Operation: ${preview.operation}`,
    `Compatibility: ${preview.compatibilityLabel}`,
    "",
    "Exact package contents:",
    ...sections,
    "",
    "Warnings:",
    ...(preview.warnings.length > 0 ? preview.warnings : ["None."]),
  ].join("\n");
}

function placementSupplement(placement: SkillPlacement): string {
  if (placement === "codex-user" || placement === "codex-repository") {
    return [
      "# Selected destination: Codex Agent Skill",
      "The OpenAI skill format currently documents no allowed-tools enforcement field.",
      "Set allowedTools to []; use plain capability descriptions in step tool fields.",
      "Do not copy identifiers from another host, integration, interactive interface, or shell tool into the plan.",
    ].join("\n");
  }
  if (placement === "copilot-user") {
    return [
      "# Selected destination: GitHub Copilot user skill",
      "Use only capability identifiers documented by the selected architecture catalogue.",
      "The user will review every allowed-tools entry before package preview.",
    ].join("\n");
  }
  return [
    "# Selected destination: portable export",
    "Keep capability requirements portable and do not claim the destination enforces metadata.",
  ].join("\n");
}

function compatibilityFrontmatter(placement: ResolvedSkillPlacement): string {
  if (placement.host === "codex") {
    return "Requires an Agent Skills-compatible Codex host; runtime capabilities depend on the active session.";
  }
  if (placement.host === "github-copilot") {
    return "Requires GitHub Copilot Agent Skills support and the capabilities reviewed in this package.";
  }
  return "Requires an Agent Skills-compatible host; verify required capabilities before use.";
}

function sameRoot(left: string, right: string): boolean {
  const canonical = (value: string): string => {
    const resolved = path.resolve(value);
    if (!existsSync(resolved)) return resolved;
    try {
      return realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  };
  const a = canonical(left);
  const b = canonical(right);
  return process.platform === "win32"
    ? a.toLocaleLowerCase("en-US") === b.toLocaleLowerCase("en-US")
    : a === b;
}

/**
 * Provider-backed plan generation plus a local-only preview/apply/remove delivery
 * boundary. The renderer never supplies a filesystem path to apply, reveal, or
 * remove; only an opaque preview token or persisted delivery id crosses IPC.
 */
export class SkillBuilder extends AgentBuilder<LiveBuild> {
  private readonly previews = new Map<string, CachedPreview>();
  private readonly placementEnvironment: SkillPlacementEnvironment;
  private readonly scanPackage: SkillPackageSecretScanner;
  private readonly previewTtlMs: number;
  private readonly previewPackageMaxBytes: number;
  private readonly previewCacheMaxEntries: number;
  private readonly registryWriter: (skill: BuiltSkill) => void;

  constructor(
    private readonly emitProgress: (progress: SkillBuildProgress) => void,
    runtime: AgentRuntime,
    options: SkillBuilderOptions = {},
  ) {
    super("SkillBuilder", runtime);
    this.placementEnvironment =
      options.placementEnvironment ?? currentSkillPlacementEnvironment();
    this.scanPackage = options.scanPackage ?? scanRenderedPackage;
    this.previewTtlMs = options.previewTtlMs ?? PREVIEW_TTL_MS;
    this.previewPackageMaxBytes = boundedPreviewLimit(
      options.previewPackageMaxBytes,
      PREVIEW_MAX_PACKAGE_BYTES,
    );
    this.previewCacheMaxEntries = boundedPreviewLimit(
      options.previewCacheMaxEntries,
      PREVIEW_CACHE_MAX_ENTRIES,
    );
    this.registryWriter = options.registryWriter ?? writePersistedSkillAtomic;
  }

  /** Propose a plan (first pass) or refine the current one with NL feedback. */
  async build(input: SkillBuildInput, redactText: ProviderTextRedactor): Promise<SkillPlan> {
    const currentRedactor = requireProviderTextRedactor(redactText);
    const { sessionId, architecture, placement, feedback } = input;
    if (this.active.has(sessionId)) throw new Error("A build is already running for this session.");
    requireCatalogue(architecture, "skill");
    requireTargetPlacement(architecture, "skill", placement);
    const analysis = loadPersistedAnalysis(sessionId);
    if (!analysis) throw new Error("There is no analysis for this recording yet.");

    this.active.add(sessionId);
    try {
      const refining = Boolean(feedback && feedback.trim());
      this.emit(sessionId, "start", refining ? "Refining the plan…" : "Planning the skill…");
      let live = this.live.get(sessionId);
      if (live && (live.architecture !== architecture || live.placement !== placement)) {
        await this.disposeLive(sessionId);
        live = undefined;
      }
      if (!refining || !live) {
        await this.disposeLive(sessionId);
        live = await this.createLive(sessionId, architecture, placement, currentRedactor);
      } else {
        live.textRedaction.current = composeRedactors(
          live.textRedaction.current,
          currentRedactor,
        );
      }
      const prompt = refining
        ? live.textRedaction.current(renderRefinePrompt(feedback!.trim(), live.lastPlan))
        : KICKOFF_PROMPT;
      return await this.runProposeTurn(live, prompt);
    } finally {
      this.active.delete(sessionId);
    }
  }

  /** Render, validate, scan, and inspect without creating any path or file. */
  async preview(
    sessionId: string,
    editedPlan: SkillPlan,
    selection: SkillPlacementSelection,
  ): Promise<SkillPlacementPreview> {
    if (!isValidSessionId(sessionId)) throw new Error("The Skill session is invalid.");
    if (this.active.has(sessionId)) throw new Error("Wait for the current step to finish.");
    if (!loadPersistedAnalysis(sessionId)) {
      throw new Error("There is no analysis for this recording yet.");
    }
    this.beginPreviewReplacement(sessionId);
    const plan = SkillPlanSchema.parse(editedPlan);
    const placement = resolveSkillPlacement(
      plan.architecture,
      selection,
      this.placementEnvironment,
    );
    assertSkillPlanCompatibleWithProfile(plan, placement.profile);

    const built = toBuiltSkill(
      sessionId,
      plan.architecture,
      planToSkillSubmission(plan),
      plan,
    );
    const renderOptions = {
      profile: placement.profile,
      compatibility: compatibilityFrontmatter(placement),
      includeOpenAiMetadata: placement.includeOpenAiMetadata,
    } as const;
    const packageFiles = renderSkillPackage(built, renderOptions);
    if (renderedPackageBytes(packageFiles) > this.previewPackageMaxBytes) {
      throw new Error("The reviewed Skill package is too large to preview safely.");
    }
    assertValidRenderedSkillPackage(built, packageFiles, renderOptions);
    await this.scanPackage(packageFiles);

    const priorSkill = loadPersistedSkill(sessionId);
    const priorDelivery = priorSkill?.deliveries.find(
      (delivery) =>
        delivery.placement === placement.placement &&
        delivery.host === placement.host &&
        delivery.scope === placement.scope &&
        sameRoot(delivery.root, placement.root),
    );
    const ownedPreview = inspectOwnedSkillPackage({
      placement,
      name: built.name,
      sessionId,
      packageFiles,
      prior: priorDelivery,
    });

    const warnings = [
      "Capability metadata is compatibility information, not a runtime sandbox.",
      "Mapped drives and mounted network filesystems cannot be reliably detected and are unsupported backing stores.",
    ];
    if (placement.host === "codex") {
      warnings.push("ChatGPT desktop discovery remains a manual verification gate.");
    }
    if (ownedPreview.operation === "owned-update") {
      warnings.push("Apply will replace only the exact unchanged files owned by this session.");
    }

    const publicPreview: SkillPlacementPreview = {
      placement: placement.placement,
      host: placement.host,
      scope: placement.scope,
      hostLabel: placement.hostLabel,
      scopeLabel: placement.scopeLabel,
      canonicalDestination: ownedPreview.canonicalDestination,
      operation: ownedPreview.operation,
      canApply: ownedPreview.canApply,
      files: ownedPreview.files,
      packageFingerprint: ownedPreview.packageFingerprint,
      compatibility: placement.compatibility,
      compatibilityLabel: placement.compatibilityLabel,
      warnings,
      ...(ownedPreview.reason ? { reason: ownedPreview.reason } : {}),
    };

    if (!ownedPreview.canApply) return publicPreview;

    const contentByPath = new Map<string, string>(
      packageFiles.map((file) => [file.path, file.content]),
    );
    if (!ownedPreview.ownershipMarkerContent) {
      throw new Error("The reviewed Skill ownership preview is incomplete.");
    }
    contentByPath.set(OWNED_SKILL_PACKAGE_MARKER, ownedPreview.ownershipMarkerContent);
    const confirmationFiles = ownedPreview.files.map((file): SkillNativeConfirmationFile => {
      const content = contentByPath.get(file.path);
      if (
        content === undefined ||
        Buffer.byteLength(content, "utf8") !== file.bytes ||
        sha256(content) !== file.sha256
      ) {
        throw new Error("The reviewed Skill confirmation bytes are inconsistent.");
      }
      return { ...file, content };
    });
    if (
      confirmationFiles.reduce((total, file) => total + file.bytes, 0) >
      this.previewPackageMaxBytes
    ) {
      throw new Error("The reviewed Skill package is too large to preview safely.");
    }
    this.reservePreviewCacheEntry();

    const previewId = randomUUID();
    const withId = { ...publicPreview, previewId } as SkillPlacementPreview & {
      previewId: string;
    };
    this.previews.set(previewId, {
      state: "ready",
      expiresAt: Date.now() + this.previewTtlMs,
      sessionId,
      built,
      priorSkill,
      registryFingerprint: registryFingerprint(priorSkill),
      placement,
      packageFiles,
      priorDelivery,
      ownedPreview,
      confirmationFiles,
      publicPreview: withId,
    });
    return withId;
  }

  /** Apply only a cached preview. No renderer plan or path is accepted here. */
  async apply(
    sessionId: string,
    previewId: string,
  ): Promise<{ skill: BuiltSkill; path: string; placement: SkillPlacement }> {
    if (!isValidSessionId(sessionId)) throw new Error("The Skill session is invalid.");
    if (this.active.has(sessionId)) throw new Error("Wait for the current step to finish.");
    this.prunePreviews();
    const cached = this.previews.get(previewId);
    this.previews.delete(previewId);
    if (
      !cached ||
      cached.sessionId !== sessionId ||
      cached.expiresAt < Date.now() ||
      cached.state !== "confirming"
    ) {
      throw new Error("The Skill preview expired or is invalid.");
    }
    if (registryFingerprint(loadPersistedSkill(sessionId)) !== cached.registryFingerprint) {
      throw new Error("The Skill registry changed after preview.");
    }

    this.active.add(sessionId);
    try {
      this.emit(sessionId, "drafting", "Applying the reviewed skill package…");
      assertValidRenderedSkillPackage(cached.built, cached.packageFiles, {
        profile: cached.placement.profile,
        compatibility: compatibilityFrontmatter(cached.placement),
        includeOpenAiMetadata: cached.placement.includeOpenAiMetadata,
      });
      // Re-scan immediately before the first path mutation. Scanner failure and
      // detection both fail closed with the existing package untouched.
      await this.scanPackage(cached.packageFiles);

      const retainedDeliveries = (cached.priorSkill?.deliveries ?? []).filter(
        (delivery) => delivery.id !== cached.ownedPreview.deliveryId,
      );
      if (retainedDeliveries.length >= MAX_SKILL_DELIVERIES) {
        throw new Error("The Skill delivery registry is full.");
      }

      const transaction = beginOwnedSkillPackageTransaction({
        placement: cached.placement,
        name: cached.built.name,
        sessionId,
        packageFiles: cached.packageFiles,
        prior: cached.priorDelivery,
        preview: cached.ownedPreview,
      });
      let finalSkill: BuiltSkill;
      let placedPath: string;
      try {
        const deliveries = [...retainedDeliveries, transaction.delivery];
        placedPath = path.join(transaction.delivery.target, "SKILL.md");
        finalSkill = BuiltSkillSchema.parse({
          ...cached.built,
          deliveries,
          exportedPath: placedPath,
          exportedAt: Date.now(),
        });
        this.registryWriter(finalSkill);
      } catch (error) {
        transaction.rollback();
        throw error;
      }
      try {
        transaction.finalize();
      } catch {
        // Registry and live package are already consistent. A validated hidden
        // backup may remain for recovery, but no unowned destination is touched.
        log.warn("skill package backup cleanup was incomplete");
      }
      this.emit(sessionId, "done", `Skill package applied: ${placedPath}`);
      await this.disposeLive(sessionId);
      return {
        skill: finalSkill,
        path: placedPath,
        placement: cached.placement.placement,
      };
    } finally {
      this.active.delete(sessionId);
    }
  }

  /** Atomically reserve a token and return only its main-owned exact bytes. */
  claimPreviewForConfirmation(
    sessionId: string,
    previewId: string,
  ): SkillNativeConfirmation | null {
    this.prunePreviews();
    const cached = this.previews.get(previewId);
    if (
      !cached ||
      cached.sessionId !== sessionId ||
      cached.expiresAt < Date.now() ||
      cached.state !== "ready" ||
      registryFingerprint(loadPersistedSkill(sessionId)) !== cached.registryFingerprint
    ) {
      return null;
    }
    cached.state = "confirming";
    return {
      preview: cached.publicPreview,
      files: cached.confirmationFiles.map((file) => ({ ...file })),
    };
  }

  /** Discard a same-session token after native cancellation or any failed exit. */
  discardPreview(sessionId: string, previewId: string): boolean {
    this.prunePreviews();
    const cached = this.previews.get(previewId);
    if (!cached || cached.sessionId !== sessionId) return false;
    this.previews.delete(previewId);
    return true;
  }

  override async forget(sessionId: string): Promise<void> {
    this.clearPreviewsForSession(sessionId);
    await super.forget(sessionId);
  }

  override async dispose(): Promise<void> {
    this.previews.clear();
    await super.dispose();
  }

  /** Remove only a persisted, exact, unchanged owned package. */
  async remove(sessionId: string, deliveryId: string): Promise<BuiltSkill> {
    if (!isValidSessionId(sessionId)) throw new Error("The Skill session is invalid.");
    if (this.active.has(sessionId)) throw new Error("Wait for the current step to finish.");
    const skill = loadPersistedSkill(sessionId);
    const delivery = skill?.deliveries.find((candidate) => candidate.id === deliveryId);
    if (!skill || !delivery) throw new Error("The owned Skill delivery was not found.");

    this.active.add(sessionId);
    try {
      const deliveries = skill.deliveries.filter((candidate) => candidate.id !== deliveryId);
      const latest = deliveries.at(-1);
      const updated = BuiltSkillSchema.parse({
        ...skill,
        deliveries,
        exportedPath: latest ? path.join(latest.target, "SKILL.md") : undefined,
        exportedAt: latest ? skill.exportedAt : undefined,
      });
      const transaction = beginOwnedSkillRemoval(delivery, sessionId);
      try {
        this.registryWriter(updated);
      } catch (error) {
        transaction.rollback();
        throw error;
      }
      try {
        transaction.finalize();
      } catch {
        log.warn("removed skill package quarantine cleanup was incomplete");
      }
      return updated;
    } finally {
      this.active.delete(sessionId);
    }
  }

  private prunePreviews(): void {
    const now = Date.now();
    for (const [id, preview] of this.previews) {
      if (preview.expiresAt < now) this.previews.delete(id);
    }
  }

  private beginPreviewReplacement(sessionId: string): void {
    this.prunePreviews();
    for (const cached of this.previews.values()) {
      if (cached.sessionId === sessionId && cached.state === "confirming") {
        throw new Error("Wait for the current Skill confirmation to finish.");
      }
    }
    this.clearPreviewsForSession(sessionId);
  }

  private clearPreviewsForSession(sessionId: string): void {
    for (const [id, cached] of this.previews) {
      if (cached.sessionId === sessionId) this.previews.delete(id);
    }
  }

  private reservePreviewCacheEntry(): void {
    while (this.previews.size >= this.previewCacheMaxEntries) {
      const oldestReady = [...this.previews].find(([, cached]) => cached.state === "ready");
      if (!oldestReady) {
        throw new Error("Too many Skill confirmations are already in progress.");
      }
      this.previews.delete(oldestReady[0]);
    }
  }

  private emit(
    sessionId: string,
    phase: SkillBuildProgress["phase"],
    message: string,
  ): void {
    this.emitProgress({ sessionId, phase, message });
  }

  private async createLive(
    sessionId: string,
    architecture: SkillArchitecture,
    placement: SkillPlacement,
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
        onProgress: (message) => this.emit(sessionId, "working", message),
      }),
      ...createSkillBuilderTools({
        architecture,
        placement,
        onProgress: (message) => this.emit(sessionId, "working", message),
        onPlan: (plan) => {
          holder.plan = plan;
        },
      }),
    ];

    const catalogue = requireCatalogue(architecture, "skill").content;
    const systemContent = [
      SKILL_BUILDER_INSTRUCTIONS,
      placementSupplement(placement),
      catalogue,
    ].join("\n\n").trim();
    const session = await this.runtime.createSession({
      systemInstructions: systemContent,
      tools,
      workingDirectory: dir,
    });

    const live: LiveBuild = {
      sessionId,
      sessionDir: dir,
      architecture,
      placement,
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
    } catch {
      await live.session.abort().catch(() => undefined);
      throw new Error("Skill planning failed before a validated plan was produced.");
    }
    const plan = live.holder.plan;
    if (!plan) throw new Error("The agent finished without proposing a plan.");
    if (live.placement === "codex-user" || live.placement === "codex-repository") {
      assertSkillPlanCompatibleWithProfile(plan, "openai");
    }
    live.lastPlan = plan;
    this.emit(live.sessionId, "done", "Plan ready for your review.");
    return plan;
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
      lines.push(`- values: ${prior.values.map((value) => value.name || value.id).join(", ")}`);
    }
    lines.push("");
  }
  lines.push(`Their feedback: ${feedback}`);
  return lines.join("\n");
}
