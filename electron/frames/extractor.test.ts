import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

import type { CapturedVideoFrame } from "../../common/frames";
import {
  FrameExtractor,
  cleanupLegacyFrameOutputs,
  LEGACY_FFMPEG_TIMEOUT_MS,
  legacyFfmpegExecOptions,
  nearestCapturedFrame,
  resolveRetainedFramePath,
  resolveSessionVideoMetadata,
  sampleCapturedFrames,
} from "./extractor";

const frame = (file: string, tMs: number): CapturedVideoFrame => ({
  file,
  tMs,
  offsetMs: tMs - 1000,
  width: 1280,
  height: 720,
});

test("nearestCapturedFrame chooses the closest source and prefers the earlier tie", () => {
  const frames = [frame("a.jpg", 1000), frame("b.jpg", 2000), frame("c.jpg", 3000)];
  assert.equal(nearestCapturedFrame(frames, 1750)?.file, "b.jpg");
  assert.equal(nearestCapturedFrame(frames, 2500)?.file, "b.jpg");
  assert.equal(nearestCapturedFrame(frames, 500)?.file, "a.jpg");
  assert.equal(nearestCapturedFrame(frames, 5000)?.file, "c.jpg");
});

test("sampleCapturedFrames never duplicates a 1 fps source when asked for 6 fps", () => {
  const frames = [
    frame("a.jpg", 1000),
    frame("b.jpg", 2000),
    frame("c.jpg", 3000),
    frame("d.jpg", 4000),
  ];
  const samples = sampleCapturedFrames(frames, 1000, 4000, 6, 24);
  assert.deepEqual(samples.map((sample) => sample.frame.file), [
    "a.jpg",
    "b.jpg",
    "c.jpg",
    "d.jpg",
  ]);
  assert.equal(new Set(samples.map((sample) => sample.frame.file)).size, samples.length);
});

test("sampleCapturedFrames returns the nearest static heartbeat for an empty window", () => {
  const samples = sampleCapturedFrames([frame("only.jpg", 1000)], 5000, 6000, 1, 4);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].frame.file, "only.jpg");
  assert.equal(samples[0].targetMs, 5000);
});

test("FrameExtractor safely reuses one portable source snapshot for multiple events", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-frames-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "video-frames");
  const framesDir = path.join(root, "frames");
  await Promise.all([
    mkdir(sourceDir, { recursive: true }),
    mkdir(framesDir, { recursive: true }),
  ]);
  await writeFile(path.join(sourceDir, "source.jpg"), "test frame");
  const manifestPath = path.join(root, "video-frames.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      format: "jpeg",
      heartbeatMs: 5000,
      frames: [
        null,
        {
          file: "video-frames\\source.jpg",
          tMs: 1600,
          offsetMs: 600,
          width: 1280,
          height: 720,
        },
      ],
    }),
  );

  const extractor = new FrameExtractor({
    capturedFramesPath: manifestPath,
    framesDir,
    anchorEpochMs: 1000,
  });
  const added = await extractor.extractAtEpochs([{ tMs: 1500 }, { tMs: 2500 }]);

  assert.equal(added.length, 1);
  assert.equal(extractor.manifest.length, 1);
  assert.equal(added[0].tMs, 1600);
  assert.equal(added[0].offsetSec, 0.6);
  assert.equal(existsSync(path.join(framesDir, added[0].file)), true);
});

test("FrameExtractor drops malformed retained frame records", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-retained-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "frames.json"),
    JSON.stringify([
      null,
      {
        file: "../outside.jpg",
        tMs: 1400,
        offsetSec: 0.4,
        source: "event",
        phash: "",
      },
      {
        file: "nested\\outside.jpg",
        tMs: 1450,
        offsetSec: 0.45,
        source: "scene",
        phash: "",
      },
      {
        file: "event_500.jpg",
        tMs: 1500,
        offsetSec: 0.5,
        source: "event",
        phash: "",
      },
    ]),
  );

  const extractor = new FrameExtractor({ framesDir: root, anchorEpochMs: 1000 });
  assert.deepEqual(extractor.manifest.map((entry) => entry.file), ["event_500.jpg"]);
});

