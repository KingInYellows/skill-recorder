import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AnalysisSchema } from "../../common/analysis";
import { BuiltSkillSchema, SkillPlanSchema, type SkillPlan } from "../../common/skill";
import type { SkillPlacementPreview } from "../../common/ipc";
import { FakeAgentRuntime } from "../test-support/fake-agent-runtime";
import {
  SkillBuilder,
  assertPersistedSkillRevealTarget,
  loadPersistedSkill,
  renderSkillNativeConfirmationDetail,
} from "./builder";
import { OWNED_SKILL_PACKAGE_MARKER } from "./owned-skill-package";

interface BuilderSandbox {
  root: string;
  home: string;
  sessions: string;
  outside: string;
  priorSessionsEnvironment?: string;
}

function persistAnalysis(sessions: string, sessionId: string): void {
  const directory = path.join(sessions, sessionId);
  mkdirSync(directory, { recursive: true });
  const analysis = AnalysisSchema.parse({
    version: 1,
    sessionId,
    revision: 1,
    createdAt: 1_786_641_600_000,
    narrationSourceUpdatedAt: null,
    title: "Reviewed recording",
    intent: "Review repository evidence.",
    intentConfidence: "high",
    intentRationale: "The recording showed an evidence review.",
    steps: [],
    feedbackLog: [],
    approved: true,
    approvedAt: 1_786_641_601_000,
  });
  writeFileSync(path.join(directory, "analysis.json"), JSON.stringify(analysis, null, 2));
}

function builderSandbox(t: TestContext, sessionId: string): BuilderSandbox {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-builder-placement-"));
  const home = path.join(root, "home");
  const sessions = path.join(root, "sessions");
  const outside = path.join(root, "outside-placement-roots.txt");
  mkdirSync(home);
  persistAnalysis(sessions, sessionId);
  writeFileSync(outside, "outside placement roots remains unchanged\n");
  const priorSessionsEnvironment = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = sessions;
  t.after(() => {
    assert.equal(readFileSync(outside, "utf8"), "outside placement roots remains unchanged\n");
    if (priorSessionsEnvironment === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = priorSessionsEnvironment;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, sessions, outside, priorSessionsEnvironment };
}

function reviewedPlan(
  version: "one" | "two" = "one",
  name = "reviewed-skill",
): SkillPlan {
  return SkillPlanSchema.parse({
    architecture: "agent-skill",
    name,
    title: "Reviewed skill",
    description: `Review repository evidence using the deterministic ${version} workflow.`,
    summary: `Review the selected repository using workflow ${version}.`,
    generalization: "Apply the same evidence-first review to any selected repository.",
    steps: [
      {
        kind: "calculation",
        title: "Review evidence",
        text: `Inspect the selected repository and report reviewed evidence version ${version}.`,
        tool: "",
      },
    ],
    allowedTools: [],
  });
}

function previewId(preview: SkillPlacementPreview): string {
  const candidate = (preview as SkillPlacementPreview & { previewId?: unknown }).previewId;
  assert.ok(typeof candidate === "string" && candidate.length > 0);
  return candidate;
}

function confirmedPreviewId(
  builder: SkillBuilder,
  sessionId: string,
  preview: SkillPlacementPreview,
): string {
  const id = previewId(preview);
  assert.ok(builder.claimPreviewForConfirmation(sessionId, id));
  return id;
}

function createBuilder(home: string, scans: string[][]): SkillBuilder {
  return new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
    placementEnvironment: { platform: process.platform, homeDir: home },
    scanPackage: async (files) => {
      scans.push(files.map((file) => file.path));
    },
  });
}

