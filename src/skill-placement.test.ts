import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DEFAULT_TARGET, buildTargetFor } from "../common/skill";
import { skillPlacementModel, skillTargetFor } from "./skill-placement";

const librarySource = readFileSync(new URL("./Library.tsx", import.meta.url), "utf8");
const preloadSource = readFileSync(
  new URL("../electron/preload.cjs", import.meta.url),
  "utf8",
);

test("placement model exposes every manifest-derived skill destination", () => {
  const defaultSkill = skillPlacementModel(skillTargetFor(DEFAULT_TARGET.architecture));
  assert.equal(defaultSkill.defaultPlacement, "copilot-user");
  assert.deepEqual(
    defaultSkill.actions.map(({ placement, primary, label, title }) => [
      placement,
      primary,
      label,
      title,
    ]),
    [
      ["export", false, "Export…", "Download the skill package to a folder you choose"],
      [
        "copilot-user",
        true,
        "Install for GitHub Copilot user",
        "Install the skill in your GitHub Copilot user skill folder",
      ],
    ],
  );

  const codexSkill = skillPlacementModel(skillTargetFor("agent-skill"));
  assert.equal(codexSkill.defaultPlacement, "codex-user");
  assert.deepEqual(
    codexSkill.actions.map(({ placement, primary, label, title }) => [
      placement,
      primary,
      label,
      title,
    ]),
    [
      [
        "codex-repository",
        false,
        "Install in Codex repository…",
        "Choose a repository and install the skill in its Codex skill folder",
      ],
      ["export", false, "Export…", "Download the skill package to a folder you choose"],
      [
        "codex-user",
        true,
        "Install for Codex user",
        "Install the skill in your Codex user skill folder",
      ],
    ],
  );

  const exportOnly = skillPlacementModel(skillTargetFor("cowork"));
  assert.equal(exportOnly.defaultPlacement, "export");
  assert.deepEqual(
    exportOnly.actions.map(({ placement, primary, label, title }) => [
      placement,
      primary,
      label,
      title,
    ]),
    [
      [
        "export",
        true,
        "Export skill",
        "Download the skill package to a folder you choose",
      ],
    ],
  );
});

test("legacy Scout automation installation keeps its existing presentation", () => {
  const automation = skillPlacementModel(buildTargetFor("scout", "automation"));

  assert.equal(automation.defaultPlacement, "install");
  assert.deepEqual(
    automation.actions.map(({ placement, primary, label, title }) => [
      placement,
      primary,
      label,
      title,
    ]),
    [
      [
        "install",
        true,
        "Add to Scout",
        "Add the skill to Scout so it loads automatically",
      ],
    ],
  );
  assert.equal(automation.installDoneTitle, "Added to Scout");
  assert.equal(automation.installDoneMessage, "is now in Scout — it loads automatically.");
});

