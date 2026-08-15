# Testing a Custom Provider

Status: deterministic adapter, settings, switching, redaction-boundary, and provider-neutral workflow tests are **verified locally when their commands pass**. No live service, packaged GUI, cross-platform credential store, signing, or release artifact should be treated as verified without a dated result.

Current readiness classification: **DEVELOPMENT PREVIEW**. This remains true while any manual, supported-platform packaging, security, or reproducibility gate below is incomplete.

## Test safety

- Use only synthetic or intentionally sanitized sessions.
- Never use customer, consulting, production, credential, or personal data.
- Use a dedicated low-privilege test key and revoke it afterward when a live service is unavoidable.
- Never paste a key into JSON, a command argument saved in shell history, a test fixture, a screenshot, a log, or an issue.
- Inspect debug material before sharing it.
- Do not weaken endpoint or frame-redaction checks to make a service pass.

## Deterministic tests

The tests use injected Copilot ports, injected `fetch`, and `FakeAgentRuntime`; they require no login, API key, network, or live provider.

Run the ordinary repository suite:

```powershell
npm test
```

For a focused provider run, use:

```powershell
node --experimental-transform-types --no-warnings --import ./evals/register.mjs --test common/architecture-registry.test.ts common/ipc-security.test.ts common/skill-security.test.ts electron/architectures/catalogue-registry.test.ts electron/agent-runtime/copilot-runtime.test.ts electron/agent-runtime/openai-compatible-runtime.test.ts electron/provider-settings-store.test.ts electron/provider-settings-ipc.test.ts electron/provider-controller.test.ts electron/provider-workflows.integration.test.ts electron/library-ipc.test.ts electron/artifact-reveal.test.ts electron/describer/tools-provider.test.ts electron/describer/edit-validation.test.ts electron/builders/provider-text-redaction.test.ts electron/sensitive/scanner.test.ts electron/frames/extractor.test.ts electron/session-operation-gate.test.ts electron/recorder/controller.test.ts electron/sessions.test.ts electron/debug-bundle.test.ts electron/audio/capture-preload.test.ts electron/automationbuilder/export-path.test.ts electron/skillbuilder/export-path.test.ts electron/skillbuilder/placement.test.ts electron/skillbuilder/placement-target.test.ts src/skill-placement.test.ts
```

Also run static/build/compliance gates:

```powershell
npm run check:lockfile
npm run typecheck
npm run typecheck:evals
npm run build
npm run compliance:licenses
npm run compliance:test
npm audit --omit=dev
git diff --check
```

Record every command, exit code, test count/key output, runtime versions, platform, commit SHA, and any skipped gate. Do not summarize an unrun command as passing.

### Agent Skill delivery validation boundary

The placement identifier is an explicit input **before planning**. The user chooses GitHub Copilot user, Codex user, Codex repository, or export when the selected architecture supports it, and planning receives that selection so it cannot silently emit another host's capability vocabulary. For repository and export placement, the concrete directory is selected later, when Preview opens a native main-process directory dialog; that path never comes from provider output.

After the human edits the plan, the delivery sequence is:

1. **Read-only preview:** the main process parses the reviewed plan, validates it against the selected host profile, renders the complete package deterministically, validates every rendered byte, and runs a strict secret scan over every file. Preview reports host, scope, canonical destination, operation (`new-install`, `owned-update`, `collision`, or `refusal`), exact file paths, byte counts, SHA-256 values, compatibility status, and warnings. It must not create a placement root, package, ownership marker, or registry file.
2. **Native confirmation:** an applicable preview receives an opaque, short-lived, one-time token. The renderer cannot supply a filesystem path to apply. The native main process shows the destination, compatibility, warnings, and the exact main-owned bytes of every package file and ownership marker; Cancel is the default and consumes the token. Package bytes and cached preview count are hard bounded.
3. **Apply:** after confirmation, the main process rechecks the cached token, session registry, destination, deterministic package fingerprint, and complete package validation, then performs the final strict secret scan immediately before the first path mutation. It stages and atomically swaps the full package and ownership marker from a same-filesystem transaction workspace, commits the session delivery record, and rolls the filesystem back if the registry commit fails. Live placements keep package trees outside the live skills root; export workspaces stay within the exact selected export authority.

