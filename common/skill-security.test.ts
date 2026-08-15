import assert from "node:assert/strict";
import test from "node:test";

import {
  AllowedToolsSchema,
  assertSkillPlanCompatibleWithProfile,
  assertValidRenderedSkillPackage,
  enforceApprovedAllowedTools,
  normalizeAllowedTools,
  planToSkillSubmission,
  renderSkillBodyFromPlan,
  renderSkillMarkdown,
  renderSkillPackage,
  SkillPlanSchema,
  slugifySkillName,
  toBuiltSkill,
  UnauthorizedAllowedToolsError,
  UnsupportedSkillCapabilityError,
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

test("GitHub Copilot frontmatter quotes every allowed-tool list item", () => {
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
  const markdown = renderSkillMarkdown(built, { profile: "github-copilot" });
  assert.match(markdown, /^---\nname: safe-skill\n/);
  assert.match(markdown, /description: "A description: with YAML punctuation, safely quoted"/);
  assert.match(markdown, /allowed-tools:\n  - "Read"\n  - "Bash\(git \*\)"\n---\n/);
  assert.doesNotMatch(markdown, /\n  - Read\n/);
});

test("the OpenAI package is deterministic and contains only SKILL.md plus agents/openai.yaml", () => {
  const plan = SkillPlanSchema.parse({
    architecture: "agent-skill",
    name: "review-repository-changes",
    title: "Review repository changes",
    description: "Review repository changes and summarize the evidence in order.",
    summary: "Inspect a repository without changing it.",
    generalization: "Apply the same review to any selected repository.",
    steps: [
      {
        kind: "calculation",
        title: "Inspect changes",
        text: "Inspect the selected repository changes and summarize the evidence.",
        tool: "",
      },
    ],
    allowedTools: [],
  });
  const built = toBuiltSkill(
    "20260814-120001-abcdef12",
    plan.architecture,
    planToSkillSubmission(plan),
    plan,
  );
  const options = { profile: "openai", includeOpenAiMetadata: true } as const;

  const first = renderSkillPackage(built, options);
  const second = renderSkillPackage(built, options);

  assert.deepEqual(first, second);
  assert.deepEqual(first.map(({ path }) => path), ["SKILL.md", "agents/openai.yaml"]);
  assert.match(first[0].content, /^---\nname: review-repository-changes\n/);
  assert.doesNotMatch(first[0].content, /^allowed-tools:/m);
  assert.equal(
    first[1].content,
    [
      "interface:",
      '  display_name: "Review repository changes"',
      '  short_description: "Review repository changes and summarize the evidence in order."',
      "policy:",
      "  allow_implicit_invocation: true",
      "",
    ].join("\n"),
  );
  assert.doesNotThrow(() => assertValidRenderedSkillPackage(built, first, options));

  const tampered = first.map((file) => ({ ...file }));
  tampered[0].content += "unreviewed bytes\n";
  assert.throws(
    () => assertValidRenderedSkillPackage(built, tampered, options),
    /rendered skill package is invalid/i,
  );
  assert.throws(
    () => assertValidRenderedSkillPackage(built, [...first].reverse(), options),
    /rendered skill package is invalid/i,
  );
});

test("OpenAI rendering rejects unsupported allowed-tools instead of silently dropping them", () => {
  const plan = SkillPlanSchema.parse({
    ...basePlan,
    steps: [
      {
        kind: "calculation",
        title: "Inspect changes",
        text: "Inspect repository changes.",
        tool: "",
      },
    ],
  });
  const built = toBuiltSkill(
    "20260814-120002-abcdef12",
    plan.architecture,
    planToSkillSubmission(plan),
    plan,
  );

  assert.throws(
    () => renderSkillPackage(built, { profile: "openai", includeOpenAiMetadata: true }),
    UnsupportedSkillCapabilityError,
  );
});

test("OpenAI compatibility and package validation reject foreign-host tool names", () => {
  for (const tool of [
    "Read",
    "Bash(git *)",
    "workiq_search_chats",
    "browser_click",
    "outlook/ListMessages",
  ]) {
    const plan = SkillPlanSchema.parse({
      architecture: "agent-skill",
      name: "foreign-tool-check",
      title: "Foreign tool check",
      description: "Inspect a selected repository and summarize its changes.",
      steps: [
        {
          kind: "calculation",
          title: "Inspect changes",
          text: "Inspect repository changes.",
          tool,
        },
      ],
      allowedTools: [],
    });
    const built = toBuiltSkill(
      "20260814-120003-abcdef12",
      plan.architecture,
      planToSkillSubmission(plan),
      plan,
    );
    const options = { profile: "openai", includeOpenAiMetadata: true } as const;
    // Construct the bytes under the permissive portable profile so both the
    // OpenAI renderer and the complete-package validator independently see the
    // same reviewed foreign-tool payload at their own boundary.
    const rendered = renderSkillPackage(built, {
      profile: "portable",
      includeOpenAiMetadata: true,
    });

    assert.throws(
      () => assertSkillPlanCompatibleWithProfile(plan, "openai"),
      UnsupportedSkillCapabilityError,
      tool,
    );
    assert.throws(
      () => renderSkillPackage(built, options),
      UnsupportedSkillCapabilityError,
      tool,
    );
    assert.throws(
      () => assertValidRenderedSkillPackage(built, rendered, options),
      UnsupportedSkillCapabilityError,
      tool,
    );
  }
});

test("skill names never resolve to Windows reserved device names", () => {
  const reserved = /^(?:con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])$/iu;
  for (const raw of [
    "CON",
    "prn",
    "Aux",
    "NUL",
    "COM1",
    "com9",
    "LPT1",
    "lpt9",
    "CLOCK$",
  ]) {
    const slug = slugifySkillName(raw);
    assert.equal(reserved.test(slug), false, `${raw} became reserved slug ${slug}`);
    assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
  }
  assert.equal(slugifySkillName("CON"), "con-skill");
  assert.equal(slugifySkillName("LPT9"), "lpt9-skill");
});
