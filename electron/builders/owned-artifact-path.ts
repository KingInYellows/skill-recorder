import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { slugifySkillName } from "../../common/skill";

export const OWNED_ARTIFACT_MARKER_FILENAME = ".skill-recorder-owner.json";

const MAX_MARKER_BYTES = 4_096;
const MAX_DIRECTORY_ATTEMPTS = 10_000;

export type OwnedArtifactKind = "skill" | "automation";

export interface OwnedArtifactDirectoryRequest {
  root: string;
  name: string;
  sessionId: string;
  prior?: string;
  kind: OwnedArtifactKind;
  target: string;
}

interface OwnedArtifactMarker {
  version: 1;
  kind: OwnedArtifactKind;
  sessionId: string;
  slug: string;
  target: string;
}

const labels: Record<OwnedArtifactKind, string> = {
  skill: "Skill install",
  automation: "Automation export",
};

const targets: Record<OwnedArtifactKind, string> = {
  skill: "SKILL.md",
  automation: "automation.json",
};

function isValidSessionId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 128 &&
    !id.includes("..") &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
  );
}

function isDirectChild(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    path.dirname(relative) === "."
  );
}

function expectedMarker(request: OwnedArtifactDirectoryRequest): OwnedArtifactMarker {
  return {
    version: 1,
    kind: request.kind,
    sessionId: request.sessionId,
    slug: slugifySkillName(request.name),
    target: request.target,
  };
}

function isMarker(value: unknown): value is OwnedArtifactMarker {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expectedKeys = ["kind", "sessionId", "slug", "target", "version"];
  return (
    keys.length === expectedKeys.length &&
    keys.every((key, index) => key === expectedKeys[index]) &&
    record.version === 1 &&
    (record.kind === "skill" || record.kind === "automation") &&
    typeof record.sessionId === "string" &&
    typeof record.slug === "string" &&
    typeof record.target === "string"
  );
}

function markersMatch(actual: OwnedArtifactMarker, expected: OwnedArtifactMarker): boolean {
  return (
    actual.version === expected.version &&
    actual.kind === expected.kind &&
    actual.sessionId === expected.sessionId &&
    actual.slug === expected.slug &&
    actual.target === expected.target
  );
}

function inspectRoot(
  rootInput: string,
  label: string,
  create: boolean,
): { root: string; realRoot: string } {
  const root = path.resolve(rootInput);
  if (create) {
    try {
      mkdirSync(root, { recursive: true });
    } catch {
      throw new Error(`The ${label} root could not be safely created.`);
    }
  }

  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new Error(`The ${label} root could not be safely inspected.`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`The ${label} root must not be a symlink or junction.`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`The ${label} root must be a directory.`);
  }

  try {
    return { root, realRoot: realpathSync.native(root) };
  } catch {
    throw new Error(`The ${label} root could not be canonically resolved.`);
  }
}

function assertRegularTarget(file: string, target: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`The existing ${target} target could not be safely inspected.`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`The existing ${target} target must be a regular file.`);
  }
}

function requireOwnedMarker(
  candidate: string,
  expected: OwnedArtifactMarker,
  label: string,
): void {
  const markerFile = path.join(candidate, OWNED_ARTIFACT_MARKER_FILENAME);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(markerFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`The previous ${label} directory has no ownership marker.`);
    }
    throw new Error(`The previous ${label} ownership marker could not be safely inspected.`);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MARKER_BYTES) {
    throw new Error(`The previous ${label} ownership marker is malformed.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(markerFile, "utf8"));
  } catch {
    throw new Error(`The previous ${label} ownership marker is malformed.`);
  }
  if (!isMarker(parsed)) {
    throw new Error(`The previous ${label} ownership marker is malformed.`);
  }
  if (!markersMatch(parsed, expected)) {
    throw new Error(`The previous ${label} directory belongs to a different artifact.`);
  }
}

function resolvePriorDirectory(
  request: OwnedArtifactDirectoryRequest,
  root: string,
  realRoot: string,
  expected: OwnedArtifactMarker,
  label: string,
): string {
  let prior: string;
  try {
    prior = path.resolve(request.prior as string);
  } catch {
    throw new Error(`The previous ${label} path is invalid.`);
  }
  if (path.basename(prior) !== request.target) {
    throw new Error(`The previous ${label} path does not name the expected target.`);
  }

  const candidate = path.dirname(prior);
  if (!isDirectChild(root, candidate)) {
    throw new Error(`The previous ${label} path is outside the configured root.`);
  }

  let candidateStat: ReturnType<typeof lstatSync>;
  let realCandidate: string;
  try {
    candidateStat = lstatSync(candidate);
    realCandidate = realpathSync.native(candidate);
  } catch {
    throw new Error(`The previous ${label} directory could not be safely inspected.`);
  }
  if (!isDirectChild(realRoot, realCandidate)) {
    throw new Error(`The ${label} path resolves outside the configured root.`);
  }
  if (candidateStat.isSymbolicLink()) {
    throw new Error(`The previous ${label} directory must not be a symlink or junction.`);
  }
  if (!candidateStat.isDirectory()) {
    throw new Error(`The previous ${label} path must name a directory.`);
  }

  requireOwnedMarker(candidate, expected, label);
  assertRegularTarget(path.join(candidate, request.target), request.target);
  return candidate;
}

function claimFreshDirectory(
  request: OwnedArtifactDirectoryRequest,
  root: string,
  realRoot: string,
  expected: OwnedArtifactMarker,
  label: string,
): string {
  for (let attempt = 1; attempt <= MAX_DIRECTORY_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const candidate = path.join(root, `${expected.slug}${suffix}`);
    try {
      // A non-recursive mkdir is the cross-process claim. An existing directory,
      // owned or otherwise, is never adopted without the persisted owner path.
      mkdirSync(candidate, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new Error(`The ${label} directory could not be safely created.`);
    }

    let stat: ReturnType<typeof lstatSync>;
    let realCandidate: string;
    try {
      stat = lstatSync(candidate);
      realCandidate = realpathSync.native(candidate);
    } catch {
      throw new Error(`The ${label} directory could not be safely inspected.`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`The ${label} directory must be a real directory.`);
    }
    if (!isDirectChild(realRoot, realCandidate)) {
      throw new Error(`The ${label} directory resolves outside the configured root.`);
    }

    const markerFile = path.join(candidate, OWNED_ARTIFACT_MARKER_FILENAME);
    try {
      // `wx` prevents a second process or a link planted after mkdir from being
      // silently accepted as this session's ownership marker.
      writeFileSync(markerFile, `${JSON.stringify(expected)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new Error(`The ${label} ownership marker could not be safely created.`);
    }

    // Re-resolve after the exclusive marker claim so a static junction swap is
    // detected before the caller writes the artifact itself.
    try {
      realCandidate = realpathSync.native(candidate);
    } catch {
      throw new Error(`The ${label} directory could not be canonically resolved.`);
    }
    if (!isDirectChild(realRoot, realCandidate)) {
      throw new Error(`The ${label} directory resolves outside the configured root.`);
    }
    return candidate;
  }

  throw new Error(`The ${label} root has no available artifact directory.`);
}