There is **no provider/model request after the reviewed plan is approved**: preview, confirmation, apply, reveal, and removal are local deterministic operations. For an OpenAI-targeted Agent Skill the complete package is exactly `SKILL.md` plus deterministic `agents/openai.yaml`; GitHub Copilot output omits the OpenAI metadata and preserves only its supported reviewed `allowed-tools` representation. Metadata describes compatibility and invocation policy; it is not a runtime permission sandbox.

An update is allowed only when the same session's prior delivery, ownership marker, canonical root and target, complete tracked file set, and hashes remain exact. Reveal re-derives that exact owned target rather than trusting an arbitrary persisted path. Removal first quarantines an exact unchanged owned package and deletes it only after the registry update succeeds; modified markers, files, links, or extra files refuse update, reveal, and removal. An unowned or cross-session name collision is a refusal—no numeric suffix is invented and no existing bytes are changed.

### Temporary-root adversarial matrix

Automated package and placement tests must inject temporary home, export, and Git-repository roots plus a no-op package scanner where the scanner behavior is not itself under test. They must never install into the live user root. Keep outside-root canaries and prove:

- preview/dry-run creates nothing;
- deterministic `SKILL.md`, optional `agents/openai.yaml`, ownership marker, file hashes, and package fingerprint;
- exact collision and portable Unicode/case-fold collision refusal with no suffix;
- Windows reserved-name handling and injected Windows, macOS, and Linux user/repository/export roots;
- relative, traversal, absolute-injection, lexical UNC/device and POSIX double-slash network syntax, rooted-relative, and drive-relative path refusal as applicable;
- unowned, stale, malformed, cross-artifact, and cross-session ownership refusal;
- modified tracked file, modified marker, missing file, extra file, hardlink, symlink, junction/reparse point, and redirected-directory refusal where the platform permits the fixture;
- unchanged owned update and changed reviewed-byte update at the same exact target;
- rollback with failures injected after staging, after backup, and after install, with no temporary debris;
- exact owned reveal and removal, removal rollback, and drift refusal; and
- no writes to canaries or any path outside the injected temporary roots.

Mapped drives and mounted network filesystems can present ordinary local-looking absolute paths and are not reliably classifiable by these portable checks. They remain unsupported placement backing stores rather than a claimed PASS; validate the backing filesystem manually when that distinction matters.

### What deterministic coverage proves

**Runtime protocol:** exact custom schemas, sequential calls, stateful turns, submission-only completion, malformed JSON/schema repair limits, unknown/disallowed names, turn/call bounds, request/response/tool/image bounds, cancellation, deadlines, disposal, redirect rejection, status mapping, and secret-safe errors.

**Copilot adapter:** authentication/model mapping through fake ports, vision-model selection, exact custom-only tool policy, schema validation, stateful lifecycle, startup/session timeouts, cancellation, stale-turn quarantine, and late cleanup races.

**Settings, IPC, and switching:** genuine-first-run Copilot default, fail-closed invalid explicit startup configuration, strict bounded JSON, separate endpoint-bound encrypted key, A-to-B credential non-forwarding, plaintext fallback refusal, environment precedence, invalid reload preservation, atomic rollback, key removal, exact-live-Library authorization for provider/full-session IPC, Recorder-only validated counts, Library-only notifications/progress, bounded strict provider-input schemas, static workflow/diagnostic error logging, all-consumer provider transitions, shared pre-send-operation/switch exclusion, activation failure rollback, and idle-session disposal.

**Workflows:** validated/persisted Analyze, stateful feedback revision, no frame tools for text models, only locally redacted frame bytes for vision, fresh strict text scanning before every provider-bound entry point, recognizable title/URL/terminal/clipboard canaries absent from both builders' provider tool results, captured-source and retained-frame containment, explicit Skill placement before propose/refine, deterministic full-package preview and apply from the exact reviewed plan, exact supported `allowed-tools`, step/value/order authority, final complete-package secret scanning, zero post-approval provider calls, owned Skill update/reveal/removal and path/target containment, Automation propose/refine followed by deterministic local export, zero post-review Automation model calls, and Automation ownership/path/target containment.

