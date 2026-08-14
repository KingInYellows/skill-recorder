import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { NARRATION_FILE, type NarrationTranscript } from "../../common/narration";
import {
  maskValue,
  redactedSnippet,
  resolveOverlaps,
  scanStructuredPii,
  type SensitiveFinding,
  type SensitiveMatch,
  type SensitiveReport,
  type SensitiveSource,
} from "../../common/sensitive";
import type { RecEvent, SessionMeta } from "../../common/types";
import { readEvents } from "../frames/correlate";
import { createLogger } from "../logger";
import { isValidSessionId, sessionDir } from "../recorder/session-store";
import { scanSecrets } from "./secrets";

const log = createLogger("Sensitive");

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 } as const;

/** Shortest value we bother redacting — below this, literal replacement would hit
 *  too many innocent substrings elsewhere in the text. */
const MIN_REDACT_LEN = 3;
const MAX_PROVIDER_SCAN_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_PROVIDER_SCAN_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_PROVIDER_SCAN_NODES = 250_000;
const MAX_PROVIDER_SCAN_DEPTH = 64;

/** One string to scan, tagged with where it came from and when. */
interface ScanField {
  text: string;
  source: SensitiveSource;
  atMs: number | null;
}

interface FieldCollector {
  fields: ScanField[];
  strict: boolean;
  nodes: number;
  textBytes: number;
  exhausted: boolean;
}

/** The outcome of a scan: a redacted report for the UI plus the raw matched values
 *  (main-process only — used to build the redactor; never sent to the renderer). */
export interface ScanResult {
  report: SensitiveReport;
  /** De-duplicated raw values detected across the session. */
  values: string[];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export interface ScanSessionOptions {
  strict?: boolean;
  /** Exact renderer-controlled values that will be included in the pending provider turn. */
  providerBoundInputs?: readonly unknown[];
  /** Deterministic test seam for detector-failure propagation. */
  secretScanner?: typeof scanSecrets;
}

function readJsonForScan<T>(
  file: string,
  options: { strict: boolean; required?: boolean },
): T | null {
  if (!existsSync(file)) {
    if (options.strict && options.required) throw new Error("A required scan artifact is missing.");
    return null;
  }
  try {
    if (options.strict && statSync(file).size > MAX_PROVIDER_SCAN_ARTIFACT_BYTES) {
      throw new Error("artifact too large");
    }
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    if (options.strict) {
      throw new Error("A provider-bound scan artifact is unreadable or exceeds safe limits.");
    }
    return null;
  }
}

function exceedScanBudget(collector: FieldCollector): false {
  if (collector.strict) throw new Error("Provider-bound text exceeds safe scan limits.");
  collector.exhausted = true;
  return false;
}

function addField(
  collector: FieldCollector,
  value: unknown,
  source: SensitiveSource,
  atMs: number | null,
): boolean {
  if (collector.exhausted) return false;
  const text = str(value);
  if (!text) return true;
  const bytes = Buffer.byteLength(text, "utf8");
  if (collector.textBytes + bytes > MAX_PROVIDER_SCAN_TEXT_BYTES) {
    return exceedScanBudget(collector);
  }
  collector.textBytes += bytes;
  collector.fields.push({ text, source, atMs });
  return true;
}

/** Traverse JSON-compatible input without omitting nested values or object keys.
 * Strict provider scans throw at every complexity bound; report scans stop at the
 * bound and return the findings collected so far. */
function fieldsFromJson(
  value: unknown,
  collector: FieldCollector,
  source: SensitiveSource = "other",
  atMs: number | null = null,
  depth = 0,
): void {
  if (collector.exhausted) return;
  collector.nodes += 1;
  if (collector.nodes > MAX_PROVIDER_SCAN_NODES || depth > MAX_PROVIDER_SCAN_DEPTH) {
    exceedScanBudget(collector);
    return;
  }
  if (typeof value === "string") {
    addField(collector, value, source, atMs);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) fieldsFromJson(item, collector, source, atMs, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (!addField(collector, key, "other", atMs)) return;
      fieldsFromJson(item, collector, source, atMs, depth + 1);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isRecEvent(value: unknown): value is RecEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.seq === "number" && Number.isFinite(value.seq) &&
    typeof value.t === "number" && Number.isFinite(value.t) &&
    typeof value.epoch === "number" && Number.isFinite(value.epoch) &&
    typeof value.type === "string" &&
    typeof value.source === "string" &&
    isRecord(value.payload)
  );
}

function isSessionMeta(value: unknown): value is SessionMeta {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(["id", "startedAt", "stoppedAt", "platform", "appVersion"]);
  return (
    keys.every((key) => allowed.has(key)) &&
    typeof value.id === "string" && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.startedAt === "number" && Number.isFinite(value.startedAt) &&
    (value.stoppedAt === null ||
      (typeof value.stoppedAt === "number" &&
        Number.isFinite(value.stoppedAt) &&
        value.stoppedAt >= value.startedAt)) &&
    typeof value.platform === "string" && value.platform.length > 0 && value.platform.length <= 32 &&
    typeof value.appVersion === "string" && value.appVersion.length > 0 && value.appVersion.length <= 256
  );
}

/** Provider-bound scans use a strict reader instead of the correlation reader,
 * whose intentional crash-recovery behavior skips missing or malformed lines. */
function readEventsForScan(file: string, strict: boolean): RecEvent[] {
  if (!strict) return readEvents(file);
  if (!existsSync(file)) throw new Error("The recorded event stream is missing.");

  let raw: string;
  try {
    if (statSync(file).size > MAX_PROVIDER_SCAN_ARTIFACT_BYTES) {
      throw new Error("event stream too large");
    }
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error("The recorded event stream could not be scanned.");
  }

  const events: RecEvent[] = [];
  for (const line of raw.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("The recorded event stream contains a malformed event.");
    }
    if (!isRecEvent(parsed)) {
      throw new Error("The recorded event stream contains a malformed event.");
    }
    events.push(parsed);
  }
  return events;
}