test("Skill review visibly edits and validates the exact approved allowed-tools set", () => {
  assert.match(librarySource, /Approved allowed tools/);
  assert.match(librarySource, /value=\{plan\.allowedTools\.join\("\\n"\)\}/);
  assert.match(
    librarySource,
    /onChange=\{\(event\) => updatePlan\(\{[\s\S]{0,300}?allowedTools: event\.currentTarget\.value/,
  );
  assert.match(
    librarySource,
    /normalizeAllowedTools\(plan\.allowedTools\)[\s\S]{0,1200}?previewSkill\(\{[\s\S]{0,180}?plan: reviewedPlan,[\s\S]{0,100}?placement/,
  );
  assert.doesNotMatch(librarySource, /blank means none/);
  assert.match(librarySource, /Blank omits allowed-tools and does not restrict/);
});

test("Skill delivery requires target-bound planning, preview, and opaque-token apply", () => {
  assert.match(
    librarySource,
    /buildSkill\(\{\s*sessionId,\s*architecture,\s*placement,\s*\}\)/,
  );
  assert.match(librarySource, /Choose the delivery target before planning/);
  assert.match(librarySource, /Review the exact package before applying/);
  assert.match(librarySource, /Canonical destination/);
  assert.match(librarySource, /Exact files/);
  assert.match(librarySource, /SHA-256 \{file\.sha256\}/);
  assert.match(librarySource, /previewOperationLabel\(preview\.operation\)/);
  assert.match(librarySource, /preview\.compatibilityLabel/);
  assert.match(librarySource, /preview\.warnings\.map/);
  assert.match(librarySource, /preview\.reason/);
  assert.match(
    librarySource,
    /disabled=\{!preview\.canApply \|\| !preview\.previewId\}[\s\S]{0,180}?applyPreview\(\)/,
  );
  assert.match(
    librarySource,
    /createSkill\(\{\s*sessionId,\s*previewId: preview\.previewId,\s*\}\)/,
  );
  assert.match(
    librarySource,
    /else if \(res\.canceled\) \{\s*setPreview\(null\);[\s\S]{0,180}?setPhase\("plan"\);\s*\} else \{\s*setPreview\(null\);[\s\S]{0,180}?setPhase\("plan"\);/,
  );
  assert.doesNotMatch(librarySource, /createSkill\(sessionId,/);
});

test("persisted deliveries use delivery-bound reveal and confirmed removal", () => {
  assert.match(librarySource, /builtSkill\.deliveries\.map\(\(delivery\) =>/);
  assert.match(
    librarySource,
    /revealSkill\(\{ sessionId, deliveryId \}\)/,
  );
  assert.match(
    librarySource,
    /if \(removeConfirmId !== deliveryId\) return;[\s\S]{0,300}?removeSkill\(\{ sessionId, deliveryId \}\)/,
  );
  assert.match(
    librarySource,
    /onClick=\{\(\) => setRemoveConfirmId\(delivery\.id\)\}[\s\S]{0,100}?Remove…/,
  );
  assert.match(librarySource, /Confirm removal/);
  assert.match(
    librarySource,
    /const revealLegacyDelivery = useCallback\(async \(\) => \{[\s\S]{0,300}?revealSkill\(\{ sessionId \}\)/,
  );
  assert.match(librarySource, /onClick=\{\(\) => void revealLegacyDelivery\(\)\}/);
  assert.match(librarySource, /Reveal legacy file/);
  assert.match(librarySource, /Read-only reveal remains available/);
  assert.doesNotMatch(librarySource, /revealSkill\(sessionId\)/);
});

test("preload exposes only the structured preview and delivery request shapes", () => {
  assert.match(preloadSource, /previewSkill: "skill:preview"/);
  assert.match(preloadSource, /removeSkill: "skill:remove"/);
  for (const method of ["previewSkill", "createSkill", "revealSkill", "removeSkill"]) {
    assert.match(
      preloadSource,
      new RegExp(`${method}: \\(input\\) => ipcRenderer\\.invoke\\(IPC\\.${method}, input\\)`),
    );
  }
  assert.doesNotMatch(preloadSource, /createSkill: \(sessionId, plan, placement\)/);
  assert.doesNotMatch(preloadSource, /revealSkill: \(sessionId\)/);
});

test("every deterministic Skill body field has an explicit review control", () => {
  assert.match(librarySource, /ariaLabel="Skill summary"[\s\S]{0,160}?updatePlan\(\{ summary: v \}\)/);
  assert.match(
    librarySource,
    /ariaLabel="Skill generalization"[\s\S]{0,180}?updatePlan\(\{ generalization: v \}\)/,
  );
  assert.match(librarySource, /Approved fixed values/);
  assert.match(librarySource, /Fixed value \$\{index \+ 1\} token id/);
  assert.match(librarySource, /Fixed value \$\{index \+ 1\} name/);
  assert.match(librarySource, /Fixed value \$\{index \+ 1\} literal/);

  const planEditorSource = readFileSync(new URL("./plan-edit.tsx", import.meta.url), "utf8");
  assert.match(planEditorSource, /aria-label=\{`Step \$\{i \+ 1\} type`\}/);
  assert.match(planEditorSource, /ariaLabel=\{`Step \$\{i \+ 1\} tool`\}/);
  assert.match(planEditorSource, /kind: event\.currentTarget\.value as PlanStep\["kind"\]/);
  assert.match(planEditorSource, /onChange=\{\(value\) => patch\(i, \{ tool: value \}\)\}/);
});
