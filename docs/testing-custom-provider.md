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
node --experimental-transform-types --no-warnings --import ./evals/register.mjs --test common/ipc-security.test.ts common/skill-security.test.ts electron/agent-runtime/copilot-runtime.test.ts electron/agent-runtime/openai-compatible-runtime.test.ts electron/provider-settings-store.test.ts electron/provider-settings-ipc.test.ts electron/provider-controller.test.ts electron/provider-workflows.integration.test.ts electron/library-ipc.test.ts electron/artifact-reveal.test.ts electron/describer/tools-provider.test.ts electron/describer/edit-validation.test.ts electron/builders/provider-text-redaction.test.ts electron/sensitive/scanner.test.ts electron/frames/extractor.test.ts electron/session-operation-gate.test.ts electron/recorder/controller.test.ts electron/sessions.test.ts electron/debug-bundle.test.ts electron/audio/capture-preload.test.ts electron/automationbuilder/export-path.test.ts electron/skillbuilder/export-path.test.ts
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

### What deterministic coverage proves

**Runtime protocol:** exact custom schemas, sequential calls, stateful turns, submission-only completion, malformed JSON/schema repair limits, unknown/disallowed names, turn/call bounds, request/response/tool/image bounds, cancellation, deadlines, disposal, redirect rejection, status mapping, and secret-safe errors.

**Copilot adapter:** authentication/model mapping through fake ports, vision-model selection, exact custom-only tool policy, schema validation, stateful lifecycle, startup/session timeouts, cancellation, stale-turn quarantine, and late cleanup races.

**Settings, IPC, and switching:** genuine-first-run Copilot default, fail-closed invalid explicit startup configuration, strict bounded JSON, separate endpoint-bound encrypted key, A-to-B credential non-forwarding, plaintext fallback refusal, environment precedence, invalid reload preservation, atomic rollback, key removal, exact-live-Library authorization for provider/full-session IPC, Recorder-only validated counts, Library-only notifications/progress, bounded strict provider-input schemas, static workflow/diagnostic error logging, all-consumer provider transitions, shared pre-send-operation/switch exclusion, activation failure rollback, and idle-session disposal.

**Workflows:** validated/persisted Analyze, stateful feedback revision, no frame tools for text models, only locally redacted frame bytes for vision, fresh strict text scanning before every provider-bound entry point, recognizable title/URL/terminal/clipboard canaries absent from both builders' provider tool results, captured-source and retained-frame containment, Skill propose/refine followed by deterministic local creation, exact reviewed `allowed-tools`, step/value/order authority, installed-Skill ownership/path/target containment, generic Agent export, Automation propose/refine followed by deterministic local export, zero post-review model calls, and Automation ownership/path/target containment.

These tests do not prove a live model's quality, retention practices, exact vendor dialect, Copilot account state, OS keyring integration, or a packaged application's behavior.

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
10. Propose and refine a Skill plan; edit the plan; create a generic Agent `SKILL.md`; confirm the human-edited name, description, values, step order, and exact reviewed tool set win and that creation makes no additional provider request.
11. Attempt to add an invalid or undeclared `allowed-tools` entry in the reviewed plan and confirm validation fails without an artifact.
12. Propose and refine an Automation plan; edit it; export; confirm no additional model request occurs and the output remains under the authorized root.
13. Switch Copilot to custom, custom endpoint A to B, and custom back to Copilot; confirm idle conversations are disposed and no old context appears.
14. Attempt a switch during active Analyze/build and confirm it is refused.
15. Restart and confirm non-secret settings and secure-key presence state persist without revealing the key.
16. Inspect logs, settings, debug bundle, and UI/IPC output for recognizable synthetic key, request-body, response-body, narration, clipboard, terminal, and base64-image sentinels; all must be absent where prohibited.
17. With a controlled endpoint A and key, change to endpoint B while leaving the replacement key blank; confirm B receives no Authorization value and requires a replacement key.
18. Start once with an explicitly selected missing configuration file and once with malformed/unsafe JSON; confirm Analyze and both builders are disabled and no request silently reaches Copilot.
19. In a disposable synthetic session, remove a required scan artifact and then introduce a malformed nonblank event record; confirm Analyze and both builders fail before the controlled endpoint receives a request.
20. In disposable fixtures, attempt captured-source/retained-frame traversal and redirected-root cases, then tamper persisted Skill/Automation output paths or targets; confirm no provider read or write escapes the authorized roots.
21. Hold post-processing or a provider workflow open, attempt to delete that session and to switch providers, and confirm both operations are refused until the shared lease releases.
22. After each provider switch, open Analyze, Skill planning, and Automation planning and confirm the visible destination/model/frame or no-screenshot disclosure matches the active provider before proceeding.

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
Build/compliance/audit: commands / exits / findings
Manual steps: PASS | FAIL | NOT RUN per item
Packaging/signing: PASS | FAIL | NOT RUN
Secret/log/debug inspection: PASS | FAIL | NOT RUN
Known limitations:
Readiness: DEVELOPMENT PREVIEW | RELEASE CANDIDATE | PRODUCTION READY
Reviewer:
```
