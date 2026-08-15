# Security triage

This document records the static triage of Microsoft Skill Recorder's open High and
Medium findings, the grouped hardening backlog, and the additional security categories
required by the provider-runtime work.

## Review scope and evidence

- Live review date: **2026-08-14**
- Repository reviewed: `microsoft/skill-recorder`
- Baseline and live Microsoft `main`: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- Baseline release: `v0.5.0`
- GitHub source: authenticated, read-only REST/`gh` review of open issues and related
  pull requests
- Code source: static inspection of the exact baseline commit above
- Dynamic validation: **not performed as part of the baseline issue triage**. Feature-branch
  deterministic tests and the separate dated Codex CLI smoke below are implementation evidence,
  not proof that Microsoft upstream, native ChatGPT desktop, or a future Codex runtime adapter is
  production-ready.

The live REST query returned open issues #8, #10, #12-#17, and #35 as explicitly
High/Medium in their title or body, plus grouped hardening backlog #11. An open issue is
not treated as proof that its condition remains present, and an open pull request is not
treated as a merged fix.

`SECURITY.md` contains Microsoft's general reporting instructions but no repository-specific
threat model. Boundary decisions below therefore use the code plus the provider work's
explicit boundaries: renderer to Electron main, session files to parsers, workflows to
model output, model to custom tools, main process to provider endpoint, and human-approved
plans to generated artifacts.

Classification terms:

- **Applicable**: the reported condition is present at the reviewed baseline.
- **Already Fixed**: the baseline contains static evidence that defeats the reported
  condition.
- **Superseded**: a supported replacement architecture makes the reported path obsolete.
- **Not Reproduced**: the condition could not be established from the reviewed static
  evidence.

No item is classified `Superseded` merely because a newer default path exists; compatibility
paths remain in scope when the application still ships and invokes them.

## Readiness conclusion

