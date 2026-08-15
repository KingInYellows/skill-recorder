import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import type { RenderedSkillPackageFile, SkillDelivery } from "../../common/skill";
import {
  OWNED_SKILL_PACKAGE_MARKER,
  beginOwnedSkillPackageTransaction,
  beginOwnedSkillRemoval,
  inspectOwnedSkillPackage,
  type InspectOwnedSkillPackageRequest,
  type SkillPackageFaultPoint,
} from "./owned-skill-package";
import {
  resolveSkillPlacement,
  type ResolvedSkillPlacement,
} from "./placement-target";

const SESSION_A = "20260814-130000-aaaabbbb";
const SESSION_B = "20260814-130001-ccccdddd";
const SKILL_NAME = "Reviewed skill";
const SKILL_SLUG = "reviewed-skill";
const TEMP_PREFIX = ".skill-recorder-tmp-";

interface Sandbox {
  root: string;
  home: string;
  exportRoot: string;
  repository: string;
  outside: string;
  canary: string;
}

function temporarySandbox(t: TestContext): Sandbox {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-owned-package-"));
  const home = path.join(root, "home");
  const exportRoot = path.join(root, "export");
  const repository = path.join(root, "repository");
  const outside = path.join(root, "outside-placement-roots");
  mkdirSync(home);
  mkdirSync(exportRoot);
  mkdirSync(path.join(repository, ".git"), { recursive: true });
  mkdirSync(outside);
  const canary = path.join(outside, "canary.txt");
  writeFileSync(canary, "outside placement roots remains unchanged\n");
  t.after(() => {
    if (existsSync(root)) {
      assert.equal(readFileSync(canary, "utf8"), "outside placement roots remains unchanged\n");
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, home, exportRoot, repository, outside, canary };
}

function environment(sandbox: Sandbox) {
  return { platform: process.platform, homeDir: sandbox.home } as const;
}

function codexUserPlacement(sandbox: Sandbox): ResolvedSkillPlacement {
  return resolveSkillPlacement(
    "agent-skill",
    { placement: "codex-user" },
    environment(sandbox),
  );
}

function exportPlacement(sandbox: Sandbox): ResolvedSkillPlacement {
  return resolveSkillPlacement(
    "agent-skill",
    { placement: "export", exportDir: sandbox.exportRoot },
    environment(sandbox),
  );
}

function repositoryPlacement(sandbox: Sandbox): ResolvedSkillPlacement {
  return resolveSkillPlacement(
    "agent-skill",
    { placement: "codex-repository", repositoryDir: sandbox.repository },
    environment(sandbox),
  );
}

function packageFiles(version: "one" | "two" = "one"): RenderedSkillPackageFile[] {
  return [
    {
      path: "SKILL.md",
      content: [
        "---",
        "name: reviewed-skill",
        `description: Deterministic reviewed package version ${version}.`,
        "---",
        "",
        "# Reviewed skill",
        "",
        `Apply reviewed instructions version ${version}.`,
        "",
      ].join("\n"),
    },
    {
      path: "agents/openai.yaml",
      content: [
        "interface:",
        '  display_name: "Reviewed skill"',
        `  short_description: "Deterministic package ${version}"`,
        "policy:",
        "  allow_implicit_invocation: true",
        "",
      ].join("\n"),
    },
  ];
}

function request(
  placement: ResolvedSkillPlacement,
  files: readonly RenderedSkillPackageFile[],
  prior?: SkillDelivery,
  sessionId = SESSION_A,
): InspectOwnedSkillPackageRequest {
  return {
    placement,
    name: SKILL_NAME,
    sessionId,
    packageFiles: files,
    ...(prior ? { prior } : {}),
  };
}

function install(
  placement: ResolvedSkillPlacement,
  files: readonly RenderedSkillPackageFile[] = packageFiles(),
  sessionId = SESSION_A,
): SkillDelivery {
  const input = request(placement, files, undefined, sessionId);
  const first = inspectOwnedSkillPackage(input);
  const second = inspectOwnedSkillPackage(input);
  assert.equal(first.operation, "new-install");
  assert.equal(first.canApply, true);
  assert.deepEqual(second, first, "preview must be deterministic");
  const transaction = beginOwnedSkillPackageTransaction({ ...input, preview: first });
  transaction.finalize();
  return transaction.delivery;
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function expectedDescriptors(files: readonly RenderedSkillPackageFile[]) {
  return files.map((file) => {
    const bytes = Buffer.from(file.content, "utf8");
    return { path: file.path, sha256: digest(bytes), bytes: bytes.byteLength };
  });
}

function assertExactInstalledPackage(
  delivery: SkillDelivery,
  files: readonly RenderedSkillPackageFile[],
  sessionId = SESSION_A,
): void {
  assert.deepEqual(readdirSync(delivery.target).sort(), [
    OWNED_SKILL_PACKAGE_MARKER,
    "SKILL.md",
    "agents",
  ].sort());
  assert.deepEqual(readdirSync(path.join(delivery.target, "agents")), ["openai.yaml"]);
  for (const file of files) {
    assert.equal(
      readFileSync(path.join(delivery.target, ...file.path.split("/")), "utf8"),
      file.content,
    );
  }

  const descriptors = expectedDescriptors(files);
  const packageFingerprint = digest(
    descriptors.map((file) => `${file.path}\u0000${file.sha256}\u0000${file.bytes}`).join("\n"),
  );
  const marker = {
    version: 2,
    kind: "skill-package",
    sessionId,
    slug: SKILL_SLUG,
    placement: delivery.placement,
    host: delivery.host,
    scope: delivery.scope,
    rootSha256: digest(delivery.root),
    packageFingerprint,
    files: descriptors,
  };
  assert.equal(
    readFileSync(path.join(delivery.target, OWNED_SKILL_PACKAGE_MARKER), "utf8"),
    `${JSON.stringify(marker, null, 2)}\n`,
  );
  assert.deepEqual(delivery.files, descriptors);
  assert.equal(delivery.slug, SKILL_SLUG);
  assert.equal(delivery.packageFingerprint, packageFingerprint);
}

function snapshotDirectory(directory: string): string[] {
  const result: string[] = [];
  const walk = (current: string, relative: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const absolute = path.join(current, entry);
      const child = relative ? `${relative}/${entry}` : entry;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        result.push(`L ${child}`);
      } else if (stat.isDirectory()) {
        result.push(`D ${child}`);
        walk(absolute, child);
      } else {
        result.push(`F ${child} ${readFileSync(absolute).toString("base64")}`);
      }
    }
  };
  walk(directory, "");
  return result;
}

function assertNoTransactionTemps(root: string): void {
  for (const directory of [root, path.dirname(root)]) {
    if (!existsSync(directory)) continue;
    assert.deepEqual(
      readdirSync(directory).filter((entry) => entry.startsWith(TEMP_PREFIX)),
      [],
      `transaction debris remained in ${directory}`,
    );
  }
}

function transactionWorkspaces(root: string): string[] {
  const parent = path.dirname(root);
  if (!existsSync(parent)) return [];
  return readdirSync(parent)
    .filter((entry) => entry.startsWith(TEMP_PREFIX))
    .map((entry) => path.join(parent, entry));
}

function assertContained(base: string, candidate: string): void {
  const canonicalBase = realpathSync.native(base);
  const canonicalCandidate = realpathSync.native(candidate);
  const relative = path.relative(canonicalBase, canonicalCandidate);
  assert.equal(
    relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)),
    true,
    `${canonicalCandidate} must remain within ${canonicalBase}`,
  );
}

