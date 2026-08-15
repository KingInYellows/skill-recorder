import { z } from "zod";

import { SkillArchitecture } from "./architecture-registry";
import {
  migrateLegacyInputsToValues,
  renderValues,
  unresolvedTokens,
  ValueSchema,
} from "./values";

export * from "./architecture-registry";

/**
 * The Skill Builder's contract. From an *approved* {@link Analysis} the configured
 * provider session first proposes a **plan** ({@link SkillPlan}) — how it will
 * generalize the recorded task, what fixed values it needs, and which of the target
 * architecture's native tools it will use — which the user refines in natural
 * language. After review, the engine deterministically renders that exact plan as
 * a {@link BuiltSkill} and `SKILL.md` with no post-review provider call. Kept
 * separate from `analysis.ts` (the builder's input); this is the builder's output.
 */

/**
 * A generalized step is either a **calculation** (reads, derives, decides, or formats
 * — no external side effect) or an **action** (changes the world: submit, send, create,
 * delete). Splitting them keeps the plan honest about side effects; the actions are the
 * risky surface.
 */
export const PlanStepKind = z.enum(["calculation", "action"]);
export type PlanStepKind = z.infer<typeof PlanStepKind>;

export const PlanStepSchema = z.preprocess(
  // Earlier plans stored steps as bare strings; surface those as (visible) actions.
  (v) => (typeof v === "string" ? { kind: "action", text: v } : v),
  z.object({
    kind: PlanStepKind,
    /** Short title/label for the step, e.g. "List open PRs". */
    title: z.string().max(512).default(""),
    /** Imperative, generalized description of the step. */
    text: z.string().max(16_384).refine((text) => text.trim().length > 0, {
      message: "Step instructions must not be empty.",
    }),
    /** The native tool/skill this step uses, if any (e.g. "workiq_search_chats"). */
    tool: z.string().max(256).default(""),
  }),
);
export type PlanStep = z.infer<typeof PlanStepSchema>;

/**
 * Capability tokens accepted in SKILL.md `allowed-tools` frontmatter.
 *
 * Keep this deliberately narrower than arbitrary YAML. A token is either a
 * provider-independent tool name (`Read`, `mcp__server__tool`) or a named tool
 * with one shell-style scope (`Bash(git *)`). Newlines, YAML directives/tags,
 * quotes, collection delimiters, and nested parentheses are rejected before
 * model output can reach disk.
 */
export const ALLOWED_TOOL_PATTERN =
  /^[A-Za-z][A-Za-z0-9_.:-]*(?:\([A-Za-z0-9_./:*?=,+@% -]+\))?$/u;

export const AllowedToolSchema = z
  .string()
  .trim()
  .min(1, "Tool identifiers must not be empty.")
  .max(256, "Tool identifiers must be at most 256 characters.")
  .regex(ALLOWED_TOOL_PATTERN, "Tool identifier contains unsupported characters.");

export const AllowedToolsSchema = z
  .array(AllowedToolSchema)
  .max(128, "A skill may declare at most 128 allowed tools.")
  .transform((tools) => [...new Set(tools)]);

export const SKILL_RENDER_PROFILES = [
  "portable",
  "github-copilot",
  "openai",
] as const;
export const SkillRenderProfileSchema = z.enum(SKILL_RENDER_PROFILES);
export type SkillRenderProfile = z.infer<typeof SkillRenderProfileSchema>;

export const SKILL_PLACEMENTS = [
  "copilot-user",
  "codex-user",
  "codex-repository",
  "export",
] as const;
export const SkillPlacementSchema = z.enum(SKILL_PLACEMENTS);
export type SkillPlacement = z.infer<typeof SkillPlacementSchema>;

