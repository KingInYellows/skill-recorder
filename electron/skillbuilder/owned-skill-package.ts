import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";

import {
  SkillDeliveryFileSchema,
  SkillHostSchema,
  SkillPlacementSchema,
  SkillScopeSchema,
  slugifySkillName,
  type RenderedSkillPackageFile,
  type SkillDelivery,
  type SkillDeliveryFile,
} from "../../common/skill";
import type { ResolvedSkillPlacement } from "./placement-target";

export const OWNED_SKILL_PACKAGE_MARKER = ".skill-recorder-owner.json";

const MARKER_MAX_BYTES = 32_768;
const TEMP_PREFIX = ".skill-recorder-tmp-";
const PACKAGE_PATHS = new Set(["SKILL.md", "agents/openai.yaml"]);

const OwnedSkillPackageMarkerSchema = z
  .object({
    version: z.literal(2),
    kind: z.literal("skill-package"),
    sessionId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)
      .refine((value) => !value.includes("..")),
    slug: z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    placement: SkillPlacementSchema,
    host: SkillHostSchema,
    scope: SkillScopeSchema,
    rootSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    packageFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    files: z.array(SkillDeliveryFileSchema).min(1).max(2),
  })
  .strict();
type OwnedSkillPackageMarker = z.infer<typeof OwnedSkillPackageMarkerSchema>;

export type SkillPackagePreviewOperation =
  | "new-install"
  | "owned-update"
  | "collision"
  | "refusal";

export interface SkillPackagePreviewFile {
  path: SkillDeliveryFile["path"] | typeof OWNED_SKILL_PACKAGE_MARKER;
  sha256: string;
  bytes: number;
  ownedMetadata?: boolean;
}

export interface OwnedSkillPackagePreview {
  operation: SkillPackagePreviewOperation;
  canApply: boolean;
  canonicalRoot: string;
  canonicalDestination: string;
  files: SkillPackagePreviewFile[];
  packageFingerprint: string;
  deliveryId: string;
  /** Exact deterministic ownership-marker bytes, retained only in Electron main. */
  ownershipMarkerContent?: string;
  reason?: string;
}

export interface InspectOwnedSkillPackageRequest {
  placement: ResolvedSkillPlacement;
  name: string;
  sessionId: string;
  packageFiles: readonly RenderedSkillPackageFile[];
  prior?: SkillDelivery;
}

export type SkillPackageFaultPoint =
  | "after-stage"
  | "after-backup"
  | "after-install";

export interface BeginOwnedSkillPackageRequest extends InspectOwnedSkillPackageRequest {
  preview: OwnedSkillPackagePreview;
  /** Deterministic failure seam used only by transactional tests. */
  faultAt?: SkillPackageFaultPoint;
}

