# Provider Port Baseline

Recorded at `2026-08-14T10:42:54.219-05:00` (`2026-08-14T15:42:54.219Z`) on Windows x64.

## Source anchors

- Microsoft upstream: `https://github.com/microsoft/skill-recorder`
- Upstream branch: `upstream/main`
- Upstream SHA: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- Release: `v0.5.0` (published 2026-08-12)
- Fork clean mirror at baseline: `origin/main` at the same SHA
- Pinned reference SHA: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Reference branch head at the start of the port: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Pinned-reference merge base: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`

The pinned reference and moving reference head were fetched and resolved separately. They happened to match at the start of this run; this record does not treat the branch name as an immutable substitute for the pinned SHA.

## Toolchain

`package.json` requires Node `>=24.19.0 <25` and npm `>=11.17.0`. The interactive shell initially exposed Node 24.12.0 and npm 11.9.0, so baseline validation used the bundled Node 24.19.0 runtime and an isolated temporary npm 11.17.0 installation. No global runtime or repository lockfile was changed.

## Clean-baseline results

| Command | Exit | Result | Key evidence |
| --- | ---: | --- | --- |
| `npm run check:lockfile` | 0 | PASS | Registry URLs and install scripts portable and reviewed. |
| `npm ci --ignore-scripts=false --dangerously-allow-all-scripts=false --strict-allow-scripts` | 0 | PASS | 508 packages installed; npm reported three high-severity advisories including development dependencies. |
| `npm run electron:install-reviewed` | 0 | PASS | Reviewed Electron 43.1.1 installed for win32-x64. |
| `npm run typecheck` | 0 | PASS | TypeScript completed without diagnostics. |
| `npm run typecheck:evals` | 0 | PASS | Eval TypeScript completed without diagnostics. |
| `npm test` | 0 | PASS | 158 tests passed; 0 failed, skipped, or cancelled. |
| `npm run build` | 0 | PASS | Renderer and Electron Vite builds completed; catalogue bundle boundary verified. |
| `npm run compliance:licenses` | 0 | PASS | 281 package licenses prepared. |
| `npm run compliance:test` | 0 | PASS | 33 tests passed; 0 failed. |
| `git diff --check` | 0 | PASS | No whitespace errors. |
| `npm audit --omit=dev` | 1 | FAIL (pre-existing) | Two high advisories: `fast-uri` GHSA-7p8r-x3mc-p8w7 and `js-yaml` GHSA-5p4m-2wfm-xmqj. |

The baseline working tree was clean after all commands. Generated and dependency directories are ignored by Git.

## Baseline interpretation

The provider port must not claim to introduce the two production-dependency advisories above. They remain security evidence requiring explicit disposition; this work will not run a broad `npm audit fix` merely to make the report green. Any later typecheck, test, build, compliance, or working-tree failure is a provider-port regression unless re-proven otherwise.
