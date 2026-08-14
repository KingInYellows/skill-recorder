# Reference Port Review

Status: reviewed; every adopted or adapted change group is mapped to a reviewed local implementation commit. Rejected and deferred groups intentionally have no implementation mapping.

Review date: 2026-08-14

## Scope and provenance

- Local baseline: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- Pinned reference commit: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Reference branch: `reference/provider/openai-compatible`
- Reference branch head at the initial review: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Reference branch head at the final pre-submission fetch: `c350d8b95229d80eeaaaaa0e366c92dd973caeee`
- Pinned commit equaled the branch head initially, but the moving head later advanced by two commits.
- Merge base of the baseline and reference head: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- Reference repository: `https://github.com/Songhonglei/better-skill-recorder.git`
- Microsoft upstream: `https://github.com/microsoft/skill-recorder.git`
- This fork's origin: `https://github.com/KingInYellows/skill-recorder.git`

The immutable pinned range is linear and contains eight commits. It changes 57 files with 4,708 insertions and 334 deletions. The final moving head contains two additional linear commits; that post-anchor delta changes 9 files with 335 insertions and 12 deletions. All ten commits were authored by `songhonglei <songhonglei1985@gmail.com>` and were unsigned when reviewed.

The following read-only comparisons were used:

```text
git log --reverse c7f2fe4402527a0eb7f4fc1b653bf438229bac61..87bc2c086e1d5d6e9894a3a71c72a0c5d081c748
git show --stat --name-status <commit>
git diff --stat --name-status --numstat c7f2fe4402527a0eb7f4fc1b653bf438229bac61..87bc2c086e1d5d6e9894a3a71c72a0c5d081c748
git range-diff c7f2fe4402527a0eb7f4fc1b653bf438229bac61..87bc2c086e1d5d6e9894a3a71c72a0c5d081c748 c7f2fe4402527a0eb7f4fc1b653bf438229bac61..reference/provider/openai-compatible
git log --reverse 87bc2c086e1d5d6e9894a3a71c72a0c5d081c748..c350d8b95229d80eeaaaaa0e366c92dd973caeee
git diff --stat --name-status 87bc2c086e1d5d6e9894a3a71c72a0c5d081c748..c350d8b95229d80eeaaaaa0e366c92dd973caeee
```

The initial range-diff matched all eight pinned commits one-for-one with `=` results. The final range-diff retained those eight patches and ordering and showed only `d200499` and `c350d8b` appended. The pinned SHA remains the immutable implementation anchor; the moving-head delta is reviewed separately below rather than silently replacing it.

`LICENSE`, `THIRD-PARTY-NOTICES.md`, and `SECURITY.md` are unchanged across the range. The existing MIT license and Microsoft notices must be retained. Any local implementation derived from this reference must additionally record the exact reference repository and commit provenance, while identifying this project as an unofficial fork with material local modifications.

## Decision vocabulary

- **ADOPT**: use the upstream patch essentially as-is.
- **ADAPT**: manually port selected concepts or code after applying local security, product, and provenance requirements.
- **REJECT**: do not port the behavior or patch.
- **DEFER**: retain as reference material or revisit only if a later requirement justifies it.

There are no whole-commit **ADOPT** or unconditional cherry-pick recommendations in this range.

## Per-commit review

### 1. Provider evolution plan

- Upstream commit: `fb9a739a12662c9e723f42713368ebb0036b401d`
- Subject: `docs: add OpenAI-compatible provider evolution plan`
- Diff size: 1 file, 428 insertions
- Decision: **DEFER**
- Implementation commit: **N/A — deferred reference plan, not ported as an implementation**

Files:

- Added `docs/OPENAI_COMPATIBLE_PROVIDER_PLAN.md`

Summary and implications:

- The document provides useful design vocabulary for a repository-owned runtime boundary, provider adapters, stateful tool loops, configuration, and staged delivery.
- It contains no executable implementation and therefore provides no direct security control.
- Some phase, launcher, validation, and release statements became stale or were contradicted by later commits in the same range. It must not be copied as current project status.
- It does not alter license files. If concepts are used, cite the exact source commit in local reference-attribution documentation.