/**
 * Resolve one app-owned artifact directory. A persisted absolute path is only a
 * hint: reuse requires an exact session/kind/slug/target marker in a canonical
 * direct child of the configured root. Fresh directories are claimed with an
 * exclusive mkdir + marker write so concurrent app processes cannot adopt the
 * same unowned name.
 */
export function resolveOwnedArtifactDirectory(
  request: OwnedArtifactDirectoryRequest,
): string {
  const label = labels[request.kind];
  if (!label) throw new Error("The artifact kind is invalid.");
  if (typeof request.root !== "string" || typeof request.name !== "string") {
    throw new Error("The artifact path request is invalid.");
  }
  if (!isValidSessionId(request.sessionId)) {
    throw new Error("The artifact session id is invalid.");
  }
  if (request.target !== targets[request.kind]) {
    throw new Error("The artifact target filename is invalid.");
  }

  const { root, realRoot } = inspectRoot(request.root, label, true);
  const expected = expectedMarker(request);
  if (request.prior) {
    try {
      return resolvePriorDirectory(request, root, realRoot, expected, label);
    } catch {
      // Persisted paths are untrusted hints. A legacy, missing, moved, or
      // ownership-mismatched target is never adopted and never blocks a safe new
      // export in a freshly claimed directory.
    }
  }
  return claimFreshDirectory(request, root, realRoot, expected, label);
}

/**
 * Validate an existing provider-workflow artifact before revealing it outside
 * the app. Unlike the resolver this never creates a root or allocates a fallback:
 * the exact persisted target must still have the expected session/kind/slug/target
 * owner marker in a canonical direct child and must be a regular file.
 */
export function assertOwnedArtifactTarget(
  request: OwnedArtifactDirectoryRequest & { prior: string },
): string {
  const label = labels[request.kind];
  if (!label) throw new Error("The artifact kind is invalid.");
  if (typeof request.root !== "string" || typeof request.name !== "string") {
    throw new Error("The artifact path request is invalid.");
  }
  if (!isValidSessionId(request.sessionId)) {
    throw new Error("The artifact session id is invalid.");
  }
  if (request.target !== targets[request.kind]) {
    throw new Error("The artifact target filename is invalid.");
  }

  const { root, realRoot } = inspectRoot(request.root, label, false);
  const candidate = resolvePriorDirectory(
    request,
    root,
    realRoot,
    expectedMarker(request),
    label,
  );
  return path.join(candidate, request.target);
}

/**
 * Replace an already ownership-validated artifact without ever writing through
 * the destination inode. A same-directory exclusive temporary file is flushed
 * and renamed over the target, so a planted hardlink cannot modify its victim and
 * a failed rename leaves the previous artifact intact. There is intentionally no
 * unlink-and-retry fallback on Windows.
 */
export function writeOwnedArtifactTarget(
  targetFile: string,
  bytes: string | Buffer,
): void {
  assertRegularTarget(targetFile, path.basename(targetFile));
  const directory = path.dirname(targetFile);
  const basename = path.basename(targetFile);
  let temporary = "";
  let descriptor: number | null = null;
  try {
    for (let attempt = 1; attempt <= 100; attempt += 1) {
      temporary = path.join(
        directory,
        `.${basename}.${process.pid}.${Date.now().toString(36)}.${attempt}.tmp`,
      );
      try {
        descriptor = openSync(temporary, "wx", 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw new Error("The artifact temporary file could not be safely created.");
      }
    }
    if (descriptor === null) {
      throw new Error("The artifact temporary file could not be safely created.");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, targetFile);
    temporary = "";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("The artifact temporary")) throw error;
    throw new Error("The artifact could not be safely replaced; the previous file was preserved.");
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Best effort; the static operation error above is authoritative.
      }
    }
    if (temporary && existsSync(temporary)) {
      try {
        unlinkSync(temporary);
      } catch {
        // A failed cleanup never justifies touching the previous target.
      }
    }
  }
}