function assertSingleExternalWorkspace(root: string, allowedBase: string): string {
  assert.deepEqual(
    existsSync(root)
      ? readdirSync(root).filter((entry) => entry.startsWith(TEMP_PREFIX))
      : [],
    [],
    "the live skills root must never contain a transaction workspace",
  );
  const workspaces = transactionWorkspaces(root);
  assert.equal(workspaces.length, 1, "one sibling transaction workspace must remain pending");
  assert.equal(path.dirname(workspaces[0]), path.dirname(root));
  assert.notEqual(path.dirname(workspaces[0]), root);
  assertContained(allowedBase, root);
  assertContained(allowedBase, workspaces[0]);
  return workspaces[0];
}

test("package preview is a dry run and creates no user placement path", (t) => {
  const sandbox = temporarySandbox(t);
  const placement = codexUserPlacement(sandbox);
  assert.equal(existsSync(placement.root), false);

  const preview = inspectOwnedSkillPackage(request(placement, packageFiles()));

  assert.equal(preview.operation, "new-install");
  assert.equal(preview.canApply, true);
  assert.equal(
    preview.canonicalDestination,
    path.join(realpathSync.native(sandbox.home), ".agents", "skills", SKILL_SLUG),
  );
  assert.equal(existsSync(path.join(sandbox.home, ".agents")), false);
  assert.equal(existsSync(preview.canonicalDestination), false);
  const markerPreview = preview.files.find((file) => file.path === OWNED_SKILL_PACKAGE_MARKER);
  assert.ok(markerPreview);
  assert.ok(preview.ownershipMarkerContent);
  assert.equal(Buffer.byteLength(preview.ownershipMarkerContent, "utf8"), markerPreview.bytes);
  assert.equal(digest(preview.ownershipMarkerContent), markerPreview.sha256);
});