Reason:

Use this only as design input. Create locally accurate architecture and threat-model documentation rather than adopting the reference plan verbatim.

### 2. Provider-neutral runtime and Copilot adapter

- Upstream commit: `68a330140ab1ff8af71158f3bcd1ecf70794b008`
- Subject: `refactor: introduce provider-neutral agent runtime`
- Diff size: 13 files, 586 insertions, 169 deletions
- Decision: **ADAPT**
- Implementation commit: `0da2e05` (`refactor: introduce provider-neutral agent runtime`)

Files:

- Added `electron/agent-runtime/copilot-runtime.test.ts`
- Added `electron/agent-runtime/copilot-runtime.ts`
- Added `electron/agent-runtime/errors.ts`
- Added `electron/agent-runtime/types.ts`
- Modified `electron/automationbuilder/builder.ts`
- Modified `electron/automationbuilder/tools.ts`
- Modified `electron/builders/agent-builder.ts`
- Modified `electron/builders/read-tools.ts`
- Modified `electron/describer/describer.ts`
- Modified `electron/describer/tools.ts`
- Modified `electron/skillbuilder/builder.ts`
- Modified `electron/skillbuilder/tools.ts`
- Modified `package.json`

Security implications:

- Positively isolates the Copilot SDK behind repository-owned runtime, session, tool, message, and error contracts.
- Positively supplies exact `availableTools`, disables host Git operations, and disables infinite sessions.
- Business workflows no longer need to import the Copilot SDK directly.
- The adapter still merits lifecycle hardening around concurrent start/dispose operations.
- Local tool handlers do not receive an abort signal, so cancellation does not necessarily interrupt extraction or other local work.
- Copilot `approveAll` remains broader in appearance than the intended least-privilege model even though tools are explicitly allowlisted; local implementation should document and test the exact approval boundary.
- Tool argument schema enforcement must be made a repository-owned runtime invariant rather than left to individual handlers.

Upstream and license implications:

- This is the strongest architectural source in the reference range, but it also touches multiple existing workflows and should not be cherry-picked wholesale.
- No licensing file changes occur. Preserve Microsoft notices and document any manually derived runtime structure with this exact commit as provenance.

Reason:

Port the runtime contracts, error model, Copilot adapter structure, and focused tests. Add serialized lifecycle handling, abort-aware handlers, strict argument validation, and explicit approval-boundary tests during the local implementation.

### 3. OpenAI-compatible Analyze MVP

- Upstream commit: `aae92180ea5ab55fba2be3b2a8d6048b5cdc30fe`
- Subject: `feat: add OpenAI-compatible Analyze MVP`
- Diff size: 24 files, 1,040 insertions, 29 deletions
- Decision: **ADAPT**
- Implementation commit: `0da2e05` (`refactor: introduce provider-neutral agent runtime`)

Files:

- Modified `common/analysis.ts`
- Modified `common/bundle.ts`
- Modified `common/ipc.ts`
- Modified `common/sensitive.ts`
- Added `docs/PHASE2_OPENAI_COMPATIBLE_ANALYZE.md`
- Modified `electron/agent-runtime/copilot-runtime.ts`
- Added `electron/agent-runtime/openai-compatible-runtime.test.ts`
- Added `electron/agent-runtime/openai-compatible-runtime.ts`
- Added `electron/agent-runtime/runtime-factory.test.ts`
- Added `electron/agent-runtime/runtime-factory.ts`
- Modified `electron/agent-runtime/types.ts`
- Modified `electron/automationbuilder/tools.ts`
- Modified `electron/describer/describer.ts`
- Modified `electron/describer/instructions.ts`
- Added `electron/describer/openai-compatible.test.ts`
- Modified `electron/describer/tools.ts`
- Modified `electron/ipc.ts`
- Modified `electron/main.ts`
- Modified `electron/skillbuilder/tools.ts`
- Modified `package.json`
- Modified `src/Library.tsx`
- Modified `src/RecordingPrivacyWarning.tsx`
- Modified `src/SensitiveReview.tsx`
- Modified `src/WhatsRecorded.tsx`

