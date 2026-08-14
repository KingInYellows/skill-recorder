import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { ActiveWindowResult } from "./window-info";

const require = createRequire(import.meta.url);
const MAX_HELPER_OUTPUT_BYTES = 1024 * 1024;

export interface MacActiveWindowOptions {
  accessibilityPermission: boolean;
  screenRecordingPermission: boolean;
}

export type MacActiveWindowExecutor = (
  binary: string,
  args: readonly string[],
) => Promise<string>;

/**
 * Resolve the binary from get-windows' published layout without importing its
 * macOS adapter. get-windows 9.3.0 logs JSON parse exceptions (which can contain
 * captured titles and URLs), so parsing remains inside this no-content boundary.
 * Re-audit this layout and upstream error behavior when upgrading the package.
 */
export function resolveGetWindowsMacBinary(): string {
  const packageEntry = require.resolve("get-windows");
  const packaged = path.join(path.dirname(packageEntry), "main");
  const unpacked = packaged.replace(
    `${path.sep}app.asar${path.sep}`,
    `${path.sep}app.asar.unpacked${path.sep}`,
  );
  return unpacked !== packaged && existsSync(unpacked) ? unpacked : packaged;
}

function argumentsFor(options: MacActiveWindowOptions): string[] {
  const args: string[] = [];
  if (!options.accessibilityPermission) {
    args.push("--no-accessibility-permission");
  }
  if (!options.screenRecordingPermission) {
    args.push("--no-screen-recording-permission");
  }
  return args;
}

function executeMacActiveWindowBinary(
  binary: string,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      [...args],
      { encoding: "utf8", maxBuffer: MAX_HELPER_OUTPUT_BYTES },
      (error, stdout) => {
        if (error) {
          reject(new Error("The active-window helper could not be run."));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseResult(stdout: string): ActiveWindowResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("The active-window helper returned invalid data.");
  }
  if (parsed === null) return undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The active-window helper returned invalid data.");
  }
  return parsed as ActiveWindowResult;
}

export async function readMacosActiveWindow(
  options: MacActiveWindowOptions,
  execute: MacActiveWindowExecutor = executeMacActiveWindowBinary,
  binary = resolveGetWindowsMacBinary(),
): Promise<ActiveWindowResult | undefined> {
  const stdout = await execute(binary, argumentsFor(options));
  return parseResult(stdout);
}