export const SkillHostSchema = z.enum(["github-copilot", "codex", "portable"]);
export type SkillHost = z.infer<typeof SkillHostSchema>;
export const SkillScopeSchema = z.enum(["user", "repository", "export"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;
export const SkillCompatibilityStatusSchema = z.enum([
  "verified",
  "expected",
  "manual-gate",
]);
export type SkillCompatibilityStatus = z.infer<typeof SkillCompatibilityStatusSchema>;

export const SkillDeliveryFileSchema = z.object({
  path: z.enum(["SKILL.md", "agents/openai.yaml"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().nonnegative(),
});
export type SkillDeliveryFile = z.infer<typeof SkillDeliveryFileSchema>;

export const SkillDeliverySchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  slug: z.string().min(1).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  placement: SkillPlacementSchema,
  host: SkillHostSchema,
  scope: SkillScopeSchema,
  root: z.string().min(1).max(32_768),
  target: z.string().min(1).max(32_768),
  files: z.array(SkillDeliveryFileSchema).min(1).max(2),
  packageFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  compatibility: SkillCompatibilityStatusSchema,
  createdAt: z.number(),
});
export type SkillDelivery = z.infer<typeof SkillDeliverySchema>;

export const MAX_SKILL_DELIVERIES = 64;

const FOREIGN_HOST_TOOL_PATTERNS = [
  /^(?:Bash|Read|Write|Edit|Grep|Glob|WebFetch|WebSearch)(?:\b|\()/iu,
  /^(?:workiq|browser|m365|outlook|teams|sharepoint|onedrive|copilot|scout|cowork|core)[_./:-]/iu,
] as const;

/**
 * Codex and ChatGPT consume the Agent Skills format, but current OpenAI host
 * documentation does not define `allowed-tools` as an enforcement boundary.
 * Known foreign-host tool identifiers therefore fail closed for OpenAI-targeted
 * packages instead of being copied into instructions that cannot honor them.
 */
export function isForeignHostToolName(tool: string): boolean {
  const value = tool.trim();
  return value.length > 0 && FOREIGN_HOST_TOOL_PATTERNS.some((pattern) => pattern.test(value));
}

export class UnsupportedSkillCapabilityError extends Error {
  constructor() {
    super("The reviewed capability set is not compatible with the selected skill host.");
    this.name = "UnsupportedSkillCapabilityError";
  }
}

/** Validate, trim, and deterministically deduplicate capability tokens. */
export function normalizeAllowedTools(tools: readonly string[]): string[] {
  return AllowedToolsSchema.parse([...tools]);
}

export class UnauthorizedAllowedToolsError extends Error {
  readonly unauthorized: readonly string[];

  constructor(unauthorized: readonly string[]) {
    // Provider-controlled capability strings remain available to trusted callers for
    // deterministic comparison, but never belong in renderer errors or logs.
    super("The generated skill requested tools that were not approved.");
    this.name = "UnauthorizedAllowedToolsError";
    this.unauthorized = [...unauthorized];
  }
}

/**
 * Enforce the human-review boundary for a final model submission.
 *
 * A model may tighten the reviewed capability set, including returning an
 * empty set, but it may never add a capability. This function intentionally
 * rejects expansion instead of silently intersecting it so the UI can surface
 * the attempted change and the model can submit a corrected result.
 */
export function enforceApprovedAllowedTools(
  requested: readonly string[],
  approved: readonly string[],
): string[] {
  const normalizedRequested = normalizeAllowedTools(requested);
  const approvedSet = new Set(normalizeAllowedTools(approved));
  const unauthorized = normalizedRequested.filter((tool) => !approvedSet.has(tool));
  if (unauthorized.length) throw new UnauthorizedAllowedToolsError(unauthorized);
  return normalizedRequested;
}

/**
 * The agent's proposed plan, shown to the user before any skill is written.
 * This is what `propose_plan` submits and what the user refines in NL.
 */
export const SkillPlanSchema = z.preprocess(
  migrateLegacyInputsToValues,
  z.object({
  /** Target architecture this plan is written for. */
  architecture: SkillArchitecture,
  /** kebab-case skill id, e.g. "submit-expense-records". */
  name: z.string().max(256).transform(slugifySkillName),
  /** Human-friendly title, e.g. "Submit expense records". */
  title: z.string().max(512),
  /** Trigger-oriented description (becomes the SKILL.md `description`). */
  description: z.string().max(1_024).refine((text) => text.trim().length > 0, {
    message: "Skill description must not be empty.",
  }),
  /** Plain-language summary of what the skill does. */
  summary: z.string().max(8_192).default(""),
  /** How the recorded specifics are generalized (the loop/collection insight). */
  generalization: z.string().max(8_192).default(""),
  /** Named fixed literals (URLs / paths / constants) the steps reference by `{{id}}`. */
  values: z.array(ValueSchema).max(64).default([]),
  /** The generalized procedure as ordered, typed steps (calculations + actions). */
  steps: z.array(PlanStepSchema).max(256).default([]),
  /** Proposed `allowed-tools` frontmatter patterns, e.g. "Bash(git *)". */
  allowedTools: AllowedToolsSchema.default([]),
  }),
);
export type SkillPlan = z.infer<typeof SkillPlanSchema>;

/**
 * The engine-owned payload rendered into `SKILL.md` once the plan is approved.
 * It is derived deterministically from the reviewed plan; providers never submit it.
 */
export const SkillSubmissionSchema = z.object({
  /** kebab-case skill id. */
  name: z.string().max(256).transform(slugifySkillName),
  /** SKILL.md `description` (trigger keywords). */
  description: z.string().max(1_024).refine((text) => text.trim().length > 0, {
    message: "Skill description must not be empty.",
  }),
  /** `allowed-tools` frontmatter patterns. */
  allowedTools: AllowedToolsSchema.default([]),
  /** The markdown instructions body (everything after the frontmatter). */
  body: z.string().max(1024 * 1024),
});
export type SkillSubmission = z.infer<typeof SkillSubmissionSchema>;

/**
 * Render the reviewed plan into a stable instructions body. Every ordered step,
 * declared value, and per-step tool is copied from the plan; there is no model-authored
 * post-review prose. Unknown value tokens and ambiguous duplicate ids fail closed.
 */
export function renderSkillBodyFromPlan(planInput: SkillPlan): string {
  const plan = SkillPlanSchema.parse(planInput);
  if (plan.steps.length === 0) {
    throw new Error("Add at least one reviewed step before creating the skill.");
  }

  const valueIds = plan.values.map((value) => value.id);
  if (new Set(valueIds).size !== valueIds.length) {
    throw new Error("Reviewed value identifiers must be unique.");
  }
  const tokenBearingText = [
    plan.title,
    plan.description,
    plan.summary,
    plan.generalization,
    ...plan.values.map((value) => value.name),
    ...plan.steps.flatMap((step) => [step.title, step.text, step.tool]),
  ].join("\n");
  if (unresolvedTokens(tokenBearingText, plan.values).length > 0) {
    throw new Error("The reviewed plan references a value token that is not declared.");
  }

  const lines: string[] = [`# ${plan.title}`];
  if (plan.summary.trim()) lines.push("", plan.summary);
  if (plan.generalization.trim()) {
    lines.push("", "## Generalization", "", plan.generalization);
  }
  if (plan.values.length > 0) {
    lines.push("", "## Approved fixed values", "");
    plan.values.forEach((value, index) => {
      const label = value.name.trim() || `Value ${index + 1}`;
      lines.push(`- ${label}: {{${value.id}}}`);
    });
  }
  lines.push("", "## Procedure", "");
  plan.steps.forEach((step, index) => {
    const title = step.title.trim() || `Step ${index + 1}`;
    lines.push(`${index + 1}. **${title}** (${step.kind})`, `   ${step.text}`);
    if (step.tool.trim()) lines.push(`   - Tool: ${step.tool}`);
  });
  return `${lines.join("\n").trim()}\n`;
}

/** Convert a human-reviewed plan into the only final Skill payload permitted. */
export function planToSkillSubmission(planInput: SkillPlan): SkillSubmission {
  const plan = SkillPlanSchema.parse(planInput);
  return SkillSubmissionSchema.parse({
    name: plan.name,
    description: plan.description,
    allowedTools: normalizeAllowedTools(plan.allowedTools),
    body: renderSkillBodyFromPlan(plan),
  });
}

/** Validate host-specific capability truthfulness before rendering a package. */
export function assertSkillPlanCompatibleWithProfile(
  planInput: SkillPlan,
  profile: SkillRenderProfile,
): SkillPlan {
  const plan = SkillPlanSchema.parse(planInput);
  if (profile !== "openai") return plan;
  if (plan.allowedTools.length > 0) throw new UnsupportedSkillCapabilityError();
  if (plan.steps.some((step) => isForeignHostToolName(step.tool))) {
    throw new UnsupportedSkillCapabilityError();
  }
  return plan;
}

/** The full, persisted result of a build for a session. */
export const BuiltSkillSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().max(128),
  architecture: SkillArchitecture,
  name: z.string().max(60),
  description: z.string().max(1_024),
  allowedTools: AllowedToolsSchema.default([]),
  /** The markdown instructions body. */
  body: z.string().max(1024 * 1024),
  /** Fixed values substituted into the body at render time (the pill literals). */
  values: z.array(ValueSchema).max(64).default([]),
  /** The plan the skill was built from (for the UI / re-export). */
  plan: SkillPlanSchema.nullable().default(null),
  /** Exact owned placements. Legacy records may have only `exportedPath`. */
  deliveries: z.array(SkillDeliverySchema).max(MAX_SKILL_DELIVERIES).default([]),
  createdAt: z.number(),
  /** Absolute path of the exported SKILL.md, once exported. */
  exportedPath: z.string().optional(),
  exportedAt: z.number().optional(),
});
export type BuiltSkill = z.infer<typeof BuiltSkillSchema>;

/** Coerce arbitrary text into a safe kebab-case skill name Scout will accept. */
export function slugifySkillName(raw: string): string {
  let slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (!slug) slug = "recorded-skill";
  // Windows reserves these names even when an extension is present. Normalize
  // during review so the displayed/approved name still matches its directory.
  if (/^(?:con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])$/iu.test(slug)) {
    slug = `${slug}-skill`;
  }
  return slug;
}