export interface OwnedSkillPackageTransaction {
  delivery: SkillDelivery;
  rollback(): void;
  finalize(): void;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function fileDescriptors(
  files: readonly RenderedSkillPackageFile[],
): SkillDeliveryFile[] {
  if (files.length < 1 || files.length > 2) {
    throw new Error("The skill package file set is invalid.");
  }
  const paths = new Set<string>();
  const descriptors = files.map((file) => {
    if (!PACKAGE_PATHS.has(file.path) || paths.has(file.path)) {
      throw new Error("The skill package file set is invalid.");
    }
    paths.add(file.path);
    const bytes = Buffer.from(file.content, "utf8");
    return SkillDeliveryFileSchema.parse({
      path: file.path,
      sha256: sha256(bytes),
      bytes: bytes.byteLength,
    });
  });
  if (descriptors[0]?.path !== "SKILL.md") {
    throw new Error("The skill package must begin with SKILL.md.");
  }
  return descriptors;
}

function packageFingerprint(files: readonly SkillDeliveryFile[]): string {
  return sha256(
    files.map((file) => `${file.path}\u0000${file.sha256}\u0000${file.bytes}`).join("\n"),
  );
}

function deliveryId(
  request: Pick<InspectOwnedSkillPackageRequest, "sessionId">,
  placement: ResolvedSkillPlacement,
  canonicalRoot: string,
  slug: string,
): string {
  return sha256(
    [request.sessionId, placement.placement, placement.host, placement.scope, canonicalRoot, slug]
      .join("\u0000"),
  );
}

function portableNameKey(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US");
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

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function rejectNetworkOrDevicePath(input: string, label: string): void {
  if (!path.isAbsolute(input)) throw new Error(`The ${label} is not absolute.`);
  if (process.platform === "win32") {
    const normalized = input.replaceAll("/", "\\");
    if (
      normalized.startsWith("\\\\") ||
      normalized.startsWith("\\?\\") ||
      normalized.startsWith("\\.\\")
    ) {
      throw new Error(`The ${label} is a network or device path.`);
    }
  } else if (input.startsWith("//")) {
    throw new Error(`The ${label} is a network path.`);
  }
}

interface InspectedChain {
  canonicalBase: string;
  canonicalRoot: string;
  rootExists: boolean;
  createdDirectories: string[];
}

function cleanupCreatedDirectories(
  canonicalBase: string,
  createdDirectories: readonly string[],
): void {
  for (const directory of [...createdDirectories].reverse()) {
    try {
      if (!existsSync(directory)) continue;
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory() || readdirSync(directory).length > 0) {
        continue;
      }
      const canonical = realpathSync.native(directory);
      const relative = path.relative(canonicalBase, canonical);
      if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        continue;
      }
      rmdirSync(directory);
    } catch {
      // Empty placement scaffolding cleanup is best-effort. Never widen it to a
      // recursive removal or mask the authoritative transaction failure.
    }
  }
}

/** Validate every existing component; create missing components one at a time when requested. */
function inspectDirectoryChain(
  baseInput: string,
  rootInput: string,
  create: boolean,
): InspectedChain {
  const base = path.resolve(baseInput);
  const root = path.resolve(rootInput);
  rejectNetworkOrDevicePath(base, "skill placement base");
  rejectNetworkOrDevicePath(root, "skill placement root");
  const relative = path.relative(base, root);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("The skill placement root is outside its allowed base.");
  }

  const baseStat = lstatSync(base);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error("The skill placement base must be a real directory.");
  }
  const canonicalBase = realpathSync.native(base);
  let current = base;
  let missing = false;
  const createdDirectories: string[] = [];
  try {
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      if (!existsSync(current)) {
        missing = true;
        if (create) {
          mkdirSync(current, { mode: 0o700 });
          createdDirectories.push(current);
        } else continue;
      }
      if (!missing || create) {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error("A skill placement directory is a symlink, junction, or non-directory.");
        }
        const canonical = realpathSync.native(current);
        const contained = path.relative(canonicalBase, canonical);
        if (
          contained === ".." ||
          contained.startsWith(`..${path.sep}`) ||
          path.isAbsolute(contained)
        ) {
          throw new Error("A skill placement directory resolves outside its allowed base.");
        }
      }
    }
  } catch (error) {
    cleanupCreatedDirectories(canonicalBase, createdDirectories);
    throw error;
  }

  const canonicalRoot = existsSync(root)
    ? realpathSync.native(root)
    : path.resolve(canonicalBase, relative);
  return {
    canonicalBase,
    canonicalRoot,
    rootExists: existsSync(root),
    createdDirectories,
  };
}

function assertRepositoryRoot(placement: ResolvedSkillPlacement): void {
  if (placement.scope !== "repository") return;
  if (!placement.repositoryRoot) throw new Error("The repository placement is invalid.");
  const repository = path.resolve(placement.repositoryRoot);
  const dotGit = path.join(repository, ".git");
  const stat = lstatSync(dotGit);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    throw new Error("The selected directory is not a safely inspectable Git repository root.");
  }
}

