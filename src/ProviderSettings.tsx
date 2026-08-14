import { useEffect, useMemo, useState } from "react";

import type {
  AgentProviderId,
  AgentProviderSettings,
  AgentProviderSettingsInput,
  AgentProviderTestResult,
} from "../common/provider-settings";

const providerLabel = (provider: AgentProviderId) =>
  provider === "copilot" ? "GitHub Copilot" : "OpenAI-compatible";

export function ProviderSettings({
  initial,
  onChanged,
}: {
  initial: AgentProviderSettings | null;
  onChanged: (settings: AgentProviderSettings) => void;
}) {
  const [provider, setProvider] = useState<AgentProviderId>("copilot");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [vision, setVision] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [showTypedKey, setShowTypedKey] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "reload" | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [testResult, setTestResult] = useState<AgentProviderTestResult | null>(null);

  useEffect(() => {
    if (!initial) return;
    setProvider(initial.provider);
    setBaseUrl(initial.baseUrl);
    setModel(initial.model);
    setVision(initial.vision);
    setApiKey("");
    setShowTypedKey(false);
    setClearApiKey(false);
  }, [initial]);

  const draft = useMemo<AgentProviderSettingsInput>(() => ({
    provider,
    protocol: "chat-completions",
    baseUrl,
    model,
    vision,
    ...(apiKey ? { apiKey } : {}),
    ...(clearApiKey ? { clearApiKey: true } : {}),
  }), [apiKey, baseUrl, clearApiKey, model, provider, vision]);
  const ready = provider === "copilot" || Boolean(baseUrl.trim() && model.trim());

  const save = async () => {
    setBusy("save");
    setNotice(null);
    const result = await window.skillRecorder.saveAgentSettings(draft);
    setBusy(null);
    if (!result.ok || !result.settings) {
      setNotice({ error: true, text: result.error ?? "Could not activate provider settings." });
      return;
    }
    setApiKey("");
    setShowTypedKey(false);
    setClearApiKey(false);
    onChanged(result.settings);
    setNotice({ error: false, text: `${providerLabel(result.settings.provider)} is active.` });
  };

  const test = async () => {
    setBusy("test");
    setNotice(null);
    setTestResult(null);
    setTestResult(await window.skillRecorder.testAgentSettings(draft));
    setBusy(null);
  };

  const reload = async () => {
    setBusy("reload");
    setNotice(null);
    const result = await window.skillRecorder.reloadAgentSettings();
    setBusy(null);
    if (!result.ok || !result.settings) {
      setNotice({ error: true, text: result.error ?? "Could not reload provider settings." });
      return;
    }
    onChanged(result.settings);
    setNotice({ error: false, text: "Configuration reloaded and activated." });
  };

  const reveal = async () => {
    const result = await window.skillRecorder.revealAgentSettings();
    if (!result.ok) setNotice({ error: true, text: result.error ?? "Could not open the folder." });
  };

  if (!initial) return <div className="provider-settings loading" aria-live="polite">Loading provider settings…</div>;

  const result = notice ?? (testResult
    ? { error: !testResult.ok, text: testResult.message }
    : null);

  return (
    <section className="provider-settings" aria-labelledby="provider-settings-title">
      <header className="provider-settings-head">
        <div>
          <span className="eyebrow">Provider settings</span>
          <h1 id="provider-settings-title">Analysis provider</h1>
          <p>One active provider powers Analyze, feedback, Skill Builder, and Automation Builder.</p>
        </div>
        <div className="provider-active" role="status">
          <span>Active</span>
          <strong>{initial.available ? providerLabel(initial.provider) : "Blocked"}</strong>
          {initial.provider === "openai-compatible" && <small>{initial.model}</small>}
        </div>
      </header>

      {initial.environmentOverrides.length > 0 && (
        <div className="provider-message warning" role="status">
          Environment variables override: {initial.environmentOverrides.join(", ")}.
          Saved values cannot take effect until those variables are removed.
        </div>
      )}
      {initial.configError && <div className="provider-message error" role="alert">{initial.configError}</div>}

      <fieldset className="provider-choice">
        <legend>Provider</legend>
        <label>
          <input
            type="radio"
            name="agent-provider"
            checked={provider === "copilot"}
            onChange={() => setProvider("copilot")}
          />
          <span><strong>GitHub Copilot</strong><small>Default; uses existing Copilot sign-in.</small></span>
        </label>
        <label>
          <input
            type="radio"
            name="agent-provider"
            checked={provider === "openai-compatible"}
            onChange={() => setProvider("openai-compatible")}
          />
          <span><strong>OpenAI-compatible</strong><small>Chat Completions with function calling.</small></span>
        </label>
      </fieldset>

      <div className="provider-fields" aria-disabled={provider !== "openai-compatible"}>
        <label>
          <span>Base URL</span>
          <input
            type="url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://models.example.com/v1"
            disabled={provider !== "openai-compatible"}
            spellCheck={false}
          />
          <small>Remote endpoints require HTTPS. Plain HTTP is accepted only on loopback.</small>
        </label>
        <label>
          <span>Exact model ID</span>
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={provider !== "openai-compatible"}
            spellCheck={false}
          />
        </label>
        <label>
          <span>Replacement API key</span>
          <span className="provider-key-row">
            <input
              type={showTypedKey ? "text" : "password"}
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
                setClearApiKey(false);
              }}
              placeholder={initial.hasApiKey ? "Stored; enter only to replace" : "Optional"}
              disabled={provider !== "openai-compatible" || clearApiKey}
              autoComplete="new-password"
              spellCheck={false}
              aria-describedby="provider-key-help"
            />
            <button
              type="button"
              className="secondary"
              onClick={() => setShowTypedKey((value) => !value)}
              disabled={!apiKey}
            >
              {showTypedKey ? "Hide typed value" : "Show typed value"}
            </button>
          </span>
          <small id="provider-key-help">
            Stored keys are never revealed. {initial.secureStorageAvailable
              ? "A replacement is encrypted with operating-system secure storage."
              : "Secure persistence is unavailable; use SKILL_RECORDER_OPENAI_API_KEY."}
            {baseUrl.trim() !== initial.baseUrl.trim() && initial.hasApiKey
              ? " The saved key is endpoint-scoped; enter a replacement for this new Base URL."
              : ""}
          </small>
        </label>
        {initial.hasApiKey && initial.apiKeySource === "secure-storage" && (
          <label className="provider-check">
            <input
              type="checkbox"
              checked={clearApiKey}
              onChange={(event) => {
                setClearApiKey(event.target.checked);
                setApiKey("");
              }}
            />
            Remove the securely stored key when saving
          </label>
        )}
        <label className="provider-check">
          <input
            type="checkbox"
            checked={vision}
            onChange={(event) => setVision(event.target.checked)}
            disabled={provider !== "openai-compatible"}
          />
          Enable visual analysis (off by default; only locally redacted frames may be sent)
        </label>
      </div>

      <div className="provider-destination">
        <span className="eyebrow">Data destination</span>
        <strong>{initial.destination.label}</strong>
        {initial.destination.origin && <code>{initial.destination.origin}</code>}
        <p>
          {initial.destination.framesMayBeSent ? "Visual frames may be sent." : "Visual frames are not sent."}
          {" "}Redaction reduces risk but cannot guarantee removal of every secret.
        </p>
      </div>

      <div className="provider-config-path">
        <span><strong>Non-secret configuration</strong><code title={initial.configPath}>{initial.configPath}</code></span>
        <button type="button" className="secondary" onClick={() => void reveal()}>Open folder</button>
        <button type="button" className="secondary" onClick={() => void reload()} disabled={busy !== null}>
          {busy === "reload" ? "Reloading…" : "Reload JSON"}
        </button>
      </div>

      {result && (
        <div className={`provider-message ${result.error ? "error" : "success"}`} role={result.error ? "alert" : "status"} aria-live="polite">
          {result.text}{testResult?.latencyMs != null ? ` (${testResult.latencyMs} ms)` : ""}
        </div>
      )}

      <footer className="provider-actions">
        <p>Saving clears idle conversations so context cannot cross providers.</p>
        <button type="button" className="secondary" onClick={() => void test()} disabled={!ready || busy !== null}>
          {busy === "test" ? "Testing…" : "Test connection"}
        </button>
        <button type="button" className="record-cta" onClick={() => void save()} disabled={!ready || busy !== null}>
          {busy === "save" ? "Activating…" : "Save and activate"}
        </button>
      </footer>
    </section>
  );
}