/** Build a full BuiltSkill from an agent submission + engine-managed fields. */
export function toBuiltSkill(
  sessionId: string,
  architecture: SkillArchitecture,
  submission: SkillSubmission,
  plan: SkillPlan | null,
): BuiltSkill {
  return BuiltSkillSchema.parse({
    version: 1,
    sessionId,
    architecture,
    name: slugifySkillName(submission.name),
    description: submission.description,
    allowedTools: submission.allowedTools,
    body: submission.body,
    values: plan?.values ?? [],
    plan,
    createdAt: Date.now(),
  });
}

/**
 * Render a {@link BuiltSkill} to the exact `SKILL.md` text Scout parses:
 * YAML frontmatter (`name`, `description`, optional `allowed-tools`) followed by
 * the instructions body, with each `{{id}}` value token substituted for its literal.
 * The description is emitted as a double-quoted scalar so colons/commas in it never
 * break the YAML.
 */
export interface RenderSkillMarkdownOptions {
  profile?: SkillRenderProfile;
  compatibility?: string;
}

export function renderSkillMarkdown(
  skill: BuiltSkill,
  options: RenderSkillMarkdownOptions = {},
): string {
  const profile = options.profile ?? "portable";
  SkillRenderProfileSchema.parse(profile);
  const lines: string[] = ["---", `name: ${slugifySkillName(skill.name)}`];
  // JSON.stringify yields a valid YAML double-quoted scalar for normal text.
  lines.push(`description: ${JSON.stringify(renderValues(skill.description, skill.values).trim())}`);
  if (options.compatibility?.trim()) {
    const compatibility = options.compatibility.trim();
    if (compatibility.length > 500) {
      throw new Error("Skill compatibility metadata must be at most 500 characters.");
    }
    lines.push(`compatibility: ${JSON.stringify(compatibility)}`);
  }
  const tools = normalizeAllowedTools(skill.allowedTools);
  if (tools.length) {
    if (profile === "openai") throw new UnsupportedSkillCapabilityError();
    if (profile === "github-copilot") {
      // GitHub Copilot documents either a scalar or YAML array. Preserve each
      // reviewed capability exactly so scoped expressions remain unambiguous.
      lines.push("allowed-tools:");
      for (const tool of tools) lines.push(`  - ${JSON.stringify(tool)}`);
    } else {
      // The open Agent Skills specification defines this experimental field as
      // one space-separated scalar. It remains metadata, not a sandbox claim.
      lines.push(`allowed-tools: ${JSON.stringify(tools.join(" "))}`);
    }
  }
  lines.push("---", "");
  lines.push(renderValues(skill.body, skill.values).trim(), "");
  return lines.join("\n");
}

