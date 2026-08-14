import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AnalysisSchema } from "../../common/analysis";
import { Describer } from "./describer";
import { FakeAgentRuntime } from "../test-support/fake-agent-runtime";

test("malformed analysis edits are rejected before persistence", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-analysis-edit-"));
  const previous = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  const sessionId = "edit-validation";
  const dir = path.join(root, sessionId);
  mkdirSync(dir);
  const analysis = AnalysisSchema.parse({
    version: 1,
    sessionId,
    revision: 1,
    createdAt: 1,
    narrationSourceUpdatedAt: null,
    title: "Original title",
    intent: "Original intent",
    intentConfidence: "high",
    intentRationale: "Visible evidence",
    steps: [{
      id: "s1",
      title: "Opened the page",
      detail: "Opened the synthetic page.",
      apps: [],
      evidence: [],
      confidence: "high",
    }],
    feedbackLog: [],
    approved: false,
  });
  const file = path.join(dir, "analysis.json");
  const original = `${JSON.stringify(analysis, null, 2)}\n`;
  writeFileSync(file, original);

  const describer = new Describer(() => undefined, new FakeAgentRuntime());
  await assert.rejects(
    describer.edit(sessionId, {
      title: "Attacker title",
      steps: [{ id: "s1", title: 42, detail: "bad" }],
      injected: true,
    }),
  );
  assert.equal(readFileSync(file, "utf8"), original);

  const updated = await describer.edit(sessionId, {
    title: "  Reviewed title  ",
    intent: "  Reviewed intent  ",
    steps: analysis.steps,
  });
  assert.equal(updated.title, "Reviewed title");
  assert.equal(updated.intent, "Reviewed intent");
  assert.deepEqual(AnalysisSchema.parse(JSON.parse(readFileSync(file, "utf8"))), updated);
});
