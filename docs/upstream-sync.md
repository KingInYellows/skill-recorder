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
- Agent Skill architecture/placement declarations, render-profile or package-schema changes, and host-discovery implications;
- ownership-marker, canonical-path, atomic replacement, update/reveal/removal, and rollback implications;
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
- `electron/skillbuilder/**`, especially `placement-target.ts` and `owned-skill-package.ts`;
- `electron/automationbuilder/**`;
- `common/architecture-registry.ts`, `common/skill.ts`, and their schema/security tests;
- `electron/architectures/**`, including the Agent Skill catalogue;
- `electron/ipc.ts`, `electron/preload.cjs`, `common/ipc.ts`, and renderer settings/Skill-placement code;
- `src/skill-placement.ts`, its tests, and the Library Skill preview/delivery UI;
- provider settings persistence and schemas;
- `electron/sensitive/**`, capture/frame/narration handling, and session deletion;
- logger and debug-bundle code;
- installer/build scripts and Electron packaging configuration;
- `package.json` and lockfiles;
- compliance scripts, license/notice files, and release workflows;
- provider prompts, schemas, and deterministic test harnesses; and
- `scripts/smoke-codex-skill.mjs` and documentation that classifies Codex CLI or ChatGPT desktop compatibility.

The reviewer must re-prove tool isolation, submission-only completion, supported `allowed-tools` containment, path containment, endpoint/redirect policy, credential non-disclosure, vision withholding, provider-switch atomicity, and cancellation/disposal behavior whenever the relevant code changes.

### Agent Skill placement/package re-proof

Never resolve a conflict in `common/skill.ts`, `common/architecture-registry.ts`, `electron/skillbuilder/placement-target.ts`, or `electron/skillbuilder/owned-skill-package.ts` with a directory-wide “ours” or “theirs” choice. Trace the complete flow from architecture placement declaration, placement-aware planning, reviewed-plan render profile, and strict package validation through read-only Preview, opaque-token main-process confirmation, final strict secret scan, atomic apply/registry commit, owned update/reveal/removal, and renderer presentation.

An intersecting change must re-prove all of these invariants:

- a supported placement identifier is selected before planning; provider output never supplies the destination path;
- the exact reviewed plan deterministically produces only the host-supported package (`SKILL.md` and optional deterministic `agents/openai.yaml`) plus the repository-owned marker at write time;
- profile validation rejects unsupported capabilities and foreign-host tool identifiers instead of silently dropping them;
- Preview remains read-only and reports the canonical target, operation, exact file hashes/bytes, compatibility, and warnings before the native main-process confirmation;
- no provider request occurs after approval, and the final strict package scan runs immediately before mutation;
- canonical allowed bases, direct-child targets, Git-root checks, Windows reserved names, and injected Windows/macOS/Linux roots remain fail closed;
- relative/traversal, lexical UNC/device and POSIX double-slash network syntax, symlink, junction/reparse, hardlink, directory-swap, portable case/Unicode collision, stale marker, unowned, and cross-session attacks cannot redirect or overwrite a package;
- staged new install and exact same-owner update roll back after the injected after-stage, after-backup, and after-install failures without temporary debris or writes outside the selected authority; live-placement package trees remain outside live skills roots; and
- Reveal and Remove accept only the exact unchanged owned delivery, with removal rollback preserving both package and registry consistency.

Use injected temporary home, export, and Git-repository roots and a no-op scanner only in tests that are not testing secret detection. Never use a live `$HOME/.agents/skills` or `%USERPROFILE%\.agents\skills` install as automated evidence.

Do not turn mapped-drive or mounted-network backing transport into a local-filesystem PASS: those paths may look like ordinary absolute paths, and the current portable checks do not reliably identify their remote backing store.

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

When any protected Agent Skill placement/package path changes, also record this focused run (or the current equivalent if filenames changed in the same reviewed sync):

```powershell
node --experimental-transform-types --no-warnings --import ./evals/register.mjs --test common/architecture-registry.test.ts common/ipc-security.test.ts common/skill-security.test.ts electron/architectures/catalogue-registry.test.ts electron/provider-workflows.integration.test.ts electron/library-ipc.test.ts electron/artifact-reveal.test.ts electron/builders/provider-text-redaction.test.ts electron/skillbuilder/export-path.test.ts electron/skillbuilder/placement.test.ts electron/skillbuilder/placement-target.test.ts src/skill-placement.test.ts
```

If the sync can affect Agent Skill schema, rendering, description/trigger behavior, `agents/openai.yaml`, placement, or discovery, rerun the authenticated synthetic Codex check when an existing login is available:

```powershell
npm run smoke:codex-skill
```

Keep artifact consumption and runtime isolation as separate results. The 2026-08-14 Codex CLI 0.147.0 baseline passed explicit invocation, implicit-description activation, negative near-match, and structured completion, but a random synthetic sentinel outside the repository working root was readable under `--sandbox read-only`. That is a runtime-adapter isolation **FAIL/defer** and makes the smoke exit `2`; it does not erase the four artifact-consumption passes. An upstream sync must not reclassify Codex as an acceptable Skill Recorder `AgentRuntime` until exact filesystem read isolation is independently proved.

Native ChatGPT desktop remains an exact manual gate. If an upstream change affects its package or placement boundary, repeat the approved synthetic user-install/sidebar/explicit-`@`/reveal/removal/cleanup steps in [testing-custom-provider.md](testing-custom-provider.md), recording whether a restart is required. Until that live check is completed, preserve **expected/manual gate** rather than “verified.”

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