test("SkillBuilder preview is dry-run, apply updates reviewed bytes, reveal validates, and remove is exact", async (t) => {
  const sessionId = "20260814-140000-a1b2c3d4";
  const sandbox = builderSandbox(t, sessionId);
  const scans: string[][] = [];
  const builder = createBuilder(sandbox.home, scans);
  const placementRoot = path.join(sandbox.home, ".agents", "skills");

  const firstPreview = await builder.preview(
    sessionId,
    reviewedPlan("one"),
    { placement: "codex-user" },
  );

  assert.equal(firstPreview.operation, "new-install");
  assert.equal(firstPreview.canApply, true);
  assert.ok(
    firstPreview.warnings.includes(
      "Mapped drives and mounted network filesystems cannot be reliably detected and are unsupported backing stores.",
    ),
  );
  assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
  assert.deepEqual(scans, [["SKILL.md", "agents/openai.yaml"]]);

  const first = await builder.apply(sessionId, confirmedPreviewId(builder, sessionId, firstPreview));
  const firstDelivery = first.skill.deliveries.at(-1);
  assert.ok(firstDelivery);
  assert.equal(first.placement, "codex-user");
  assert.equal(first.path, path.join(firstDelivery.target, "SKILL.md"));
  assert.equal(firstDelivery.root, realpathSync.native(placementRoot));
  assert.deepEqual(readdirSync(firstDelivery.target).sort(), [
    OWNED_SKILL_PACKAGE_MARKER,
    "SKILL.md",
    "agents",
  ].sort());
  const firstBytes = readFileSync(first.path, "utf8");
  assert.equal(assertPersistedSkillRevealTarget(sessionId, firstDelivery.id), first.path);
  assert.throws(
    () => assertPersistedSkillRevealTarget(sessionId, "f".repeat(64)),
    /owned Skill delivery was not found/,
  );
  assert.equal(scans.length, 2, "apply must re-scan the exact reviewed package");

  const changedPreview = await builder.preview(
    sessionId,
    reviewedPlan("two"),
    { placement: "codex-user" },
  );
  assert.equal(changedPreview.operation, "owned-update");
  assert.equal(changedPreview.canonicalDestination, firstDelivery.target);
  const changed = await builder.apply(
    sessionId,
    confirmedPreviewId(builder, sessionId, changedPreview),
  );
  const changedDelivery = changed.skill.deliveries.at(-1);
  assert.ok(changedDelivery);
  assert.equal(changedDelivery.target, firstDelivery.target);
  assert.notEqual(readFileSync(changed.path, "utf8"), firstBytes);
  assert.match(readFileSync(changed.path, "utf8"), /version two/);
  assert.equal(scans.length, 4);

  const removed = await builder.remove(sessionId, changedDelivery.id);
  assert.deepEqual(removed.deliveries, []);
  assert.equal(existsSync(changedDelivery.target), false);
  assert.deepEqual(loadPersistedSkill(sessionId)?.deliveries, []);
  assert.deepEqual(
    readdirSync(placementRoot).filter((entry) => entry.startsWith(".skill-recorder-tmp-")),
    [],
  );
});

test("renaming a skill preserves each prior delivery slug for reveal and removal", async (t) => {
  const sessionId = "20260814-140004-5678abcd";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const firstRoot = path.join(sandbox.root, "first-export");
  const renamedRoot = path.join(sandbox.root, "renamed-export");
  mkdirSync(firstRoot);
  mkdirSync(renamedRoot);

  const firstPreview = await builder.preview(
    sessionId,
    reviewedPlan("one"),
    { placement: "export", exportDir: firstRoot },
  );
  const first = await builder.apply(sessionId, confirmedPreviewId(builder, sessionId, firstPreview));
  const firstDelivery = first.skill.deliveries.at(-1);
  assert.ok(firstDelivery);
  assert.equal(firstDelivery.slug, "reviewed-skill");

  const renamedPreview = await builder.preview(
    sessionId,
    reviewedPlan("two", "renamed-reviewed-skill"),
    { placement: "export", exportDir: renamedRoot },
  );
  const renamed = await builder.apply(
    sessionId,
    confirmedPreviewId(builder, sessionId, renamedPreview),
  );
  const renamedDelivery = renamed.skill.deliveries.at(-1);
  assert.ok(renamedDelivery);
  assert.equal(renamed.skill.name, "renamed-reviewed-skill");
  assert.equal(renamedDelivery.slug, "renamed-reviewed-skill");
  assert.deepEqual(
    renamed.skill.deliveries.map((delivery) => delivery.slug),
    ["reviewed-skill", "renamed-reviewed-skill"],
  );
  assert.equal(
    assertPersistedSkillRevealTarget(sessionId, firstDelivery.id),
    path.join(firstDelivery.target, "SKILL.md"),
  );

  const afterRemoval = await builder.remove(sessionId, firstDelivery.id);
  assert.deepEqual(afterRemoval.deliveries.map((delivery) => delivery.id), [renamedDelivery.id]);
  assert.equal(existsSync(firstDelivery.target), false);
  assert.equal(existsSync(renamedDelivery.target), true);
  assert.equal(
    assertPersistedSkillRevealTarget(sessionId, renamedDelivery.id),
    path.join(renamedDelivery.target, "SKILL.md"),
  );
});

