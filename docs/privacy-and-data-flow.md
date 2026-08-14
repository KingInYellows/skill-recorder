# Privacy and Data Flow

Status: destination metadata, custom vision default-off behavior, strict provider-bound artifact scanning, scan/detector failure blocking, local frame redaction/withholding, and bounded adapter transport are **verified** with deterministic tests. The renderer disclosure is implemented and statically reviewed; its packaged-GUI behavior, redaction accuracy, live-provider retention, and sanitized smoke results remain **untested** unless a separate dated record says otherwise.

Redaction reduces exposure; it does not prove that all secrets or personal data were found. Do not analyze a recording containing passwords, access tokens, API keys, credentials, customer data, or other material that must not leave the machine.

## Destination disclosure

Before Analyze and before the initial Skill or Automation planning turn, the Library shows one of:

- **GitHub Copilot cloud**;
- **Local loopback endpoint**, plus the sanitized origin and exact model; or
- **Custom remote HTTPS endpoint**, plus the sanitized origin and exact model.

The Analyze disclosure also says whether visual frames may be sent. Builder disclosure identifies the planning destination/model and states that builders receive locally masked text but no screenshot tools. The settings page repeats the active provider, model, endpoint class/origin, and image state. The disclosed custom origin contains no credential, query, fragment, or deployment path.

“May be sent” describes the provider capability. A frame still must pass the mandatory local protection path before any pixels are returned to the adapter.

## End-to-end flow

```text
record locally
  -> retained session files
  -> on-device transcription and deterministic correlation
  -> mandatory local sensitive-text scan
  -> text masking + frame redaction or withholding
  -> exact workflow tools
  -> active disclosed provider
  -> validated submission
  -> human review/edit
  -> provider-assisted plan (when applicable)
  -> deterministic policy enforcement and export
```

Recording does not itself call the provider. Provider transmission starts when the user chooses Analyze, tests a connection, or continues a provider-assisted analysis/build workflow.

## Data that can reach the active provider

During analysis, the model can request only the workflow tools it was given. Those tools can return bounded views of:

- the correlated timeline;
- window and document titles;
- URLs and host metadata;
- clipboard previews/counts represented in the recording events;
- terminal/application event details;
- locally transcribed narration;
- retained frame metadata; and
- locally redacted frame bytes, only for a vision-capable session.

The provider also receives repository-authored system instructions, workflow prompts, tool schemas, prior messages in that same stateful session, tool results, and user-entered analysis/plan feedback. User-entered feedback is part of the provider prompt; do not place secrets in it.

Skill and Automation planning can receive the approved analysis, deterministic timeline summaries, and human feedback. A fresh mandatory session scan supplies the text redactor before every planning/refinement call; `get_analysis`, `get_timeline`, and provider-bound feedback prompts apply that current redactor. After review, both final Skill generation and Automation export are local and deterministic. They consume the exact edited plans, make no post-review provider call, and cannot add prose, steps, values, or capabilities that the user did not review.

## Mandatory pre-send protection

Each initial Analyze and analysis-feedback turn rebuilds its protection context before invoking the provider. Skill and Automation planning/refinement entry points also require a fresh text-scan result before a provider session can be created or resumed. Final Skill and Automation creation are local-only and therefore do not run a provider scan or resume a provider session:

1. `scanSession` runs on-device over captured textual evidence.
2. Detected raw values are bound to a redactor used by outgoing timeline, event, and narration tool results.
3. If the mandatory scan throws, the workflow is blocked and the user receives a generic message stating that nothing was sent to the provider/for analysis.
4. When advanced image protection is disabled, frames are withheld; they are not sent raw.
5. When advanced image protection is enabled, the local OCR/redaction model must become ready. A setup/readiness failure blocks analysis.
6. Every selected frame passes through the active redactor. Invalid paths, a null redaction result, or an exception withhold that frame.
7. Only the returned redacted bytes can be encoded for the provider.

Builder read tools recursively mask every string field before JSON serialization, including approved-analysis text and timeline titles, URLs, terminal commands, markers, and summaries. Production builder APIs have no implicit identity redactor; explicit identity functions exist only in synthetic tests/evals whose fixtures contain no user recording.

Deterministic tests use distinct raw and redacted sentinels to prove that an unavailable redactor returns no image and an active redactor returns only the protected bytes. This proves the code boundary, not the detection quality of OCR or secret scanning.

The report-only scanner remains defensive for local UI use, but it is not the authorization gate for transmission. Provider-bound scanning requires readable session, event, and bundle artifacts; scans every string in bundle and any persisted analysis in addition to events/narration; and blocks the call when a required artifact, present optional artifact, or detector is unreadable. A successful scan is still not proof that every secret was detected, which is why the UI warns against analyzing recordings that may contain secrets.

