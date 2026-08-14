import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import os from "node:os";

import { ZipArchive } from "archiver";
import { app } from "electron";

import { CAPTURE_SOURCES } from "../common/config";
import type { DoctorReport } from "../common/ipc";
import { runDoctor } from "./doctor";
import { sessionDir } from "./recorder/session-store";

/** Capture-free diagnostic information safe to place in a support bundle. */
export interface DebugInfo {
  generatedAt: string;
  sessionRef: string;
  app: {
    name: "Skill Recorder";
    version: string;
    locale: string | null;
  };
  runtime: {
    platform: NodeJS.Platform;
    arch: string;
    osRelease: string;
    versions: Partial<Pick<NodeJS.ProcessVersions, "node" | "electron" | "chrome" | "v8" | "modules" | "napi">>;
  };
  doctor: {
    platform: NodeJS.Platform;
    copilotCliAvailable: boolean;
    activeWindow: { ok: boolean; provider: DoctorReport["activeWindow"]["provider"] };
    browserUrl: DoctorReport["browserUrl"];
    activeSources: Array<{ key: string; tier: number; supported: boolean }>;
  };
}

function sessionReference(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
}

const PLATFORMS = new Set<NodeJS.Platform>([
  "aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd",
]);
const ACTIVE_WINDOW_PROVIDERS = new Set(["koffi", "get-windows", "missing"] as const);
const BROWSER_URL_KINDS = new Set(["applescript", "uia", "none"] as const);
const CAPTURE_SOURCE_KEYS: ReadonlySet<string> = new Set(
  CAPTURE_SOURCES.map((source) => source.key),
);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function safeVersion(value: unknown): string {
  return typeof value === "string" && /^\d+(?:\.\d+){1,4}(?:[-+][0-9A-Za-z.-]+)?$/.test(value)
    ? value
    : "unknown";
}

function sanitizeDebugInfo(sessionId: string, input: unknown): DebugInfo {
  const source = record(input);
  const appInfo = record(source.app);
  const runtime = record(source.runtime);
  const versions = record(runtime.versions);
  const doctor = record(source.doctor);
  const activeWindow = record(doctor.activeWindow);
  const browserUrl = record(doctor.browserUrl);
  const platform = typeof runtime.platform === "string" && PLATFORMS.has(runtime.platform as NodeJS.Platform)
    ? runtime.platform as NodeJS.Platform
    : process.platform;
  const activeProvider = typeof activeWindow.provider === "string" &&
      ACTIVE_WINDOW_PROVIDERS.has(activeWindow.provider as "koffi" | "get-windows" | "missing")
    ? activeWindow.provider as "koffi" | "get-windows" | "missing"
    : "missing";
  const browserKind = typeof browserUrl.kind === "string" &&
      BROWSER_URL_KINDS.has(browserUrl.kind as "applescript" | "uia" | "none")
    ? browserUrl.kind as "applescript" | "uia" | "none"
    : "none";
  const generatedAt = typeof source.generatedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(source.generatedAt)
    ? source.generatedAt
    : new Date().toISOString();
  const locale = typeof appInfo.locale === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(appInfo.locale)
    ? appInfo.locale
    : null;
  const arch = typeof runtime.arch === "string" && /^(?:x64|arm64|arm|ia32|ppc64|s390x|riscv64)$/.test(runtime.arch)
    ? runtime.arch
    : "unknown";
  const osRelease = typeof runtime.osRelease === "string" && /^[0-9A-Za-z.+_-]{1,64}$/.test(runtime.osRelease)
    ? runtime.osRelease
    : "unknown";
  const sourceRows = Array.isArray(doctor.activeSources) ? doctor.activeSources : [];

  return {
    generatedAt,
    sessionRef: sessionReference(sessionId),
    app: { name: "Skill Recorder", version: safeVersion(appInfo.version), locale },
    runtime: {
      platform,
      arch,
      osRelease,
      versions: {
        node: safeVersion(versions.node),
        electron: safeVersion(versions.electron),
        chrome: safeVersion(versions.chrome),
        v8: safeVersion(versions.v8),
        modules: typeof versions.modules === "string" && /^\d{1,5}$/.test(versions.modules) ? versions.modules : undefined,
        napi: typeof versions.napi === "string" && /^\d{1,5}$/.test(versions.napi) ? versions.napi : undefined,
      },
    },
    doctor: {
      platform,
      copilotCliAvailable: doctor.copilotCliAvailable === true,
      activeWindow: { ok: activeWindow.ok === true, provider: activeProvider },
      browserUrl: { kind: browserKind, supported: browserUrl.supported === true },
      activeSources: sourceRows.flatMap((item) => {
        const row = record(item);
        if (typeof row.key !== "string" || !CAPTURE_SOURCE_KEYS.has(row.key)) return [];
        if (typeof row.tier !== "number" || !Number.isInteger(row.tier)) return [];
        return [{ key: row.key, tier: row.tier, supported: row.supported === true }];
      }),
    },
  };
}

/** Assemble metadata only; no local paths, provider settings, or capture content. */
export function buildDebugInfo(sessionId: string): DebugInfo {
  void sessionDir(sessionId);
  const doctor = runDoctor();
  const versions = process.versions;
  return {
    generatedAt: new Date().toISOString(),
    sessionRef: sessionReference(sessionId),
    app: {
      name: "Skill Recorder",
      version: app.getVersion(),
      locale: typeof app.getLocale === "function" ? app.getLocale() : null,
    },
    runtime: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      versions: {
        node: versions.node,
        electron: versions.electron,
        chrome: versions.chrome,
        v8: versions.v8,
        modules: versions.modules,
        napi: versions.napi,
      },
    },
    doctor: {
      platform: doctor.platform,
      copilotCliAvailable: doctor.copilotCli.ok,
      activeWindow: {
        ok: doctor.activeWindow.ok,
        provider: doctor.activeWindow.provider,
      },
      browserUrl: doctor.browserUrl,
      activeSources: doctor.activeSources.map(({ key, tier, supported }) => ({
        key,
        tier,
        supported,
      })),
    },
  };
}

/**
 * Stream a metadata-only support archive. Session files are deliberately never
 * enumerated: a blacklist is too fragile for recordings, screenshots, narration,
 * clipboard/terminal events, provider configuration, or future capture formats.
 */
export function writeDebugBundle(
  sessionId: string,
  destZipPath: string,
  debugInfo: unknown,
): Promise<void> {
  void sessionDir(sessionId); // traversal validation only
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    const output = createWriteStream(destZipPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    output.on("close", () => done());
    output.on("error", (error) => done(error));
    archive.on("error", (error) => done(error));
    archive.on("warning", (error: NodeJS.ErrnoException) => done(error));
    archive.pipe(output);
    archive.append(JSON.stringify(sanitizeDebugInfo(sessionId, debugInfo), null, 2), {
      name: "debug-info.json",
    });
    archive.append(
      JSON.stringify(
        {
          version: 1,
          captureIncluded: false,
          credentialsIncluded: false,
          providerConfigurationIncluded: false,
        },
        null,
        2,
      ),
      { name: "bundle-manifest.json" },
    );
    void archive.finalize();
  });
}