test("registry write failures roll back apply and removal filesystem mutations", async (t) => {
  await t.test("apply rollback", async (subtest) => {
    const sessionId = "20260814-140005-6789abcd";
    const sandbox = builderSandbox(subtest, sessionId);
    const builder = new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
      placementEnvironment: { platform: process.platform, homeDir: sandbox.home },
      scanPackage: async () => undefined,
      registryWriter: () => {
        throw new Error("synthetic registry write failure");
      },
    });
    const preview = await builder.preview(
      sessionId,
      reviewedPlan(),
      { placement: "codex-user" },
    );

    await assert.rejects(
      builder.apply(sessionId, confirmedPreviewId(builder, sessionId, preview)),
      /synthetic registry write failure/,
    );

    assert.equal(existsSync(preview.canonicalDestination), false);
    assert.equal(existsSync(path.join(sandbox.sessions, sessionId, "skill.json")), false);
    assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
  });

  await t.test("removal rollback", async (subtest) => {
    const sessionId = "20260814-140006-7890abcd";
    const sandbox = builderSandbox(subtest, sessionId);
    const builder = createBuilder(sandbox.home, []);
    const preview = await builder.preview(
      sessionId,
      reviewedPlan(),
      { placement: "codex-user" },
    );
    const applied = await builder.apply(
      sessionId,
      confirmedPreviewId(builder, sessionId, preview),
    );
    const delivery = applied.skill.deliveries.at(-1);
    assert.ok(delivery);
    const registryPath = path.join(sandbox.sessions, sessionId, "skill.json");
    const registryBefore = readFileSync(registryPath);
    const packageBefore = readFileSync(applied.path);
    const failingBuilder = new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
      placementEnvironment: { platform: process.platform, homeDir: sandbox.home },
      scanPackage: async () => undefined,
      registryWriter: () => {
        throw new Error("synthetic registry write failure");
      },
    });

    await assert.rejects(
      failingBuilder.remove(sessionId, delivery.id),
      /synthetic registry write failure/,
    );

    assert.deepEqual(readFileSync(registryPath), registryBefore);
    assert.deepEqual(readFileSync(applied.path), packageBefore);
    assert.equal(loadPersistedSkill(sessionId)?.deliveries[0]?.id, delivery.id);
    assert.deepEqual(
      readdirSync(delivery.root).filter((entry) => entry.startsWith(".skill-recorder-tmp-")),
      [],
    );
  });
});

test("a 65th distinct delivery is refused without leaving an unregistered package", async (t) => {
  const sessionId = "20260814-140007-8901abcd";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const firstPreview = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const first = await builder.apply(sessionId, confirmedPreviewId(builder, sessionId, firstPreview));
  const delivery = first.skill.deliveries.at(-1);
  assert.ok(delivery);

  const seededRegistry = BuiltSkillSchema.parse({
    ...first.skill,
    deliveries: [
      delivery,
      ...Array.from({ length: 63 }, (_, index) => {
        const root = path.join(sandbox.root, "seeded-deliveries", `root-${index}`);
        return {
          ...delivery,
          id: (index + 1).toString(16).padStart(64, "0"),
          root,
          target: path.join(root, delivery.slug),
          createdAt: delivery.createdAt + index + 1,
        };
      }),
    ],
  });
  const registryPath = path.join(sandbox.sessions, sessionId, "skill.json");
  writeFileSync(registryPath, `${JSON.stringify(seededRegistry, null, 2)}\n`);
  const registryBefore = readFileSync(registryPath);
  const overflowRoot = path.join(sandbox.root, "overflow-export");
  mkdirSync(overflowRoot);
  const overflowPreview = await builder.preview(
    sessionId,
    reviewedPlan("two"),
    { placement: "export", exportDir: overflowRoot },
  );
  assert.equal(overflowPreview.canApply, true);

  await assert.rejects(
    builder.apply(sessionId, confirmedPreviewId(builder, sessionId, overflowPreview)),
    /delivery registry is full/,
  );

  assert.equal(existsSync(overflowPreview.canonicalDestination), false);
  assert.deepEqual(readFileSync(registryPath), registryBefore);
  assert.equal(loadPersistedSkill(sessionId)?.deliveries.length, 64);
  assert.deepEqual(
    readdirSync(overflowRoot).filter((entry) => entry.startsWith(".skill-recorder-tmp-")),
    [],
  );
});