function expectedMarker(
  request: InspectOwnedSkillPackageRequest,
  canonicalRoot: string,
  files: SkillDeliveryFile[],
): OwnedSkillPackageMarker {
  return OwnedSkillPackageMarkerSchema.parse({
    version: 2,
    kind: "skill-package",
    sessionId: request.sessionId,
    slug: slugifySkillName(request.name),
    placement: request.placement.placement,
    host: request.placement.host,
    scope: request.placement.scope,
    rootSha256: sha256(canonicalRoot),
    packageFingerprint: packageFingerprint(files),
    files,
  });
}

function markerBytes(marker: OwnedSkillPackageMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

function readMarker(directory: string): OwnedSkillPackageMarker {
  const markerPath = path.join(directory, OWNED_SKILL_PACKAGE_MARKER);
  const stat = lstatSync(markerPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > MARKER_MAX_BYTES) {
    throw new Error("The owned skill marker is malformed.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    throw new Error("The owned skill marker is malformed.");
  }
  const marker = OwnedSkillPackageMarkerSchema.safeParse(parsed);
  if (!marker.success) throw new Error("The owned skill marker is malformed.");
  return marker.data;
}

function markersMatch(
  actual: OwnedSkillPackageMarker,
  expected: OwnedSkillPackageMarker,
): boolean {
  return markerBytes(actual) === markerBytes(expected);
}

function assertExactPackageTree(
  root: string,
  directory: string,
  expected: OwnedSkillPackageMarker,
  requireSlugName: boolean,
): void {
  const rootReal = realpathSync.native(root);
  const directoryStat = lstatSync(directory);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error("The owned skill directory is not a real directory.");
  }
  const directoryReal = realpathSync.native(directory);
  if (!isDirectChild(rootReal, directoryReal)) {
    throw new Error("The owned skill directory resolves outside its root.");
  }
  if (requireSlugName && path.basename(directory) !== expected.slug) {
    throw new Error("The owned skill directory name no longer matches the skill.");
  }
  const actualMarker = readMarker(directory);
  if (!markersMatch(actualMarker, expected)) {
    throw new Error("The skill directory belongs to a different or modified artifact.");
  }

  const topExpected = new Set([OWNED_SKILL_PACKAGE_MARKER, "SKILL.md"]);
  if (expected.files.some((file) => file.path === "agents/openai.yaml")) {
    topExpected.add("agents");
  }
  const topActual = readdirSync(directory);
  if (
    topActual.length !== topExpected.size ||
    topActual.some((entry) => !topExpected.has(entry))
  ) {
    throw new Error("The owned skill directory contains untracked or missing files.");
  }

  for (const descriptor of expected.files) {
    const file = path.join(directory, ...descriptor.path.split("/"));
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error("An owned skill package file is not an independent regular file.");
    }
    const bytes = readFileSync(file);
    if (bytes.byteLength !== descriptor.bytes || sha256(bytes) !== descriptor.sha256) {
      throw new Error("An owned skill package file was modified after installation.");
    }
  }

  const metadata = expected.files.find((file) => file.path === "agents/openai.yaml");
  const agentsDir = path.join(directory, "agents");
  if (metadata) {
    const stat = lstatSync(agentsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("The owned skill metadata directory is unsafe.");
    }
    const entries = readdirSync(agentsDir);
    if (entries.length !== 1 || entries[0] !== "openai.yaml") {
      throw new Error("The owned skill metadata directory contains untracked files.");
    }
  } else if (existsSync(agentsDir)) {
    throw new Error("The owned skill directory contains untracked metadata.");
  }
}

function refusal(
  request: InspectOwnedSkillPackageRequest,
  packageFiles: SkillDeliveryFile[],
  reason: string,
): OwnedSkillPackagePreview {
  const root = path.resolve(request.placement.root);
  const slug = slugifySkillName(request.name);
  const fingerprint = packageFingerprint(packageFiles);
  return {
    operation: "refusal",
    canApply: false,
    canonicalRoot: root,
    canonicalDestination: path.join(root, slug),
    files: packageFiles,
    packageFingerprint: fingerprint,
    deliveryId: deliveryId(request, request.placement, root, slug),
    reason,
  };
}

