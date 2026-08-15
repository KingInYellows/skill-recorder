# Provider Architecture

Status: **DEVELOPMENT PREVIEW**. The provider boundary and its deterministic tests are implemented, and a local Windows x64 package has been built and verified. Live-provider, macOS packaging/privacy, signing/notarization, reproducibility, and full manual smoke evidence remain separate release gates.

## Status vocabulary

- **Verified** means deterministic repository tests exercise the behavior without a live service.
- **Expected** means the implementation follows the named provider or protocol contract, but no current live-service result is recorded.
- **Untested** means the path exists but has not passed the relevant live, GUI, platform, or packaging check.
- **Unsupported** means the adapter rejects or does not implement the capability.
- **Deferred** means the architecture leaves room for the capability, but it is outside this version.

These labels are deliberately narrower than “compatible.” A passing fake-provider test does not prove that every service advertising OpenAI compatibility behaves the same way.

## Ownership boundary

Business workflows depend on contracts owned by this repository in `electron/agent-runtime/types.ts`. They do not import provider SDK types.

```text
Describer ─────────────┐
Skill Builder ─────────┼─> AgentRuntime / AgentSession / AgentTool
Automation Builder ────┘                │
                                        ├─> Copilot adapter ─> Copilot SDK
                                        └─> Chat Completions adapter ─> native fetch
```

The sole production composition point is `electron/provider-runtime.ts`. `electron/agent-runtime/copilot-runtime.ts` is the only new production module that imports `@github/copilot-sdk`; the OpenAI-compatible adapter has no OpenAI SDK dependency.

## Repository-owned contracts

`AgentRuntime` exposes a provider ID, capabilities, connection check, optional model listing, session creation, and disposal. `AgentSession` exposes a stateful `run`, `abort`, and `dispose`. A run has a total wall-clock timeout and an optional caller `AbortSignal`.

Every `AgentTool` has an exact JSON Schema, receives `unknown` input, and receives a cancellation/correlation context containing the provider, tool name, tool-call ID, and signal. The adapters validate arguments before invoking a handler.

At least one supplied tool must have `completesRun: true`. Only a successful, validated call to such a tool completes a run. Assistant prose, an idle provider, or an ordinary tool result cannot become an Analysis, Skill, or Automation.

Verified invariants:

- Tool names are unique and the session receives only its workflow's explicit custom tools.
- Unknown, malformed, schema-invalid, and disallowed tool calls fail closed.
- Tool calls are executed sequentially; no completed side effect is automatically retried.
- Cancellation, deadlines, session disposal, and runtime disposal reach custom-tool contexts.
- Stateful sessions retain only their own conversation; failed OpenAI-compatible turns roll history back to the pre-turn checkpoint.
- Provider-facing failures are translated to stable categories without retaining raw response bodies or URLs as error causes.
- Provider-bound Analyze and builder turns cannot begin without a fresh main-process scan/redactor; strict scan failure blocks the turn.

Stable error codes are `aborted`, `authentication_required`, `connection_failed`, `invalid_configuration`, `model_unavailable`, `provider_error`, `rate_limited`, `session_failed`, `timeout`, and `tool_failed`.

## Provider adapters

| Behavior | GitHub Copilot | OpenAI-compatible |
| --- | --- | --- |
| Default provider | **Verified** in settings tests | Not the default |
| Production transport | Copilot SDK | Native `fetch` |
| Authentication | Existing Copilot CLI/SDK state | Optional Bearer API key |
| Protocol | SDK session protocol | Chat Completions only |
| Models | SDK discovery; first enabled vision model selected when no override is supplied | Exact manual model ID; listing returns that configured model |
| Stateful sessions | **Verified** with injected SDK ports | **Verified** with deterministic fetch responses |
| Tool surface | Source-qualified `custom:<name>` allowlist; built-in, MCP, host, memory, skills, and plugin surfaces disabled | Exact OpenAI function schemas; unknown names rejected locally |
| Vision capability | Adapter selects an enabled vision model when available | Explicit `vision` opt-in; false by default |
| Live service | **Expected**, not proven by unit tests | Service-specific behavior is **untested** unless separately recorded |