/** Well-known (event type, payload key) → provenance, so common findings read
 *  nicely in the report. Any *other* string field in the payload is still scanned
 *  (tagged "other"): the detection surface deliberately covers the WHOLE payload,
 *  matching what the describer's get_events tool can emit, so there is no curated
 *  allow-list to silently drift out of sync with the outgoing data. */
const KNOWN_FIELD_SOURCES: Record<string, Record<string, SensitiveSource>> = {
  "app.activate": { title: "window-title", url: "url" },
  "app.title-change": { title: "window-title" },
  "browser.url": { url: "url", title: "window-title" },
  "terminal.command": { command: "command" },
  "clipboard.change": { textPreview: "clipboard" },
  marker: { note: "note" },
};

/** Pull every scannable string field from one event's payload, tagged with
 *  provenance + time. Scans the ENTIRE payload — not a hand-picked subset — so any
 *  value get_events could surface (a path in `cwd`, a `host`, a window `path`, or
 *  future PTY output) is covered by the pre-send redaction, not just the primary
 *  fields. Non-string fields (numbers, bounds, format lists) carry no free text. */
function fieldsFromEvent(
  ev: RecEvent,
  startedAt: number | null,
  collector: FieldCollector,
): void {
  const atMs = startedAt != null ? ev.epoch - startedAt : null;
  const known = KNOWN_FIELD_SOURCES[ev.type];
  if (!addField(collector, ev.type, "other", atMs)) return;
  if (!addField(collector, ev.source, "other", atMs)) return;
  for (const [key, value] of Object.entries(ev.payload)) {
    if (!addField(collector, key, "other", atMs)) return;
    fieldsFromJson(value, collector, known?.[key] ?? "other", atMs);
  }
}