Security implications:

- Positively implements stateful history, sequential tool execution, bounded turns, bounded tool calls, bounded repair attempts, request cancellation, run deadlines, unknown-tool rejection, and redacted provider errors.
- Initial endpoint validation restricts the configured URL to HTTPS or loopback HTTP and rejects embedded credentials.
- The network request does not set `redirect: "manual"`; a permitted URL may redirect to a destination that would have failed the initial endpoint policy. Local code must reject redirects explicitly.
- `response.json()` consumes an unbounded response. Request bodies, response bodies, accumulated conversation history, and tool-result text need explicit byte and count budgets.
- Tool arguments are JSON-parsed but not validated against the declared JSON schema before dispatch.
- `checkConnection()` validates configuration syntax rather than proving network compatibility. The later UI probe is better, but the runtime API itself should not claim a connection from syntax alone.
- Error output generally avoids response bodies and credentials, which should be preserved.

Upstream, UI, and license implications:

- Several UI strings replace provider-specific language with generic language. Generic disclosure is insufficient for privacy-sensitive recording; local UI must disclose Copilot cloud versus a sanitized loopback or remote custom endpoint, the selected model, and whether images may be sent.
- The phase document contains preview claims rather than production assurance.
- No licensing file changes occur. Manually ported runtime logic must retain provenance without importing stale phase claims.

Reason:

Reimplement the useful bounded tool loop and tests behind the local provider abstraction. Add redirect rejection, bounded streaming response reads, request/history/tool-result limits, schema validation, and a real compatibility probe before enabling the provider.

### 4. Vision and custom-provider builders

- Upstream commit: `addac2bb2acabc9ffeb4f3a1ec467bb49f065dc3`
- Subject: `feat: enable vision and builders for custom providers`
- Diff size: 8 files, 391 insertions, 34 deletions
- Decision: **ADAPT**
- Implementation commits: `0da2e05` (`refactor: introduce provider-neutral agent runtime`) and `bbf20f2` (`feat: route workflows through secure configured runtimes`)

Files:

- Modified `docs/PHASE2_OPENAI_COMPATIBLE_ANALYZE.md`
- Modified `electron/agent-runtime/openai-compatible-runtime.test.ts`
- Modified `electron/agent-runtime/openai-compatible-runtime.ts`
- Modified `electron/agent-runtime/runtime-factory.test.ts`
- Modified `electron/agent-runtime/runtime-factory.ts`
- Added `electron/builders/openai-compatible.test.ts`
- Modified `electron/main.ts`
- Modified `package.json`

Security implications:

- Positively omits `list_frames` and `get_frames` when vision is disabled.
- Positively maintains stateful builder conversations and keeps deterministic automation export separate from model generation.
- Image limits are per tool result rather than per turn, request, or run. Retained image history can be resent repeatedly and grow beyond safe memory/network bounds.
- Frame-selection arguments such as time, FPS, and crop values must be treated as untrusted model output and strictly validated before extraction.
- Advanced protection can be disabled, after which raw frames may reach the provider. Local policy must require the intended redaction behavior before adapter invocation.
- The final skill submission path accepts a nonempty model-supplied `allowedTools` list instead of deterministically intersecting it with the human-approved plan. A custom provider can therefore expand capabilities after review. Local code must enforce `final_allowed_tools` as a subset of `user_approved_allowed_tools`, fail closed on unknown or malformed values, and test attempted escalation.

Upstream and license implications:

- The tests are valuable sources for stateful vision and builder behavior, but they do not cover aggregate image budgets, oversized histories, capability escalation, or all malformed submissions.
- No licensing file changes occur. Attribute manually ported vision/builder concepts to this exact commit.

Reason:

