import {
  SkillPlanSchema,
  type SkillArchitecture,
  type SkillPlacement,
  type SkillPlan,
} from "../../common/skill";
import type { AgentTool } from "../agent-runtime/types";

/** Everything the builder's skill-specific tools are bound to for one session. */
export interface SkillToolContext {
  architecture: SkillArchitecture;
  placement: SkillPlacement;
  /** Streamed to the UI as the agent works. */
  onProgress?: (message: string) => void;
  /** Called when the agent proposes a (validated) plan for review. */
  onPlan: (plan: SkillPlan) => void;
}

/**
 * Build the skill-specific tools exposed to one Skill Builder session. The agent
 * reads the recording via the shared read-tools (get_analysis / get_timeline), then
 * proposes a reviewable plan (`propose_plan`). The architecture is injected
 * server-side so the provider cannot set it. Final export is deliberately not a
 * provider tool: it is rendered locally and deterministically from the reviewed plan.
 */
export function createSkillBuilderTools(ctx: SkillToolContext): AgentTool[] {
  const { architecture, onPlan } = ctx;
  const progress = (m: string) => ctx.onProgress?.(m);
  // Scout and Cowork catalogues both document exact allowed-tools entries even
  // when their package is exported for manual installation. Placement alone is
  // therefore not the compatibility profile.
  const supportsNamedHostTools = architecture === "scout" || architecture === "cowork";

  const proposePlan: AgentTool = {
    name: "propose_plan",
    description:
      "Propose your reviewable plan for the skill: how you'll generalize the task, the fixed values it hard-codes (each a small id + human name + the literal, referenced from the steps by a {{id}} token), the ordered steps (each with a short title, a description, and the native tool it uses), and the allowed-tools. Call this once per turn, then STOP so the user can review or refine it. Do NOT write the skill body yet.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "kebab-case skill id, e.g. \"submit-expense-records\"." },
        title: { type: "string", description: "Human-friendly title, e.g. \"Submit expense records\"." },
        description: {
          type: "string",
          description: "Trigger-oriented one-liner (becomes the SKILL.md description).",
        },
        summary: { type: "string", description: "Plain-language summary of what the skill does." },
        generalization: {
          type: "string",
          description:
            "How the recorded specifics become a repeatable procedure (the loop/collection insight).",
        },
        values: {
          type: "array",
          description:
            "Genuinely FIXED literals the procedure hard-codes — a canonical URL, file path, repo slug, or constant that is the SAME every run. Each becomes an inline, editable pill in the review UI and is substituted for its {{id}} token when the skill is written. Do NOT create a value for anything discovered at run time or that varies run-to-run — write those as plain step instructions.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "snake_case token key referenced in step text as {{id}}, e.g. \"backlog_url\".",
              },
              name: {
                type: "string",
                description: "Short human label shown on the pill, e.g. \"Blog Backlog v2 URL\".",
              },
              value: {
                type: "string",
                description: "The exact fixed literal (the URL / path / repo slug / constant).",
              },
            },
            required: ["id", "name", "value"],
            additionalProperties: false,
          },
        },
        steps: {
          type: "array",
          description:
            "The generalized procedure as ordered, typed steps. Give each a short title and a description, and tag it as a calculation (reads/derives/decides/formats — no external side effect) or an action (changes the world: submit/send/create/delete).",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["calculation", "action"],
                description: "calculation = no external effect; action = a side effect.",
              },
              title: {
                type: "string",
                description: "Short title/label for the step, e.g. \"List open PRs\".",
              },
              text: {
                type: "string",
                description:
                  "Imperative, generalized description of the step. Reference any fixed value by its {{id}} token instead of writing the literal (e.g. \"open {{backlog_url}} and read the table\").",
              },
              tool: {
                type: "string",
                description: supportsNamedHostTools
                  ? "The exact host capability identifier documented by the selected catalogue."
                  : "A plain capability description, not a host-specific tool identifier.",
              },
            },
            required: ["kind", "title", "text"],
            additionalProperties: false,
          },
        },
        allowedTools: {
          type: "array",
          items: { type: "string" },
          description: supportsNamedHostTools
            ? "Only exact allowed-tools entries documented by the selected host catalogue."
            : "Must be an empty array because the selected target documents no enforceable allowlist field.",
        },
      },
      required: ["name", "title", "description"],
      additionalProperties: false,
    },
    completesRun: true,
    handler: (raw) => {
      const merged = { ...(raw as Record<string, unknown>), architecture };
      const parsed = SkillPlanSchema.safeParse(merged);
      if (!parsed.success) {
        return {
          textResultForLlm:
            "propose_plan rejected — the payload did not match the required schema.",
          resultType: "failure",
        };
      }
      progress("Proposed a plan for your review.");
      onPlan(parsed.data);
      return "Plan recorded and shown to the user. Stop now and wait for their review or refinement.";
    },
  };

  return [proposePlan];
}