/** Every scannable text field of a recording and pending provider input. */
function collectFields(
  dir: string,
  strict: boolean,
  providerBoundInputs: readonly unknown[],
): ScanField[] {
  const collector: FieldCollector = {
    fields: [],
    strict,
    nodes: 0,
    textBytes: 0,
    exhausted: false,
  };

  const meta = readJsonForScan<unknown>(path.join(dir, "session.json"), {
    strict,
    required: true,
  });
  if (strict && (!isSessionMeta(meta) || meta.id !== path.basename(dir))) {
    throw new Error("The recorded session metadata is invalid.");
  }
  const startedAt = isRecord(meta) && typeof meta.startedAt === "number"
    ? meta.startedAt
    : null;
  if (strict) fieldsFromJson(meta, collector);

  let events: RecEvent[] = [];
  try {
    events = readEventsForScan(path.join(dir, "events.jsonl"), strict);
  } catch {
    if (strict) throw new Error("The recorded event stream could not be scanned.");
    log.warn("the recorded event stream could not be read for a best-effort scan");
  }
  for (const ev of events) fieldsFromEvent(ev, startedAt, collector);

  // These JSON artifacts can contain provider-bound strings that were derived
  // from events or later edited by the user. Scan every string value so masking
  // cannot be bypassed by a bundle-only field or an analysis edit.
  const bundle = readJsonForScan<unknown>(path.join(dir, "bundle.json"), {
    strict,
    required: true,
  });
  fieldsFromJson(bundle, collector);
  const analysis = readJsonForScan<unknown>(path.join(dir, "analysis.json"), { strict });
  fieldsFromJson(analysis, collector);

  const narration = readJsonForScan<NarrationTranscript>(path.join(dir, NARRATION_FILE), {
    strict,
  });
  if (narration && Array.isArray(narration.segments)) {
    for (const seg of narration.segments) {
      const text = str(seg?.text);
      if (text) {
        addField(
          collector,
          text,
          "narration",
          typeof seg.atMs === "number" ? seg.atMs : null,
        );
      }
    }
  }

  // A retained-frame manifest may predate the current provider turn and contains
  // provider-visible filenames, sources, and extraction reasons. Treat it exactly
  // like every other optional provider-bound JSON artifact: if present, strict
  // scans must parse and inspect keys and values before a session starts.
  const framesManifest = readJsonForScan<unknown>(path.join(dir, "frames", "frames.json"), {
    strict,
  });
  fieldsFromJson(framesManifest, collector);

  for (const input of providerBoundInputs) fieldsFromJson(input, collector);

  return collector.fields;
}

/** Run every detection layer over one string and merge them (overlaps resolved). */
async function matchesFor(
  text: string,
  strict: boolean,
  secretScanner: typeof scanSecrets,
): Promise<SensitiveMatch[]> {
  const secrets = await secretScanner(text, { strict });
  const pii = scanStructuredPii(text);
  return resolveOverlaps([...secrets, ...pii]);
}

/** Strictly detect raw values in one exact string immediately before provider use. */
export async function scanProviderTextValues(
  text: string,
  secretScanner: typeof scanSecrets = scanSecrets,
): Promise<string[]> {
  if (Buffer.byteLength(text, "utf8") > MAX_PROVIDER_SCAN_TEXT_BYTES) {
    throw new Error("Provider-bound text exceeds safe scan limits.");
  }
  let matches: SensitiveMatch[];
  try {
    matches = await matchesFor(text, true, secretScanner);
  } catch {
    throw new Error("A provider-bound sensitive-data detector failed.");
  }
  return [...new Set(matches.map((match) => match.value).filter((value) => value.length >= MIN_REDACT_LEN))];
}

/** Stable identity for deduping the same value seen in the same kind of place. */
function findingKey(source: SensitiveSource, match: SensitiveMatch): string {
  return `${source}|${match.category}|${match.value}`;
}

/**
 * Scan one recording for potentially sensitive details in the text that Analyze
 * would send to GitHub Copilot. Scans EVERY string field of every recorded event
 * — the whole payload, not a curated subset — because the describer's get_events
 * tool can surface any payload field (window titles, URLs, clipboard previews,
 * commands, cwd/host/path, markers…); plus transcribed voice narration. Runs the
 * secret + structured-PII detection layers over each field.
 *
 * Runs entirely on this computer. Default report scans are best-effort / non-throwing
 * and stop safely at complexity bounds. Strict provider scans require every mandatory
 * artifact and detector, reject malformed or oversized input, and also scan the exact
 * renderer values queued for the pending turn. Returns a redacted
 * {@link SensitiveReport} plus raw matched `values` for the main-process redactor.
 * The report NEVER carries raw values; `values` is never persisted or sent to the renderer.
 *
 * Note: this inspects text only. Secrets merely *visible* in screen frames are
 * handled separately by the frame OCR + blur seam in the describer's get_frames.
 */