test("an exact or portable-case collision is refused without inventing a suffix", async (t) => {
  await t.test("exact collision", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const collision = path.join(placement.root, SKILL_SLUG);
    mkdirSync(collision);
    writeFileSync(path.join(collision, "unowned.txt"), "unowned bytes remain\n");

    const preview = inspectOwnedSkillPackage(request(placement, packageFiles()));

    assert.equal(preview.operation, "collision");
    assert.equal(preview.canApply, false);
    assert.equal(preview.canonicalDestination, realpathSync.native(collision));
    assert.equal(existsSync(path.join(placement.root, `${SKILL_SLUG}-2`)), false);
    assert.equal(readFileSync(path.join(collision, "unowned.txt"), "utf8"), "unowned bytes remain\n");
  });

  await t.test("portable case-fold collision", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const portableCollision = path.join(placement.root, "REVIEWED-SKILL");
    mkdirSync(portableCollision);

    const preview = inspectOwnedSkillPackage(request(placement, packageFiles()));

    assert.equal(preview.operation, "collision");
    assert.equal(preview.canApply, false);
    assert.equal(path.basename(preview.canonicalDestination), "REVIEWED-SKILL");
    assert.equal(existsSync(path.join(placement.root, `${SKILL_SLUG}-2`)), false);
  });
});

test("a new install writes only the exact deterministic package and ownership marker", (t) => {
  const sandbox = temporarySandbox(t);
  const placement = codexUserPlacement(sandbox);
  const files = packageFiles();

  const delivery = install(placement, files);

  assert.equal(delivery.target, path.join(delivery.root, SKILL_SLUG));
  assertExactInstalledPackage(delivery, files);
  assertNoTransactionTemps(delivery.root);
});

test("unchanged owned updates and changed reviewed bytes replace the same exact target", (t) => {
  const sandbox = temporarySandbox(t);
  const placement = exportPlacement(sandbox);
  const firstFiles = packageFiles("one");
  const changedFiles = packageFiles("two");
  const installed = install(placement, firstFiles);

  const unchangedInput = request(placement, firstFiles, installed);
  const unchangedPreview = inspectOwnedSkillPackage(unchangedInput);
  assert.equal(unchangedPreview.operation, "owned-update");
  assert.equal(unchangedPreview.packageFingerprint, installed.packageFingerprint);
  const unchanged = beginOwnedSkillPackageTransaction({
    ...unchangedInput,
    preview: unchangedPreview,
  });
  unchanged.finalize();
  assert.equal(unchanged.delivery.target, installed.target);
  assertExactInstalledPackage(unchanged.delivery, firstFiles);

  const changedInput = request(placement, changedFiles, unchanged.delivery);
  const changedPreview = inspectOwnedSkillPackage(changedInput);
  assert.equal(changedPreview.operation, "owned-update");
  assert.notEqual(changedPreview.packageFingerprint, unchanged.delivery.packageFingerprint);
  const changed = beginOwnedSkillPackageTransaction({ ...changedInput, preview: changedPreview });
  changed.finalize();

  assert.equal(changed.delivery.target, installed.target);
  assertExactInstalledPackage(changed.delivery, changedFiles);
  assertNoTransactionTemps(changed.delivery.root);
});