/** Inspect the exact destination without creating a root, marker, or artifact. */
export function inspectOwnedSkillPackage(
  request: InspectOwnedSkillPackageRequest,
): OwnedSkillPackagePreview {
  const descriptors = fileDescriptors(request.packageFiles);
  try {
    assertRepositoryRoot(request.placement);
    const chain = inspectDirectoryChain(
      request.placement.allowedBase,
      request.placement.root,
      false,
    );
    const slug = slugifySkillName(request.name);
    const destination = path.join(chain.canonicalRoot, slug);
    const marker = expectedMarker(request, chain.canonicalRoot, descriptors);
    const fingerprint = marker.packageFingerprint;
    const markerContent = markerBytes(marker);
    const previewFiles: SkillPackagePreviewFile[] = [
      ...descriptors,
      {
        path: OWNED_SKILL_PACKAGE_MARKER,
        sha256: sha256(markerContent),
        bytes: Buffer.byteLength(markerContent),
        ownedMetadata: true,
      },
    ];

    if (request.prior) {
      if (
        request.prior.root !== chain.canonicalRoot ||
        request.prior.target !== destination ||
        request.prior.placement !== request.placement.placement ||
        request.prior.host !== request.placement.host ||
        request.prior.scope !== request.placement.scope
      ) {
        return refusal(request, descriptors, "The previous ownership record does not match this target.");
      }
      if (!chain.rootExists || !existsSync(destination)) {
        return refusal(request, descriptors, "The previously owned skill is missing.");
      }
      const expectedId = deliveryId(
        request,
        request.placement,
        chain.canonicalRoot,
        slug,
      );
      if (request.prior.id !== expectedId) {
        return refusal(request, descriptors, "The previous ownership record is invalid.");
      }
      assertOwnedSkillDelivery(request.prior, request.sessionId);
      return {
        operation: "owned-update",
        canApply: true,
        canonicalRoot: chain.canonicalRoot,
        canonicalDestination: destination,
        files: previewFiles,
        packageFingerprint: fingerprint,
        deliveryId: deliveryId(request, request.placement, chain.canonicalRoot, slug),
        ownershipMarkerContent: markerContent,
      };
    }

    if (chain.rootExists) {
      const collision = readdirSync(chain.canonicalRoot).find(
        (entry) => portableNameKey(entry) === portableNameKey(slug),
      );
      if (collision) {
        return {
          operation: "collision",
          canApply: false,
          canonicalRoot: chain.canonicalRoot,
          canonicalDestination: path.join(chain.canonicalRoot, collision),
          files: previewFiles,
          packageFingerprint: fingerprint,
          deliveryId: deliveryId(request, request.placement, chain.canonicalRoot, slug),
          ownershipMarkerContent: markerContent,
          reason: "A skill with the same portable name already exists and is not owned by this session.",
        };
      }
    }

    return {
      operation: "new-install",
      canApply: true,
      canonicalRoot: chain.canonicalRoot,
      canonicalDestination: destination,
      files: previewFiles,
      packageFingerprint: fingerprint,
      deliveryId: deliveryId(request, request.placement, chain.canonicalRoot, slug),
      ownershipMarkerContent: markerContent,
    };
  } catch {
    return refusal(request, descriptors, "The selected destination could not be safely verified.");
  }
}

