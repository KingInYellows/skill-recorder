import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { OWNED_ARTIFACT_MARKER_FILENAME } from "../builders/owned-artifact-path";
import { loadPersistedAutomation, resolveAutomationExportDirectory } from "./builder";

const OWNER_SESSION = "automation-owner-session";

function temporaryRoot(t: { after(callback: () => void): void }): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-recorder-automation-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("new Automation exports stay inside the configured root and avoid collisions", (t) => {
  const root = temporaryRoot(t);
  mkdirSync(path.join(root, "daily-digest"));
  const dir = resolveAutomationExportDirectory(root, "daily digest", OWNER_SESSION);
  assert.equal(dir, path.join(root, "daily-digest-2"));
  assert.equal(path.relative(root, dir), "daily-digest-2");
});

test("a contained export directory owned by the same session may be reused", (t) => {
  const root = temporaryRoot(t);
  const priorDir = resolveAutomationExportDirectory(
    root,
    "reviewed automation",
    OWNER_SESSION,
  );
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(priorFile, "{}\n");
  assert.equal(
    resolveAutomationExportDirectory(root, "reviewed automation", OWNER_SESSION, priorFile),
    priorDir,
  );
});

test("a contained export directory owned by another session cannot be reused", (t) => {
  const root = temporaryRoot(t);
  const priorDir = resolveAutomationExportDirectory(root, "reviewed automation", "owner-a");
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(priorFile, "victim remains unchanged\n");

  const fresh = resolveAutomationExportDirectory(root, "reviewed automation", "owner-b", priorFile);
  assert.notEqual(fresh, priorDir);
  assert.equal(readFileSync(priorFile, "utf8"), "victim remains unchanged\n");
});

test("a contained export directory without an ownership marker cannot be reused", (t) => {
  const root = temporaryRoot(t);
  const priorDir = path.join(root, "markerless-automation");
  mkdirSync(priorDir);
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(priorFile, "markerless remains unchanged\n");

  const fresh = resolveAutomationExportDirectory(
    root,
    "markerless automation",
    OWNER_SESSION,
    priorFile,
  );
  assert.notEqual(fresh, priorDir);
  assert.equal(readFileSync(priorFile, "utf8"), "markerless remains unchanged\n");
});

test("a malformed ownership marker cannot authorize export reuse", (t) => {
  const root = temporaryRoot(t);
  const priorDir = path.join(root, "malformed-automation");
  mkdirSync(priorDir);
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(priorFile, "malformed remains unchanged\n");
  writeFileSync(path.join(priorDir, OWNED_ARTIFACT_MARKER_FILENAME), "{}\n");

  const fresh = resolveAutomationExportDirectory(
    root,
    "malformed automation",
    OWNER_SESSION,
    priorFile,
  );
  assert.notEqual(fresh, priorDir);
  assert.equal(readFileSync(priorFile, "utf8"), "malformed remains unchanged\n");
});

test("an owned directory cannot be reused after the artifact slug changes", (t) => {
  const root = temporaryRoot(t);
  const priorDir = resolveAutomationExportDirectory(root, "first name", OWNER_SESSION);
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(priorFile, "first artifact remains unchanged\n");

  const fresh = resolveAutomationExportDirectory(root, "second name", OWNER_SESSION, priorFile);
  assert.notEqual(fresh, priorDir);
  assert.equal(readFileSync(priorFile, "utf8"), "first artifact remains unchanged\n");
});

test("a persisted Automation record from another session is ignored", (t) => {
  const sessionsRoot = temporaryRoot(t);
  const priorSessionsRoot = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = sessionsRoot;
  t.after(() => {
    if (priorSessionsRoot === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = priorSessionsRoot;
  });

  const requestedSession = "requested-session";
  const dir = path.join(sessionsRoot, requestedSession);
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, "built-automation.json"),
    JSON.stringify({
      version: 1,
      sessionId: "different-session",
      kind: "automation",
      architecture: "scout",
      name: "other-session-automation",
      description: "",
      triggerType: "schedule",
      schedule: {
        kind: "single",
        naturalLanguage: "Daily",
        days: [],
        time: { hour: 8, minute: 0 },
      },
      condition: "",
      model: "",
      steps: [],
      values: [],
      plan: null,
      createdAt: 1,
    }),
  );

  assert.equal(loadPersistedAutomation(requestedSession), null);
});

test("a tampered persisted export path outside the root is rejected", (t) => {
  const root = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const fresh = resolveAutomationExportDirectory(
    root,
    "reviewed-automation",
    OWNER_SESSION,
    path.join(outside, "automation.json"),
  );
  assert.equal(path.dirname(fresh), root);
});

test("an existing symlink or junction cannot redirect an Automation export", (t) => {
  const root = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const redirected = path.join(root, "redirected");
  try {
    symlinkSync(outside, redirected, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`symlink creation unavailable: ${code}`);
      return;
    }
    throw error;
  }
  const fresh = resolveAutomationExportDirectory(
    root,
    "ignored",
    OWNER_SESSION,
    path.join(redirected, "automation.json"),
  );
  assert.notEqual(fresh, redirected);
});

test("the configured Automation root itself cannot be a junction", (t) => {
  const parent = temporaryRoot(t);
  const outside = temporaryRoot(t);
  const redirectedRoot = path.join(parent, "automations");
  try {
    symlinkSync(outside, redirectedRoot, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`symlink creation unavailable: ${code}`);
      return;
    }
    throw error;
  }
  assert.throws(
    () => resolveAutomationExportDirectory(redirectedRoot, "blocked", OWNER_SESSION),
    /root must not be a symlink or junction/,
  );
});

test("a reused automation.json must not be a symlink or non-regular file", (t) => {
  const root = temporaryRoot(t);
  const outside = path.join(temporaryRoot(t), "outside.json");
  const priorDir = resolveAutomationExportDirectory(
    root,
    "reviewed automation",
    OWNER_SESSION,
  );
  const priorFile = path.join(priorDir, "automation.json");
  writeFileSync(outside, "outside remains unchanged");

  try {
    symlinkSync(outside, priorFile, "file");
    const fresh = resolveAutomationExportDirectory(
      root,
      "reviewed automation",
      OWNER_SESSION,
      priorFile,
    );
    assert.notEqual(fresh, priorDir);
    assert.equal(readFileSync(outside, "utf8"), "outside remains unchanged");
    rmSync(priorFile, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`file symlink creation unavailable: ${code}`);
  }

  mkdirSync(priorFile);
  const fresh = resolveAutomationExportDirectory(
    root,
    "reviewed automation",
    OWNER_SESSION,
    priorFile,
  );
  assert.notEqual(fresh, priorDir);
});