test("pending package trees stay outside live roots or below a manual-export wrapper", async (t) => {
  await t.test("new install keeps only an empty external workspace until registry commit", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = codexUserPlacement(sandbox);
    const input = request(placement, packageFiles());
    const preview = inspectOwnedSkillPackage(input);

    const transaction = beginOwnedSkillPackageTransaction({ ...input, preview });

    const workspace = assertSingleExternalWorkspace(
      transaction.delivery.root,
      placement.allowedBase,
    );
    assert.deepEqual(readdirSync(workspace), []);
    assertExactInstalledPackage(transaction.delivery, packageFiles());
    transaction.rollback();
    assert.equal(existsSync(transaction.delivery.target), false);
    assertNoTransactionTemps(transaction.delivery.root);
  });

  await t.test("owned update keeps the exact backup only in an external workspace", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = codexUserPlacement(sandbox);
    const delivery = install(placement, packageFiles("one"));
    const input = request(placement, packageFiles("two"), delivery);
    const preview = inspectOwnedSkillPackage(input);

    const transaction = beginOwnedSkillPackageTransaction({ ...input, preview });

    const workspace = assertSingleExternalWorkspace(
      transaction.delivery.root,
      placement.allowedBase,
    );
    const workspaceEntries = readdirSync(workspace);
    assert.equal(workspaceEntries.length, 1);
    assert.match(workspaceEntries[0], /^\.skill-recorder-tmp-/u);
    assertContained(placement.allowedBase, path.join(workspace, workspaceEntries[0]));
    assert.equal(
      readFileSync(path.join(workspace, workspaceEntries[0], "SKILL.md"), "utf8"),
      packageFiles("one")[0].content,
    );
    assertExactInstalledPackage(transaction.delivery, packageFiles("two"));
    transaction.finalize();
    assertNoTransactionTemps(transaction.delivery.root);
  });

  await t.test("removal keeps the exact quarantine only in an external workspace", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = codexUserPlacement(sandbox);
    const delivery = install(placement);

    const transaction = beginOwnedSkillRemoval(delivery, SESSION_A);

    const workspace = assertSingleExternalWorkspace(delivery.root, placement.allowedBase);
    const workspaceEntries = readdirSync(workspace);
    assert.equal(workspaceEntries.length, 1);
    assert.match(workspaceEntries[0], /^\.skill-recorder-tmp-/u);
    assertContained(placement.allowedBase, path.join(workspace, workspaceEntries[0]));
    assert.equal(
      readFileSync(path.join(workspace, workspaceEntries[0], "SKILL.md"), "utf8"),
      packageFiles()[0].content,
    );
    assert.equal(existsSync(delivery.target), false);
    transaction.rollback();
    assertExactInstalledPackage(delivery, packageFiles());
    assertNoTransactionTemps(delivery.root);
  });

  await t.test("manual export nests its private wrapper within the selected root", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement, packageFiles("one"));
    const input = request(placement, packageFiles("two"), delivery);
    const preview = inspectOwnedSkillPackage(input);

    const transaction = beginOwnedSkillPackageTransaction({ ...input, preview });

    const workspaces = readdirSync(delivery.root)
      .filter((entry) => entry.startsWith(TEMP_PREFIX))
      .map((entry) => path.join(delivery.root, entry));
    assert.equal(workspaces.length, 1);
    const workspace = workspaces[0];
    assertContained(placement.allowedBase, workspace);
    assert.equal(existsSync(path.join(workspace, "SKILL.md")), false);
    const packageSlots = readdirSync(workspace);
    assert.equal(packageSlots.length, 1);
    const backup = path.join(workspace, packageSlots[0]);
    assertContained(placement.allowedBase, backup);
    assert.equal(readFileSync(path.join(backup, "SKILL.md"), "utf8"), packageFiles("one")[0].content);
    transaction.finalize();
    assertNoTransactionTemps(delivery.root);
  });
});

test("modified owned files, markers, and extra files refuse update without mutation", async (t) => {
  const cases = [
    {
      name: "modified SKILL.md",
      mutate(delivery: SkillDelivery): void {
        writeFileSync(path.join(delivery.target, "SKILL.md"), "locally modified\n");
      },
    },
    {
      name: "modified marker",
      mutate(delivery: SkillDelivery): void {
        writeFileSync(path.join(delivery.target, OWNED_SKILL_PACKAGE_MARKER), "{}\n");
      },
    },
    {
      name: "untracked extra file",
      mutate(delivery: SkillDelivery): void {
        writeFileSync(path.join(delivery.target, "notes.txt"), "untracked\n");
      },
    },
  ];

  for (const drift of cases) {
    await t.test(drift.name, (subtest) => {
      const sandbox = temporarySandbox(subtest);
      const placement = exportPlacement(sandbox);
      const files = packageFiles();
      const delivery = install(placement, files);
      drift.mutate(delivery);
      const before = snapshotDirectory(delivery.target);

      const preview = inspectOwnedSkillPackage(request(placement, packageFiles("two"), delivery));

      assert.equal(preview.operation, "refusal");
      assert.equal(preview.canApply, false);
      assert.deepEqual(snapshotDirectory(delivery.target), before);
      assertNoTransactionTemps(delivery.root);
    });
  }
});

test("a prior delivery from another session is refused without touching its package", (t) => {
  const sandbox = temporarySandbox(t);
  const placement = exportPlacement(sandbox);
  const files = packageFiles();
  const delivery = install(placement, files, SESSION_A);
  const before = snapshotDirectory(delivery.target);

  const preview = inspectOwnedSkillPackage(
    request(placement, packageFiles("two"), delivery, SESSION_B),
  );

  assert.equal(preview.operation, "refusal");
  assert.equal(preview.canApply, false);
  assert.deepEqual(snapshotDirectory(delivery.target), before);
});