function writeExclusiveFile(file: string, bytes: string | Buffer): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(file, "wx", 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function createTemporaryDirectory(root: string): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = path.join(root, `${TEMP_PREFIX}${randomUUID()}`);
    try {
      mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("A temporary skill package directory could not be created.");
}

function assertTemporaryDirectory(root: string, candidate: string): void {
  const rootReal = realpathSync.native(root);
  const stat = lstatSync(candidate);
  if (
    !path.basename(candidate).startsWith(TEMP_PREFIX) ||
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    !isDirectChild(rootReal, realpathSync.native(candidate))
  ) {
    throw new Error("The temporary skill package directory is unsafe.");
  }
}

function removeTemporaryDirectory(root: string, candidate: string): void {
  if (!existsSync(candidate)) return;
  assertTemporaryDirectory(root, candidate);
  rmSync(candidate, { recursive: true, force: false });
}

interface TransactionWorkspace {
  parent: string;
  directory: string;
}

/** Keep package trees out of live roots without exceeding the selected write authority. */
function createTransactionWorkspace(
  root: string,
  allowedBase: string,
  scope: SkillDelivery["scope"],
): TransactionWorkspace {
  const canonicalRoot = realpathSync.native(root);
  const canonicalBase = realpathSync.native(allowedBase);
  if (!isContainedPath(canonicalBase, canonicalRoot)) {
    throw new Error("The skill transaction root is outside its allowed base.");
  }
  // A manual export root is itself the full selected authority. Its hidden
  // wrapper contains package trees one level deeper, so none is a direct-child
  // package. Live user/repository roots use a sibling under their allowed base.
  const parent = scope === "export" ? canonicalRoot : path.dirname(canonicalRoot);
  const parentStat = lstatSync(parent);
  const rootStat = lstatSync(canonicalRoot);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error("The skill transaction workspace parent is unsafe.");
  }
  const canonicalParent = realpathSync.native(parent);
  if (!isContainedPath(canonicalBase, canonicalParent)) {
    throw new Error("The skill transaction workspace is outside its allowed base.");
  }
  if (scope !== "export" && !isDirectChild(canonicalParent, canonicalRoot)) {
    throw new Error("The live skill transaction workspace must be beside the skills root.");
  }
  if (parentStat.dev !== rootStat.dev) {
    throw new Error("The skill transaction workspace must share the skill root filesystem.");
  }
  const directory = createTemporaryDirectory(canonicalParent);
  if (!isContainedPath(canonicalBase, realpathSync.native(directory))) {
    removeTemporaryDirectory(canonicalParent, directory);
    throw new Error("The skill transaction workspace escaped its allowed base.");
  }
  return {
    parent: canonicalParent,
    directory,
  };
}

function removeEmptyTransactionWorkspace(workspace: TransactionWorkspace): void {
  if (!existsSync(workspace.directory)) return;
  assertTemporaryDirectory(workspace.parent, workspace.directory);
  if (readdirSync(workspace.directory).length !== 0) {
    throw new Error("The skill transaction workspace is not empty.");
  }
  rmdirSync(workspace.directory);
}

function stagePackage(
  workspace: string,
  request: BeginOwnedSkillPackageRequest,
  marker: OwnedSkillPackageMarker,
): string {
  const stage = createTemporaryDirectory(workspace);
  try {
    writeExclusiveFile(path.join(stage, OWNED_SKILL_PACKAGE_MARKER), markerBytes(marker));
    for (const file of request.packageFiles) {
      const target = path.join(stage, ...file.path.split("/"));
      const parent = path.dirname(target);
      if (parent !== stage) mkdirSync(parent, { mode: 0o700 });
      writeExclusiveFile(target, file.content);
    }
    assertExactPackageTree(workspace, stage, marker, false);
    return stage;
  } catch (error) {
    removeTemporaryDirectory(workspace, stage);
    throw error;
  }
}

/**
 * Stage and atomically swap the complete package. The caller must commit its
 * session registry while this transaction is open, then call `finalize`; a
 * registry failure calls `rollback` and restores the prior directory.
 */