Port image message transport, disabled-tool omission, and provider-neutral builder tests only after adding aggregate budgets, mandatory redaction policy, strict frame-argument validation, and the approved-tool subset invariant.

### 5. Default-on custom-provider vision

- Upstream commit: `e3afa379f8d31f88bb7e8708ad45a388d6e4630b`
- Subject: `feat: enable custom-provider vision by default`
- Diff size: 6 files, 68 insertions, 13 deletions
- Decision: **REJECT**
- Implementation commit: **N/A — rejected**

Files:

- Modified `docs/PHASE2_OPENAI_COMPATIBLE_ANALYZE.md`
- Modified `electron/agent-runtime/openai-compatible-runtime.test.ts`
- Modified `electron/agent-runtime/openai-compatible-runtime.ts`
- Modified `electron/agent-runtime/runtime-factory.test.ts`
- Modified `electron/agent-runtime/runtime-factory.ts`
- Modified `electron/describer/openai-compatible.test.ts`

Security and privacy implications:

- The change makes vision default-on for a custom provider.
- This can send captured frames to a newly configured remote endpoint without an affirmative privacy choice.
- Generic provider disclosure does not adequately identify the image destination, endpoint class, model, or redaction state.

Upstream and license implications:

- No licensing files change, but the product default conflicts with the local privacy posture and must not be inherited.

Reason:

Keep custom-provider vision default-off. Require explicit enablement after specific destination and capability disclosure, and require redaction and aggregate budgets before any image-bearing request.

### 6. Secure custom-model settings and UI

- Upstream commit: `ea5b23acda734b0dd7df32dff2fd9821f758a316`
- Subject: `feat: add secure custom model settings UI`
- Diff size: 17 files, 2,099 insertions, 58 deletions
- Decision: **ADAPT**
- Implementation commit: `bbf20f2` (`feat: route workflows through secure configured runtimes`)

Files:

- Modified `README.md`
- Modified `common/ipc.ts`
- Added `common/provider-settings.ts`
- Added `config/agent-provider.example.json`
- Added `docs/MODEL_CONFIGURATION.md`
- Modified `docs/PHASE2_OPENAI_COMPATIBLE_ANALYZE.md`
- Modified `electron/agent-runtime/runtime-factory.ts`
- Added `electron/agent-runtime/settings-store.test.ts`
- Added `electron/agent-runtime/settings-store.ts`
- Modified `electron/builders/agent-builder.ts`
- Modified `electron/describer/describer.ts`
- Modified `electron/main.ts`
- Modified `electron/preload.cjs`
- Modified `package.json`
- Modified `src/App.css`
- Modified `src/Library.tsx`
- Added `src/ProviderSettings.tsx`

Security implications:

- Positive controls include strict persisted structure, a 64-KiB configuration limit, atomic writes with restrictive permissions, API-key omission from renderer responses, removal of the key from `process.env` after ingestion, safe-storage use, and fail-closed rejection of Linux `basic_text` encryption.
- `reload()` performs structural validation but not the same semantic endpoint/model validation as the UI save path. A schema-valid but semantically invalid hand edit can replace the active configuration despite documentation claiming invalid files do not do so.
- `apiKeyEnv` accepts an arbitrary environment-variable name from configuration. A tampered file could select an unrelated process secret and send it as the Bearer credential to the configured endpoint. Remove this facility or strictly allowlist provider-specific variable names.
- Secret-file reads need a byte limit.
- Configuration persistence occurs before runtime activation, and describer, builder, and automation replacements are not one all-or-nothing transaction. A failure can leave persisted and live state inconsistent or partially switched.
- Provider-settings mutation IPC should validate the sender/window in addition to validating payloads.
- The settings model lacks a protocol identifier for future adapters.

UI implications:

- The commit adds approximately 810 lines to `src/App.css` and a 338-line stylized `ProviderSettings` experience using copy such as “MODEL CONTROL” and “Choose the mind...”. This conflicts with a minimal addition to the existing visual system.
- Port only the necessary behavior into a compact existing-style settings control.
- Provider radio controls need native keyboard-correct grouping or explicit arrow-key handling.
- Async UI operations need `catch`/`finally` handling so a rejected operation cannot leave controls disabled.
- The renderer must never receive or display the stored API key. Typed input may be locally revealed, but stored credentials must remain main-process-only.

