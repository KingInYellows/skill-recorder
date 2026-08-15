import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AnalysisSchema } from "../../common/analysis";
import { SessionBundleSchema } from "../../common/bundle";
import { AutomationBuilder } from "../automationbuilder/builder";
import type { AgentToolExecutionContext } from "../agent-runtime/types";
import { SkillBuilder } from "../skillbuilder/builder";
import {
  buildMandatoryProviderTextRedaction,
  MAX_PROVIDER_TOOL_TEXT_BYTES,
  protectProviderTextAtUse,
  type MandatoryProviderTextRedaction,
} from "../sensitive/provider-text-redaction";
import { FakeAgentRuntime } from "../test-support/fake-agent-runtime";
import { createReadTools } from "./read-tools";

const STARTED_AT = 1_786_641_600_000;
const TITLE_CANARY = `ghp_${"A1".repeat(18)}`;
const URL_CANARY = `ghp_${"B2".repeat(18)}`;
const TERMINAL_CANARY = `ghp_${"C3".repeat(18)}`;
const CLIPBOARD_CANARY = `ghp_${"D4".repeat(18)}`;
const CANARIES = [TITLE_CANARY, URL_CANARY, TERMINAL_CANARY, CLIPBOARD_CANARY];

function event(
  seq: number,
  offsetMs: number,
  type: string,
  payload: Record<string, unknown>,
): string {
  return JSON.stringify({
    seq,
    t: offsetMs,
    epoch: STARTED_AT + offsetMs,
    type,
    source: "provider-redaction-test",
    payload,
  });
}

function seedProtectedSession(root: string, sessionId: string): void {
  const dir = path.join(root, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "session.json"), JSON.stringify({
    id: sessionId,
    startedAt: STARTED_AT,
    stoppedAt: STARTED_AT + 5_000,
    platform: process.platform,
    appVersion: "provider-redaction-test",
  }));
  writeFileSync(path.join(dir, "events.jsonl"), [
    event(1, 500, "app.title-change", {
      app: "Browser",
      title: `Sensitive title ${TITLE_CANARY}`,
    }),
    event(2, 1_000, "browser.url", {
      app: "Browser",
      title: "Synthetic page",
      host: "example.test",
      url: `https://example.test/session/${URL_CANARY}`,
    }),
    event(3, 2_000, "terminal.command", {
      app: "Terminal",
      command: `echo ${TERMINAL_CANARY}`,
    }),
    event(4, 3_000, "clipboard.change", {
      textPreview: `copied ${CLIPBOARD_CANARY}`,
    }),
  ].join("\n") + "\n");

  const bundle = SessionBundleSchema.parse({
    version: 1,
    session: {
      id: sessionId,
      startedAt: STARTED_AT,
      stoppedAt: STARTED_AT + 5_000,
      durationMs: 5_000,
      platform: process.platform,
      appVersion: "provider-redaction-test",
    },
    steps: [{
      index: 0,
      startMs: STARTED_AT,
      endMs: STARTED_AT + 5_000,
      durationMs: 5_000,
      boundary: "start",
      app: "Browser",
      titles: [`Sensitive title ${TITLE_CANARY}`],
      hosts: ["example.test"],
      urls: [`https://example.test/session/${URL_CANARY}`],
      commands: [`echo ${TERMINAL_CANARY}`],
      clipboardCount: 1,
      markers: [],
      eventSeqs: [1, 2, 3, 4],
      frames: [],
      summary: `Browser at example.test ran echo ${TERMINAL_CANARY}`,
    }],
    stats: {
      eventCount: 4,
      meaningfulEventCount: 4,
      stepCount: 1,
      frameCount: 0,
      unexplainedFrameCount: 0,
      silentEventCount: 0,
    },
  });
  writeFileSync(path.join(dir, "bundle.json"), JSON.stringify(bundle));

  const analysis = AnalysisSchema.parse({
    version: 1,
    sessionId,
    revision: 1,
    createdAt: STARTED_AT + 6_000,
    narrationSourceUpdatedAt: null,
    title: `Review ${TITLE_CANARY}`,
    intent: `Review the synthetic URL containing ${URL_CANARY}.`,
    intentConfidence: "high",
    intentRationale: `The clipboard contained ${CLIPBOARD_CANARY}.`,
    steps: [{
      id: "s1",
      title: `Opened ${TITLE_CANARY}`,
      detail: `Ran echo ${TERMINAL_CANARY} after copying ${CLIPBOARD_CANARY}.`,
      apps: ["Browser", "Terminal"],
      evidence: [`https://example.test/session/${URL_CANARY}`],
      confidence: "high",
    }],
    feedbackLog: [],
    approved: true,
    approvedAt: STARTED_AT + 7_000,
  });
  writeFileSync(path.join(dir, "analysis.json"), JSON.stringify(analysis));
}