export async function scanSession(
  sessionId: string,
  options: ScanSessionOptions = {},
): Promise<ScanResult> {
  const dir = sessionDir(sessionId); // throws on an unsafe id (traversal guard)
  const strict = options.strict === true;
  const fields = collectFields(dir, strict, options.providerBoundInputs ?? []);
  const secretScanner = options.secretScanner ?? scanSecrets;

  const byKey = new Map<string, SensitiveFinding>();
  const values = new Set<string>();
  // Payload fields repeat verbatim across events (app name, cwd, host, url), so
  // cache detector results by exact text to avoid re-scanning identical strings.
  const scanCache = new Map<string, SensitiveMatch[]>();
  for (const field of fields) {
    let matches = scanCache.get(field.text);
    if (!matches) {
      try {
        matches = await matchesFor(field.text, strict, secretScanner);
      } catch {
        if (strict) throw new Error("A provider-bound sensitive-data detector failed.");
        log.warn("sensitive-data detector failed during a best-effort scan");
        continue;
      }
      scanCache.set(field.text, matches);
    }
    for (const match of matches) {
      if (match.value.length >= MIN_REDACT_LEN) values.add(match.value);
      const key = findingKey(field.source, match);
      const existing = byKey.get(key);
      if (existing) {
        existing.occurrences += 1;
        // Keep the earliest known time so the finding points at first exposure.
        if (field.atMs != null && (existing.atMs == null || field.atMs < existing.atMs)) {
          existing.atMs = field.atMs;
        }
        continue;
      }
      byKey.set(key, {
        category: match.category,
        label: match.label,
        severity: match.severity,
        source: field.source,
        redactedValue: maskValue(match.value),
        snippet: redactedSnippet(field.text, match, matches),
        atMs: field.atMs,
        occurrences: 1,
      });
    }
  }

  const findings = [...byKey.values()].sort((a, b) => {
    const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sev !== 0) return sev;
    const at = (a.atMs ?? Infinity) - (b.atMs ?? Infinity);
    if (at !== 0) return at;
    return a.label.localeCompare(b.label);
  });

  const counts: SensitiveReport["counts"] = {};
  for (const f of findings) counts[f.category] = (counts[f.category] ?? 0) + 1;

  const report: SensitiveReport = {
    sessionId,
    scannedAt: Date.now(),
    totalFindings: findings.length,
    highSeverityCount: findings.filter((f) => f.severity === "high").length,
    counts,
    findings,
  };
  return { report, values: [...values] };
}

/**
 * Build a redactor that replaces every detected raw value with its mask. Literal,
 * longest-first replacement so a value contained in another (e.g. a token inside a
 * URL) is masked as the longer match first. Values shorter than MIN_REDACT_LEN are
 * ignored to avoid masking innocent substrings.
 */
export function buildRedactor(values: string[]): (text: string) => string {
  const unique = [...new Set(values.filter((v) => v.length >= MIN_REDACT_LEN))].sort(
    (a, b) => b.length - a.length,
  );
  if (unique.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const value of unique) {
      if (out.includes(value)) out = out.split(value).join(maskValue(value));
    }
    return out;
  };
}

/** Where the (raw-value-free) UI summary is cached per session. */
const SENSITIVE_REPORT_FILE = "sensitive-report.json";

/**
 * Persist the redaction summary next to the analysis so the review survives app
 * restarts and navigation (the live {@link SensitiveReport} is otherwise transient).
 * Passing `undefined` (protection off / nothing hidden) clears any stale summary so
 * a later "nothing found" re-analysis doesn't resurface an old report. The report
 * already carries only masked values + counts, so this never writes raw secrets.
 * Best-effort: a write failure must never break Analyze.
 */
export function saveSensitiveReport(sessionId: string, report: SensitiveReport | undefined): void {
  if (!isValidSessionId(sessionId)) return;
  const file = path.join(sessionDir(sessionId), SENSITIVE_REPORT_FILE);
  try {
    if (report) writeFileSync(file, JSON.stringify(report, null, 2));
    else rmSync(file, { force: true });
  } catch {
    log.warn("failed to persist the sensitive-data report");
  }
}

/** Load a persisted redaction summary for a session, or null when there is none
 *  (or the file is missing/corrupt). Shape-guarded so a bad file can't crash the UI. */
export function loadSensitiveReport(sessionId: string): SensitiveReport | null {
  if (!isValidSessionId(sessionId)) return null;
  const raw = readJson<SensitiveReport>(path.join(sessionDir(sessionId), SENSITIVE_REPORT_FILE));
  if (!raw || typeof raw.totalFindings !== "number" || !Array.isArray(raw.findings)) return null;
  return raw;
}