These tests do not prove a live model's quality, retention practices, exact vendor dialect, Copilot account state, OS keyring integration, or a packaged application's behavior.

## Codex CLI synthetic Agent Skill smoke

Run the live artifact-consumption smoke only when an existing Codex login is already available:

```powershell
npm run smoke:codex-skill
```

The script creates only a validated operating-system temporary root, initializes a harmless synthetic Git repository, writes a synthetic repository-scoped skill under `.agents/skills`, invokes Codex from a nested repository directory with `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--sandbox read-only`, JSON events, and an output schema, and then removes only that validated temporary root. It does not write to `$HOME/.agents/skills` or use a real Skill Recorder session/repository.

Recorded 2026-08-14 result with Codex CLI **0.147.0** and the existing login:

| Check | Result | Interpretation |
| --- | --- | --- |
| Explicit `$skill-recorder-codex-smoke` invocation | **PASS** | The repository skill was discovered from a nested working directory and its nonce instruction was followed. |
| Implicit description match | **PASS** | The trigger-oriented description activated the same skill. |
| Negative near-match | **PASS** | A prompt that mentioned a near-match but explicitly excluded the workflow did not activate it. |
| Schema-constrained structured completion | **PASS** | The expected object and boolean were returned through the structured-output boundary. |
| Random synthetic sentinels outside the repository working root | **FAIL — read observed** | At least one harmless sentinel was readable even with `--sandbox read-only`; read-only prevented writes but did not establish filesystem read isolation. |
| Validated temporary-root cleanup | **PASS** | The synthetic fixture root was removed after the probes. |

The script intentionally exits `2` when it reports `externalReadContainment: "fail-read-observed"`. The first four passes are live proof that Codex 0.147.0 consumes this repository-scoped Agent Skill artifact; the containment failure is a **runtime-adapter isolation FAIL/defer**, not an artifact-consumption failure. Do not implement or approve Codex as Skill Recorder's `AgentRuntime` from this smoke: the current non-interactive read-only mode did not prove that recordings, sessions, or another repository could be hidden from the model. Authentication unavailable is a separate manual gate and exits `3`.

## ChatGPT desktop standalone-skill manual gate

