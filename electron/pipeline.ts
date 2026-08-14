import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { buildBundle } from "../common/bundle";
import { MEANINGFUL_EVENT_TYPES } from "../common/correlation";
import type { CorrelationResult } from "../common/correlation";
import { renderDescription } from "../common/describe";
import { CAPTURED_FRAME_MANIFEST_VERSION } from "../common/frames";
import type { SessionMeta } from "../common/types";
import { CorrelationEngine, readEvents } from "./frames/correlate";
import { FrameExtractor, resolveSessionVideoMetadata } from "./frames/extractor";
import { createLogger } from "./logger";

const log = createLogger("Pipeline");

function readMeta(sessionDir: string): SessionMeta | null {
  const p = path.join(sessionDir, "session.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as SessionMeta;
  } catch {
    log.warn("session metadata is unreadable; post-processing was skipped");
    return null;
  }
}

/**
 * Opportunistic video stage: if a video was recorded, grab one frame at each
 * meaningful non-video event and correlate. We deliberately DO NOT scan the whole
 * video — events are the primary signal; anything they miss is surfaced as probe
 * *suggestions* and harvested later, only where confidence is low. Best-effort:
 * returns null when there's no usable video.
 */
async function runFrameStage(sessionDir: string): Promise<CorrelationResult | null> {
  const videoJsonPath = path.join(sessionDir, "video.json");
  if (!existsSync(videoJsonPath)) return null;

  let rawVideo: unknown;
  try {
    rawVideo = JSON.parse(readFileSync(videoJsonPath, "utf8")) as unknown;
  } catch {
    log.warn("video metadata is unreadable; the frame stage was skipped");
    return null;
  }

  const video = resolveSessionVideoMetadata(sessionDir, rawVideo);
  if (!video) {
    log.warn("video and captured frames missing; skipping frame stage");
    return null;
  }

  const extractor = new FrameExtractor({
    ...(video.videoPath ? { videoPath: video.videoPath } : {}),
    ...(video.capturedFramesPath ? { capturedFramesPath: video.capturedFramesPath } : {}),
    capturedFramesSessionDir: sessionDir,
    capturedFramesExpected: video.framesVersion === CAPTURED_FRAME_MANIFEST_VERSION,
    framesDir: path.join(sessionDir, "frames"),
    anchorEpochMs: video.startEpoch,
    durationSec: video.durationMs > 0 ? video.durationMs / 1000 : undefined,
  });

  const anchors = readEvents(path.join(sessionDir, "events.jsonl"))
    .filter((e) => MEANINGFUL_EVENT_TYPES.has(e.type))
    .map((e) => ({ tMs: e.epoch, reason: e.type }));

  try {
    await extractor.extractAtEpochs(anchors);
  } catch {
    log.warn("frame extraction failed; diagnostic details were withheld");
  }

  try {
    return await new CorrelationEngine(extractor, sessionDir).run();
  } catch {
    log.warn("frame correlation failed; diagnostic details were withheld");
    return null;
  }
}

/**
 * Post-stop processing for a completed session. Always produces `bundle.json`
 * (segmented steps) and `description.md` (baseline narrative) from the primary
 * event stream; enriches them with correlated frames when a video is present.
 * Strictly best-effort — never throws into the recorder.
 */
export async function processSession(sessionDir: string): Promise<void> {
  const meta = readMeta(sessionDir);
  if (!meta) {
    log.warn("no session.json; skipping session processing");
    return;
  }

  const events = readEvents(path.join(sessionDir, "events.jsonl"));
  const correlation = await runFrameStage(sessionDir);

  try {
    const bundle = buildBundle({ meta, events, correlation });
    writeFileSync(path.join(sessionDir, "bundle.json"), JSON.stringify(bundle, null, 2));
    writeFileSync(path.join(sessionDir, "description.md"), renderDescription(bundle));
    log.info(
      `bundle: ${bundle.stats.stepCount} steps, ${bundle.stats.meaningfulEventCount} events` +
        `${bundle.stats.frameCount ? `, ${bundle.stats.frameCount} frames` : ""} → description.md`,
    );
  } catch {
    log.warn("bundle generation failed; diagnostic details were withheld");
  }
}
