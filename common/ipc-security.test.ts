import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  AnalysisFeedbackInputSchema,
  AutomationBuildInputSchema,
  SkillApplyRequestSchema,
  SkillBuildInputSchema,
  SkillDeliveryRequestSchema,
  SkillPreviewRequestSchema,
  SkillRevealRequestSchema,
} from "./ipc";
import { SkillPlanSchema } from "./skill";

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

  assert.deepEqual(
    SkillBuildInputSchema.parse({
      sessionId,
      architecture: "agent-skill",
      placement: "codex-user",
      feedback: "Refine it.",
    }),
    {
      sessionId,
      architecture: "agent-skill",
      placement: "codex-user",
      feedback: "Refine it.",
    },
  );
  assert.equal(
    SkillBuildInputSchema.safeParse({
      sessionId,
      architecture: "agent-skill",
      placement: "codex-user",
      feedback: "x".repeat(65_537),
    }).success,
    false,
  );
  assert.equal(
    SkillBuildInputSchema.safeParse({
      sessionId,
      architecture: "unknown-provider-target",
      placement: "codex-user",
    }).success,
    false,
  );
  assert.equal(
    SkillBuildInputSchema.safeParse({
      sessionId,
      architecture: "agent-skill",
      placement: "install",
    }).success,
    false,
  );
  assert.equal(
    SkillBuildInputSchema.safeParse({
      sessionId,
      architecture: "agent-skill",
      placement: "codex-user",
      extra: true,
    }).success,
    false,
  );

  assert.deepEqual(
    AutomationBuildInputSchema.parse({
      sessionId,
      architecture: "agent-skill",
      feedback: "Refine it.",
    }),
    { sessionId, architecture: "agent-skill", feedback: "Refine it." },
  );

  const plan = SkillPlanSchema.parse({
    architecture: "agent-skill",
    name: "strict-preview",
    title: "Strict preview",
    description: "Use for a strict preview.",
    steps: [{ kind: "calculation", title: "Answer", text: "Return a fixed answer." }],
  });
  assert.equal(
    SkillPreviewRequestSchema.safeParse({
      sessionId,
      plan,
      placement: "codex-user",
      exportDir: "C:\\renderer-path-must-not-cross-ipc",
    }).success,
    false,
  );
  assert.equal(
    SkillApplyRequestSchema.safeParse({ sessionId, previewId: "not-a-uuid" }).success,
    false,
  );
  assert.equal(
    SkillDeliveryRequestSchema.safeParse({
      sessionId,
      deliveryId: "a".repeat(64),
      target: "C:\\renderer-path-must-not-cross-ipc",
    }).success,
    false,
  );
  assert.deepEqual(SkillRevealRequestSchema.parse({ sessionId }), { sessionId });
  assert.equal(
    SkillRevealRequestSchema.safeParse({
      sessionId,
      deliveryId: "a".repeat(64),
      target: "C:\\renderer-path-must-not-cross-ipc",
    }).success,
    false,
  );
  assert.equal(SkillDeliveryRequestSchema.safeParse({ sessionId }).success, false);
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
      end: "IPC.previewSkill",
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

test("Skill apply reserves one token, confirms main-cached exact bytes, and discards every exit", () => {
  const source = readFileSync(new URL("../electron/ipc.ts", import.meta.url), "utf8");
  const start = source.indexOf("IPC.createSkill");
  const end = source.indexOf("IPC.getSkill", start + "IPC.createSkill".length);
  assert.ok(start >= 0 && end > start, "Skill apply handler was not found");
  const handler = source.slice(start, end);
  const parseAt = handler.indexOf("SkillApplyRequestSchema.safeParse(input)");
  const gateAt = handler.indexOf("sessionOperations.beginOperation(request.sessionId)");
  const claimAt = handler.indexOf("builder.claimPreviewForConfirmation(");
  const nativeDetailAt = handler.indexOf("renderSkillNativeConfirmationDetail(confirmationPreview)");
  const dialogAt = handler.indexOf("dialog.showMessageBox");
  const applyAt = handler.indexOf("builder.apply(request.sessionId, request.previewId)");
  const discardAt = handler.indexOf("builder.discardPreview(request.sessionId, request.previewId)");
  const endOperationAt = handler.indexOf("sessionOperations.endOperation(request.sessionId)");

  assert.ok(parseAt >= 0);
  assert.ok(gateAt > parseAt, "the operation gate must precede token claim");
  assert.ok(claimAt > gateAt, "the token must be claimed only after acquiring the gate");
  assert.ok(nativeDetailAt > claimAt, "native detail must use the claimed main-owned bytes");
  assert.ok(dialogAt > nativeDetailAt, "exact bytes must be prepared before the native dialog");
  assert.ok(applyAt > dialogAt, "apply must follow native confirmation");
  assert.ok(discardAt > applyAt, "the finally path must discard success, cancel, and error exits");
  assert.ok(endOperationAt > discardAt, "token disposal must occur before releasing the gate");
  assert.doesNotMatch(handler, /builder\.getPreview\(/);
});
