import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  AnalysisFeedbackInputSchema,
  AutomationBuildInputSchema,
  SkillBuildInputSchema,
} from "./ipc";

const sessionId = "20260814-120000-abcdef12";

test("provider-bound renderer inputs are strict and bounded", () => {
  assert.deepEqual(
    AnalysisFeedbackInputSchema.parse({ sessionId, overall: "Clarify it.", steps: [] }),
    { sessionId, overall: "Clarify it.", steps: [] },
  );
  assert.equal(
    AnalysisFeedbackInputSchema.safeParse({ sessionId, steps: [], extra: "hidden" }).success,
    false,
  );
  assert.equal(
    AnalysisFeedbackInputSchema.safeParse({ sessionId, overall: "x".repeat(65_537) }).success,
    false,
  );
  assert.equal(
    AnalysisFeedbackInputSchema.safeParse({
      sessionId,
      steps: [{ stepId: "s1", note: "x".repeat(16_385) }],
    }).success,
    false,
  );
  assert.equal(
    AnalysisFeedbackInputSchema.safeParse({
      sessionId,
      steps: Array.from({ length: 257 }, (_, index) => ({
        stepId: `s${index}`,
        note: "bounded",
      })),
    }).success,
    false,
  );

  for (const schema of [SkillBuildInputSchema, AutomationBuildInputSchema]) {
    assert.deepEqual(
      schema.parse({ sessionId, architecture: "agent-skill", feedback: "Refine it." }),
      { sessionId, architecture: "agent-skill", feedback: "Refine it." },
    );
    assert.equal(
      schema.safeParse({
        sessionId,
        architecture: "agent-skill",
        feedback: "x".repeat(65_537),
      }).success,
      false,
    );
    assert.equal(
      schema.safeParse({ sessionId, architecture: "unknown-provider-target" }).success,
      false,
    );
    assert.equal(
      schema.safeParse({ sessionId, architecture: "agent-skill", extra: true }).success,
      false,
    );
  }
});

test("main parses provider-bound renderer input before leases, scans, or prompts", () => {
  const source = readFileSync(new URL("../electron/ipc.ts", import.meta.url), "utf8");
  const boundaries = [
    {
      start: "IPC.analyzeFeedback",
      end: "IPC.getAnalysis",
      parse: "AnalysisFeedbackInputSchema.safeParse(input)",
      gate: "sessionOperations.beginOperation(request.sessionId)",
      use: "buildRedaction(request.sessionId, [feedback])",
    },
    {
      start: "IPC.buildSkill",
      end: "IPC.createSkill",
      parse: "SkillBuildInputSchema.safeParse(input)",
      gate: "sessionOperations.beginOperation(request.sessionId)",
      use: "buildMandatoryProviderTextRedaction(request.sessionId",
    },
    {
      start: "IPC.buildAutomation",
      end: "IPC.createAutomation",
      parse: "AutomationBuildInputSchema.safeParse(input)",
      gate: "sessionOperations.beginOperation(request.sessionId)",
      use: "buildMandatoryProviderTextRedaction(request.sessionId",
    },
  ] as const;

  for (const boundary of boundaries) {
    const start = source.indexOf(boundary.start);
    const end = source.indexOf(boundary.end, start + boundary.start.length);
    assert.ok(start >= 0 && end > start, `${boundary.start} handler was not found`);
    const handler = source.slice(start, end);
    const parseAt = handler.indexOf(boundary.parse);
    const gateAt = handler.indexOf(boundary.gate);
    const useAt = handler.indexOf(boundary.use);
    assert.ok(parseAt >= 0, `${boundary.start} does not parse its input`);
    assert.ok(gateAt > parseAt, `${boundary.start} acquires a lease before parsing`);
    assert.ok(useAt > gateAt, `${boundary.start} scans or prompts before validation/gating`);
  }
});

test("workflow and diagnostic IPC logs never stringify thrown data", () => {
  const source = readFileSync(new URL("../electron/ipc.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /String\(err\)/);
  for (const line of source.split(/\r?\n/u).filter((value) => value.includes("log.warn("))) {
    assert.doesNotMatch(line, /,\s*(?:err|error)\b/u, line);
    assert.doesNotMatch(line, /\.message\b/u, line);
  }
  assert.match(source, /The diagnostic bundle could not be created\./);
  assert.match(source, /Analysis failed before a validated result was produced\./);
  assert.match(source, /Skill planning failed before a validated plan was produced\./);
  assert.match(source, /Automation planning failed before a validated plan was produced\./);
});