Upstream and license implications:

- The secure-storage concepts are useful, but the backend, activation flow, documentation, and extensive visual redesign are too coupled for a whole-commit port.
- No licensing file changes occur. Attribute any derived settings-store design to this commit and document substantial local hardening.

Reason:

Manually port the backend primitives and focused tests. Add semantic validation before state replacement, strict environment handling, sender authorization, and two-phase or rollback-capable provider switching. Build a minimal local UI instead of importing the redesign.

### 7. Better Skill Recorder branding and macOS packaging changes

- Upstream commit: `0950c7b58072d668c9d9145a2c6366ca9a9f6a29`
- Subject: `feat: package Better Skill Recorder for macOS`
- Diff size: 23 files, 160 insertions, 111 deletions
- Decision: **REJECT**
- Implementation commit: **N/A — rejected**

Files:

- Modified `INSTALL.md`
- Modified `README.md`
- Modified `build/installer.nsh`
- Modified `electron/agent-runtime/settings-store.test.ts`
- Modified `electron/agent-runtime/settings-store.ts`
- Modified `electron/audio/capture.html`
- Modified `electron/audio/recorder.ts`
- Modified `electron/copilot-signin.ts`
- Modified `electron/describer/instructions.ts`
- Modified `electron/main.ts`
- Modified `electron/recorder/controller.ts`
- Modified `electron/tray.ts`
- Modified `electron/video/capture.html`
- Modified `electron/window.ts`
- Modified `index.html`
- Modified `install.ps1`
- Modified `install.sh`
- Modified `package.json`
- Modified `scripts/compliance.mjs`
- Modified `scripts/compliance.test.mjs`
- Modified `scripts/review-compliance-sources.mjs`
- Modified `scripts/verify-windows-package.mjs`
- Modified `src/Library.tsx`

Branding, installer, and source implications:

- The patch broadly renames the application to “Better Skill Recorder” across the product, package metadata, installer UI, capture pages, tray, documentation, and compliance assertions.
- It changes `productName`, application identifiers, installer/package expectations, and source URLs to the Songhonglei repository.
- This fork must retain its own identity and canonical `KingInYellows/skill-recorder` source URL while preserving Microsoft upstream attribution.
- Do not port the reference repository's installer download URLs, source-review URLs, product identifiers, executable names, or compliance string replacements.
- At review time, the reference GitHub releases page stated that there were no releases, while its README claimed a published source release and linked `releases/latest`. That claim and link must not be carried into local documentation or installers.
- The reference pull request was still a draft, had no reviewers, and contained stale narrative claims, including a claim that the source launcher remained unchanged despite this commit modifying installer paths.

macOS implications:

- The baseline already defines macOS `dmg` and `zip` targets, uses `identity: "-"`, and has `hardenedRuntime: false`.
- The added `dist:app:mac` script is only a convenience build command; it does not establish signed, notarized, hardened, or production-ready packaging.
- No signed/notarized release claims may be inferred from this patch.

License and provenance implications:

- The commit does not modify `LICENSE` or `THIRD-PARTY-NOTICES.md`, but its broad source and product attribution changes are unsuitable for this fork.
- Preserve the Microsoft MIT notices and separately disclose reference-derived work. Do not replace source ownership with the reference fork's branding.

Reason:

Reject the commit wholesale. If a local macOS convenience build command is independently needed, implement and test it under local naming in a separate commit without importing the rebrand, URLs, or release claims.

### 8. macOS screen/audio capture privacy metadata

- Upstream commit: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Subject: `fix: restore macOS screen capture packaging`
- Diff size: 3 files, 17 insertions, 1 deletion
- Decision: **ADAPT**
- Implementation commit: `ed783f0` (`ci: harden provider validation and packaging`)

