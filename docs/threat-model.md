# Threat Model

## Overview

Skill Recorder is a local Electron application that captures a user's activity, derives structured evidence, asks a configured model provider to analyze that evidence, and turns a human-reviewed plan into a Skill or Automation export. The application is privacy-sensitive even when it runs locally because recordings can include credentials, customer data, terminal activity, and other private context. A configured remote model endpoint is a separate data destination and must be treated as potentially malicious or compromised.

The primary security objective is to preserve user control across this flow:

```text
capture -> local processing/redaction -> disclosed provider -> validated model tools
        -> human review/edit -> deterministic package + strict local scan
        -> main-owned preview/native confirmation -> bounded transactional placement
```

Generated content is untrusted. Model prose is not a completion boundary; only a workflow-supplied submission tool whose payload passes deterministic validation may produce an Analysis, Skill, or Automation.

## Threat Model, Trust Boundaries, and Assumptions

### Assets

- Screen recordings, retained screenshots, and extracted/redacted frames
- Window and document titles, URLs, clipboard previews, and terminal activity
- Voice narration, audio segments, and transcripts
- Analyses, feedback history, approved plans, generated Skills, and generated Automations
- Skill placement previews, ownership manifests, per-file hashes, and delivery registry records
- API keys, provider configuration, model identifiers, and endpoint metadata
- Debug diagnostics, session files, output locations, and local filesystem paths
- Application integrity, provider-selection state, and GitHub Copilot authentication state

### Trust boundaries

1. **Captured applications and session files -> local parsers.** Window text, URLs, events, manifests, transcripts, and frames may be malformed, prompt-injected, oversized, or tampered with after capture.
2. **Renderer -> Electron main process.** The renderer is not trusted to select arbitrary paths, reveal secrets, supply valid schemas, or authorize provider switching during active work. Every IPC payload needs main-process validation.
3. **Electron main process -> configured provider endpoint.** Requests cross a privacy and network boundary. Endpoint configuration, redirects, authorization routing, sizes, timeouts, and destination disclosure are security decisions.
4. **Business workflow -> provider runtime.** Describer and builders must not inherit provider-native capabilities. They provide an exact custom-tool set through repository-owned contracts.
5. **Model output -> custom tools.** Tool names, JSON arguments, image requests, and final submissions are hostile input. Unknown tools, malformed arguments, excessive loops, and unauthorized capabilities fail closed.
6. **Human-approved plan -> deterministic package.** The final Skill or Automation cannot broaden approved capabilities, fixed values, steps, order, trigger, or destination. A final local package scan is a separate fail-closed boundary from provider-bound session redaction.
7. **Renderer request -> main-owned preview and native confirmation.** The renderer may request an allowed placement and receive a public preview plus opaque token, but it does not own the cached plan, bytes, resolved path, or confirmation. Apply accepts no renderer-supplied replacement plan or path.
8. **Configuration file -> settings store.** Hand-edited JSON may be malformed, oversized, or partially written. A failed reload must not replace the last valid active configuration.
9. **Secret store -> runtime.** API keys belong only in process memory or Electron secure storage. They do not cross renderer IPC or enter normal JSON, logs, diagnostics, errors, tests, or build artifacts.
10. **Fork source -> external reference implementation.** Reference code is untrusted review material; branding, download URLs, release claims, dependency changes, and security behavior require independent review and provenance.
11. **Build/install scripts -> downloaded dependencies.** Lockfile integrity, reviewed install scripts, immutable native sources, licensing, packaging, and CI artifacts are supply-chain boundaries.

### Actors and attacker-controlled inputs

- A malicious or compromised OpenAI-compatible endpoint can return arbitrary status codes, response bodies, assistant content, tool calls, tool arguments, and redirects.
- Prompt-injected text or imagery can try to persuade a model to call undeclared tools, disclose secrets, alter approved steps, or choose output paths.
- A compromised renderer can invoke IPC with malformed objects, traversal strings, oversized values, stale/foreign preview tokens, or attempts to replace a reviewed plan or destination after confirmation.
- A local attacker with write access to session/config/output files can tamper with JSON, ownership manifests, package bytes, exported paths, encrypted-secret envelopes, or frame paths, and a same-account process can try to race filesystem checks.
- A dependency or reference fork can introduce install-time behavior, data exfiltration, misleading branding, or unsafe release configuration.

The operating user controls the selected provider, endpoint, model, reviewed plan, explicit Skill placement, export destination, and whether visual evidence may be transmitted. Skill capability and invocation metadata describe expected host compatibility; they are not a runtime sandbox or proof that the destination host enforces those capabilities. The application cannot guarantee that redaction finds every secret, that a third-party endpoint keeps data private, or that every service advertising OpenAI compatibility implements the same protocol behavior.

### Security invariants