test("SkillBuilder refuses drifted removal and leaves package and registry ownership intact", async (t) => {
  const sessionId = "20260814-140001-e5f6a7b8";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const preview = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const applied = await builder.apply(sessionId, confirmedPreviewId(builder, sessionId, preview));
  const delivery = applied.skill.deliveries.at(-1);
  assert.ok(delivery);
  writeFileSync(applied.path, "local drift must survive refusal\n");

  await assert.rejects(
    builder.remove(sessionId, delivery.id),
    /modified after installation/,
  );

  assert.equal(readFileSync(applied.path, "utf8"), "local drift must survive refusal\n");
  assert.equal(loadPersistedSkill(sessionId)?.deliveries[0]?.id, delivery.id);
  assert.deepEqual(
    readdirSync(delivery.root).filter((entry) => entry.startsWith(".skill-recorder-tmp-")),
    [],
  );
});

test("SkillBuilder returns a non-applicable exact collision preview and no token", async (t) => {
  const sessionId = "20260814-140002-c9d0e1f2";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const collision = path.join(sandbox.home, ".agents", "skills", "reviewed-skill");
  mkdirSync(collision, { recursive: true });
  writeFileSync(path.join(collision, "unowned.txt"), "unowned remains\n");

  const preview = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );

  assert.equal(preview.operation, "collision");
  assert.equal(preview.canApply, false);
  assert.equal(preview.canonicalDestination, realpathSync.native(collision));
  assert.equal("previewId" in preview, false);
  assert.equal(existsSync(path.join(path.dirname(collision), "reviewed-skill-2")), false);
  assert.equal(readFileSync(path.join(collision, "unowned.txt"), "utf8"), "unowned remains\n");
});

test("SkillBuilder preview refuses an architecture placement mismatch before writing", async (t) => {
  const sessionId = "20260814-140003-1234abcd";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const plan = SkillPlanSchema.parse({
    architecture: "cowork",
    name: "reviewed-skill",
    title: "Reviewed skill",
    description: "A reviewed skill.",
  });

  await assert.rejects(
    builder.preview(sessionId, plan, { placement: "codex-user" }),
    /does not support "codex-user" placement/,
  );
  assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
});

test("SkillBuilder preview requires a persisted analysis before rendering or scanning", async (t) => {
  const seededSessionId = "20260814-140008-9012abcd";
  const missingAnalysisSessionId = "20260814-140009-a123bcde";
  const sandbox = builderSandbox(t, seededSessionId);
  mkdirSync(path.join(sandbox.sessions, missingAnalysisSessionId));
  let scanCalls = 0;
  const builder = new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
    placementEnvironment: { platform: process.platform, homeDir: sandbox.home },
    scanPackage: async () => {
      scanCalls += 1;
    },
  });

  await assert.rejects(
    builder.preview(missingAnalysisSessionId, reviewedPlan(), { placement: "codex-user" }),
    /There is no analysis for this recording yet/,
  );

  assert.equal(scanCalls, 0);
  assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
});