The Copilot adapter starts the SDK in `empty` mode and preserves the normal Copilot home/authentication location (`COPILOT_HOME` or the user's `.copilot` directory). It disables config discovery, default instructions, extensions, MCP apps and servers, skills, plugins, host Git operations, remote sessions, memory, session storage, file hooks, telemetry, and other ambient features. SDK startup, model discovery/session creation, late completion, cancellation, and cleanup races are bounded and quarantined.

The OpenAI-compatible adapter sends `system`, `user`, `assistant`, and `tool` messages. It uses OpenAI-style function definitions and pairs any accepted tool-result images with the preceding tool calls in a later user message. It requires a submission tool and rejects a prose-only response.

Default OpenAI-compatible limits:

| Budget | Default |
| --- | ---: |
| Model turns per workflow run | 16 |
| Tool calls per model turn | 8 |
| Repair attempts | 2 |
| Connection check | 15 seconds |
| Encoded request | 20 MiB |
| Streamed response | 2 MiB |
| One tool's text result | 1 MiB |
| Images in one tool result | 8 |
| Images in one run | 16 |
| One decoded image | 4 MiB |
| Decoded images in one run | 12 MiB |

The production settings surface does not expose limit overrides. Hard ceilings in the adapter prevent an injected configuration from making these limits unbounded.

## Workflow integration

The configured provider runtime is shared by the provider-assisted stages:

1. initial recording analysis;
2. stateful analysis feedback and revision;
3. Skill plan proposal and refinement; and
4. Automation plan proposal and refinement.

Each provider-assisted workflow constructs its own exact tool set. Text-only analysis sessions omit both frame-listing and frame-reading tools; builder sessions never receive screenshot tools. Skill output remains provider-neutral: the active analysis provider does not choose the target agent format or placement. After human review, the repository renders both the generic Agent `SKILL.md` and Automation from the exact edited plan without another model call. That deterministic boundary preserves reviewed step order, values, and capabilities instead of accepting new post-review model prose. Installed Skill paths and Automation export paths are canonically contained beneath their configured roots, including ownership markers and symlink/junction checks.

## Artifact format, placement, and delivery

The Agent Skill artifact format and its placement are independent. The artifact is a
host-neutral `SKILL.md` package; the user chooses the destination before Skill planning:

| Placement ID | Host and scope | Destination root |
| --- | --- | --- |
| `copilot-user` | GitHub Copilot, current user | `~/.copilot/skills/<skill-name>/` |
| `codex-user` | Codex / ChatGPT desktop, current user | `~/.agents/skills/<skill-name>/` |
| `codex-repository` | Codex, explicitly selected repository | `<repository>/.agents/skills/<skill-name>/` |
| `export` | Portable/manual compatibility gate | `<selected-folder>/<skill-name>/` |

Codex-targeted and portable Agent Skill packages may also contain deterministic optional
`agents/openai.yaml` metadata. Its display name, description, and implicit-invocation policy
help the host present and select the Skill. They do not grant tools, enforce an allowlist,
confine filesystem reads, or otherwise provide runtime isolation. Runtime permissions remain
the responsibility of the host that executes the Skill. See the
[OpenAI Agent Skills documentation](https://learn.chatgpt.com/docs/build-skills) for the
host discovery and invocation contract. Codex supports explicit selection through `/skills`
or `$skill-name` and implicit selection from the Skill description; native ChatGPT uses the
`@` picker for explicit selection.

The renderer sends the selected placement with the build request, but no destination path
or package bytes cross back into the apply request. After the user finishes editing the full
plan, a local deterministic preview reports host, scope, canonical destination, operation,
compatibility, warnings or refusal, and the exact SHA-256 hash and byte count of every file.
Apply accepts only the opaque, expiring preview ID and first presents a native confirmation.
A package collision is refused unless its ownership marker proves that Skill Recorder owns
the exact delivery; owned packages can be updated transactionally. Reveal and removal accept
only a persisted delivery ID, and removal requires an in-renderer confirmation followed by a
native confirmation. These controls do not add a post-review provider turn.

## Capability decision — 2026-08-14

| Route | Current evidence | Status and boundary |
| --- | --- | --- |
| **A. Standalone Agent Skills** | Deterministic render, preview, ownership, and placement tests pass. An authenticated Codex CLI `0.147.0` smoke used a temporary repository and passed explicit invocation, implicit invocation, negative non-invocation, and structured completion. No user-root write was made. | **Live/local proof for Codex CLI.** Native ChatGPT remains the authoritative manual acceptance gate; it was not mutated or claimed as live-verified. |
| **B. Codex provider runtime** | The [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk), [App Server](https://learn.chatgpt.com/docs/app-server), and CLI paths were evaluated. The CLI smoke exposed ambient capabilities and could read a synthetic file outside the repository root even under the tested restrictions. No exact custom-tools-only allowlist was found. | **Deferred.** No Codex runtime adapter is composed because the repository cannot prove the same explicit tool surface and read containment as its provider contract. Skill placement targeting Codex does not change this decision. |
| **C. MCP-backed ChatGPT app** | The [ChatGPT app workflow](https://learn.chatgpt.com/use-cases/chatgpt-apps) requires a separately operated MCP server and may require widget, deployment, authentication, and review work. | **Optional/deferred.** Standalone Agent Skills satisfy the required Codex/ChatGPT delivery path without adding this service boundary. |

## Provider switching

`electron/provider-controller.ts` stages and connection-tests a replacement runtime before activation. A shared main-process operation gate closes the race in both directions: switching is refused while a workflow scan/turn or deletion is active, and workflow entry points refuse to start while switching is in progress. Idle conversations are disposed, all consumers are synchronously switched to one runtime identity, settings are committed only after activation, and partial failures roll consumers back. There is no custom-to-Copilot fallback or cross-provider conversation reuse.

An invalid or explicitly missing startup configuration composes a fail-closed unavailable runtime: Provider settings remains usable for repair, but Analyze and builder entry points cannot send data. Copilot is selected automatically only for a genuine first run without an explicit configuration. Persisted and environment credentials are bound to their initial canonical Chat Completions endpoint, so an endpoint A credential is never reused for endpoint B.

All provider and full-session IPC is authorized only for the currently live Library window. Other renderers cannot analyze, build, list or mutate sessions, read/test/save/reload provider settings, open export dialogs, or reveal persisted paths. Provider settings and workflow progress are sent only to that Library renderer rather than broadcast application-wide. The Recorder receives only a strict `{total, pending}` aggregate through its own exact-window channel. Provider-bound renderer inputs are strict-parsed and byte/count-bounded before a session lease, scan, or prompt is created.

The transition matrix Copilot to custom, custom endpoint A to B, and custom to Copilot is **verified** with deterministic runtimes. A real provider switch in the packaged GUI is **untested** until the manual smoke plan in [testing-custom-provider.md](testing-custom-provider.md) is completed.

## Connection checks

- Copilot checks SDK startup/authentication state. This is **verified with injected ports** and **expected with a real signed-in account**.
- A custom text endpoint receives a harmless forced function-call probe containing a public synthetic nonce.
- With custom vision enabled, the same probe includes a public 1-by-1 PNG and requires the expected function call afterward.
- No connection check reads or records a user session. The vision probe proves transport and the following tool call, not the model's visual quality.

## Unsupported and deferred capabilities

Unsupported in this version:

- Responses API;
- Anthropic's native Messages protocol;
- Azure OpenAI deployment-specific URL/query conventions;
- endpoint redirects;
- remote plaintext HTTP;
- automatic provider fallback; and
- provider-native, MCP, shell, browser, Git, filesystem, or network tools not explicitly supplied as repository custom tools.

Deferred:

- additional protocol adapters;
- Codex CLI, SDK, or App Server as a provider runtime until an exact custom-tools-only surface and required read containment can be demonstrated;
- network model discovery for custom endpoints;
- explicit private-network plaintext opt-in; and
- vendor-specific compatibility profiles.

## Development Preview release blockers

The capability evidence above does not promote this fork beyond **DEVELOPMENT PREVIEW**.
In addition to live-provider, packaged-platform, signing/notarization, reproducibility, and
manual-smoke gates described elsewhere, release remains blocked on:

- bounding whole-file decode memory for long audio;
- pinning Whisper assets to an immutable revision with a reviewed size/SHA manifest; and
- verifying independently distributed source archives against a published digest.

Configuration and endpoint rules are in [provider-configuration.md](provider-configuration.md). Security boundaries are in [threat-model.md](threat-model.md), and the capture-to-provider path is in [privacy-and-data-flow.md](privacy-and-data-flow.md).
