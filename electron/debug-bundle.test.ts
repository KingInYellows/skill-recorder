import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import AdmZip from "adm-zip";

import { writeDebugBundle, type DebugInfo } from "./debug-bundle";

test("writeDebugBundle emits metadata only and excludes recognizable sensitive content", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-debug-"));
  const previousRoot = process.env.SKILL_RECORDER_SESSIONS_DIR;
  process.env.SKILL_RECORDER_SESSIONS_DIR = root;

  try {
    const id = "debug-test";
    const dir = path.join(root, id);
    const secret = "ghp_RECOGNIZABLE_DEBUG_SECRET_123456789";
    const authorization = `Bearer ${secret}`;
    const base64Image = `data:image/jpeg;base64,${Buffer.alloc(128, 7).toString("base64")}`;
    await mkdir(path.join(dir, "frames"), { recursive: true });
    await writeFile(path.join(dir, "session.json"), JSON.stringify({ id, clipboard: secret }));
    await writeFile(path.join(dir, "events.jsonl"), JSON.stringify({ terminal: authorization }));
    await writeFile(path.join(dir, "narration.json"), JSON.stringify({ text: secret }));
    await writeFile(path.join(dir, "frames", "event_1000.jpg"), base64Image);

    const safe: DebugInfo = {
      generatedAt: "2026-08-14T00:00:00.000Z",
      sessionRef: "0123456789ab",
      app: { name: "Skill Recorder", version: "0.5.0", locale: "en-US" },
      runtime: {
        platform: process.platform,
        arch: process.arch,
        osRelease: "test",
        versions: { node: process.versions.node },
      },
      doctor: {
        platform: process.platform,
        copilotCliAvailable: true,
        activeWindow: { ok: true, provider: "koffi" },
        browserUrl: { kind: "none", supported: false },
        activeSources: [],
      },
    };

    const dest = path.join(root, "bundle.zip");
    const injected = {
      ...safe,
      apiKey: secret,
      authorization,
      requestBody: base64Image,
      doctor: { ...safe.doctor, providerConfig: secret },
    };
    await writeDebugBundle(id, dest, injected);
    assert.ok(existsSync(dest), "zip file should be written");
    const head = await readFile(dest);
    assert.deepEqual([...head.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);

    const zip = new AdmZip(dest);
    const entries = zip.getEntries();
    assert.deepEqual(
      entries.map((entry) => entry.entryName).sort(),
      ["bundle-manifest.json", "debug-info.json"],
    );
    const combined = entries.map((entry) => entry.getData().toString("utf8")).join("\n");
    for (const forbidden of [
      secret,
      authorization,
      base64Image,
      "clipboard",
      "terminal",
      "narration",
      "event_1000.jpg",
      "session.json",
    ]) {
      assert.equal(combined.includes(forbidden), false, forbidden);
    }
    assert.match(combined, /"captureIncluded": false/);
  } finally {
    if (previousRoot === undefined) delete process.env.SKILL_RECORDER_SESSIONS_DIR;
    else process.env.SKILL_RECORDER_SESSIONS_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("writeDebugBundle refuses a traversal session id", async () => {
  await assert.rejects(
    async () => writeDebugBundle("../escape", path.join(tmpdir(), "x.zip"), {}),
    /Invalid session id/,
  );
});
