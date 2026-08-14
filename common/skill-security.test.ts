import assert from "node:assert/strict";
import test from "node:test";

import {
  AllowedToolsSchema,
  enforceApprovedAllowedTools,
  normalizeAllowedTools,
  planToSkillSubmission,
  renderSkillBodyFromPlan,
  renderSkillMarkdown,
  SkillPlanSchema,
  toBuiltSkill,
  UnauthorizedAllowedToolsError,
} from "./skill";

const basePlan = SkillPlanSchema.parse({
  architecture: "agent-skill",
  name: "safe-skill",
  title: "Safe skill",
  description: "Use approved capabilities",
  steps: [],
  allowedTools: ["Read", "Bash(git *)"],
});

test("allowed tools are trimmed and deduplicated in first-approved order", () => {
  assert.deepEqual(
    normalizeAllowedTools([" Read ", "Bash(git *)", "Read"]),
    ["Read", "Bash(git *)"],
  );
});

test("a model may return a strict approved subset or an empty set", () => {
  assert.deepEqual(
    enforceApprovedAllowedTools(["Read"], basePlan.allowedTools),
    ["Read"],
  );
  assert.deepEqual(enforceApprovedAllowedTools([], basePlan.allowedTools), []);
});

test("duplicates do not broaden the approved capability set", () => {
  assert.deepEqual(
    enforceApprovedAllowedTools(["Read", "Read"], basePlan.allowedTools),
    ["Read"],
  );
});

test("unknown and unauthorized tools fail with every attempted addition", () => {
  const canary = "provider-private-capability-canary";
  assert.throws(
    () => enforceApprovedAllowedTools(
      ["Read", "Bash(curl *)", "mcp__host__shell", canary],
      basePlan.allowedTools,
    ),
    (error: unknown) => {
      assert.ok(error instanceof UnauthorizedAllowedToolsError);
      assert.deepEqual(error.unauthorized, ["Bash(curl *)", "mcp__host__shell", canary]);
      assert.equal(error.message.includes(canary), false);
      return true;
    },
  );
  assert.throws(
    () => enforceApprovedAllowedTools(["Bash(curl *)"], []),
    UnauthorizedAllowedToolsError,
  );
});

test("the reviewed plan alone deterministically defines the final body and capabilities", () => {
  const reviewed = SkillPlanSchema.parse({
    ...basePlan,
    summary: "Review the approved repository.",
    generalization: "Apply the same ordered checks to every repository.",
    values: [{ id: "repo_path", name: "Repository path", value: "C:/approved/repo" }],
    steps: [
      {
        kind: "calculation",
        title: "Read source",
        text: "Read source under {{repo_path}}.",
        tool: "Read",
      },
      {
        kind: "action",
        title: "Write result",
        text: "Write the reviewed result in exact order.",
        tool: "Bash(git *)",
      },
    ],
  });
  const first = planToSkillSubmission(reviewed);
  const second = planToSkillSubmission(reviewed);
  assert.deepEqual(first, second);
  assert.equal(first.body, renderSkillBodyFromPlan(reviewed));
  assert.deepEqual(first.allowedTools, reviewed.allowedTools);
  assert.match(first.body, /1\. \*\*Read source\*\*/);
  assert.match(first.body, /2\. \*\*Write result\*\*/);
  assert.match(first.body, /\{\{repo_path\}\}/);
});

test("empty steps, duplicate value ids, and undeclared tokens fail closed", () => {
  assert.throws(() => planToSkillSubmission(basePlan), /at least one reviewed step/);
  assert.equal(
    SkillPlanSchema.safeParse({
      ...basePlan,
      steps: [{ kind: "action", title: "Empty", text: "   " }],
    }).success,
    false,
  );
  const step = { kind: "calculation" as const, title: "Read", text: "Read {{repo}}." };
  assert.throws(
    () => planToSkillSubmission(SkillPlanSchema.parse({
      ...basePlan,
      steps: [step],
      values: [
        { id: "repo", name: "Repo", value: "one" },
        { id: "repo", name: "Repo duplicate", value: "two" },
      ],
    })),
    /identifiers must be unique/,
  );
  assert.throws(
    () => planToSkillSubmission(SkillPlanSchema.parse({ ...basePlan, steps: [step] })),
    /token that is not declared/,
  );
});

test("an approved empty set never becomes model-selected capabilities", () => {
  assert.deepEqual(enforceApprovedAllowedTools([], []), []);
  assert.throws(
    () => enforceApprovedAllowedTools(["Read"], []),
    UnauthorizedAllowedToolsError,
  );
});

test("YAML metacharacters, controls, and malformed scopes are rejected", () => {
  for (const token of [
    "Read\nWrite",
    "!include",
    "[Read]",
    "Read # comment",
    "Bash(git *): injected",
    "Bash(git *(nested))",
    "Read\u0000",
  ]) {
    assert.equal(AllowedToolsSchema.safeParse([token]).success, false, token);
  }
});

test("rendered frontmatter quotes every allowed-tool scalar", () => {
  const built = toBuiltSkill(
    "20260814-120000-abcdef12",
    "agent-skill",
    {
      name: basePlan.name,
      description: "A description: with YAML punctuation, safely quoted",
      allowedTools: basePlan.allowedTools,
      body: "Follow the approved procedure.",
    },
    basePlan,
  );
  const markdown = renderSkillMarkdown(built);
  assert.match(markdown, /^---\nname: safe-skill\n/);
  assert.match(markdown, /description: "A description: with YAML punctuation, safely quoted"/);
  assert.match(markdown, /allowed-tools:\n  - "Read"\n  - "Bash\(git \*\)"\n---\n/);
  assert.doesNotMatch(markdown, /\n  - Read\n/);
});