Files:

- Modified `install.sh`
- Modified `package.json`
- Modified `scripts/compliance.test.mjs`

Security and macOS implications:

- The patch adds `NSAudioCaptureUsageDescription` to Electron Builder `extendInfo`, the source-launcher wrapper `Info.plist`, and compliance tests.
- This key is relevant for Electron 39+ `desktopCapturer` system-audio capture on recent macOS versions.
- The patch depends on the rejected branding commit, so it must not be cherry-picked as-is.
- Static plist presence is not proof that Transparency, Consent, and Control attributes permission to the intended bundle, particularly when a shell wrapper launches a nested Electron executable.
- Validate a built application and the source wrapper on macOS: confirm the permission prompt is attributed to the correct product, screen capture works, system audio capture works, and denial/error paths are understandable.
- The reference remains unsigned with hardened runtime disabled; this patch does not establish signing or notarization.

Upstream and license implications:

- Port the privacy-key concept and compliance assertion using this fork's product wording.
- No licensing files change. Record this exact commit as the source of the narrow metadata adaptation.

Reason:

Manually port only the `NSAudioCaptureUsageDescription` entries and corresponding compliance test after the local package identity is settled. Verify actual macOS behavior before making packaging or release-readiness claims.

## Post-anchor moving-head delta

### 9. Strict compatible vision requests

- Reference commit: `d20049903f1b35b5471eb02e8864c67c8213a2cc`
- Subject: `fix: support strict compatible vision endpoints`
- Files: OpenAI-compatible runtime/test and connection-probe composition
- Decision: **ADAPT**
- Implementation commit: `f7fe063` (`fix: support strict provider probes and credential startup`)

Security and compatibility implications:

- Omitting optional `image_url.detail` narrows the request shape for strict compatible endpoints without weakening image MIME, size, count, aggregate, or vision-opt-in controls.
- A public synthetic 16x16 PNG replaces the one-pixel probe. It remains bounded and contains no recording data while avoiding endpoints that reject one-pixel images.
- The reference places part of the probe in `main.ts`; this fork keeps the complete synthetic function/image probe inside its runtime contract and adds negative assertions that optional detail is absent.

Maintenance and license implications:

- No dependency or license file changes are involved. The concept is manually adapted because the local runtime architecture and stronger probe contract differ from the reference.

### 10. Model presets and native credential access

- Reference commit: `c350d8b95229d80eeaaaaa0e366c92dd973caeee`
- Subject: `feat: add configurable verified model presets`
- Files: settings schema/store/tests, default preset JSON, main-process composition, provider UI/CSS
- Credential-access decision: **ADAPT**
- Credential-access implementation commit: `f7fe063` (`fix: support strict provider probes and credential startup`)
- Hard-coded preset/default-vision decision: **REJECT**
- Generic preset facility decision: **DEFER**

Security and product implications:

- The useful narrow behavior lets an endpoint-bound environment key win without decrypting an unused stored key, checks for a secret envelope before probing native credentials, and supplies a non-probing Windows/macOS capability hint while retaining Linux `basic_text` refusal and at-use checks.
- The default preset list labels four vendor/model combinations `verified` without endpoint-bound test evidence or a date. A preset click also silently enables vision. Both conflict with this fork's evidence and explicit image-transfer requirements.
- The reference rewrites version-1 configuration without a schema-version change and creates a provider file on a genuine first-run Copilot default. Those behaviors are rejected to preserve strict migration and no-file first-run semantics.

Maintenance and license implications:

- The generic preset UI/schema is unnecessary because exact manual model entry is already supported, and it would add vendor claims and upstream-sync surface. No license files changed in the reference delta.

## Cross-cutting manual-port map