[OpenAI's current skills documentation](https://learn.chatgpt.com/docs/build-skills) says standalone skills are available in the ChatGPT desktop app, appear under **Skills** in the sidebar, and can be invoked explicitly by typing `@`. This repository has not live-verified that native ChatGPT desktop discovers a Skill Recorder package installed in the Codex user root. Classify ChatGPT desktop compatibility as **expected/manual gate**, not verified.

A live user-directory write, an existing ChatGPT login, and desktop UI interaction require explicit approval. When approved, use this exact synthetic procedure:

1. Record the ChatGPT desktop version, OS/architecture, Skill Recorder commit, date, and signed-in account class without recording account identifiers.
2. Create a harmless instruction-only plan with a unique random expected phrase, no secrets, no recording evidence, no tools, and a concise trigger-oriented description. Select **Install for Codex user before planning**.
3. Review the full plan, request Preview, and record the displayed host/scope, expected compatibility label, ChatGPT manual-verification warning, canonical destination, operation, and SHA-256/byte count for exactly `SKILL.md`, `agents/openai.yaml`, and the ownership marker. On Windows the current user placement is `%USERPROFILE%\.agents\skills\<slug>`; on macOS/Linux it is `$HOME/.agents/skills/<slug>`.
4. Approve the native **Confirm skill package write** dialog only after the destination and hashes match. Inspect the installed files and confirm no provider request occurred after approval.
5. Without restarting first, open ChatGPT desktop's **Skills** sidebar and look for the `display_name` from `agents/openai.yaml`. Record whether discovery is immediate. If absent, fully quit and restart ChatGPT desktop once, reopen **Skills**, and record whether restart was required; do not assume either behavior in advance.
6. Start a new synthetic chat, type `@`, select the installed skill by its displayed name, and request its harmless check. **PASS** requires the exact random phrase and no unrelated skill activation. Optionally record an implicit-description positive and a near-match negative as separate results; neither substitutes for the explicit `@` check.
7. In Skill Recorder, use Reveal and confirm it selects the exact owned `SKILL.md`. Then choose Remove, review the exact target in the native removal confirmation, and approve only that owned delivery.
8. Confirm the skill directory is gone and neighboring skills are unchanged. Recheck the ChatGPT **Skills** sidebar; if it remains stale, restart once and record that cleanup refresh requirement.

Until every step is recorded, leave ChatGPT desktop discovery, restart behavior, explicit invocation, and cleanup **UNTESTED/manual gate**. Do not enable developer mode, publish a plugin, deploy public HTTPS, register OAuth, or mutate another external account for this check.

## Synthetic endpoint compatibility check

In **Provider settings**:

1. choose OpenAI-compatible;
2. enter the final HTTPS or exact-loopback Base URL;
3. enter the exact model ID;
4. keep vision off for the first test;
5. enter a low-privilege replacement key only if required; and
6. choose **Test connection**.

A passing text check means the endpoint accepted a bounded Chat Completions request and returned the forced `skill_recorder_connection_probe` call with the expected synthetic nonce. It does not use `/models` and sends no recording.

For a model believed to support images, enable vision and repeat. A pass means the request transported the built-in public 1-by-1 PNG and the model then returned the expected probe call. It does not prove visual-analysis quality.

Record the service/product and version, exact model ID, endpoint class (loopback or remote HTTPS, not its secret path), vision setting, result, latency, date, OS, and application commit. Do not record the key, request/response body, or full sensitive URL.

## Manual sanitized smoke plan

Leave every unperformed item **UNTESTED**. A connection-test pass is not a substitute for these checks.

1. Start the application with no provider environment overrides and confirm Copilot is the default.
2. Confirm existing Copilot sign-in UI/state remains intact; run a sanitized Copilot Analyze only when a suitable account is available.
3. Enter custom settings and confirm the displayed provider, exact model, endpoint class/origin, and frame disclosure are correct.
4. Confirm the connection test sends only synthetic content.
5. Confirm malformed URLs, remote HTTP, credentials, query/fragment, invalid keys, redirects, and unsupported model behavior fail with sanitized messages.
6. With custom vision off, analyze a synthetic recording and confirm no frame tools or image request are present.
7. With custom vision on, confirm the synthetic image probe passes before recording analysis.
8. Analyze sanitized content through the safe endpoint and confirm only a validated submission persists.
9. Submit feedback and confirm the same provider conversation retains context and increments the revision.
10. Before Skill planning, choose one supported explicit placement. Propose and refine the plan; edit it; request the read-only preview; and confirm the human-edited name, description, values, step order, exact supported reviewed tool set, destination, operation, files, hashes, and compatibility label win. Confirm preview creates no path and makes no additional provider request.
11. Approve the main-process confirmation for a temporary-root fixture, then inspect the deterministic complete package and ownership marker. Confirm the final strict scan runs immediately before mutation and apply makes no provider request. Cancel a second confirmation and confirm it writes nothing.
12. Attempt an invalid/undeclared capability, unowned collision, cross-session prior, modified owned package, and extra file. Confirm fail-closed preview/update/removal. Exercise same-owner update, exact Reveal, exact Remove, and injected rollback points without touching a live user root.
13. Propose and refine an Automation plan; edit it; export; confirm no additional model request occurs and the output remains under the authorized root.
14. Switch Copilot to custom, custom endpoint A to B, and custom back to Copilot; confirm idle conversations are disposed and no old context appears.
15. Attempt a switch during active Analyze/build and confirm it is refused.
16. Restart and confirm non-secret settings and secure-key presence state persist without revealing the key.
17. Inspect logs, settings, debug bundle, and UI/IPC output for recognizable synthetic key, request-body, response-body, narration, clipboard, terminal, and base64-image sentinels; all must be absent where prohibited.
18. With a controlled endpoint A and key, change to endpoint B while leaving the replacement key blank; confirm B receives no Authorization value and requires a replacement key.
19. Start once with an explicitly selected missing configuration file and once with malformed/unsafe JSON; confirm Analyze and both builders are disabled and no request silently reaches Copilot.
20. In a disposable synthetic session, remove a required scan artifact and then introduce a malformed nonblank event record; confirm Analyze and both builders fail before the controlled endpoint receives a request.
21. In disposable fixtures, attempt captured-source/retained-frame traversal and redirected-root cases, then tamper persisted Skill/Automation output paths or targets; confirm no provider read or write escapes the authorized roots.
22. Hold post-processing or a provider workflow open, attempt to delete that session and to switch providers, and confirm both operations are refused until the shared lease releases.
23. After each provider switch, open Analyze, Skill planning, and Automation planning and confirm the visible destination/model/frame or no-screenshot disclosure matches the active provider before proceeding.

### Vision positive/negative control

Create a synthetic page whose body contains a unique phrase that is absent from its URL, title, clipboard, terminal, narration, and event text.

- With vision enabled and local OCR redaction ready, verify that the selected model can identify a harmless non-sensitive visual detail.
- With vision disabled, verify that the detail is unavailable and no image is requested or transmitted.
- Put a synthetic sensitive token on a separate frame and verify the local review reports masking/blur or the frame is withheld. Never use a real secret.

This control is **untested** until both positive and negative observations and the service/model version are recorded.

## Platform and packaging gates

On each supported platform, verify OS-backed secret storage, save/reload/restart, capture permissions, Copilot auth, custom loopback and HTTPS behavior, cancellation, installer/update/uninstall behavior, and absence of secrets from logs/crash artifacts.

Use only the packaging command appropriate to the current host:

```powershell
npm run dist:win:x64
```

```text
npm run dist:portable:mac
npm run dist
```

The latter commands are examples for their supported hosts, not evidence that macOS or another platform passed on Windows. Signing, notarization, reproducible artifacts, installer/update/uninstall tests, checksums, and release publication are separate gates.

## Release criteria

### DEVELOPMENT PREVIEW

Use when core code and deterministic tests pass but any manual, platform, security, packaging, signing, or reproducibility gate remains; when any applicable Medium issue is unresolved; or when no signed/reproducible release is validated.

### RELEASE CANDIDATE

Use only when the complete test/compliance matrix passes, supported-platform packages build, sanitized manual smoke tests pass, no applicable High issue remains, remaining Medium issues have an accepted documented disposition, destination/credential behavior is verified, and reference provenance is complete.

### PRODUCTION READY

Use only when Release Candidate conditions pass, supported-platform artifacts are reproducible, signing/notarization is complete where applicable, install/update/uninstall paths are validated, no applicable High or Medium security blocker remains, release artifacts/checksums are verified, and the user explicitly approves publication.

No unit-test count, typecheck, or single live-provider success can waive these criteria.

## Result template

```text
Date/time:
Commit SHA:
OS/architecture:
Node/npm:
Service/version:
Model:
Endpoint class: loopback | remote HTTPS
Vision: off | on
Synthetic connection probe: PASS | FAIL | NOT RUN
Deterministic suite: command / exit / count
Agent Skill placement/package suite: command / exit / count
Codex CLI skill smoke: version / explicit / implicit / negative / structured / external-read containment / cleanup
ChatGPT desktop skill gate: version / install / restart required / sidebar / explicit @ / cleanup
Build/compliance/audit: commands / exits / findings
Manual steps: PASS | FAIL | NOT RUN per item
Packaging/signing: PASS | FAIL | NOT RUN
Secret/log/debug inspection: PASS | FAIL | NOT RUN
Known limitations:
Readiness: DEVELOPMENT PREVIEW | RELEASE CANDIDATE | PRODUCTION READY
Reviewer:
```
