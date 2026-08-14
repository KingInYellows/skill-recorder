import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

/**
 * Resolve the path to the bundled Copilot CLI binary. The SDK's own resolution
 * (`getBundledCliPath`) uses `import.meta.resolve` relative to its bundle location,
 * which fails when the SDK is externalized by Vite (the bundle lives in dist-electron/
 * but node_modules is a sibling). We resolve it ourselves via createRequire anchored
 * to *this* file's pre-bundle location, which correctly finds node_modules.
 */
export function resolveCopilotCliPath(): string | undefined {
  const platform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch;
  const packageName = `@github/copilot-${platform}-${arch}`;
  try {
    const resolved = require.resolve(packageName);
    if (existsSync(resolved)) return resolved;
  } catch {}
  try {
    const pkgDir = path.dirname(require.resolve(`${packageName}/package.json`));
    const binName = process.platform === "win32" ? "copilot.exe" : "copilot";
    const binPath = path.join(pkgDir, binName);
    if (existsSync(binPath)) return binPath;
  } catch {}
  return undefined;
}