export function beginOwnedSkillPackageTransaction(
  request: BeginOwnedSkillPackageRequest,
): OwnedSkillPackageTransaction {
  if (!request.preview.canApply) throw new Error("The skill package preview cannot be applied.");
  assertRepositoryRoot(request.placement);
  const chain = inspectDirectoryChain(
    request.placement.allowedBase,
    request.placement.root,
    true,
  );
  let current: OwnedSkillPackagePreview;
  try {
    current = inspectOwnedSkillPackage({
      ...request,
      placement: {
        ...request.placement,
        root: chain.canonicalRoot,
        allowedBase: chain.canonicalBase,
        ...(request.placement.scope === "repository"
          ? { repositoryRoot: chain.canonicalBase }
          : {}),
      },
    });
    if (
      !current.canApply ||
      current.operation !== request.preview.operation ||
      current.canonicalDestination !== request.preview.canonicalDestination ||
      current.packageFingerprint !== request.preview.packageFingerprint ||
      current.deliveryId !== request.preview.deliveryId
    ) {
      throw new Error("The skill destination changed after preview; preview it again.");
    }
  } catch (error) {
    cleanupCreatedDirectories(chain.canonicalBase, chain.createdDirectories);
    throw error;
  }

  const descriptors = fileDescriptors(request.packageFiles);
  const marker = expectedMarker(request, chain.canonicalRoot, descriptors);
  const priorMarker = request.prior
    ? expectedMarkerFromDelivery(request.prior, request.sessionId)
    : null;
  const destination = current.canonicalDestination;
  let workspace: TransactionWorkspace;
  try {
    workspace = createTransactionWorkspace(
      chain.canonicalRoot,
      chain.canonicalBase,
      request.placement.scope,
    );
  } catch (error) {
    cleanupCreatedDirectories(chain.canonicalBase, chain.createdDirectories);
    throw error;
  }
  let stage = "";
  try {
    stage = stagePackage(workspace.directory, request, marker);
  } catch (error) {
    removeEmptyTransactionWorkspace(workspace);
    cleanupCreatedDirectories(chain.canonicalBase, chain.createdDirectories);
    throw error;
  }
  let backup = "";
  let installed = false;
  let finalized = false;

  const fault = (point: SkillPackageFaultPoint): void => {
    if (request.faultAt === point) throw new Error(`Injected skill package failure at ${point}.`);
  };

  const rollbackInternal = (): void => {
    if (finalized) throw new Error("The skill package transaction is already finalized.");
    if (installed && existsSync(destination)) {
      assertExactPackageTree(chain.canonicalRoot, destination, marker, true);
      const failed = createTemporaryDirectory(workspace.directory);
      removeTemporaryDirectory(workspace.directory, failed);
      renameSync(destination, failed);
      if (backup) renameSync(backup, destination);
      removeTemporaryDirectory(workspace.directory, failed);
      installed = false;
      backup = "";
    } else if (backup && existsSync(backup)) {
      renameSync(backup, destination);
      backup = "";
    }
    if (stage && existsSync(stage)) removeTemporaryDirectory(workspace.directory, stage);
    stage = "";
    removeEmptyTransactionWorkspace(workspace);
    cleanupCreatedDirectories(chain.canonicalBase, chain.createdDirectories);
  };

  try {
    fault("after-stage");
    if (current.operation === "owned-update") {
      if (!priorMarker) throw new Error("The previous ownership record is missing.");
      backup = createTemporaryDirectory(workspace.directory);
      removeTemporaryDirectory(workspace.directory, backup);
      renameSync(destination, backup);
      assertExactPackageTree(workspace.directory, backup, priorMarker, false);
      fault("after-backup");
    }
    renameSync(stage, destination);
    stage = "";
    installed = true;
    assertExactPackageTree(chain.canonicalRoot, destination, marker, true);
    fault("after-install");
  } catch (error) {
    rollbackInternal();
    throw error;
  }

  const delivery: SkillDelivery = {
    id: current.deliveryId,
    slug: marker.slug,
    placement: request.placement.placement,
    host: request.placement.host,
    scope: request.placement.scope,
    root: chain.canonicalRoot,
    target: destination,
    files: descriptors,
    packageFingerprint: marker.packageFingerprint,
    compatibility: request.placement.compatibility,
    createdAt: Date.now(),
  };

  return {
    delivery,
    rollback: rollbackInternal,
    finalize(): void {
      if (finalized) return;
      if (!installed) throw new Error("The skill package transaction is not installed.");
      if (backup && existsSync(backup)) {
        if (!priorMarker) throw new Error("The previous ownership record is missing.");
        assertExactPackageTree(workspace.directory, backup, priorMarker, false);
        removeTemporaryDirectory(workspace.directory, backup);
      }
      backup = "";
      finalized = true;
      removeEmptyTransactionWorkspace(workspace);
    },
  };
}

