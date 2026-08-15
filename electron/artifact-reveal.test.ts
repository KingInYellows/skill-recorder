import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ARTIFACT_REVEAL_REFUSED,
  revealOwnedArtifact,
} from "./artifact-reveal";
import { assertOwnedArtifactTarget } from "./builders/owned-artifact-path";

test("a tampered persisted UNC path never reaches the shell", () => {
  const uncCanary = String.raw`\\attacker.invalid\share\stolen.txt`;
  let validationCalls = 0;
  let shellCalls = 0;

  const result = revealOwnedArtifact(
    { exportedPath: uncCanary },
    () => {
      validationCalls += 1;
      throw new Error(`untrusted ${uncCanary}`);
    },
    () => {
      shellCalls += 1;
    },
  );

  assert.deepEqual(result, { ok: false, error: ARTIFACT_REVEAL_REFUSED });
  assert.equal(validationCalls, 1);
  assert.equal(shellCalls, 0);
  assert.equal(JSON.stringify(result).includes(uncCanary), false);
});

test("the real ownership validator rejects a UNC hint before shell access", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-reveal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const uncCanary = String.raw`\\attacker.invalid\share\automation.json`;
  let shellCalls = 0;

  const result = revealOwnedArtifact(
    { exportedPath: uncCanary },
    (artifact) =>
      assertOwnedArtifactTarget({
        root,
        name: "synthetic automation",
        sessionId: "synthetic-session",
        prior: artifact.exportedPath,
        kind: "automation",
        target: "automation.json",
      }),
    () => {
      shellCalls += 1;
    },
  );

  assert.deepEqual(result, { ok: false, error: ARTIFACT_REVEAL_REFUSED });
  assert.equal(shellCalls, 0);
});

test("only the canonical ownership-validated target reaches the shell", () => {
  const persisted = String.raw`C:\tampered\hint\SKILL.md`;
  const canonical = String.raw`C:\owned-root\synthetic-skill\SKILL.md`;
  const revealed: string[] = [];

  const result = revealOwnedArtifact(
    { exportedPath: persisted },
    (artifact) => {
      assert.equal(artifact.exportedPath, persisted);
      return canonical;
    },
    (target) => revealed.push(target),
  );

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(revealed, [canonical]);
});

test("missing persisted output is refused without validation or shell access", () => {
  let validationCalls = 0;
  let shellCalls = 0;
  const result = revealOwnedArtifact(
    null,
    () => {
      validationCalls += 1;
      return "unused";
    },
    () => {
      shellCalls += 1;
    },
  );

  assert.deepEqual(result, { ok: false, error: ARTIFACT_REVEAL_REFUSED });
  assert.equal(validationCalls, 0);
  assert.equal(shellCalls, 0);
});

test("IPC reveal registrations never pass persisted paths directly to the shell", () => {
  const source = readFileSync(new URL("./ipc.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /assertPersistedSkillRevealTarget\([\s\S]{0,120}?parsed\.data\.sessionId,[\s\S]{0,120}?parsed\.data\.deliveryId/,
  );
  assert.match(source, /assertPersistedAutomationRevealTarget\(sessionId\)/);
  assert.doesNotMatch(source, /showItemInFolder\(skill\.exportedPath\)/);
  assert.doesNotMatch(source, /showItemInFolder\(automation\.exportedPath\)/);
});
