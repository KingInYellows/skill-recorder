import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { AgentToolResultObject } from "../agent-runtime/types";
import type { FrameExtractor } from "../frames/extractor";
import type { FrameRedactor } from "../sensitive/frame-redact";
import { createDescriberTools, type RedactionContext } from "./tools";

const execution = {
  provider: "openai-compatible" as const,
  toolName: "get_frames",
  toolCallId: "test-call",
  signal: new AbortController().signal,
};

function context(
  root: string,
  redaction: RedactionContext,
  options: { frameCount?: number; source?: string; reason?: string } = {},
) {
  const framesDir = path.join(root, "frames");
  mkdirSync(framesDir, { recursive: true });
  const frameCount = options.frameCount ?? 1;
  for (let index = 0; index < frameCount; index += 1) {
    writeFileSync(
      path.join(framesDir, `frame-${index + 1}.jpg`),
      Buffer.from(`RAW-FRAME-SENTINEL-${index + 1}`),
    );
  }
  const extractor = {
    manifest: Array.from({ length: frameCount }, (_value, index) => ({
      file: `frame-${index + 1}.jpg`,
      tMs: 1_000 + index * 10,
      offsetSec: 0,
      source: options.source ?? "event",
      phash: "",
      reason: options.reason ?? "test",
    })),
    extractWindow: async () => undefined,
  } as unknown as FrameExtractor;
  return {
    sessionDir: root,
    startedAt: 1_000,
    extractor,
    redaction: { current: redaction },
    onSubmit: () => undefined,
  };
}

test("text-only sessions never expose frame-listing or frame-reading tools", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-text-tools-"));
  try {
    const tools = createDescriberTools(context(root, {
      redactText: (text) => text,
      frameRedactor: null,
    }), false);
    assert.deepEqual(tools.map((tool) => tool.name), [
      "get_timeline",
      "get_events",
      "get_narration",
      "submit_analysis",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vision sessions withhold every frame when redaction is absent or unavailable", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-withheld-tools-"));
  try {
    const tools = createDescriberTools(context(root, {
      redactText: (text) => text,
      frameRedactor: null,
    }), true);
    const getFrames = tools.find((tool) => tool.name === "get_frames");
    assert.ok(getFrames);
    const result = await getFrames.handler({ fromMs: 0, toMs: 100 }, execution);
    assert.equal(typeof result, "object");
    assert.match((result as AgentToolResultObject).textResultForLlm, /withheld/);
    assert.equal((result as AgentToolResultObject).binaryResultsForLlm, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vision sessions return only the locally redacted bytes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-redacted-tools-"));
  const protectedBytes = Buffer.from("REDACTED-FRAME-SENTINEL");
  const redactor: FrameRedactor = {
    active: true,
    ready: true,
    stats: { framesBlurred: 1, regionsBlurred: 1 },
    redactFrame: async () => protectedBytes,
  };
  try {
    const tools = createDescriberTools(context(root, {
      redactText: (text) => text,
      frameRedactor: redactor,
    }), true);
    const getFrames = tools.find((tool) => tool.name === "get_frames");
    assert.ok(getFrames);
    const result = await getFrames.handler({ fromMs: 0, toMs: 100 }, execution);
    assert.equal(typeof result, "object");
    const binary = (result as AgentToolResultObject).binaryResultsForLlm ?? [];
    assert.equal(binary.length, 1);
    assert.equal(binary[0].data, protectedBytes.toString("base64"));
    assert.notEqual(binary[0].data, Buffer.from("RAW-FRAME-SENTINEL").toString("base64"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("frame listings and image descriptions mask manifest strings at use time", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-frame-manifest-mask-"));
  const canary = `ghp_${"R8".repeat(18)}`;
  const redactor: FrameRedactor = {
    active: true,
    ready: true,
    stats: { framesBlurred: 0, regionsBlurred: 0 },
    redactFrame: async () => Buffer.from("protected"),
  };
  try {
    const tools = createDescriberTools(context(root, {
      redactText: (text) => text,
      frameRedactor: redactor,
    }, { source: canary, reason: canary }), true);
    const listed = await tools.find((tool) => tool.name === "list_frames")!.handler({}, execution);
    assert.equal(String(listed).includes(canary), false);
    assert.match(String(listed), /•/u);

    const viewed = await tools.find((tool) => tool.name === "get_frames")!.handler(
      { fromMs: 0, toMs: 100 },
      execution,
    ) as AgentToolResultObject;
    assert.equal(viewed.textResultForLlm.includes(canary), false);
    assert.equal(viewed.binaryResultsForLlm?.[0].description?.includes(canary), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Copilot-path frame results enforce per-image and aggregate byte budgets", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-frame-budgets-"));
  try {
    const oversized: FrameRedactor = {
      active: true,
      ready: true,
      stats: { framesBlurred: 0, regionsBlurred: 0 },
      redactFrame: async () => Buffer.alloc(4 * 1024 * 1024 + 1),
    };
    const oversizedTools = createDescriberTools(context(root, {
      redactText: (text) => text,
      frameRedactor: oversized,
    }), true);
    const oversizedResult = await oversizedTools.find((tool) => tool.name === "get_frames")!.handler(
      { fromMs: 0, toMs: 100 },
      execution,
    ) as AgentToolResultObject;
    assert.deepEqual(oversizedResult.binaryResultsForLlm, []);
    assert.match(oversizedResult.textResultForLlm, /1 frame\(s\) were withheld/);

    const aggregateRoot = path.join(root, "aggregate");
    mkdirSync(aggregateRoot);
    const bounded: FrameRedactor = {
      active: true,
      ready: true,
      stats: { framesBlurred: 0, regionsBlurred: 0 },
      redactFrame: async () => Buffer.alloc(3 * 1024 * 1024),
    };
    const boundedTools = createDescriberTools(context(aggregateRoot, {
      redactText: (text) => text,
      frameRedactor: bounded,
    }, { frameCount: 6 }), true);
    const aggregateResult = await boundedTools.find((tool) => tool.name === "get_frames")!.handler(
      { fromMs: 0, toMs: 100 },
      execution,
    ) as AgentToolResultObject;
    assert.equal(aggregateResult.binaryResultsForLlm?.length, 4);
    assert.match(aggregateResult.textResultForLlm, /2 frame\(s\) were withheld/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
