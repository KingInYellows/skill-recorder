# Upstream Synchronization

Status: this is the required maintenance procedure for the fork. The initial clean-mirror anchors are **verified** in [provider-port-baseline.md](provider-port-baseline.md); a future sync is **untested** until its impact report, Graphite PR, and complete validation record exist.

This repository is an unofficial KingInYellows fork of Microsoft Skill Recorder. Microsoft does not publish or support this provider edition. The provider work selectively and materially adapts an external MIT-licensed reference; it does not merge that fork wholesale. Exact anchors and decisions are recorded in [reference-attribution.md](reference-attribution.md) and [reference-port-review.md](reference-port-review.md).

## Branch model

```text
upstream/main
    |
    v
main                         clean fast-forward mirror only
    |
    v
integration/provider         long-lived fork integration branch
    |
    v
sync/upstream-YYYY-MM-DD     one reviewed sync PR
```

- `main` contains no fork-only product commits and moves only by fast-forward to `upstream/main`.
- `integration/provider` is the PR target for the provider-enabled edition.
- Feature and sync branches are created from the integration line and submitted through Graphite.
- Never push to `upstream` or `reference`, force-push a shared/protected branch, automatically merge upstream, publish a release, or target clean `main` with fork functionality.

## 1. Preflight

Use a clean worktree. Preserve unrelated local changes in another worktree or finish them before syncing.

```powershell
git status --short --branch
git remote -v
git branch --show-current
git log -5 --oneline --decorate
gt --help
```

Expected remotes:

- `origin` -> `KingInYellows/skill-recorder`
- `upstream` -> `microsoft/skill-recorder`
- `reference` -> `Songhonglei/better-skill-recorder`

Stop if a URL differs unexpectedly, the worktree is dirty, a rebase/merge is in progress, or the local branches do not match this model.

## 2. Fetch and record immutable inputs

```powershell
git fetch upstream --prune --tags
git fetch origin --prune --tags
git rev-parse upstream/main
git rev-parse main
git rev-parse integration/provider
git log --oneline --decorate main..upstream/main
```

Record the timestamp, old and new upstream SHAs, release/tag information, and commit range before mutation. A branch name is not an immutable review anchor.

## 3. Fast-forward the clean mirror

```powershell
git switch main
git merge --ff-only upstream/main
git push origin main:main
```

If `--ff-only` fails, stop. Do not merge or reset around unexpected fork commits on `main`. Investigate and restore the clean-mirror invariant through a reviewed, non-destructive process.

## 4. Create a Graphite sync branch

Return to the integration branch, confirm it is current with `origin`, and create a dedicated branch. The repository requires Graphite for every PR.

```powershell
git switch integration/provider
git pull --ff-only origin integration/provider
gt create sync/upstream-YYYY-MM-DD -m "chore: sync Microsoft upstream YYYY-MM-DD"
```

`gt create` creates a commit; creating an empty sync branch before integrating upstream is acceptable. Confirm the stack with `gt log`.

Integrate the new upstream range on the sync branch. Prefer a merge when rewriting the long-lived integration history would disrupt open Graphite stacks:

```powershell
git merge --no-ff upstream/main
```

A rebase is permitted only for an unpublished/private sync branch after inspecting the Graphite stack and confirming no shared history will be rewritten. Resolve conflicts by preserving current upstream behavior first, then deliberately reapplying fork-only provider invariants. Never accept “ours” or “theirs” across a protected directory without file-level review.

## 5. Generate the impact report

Add a dated document under `docs/upstream-impact/` containing:

- old and new upstream SHAs and exact commit range;
- relevant release notes and tags;
- changed protected paths;
- Copilot SDK/API and authentication changes;
- runtime/session/tool contract implications;
- persisted/IPC/schema changes and migrations;
- prompt and workflow changes;
- dependency, lockfile, native-binary, installer, CI, license, and compliance changes;
- conflicts and their resolution rationale;
- provider-adapter behavior requiring retest;
- exact validation commands, exit codes, and key output; and
- remaining manual/platform gates and readiness classification.

Useful read-only comparisons include:

```powershell
git log --reverse --oneline <old-upstream-sha>..<new-upstream-sha>
git diff --stat <old-upstream-sha>..<new-upstream-sha>
git diff --name-status <old-upstream-sha>..<new-upstream-sha>
git range-diff <old-upstream-sha>...integration/provider <new-upstream-sha>...HEAD
```

## Protected paths

Any upstream change intersecting these paths requires explicit manual review and targeted tests:

- `electron/agent-runtime/**` and provider composition/controller code;
- `electron/describer/**`;
- `electron/skillbuilder/**`;
- `electron/automationbuilder/**`;
- `electron/ipc.ts`, `electron/preload.cjs`, `common/ipc.ts`, and renderer settings code;
- provider settings persistence and schemas;
- `electron/sensitive/**`, capture/frame/narration handling, and session deletion;
- logger and debug-bundle code;
- installer/build scripts and Electron packaging configuration;
- `package.json` and lockfiles;
- compliance scripts, license/notice files, and release workflows; and
- provider prompts, schemas, and deterministic test harnesses.

The reviewer must re-prove tool isolation, submission-only completion, `allowed-tools` containment, path containment, endpoint/redirect policy, credential non-disclosure, vision withholding, provider-switch atomicity, and cancellation/disposal behavior whenever the relevant code changes.

## 6. Validation matrix

Use the repository-required Node/npm versions and reviewed installation process. At minimum run and record:

```powershell
npm run check:lockfile
npm run typecheck
npm run typecheck:evals
npm test
npm run build
npm run compliance:licenses
npm run compliance:test
npm audit --omit=dev
git diff --check
```

If dependencies must be reinstalled, use the lockfile-preserving reviewed command documented in [provider-port-baseline.md](provider-port-baseline.md). Run the supported-host packaging command and the sanitized manual plan in [testing-custom-provider.md](testing-custom-provider.md). Audit findings are evidence, not permission for a broad unreviewed upgrade.

## 7. Submit through Graphite

Review the diff and stack before any push:

```powershell
git status --short --branch
git diff --check integration/provider...HEAD
gt log
gt submit --dry-run --draft --no-edit --target-trunk integration/provider
```

Then submit the reviewed branch as a draft PR:

```powershell
gt submit --draft --target-trunk integration/provider
```

The PR body must link the upstream impact report, identify both SHAs, summarize protected-path decisions, include exact test evidence, and state remaining manual/platform gates. Keep the PR draft; do not merge or publish a release without explicit approval.

## Conflict policy

- Prefer current Microsoft behavior when it does not weaken a documented fork invariant.
- Reimplement provider seams around upstream business changes rather than freezing old upstream code.
- Do not expose provider-native tools to resolve an integration difficulty.
- Do not silently change endpoint, credential, redaction, or human-review policy.
- Do not reuse a reference-fork patch without repeating provenance and security review against the new upstream base.
- Split unrelated dependency or UI work into separate Graphite branches/PRs.

## Rollback

Before merge, close the draft PR and delete only its reviewed sync branch through normal Graphite/GitHub controls; `main` remains the clean upstream mirror. After a merged sync regression, create a new Graphite revert PR into `integration/provider`. Do not reset or force-push shared branches.
