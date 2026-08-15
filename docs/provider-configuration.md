# Provider Configuration

Status: the strict settings store, secure-key path, endpoint validation, synthetic connection probe, and atomic activation are **verified** by deterministic tests. Individual hosted/local services and packaged-platform credential backends remain **untested** until separately recorded.

## Default behavior

GitHub Copilot is the default on a genuine first run with no explicit provider configuration. Skill Recorder uses the user's existing Copilot authentication and automatically attempts to select the first enabled vision-capable Copilot model. An explicitly selected configuration file that is missing, malformed, or semantically unsafe blocks all provider requests until repaired; it never routes that intended custom workload to Copilot. A user who never opens Provider settings does not need a custom URL, model, or key.

There is no silent fallback. If the selected provider cannot start or complete a workflow, that operation fails visibly.

## Provider selection is separate from Skill placement

Provider settings control only the runtime that analyzes a recording and proposes/refines a
plan. They do not choose the Agent Skill format or its destination. Conversely, selecting a
Codex destination does not switch the planning runtime to Codex and does not require an
OpenAI API key. The supported planning choices remain GitHub Copilot and an explicitly
configured OpenAI-compatible Chat Completions endpoint, with exactly the behavior described
below.

The user chooses a Skill placement before planning: GitHub Copilot user
(`~/.copilot/skills`), Codex user (`~/.agents/skills`), an explicitly selected repository
(`<repository>/.agents/skills`), or a user-selected export directory. The plan remains fully
editable. Preview then renders the package deterministically without a provider call; native
confirmation and ownership checks guard apply, update, and removal. Optional
`agents/openai.yaml` is host presentation/invocation metadata, not provider configuration or
runtime isolation.