async function freshProtection(sessionId: string): Promise<MandatoryProviderTextRedaction> {
  const protection = await buildMandatoryProviderTextRedaction(sessionId);
  for (const canary of CANARIES) {
    assert.ok(protection.values.includes(canary), `scan did not detect ${canary}`);
  }
  return protection;
}

function assertNoCanaries(results: readonly unknown[], label: string): void {
  const serialized = JSON.stringify(results);
  for (const canary of CANARIES) {
    assert.equal(serialized.includes(canary), false, `${label} leaked ${canary}`);
  }
  assert.match(serialized, /•/, `${label} should contain masked evidence`);
}

test("mandatory provider text scan failures block before any builder runtime is used", async () => {
  const runtime = new FakeAgentRuntime();
  const builder = new SkillBuilder(() => undefined, runtime);
  const scannerFailureCanary = "RAW_SCANNER_FAILURE_MUST_NOT_ESCAPE";

  await assert.rejects(
    buildMandatoryProviderTextRedaction("scan-failure", async () => {
      throw new Error(scannerFailureCanary);
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /on-device sensitive-data check failed/);
      assert.equal(error.message.includes(scannerFailureCanary), false);
      return true;
    },
  );
  assert.equal(runtime.sessions.length, 0);
  await assert.rejects(
    builder.build(
      { sessionId: "scan-failure", architecture: "agent-skill", placement: "export" },
      undefined as never,
    ),
    /text redaction is required/,
  );
  assert.equal(runtime.sessions.length, 0);
  await builder.dispose();
});

test("exact tool output is strictly rescanned, bounded, and failure messages are static", async () => {
  const injected = `ghp_${"E5".repeat(18)}`;
  const protectedText = await protectProviderTextAtUse(
    `late filesystem mutation ${injected}`,
    (text) => text,
  );
  assert.equal(protectedText.includes(injected), false);
  assert.match(protectedText, /•/u);

  const failureCanary = "RAW_USE_SITE_SCANNER_FAILURE";
  await assert.rejects(
    protectProviderTextAtUse("safe", (text) => text, async () => {
      throw new Error(failureCanary);
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(failureCanary), false);
      assert.match(error.message, /withheld/);
      return true;
    },
  );
  await assert.rejects(
    protectProviderTextAtUse("x".repeat(MAX_PROVIDER_TOOL_TEXT_BYTES + 1), (text) => text),
    /withheld/,
  );
});

test("builder read tools rescan a bundle changed after the session redactor was built", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-use-site-rescan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = "use-site-rescan";
  seedProtectedSession(root, sessionId);
  const dir = path.join(root, sessionId);
  const analysis = AnalysisSchema.parse(JSON.parse(readFileSync(path.join(dir, "analysis.json"), "utf8")));
  const tools = createReadTools({
    sessionDir: dir,
    analysis,
    redactText: (text) => text,
  });
  const lateCanary = `ghp_${"F6".repeat(18)}`;
  const bundle = JSON.parse(readFileSync(path.join(dir, "bundle.json"), "utf8")) as Record<string, unknown>;
  (bundle.steps as Array<Record<string, unknown>>)[0].summary = `late ${lateCanary}`;
  writeFileSync(path.join(dir, "bundle.json"), JSON.stringify(bundle));
  const execution: AgentToolExecutionContext = {
    provider: "copilot",
    toolName: "get_timeline",
    toolCallId: "late-mutation",
    signal: new AbortController().signal,
  };
  const result = await tools.find((tool) => tool.name === "get_timeline")!.handler({}, execution);
  assert.equal(typeof result, "string");
  assert.equal(String(result).includes(lateCanary), false);
  assert.match(String(result), /•/u);
});