test("SkillBuilder caches bounded exact bytes behind a one-time native confirmation claim", async (t) => {
  const sessionId = "20260814-140010-b234cdef";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);

  const unclaimed = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const unclaimedId = previewId(unclaimed);
  await assert.rejects(
    builder.apply(sessionId, unclaimedId),
    /preview expired or is invalid/,
  );
  assert.equal(builder.claimPreviewForConfirmation(sessionId, unclaimedId), null);

  const preview = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const id = previewId(preview);
  const confirmation = builder.claimPreviewForConfirmation(sessionId, id);
  assert.ok(confirmation);
  assert.deepEqual(
    confirmation.files.map((file) => file.path),
    ["SKILL.md", "agents/openai.yaml", OWNED_SKILL_PACKAGE_MARKER],
  );
  for (const file of confirmation.files) {
    assert.equal(Buffer.byteLength(file.content, "utf8"), file.bytes);
    assert.equal(createHash("sha256").update(file.content).digest("hex"), file.sha256);
  }
  assert.match(
    confirmation.files.find((file) => file.ownedMetadata)?.content ?? "",
    new RegExp(sessionId),
  );
  const detail = renderSkillNativeConfirmationDetail(confirmation);
  assert.match(detail, /Exact package contents:/);
  assert.match(detail, /Operation: new-install/);
  assert.match(detail, /Compatibility:/);
  for (const file of confirmation.files) {
    assert.ok(detail.includes(file.content), `${file.path} exact content must be shown`);
  }
  assert.equal(
    builder.claimPreviewForConfirmation(sessionId, id),
    null,
    "a token can reserve only one native confirmation",
  );
  assert.equal(builder.discardPreview(sessionId, id), true);
  await assert.rejects(builder.apply(sessionId, id), /preview expired or is invalid/);
  assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
});

test("SkillBuilder enforces preview byte and cache-entry ceilings", async (t) => {
  const firstSessionId = "20260814-140011-c345defa";
  const secondSessionId = "20260814-140012-d456efab";
  const sandbox = builderSandbox(t, firstSessionId);
  persistAnalysis(sandbox.sessions, secondSessionId);
  let scanCalls = 0;
  const byteBoundBuilder = new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
    placementEnvironment: { platform: process.platform, homeDir: sandbox.home },
    previewPackageMaxBytes: 64,
    scanPackage: async () => {
      scanCalls += 1;
    },
  });
  await assert.rejects(
    byteBoundBuilder.preview(firstSessionId, reviewedPlan(), { placement: "codex-user" }),
    /too large to preview safely/,
  );
  assert.equal(scanCalls, 0, "oversize bytes must be rejected before scanning or caching");

  const cacheBoundBuilder = new SkillBuilder(() => undefined, new FakeAgentRuntime(), {
    placementEnvironment: { platform: process.platform, homeDir: sandbox.home },
    previewCacheMaxEntries: 1,
    scanPackage: async () => undefined,
  });
  const first = await cacheBoundBuilder.preview(
    firstSessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const firstId = previewId(first);
  assert.ok(cacheBoundBuilder.claimPreviewForConfirmation(firstSessionId, firstId));
  await assert.rejects(
    cacheBoundBuilder.preview(secondSessionId, reviewedPlan(), { placement: "codex-user" }),
    /confirmations are already in progress/,
  );
  assert.equal(cacheBoundBuilder.discardPreview(firstSessionId, firstId), true);

  const second = await cacheBoundBuilder.preview(
    secondSessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  const secondId = previewId(second);
  const replacement = await cacheBoundBuilder.preview(
    firstSessionId,
    reviewedPlan("two"),
    { placement: "codex-user" },
  );
  assert.equal(cacheBoundBuilder.claimPreviewForConfirmation(secondSessionId, secondId), null);
  assert.ok(
    cacheBoundBuilder.claimPreviewForConfirmation(firstSessionId, previewId(replacement)),
    "the oldest ready preview should be evicted before the cache grows",
  );
});

test("SkillBuilder clears cached previews when a session is forgotten or the builder is disposed", async (t) => {
  const sessionId = "20260814-140013-e567fabc";
  const sandbox = builderSandbox(t, sessionId);
  const builder = createBuilder(sandbox.home, []);
  const forgotten = await builder.preview(
    sessionId,
    reviewedPlan(),
    { placement: "codex-user" },
  );
  await builder.forget(sessionId);
  assert.equal(
    builder.claimPreviewForConfirmation(sessionId, previewId(forgotten)),
    null,
  );

  const disposed = await builder.preview(
    sessionId,
    reviewedPlan("two"),
    { placement: "codex-user" },
  );
  await builder.dispose();
  assert.equal(builder.claimPreviewForConfirmation(sessionId, previewId(disposed)), null);
});