Codex CLI, SDK, and App Server are not selectable planning providers in this preview. The
2026-08-14 evaluation found ambient capabilities and an outside-repository read in the CLI
smoke, with no exact custom-tools-only allowlist; that adapter is therefore deferred. See the
[dated capability matrix](provider-architecture.md#capability-decision--2026-08-14) and the
[Agent Skill placement contract](provider-architecture.md#artifact-format-placement-and-delivery).

## Configure in the application

Open the Library and choose **Provider settings**. The panel supports:

- GitHub Copilot or OpenAI-compatible selection;
- Base URL and exact model ID;
- optional API-key replacement or removal;
- custom visual analysis opt-in;
- a synthetic connection test;
- save and activate without restarting;
- active provider/model and sanitized destination disclosure;
- environment-override warnings; and
- opening and safely reloading the non-secret JSON file.

Stored keys are never returned to the renderer. **Show typed value** reveals only the replacement currently in the input field, never a saved key. Provider-settings IPC is accepted only from the currently live Library window; recorder and recording-controls renderers receive neither settings snapshots nor settings-change notifications.

Saving first validates the draft and tests a staged runtime. A shared operation gate refuses switching during pre-send scanning, Analyze, feedback, Skill Builder, Automation Builder, or session deletion, and refuses new workflow work while a switch is in progress. A successful switch clears idle provider conversations so context cannot cross providers.

## Non-secret JSON

The default path is Electron's per-user `userData` directory plus `agent-provider.json`. The application displays the resolved path. `SKILL_RECORDER_CONFIG_FILE` can select another non-secret file before application startup.

The file is strict, versioned JSON. Unknown properties, a file larger than 64 KiB, an unsupported protocol, an unsafe endpoint, or a blank custom model cause reload to fail without replacing the previously active configuration. Writes use a same-directory temporary file and rename, with owner-only modes where the operating system supports them.

Use [the checked-in example](../config/agent-provider.example.json) as the shape:

```json
{
  "version": 1,
  "provider": "openai-compatible",
  "openaiCompatible": {
    "protocol": "chat-completions",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "replace-with-exact-model-id",
    "vision": false
  }
}
```

Do not add `apiKey` or another secret property. The strict parser rejects it.

## Endpoint rules

Only OpenAI-style Chat Completions with function calling is implemented. Configure the API root or the full Chat Completions path:

- `https://models.example.com/v1` becomes `https://models.example.com/v1/chat/completions`.
- `https://models.example.com/v1/chat/completions` is left unchanged.
- `http://127.0.0.1:11434/v1`, `http://localhost:1234/v1`, and `http://[::1]:1234/v1` are permitted loopback examples.

The validator:

- requires HTTPS for every non-loopback host;
- permits plaintext HTTP only for the exact hosts `localhost`, `127.0.0.1`, and `::1`;
- rejects embedded usernames/passwords;
- rejects query strings and fragments;
- rejects control characters, CR/LF, encoded CR/LF, unsupported schemes, and empty/oversized values;
- appends `/chat/completions` only when it is not already the path suffix; and
- sends requests with `redirect: "manual"` and rejects every redirect response.

An HTTP RFC1918 or LAN address such as `http://192.168.1.50:8000/v1` is **unsupported**. Use HTTPS or bind the service to loopback. Azure deployment URLs that require an `api-version` query are also **unsupported** in this adapter.

An API key, when present, is sent only as the Bearer authorization value on the validated request. Because redirects are never followed, it is never forwarded through an adapter redirect to another origin.

## Model and protocol compatibility

Manual model entry is authoritative. Custom model listing does not query `/models`; it returns only the configured model. The endpoint must accept:

- `POST` JSON at the normalized Chat Completions path;
- `system`, `user`, `assistant`, and `tool` messages;
- OpenAI-style `tools` and `tool_choice`;
- function calls with JSON-string arguments; and
- a structured assistant message containing `tool_calls`.

For vision, it must additionally accept inline `data:` image URLs in user content. Supported tool-result image MIME types are JPEG, PNG, WebP, and GIF, with content checked against the declared MIME type and bounded before transport.

| Service family | Status in this repository |
| --- | --- |
| GitHub Copilot | Adapter behavior **verified with fakes**; live sign-in/model operation **untested in this record** |
| OpenAI Chat Completions | **Expected** when the selected model supports required function calling; live service **untested** |
| OpenRouter-style Chat Completions | **Expected**, vendor/model-specific behavior **untested** |
| Ollama, LM Studio, LocalAI, or vLLM Chat Completions | **Expected** only for versions/models implementing the required message and tool behavior; **untested** |
| Responses API, native Anthropic, Azure deployment protocol | **Unsupported** |

Do not turn this table into a verified-provider list without a dated, sanitized smoke-test record naming the exact service version, model, protocol, and result.

## Vision policy

Custom-provider vision is off by default. Turning it on declares transport capability; it does not bypass local privacy controls. Frame tools are absent when it is off. When it is on, a frame is returned only after the mandatory local scan/redaction path is active and ready. A missing redactor, unavailable OCR protection, invalid path, or per-frame redaction failure withholds pixels rather than sending the original.

The connection test with vision enabled sends only a built-in public 1-by-1 PNG. It does not read a recording. See [privacy-and-data-flow.md](privacy-and-data-flow.md) for the analysis path and limitations.

## API-key storage and precedence

Saved API keys live in a separate `agent-provider.secrets.json` envelope under Electron `userData`. The value is encrypted/decrypted only in the main process with Electron `safeStorage`. Each credential is bound to the exact canonical Chat Completions endpoint that was active when it was entered. A blank key field may reuse it only for that endpoint; changing Base URL requires a replacement key and cannot forward the old Bearer value. The ordinary JSON, renderer settings object, logs, and normal debug bundle must not contain the key.

If secure storage is unavailable, saving a replacement key fails before persistence and directs the user to `SKILL_RECORDER_OPENAI_API_KEY`. On Linux, Electron's explicit `basic_text` backend is treated as unavailable; plaintext storage is not accepted. The environment key is captured during main-process initialization, bound to `SKILL_RECORDER_OPENAI_BASE_URL` or the initial saved canonical endpoint, and removed from that Electron process's `process.env`; this cannot remove it from the parent shell or other already-started processes. If neither endpoint exists at startup, the environment key is not sent to a later renderer-selected endpoint.

Effective precedence is:

1. process environment;
2. valid saved JSON/UI settings and encrypted key; then
3. the built-in Copilot default.

The API key specifically uses a matching endpoint-bound environment key over matching endpoint-bound secure storage. Blank environment values do not override a saved value. Saved UI values remain on disk when an environment override is active. Process-level overrides are fixed for the running application; remove or change them in the launching environment and restart the application before expecting saved values to take effect.

| Variable | Accepted value / effect |
| --- | --- |
| `SKILL_RECORDER_AGENT_PROVIDER` | `copilot` or `openai-compatible` |
| `SKILL_RECORDER_OPENAI_BASE_URL` | Custom Base URL subject to the endpoint rules above |
| `SKILL_RECORDER_OPENAI_API_KEY` | Optional in-memory key; highest key precedence |
| `SKILL_RECORDER_MODEL` | Exact custom model ID, or an explicit Copilot model override when Copilot is active |
| `SKILL_RECORDER_OPENAI_VISION` | `true/false`, `1/0`, `yes/no`, or `on/off`, case-insensitive |
| `SKILL_RECORDER_CONFIG_FILE` | Path to the strict non-secret JSON file, resolved at startup |

## Troubleshooting

**The custom fields are saved but not active.** Check the environment-override warning. An environment selection, URL, model, or vision value wins over the JSON/UI value.

**“Remote endpoints must use HTTPS.”** Use `https://` or expose the service on exact loopback. LAN/private HTTP is intentionally rejected.

**The URL is rejected.** Remove credentials, query, fragment, control characters, and any unsupported scheme. Supply either an API root or the Chat Completions path, not a full request URL with query parameters.

**“Exact model ID is required.”** Enter the service's exact Chat Completions model identifier. There is no automatic custom model discovery.

**A key cannot be saved.** OS secure storage is unavailable or Linux selected `basic_text`. Use the process environment key, correct the OS keyring configuration, or use an endpoint that does not require authentication. Never put the key in `agent-provider.json`.

**Authentication failed.** Status 401/403 maps to `authentication_required`. Replace/remove the key without expecting the stored value to be revealed. The message intentionally omits provider response bodies and URLs.

**The provider is rate-limited or temporarily unavailable.** Status 429 maps to `rate_limited`; 408 maps to `timeout`; 404 maps to `model_unavailable`; and 5xx maps to a retryable sanitized `provider_error`. The adapter does not include the response body or full URL in these errors and does not automatically replay completed tool side effects.

**The connection probe fails although `/models` works.** `/models` is not the compatibility test. The selected model must execute the forced synthetic function call; vision mode must also accept the synthetic image message.

**A response redirects.** Redirects are unsupported even when they point back to the same host. Configure the final HTTPS or loopback API root directly.

**Frames are unavailable.** Confirm custom vision is enabled and the local OCR/redaction layer is enabled and ready. Frame withholding is the safe behavior; do not work around it by sending raw captures.

**A hand-edited file will not reload.** Start from the example, keep `version: 1`, retain all exact fields, remove unknown fields, and check the 64-KiB limit. An invalid in-application reload preserves the last valid active runtime. If the invalid or explicitly required file is encountered during startup, provider requests are instead blocked until the configuration is repaired.

**A provider change is refused.** Wait for current Analyze, feedback, Skill, or Automation work to finish, then retry. This prevents partial activation and context crossing.