test("Skill planning, refinement, and creation never return raw captured text", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-skill-redaction-"));
  const sessionId = "protected-skill-builder";
  const sessionsRoot = path.join(root, "sessions");
  const exportRoot = path.join(root, "exports");
  mkdirSync(sessionsRoot);
  mkdirSync(exportRoot);
  const previousSessions = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = sessionsRoot;
  t.after(() => {
    if (previousSessions === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = previousSessions;
    rmSync(root, { recursive: true, force: true });
  });
  seedProtectedSession(sessionsRoot, sessionId);

  const plan = {
    name: "protected-review",
    title: "Protected review",
    description: "Review sanitized repository evidence.",
    summary: "Review sanitized evidence.",
    generalization: "Apply the review to another repository.",
    values: [],
    steps: [{ kind: "calculation", title: "Review", text: "Review the evidence.", tool: "Read" }],
    allowedTools: ["Read"],
  };
  const runtime = new FakeAgentRuntime([{
    turns: [
      { toolCalls: [
        { name: "get_analysis" },
        { name: "get_timeline" },
        { name: "propose_plan", input: plan },
      ] },
      { toolCalls: [
        { name: "get_analysis" },
        { name: "get_timeline" },
        { name: "propose_plan", input: { ...plan, title: "Refined protected review" } },
      ] },
    ],
  }]);
  const builder = new SkillBuilder(() => undefined, runtime, {
    placementEnvironment: { platform: process.platform, homeDir: root },
    // This test isolates provider-bound masking. Package-secret behavior has
    // dedicated production-scanner coverage in provider-workflows.integration.
    scanPackage: async () => undefined,
  });

  await builder.build(
    { sessionId, architecture: "agent-skill", placement: "export" },
    (await freshProtection(sessionId)).redactText,
  );
  const refined = await builder.build(
    {
      sessionId,
      architecture: "agent-skill",
      placement: "export",
      feedback: "Keep it generic.",
    },
    (await freshProtection(sessionId)).redactText,
  );
  const preview = await builder.preview(
    sessionId,
    refined,
    { placement: "export", exportDir: exportRoot },
  );
  assert.equal(preview.canApply, true);
  assert.ok(preview.previewId);
  assert.ok(builder.claimPreviewForConfirmation(sessionId, preview.previewId));
  await builder.apply(sessionId, preview.previewId);

  assert.equal(runtime.sessions.length, 1, "refine should retain one protected session");
  assert.equal(runtime.sessions[0].prompts.length, 2, "preview/apply must not invoke the provider");
  assert.equal(runtime.sessions[0].disposed, true, "apply releases the planning session");
  assertNoCanaries(runtime.sessions[0].toolResults, "Skill Builder tool results");
  await builder.dispose();
});

test("Automation planning and refinement never return raw captured text", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-automation-redaction-"));
  const sessionId = "protected-automation-builder";
  const sessionsRoot = path.join(root, "sessions");
  const automationsRoot = path.join(root, "automations");
  mkdirSync(sessionsRoot);
  const previousSessions = process.env.SKILL_RECORDER_SESSIONS_DIR;
  const previousAutomations = process.env.SKILL_RECORDER_AUTOMATIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = sessionsRoot;
  process.env.SKILL_RECORDER_AUTOMATIONS_DIR = automationsRoot;
  t.after(() => {
    if (previousSessions === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = previousSessions;
    if (previousAutomations === undefined) delete process.env.SKILL_RECORDER_AUTOMATIONS_DIR;
    else process.env.SKILL_RECORDER_AUTOMATIONS_DIR = previousAutomations;
    rmSync(root, { recursive: true, force: true });
  });
  seedProtectedSession(sessionsRoot, sessionId);

  const plan = {
    name: "protected-automation",
    title: "Protected automation",
    description: "Review sanitized evidence on a schedule.",
    summary: "Review sanitized evidence.",
    generalization: "Repeat the safe review.",
    trigger: {
      type: "schedule",
      schedule: {
        kind: "single",
        naturalLanguage: "Every weekday at 8 AM",
        days: [1, 2, 3, 4, 5],
        time: { hour: 8, minute: 0 },
      },
      condition: "",
    },
    values: [],
    steps: [{ label: "Review", prompt: "Review the sanitized evidence." }],
    model: "",
    skillNames: [],
  };
  const runtime = new FakeAgentRuntime([{
    turns: [
      { toolCalls: [
        { name: "get_analysis" },
        { name: "get_timeline" },
        { name: "propose_automation_plan", input: plan },
      ] },
      { toolCalls: [
        { name: "get_analysis" },
        { name: "get_timeline" },
        { name: "propose_automation_plan", input: {
          ...plan,
          title: "Refined protected automation",
        } },
      ] },
    ],
  }]);
  const builder = new AutomationBuilder(() => undefined, runtime);

  await builder.build(
    { sessionId, architecture: "scout" },
    (await freshProtection(sessionId)).redactText,
  );
  const refined = await builder.build(
    { sessionId, architecture: "scout", feedback: "Keep it generic." },
    (await freshProtection(sessionId)).redactText,
  );
  await builder.create(
    sessionId,
    refined,
  );

  assert.equal(runtime.sessions.length, 1, "refine should retain one protected session");
  assert.equal(runtime.sessions[0].prompts.length, 2, "Automation create remains deterministic");
  assertNoCanaries(runtime.sessions[0].toolResults, "Automation Builder tool results");
  await builder.dispose();
});