The upstream baseline contains one unresolved applicable High issue (#8), seven unresolved
applicable Medium issues (#10 and #12-#17), and lower-severity findings that become direct
provider data or capability-boundary defects. The feature branch remediates #8, #12-#15,
and #17 plus backlog items L1-L3 and L6. Issue #10 and #16/L5 remain applicable Medium
blockers, and L7 remains an unresolved release supply-chain disposition. The result is
therefore **DEVELOPMENT PREVIEW**, not a Release Candidate or Production Ready.

The deterministic Agent Skill placement boundary described below does not resolve #10 or #16/L5.
The Codex runtime adapter is also separately deferred after a negative read-containment result;
this does not prevent local package export, but it does prevent treating Codex as an authorized
Skill Recorder provider runtime.

The provider-runtime PR must fix direct trust-boundary overlaps before enabling a remote
custom provider. Indirect Medium reliability findings may be deferred only with an explicit
owner and follow-up; any such deferral keeps the fork at **DEVELOPMENT PREVIEW**.

## Feature-branch remediation status

This table records implementation status separately from the baseline evidence below. A
status of `Fixed in branch` is conditional on the final deterministic suite continuing to
pass; it is not a claim that Microsoft upstream has merged the fix.

| Finding | Branch status | Implementation | Deterministic evidence |
| --- | --- | --- | --- |
| #8 / L1 | **Fixed in branch** | `common/skill.ts`; `electron/skillbuilder/builder.ts` | `common/skill-security.test.ts`; `electron/provider-workflows.integration.test.ts` |
| #10 | **Applicable, deferred blocker** | No streaming decoder or lower fail-fast bound in this branch | Existing decoder evidence below; manual follow-up required |
| #12 | **Fixed in branch** | `common/analysis.ts`; `electron/describer/describer.ts` | `electron/describer/edit-validation.test.ts`; workflow integration test |
| #13 | **Fixed in branch** | Per-session post-processing state plus the shared lease in `electron/session-operation-gate.ts`; deletion gate in `electron/ipc.ts` | `electron/recorder/controller.test.ts`; `electron/session-operation-gate.test.ts` |
| #14 / L6 | **Fixed in branch** | Timeout, force-kill policy, and partial-output cleanup in `electron/frames/extractor.ts` | `electron/frames/extractor.test.ts` |
| #15 | **Fixed in branch** | Rejection-safe stop finalization in `electron/audio/capture-preload.cjs` | `electron/audio/capture-preload.test.ts` |
| #16 / L5 | **Applicable, deferred blocker** | No immutable Whisper revision/hash manifest in this branch | Existing cache-readiness evidence below; follow-up required |
| #17 | **Fixed in branch** | Canonical root containment in `electron/automationbuilder/builder.ts` | `electron/automationbuilder/export-path.test.ts`; workflow integration test |
| L2 | **Fixed in branch** | Strict captured-source and retained-frame filenames plus real-path containment in `electron/frames/extractor.ts`; guarded provider reads in `electron/describer/tools.ts` | `electron/frames/extractor.test.ts`; Describer provider tests |
| L3 | **Fixed in branch** | Directory name remains canonical and metadata mismatches are rejected in `electron/sessions.ts` | `electron/sessions.test.ts` |
| L4 | **Preserved** | Existing explicit narration-failure warning remains provider-neutral | Existing narration gate tests |
| L7 | **Deferred release blocker** | No new personal namespace is introduced, but immutable source-archive validation is not added | Packaging/source review remains required before release |
| Debug bundle boundary | **Fixed in branch** | Metadata-only allowlist in `electron/debug-bundle.ts` | `electron/debug-bundle.test.ts` with recognizable secret/capture canaries |
| Credential endpoint binding | **Fixed in branch** | Secure/environment keys are scoped to one canonical Chat Completions endpoint in `electron/provider-settings-store.ts` | Settings A-to-B non-forwarding tests |
| Invalid explicit startup configuration | **Fixed in branch** | `electron/main.ts` composes an unavailable runtime instead of Copilot fallback | Settings-store blocked-startup tests |
| Strict provider-bound scanning | **Fixed in branch** | Provider work requires a readable session, complete valid `events.jsonl`, readable required artifacts, and strict detectors before runtime creation | `electron/sensitive/scanner.test.ts`; `electron/sensitive/secrets.test.ts`; workflow integration tests |
| Skill/Automation persisted output containment | **Fixed in branch** | Canonical roots, v2 per-session Skill package manifests, real-path checks, and exact unchanged owned operations for Skill packages and `automation.json` | Both builder `export-path.test.ts` suites; workflow integration; reveal tests |
| Reviewed Skill package boundary | **Fixed in branch** | Exact-plan deterministic package, optional `agents/openai.yaml`, strict preview/apply package scans, main-owned one-use preview, native confirmation, and rollback-safe placement | `common/skill-security.test.ts`; `electron/skillbuilder/export-path.test.ts`; provider workflow and IPC tests |
| Codex CLI discovery/runtime containment | **Discovery passed; runtime adapter deferred** | 2026-08-14 explicit, implicit, and negative activation controls passed, but `read-only` allowed at least one random synthetic outside-repository sentinel read | `scripts/smoke-codex-skill.mjs`; no real session or repository path was supplied |
| Provider-switch disclosure race | **Fixed in branch** | `ProviderController` and every provider workflow share one operation gate, so a pre-send scan blocks switching and switching blocks new scans | `electron/provider-controller.test.ts`; `electron/session-operation-gate.test.ts` |
| Provider-settings renderer boundary | **Fixed in branch** | Main-process sender authorization permits only the live Library window; snapshots are sent only to that window | `electron/provider-settings-ipc.test.ts` |
| Provider/session IPC renderer boundary | **Fixed in branch** | Exact live-window authorization confines provider/full-session methods and progress to Library; Recorder receives only strict aggregate counts | `electron/library-ipc.test.ts`; `electron/artifact-reveal.test.ts` |
| Malformed provider-bound renderer inputs | **Fixed in branch** | Strict bounded schemas run before session leases, scans, or prompt construction; thrown workflow/diagnostic data is collapsed at IPC logs/results | `common/ipc-security.test.ts` |
| Third-party diagnostic sinks | **Fixed in branch** | Copilot SDK/CLI logging is disabled and exact forwarded stderr prefixes are filtered; Transformers/ONNX logging is disabled before narration work; macOS active-window parsing is repository-owned and static-error-only | Copilot runtime/filter tests; `electron/narration/whisper.test.ts`; `electron/recording-privacy.test.ts` |
| CI action and candidate-installer integrity | **Fixed in branch** | External actions use reviewed full SHAs; same-repository CI exercises the checked-out candidate SHA and allowlisted source repository | `scripts/compliance.test.mjs`; installer filesystem/canary tests |

## Agent Skill package boundary and Codex smoke disposition

The branch replaces the former direct single-file Skill export with a deterministic reviewed
package boundary:

- The exact human-edited plan is rendered locally with no post-approval provider call. Every
  package contains `SKILL.md`; Codex user/repository placements and portable Agent Skill exports
  also contain deterministic `agents/openai.yaml`. GitHub Copilot user placement omits that
  OpenAI-specific metadata. Capability and invocation metadata is compatibility information, not
  a runtime sandbox.
- A strict local secret scan covers every final package file during read-only preview and again
  over the exact cached bytes immediately before apply. Detection or detector failure occurs
  before a placement root, package, ownership manifest, or `skill.json` can be written and does
  not invoke the provider.
- Placement is explicit: GitHub Copilot user (`<home>/.copilot/skills`), Codex user
  (`<home>/.agents/skills`), Codex repository (`<repository>/.agents/skills`), or an existing
  user-selected local export folder. Repository/export selection uses a native main-process
  directory chooser.
- The main process retains the exact plan, bytes, resolved path, registry fingerprint, and
  ownership inspection behind an expiring one-use preview token. Apply accepts only session ID
  plus token. Its cancel-default native confirmation displays host/scope, canonical destination,
  per-file lengths and SHA-256 hashes, and compatibility/security warnings.
- `.skill-recorder-owner.json` is a strict version-2 ownership manifest binding the session,
  normalized slug, placement/host/scope, canonical-root hash, exact file manifest, and aggregate
  package fingerprint. V2 update, reveal, and removal require the exact unchanged prior
  direct-child tree. A separately validated legacy v1 Copilot artifact retains read-only reveal
  only and cannot authorize update/removal. Unowned portable-name collisions,
  missing/extra/modified files, malformed markers,
  symlink/junction chains, hard-linked package files, leading/trailing-whitespace destinations,
  lexical UNC/device and POSIX double-slash network paths, redirected roots, and unsafe repository
  roots fail closed. Mapped drives and mounted network filesystems are not reliably identifiable
  from their ordinary local-looking absolute paths and are not claimed to be blocked.
- Apply re-inspects after confirmation and uses a private same-filesystem workspace inside the
  selected allowed base. User/repository workspaces sit beside, never inside, the live skills root.
  Manual export uses a hidden wrapper inside the selected export root, with complete transaction
  packages nested beneath it rather than present as direct-child export packages. Owned updates
  and removals keep exact backup/quarantine bytes there until registry commit; rollback restores
  them, and finalize/rollback clean the workspace.

This design narrows but does not eliminate same-account filesystem TOCTOU. A second process with
the user's OS authority can try to race individual path checks and renames because the
implementation does not hold a stable directory handle/lock or cross a separate-principal
boundary. Exact hashes and re-inspection make many races fail closed; they are not a defense
against OS-account compromise.

On **2026-08-14**, the Codex CLI synthetic smoke passed explicit repository-skill activation,
implicit description-based activation, structured completion, and a negative near-match control.
The same smoke's containment probe observed at least one randomly generated sentinel outside the
working repository under `--sandbox read-only`. Only disposable synthetic paths and contents were
supplied; no real Skill Recorder session path, recording, or real repository path was exposed.
Accordingly, repository Skill discovery is positive compatibility evidence, but the Codex runtime
adapter remains deferred. This smoke is not live proof of native ChatGPT desktop discovery,
capability enforcement, privacy behavior, or production readiness.

## Open High and Medium issue triage

### #8 - Skill install can broaden `allowed-tools` beyond the human-approved plan

- GitHub: [microsoft/skill-recorder#8](https://github.com/microsoft/skill-recorder/issues/8)
- Reported severity: **High**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR**
- Provider overlap: **direct**

Baseline evidence (before this branch's remediation):

- `electron/skillbuilder/builder.ts:145-154` parses and retains the user's edited plan as
  authoritative input.
- `electron/skillbuilder/builder.ts:159-167` accepts the model's final submission.
- `electron/skillbuilder/builder.ts:175-184`, especially line 181, chooses every non-empty
  model-submitted `allowedTools` list without comparing it with the approved plan.
- `common/skill.ts:66-67` and `common/skill.ts:76-85` validate only `string[]`; they do not
  validate tool identifiers or enforce plan containment.
- `common/skill.ts:120-137` carries the selected list into the persisted artifact, and
  `common/skill.ts:148-159` renders it into `SKILL.md`.
- The provider session's runtime allowlist at `electron/skillbuilder/builder.ts:233-243`
  constrains tools available while building. It is a separate control and does not constrain
  the capabilities granted to the generated Skill.

Boundary assessment: untrusted model output crosses the workflow-to-model boundary and is
written as a capability grant after human review. Adding another provider increases the set
of models that can produce the untrusted submission; it does not create the defect.

Required remediation:

1. Normalize, validate, and deduplicate approved and submitted tool identifiers.
2. Reject a finalization turn containing any capability not provably within the approved
   plan; never persist the unauthorized request.
3. Define safe semantics for tool patterns. Exact membership is fail-closed but rejects
   semantic narrowing; pattern subsumption is acceptable only if its grammar and proof are
   complete and deterministic.
4. Handle an approved empty set explicitly. Do not reinterpret it as an unknown or default
   tool surface.
5. Quote the final YAML scalars and surface rejected additions to the user without logging
   raw untrusted strings.
6. Add pure unit tests and an end-to-end builder test covering unauthorized shell/network
   tools, approved subsets, duplicates, unknown tools, empty lists, an empty approved plan,
   and YAML metacharacters.

Implemented remediation: `common/skill.ts` validates, normalizes, and YAML-safely renders
reviewed tool identifiers. The post-review model finalization turn and `submit_skill` tool were
removed entirely: final `SKILL.md` content is rendered locally from the exact human-edited plan,
including its ordered steps, declared values, and exact reviewed `allowedTools`. Pure and workflow
integration tests cover empty approvals, invalid/duplicate values, undeclared value tokens,
deterministic zero-final-call output, malicious provider prose isolation, and YAML-safe output.
The reviewed package is additionally strict-scanned before preview and apply, then bound to the
main-owned native-confirmation and v2 hash-manifest transaction described above.

Open PR [#40](https://github.com/microsoft/skill-recorder/pull/40) is not baseline evidence:
it remains open and review-required, is based on an older main, does not cover the builder
wiring or YAML emission, and treats an approved empty list as the runtime's unspecified
default set. It may be reviewed as reference material but must not be adopted unmodified.

Readiness impact: fixed in this branch; no remaining blocker from #8/L1.

### #10 - Audio decode allocates the whole file in memory

- GitHub: [microsoft/skill-recorder#10](https://github.com/microsoft/skill-recorder/issues/10)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **DEFER ONLY AS AN EXPLICIT DEVELOPMENT PREVIEW BLOCKER**
- Provider overlap: indirect

Evidence:

- `electron/audio/decode.ts:8-10` permits up to 256 million decoded samples.
- `electron/audio/decode.ts:49-69` allocates one final `Float32Array` at the advertised
  length and accumulates all chunks into it.
- `electron/audio/capture-preload.cjs:224-255` first reads the entire encoded file, copies
  its backing data, decodes the entire audio buffer, and retains every channel array.
- `electron/audio/capture-preload.cjs:259-273` chunks only the IPC transfer/downmix loop;
  it does not make input decode or the returned main-process array streaming.

Boundary assessment: this is a local availability/reliability defect driven by a long or
malformed narration recording. All providers consume the resulting transcript, but the
provider adapter need not modify the audio decoder.

Recommended remediation: use a bounded streaming decode/downmix pipeline, or adopt a much
lower fail-fast duration/size limit with clear UI. Tests must prove an over-limit input is
rejected before a large allocation and a short signal is reassembled correctly.

Readiness impact: if unresolved, record it as a Medium blocker and retain DEVELOPMENT PREVIEW.

### #12 - Analysis edits are persisted without validating the payload shape

- GitHub: [microsoft/skill-recorder#12](https://github.com/microsoft/skill-recorder/issues/12)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR**
- Provider overlap: **direct**

Evidence:

- A suitable step schema exists at `common/analysis.ts:16-35`.
- `electron/ipc.ts:294-301` validates only `sessionId` and forwards renderer-controlled
  `title`, `intent`, and `steps`.
- `electron/describer/describer.ts:136-148` trims strings but assigns `steps` directly and
  persists the patched object without parsing it.
- `electron/describer/describer.ts:362-368` serializes the object without a schema gate.

Boundary assessment: renderer-controlled data crosses into Electron main and durable session
state. The provider-neutral Describer refactor modifies the same workflow and persistence
boundary.

Required remediation: define a strict edit schema, construct the complete next Analysis,
parse it with `AnalysisSchema` before any write, and fail closed. Tests must show malformed
title, intent, and step shapes leave both `analysis.json` and `analysis.md` unchanged while
valid partial edits continue to work.

Implemented remediation: the IPC boundary and Describer validate the complete next Analysis
before persistence; deterministic edit-validation tests prove rejected edits leave both files
unchanged.

Readiness impact: fixed in this branch; no remaining blocker from #12.

### #13 - `deleteSession` can race in-flight background post-processing

- GitHub: [microsoft/skill-recorder#13](https://github.com/microsoft/skill-recorder/issues/13)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR**
- Provider overlap: **direct lifecycle overlap**

Evidence:

- `electron/recorder/controller.ts:111` tracks an unkeyed set of processing promises.
- `electron/recorder/controller.ts:276-278` can wait for all work only; callers cannot ask
  whether one session is processing.
- `electron/recorder/controller.ts:603-623` starts and removes background work without
  exposing per-session state.
- `electron/ipc.ts:317-341` guards recording, analysis, narration, Skill building, and
  Automation building, but not recorder post-processing.
- `electron/pipeline.ts:98-104` reads and writes frames, `bundle.json`, and
  `description.md` after Stop has returned.

Boundary assessment: deletion crosses the renderer-to-main boundary while session-owned
background tasks retain write authority. Provider sessions add more per-session state that
must be disposed consistently and make a partial lifecycle fix riskier.

Required remediation: track post-processing by validated session ID and make deletion
refuse, await, or cancel that exact task before removing the directory. The deterministic
test must hold a fake task open, prove delete cannot remove the directory, release the task,
then prove deletion succeeds and no later write lands.

Implemented remediation: post-processing is tracked per validated session and the shared
operation gate excludes deletion from provider/mutation work on that session. Controller and
gate tests hold leases open and prove both race directions fail closed.

Readiness impact: fixed in this branch for every operation that reads or mutates session
content.

### #14 - Frame-extraction ffmpeg calls have no timeout

- GitHub: [microsoft/skill-recorder#14](https://github.com/microsoft/skill-recorder/issues/14)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR WITH #11/L6**
- Provider overlap: **direct vision-path overlap**

Evidence:

- `electron/frames/extractor.ts:330-362` executes the legacy window extraction with only
  `maxBuffer`; no timeout or kill signal is supplied.
- `electron/frames/extractor.ts:385-410` does the same for a single legacy frame.
- The path is limited to recordings that lack captured source frames, but it remains a
  shipped compatibility path. Existing saved recordings are an explicit regression surface.

Boundary assessment: the custom provider's frame tool can invoke extraction during a model
turn. A model-run deadline does not prove the child process was killed, so a hung ffmpeg can
outlive cancellation and wedge post-processing.

Required remediation: add a bounded timeout and kill signal to both calls and remove every
partial output on timeout or failure. Use a fake hanging executable for deterministic tests;
do not require system ffmpeg.

Implemented remediation: legacy extraction has a hard timeout, force-kill policy, and cleanup
of every partial output; deterministic tests do not require system ffmpeg.

Readiness impact: fixed in this branch; no remaining blocker from #14/L6.

### #15 - Audio capture preload `onstop` has no rejection handler

- GitHub: [microsoft/skill-recorder#15](https://github.com/microsoft/skill-recorder/issues/15)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR; retain DEVELOPMENT PREVIEW for #10 and #16/L5**
- Provider overlap: indirect

Evidence:

- `electron/audio/capture-preload.cjs:119-126` appends asynchronous Blob conversion and IPC
  work to `sendChain`; Blob conversion can reject.
- `electron/audio/capture-preload.cjs:137-143` calls `sendChain.then(...)` with no rejection
  handler.
- `electron/audio/capture-preload.cjs:145-148` handles `MediaRecorder` errors, not rejection
  of the separate promise chain.

Boundary assessment: local capture reliability precedes the provider boundary. Its impact is
silent narration loss and an unhandled rejection rather than provider tool authority.

Implemented remediation: the queued send chain now terminates with a rejection handler that
reports `audio:error`, cleans up, and completes the stop handshake. The deterministic preload
test forces Blob conversion failure and proves both error and stopped signals are emitted
without an unhandled rejection.

Readiness impact: fixed in this branch; #10 and #16/L5 still keep the result at DEVELOPMENT
PREVIEW.

### #16 - Whisper cache readiness is existence-only

- GitHub: [microsoft/skill-recorder#16](https://github.com/microsoft/skill-recorder/issues/16)
- Reported severity: **Medium**
- Classification: **Applicable (partially mitigated)**
- Confidence: high
- Decision: **DEFER ONLY AS AN EXPLICIT DEVELOPMENT PREVIEW BLOCKER; fix with #11/L5**
- Provider overlap: indirect

Evidence:

- `electron/narration/whisper.ts:12-20` enumerates the expected filenames, improving on a
  directory-only check.
- `electron/narration/whisper.ts:81-86` checks only whether those paths exist; zero-length,
  truncated, or wrong-content files still pass.
- `electron/narration/whisper.ts:103-118` loads the moving model ID without an immutable
  revision or reviewed content manifest.

Boundary assessment: the local model supply/cache boundary precedes the provider endpoint.
It can omit or corrupt narration evidence later sent for analysis, but provider adapter code
does not need to modify Whisper.

Recommended remediation: pin an immutable revision and verify reviewed hashes or a complete
size/hash manifest before reporting ready. A partial-cache test must return not-ready and
trigger safe recovery.

Readiness impact: unresolved Medium means DEVELOPMENT PREVIEW.

### #17 - Automation re-export lacks target-root containment

- GitHub: [microsoft/skill-recorder#17](https://github.com/microsoft/skill-recorder/issues/17)
- Reported severity: **Medium**
- Classification: **Applicable**
- Confidence: high
- Decision: **FIXED IN THIS PR**
- Provider overlap: **direct**

Evidence:

- `common/automation.ts:151-172` accepts any string as persisted `exportedPath`.
- `electron/automationbuilder/builder.ts:215-230` derives a directory from that persisted
  path, creates it, and writes `automation.json` without checking `automationsRoot()`.
- The sibling Skill path performs the missing reuse decision at
  `electron/skillbuilder/builder.ts:273-292`.

Boundary assessment: tampered session data crosses the session-file parser boundary into a
filesystem write. Provider-neutral Automation planning and deterministic export modify this
exact component.

Required remediation: resolve and validate reuse beneath the Automation root, fall back to a
fresh in-root directory, and consider symlink/reparse-point behavior rather than relying only
on lexical `path.relative`. Tests must prove an outside persisted path cannot receive a write
and a valid in-root prior path is still reused.

Implemented remediation: Automation exports are canonically contained beneath the configured
root; reused targets must be real regular files, and symlink/junction redirection is rejected.

Open PR [#33](https://github.com/microsoft/skill-recorder/pull/33) remains unmerged and
review-required. Its lexical reuse guard is useful reference material, not proof that the
baseline is fixed.

Readiness impact: fixed in this branch; no remaining blocker from #17.

### #35 - Sharp 0.35/libvips compliance update

- GitHub: [microsoft/skill-recorder#35](https://github.com/microsoft/skill-recorder/issues/35)
- Reported severity: **High dependency advisory**
- Classification: **Already Fixed; issue state is stale**
- Confidence: high for the issue's stated code condition; alert-state proof gap noted below
- Decision: **PRESERVE THE FIX; no new remediation in this PR**
- Provider overlap: direct dependency use, but no remaining reported vulnerable version

Evidence:

- `package.json:42-55` selects `sharp ^0.35.3`.
- `package.json:76-81` forces the transitive Sharp copy to the reviewed direct version.
- `third_party/compliance-policy.json:31-34` pins Sharp `0.35.3` and libvips `1.3.2`.
- `electron/frames/extractor.ts:21-27` uses the corrected callable CommonJS export type.
- `electron/frames/extractor.test.ts:174-188` guards the `.extract().jpeg()` pipeline.
- Upstream PR [#36](https://github.com/microsoft/skill-recorder/pull/36) merged as
  `44d98729fa877cd098a443f47ea88d3b0abb7128` with successful platform checks before this
  baseline.

Boundary assessment: Sharp processes captured frames and redaction inputs, so provider vision
work must preserve the reviewed version, packaging exclusions, and compliance policy.

Proof gap: the authenticated account cannot list Microsoft's Dependabot alerts (`403`), so
the alert's current UI state was not independently verified. The repository condition and
every remediation item stated in #35 are present in the baseline.

Readiness impact: no blocker from the condition reported in #35.

## Grouped hardening backlog #11

GitHub: [microsoft/skill-recorder#11](https://github.com/microsoft/skill-recorder/issues/11)

### L1 - `allowed-tools` YAML scalars are emitted unescaped

- Classification: **Applicable**
- Decision: **FIXED IN THIS PR with #8**
- Provider overlap: **direct model-output to generated-artifact boundary**
- Evidence: `common/skill.ts:152-155` trims strings and interpolates each value as a raw
  YAML list item.
- Required fix: validate identifier grammar and emit a quoted YAML scalar. Tests must parse
  frontmatter containing colons, hashes, quotes, brackets, leading punctuation, and attempted
  newline/document injection.
- Implemented: identifier validation plus deterministic YAML-safe emission and adversarial
  parsing tests in `common/skill-security.test.ts`.

### L2 - Retained-frame manifest paths lack containment

- Classification: **Applicable**
- Decision: **FIXED IN THIS PR before remote-provider use**
- Provider overlap: **direct session-file to provider-data boundary**
- Evidence: captured-source manifests use the safe resolver at
  `electron/frames/extractor.ts:466-529`, but retained `frames.json` records are checked only
  for field shape at `electron/frames/extractor.ts:505-554`. The Describer joins the
  attacker-influenced filename and reads/sends the bytes at
  `electron/describer/tools.ts:285-307`.
- Required fix: reject absolute, parent, mixed-separator, alternate-drive, symlink, and
  reparse-point escapes before reads/redaction; only supported image MIME types may cross the
  provider boundary. Add positive and negative tests.
- Implemented: captured-source and retained-frame reads use canonical containment, supported
  MIME checks, and symlink/junction defenses covered by extractor and Describer provider tests.

### L3 - Session ID is sourced from `session.json`, not the validated directory name

- Classification: **Applicable**
- Decision: **FIXED IN THIS PR**
- Provider overlap: **direct session routing/context boundary**
- Evidence: directory entries are validated at `electron/sessions.ts:186-201` using
  `electron/recorder/session-store.ts:27-40`, but `electron/sessions.ts:115-158` returns
  `meta.id` as the renderer-visible identifier.
- Required fix: use the validated directory name as canonical ID and reject or warn on a
  metadata mismatch. Test selection, analysis, export, and deletion routing.
- Implemented: directory names remain canonical and mismatched metadata is rejected, with
  deterministic session-routing tests.

### L4 - Analysis silently proceeds after transcription failure

- Classification: **Already Fixed**
- Decision: **PRESERVE AND GENERALIZE FOR BOTH PROVIDERS**
- Provider overlap: direct analysis UX, condition defeated
- Evidence: `electron/narration/manager.ts:173-197` returns/logs the failure and stores status;
  `electron/narration/manager.ts:330-335` records the session-specific error;
  `src/Library.tsx:677-681` tells the user the analysis omitted narration and that retry is
  available.
- Readiness impact: none if the warning remains provider-neutral and tested.

### L5 - Whisper model is not revision-pinned or hash-verified

- Classification: **Applicable**
- Decision: **DEFER ONLY WITH #16 AS A DEVELOPMENT PREVIEW BLOCKER**
- Provider overlap: indirect narration supply-chain boundary
- Evidence: `electron/narration/whisper.ts:9` names the model without a revision;
  `electron/narration/whisper.ts:81-86` checks existence only; and
  `electron/narration/whisper.ts:103-118` supplies neither revision nor reviewed hashes.

### L6 - Partial ffmpeg outputs remain after failure

- Classification: **Applicable**
- Decision: **FIXED IN THIS PR with #14**
- Provider overlap: **direct vision-path overlap**
- Evidence: failure branches at `electron/frames/extractor.ts:344-363` and
  `electron/frames/extractor.ts:395-410` return without unlinking the output names.
- Required fix: deterministic cleanup in `catch`/`finally`, covering every numbered window
  output and the single-frame target.
- Implemented: timeout/failure cleanup covers both legacy paths in
  `electron/frames/extractor.test.ts`.

### L7 - Personal namespace and unpinned source archive

- Classification: **Applicable, partially fixed**
- Decision: **DEFER WITH AN EXPLICIT SUPPLY-CHAIN/RELEASE DISPOSITION**
- Provider overlap: no direct runtime boundary; relevant to fork provenance and release
- Evidence defeating the namespace half: `package.json:6` and `README.md:48-71` point to
  Microsoft, not the former personal namespace.
- Remaining evidence: `install.ps1:699-709` and `install.sh:282-294` fetch an exact commit
  archive but supply no independently distributed expected archive hash for the first
  download. Directory-name and ZIP/tar validation are not content authentication.
- Required follow-up: define how a KingInYellows release distributes and verifies the source
  archive digest. Never copy installer/source URLs from the external reference fork.

## Required eleven-category status

The provider work explicitly requires a status for the following eleven categories. Static
absence of an open GitHub issue does not remove a stated requirement.

| Category | Status at baseline | Source | Current-PR decision | Readiness impact |
| --- | --- | --- | --- | --- |
| Analysis edit payload validation | **Applicable** | #12; `electron/ipc.ts:294-301`, `electron/describer/describer.ts:136-148` | **Fixed in branch** | No remaining blocker from #12 |
| Automation export containment | **Applicable** | #17; `electron/automationbuilder/builder.ts:215-230` | **Fixed in branch** | No remaining blocker from #17 |
| Frame-manifest path traversal | **Applicable** | #11/L2; `electron/frames/extractor.ts:505-554`, `electron/describer/tools.ts:285-307` | **Fixed in branch** | No remaining blocker from L2 |
| Session deletion racing post-processing | **Applicable** | #13; `electron/recorder/controller.ts:603-623`, `electron/ipc.ts:317-341` | **Fixed in branch** | Provider/mutation work now holds a session lease |
| ffmpeg timeout and partial cleanup | **Applicable** | #14 + #11/L6; `electron/frames/extractor.ts:330-410` | **Fixed in branch** | No remaining blocker from #14/L6 |
| Audio-stop unhandled rejection | **Applicable at baseline; fixed in branch** | #15; `electron/audio/capture-preload.cjs:119-143` | **Fixed and deterministically tested** | No remaining blocker from #15 |
| Whisper completeness and pinning | **Applicable** | #16 + #11/L5; `electron/narration/whisper.ts:9-20,81-86,103-118` | **Explicitly deferred** | Unresolved Medium keeps DEVELOPMENT PREVIEW |
| Long-recording memory bounds | **Applicable** | #10; `electron/audio/decode.ts:8-69`, `electron/audio/capture-preload.cjs:224-273` | **Explicitly deferred** | Unresolved Medium keeps DEVELOPMENT PREVIEW |
| Debug-bundle contents | **Applicable** | Goal-specific; `electron/debug-bundle.ts:57-96`, `electron/debug-bundle.test.ts:12-45` | **Fixed in branch** | Diagnostic bundle is metadata-only |
| Session-ID trust | **Applicable** | #11/L3; `electron/sessions.ts:115-201` | **Fixed in branch** | No remaining blocker from L3 |
| YAML/frontmatter escaping | **Applicable** | #11/L1; `common/skill.ts:148-159` | **Fixed in branch** | No remaining blocker from L1 |

### Debug-bundle finding required by the provider work

There is no matching open High/Medium Microsoft issue in the reviewed live set. The
following baseline condition conflicted directly with the provider security requirements:

- `electron/debug-bundle.ts:57-65` documents that video, frames, audio, analysis, and other
  private session data are included verbatim.
- `electron/debug-bundle.ts:94-96` archives the entire session directory.
- `electron/debug-bundle.test.ts:12-45` positively asserts that nested frame content is in
  the ZIP.
- `src/Library.tsx:392-395` warns that the bundle includes screen video, screenshots, URLs,
  clipboard contents, narration, and transcript. Disclosure does not satisfy the new
  metadata-only invariant.

Classification: **Applicable**. Provider overlap is direct because provider configuration,
sanitized endpoint metadata, tool activity, and errors will join the diagnostic surface while
captured content and credentials must never do so.

Decision: **FIXED IN THIS PR**. The normal debug bundle now uses a metadata-only allowlist.
Recognizable API-key, authorization-header, captured-text, frame, audio, and endpoint canaries
prove that private session content does not enter the diagnostic ZIP. A full recording export,
if later added, remains a separately named and separately gated user-data feature.

The metadata-only generator does not enumerate or read the session directory, so it does not
need a session-content lease. It validates the session identifier, then writes only freshly
assembled runtime metadata to the user-selected destination.

## Remediation priority and release gates

Completed in this branch: #8/L1, #12, #13, #14/L6, #15, #17, L2, L3, the metadata-only
debug boundary, and the deterministic reviewed Skill package boundary. Strict provider scans,
strict final-package scans, shared provider-switch/workflow coordination, version-2 exact-package
Skill ownership, Automation ownership, exact-Library provider/session IPC, bounded provider-bound
renderer schemas, and static workflow/diagnostic IPC errors also have deterministic coverage.

Remaining release gates, in priority order:

1. Resolve #10 with bounded streaming decode/downmix or a demonstrably safe lower fail-fast
   limit before moving beyond DEVELOPMENT PREVIEW.
2. Resolve #16/L5 with immutable Whisper revision/hash evidence before moving beyond
   DEVELOPMENT PREVIEW.
3. Keep the Codex runtime adapter disabled until a stronger isolation design prevents or
   explicitly contains access to Skill Recorder sessions and unrelated repositories; repeat the
   synthetic outside-repository negative probe as a gate.
4. Treat native ChatGPT desktop discovery as a manual verification gate until a dated live smoke
   proves it; Codex CLI discovery is not equivalent evidence.
5. Resolve #11/L7 before publishing source-install instructions or a release.
6. Preserve #35's reviewed Sharp/libvips and compliance state.

Completion of an implementation item requires deterministic tests that exercise the stated
boundary. A green compile, an LLM evaluation, an open upstream PR, or a passing narrow fixture
is not sufficient evidence by itself.
