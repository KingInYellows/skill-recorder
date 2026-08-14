import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DEFAULT_TARGET, TARGETS } from "../common/skill";
import { skillPlacementModel, skillTargetFor } from "./skill-placement";

const librarySource = readFileSync(new URL("./Library.tsx", import.meta.url), "utf8");

test("placement model preserves Scout and Cowork action ordering", () => {
  const defaultSkill = skillPlacementModel(skillTargetFor(DEFAULT_TARGET.architecture));
  assert.equal(defaultSkill.defaultPlacement, "install");
  assert.deepEqual(
    defaultSkill.actions.map(({ placement, primary, label }) => [placement, primary, label]),
    [
      ["export", false, "Export…"],
      ["install", true, "Add to Scout"],
    ],
  );
  assert.equal(defaultSkill.installDoneTitle, "Added to Scout");
  assert.equal(defaultSkill.installDoneMessage, "is now in Scout — it loads automatically.");

  const exportOnlyTarget = TARGETS.find(
    (target) =>
      target.kind === "skill" &&
      target.enabled &&
      target.placements.length === 1 &&
      target.placements[0] === "export" &&
      target.architecture !== DEFAULT_TARGET.architecture,
  );
  assert.ok(exportOnlyTarget);

  const exportOnly = skillPlacementModel(skillTargetFor(exportOnlyTarget.architecture));
  assert.equal(exportOnly.defaultPlacement, "export");
  assert.deepEqual(
    exportOnly.actions.map(({ placement, primary, label }) => [placement, primary, label]),
    [["export", true, "Export skill"]],
  );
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
    /normalizeAllowedTools\(plan\.allowedTools\)[\s\S]{0,800}?createSkill\(sessionId, reviewedPlan, which\)/,
  );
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