export interface RenderedSkillPackageFile {
  path: "SKILL.md" | "agents/openai.yaml";
  content: string;
}

export interface RenderSkillPackageOptions extends RenderSkillMarkdownOptions {
  includeOpenAiMetadata?: boolean;
}

function shortenedDescription(text: string): string {
  const value = text.trim();
  return value.length <= 160 ? value : `${value.slice(0, 159).trimEnd()}…`;
}

/** Deterministic ChatGPT desktop presentation and invocation metadata. */
export function renderOpenAiSkillMetadata(skill: BuiltSkill): string {
  const title = skill.plan?.title.trim() || skill.name;
  const description = shortenedDescription(renderValues(skill.description, skill.values));
  return [
    "interface:",
    `  display_name: ${JSON.stringify(title)}`,
    `  short_description: ${JSON.stringify(description)}`,
    "policy:",
    "  allow_implicit_invocation: true",
    "",
  ].join("\n");
}

/** Render the complete reviewed package in a stable path order. */
export function renderSkillPackage(
  skill: BuiltSkill,
  options: RenderSkillPackageOptions = {},
): RenderedSkillPackageFile[] {
  const profile = options.profile ?? "portable";
  if (skill.plan) assertSkillPlanCompatibleWithProfile(skill.plan, profile);
  const files: RenderedSkillPackageFile[] = [
    { path: "SKILL.md", content: renderSkillMarkdown(skill, options) },
  ];
  if (options.includeOpenAiMetadata) {
    files.push({ path: "agents/openai.yaml", content: renderOpenAiSkillMetadata(skill) });
  }
  return files;
}