test("legacy FFmpeg calls have a hard timeout and forceful kill policy", () => {
  assert.deepEqual(legacyFfmpegExecOptions(1234), {
    maxBuffer: 1234,
    timeout: LEGACY_FFMPEG_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  assert.equal(LEGACY_FFMPEG_TIMEOUT_MS, 45_000);
});

test("legacy FFmpeg failure cleanup removes every partial output", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-ffmpeg-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const partials = [path.join(root, "one.jpg"), path.join(root, "two.jpg")];
  await Promise.all(partials.map((file) => writeFile(file, "partial")));
  await cleanupLegacyFrameOutputs([...partials, path.join(root, "missing.jpg")]);
  assert.deepEqual(partials.map(existsSync), [false, false]);
});

test("retained-frame reads reject traversal, absolute paths, and redirected files", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-retained-path-"));
  const outside = await mkdtemp(path.join(tmpdir(), "skill-recorder-retained-outside-"));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true }),
  ]));
  const insideFile = path.join(root, "event_500.jpg");
  const outsideFile = path.join(outside, "secret.jpg");
  await Promise.all([writeFile(insideFile, "inside"), writeFile(outsideFile, "secret")]);

  assert.equal(
    resolveRetainedFramePath(root, "event_500.jpg"),
    realpathSync.native(insideFile),
  );
  assert.equal(resolveRetainedFramePath(root, "../secret.jpg"), null);
  assert.equal(resolveRetainedFramePath(root, outsideFile), null);
  assert.equal(resolveRetainedFramePath(root, "nested/secret.jpg"), null);

  const redirected = path.join(root, "redirected.jpg");
  const { symlink } = await import("node:fs/promises");
  try {
    await symlink(outsideFile, redirected, "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`symlink creation unavailable: ${code}`);
      return;
    }
    throw error;
  }
  assert.equal(resolveRetainedFramePath(root, "redirected.jpg"), null);

  const redirectedFrames = path.join(root, "frames-link");
  try {
    await symlink(outside, redirectedFrames, "junction");
    assert.equal(
      resolveRetainedFramePath(redirectedFrames, "secret.jpg", root),
      null,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`directory junction creation unavailable: ${code}`);
  }
});

test("video.json paths stay portable and contained in their canonical session", async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "skill-recorder-video-meta-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const session = path.join(sandbox, "sessions", "session-a");
  const otherSession = path.join(sandbox, "sessions", "session-b");
  const videoPath = path.join(session, "media", "video.webm");
  const manifestPath = path.join(session, "metadata", "video-frames.json");
  const otherVideoPath = path.join(otherSession, "video.webm");
  const otherManifestPath = path.join(otherSession, "video-frames.json");
  await Promise.all([
    mkdir(path.dirname(videoPath), { recursive: true }),
    mkdir(path.dirname(manifestPath), { recursive: true }),
    mkdir(otherSession, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(videoPath, "video"),
    writeFile(manifestPath, "{}"),
    writeFile(otherVideoPath, "other video"),
    writeFile(otherManifestPath, "{}"),
  ]);

  const valid = resolveSessionVideoMetadata(session, {
    file: "media/video.webm",
    startEpoch: 1_000,
    durationMs: 5_000,
    framesFile: "metadata\\video-frames.json",
    framesVersion: 1,
  });
  assert.equal(valid?.videoPath, realpathSync.native(videoPath));
  assert.equal(valid?.capturedFramesPath, realpathSync.native(manifestPath));

  const crossSessionVideo = path.relative(session, otherVideoPath).split(path.sep).join("/");
  const crossSessionManifest = path
    .relative(session, otherManifestPath)
    .split(path.sep)
    .join("/");
  const base = { file: "media/video.webm", startEpoch: 1_000, durationMs: 5_000 };
  for (const metadata of [
    { ...base, file: crossSessionVideo },
    { ...base, file: otherVideoPath },
    { ...base, framesFile: crossSessionManifest },
    { ...base, framesFile: otherManifestPath },
  ]) {
    assert.equal(resolveSessionVideoMetadata(session, metadata), null);
  }

  const linkedManifest = path.join(session, "linked-manifest.json");
  try {
    await symlink(otherManifestPath, linkedManifest, "file");
    assert.equal(
      resolveSessionVideoMetadata(session, { ...base, framesFile: "linked-manifest.json" }),
      null,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`file symlink creation unavailable: ${code}`);
  }

  const linkedSession = path.join(session, "linked-session");
  try {
    await symlink(otherSession, linkedSession, "junction");
    assert.equal(
      resolveSessionVideoMetadata(session, {
        ...base,
        framesFile: "linked-session/video-frames.json",
      }),
      null,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`directory junction creation unavailable: ${code}`);
  }

  const redirectedSession = path.join(sandbox, "sessions", "redirected-session");
  try {
    await symlink(otherSession, redirectedSession, "junction");
    assert.equal(
      resolveSessionVideoMetadata(redirectedSession, {
        file: "video.webm",
        startEpoch: 1_000,
        durationMs: 5_000,
        framesFile: "video-frames.json",
      }),
      null,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`session junction creation unavailable: ${code}`);
  }
});