- GitHub Copilot remains the default and custom-provider failure never silently falls back.
- Provider-native/default host tools are never exposed; each workflow supplies only named custom tools.
- A validated submission tool is the only successful run completion boundary.
- Final Skill content and `allowedTools` are rendered deterministically from the exact human-edited plan, including when the approved capability set is empty; there is no post-approval model submission.
- The reviewed Skill package contains exact deterministic `SKILL.md` bytes and, only for Codex placements and portable Agent Skill exports, deterministic `agents/openai.yaml` metadata. The OpenAI metadata is presentation/invocation metadata, not an enforcement boundary.
- Preview strictly validates and locally scans the final package before any write; apply revalidates and rescans the same main-owned cached bytes immediately before mutation. Detection or detector failure leaves the destination and registry untouched and makes no provider call.
- Skill placement is explicit: GitHub Copilot user (`<home>/.copilot/skills`), Codex user (`<home>/.agents/skills`), Codex repository (`<repository>/.agents/skills`), or a user-selected existing local export folder.
- A one-use, expiring preview token binds the session, exact plan/package, resolved destination, ownership result, and registry state. A cancel-default native main-process dialog presents the canonical destination and every final file hash before apply.
- Version-2 Skill ownership manifests bind session/slug/placement/host/scope, canonical-root hash, per-file SHA-256/length, and aggregate package fingerprint. V2 update, reveal, and remove require the exact unchanged prior direct-child package; unowned collisions and altered trees fail closed. A narrowly validated legacy v1 reveal remains read-only and cannot authorize update/removal.
- Package install/update/removal uses a private same-filesystem workspace for verified staging, backup/quarantine, rename, cleanup, and registry-coordinated rollback. Live user/repository workspaces are beside the skills root but remain inside the allowed base; manual export workspaces are hidden wrappers inside the selected export root, with complete package trees nested below the wrapper rather than directly discoverable as export packages. Apply re-inspects after confirmation, but the code does not claim isolation from a same-account process racing individual filesystem operations.
- Automation export is deterministic from the human-edited plan, ignores provider-proposed target-model overrides, and makes no final model call.
- Text-only provider sessions receive neither frame tools nor image data.
- Every provider-bound Analyze or builder entry point obtains a fresh strict main-process scan/redactor; missing or unreadable required evidence and detector failure block transmission.
- Provider changes are blocked while any workflow is active and are activated atomically across workflows; old sessions are disposed before they can be reused.
- Remote endpoints use HTTPS; plaintext HTTP is loopback-only by default; credentials, query strings, fragments, cross-origin redirects, and authorization forwarding are rejected.
- Persisted/environment API keys never enter renderer-visible objects; a replacement typed by the user exists transiently in that Library renderer and crosses only the authorized save/test request. No API key belongs in ordinary configuration, logs, errors, or debug bundles.
- A stored or environment API key is bound to one canonical Chat Completions endpoint and is never reused after a Base URL change.
- Only the live Library renderer may invoke provider/full-session IPC or receive provider workflow/settings state; Recorder receives only a strict aggregate count through its own exact-window channel.
- Provider-bound renderer inputs are strict-parsed and bounded before any session lease, scan, or prompt construction; workflow/diagnostic catches never log arbitrary thrown data.
- Captured-source/retained-frame manifests, installed Skill paths, and Automation export paths remain within their explicitly permitted roots after canonical resolution and per-session ownership validation. Skill placement additionally rejects leading/trailing-whitespace destinations rather than trimming them, lexical UNC/device and POSIX double-slash network paths, link/junction components, unsafe repository roots, portable name collisions, and non-independent package files. It does not claim to identify a mapped drive or mounted network filesystem from its backing transport.
- A Codex provider/runtime adapter remains disabled until its effective filesystem policy meets the session/repository isolation requirement; Skill export and host discovery do not imply runtime-adapter authorization.
- Request, response, turn, tool-call, repair, image, and time budgets are finite.

## Attack Surface, Mitigations, and Attacker Stories