/**
 * Validate the whole in-memory package before any filesystem operation. This is
 * intentionally strict about the renderer-owned file set and exact deterministic
 * bytes; arbitrary frontmatter or extra files never reach a placement writer.
 */
export function assertValidRenderedSkillPackage(
  skill: BuiltSkill,
  files: readonly RenderedSkillPackageFile[],
  options: RenderSkillPackageOptions = {},
): void {
  const expected = renderSkillPackage(skill, options);
  if (files.length !== expected.length) throw new Error("The rendered skill package is invalid.");
  for (let index = 0; index < expected.length; index += 1) {
    const actual = files[index];
    const wanted = expected[index];
    if (actual.path !== wanted.path || actual.content !== wanted.content) {
      throw new Error("The rendered skill package is invalid.");
    }
    if (!actual.content || actual.content.includes("\u0000") || actual.content.includes("\r")) {
      throw new Error("The rendered skill package is invalid.");
    }
  }

  const markdown = expected[0].content;
  const frontmatterEnd = markdown.indexOf("\n---\n", 4);
  if (!markdown.startsWith("---\n") || frontmatterEnd < 0) {
    throw new Error("The rendered skill package is invalid.");
  }
  const topLevelKeys = markdown
    .slice(4, frontmatterEnd)
    .split("\n")
    .filter((line) => line && !/^\s/u.test(line))
    .map((line) => line.slice(0, line.indexOf(":")));
  const supported = new Set(["name", "description", "compatibility", "allowed-tools"]);
  if (
    !topLevelKeys.includes("name") ||
    !topLevelKeys.includes("description") ||
    topLevelKeys.some((key) => !supported.has(key))
  ) {
    throw new Error("The rendered skill package is invalid.");
  }
}