| Local logical implementation | Reference source | Local requirements before acceptance | Implementation commit |
| --- | --- | --- | --- |
| Provider-owned runtime contracts and errors | `68a330140ab1ff8af71158f3bcd1ecf70794b008` | Stable local interfaces, abort-aware handlers, schema validation, lifecycle serialization | `0da2e05` |
| Copilot adapter and regression tests | `68a330140ab1ff8af71158f3bcd1ecf70794b008` | Exact tool allowlist, disabled host Git operations, explicit approval-boundary tests | `0da2e05` |
| Hardened OpenAI-compatible adapter | `aae92180ea5ab55fba2be3b2a8d6048b5cdc30fe`, `addac2bb2acabc9ffeb4f3a1ec467bb49f065dc3` | Manual redirect rejection; bounded request, response, history, tool-result, and image sizes; strict tool schema validation; real probe | `0da2e05` |
| Analyze integration and disclosure | `aae92180ea5ab55fba2be3b2a8d6048b5cdc30fe` | Specific provider/destination/model/image disclosure and no stale phase claims | `bbf20f2` |
| Vision tool transport | `addac2bb2acabc9ffeb4f3a1ec467bb49f065dc3` | Default-off, explicit opt-in, redaction before adapter calls, aggregate budgets, validated frame arguments | `bbf20f2` |
| Provider-neutral builders | `68a330140ab1ff8af71158f3bcd1ecf70794b008`, `addac2bb2acabc9ffeb4f3a1ec467bb49f065dc3` | Final tools must be a deterministic subset of human-approved tools; malformed/unknown values fail closed | `bbf20f2` |
| Secure provider settings backend | `ea5b23acda734b0dd7df32dff2fd9821f758a316` | Semantic reload validation, bounded secret reads, strict environment handling, authorized IPC sender, transactional activation/rollback | `bbf20f2` |
| Minimal provider settings UI | Behavioral concepts only from `ea5b23acda734b0dd7df32dff2fd9821f758a316` | Existing visual system, keyboard-correct controls, async error recovery, no stored key in renderer | `bbf20f2` |
| macOS audio-capture privacy metadata | `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748` | Local product wording, Builder and source-wrapper plist coverage, real macOS/TCC smoke test | `ed783f0` |
| Strict compatible vision probe | `d20049903f1b35b5471eb02e8864c67c8213a2cc` | Omit optional detail, retain bounded image transport, use only a synthetic probe | `f7fe063` |
| Native credential startup access | selected sub-hunks of `c350d8b95229d80eeaaaaa0e366c92dd973caeee` | Environment precedence without unused decrypt, existence-first access, Linux plaintext refusal, at-use availability checks | `f7fe063` |
| Reference attribution and locally accurate documentation | `fb9a739a12662c9e723f42713368ebb0036b401d` through `c350d8b95229d80eeaaaaa0e366c92dd973caeee` | Microsoft baseline, pinned and moving reference SHAs, unofficial-fork statement, material-modification summary, no false release claims | `5630474` plus the final delta-review documentation commit |

## Explicit exclusions

The local port must not include:

- Default-on custom-provider vision from `e3afa379f8d31f88bb7e8708ad45a388d6e4630b`.
- “Better Skill Recorder” branding, package identity, installer naming, or UI copy from `0950c7b58072d668c9d9145a2c6366ca9a9f6a29`.
- Songhonglei repository download/source URLs as this fork's canonical URLs.
- Claims that a source release, signed build, notarized build, hardened runtime, or production-ready macOS package exists without current local evidence.
- The large settings-page visual redesign from `ea5b23acda734b0dd7df32dff2fd9821f758a316`.
- Generic privacy wording that hides the actual provider class, sanitized endpoint destination, selected model, or image capability.
- Any provider implementation that permits model output to expand human-approved tools.
- Hard-coded or self-declared “verified” model presets, silent vision enablement, and versionless first-run configuration rewrites from `c350d8b95229d80eeaaaaa0e366c92dd973caeee`.

## Implementation mapping rule

Mappings are added only after the local implementation commit exists and the settled tree has been reviewed and tested. The table above now contains exact local SHAs for every adopted or adapted group; rejected and deferred groups remain unmapped by design. Do not map a future reference commit merely because its concepts were discussed or partially copied.
