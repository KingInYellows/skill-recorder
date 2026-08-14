import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  linkSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  OWNED_ARTIFACT_MARKER_FILENAME,
  writeOwnedArtifactTarget,
} from "../builders/owned-artifact-path";
import { loadPersistedSkill, resolveSkillInstallDirectory } from "./builder";

const OWNER_SESSION = "skill-owner-session";

function temporaryRoot(t: { after(callback: () => void): void }): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-skill-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("new Skill exports stay inside the configured root and avoid unowned collisions", (t) => {
  const root = temporaryRoot(t);
  mkdirSync(path.join(root, "daily-digest"));
  const dir = resolveSkillInstallDirectory(root, "daily digest", OWNER_SESSION);
  assert.equal(dir, path.join(root, "daily-digest-2"));
  assert.equal(path.relative(root, dir), "daily-digest-2");
});

test("the exact same-session owned Skill directory may be reused", (t) => {
  const root = temporaryRoot(t);
  const priorDir = resolveSkillInstallDirectory(root, "reviewed skill", OWNER_SESSION);
  const priorFile = path.join(priorDir, "SKILL.md");
  writeFileSync(priorFile, "---\n---\n");
  assert.equal(
    resolveSkillInstallDirectory(root, "reviewed skill", OWNER_SESSION, priorFile),
    priorDir,
  );
});

test("another session's in-root Skill is never reused or overwritten", (t) => {
  const root = temporaryRoot(t);
  const victimDir = resolveSkillInstallDirectory(root, "reviewed skill", "owner-a");
  const victimFile = path.join(victimDir, "SKILL.md");
  writeFileSync(victimFile, "victim remains unchanged\n");

  const fresh = resolveSkillInstallDirectory(root, "reviewed skill", "owner-b", victimFile);
  assert.notEqual(fresh, victimDir);
  assert.equal(readFileSync(victimFile, "utf8"), "victim remains unchanged\n");
});

test("markerless, malformed, and wrong-kind prior directories are ignored", (t) => {
  const root = temporaryRoot(t);
  for (const [name, marker] of [
    ["markerless", null],
    ["malformed", "{}\n"],
    [
      "wrong-kind",
      `${JSON.stringify({
        version: 1,
        kind: "automation",
        sessionId: OWNER_SESSION,
        slug: "wrong-kind",
        target: "automation.json",
      })}\n`,
    ],
  ] as const) {
    const priorDir = path.join(root, name);
    mkdirSync(priorDir);
    const priorFile = path.join(priorDir, "SKILL.md");
    writeFileSync(priorFile, `${name} remains unchanged\n`);
    if (marker !== null) {
      writeFileSync(path.join(priorDir, OWNED_ARTIFACT_MARKER_FILENAME), marker);
    }
    const fresh = resolveSkillInstallDirectory(root, name, OWNER_SESSION, priorFile);
    assert.notEqual(fresh, priorDir);
    assert.equal(readFileSync(priorFile, "utf8"), `${name} remains unchanged\n`);
  }
});

test("an owned directory is not reused after the reviewed slug changes", (t) => {
  const root = temporaryRoot(t);
  const priorDir = resolveSkillInstallDirectory(root, "first name", OWNER_SESSION);
  const priorFile = path.join(priorDir, "SKILL.md");
  writeFileSync(priorFile, "first artifact remains unchanged\n");
  const fresh = resolveSkillInstallDirectory(root, "second name", OWNER_SESSION, priorFile);
  assert.notEqual(fresh, priorDir);
  assert.equal(readFileSync(priorFile, "utf8"), "first artifact remains unchanged\n");
});

test("a persisted Skill record from another session is ignored", (t) => {
  const sessionsRoot = temporaryRoot(t);
  const previous = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = sessionsRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = previous;
  });
  const requested = "requested-skill-session";
  const dir = path.join(sessionsRoot, requested);
  mkdirSync(dir);
  writeFileSync(path.join(dir, "skill.json"), JSON.stringify({
    version: 1,
    sessionId: "different-session",
    architecture: "agent-skill",
    name: "other-skill",
    description: "Other",
    allowedTools: [],
    body: "Other",
    values: [],
    plan: null,
    createdAt: 1,
  }));
  assert.equal(loadPersistedSkill(requested), null);
});

test("outside and junction prior paths are ignored without touching victims", (t) => {
  const root = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const outsideFile = path.join(outside, "SKILL.md");
  writeFileSync(outsideFile, "outside unchanged\n");
  const freshOutside = resolveSkillInstallDirectory(
    root,
    "reviewed skill",
    OWNER_SESSION,
    outsideFile,
  );
  assert.equal(path.dirname(freshOutside), root);
  assert.equal(readFileSync(outsideFile, "utf8"), "outside unchanged\n");

  const redirected = path.join(root, "redirected");
  try {
    symlinkSync(outside, redirected, process.platform === "win32" ? "junction" : "dir");
    const fresh = resolveSkillInstallDirectory(
      root,
      "redirected",
      OWNER_SESSION,
      path.join(redirected, "SKILL.md"),
    );
    assert.notEqual(fresh, redirected);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`junction creation unavailable: ${code}`);
  }
});

test("the configured Skill root itself cannot be a junction", (t) => {
  const parent = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const redirectedRoot = path.join(parent, "skills");
  try {
    symlinkSync(outside, redirectedRoot, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`junction creation unavailable: ${code}`);
      return;
    }
    throw error;
  }
  assert.throws(
    () => resolveSkillInstallDirectory(redirectedRoot, "blocked", OWNER_SESSION),
    /root must not be a symlink or junction/,
  );
});

test("atomic artifact replacement never writes through a planted hardlink", (t) => {
  const root = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const dir = resolveSkillInstallDirectory(root, "hardlink-safe", OWNER_SESSION);
  const target = path.join(dir, "SKILL.md");
  const victim = path.join(outside, "victim.md");
  writeFileSync(victim, "victim bytes remain\n");
  linkSync(victim, target);

  writeOwnedArtifactTarget(target, "new owned bytes\n");

  assert.equal(readFileSync(victim, "utf8"), "victim bytes remain\n");
  assert.equal(readFileSync(target, "utf8"), "new owned bytes\n");
});