| Surface / attacker story | Required mitigation | Code and deterministic evidence |
| --- | --- | --- |
| Endpoint uses DNS/URL ambiguity, credentials, CRLF, query/fragment, insecure remote HTTP, or a redirect to steal auth | Platform URL parsing, normalized Chat Completions path, HTTPS remote/HTTP loopback policy, credential/query/fragment rejection, manual redirect rejection, same-origin authorization | `electron/agent-runtime/openai-compatible-runtime.ts` and its ordinary test suite |
| Endpoint sends oversized/invalid JSON, endless tool calls, malformed arguments, or prose without submission | Request/response caps, total deadline/cancellation, bounded turns/tool calls/repairs, strict assistant/tool parsing, submission-only completion | Runtime contract and OpenAI-compatible tests under `electron/agent-runtime/` |
| Model asks for shell/network/browser/filesystem tools not supplied by the workflow | Repository-owned `AgentTool` contract and exact per-session map; unknown names fail closed; Copilot adapter disables default tools | Copilot/OpenAI adapter tests plus workflow integration tests |
| Model widens or rewrites final Skill content after human approval | Remove the post-approval model turn; render the exact visible/editable plan locally; validate tools/tokens and YAML-safe output | `common/skill.ts`, Skill Builder finalization, workflow/UI authority tests |
| Reviewed Skill bytes contain a credential-shaped value, or the final detector fails | Strictly scan every deterministic package file during read-only preview and rescan the exact cached bytes before mutation; detection and scanner failure are static fail-closed errors with no provider turn or partial write | `electron/skillbuilder/builder.ts`, `electron/provider-workflows.integration.test.ts`, provider-text-redaction tests |
| Compromised renderer changes a plan/path after review or bypasses the visible confirmation | Cache plan, bytes, resolved destination, registry fingerprint, and ownership preview in main; expose only a one-use token/public summary; show a native cancel-default dialog with exact hashes; apply accepts only session ID/token | `electron/ipc.ts`, `electron/skillbuilder/builder.ts`, `common/ipc-security.test.ts`, placement tests |
| Model or tampered state changes Automation output, target model, or path | Build from the human-edited plan without another model turn; omit provider-authored target-model overrides; bind reuse to a per-session marker under the canonical automation root | `common/automation.ts`, `electron/automationbuilder/builder.ts`, deterministic/path tests |
| Tampered or incomplete capture artifacts bypass masking before Analyze/build | Require a fresh strict provider-bound scan of required session/event/bundle artifacts, all present optional JSON, and every string field; reject malformed records and detector failures before runtime use | `electron/sensitive/scanner.ts`, `electron/sensitive/provider-text-redaction.ts`, builder redaction and scanner tests |
| Text-only provider receives frames despite configuration | Do not create frame tools, state limitation in instructions/UI, and reject binary image results when vision is disabled | Describer tool construction, runtime capability tests, positive/negative workflow tests |
| Non-Library renderer reads/mutates full sessions, starts provider work, opens a privileged dialog, or receives provider state | Authorize every provider/full-session handler against the current live Library `webContents`; route progress/settings only there; expose only strict Recorder counts through its exact window | `electron/library-ipc.ts`, provider-settings IPC, `electron/session-counts.ts`, and ordinary authorization tests |
| Compromised Library sends malformed/oversized provider feedback | Strict bounded IPC schemas reject unknown keys, wrong types, excess nodes/counts, and oversized strings before leases, scans, or prompts | `common/ipc.ts`, `electron/ipc.ts`, `common/ipc-security.test.ts` |
| Compromised renderer changes endpoint while leaving the key blank | Bind secure/environment keys to the initial canonical endpoint; an A-to-B change receives no old Authorization value and requires re-entry | `electron/provider-settings-store.ts` A-to-B negative tests |
| Hand-edited settings break the active runtime or partially switch workflows | Versioned strict schema, byte cap, atomic write, retain last valid config, stage replacement before one activation, block while busy, dispose old sessions | Settings-store and provider-manager transition tests |
| Invalid explicit startup settings silently route intended custom data to Copilot | Compose a fail-closed unavailable runtime while keeping settings repair available; reserve Copilot default for genuine first run | Settings-store blocked-startup tests and `electron/main.ts` composition |
| Provider/body/secret leaks through diagnostics or dependency stderr | Stable sanitized error categories; metadata-only logging and debug bundles; disable Copilot/Transformers logs; filter the reviewed Copilot SDK's exact stderr prefixes; replace the macOS dependency parser that logs captured stdout; recognizable-secret negative tests | Runtime errors, `electron/agent-runtime/copilot-stderr-filter.ts`, `electron/collectors/macos-active-window.ts`, Whisper logger setup, crash/debug tests |
| Tampered session/frame/output paths escape allowed roots | Session-id schema plus lexical and real-path containment for captured-source manifests, retained frames, installed Skills, and Automations; refuse edge-whitespace reinterpretation, lexical UNC/device and POSIX double-slash network paths, redirected roots/targets, link/junction chains, unsafe repository roots, and non-regular output files | Session, frame, Skill-placement/export, and Automation-export tests |
| Existing same-name package is adopted, overwritten, revealed, or removed without ownership | Refuse portable Unicode/case-equivalent collisions; require a strict v2 marker, registry identity, canonical direct-child target, exact file set, independent regular files, per-file hashes, and aggregate fingerprint for every v2 owned operation. Keep legacy v1 reveal read-only and separately validated | `electron/skillbuilder/owned-skill-package.ts`, `electron/skillbuilder/builder.ts`, and adversarial export-path/reveal tests |
| Failure between package replacement and registry commit loses or partially updates the prior package | Verify staging in a private same-filesystem workspace that stays inside the selected allowed base, keep live-host workspaces outside their skills root and manual-export package trees below a non-package wrapper, roll back on registry failure, and clean the workspace after finalize/rollback | Owned-package fault-injection and registry rollback tests |
| Codex `read-only` sandbox is assumed to isolate Skill Recorder sessions from a runtime adapter | Keep the adapter deferred. The 2026-08-14 smoke used only random synthetic outside-repository sentinels and observed at least one read, despite explicit/implicit/negative activation passing | `scripts/smoke-codex-skill.mjs`; no real session or repository path was exposed |
| Delete races post-processing or active provider/mutation work | Per-session post-processing state plus a shared operation/deletion lease; deletion and leased work exclude one another until the holder releases | Recorder, session-operation-gate, and IPC lifecycle tests |
| Compromised reference, dependency, or mutable CI action changes product identity/supply chain | Manual per-commit review, no wholesale merge, immutable source/action SHAs, candidate-SHA installer CI, minimal dependency delta, lockfile/compliance/install gates | `docs/reference-port-review.md`, `docs/reference-attribution.md`, pinned workflow actions, compliance suite |