function expectedMarkerFromDelivery(
  delivery: SkillDelivery,
  sessionId: string,
): OwnedSkillPackageMarker {
  return OwnedSkillPackageMarkerSchema.parse({
    version: 2,
    kind: "skill-package",
    sessionId,
    slug: delivery.slug,
    placement: delivery.placement,
    host: delivery.host,
    scope: delivery.scope,
    rootSha256: sha256(delivery.root),
    packageFingerprint: delivery.packageFingerprint,
    files: delivery.files,
  });
}

/** Re-derive and validate the exact persisted delivery before reveal. */
export function assertOwnedSkillDelivery(
  delivery: SkillDelivery,
  sessionId: string,
): string {
  const root = path.resolve(delivery.root);
  const target = path.resolve(delivery.target);
  rejectNetworkOrDevicePath(root, "owned skill root");
  if (!isDirectChild(root, target) || path.basename(target) !== delivery.slug) {
    throw new Error("The owned skill delivery path is invalid.");
  }
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("The owned skill root is unsafe.");
  }
  const canonicalRoot = realpathSync.native(root);
  if (canonicalRoot !== delivery.root) throw new Error("The owned skill root changed.");
  const marker = expectedMarkerFromDelivery(delivery, sessionId);
  assertExactPackageTree(canonicalRoot, target, marker, true);
  return path.join(target, "SKILL.md");
}

export interface OwnedSkillRemovalTransaction {
  rollback(): void;
  finalize(): void;
}

/** Quarantine an exact unchanged owned bundle; the caller commits registry removal. */
export function beginOwnedSkillRemoval(
  delivery: SkillDelivery,
  sessionId: string,
): OwnedSkillRemovalTransaction {
  assertOwnedSkillDelivery(delivery, sessionId);
  const root = delivery.root;
  const target = delivery.target;
  const marker = expectedMarkerFromDelivery(delivery, sessionId);
  const allowedBase =
    delivery.scope === "export" ? root : path.dirname(path.dirname(root));
  const workspace = createTransactionWorkspace(root, allowedBase, delivery.scope);
  let quarantine = "";
  try {
    quarantine = createTemporaryDirectory(workspace.directory);
    removeTemporaryDirectory(workspace.directory, quarantine);
    renameSync(target, quarantine);
    assertExactPackageTree(workspace.directory, quarantine, marker, false);
  } catch (error) {
    try {
      if (quarantine && existsSync(quarantine) && !existsSync(target)) {
        renameSync(quarantine, target);
        quarantine = "";
      }
      if (!quarantine) removeEmptyTransactionWorkspace(workspace);
    } catch {
      // Preserve the original refusal. Any surviving package stays outside the
      // live skills root for manual recovery rather than becoming discoverable.
    }
    throw error;
  }
  let done = false;
  return {
    rollback(): void {
      if (done) throw new Error("The skill removal transaction is already finalized.");
      if (existsSync(target)) throw new Error("The skill removal target was recreated.");
      renameSync(quarantine, target);
      quarantine = "";
      done = true;
      removeEmptyTransactionWorkspace(workspace);
    },
    finalize(): void {
      if (done) return;
      assertExactPackageTree(workspace.directory, quarantine, marker, false);
      removeTemporaryDirectory(workspace.directory, quarantine);
      quarantine = "";
      done = true;
      removeEmptyTransactionWorkspace(workspace);
    },
  };
}

/** Best-effort cleanup for an uncommitted registry staging file. */
export function discardStagedRegistryFile(file: string): void {
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // The static workflow error remains authoritative; never widen cleanup scope.
  }
}