test("hardlinks, symlinked files, and junctioned package directories refuse ownership", async (t) => {
  await t.test("hardlink", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement);
    const outsideLink = path.join(sandbox.outside, "outside-hardlink.md");
    linkSync(path.join(delivery.target, "SKILL.md"), outsideLink);

    const preview = inspectOwnedSkillPackage(request(placement, packageFiles("two"), delivery));

    assert.equal(preview.operation, "refusal");
    assert.equal(preview.canApply, false);
    assert.equal(readFileSync(outsideLink, "utf8"), packageFiles()[0].content);
  });

  await t.test("symlinked package file", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement);
    const skill = path.join(delivery.target, "SKILL.md");
    const victim = path.join(sandbox.outside, "outside-symlink-target.md");
    writeFileSync(victim, packageFiles()[0].content);
    unlinkSync(skill);
    try {
      symlinkSync(victim, skill, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        subtest.skip(`file symlink creation unavailable: ${code}`);
        return;
      }
      throw error;
    }

    const preview = inspectOwnedSkillPackage(request(placement, packageFiles("two"), delivery));

    assert.equal(preview.operation, "refusal");
    assert.equal(preview.canApply, false);
    assert.equal(readFileSync(victim, "utf8"), packageFiles()[0].content);
  });

  await t.test("junctioned package directory", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement);
    const relocated = path.join(sandbox.outside, "relocated-owned-package");
    renameSync(delivery.target, relocated);
    try {
      symlinkSync(
        relocated,
        delivery.target,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        renameSync(relocated, delivery.target);
        subtest.skip(`directory link creation unavailable: ${code}`);
        return;
      }
      throw error;
    }

    const preview = inspectOwnedSkillPackage(request(placement, packageFiles("two"), delivery));

    assert.equal(preview.operation, "refusal");
    assert.equal(preview.canApply, false);
    assert.equal(readFileSync(path.join(relocated, "SKILL.md"), "utf8"), packageFiles()[0].content);
  });
});

test("injected stage, backup, and install faults roll back without package debris", async (t) => {
  await t.test("after-stage removes a staged new repository package", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = repositoryPlacement(sandbox);
    mkdirSync(placement.root, { recursive: true });
    const input = request(placement, packageFiles());
    const preview = inspectOwnedSkillPackage(input);

    assert.throws(
      () => beginOwnedSkillPackageTransaction({ ...input, preview, faultAt: "after-stage" }),
      /Injected skill package failure at after-stage/,
    );
    assert.equal(existsSync(preview.canonicalDestination), false);
    assertNoTransactionTemps(placement.root);
  });

  for (const faultAt of ["after-backup", "after-install"] satisfies SkillPackageFaultPoint[]) {
    await t.test(`${faultAt} restores the exact prior package`, (subtest) => {
      const sandbox = temporarySandbox(subtest);
      const placement = exportPlacement(sandbox);
      const delivery = install(placement, packageFiles("one"));
      const before = snapshotDirectory(delivery.target);
      const input = request(placement, packageFiles("two"), delivery);
      const preview = inspectOwnedSkillPackage(input);

      assert.throws(
        () => beginOwnedSkillPackageTransaction({ ...input, preview, faultAt }),
        new RegExp(`Injected skill package failure at ${faultAt}`),
      );
      assert.deepEqual(snapshotDirectory(delivery.target), before);
      assertNoTransactionTemps(delivery.root);
    });
  }
});

test("exact removal can roll back or finalize, while drift is refused", async (t) => {
  await t.test("rollback restores and finalize removes the exact package", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement);
    const before = snapshotDirectory(delivery.target);

    const rollback = beginOwnedSkillRemoval(delivery, SESSION_A);
    assert.equal(existsSync(delivery.target), false);
    rollback.rollback();
    assert.deepEqual(snapshotDirectory(delivery.target), before);

    const removal = beginOwnedSkillRemoval(delivery, SESSION_A);
    removal.finalize();
    assert.equal(existsSync(delivery.target), false);
    assertNoTransactionTemps(delivery.root);
  });

  await t.test("drift refuses removal and preserves the changed package", (subtest) => {
    const sandbox = temporarySandbox(subtest);
    const placement = exportPlacement(sandbox);
    const delivery = install(placement);
    const skill = path.join(delivery.target, "SKILL.md");
    writeFileSync(skill, "locally changed and must not be deleted\n");

    assert.throws(
      () => beginOwnedSkillRemoval(delivery, SESSION_A),
      /modified after installation/,
    );
    assert.equal(readFileSync(skill, "utf8"), "locally changed and must not be deleted\n");
    assertNoTransactionTemps(delivery.root);
  });
});