The mapping table is a release checklist as well as a design statement: a mitigation is not considered delivered until the named implementation and deterministic evidence exist and pass.

### Out-of-scope and residual risks

- A user who intentionally configures a remote HTTPS endpoint authorizes transmission to that disclosed origin; the application cannot enforce the endpoint operator's retention policy.
- Redaction reduces exposure but cannot guarantee detection of every secret or personal datum. The destination disclosure must state this limitation.
- An attacker who already controls the user's operating-system account can access recordings and may be able to use the user's provider credentials through the running process; OS account compromise is not solved here.
- Live-provider semantic quality and every vendor-specific compatibility quirk cannot be proven by the deterministic fake-provider suite. Supported protocol behavior and actually tested services must be documented separately.
- The 2026-08-14 Codex CLI smoke proves explicit and implicit repository-skill discovery plus a negative near-match control for that CLI/account/version only. It does not prove native ChatGPT desktop discovery, capability enforcement, or safe provider-runtime containment.
- The same smoke observed a random synthetic outside-repository sentinel through the CLI's `read-only` sandbox. No real session/repository path was exposed, but a Codex runtime adapter is deferred until a stronger isolation design and repeatable negative containment evidence exist.
- Exact v2 ownership checks and the second post-confirmation inspection reduce filesystem races, but another process with the same OS-account authority may still race individual path checks and renames. There is no stable directory-handle lock or separate-principal boundary; same-account compromise remains out of scope.
- Lexical UNC/device and POSIX double-slash forms are refused, but a mapped drive or mounted network filesystem can look like an ordinary local absolute path. The current implementation cannot reliably detect that backing transport and does not claim to exclude it.
- Debug-bundle generation is metadata-only and never enumerates or reads session content; deletion therefore cannot race a session read through this path.
- Code signing, notarization, reproducible artifacts, and cross-platform install/update behavior remain release gates outside source compilation.
- The unresolved long-recording memory bound and Whisper revision/hash findings in `security-triage.md` continue to keep the branch at **DEVELOPMENT PREVIEW**.

## Severity Calibration

### Critical

- Release or update infrastructure executes untrusted code for users without meaningful interaction.
- A remotely controlled endpoint or captured prompt gains arbitrary host command/filesystem execution through an unintentionally exposed provider-native tool.
- Credentials or raw captures are silently exfiltrated to a destination other than the one disclosed and selected.

### High

- Final Skill capabilities exceed the human-approved `allowed-tools` set.
- Redirect or endpoint confusion forwards an authorization header or captured evidence to another origin.
- Renderer IPC can retrieve a persisted API key or write an export outside the authorized root.
- A provider switch partially activates, silently falls back, or reuses context across providers.

### Medium

- Unbounded response/tool/image processing causes a practical local denial of service.
- Tampered session metadata traverses into another local path without arbitrary execution.
- Sensitive provider or capture content enters diagnostics that require deliberate user export.
- Deletion races local post-processing and corrupts or recreates a session.

### Low

- Sanitized metadata reveals a coarse endpoint class or model identifier without credentials or captured content.
- A malformed local file causes a clear, recoverable workflow failure without data exposure, boundary escape, or persistent corruption.
- A UI status is confusing but does not change the effective provider, destination, or authorization decision.

Repository: KingInYellows/skill-recorder
Microsoft baseline: c7f2fe4402527a0eb7f4fc1b653bf438229bac61
Fork implementation commits: see `docs/reference-port-review.md`; uncommitted work is not assigned a SHA.