## Text-only and vision behavior

For a text-only custom provider:

- `list_frames` and `get_frames` are not exposed;
- no image data is added to a request;
- the model is told that frames are unavailable; and
- timeline, events, and narration remain available after local masking.

For custom vision:

- the user must opt in;
- the endpoint/model must pass a synthetic image/function-call connection check;
- only JPEG, PNG, WebP, or GIF results with matching magic bytes are accepted by the adapter;
- image count, decoded per-image size, aggregate decoded size, encoded request size, and response size are bounded; and
- base64 is never included in adapter errors.

Copilot is disclosed as cloud and its adapter is vision-capable. It attempts to select an enabled vision model automatically, but the same application-level frame redaction/withholding policy applies before a custom frame tool can return pixels.

## Credentials and endpoint metadata

For a custom provider, an optional API key is used only as the request's Bearer authorization value. It is held in the Electron main process from environment or OS-backed `safeStorage`, and is bound to one exact canonical Chat Completions endpoint so a renderer-selected endpoint change cannot reuse or exfiltrate it. It is not part of the ordinary JSON configuration and is not returned to the renderer.

The adapter rejects credential-bearing URLs, query strings, fragments, CR/LF, insecure remote HTTP, and all redirects. User-facing runtime errors use fixed messages and do not retain raw endpoint errors as `cause`. The code caps streamed responses before JSON parsing, so an endpoint cannot force an unbounded `response.json()` read.

Copilot authentication is owned by the Copilot SDK/CLI state. Selecting a custom provider does not intentionally alter Copilot authentication.

## Local persistence and diagnostics

Local session storage can contain the original recording, captured event details, narration/audio artifacts, extracted frames, analysis, plans, and exports. These local files remain sensitive even when a text-only provider is selected. Captured-source and retained-frame paths are canonically confined to their session before provider reads; installed Skill and Automation paths are likewise confined to their configured roots. A user-selected Skill download directory is an explicit export destination rather than an implicit persisted-path authority.

The non-secret provider file contains provider ID, protocol, Base URL, model, and vision flag. Its separate secret envelope contains a version, the plaintext canonical endpoint binding, and encrypted ciphertext; the API-key value itself is encrypted. A renderer-safe snapshot contains `hasApiKey` and its source, never the value, and provider-settings snapshots are available only to the live Library renderer.

Normal provider errors are metadata-only and sanitized. The Copilot adapter disables SDK/CLI logging and installs a narrowly scoped filter for the exact stderr prefixes used by the reviewed SDK version; this prefix contract must be re-audited on every SDK update. Offline Whisper disables Transformers/ONNX logging before model work, and the macOS active-window adapter discards child diagnostics and converts parse failures to static errors. Debug-bundle policy and its negative tests are documented in [threat-model.md](threat-model.md) and `electron/debug-bundle.test.ts`. Do not attach recordings, screenshots, request/response bodies, narration, configuration secrets, or exported debug data to an issue without inspecting and sanitizing it.

## Connection-test data

The custom connection test does not read a recording. It sends:

- a short system statement identifying a synthetic test;
- a public fixed nonce;
- the exact connection-probe tool schema; and
- when vision is enabled, a public fixed 1-by-1 PNG.

The response must contain the expected tool call and schema-valid nonce. The result proves basic transport and function-calling behavior. It does not prove privacy policy, provider retention, model quality, or that arbitrary user images will be understood.

The Copilot connection check starts the SDK and checks its reported connection/authentication state. A real-account check contacts Copilot infrastructure but does not read a recording.

## Responsibility boundary and residual risk

- A selected remote endpoint receives the data described above and can retain, inspect, or misuse it according to its own policy. Skill Recorder cannot enforce that operator's retention promises.
- A malicious provider can return hostile text/tool calls, but the local runtime still restricts names, schemas, budgets, and completion tools.
- Prompt injection may exist in captured text or imagery. It cannot grant an undeclared provider-native tool, but it can influence model output within the supplied workflow; human review remains mandatory.
- Redaction may miss sensitive material. Frame withholding and scan failure are fail-closed controls, not a guarantee of perfect detection.
- An attacker controlling the user's OS account may read local recordings or use credentials through the running application; OS-account compromise is outside this boundary.
- Live compatibility and privacy behavior are service/model/version-specific and **untested** until the smoke record names them.

See [provider-configuration.md](provider-configuration.md) for endpoint and credential rules and [testing-custom-provider.md](testing-custom-provider.md) for safe manual validation.