test("captured-frame manifests reject foreign files and symlink or junction redirects", async (t) => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "skill-recorder-source-boundary-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const session = path.join(sandbox, "session-a");
  const otherSession = path.join(sandbox, "session-b");
  const sourceDir = path.join(session, "video-frames");
  const framesDir = path.join(session, "frames");
  const otherSourceDir = path.join(otherSession, "video-frames");
  const otherFramesDir = path.join(session, "foreign-output");
  await Promise.all([
    mkdir(sourceDir, { recursive: true }),
    mkdir(framesDir, { recursive: true }),
    mkdir(otherSourceDir, { recursive: true }),
    mkdir(otherFramesDir, { recursive: true }),
  ]);
  const insideFile = path.join(sourceDir, "inside.jpg");
  const outsideFile = path.join(otherSourceDir, "secret.jpg");
  await Promise.all([writeFile(insideFile, "inside"), writeFile(outsideFile, "secret")]);

  const entries = [
    frame("video-frames/inside.jpg", 1_000),
    frame(path.relative(session, outsideFile).split(path.sep).join("/"), 2_000),
    frame(outsideFile, 3_000),
  ];

  const linkedFile = path.join(sourceDir, "linked.jpg");
  try {
    await symlink(outsideFile, linkedFile, "file");
    entries.push(frame("video-frames/linked.jpg", 4_000));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`file symlink creation unavailable: ${code}`);
  }

  const linkedDir = path.join(sourceDir, "linked-dir");
  try {
    await symlink(otherSourceDir, linkedDir, "junction");
    entries.push(frame("video-frames/linked-dir/secret.jpg", 5_000));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    t.diagnostic(`directory junction creation unavailable: ${code}`);
  }

  const manifestPath = path.join(session, "video-frames.json");
  await writeFile(
    manifestPath,
    JSON.stringify({ version: 1, format: "jpeg", heartbeatMs: 5_000, frames: entries }),
  );
  const extractor = new FrameExtractor({
    capturedFramesPath: manifestPath,
    capturedFramesSessionDir: session,
    framesDir,
    anchorEpochMs: 1_000,
  });
  const added = await extractor.extractAtEpochs(entries.map(({ tMs }) => ({ tMs })));
  assert.equal(added.length, 1);
  assert.equal(added[0].tMs, 1_000);

  const foreignManifestPath = path.join(otherSession, "video-frames.json");
  await writeFile(
    foreignManifestPath,
    JSON.stringify({
      version: 1,
      format: "jpeg",
      heartbeatMs: 5_000,
      frames: [frame("video-frames/secret.jpg", 1_000)],
    }),
  );
  const foreignExtractor = new FrameExtractor({
    capturedFramesPath: foreignManifestPath,
    capturedFramesSessionDir: session,
    framesDir: otherFramesDir,
    anchorEpochMs: 1_000,
  });
  assert.deepEqual(await foreignExtractor.extractAtEpochs([{ tMs: 1_000 }]), []);
});

test("FrameExtractor deduplicates identical source JPEGs without deleting retained files", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-recorder-dedupe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "video-frames");
  const framesDir = path.join(root, "frames");
  await Promise.all([
    mkdir(sourceDir, { recursive: true }),
    mkdir(framesDir, { recursive: true }),
  ]);
  const jpeg = await sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: { r: 30, g: 90, b: 150 },
    },
  })
    .jpeg()
    .toBuffer();
  await Promise.all([
    writeFile(path.join(sourceDir, "one.jpg"), jpeg),
    writeFile(path.join(sourceDir, "two.jpg"), jpeg),
  ]);
  const manifestPath = path.join(root, "video-frames.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      format: "jpeg",
      heartbeatMs: 5000,
      frames: [
        { file: "video-frames/one.jpg", tMs: 1600, offsetMs: 600, width: 32, height: 32 },
        { file: "video-frames/two.jpg", tMs: 3600, offsetMs: 2600, width: 32, height: 32 },
      ],
    }),
  );
  const options = {
    capturedFramesPath: manifestPath,
    framesDir,
    anchorEpochMs: 1000,
  };
  const events = [{ tMs: 1600 }, { tMs: 3600 }];
  const extractor = new FrameExtractor(options);

  assert.equal((await extractor.extractAtEpochs(events)).length, 1);
  assert.equal(extractor.manifest.length, 1);
  assert.equal(existsSync(path.join(framesDir, extractor.manifest[0].file)), true);
  assert.equal((await extractor.extractAtEpochs(events)).length, 0);

  const reloaded = new FrameExtractor(options);
  assert.equal((await reloaded.extractAtEpochs(events)).length, 0);
  assert.equal(reloaded.manifest.length, 1);
  assert.equal(existsSync(path.join(framesDir, reloaded.manifest[0].file)), true);
});

test("sharp loads through the app's require path as a callable factory (guards sharp 0.35 export shape)", async () => {
  // The frame extractor loads sharp with createRequire(import.meta.url)("sharp"), which
  // resolves sharp's CommonJS "require" export condition. sharp 0.35 split its import and
  // require export shapes, so this guards that the require path stays a directly-callable
  // factory exposing the .extract().jpeg() pipeline the extractor depends on.
  const requireFromHere = createRequire(import.meta.url);
  const loaded = requireFromHere("sharp") as typeof sharp;
  assert.equal(typeof loaded, "function");
  const cropped = await loaded({
    create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .extract({ left: 1, top: 1, width: 4, height: 4 })
    .jpeg({ quality: 88 })
    .toBuffer();
  assert.ok(cropped.length > 0);
});

