import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Analysis, AnalysisStep } from "../common/analysis";
import type { AgentProviderSettings } from "../common/provider-settings";
import type {
  AnalyzeProgress,
  AutomationBuildProgress,
  CopilotSignInResult,
  NarrationStatus,
  SensitiveReport,
  SessionSummary,
  SkillBuildProgress,
  SkillPlacement,
  SkillPlacementPreview,
} from "../common/ipc";
import { isCopilotSignedOutError } from "../common/ipc";
import type {
  BuildTarget,
  BuiltSkill,
  SkillArchitecture,
  SkillDelivery,
  SkillPlan,
} from "../common/skill";
import {
  ARCHITECTURES,
  DEFAULT_TARGET,
  normalizeAllowedTools,
  SkillPlanSchema,
  TARGETS,
  buildTargetFor,
} from "../common/skill";
import type { AutomationPlan, BuiltAutomation } from "../common/automation";
import {
  DEFAULT_NARRATION_LANGUAGE,
  NARRATION_MODEL_DOWNLOAD_LABEL,
  narrationLanguageLabel,
} from "../common/narration";
import {
  AnalysisStepTiles,
  AutomationStepTiles,
  EditableText,
  ScheduleEditor,
  SkillStepTiles,
} from "./plan-edit";
import { formatBytes, formatDur, formatWhen, shortLabel } from "./format";
import { skillPlacementModel, skillTargetFor } from "./skill-placement";
import { SensitiveReview } from "./SensitiveReview";
import { ProviderSettings } from "./ProviderSettings";

type LibraryView = "sessions" | "provider";

export function Library() {
  const [view, setView] = useState<LibraryView>("sessions");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [narrationStatus, setNarrationStatus] = useState<NarrationStatus | null>(null);
  const [providerSettings, setProviderSettings] = useState<AgentProviderSettings | null>(null);

  const loadSessions = useCallback(async () => {
    const list = await window.skillRecorder.listSessions();
    setSessions(list);
    setLoaded(true);
    setSelectedId((prev) => prev ?? list[0]?.id ?? null);
  }, []);

  useEffect(() => {
    void loadSessions();
    return window.skillRecorder.onStatusChanged((s) => {
      if (s.state !== "recording") void loadSessions();
    });
  }, [loadSessions]);

  useEffect(() => {
    void window.skillRecorder.agentSettings().then(setProviderSettings);
    return window.skillRecorder.onAgentSettingsChanged(setProviderSettings);
  }, []);

  useEffect(() => {
    void window.skillRecorder.narrationStatus().then(setNarrationStatus);
    return window.skillRecorder.onNarrationStatusChanged((next) => {
      setNarrationStatus(next);
      if (next.phase === "idle") void loadSessions();
    });
  }, [loadSessions]);

  const deleteSession = useCallback(async (id: string) => {
    setNotice(null);
    const res = await window.skillRecorder.deleteSession(id);
    if (!res.ok) {
      setNotice(res.error ?? "Could not delete this recording.");
      return;
    }
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === id);
      const next = prev.filter((s) => s.id !== id);
      setSelectedId((cur) => {
        if (cur !== id) return cur;
        if (next.length === 0) return null;
        return (next[idx] ?? next[next.length - 1]).id;
      });
      return next;
    });
  }, []);

  const selected = sessions.find((s) => s.id === selectedId) ?? null;

  return (
    <div className="lib">
      <aside className="lib-list">
        <div className="lib-list-head">
          <span className="eyebrow">Sessions</span>
          <span className="pill">{sessions.length}</span>
        </div>
        <button
          type="button"
          className={`provider-nav ${view === "provider" ? "active" : ""}`}
          aria-pressed={view === "provider"}
          onClick={() => setView("provider")}
        >
          <span>Provider settings</span>
          <small>
            {providerSettings?.provider === "openai-compatible"
              ? providerSettings.model || "Custom model"
              : "GitHub Copilot"}
          </small>
        </button>
        {notice && (
          <button className="sess-notice" onClick={() => setNotice(null)} title="Dismiss">
            {notice}
          </button>
        )}
        <div className="lib-list-scroll">
          <SessionsList
            sessions={sessions}
            loaded={loaded}
            selectedId={selectedId}
            onSelect={(id) => {
              setSelectedId(id);
              setView("sessions");
            }}
            onDelete={deleteSession}
          />
        </div>
      </aside>
      <main className="lib-detail">
        {view === "provider" ? (
          <ProviderSettings initial={providerSettings} onChanged={setProviderSettings} />
        ) : selected ? (
          <AnalysisWorkspace
            key={selected.id}
            summary={selected}
            narrationStatus={narrationStatus}
            providerSettings={providerSettings}
            onChanged={loadSessions}
          />
        ) : (
          <div className="detail-empty">
            <span className="eyebrow">No session selected</span>
            <p>Pick a recording on the left to review its reconstructed intent and steps.</p>
          </div>
        )}
      </main>
    </div>
  );
}

/* --- Sessions list -------------------------------------------------------- */

function SessionsList({
  sessions,
  loaded,
  selectedId,
  onSelect,
  onDelete,
}: {
  sessions: SessionSummary[];
  loaded: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void | Promise<void>;
}) {
  const [confirmId, setConfirmId] = useState<string | null>(null);

  if (sessions.length === 0) {
    return <p className="sessions-empty">{loaded ? "No recordings yet." : "Loading…"}</p>;
  }
  return (
    <ul className="sess-list">
      {sessions.map((s) =>
        confirmId === s.id ? (
          <li key={s.id}>
            <div className="sess-confirm" role="alertdialog" aria-label="Confirm delete">
              <div className="sess-confirm-text">
                <span className="sess-confirm-title">Delete this recording?</span>
                <span className="sess-confirm-sub">
                  This cannot be undone.
                  {s.sizeBytes != null && ` Frees ${formatBytes(s.sizeBytes)} from this device.`}
                </span>
              </div>
              <div className="sess-confirm-actions">
                <button className="linky" onClick={() => setConfirmId(null)}>
                  Cancel
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    setConfirmId(null);
                    void onDelete(s.id);
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          </li>
        ) : (
          <li key={s.id}>
            <div className="sess-row">
              <button
                className={`sess ${s.id === selectedId ? "on" : ""}`}
                onClick={() => onSelect(s.id)}
              >
                <div className="sess-top">
                  <span className="sess-when">{formatWhen(s.startedAt)}</span>
                  <span className="sess-tags">
                    {s.hasSkill && <span className="tag ok">skill</span>}
                    {s.hasAutomation && <span className="tag auto">automation</span>}
                    {!s.hasSkill && !s.hasAutomation && s.analysis && (
                      <span className="tag an">analyzed</span>
                    )}
                    {!s.hasSkill && !s.hasAutomation && !s.analysis && !s.processed && (
                      <span className="tag warn">processing</span>
                    )}
                    {!s.hasSkill && !s.hasAutomation && !s.analysis && s.processed && (
                      <span className="tag recorded">recorded</span>
                    )}
                  </span>
                </div>
                <div className="sess-intent">
                  {s.analysis
                    ? s.analysis.title?.trim() || shortLabel(s.analysis.intent)
                    : "Not analyzed yet"}
                </div>
                <div className="sess-sub">
                  {s.durationMs != null && <span>{formatDur(s.durationMs)}</span>}
                  {s.sizeBytes != null && (
                    <span
                      className="sess-size"
                      title={`${s.sizeBytes.toLocaleString()} bytes used by this recording`}
                    >
                      {formatBytes(s.sizeBytes)}
                    </span>
                  )}
                  {s.analysis && <span>{s.analysis.stepCount} steps</span>}
                  {s.hasVideo && <span>video</span>}
                  {s.hasAudio && !s.hasNarration && <span>voice pending</span>}
                  {s.hasNarration && <span>voice</span>}
                </div>
              </button>
              <button
                className="sess-del"
                aria-label={`Delete recording from ${formatWhen(s.startedAt)}`}
                title="Delete recording"
                onClick={() => setConfirmId(s.id)}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <path
                    d="M3 4.5h10M6.4 4.5V3.3c0-.44.36-.8.8-.8h1.6c.44 0 .8.36.8.8v1.2M4.7 4.5l.5 8.2c.02.42.37.75.8.75h4c.42 0 .77-.33.8-.75l.5-8.2"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </li>
        ),
      )}
    </ul>
  );
}

/* --- Analysis workspace --------------------------------------------------- */

const DownloadGlyph = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M8 2.6v6.2m0 0 2.3-2.3M8 8.8 5.7 6.5"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M3.2 10.4v1.2c0 .6.5 1.1 1.1 1.1h7.4c.6 0 1.1-.5 1.1-1.1v-1.2"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const SavedGlyph = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M3.4 8.4 6.3 11.3 12.6 4.8"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Subtle, per-recording "download a debug bundle" affordance shown in the session
 * header. The archive is deliberately metadata-only: capture data, provider
 * configuration, credentials, and local paths are never added.
 */
function DebugDownload({ sessionId }: { sessionId: string }) {
  const [phase, setPhase] = useState<"idle" | "confirm" | "saving" | "saved" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);

  const download = useCallback(async () => {
    setPhase("saving");
    setErrorMsg("");
    const res = await window.skillRecorder.exportDebugBundle(sessionId);
    if (res.ok) setPhase("saved");
    else if (res.canceled) setPhase("idle");
    else {
      setErrorMsg(res.error ?? "Couldn't create the debug bundle.");
      setPhase("error");
    }
  }, [sessionId]);

  // Let the "Saved" acknowledgement fade back to the quiet icon on its own.
  useEffect(() => {
    if (phase !== "saved") return;
    const t = setTimeout(() => setPhase("idle"), 3200);
    return () => clearTimeout(t);
  }, [phase]);

  // While the warning is up, focus it and close on Escape — matching the app's sheets.
  useEffect(() => {
    if (phase !== "confirm") return;
    dialogRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPhase("idle");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase]);

  const label =
    phase === "saving"
      ? "Preparing debug bundle…"
      : phase === "saved"
        ? "Debug bundle saved"
        : "Download details for debugging";

  return (
    <div className="debug-dl">
      {phase === "error" && (
        <span className="debug-dl-note" title={errorMsg}>
          Couldn't save
        </span>
      )}
      <button
        className={`debug-dl-icon${phase === "saved" ? " is-saved" : ""}`}
        onClick={() => setPhase("confirm")}
        disabled={phase === "saving"}
        aria-label={label}
        title={label}
      >
        {phase === "saving" ? (
          <span className="spinner" aria-hidden />
        ) : phase === "saved" ? (
          <SavedGlyph />
        ) : (
          <DownloadGlyph />
        )}
      </button>

      {phase === "confirm" && (
        <div className="sheet-backdrop" onClick={() => setPhase("idle")}>
          <div
            ref={dialogRef}
            className="sheet debug-sheet"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="debug-dl-title"
            aria-describedby="debug-dl-desc"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <header className="sheet-head">
              <span className="sheet-icon" aria-hidden>
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none">
                  <rect
                    x="4.4"
                    y="8.7"
                    width="11.2"
                    height="7.9"
                    rx="1.9"
                    stroke="currentColor"
                    strokeWidth="1.4"
                  />
                  <path
                    d="M6.9 8.7V6.7a3.1 3.1 0 0 1 6.2 0v2"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                  <circle cx="10" cy="12.4" r="1.1" fill="currentColor" />
                </svg>
              </span>
              <h2 id="debug-dl-title">Diagnostics only</h2>
            </header>

            <p className="sheet-lead" id="debug-dl-desc">
              This bundle contains app/runtime metadata and availability checks. It excludes the
              recording, screenshots, URLs, clipboard and terminal content, narration, provider
              settings, and credentials.
            </p>

            <div className="sheet-actions">
              <button className="linky" onClick={() => setPhase("idle")}>
                Cancel
              </button>
              <button className="record-cta" onClick={() => void download()}>
                Download .zip
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Error banner for the Copilot-backed panels. When the CLI has no credentials the app
 * offers to open a terminal on its *bundled* Copilot binary — there's no global
 * `copilot` command to send people to.
 */
function AnalysisError({ error }: { error: string }) {
  const [signIn, setSignIn] = useState<CopilotSignInResult | null>(null);
  const [opening, setOpening] = useState(false);

  const openSignIn = async () => {
    setOpening(true);
    setSignIn(await window.skillRecorder.copilotSignIn());
    setOpening(false);
  };

  if (!isCopilotSignedOutError(error)) return <div className="analysis-error">{error}</div>;

  return (
    <div className="analysis-error">
      <p>{error}</p>
      <div className="signin-row">
        <button className="row-action" onClick={() => void openSignIn()} disabled={opening}>
          {opening ? "Opening…" : "Sign in to Copilot"}
        </button>
        {signIn?.ok && (
          <span>A terminal opened — finish signing in there, then try again.</span>
        )}
        {signIn && !signIn.ok && <span>{signIn.error ?? "Couldn't open a terminal."}</span>}
      </div>
      {signIn?.command && (
        <>
          <p className="signin-manual">Or run this command yourself:</p>
          <code className="signin-command">{signIn.command}</code>
        </>
      )}
    </div>
  );
}

function AnalysisWorkspace({
  summary,
  narrationStatus,
  providerSettings,
  onChanged,
}: {
  summary: SessionSummary;
  narrationStatus: NarrationStatus | null;
  providerSettings: AgentProviderSettings | null;
  onChanged: () => void | Promise<void>;
}) {
  const sessionId = summary.id;
  const voicePending = summary.hasAudio && !summary.hasNarration;
  const voiceLanguage = narrationLanguageLabel(
    summary.narrationLanguage ?? DEFAULT_NARRATION_LANGUAGE,
  );
  const voiceBusy =
    narrationStatus?.activeSessionId === sessionId && narrationStatus.phase !== "idle";
  const voiceError =
    narrationStatus?.activeSessionId == null || narrationStatus.activeSessionId === sessionId
      ? narrationStatus?.error
      : null;
  const voiceStale =
    summary.analysis != null &&
    (summary.narrationSegmentCount ?? 0) > 0 &&
    summary.narrationUpdatedAt != null &&
    (summary.analysis.narrationSourceUpdatedAt == null ||
      summary.narrationUpdatedAt > summary.analysis.narrationSourceUpdatedAt);

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [statusLine, setStatusLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Informational summary of what the on-device scan redacted before sending;
  // set alongside a successful analysis, cleared at the start of the next run.
  const [review, setReview] = useState<SensitiveReport | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftIntent, setDraftIntent] = useState("");
  const [confirmReanalysis, setConfirmReanalysis] = useState(false);
  // Directly-editable steps (the source of truth downstream); persisted on a short
  // debounce so typing stays instant. `stepsDirty` gates the persist so seeding from
  // a freshly loaded analysis never writes back.
  const [steps, setSteps] = useState<AnalysisStep[]>([]);
  const stepsDirty = useRef(false);
  const stepsRef = useRef<AnalysisStep[]>([]);
  stepsRef.current = steps;
  // The final stage: pick a target, then build a skill or an automation. A recording
  // that is already exactly one kind opens straight to it; otherwise it opens to the
  // analysis, where "Create…" starts the target picker.
  const initialLaunch: LaunchTarget =
    summary.hasSkill && !summary.hasAutomation
      ? "skill"
      : summary.hasAutomation && !summary.hasSkill
        ? "automation"
        : "none";
  const [launch, setLaunch] = useState<LaunchTarget>(initialLaunch);
  const [chosenArch, setChosenArch] = useState<SkillArchitecture>(DEFAULT_TARGET.architecture);
  // Set while the user is deliberately canceling, so the aborted run's rejection
  // doesn't surface as an error toast.
  const canceled = useRef(false);

  useEffect(() => {
    let live = true;
    void Promise.all([
      window.skillRecorder.getAnalysis(sessionId),
      window.skillRecorder.getSensitiveReport(sessionId),
    ]).then(([a, r]) => {
      if (!live) return;
      setAnalysis(a);
      setSteps(a?.steps ?? []);
      stepsDirty.current = false;
      // Rehydrate the redaction summary so it survives reopen (only when the session
      // is actually analyzed — never surface a stale report on an un-analyzed one).
      setReview(a ? r : null);
    });
    return () => {
      live = false;
    };
  }, [sessionId]);

  // Persist directly-edited steps on a short debounce (no agent, no re-analysis).
  useEffect(() => {
    if (!stepsDirty.current) return;
    const t = setTimeout(() => {
      stepsDirty.current = false;
      void window.skillRecorder.updateAnalysis({ sessionId, steps: stepsRef.current }).then((res) => {
        if (res.ok && res.analysis) setAnalysis(res.analysis);
        void onChanged();
      });
    }, 500);
    return () => clearTimeout(t);
  }, [steps, sessionId, onChanged]);

  // Flush any pending step edits when leaving this session, so nothing is lost.
  useEffect(() => {
    return () => {
      if (stepsDirty.current) {
        void window.skillRecorder.updateAnalysis({ sessionId, steps: stepsRef.current });
        stepsDirty.current = false;
      }
    };
  }, [sessionId]);

  const onStepsChange = useCallback((next: AnalysisStep[]) => {
    stepsDirty.current = true;
    setSteps(next);
  }, []);

  // Single latest status line (no growing log).
  useEffect(() => {
    return window.skillRecorder.onAnalyzeProgress((p: AnalyzeProgress) => {
      if (p.sessionId !== sessionId) return;
      setStatusLine(p.message);
      if (p.phase === "done" || p.phase === "error") setAnalyzing(false);
    });
  }, [sessionId]);

  const run = useCallback(
    async () => {
      canceled.current = false;
      setEditing(false);
      setDraftTitle("");
      setDraftIntent("");
      setReview(null);
      setError(null);
      setAnalyzing(true);
      setStatusLine("Starting…");
      const res = await window.skillRecorder.analyze(sessionId);
      if (res.ok && res.analysis) {
        setAnalysis(res.analysis);
        setSteps(res.analysis.steps);
        stepsDirty.current = false;
        // Non-blocking: analysis already ran. If anything was redacted before it
        // was sent, show an informational summary alongside the result.
        setReview(res.review ?? null);
      } else if (!canceled.current) setError(res.error ?? "Analysis failed");
      setAnalyzing(false);
      void onChanged();
    },
    [sessionId, onChanged],
  );

  const cancel = useCallback(async () => {
    canceled.current = true;
    setStatusLine("Stopping…");
    await window.skillRecorder.cancelAnalysis(sessionId);
    setAnalyzing(false);
  }, [sessionId]);

  const startEdit = useCallback(() => {
    if (!analysis) return;
    setDraftTitle(analysis.title ?? "");
    setDraftIntent(analysis.intent);
    setError(null);
    setEditing(true);
  }, [analysis]);

  const saveEdit = useCallback(async () => {
    const res = await window.skillRecorder.updateAnalysis({
      sessionId,
      title: draftTitle.trim(),
      intent: draftIntent.trim() || undefined,
    });
    if (res.ok && res.analysis) {
      setAnalysis(res.analysis);
      setEditing(false);
    } else {
      setError(res.error ?? "Could not save your changes");
    }
    void onChanged();
  }, [sessionId, draftTitle, draftIntent, onChanged]);

  if (launch === "picker") {
    return (
      <TargetPicker
        startedAt={summary.startedAt}
        onPick={(t) => {
          setChosenArch(t.architecture);
          setLaunch(t.kind);
        }}
        onClose={() => setLaunch("none")}
      />
    );
  }

  if (launch === "skill") {
    return (
      <SkillBuilderView
        sessionId={sessionId}
        architecture={chosenArch}
        startedAt={summary.startedAt}
        hasSkill={summary.hasSkill}
        providerSettings={providerSettings}
        onClose={() => {
          setLaunch("none");
          void onChanged();
        }}
      />
    );
  }

  if (launch === "automation") {
    return (
      <AutomationBuilderView
        sessionId={sessionId}
        architecture={chosenArch}
        startedAt={summary.startedAt}
        hasAutomation={summary.hasAutomation}
        providerSettings={providerSettings}
        onClose={() => {
          setLaunch("none");
          void onChanged();
        }}
      />
    );
  }

  return (
    <section className="ws">
      <div className="ws-head">
        <div className="ws-titles">
          <span className="eyebrow">Analysis</span>
          <span className="ws-when">{formatWhen(summary.startedAt)}</span>
        </div>
        <div className="ws-head-actions">
          {providerSettings && (
            <span
              className="provider-route-chip"
              title={providerSettings.destination.origin}
            >
              {providerSettings.destination.label}
              {providerSettings.provider === "openai-compatible" ? ` · ${providerSettings.model}` : ""}
            </span>
          )}
          <DebugDownload sessionId={sessionId} />
        </div>
      </div>

      <div className="ws-body">
        {voicePending && voiceError && !analyzing && (
          <p className="voice-analysis-note">
            Couldn't transcribe your {voiceLanguage} voice, so this analysis doesn't include it.
            Your audio is saved — analyzing again will retry.
          </p>
        )}

        {voiceStale && !analyzing && (
          <div className="voice-card">
            <div className="voice-card-copy">
              <strong>Voice transcript added after this analysis</strong>
              <span>Re-analyze to include it. This replaces the current summary and any edits.</span>
              {providerSettings && !providerSettings.available && (
                <span className="voice-card-error" role="status" id="voice-reanalysis-blocked">
                  Re-analysis is unavailable until provider settings are repaired.
                </span>
              )}
            </div>
            {confirmReanalysis ? (
              <div className="voice-card-actions">
                <button className="linky" onClick={() => setConfirmReanalysis(false)}>
                  Cancel
                </button>
                <button
                  className="secondary"
                  disabled={!providerSettings?.available}
                  aria-describedby={
                    providerSettings && !providerSettings.available
                      ? "voice-reanalysis-blocked"
                      : undefined
                  }
                  onClick={() => {
                    setConfirmReanalysis(false);
                    void run();
                  }}
                >
                  Replace analysis
                </button>
              </div>
            ) : (
              <button
                className="secondary"
                disabled={!providerSettings?.available}
                aria-describedby={
                  providerSettings && !providerSettings.available
                    ? "voice-reanalysis-blocked"
                    : undefined
                }
                onClick={() => setConfirmReanalysis(true)}
              >
                Re-analyze with voice
              </button>
            )}
          </div>
        )}

        {!summary.processed && (
          <p className="ws-note">Still processing this recording… try again in a moment.</p>
        )}

        {summary.processed && !analysis && !analyzing && (
          <div className="ws-empty">
            <p className="ws-empty-lead">See what you did in this recording, step by step.</p>
            <div className="analysis-destination" role="note">
              <strong>Destination: {providerSettings?.destination.label ?? "Loading…"}</strong>
              {providerSettings?.provider === "openai-compatible" && (
                <span>
                  Model {providerSettings.model} · {providerSettings.destination.origin}
                </span>
              )}
              {providerSettings && (
                <span>
                  {providerSettings.destination.framesMayBeSent
                    ? "Locally redacted visual frames may be sent."
                    : "Visual frames will not be sent."}
                </span>
              )}
            </div>
            <button
              className="record-cta"
              onClick={() => void run()}
              disabled={!providerSettings?.available}
            >
              Analyze recording
            </button>
            <details className="analyze-disclosure">
              <summary>What gets sent for analysis</summary>
              <p>
                When you choose Analyze, the event timeline (window and document titles, URLs, and
                clipboard previews), narration text, and other content you provide are sent to{" "}
                <strong>{providerSettings?.destination.label ?? "the active provider"}</strong>
                {providerSettings?.provider === "openai-compatible"
                  ? ` using model ${providerSettings.model} at ${providerSettings.destination.origin}. `
                  : ". "}
                Screen images are sent only when visual analysis is enabled and local redaction
                succeeds.{" "}
                <span className="cloud-analysis-caution">
                  Do not analyze a recording that may contain passwords, access tokens, API keys,
                  credentials, secrets, or other sensitive or confidential information.
                </span>{" "}
                This computer masks detected sensitive text and withholds any frame it cannot
                safely redact. Redaction can miss things, so it reduces risk but is not a guarantee.
              </p>
            </details>
            {voicePending && (
              <p className="voice-analysis-note">
                {narrationStatus?.model === "ready"
                  ? `Your ${voiceLanguage} voice is transcribed in the same language first, then analyzed.`
                  : `Your ${voiceLanguage} voice is transcribed in the same language first, then analyzed. The first run downloads a ${NARRATION_MODEL_DOWNLOAD_LABEL} voice model once.`}
              </p>
            )}
          </div>
        )}

        {summary.processed && review && !analyzing && (
          <SensitiveReview report={review} onDismiss={() => setReview(null)} />
        )}

        {analyzing && (
          <div className="status-line">
            <span className="spinner" />
            <span className="status-text">
              {voiceBusy ? narrationWorkLabel(narrationStatus) : statusLine || "Working…"}
            </span>
            <button className="linky status-cancel" onClick={cancel}>
              Cancel
            </button>
          </div>
        )}

        {analyzing && narrationStatus?.phase === "downloading" && (
          <p className="voice-analysis-note">
            First analysis downloads the ~250 MB voice model once — later runs skip this.
          </p>
        )}

        {error && <AnalysisError error={error} />}

        {analysis && !analyzing && (
          <div className="ws-read">
            <div className="summary">
              <div className="summary-head">
                <span className="eyebrow">What you did</span>
                {!editing && (
                  <button className="linky" onClick={startEdit}>
                    Edit
                  </button>
                )}
              </div>

              {editing ? (
                <div className="summary-edit">
                  <label className="edit-field">
                    <span className="edit-label">Name</span>
                    <input
                      className="edit-title"
                      value={draftTitle}
                      placeholder="Short name, e.g. Research habit articles"
                      autoFocus
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void saveEdit();
                        } else if (e.key === "Escape") setEditing(false);
                      }}
                    />
                    <span className="edit-hint">Appears in your sessions list</span>
                  </label>
                  <label className="edit-field">
                    <span className="edit-label">Goal</span>
                    <textarea
                      className="edit-intent"
                      value={draftIntent}
                      placeholder="One sentence: what were you trying to do?"
                      onChange={(e) => setDraftIntent(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setEditing(false);
                      }}
                    />
                  </label>
                  <div className="edit-actions">
                    <button className="linky" onClick={() => setEditing(false)}>
                      Cancel
                    </button>
                    <button className="secondary" onClick={() => void saveEdit()}>
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <h2 className="summary-text">{analysis.intent}</h2>
                  {analysis.intentRationale && (
                    <p className="summary-why">{analysis.intentRationale}</p>
                  )}
                </>
              )}
            </div>

            <div className="story-edit">
              <div className="summary-head">
                <span className="eyebrow">Steps</span>
                <span className="edit-hint">Click any step to edit · reorder, add or remove — saved automatically</span>
              </div>
              <AnalysisStepTiles steps={steps} onChange={onStepsChange} />
            </div>
          </div>
        )}
      </div>

      {analysis && !analyzing && (
        <div className="ws-foot">
          <span className="foot-status">{launchFootStatus(summary)}</span>
          <div className="ws-foot-actions">
            {summary.hasSkill && (
              <button className="secondary" onClick={() => setLaunch("skill")} title="Open the skill built from this recording">
                Open skill →
              </button>
            )}
            {summary.hasAutomation && (
              <button
                className="secondary"
                onClick={() => setLaunch("automation")}
                title="Open the automation built from this recording"
              >
                Open automation →
              </button>
            )}
            <button
              className="record-cta"
              onClick={() => setLaunch("picker")}
              title="Turn this recording into a skill or an automation"
            >
              {summary.hasSkill || summary.hasAutomation ? "Create another →" : "Create…"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function narrationWorkLabel(status: NarrationStatus | null): string {
  if (!status) return "Working…";
  if (status.phase === "transcribing") return "Transcribing voice…";
  if (status.phase === "loading") return "Preparing voice model…";
  if (status.phase === "downloading") {
    return status.progress == null
      ? "Downloading voice model…"
      : `Downloading voice model… ${status.progress}%`;
  }
  return "Working…";
}

/* --- Final stage: target picker + builders -------------------------------- */

/** Which final-stage surface the analysis workspace is showing. */
type LaunchTarget = "none" | "picker" | "skill" | "automation";

function launchFootStatus(summary: SessionSummary): string {
  if (summary.hasSkill && summary.hasAutomation) return "Skill & automation created";
  if (summary.hasSkill) return "Skill created";
  if (summary.hasAutomation) return "Automation created";
  return "";
}

/** "What do you want to build?" — picks both kind and architecture up front. */
function TargetPicker({
  startedAt,
  onPick,
  onClose,
}: {
  startedAt: number | null;
  onPick: (target: BuildTarget) => void;
  onClose: () => void;
}) {
  return (
    <section className="ws">
      <div className="ws-head">
        <div className="ws-titles">
          <span className="eyebrow">Create</span>
          <span className="ws-when">{formatWhen(startedAt)}</span>
        </div>
        <button className="ghost" onClick={onClose} title="Back to the analysis">
          Cancel
        </button>
      </div>
      <div className="ws-body">
        <div className="sb-arch">
          <p className="sb-lead">What do you want to build from this recording?</p>
          <div className="arch-grid">
            {TARGETS.map((t) => (
              <button
                key={`${t.kind}:${t.architecture}`}
                className="arch-card"
                disabled={!t.enabled}
                onClick={() => t.enabled && onPick(t)}
              >
                <span className="arch-name">{t.label}</span>
                <span className="arch-note">{t.enabled ? t.note : "Coming soon"}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/* --- Skill builder ------------------------------------------------------- */

type BuildPhase =
  | "loading"
  | "ready"
  | "planning"
  | "plan"
  | "creating"
  | "previewing"
  | "preview"
  | "applying"
  | "done";

function skillPlacementLabel(placement: SkillPlacement): string {
  switch (placement) {
    case "copilot-user":
      return "GitHub Copilot user";
    case "codex-user":
      return "Codex user";
    case "codex-repository":
      return "Codex repository";
    case "export":
      return "Exported package";
  }
}

function skillHostLabel(host: SkillDelivery["host"]): string {
  switch (host) {
    case "github-copilot":
      return "GitHub Copilot";
    case "codex":
      return "Codex";
    case "portable":
      return "Portable host";
  }
}

function skillScopeLabel(scope: SkillDelivery["scope"]): string {
  switch (scope) {
    case "user":
      return "User scope";
    case "repository":
      return "Repository scope";
    case "export":
      return "Export scope";
  }
}

function compatibilityStatusLabel(
  compatibility: SkillDelivery["compatibility"],
): string {
  switch (compatibility) {
    case "verified":
      return "Verified compatibility";
    case "expected":
      return "Expected compatibility";
    case "manual-gate":
      return "Manual verification required";
  }
}

function previewOperationLabel(
  operation: SkillPlacementPreview["operation"],
): string {
  switch (operation) {
    case "new-install":
      return "New installation";
    case "owned-update":
      return "Owned update";
    case "collision":
      return "Unowned collision";
    case "refusal":
      return "Refused";
  }
}

function BuilderDestinationDisclosure({
  settings,
}: {
  settings: AgentProviderSettings | null;
}) {
  return (
    <div className="analysis-destination" role="note" aria-live="polite">
      <strong>Planning destination: {settings?.destination.label ?? "Loading…"}</strong>
      {settings?.provider === "openai-compatible" && (
        <span>
          Model {settings.model} · {settings.destination.origin}
        </span>
      )}
      <span>
        Planning sends the locally masked analysis and timeline. Builder sessions are not
        given screenshot tools.
      </span>
    </div>
  );
}

function SkillBuilderView({
  sessionId,
  architecture: initialArch,
  startedAt,
  hasSkill,
  providerSettings,
  onClose,
}: {
  sessionId: string;
  architecture: SkillArchitecture;
  startedAt: number | null;
  hasSkill: boolean;
  providerSettings: AgentProviderSettings | null;
  onClose: () => void;
}) {
  const defaultPlacementFor = useCallback(
    (architecture: SkillArchitecture): SkillPlacement => {
      const defaultPlacement = skillPlacementModel(
        skillTargetFor(architecture),
      ).defaultPlacement;
      if (defaultPlacement === "install") {
        throw new Error("Skill targets must use an explicit placement.");
      }
      return defaultPlacement;
    },
    [],
  );
  // If this recording is already a skill, hold on a spinner until we've loaded it,
  // so we never flash the planning state before jumping to the skill.
  const [phase, setPhase] = useState<BuildPhase>(hasSkill ? "loading" : "ready");
  const [architecture, setArchitecture] = useState<SkillArchitecture>(initialArch);
  const [plan, setPlan] = useState<SkillPlan | null>(null);
  const [statusLine, setStatusLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SkillPlacementPreview | null>(null);
  const [builtSkill, setBuiltSkill] = useState<BuiltSkill | null>(null);
  const [removeConfirmId, setRemoveConfirmId] = useState<string | null>(null);
  const [deliveryBusyId, setDeliveryBusyId] = useState<string | null>(null);
  const canceled = useRef(false);
  const inFlight = useRef(false);
  const [placement, setPlacement] = useState<SkillPlacement>(() => defaultPlacementFor(initialArch));
  const placementModel = useMemo(() => skillPlacementModel(skillTargetFor(architecture)), [architecture]);

  const updatePlan = useCallback((part: Partial<SkillPlan>) => {
    setPlan((prev) => (prev ? { ...prev, ...part } : prev));
  }, []);

  // Leaving the builder (session switch or Close) discards an in-progress plan —
  // we don't save drafts — so stop any run that's still going in the background.
  useEffect(() => {
    return () => {
      if (inFlight.current) void window.skillRecorder.cancelSkill(sessionId);
    };
  }, [sessionId]);

  // Reopen straight to the persisted delivery state if this recording already has a skill.
  useEffect(() => {
    let live = true;
    void window.skillRecorder.getSkill(sessionId).then((s: BuiltSkill | null) => {
      if (!live) return;
      if (s && (s.deliveries.length > 0 || s.exportedPath)) {
        setBuiltSkill(s);
        setArchitecture(s.architecture);
        setPlacement(
          s.deliveries[s.deliveries.length - 1]?.placement ??
            defaultPlacementFor(s.architecture),
        );
        if (s.plan) setPlan(s.plan);
        setPhase("done");
      } else if (hasSkill) {
        // We expected a skill but couldn't load it; fall back to the ready screen.
        setPhase("ready");
      }
    });
    return () => {
      live = false;
    };
  }, [sessionId, hasSkill, defaultPlacementFor]);

  useEffect(() => {
    return window.skillRecorder.onSkillProgress((p: SkillBuildProgress) => {
      if (p.sessionId === sessionId) setStatusLine(p.message);
    });
  }, [sessionId]);

  const runPlan = useCallback(async () => {
    canceled.current = false;
    inFlight.current = true;
    setError(null);
    setPreview(null);
    setStatusLine("Planning the skill…");
    setPhase("planning");
    const res = await window.skillRecorder.buildSkill({
      sessionId,
      architecture,
      placement,
    });
    inFlight.current = false;
    if (res.ok && res.plan) {
      setPlan(res.plan);
      setPhase("plan");
    } else if (!canceled.current) {
      setError(res.error ?? "Planning failed");
      setPhase("ready");
    }
  }, [sessionId, architecture, placement]);

  const previewDelivery = useCallback(async () => {
    if (!plan) return;
    let reviewedPlan: SkillPlan;
    try {
      reviewedPlan = SkillPlanSchema.parse({
        ...plan,
        allowedTools: normalizeAllowedTools(plan.allowedTools),
      });
    } catch {
      setError("Fix the reviewed plan and Approved allowed tools before previewing the skill.");
      return;
    }

    setPlan(reviewedPlan);
    setError(null);
    setPreview(null);
    setStatusLine("Rendering and validating the exact package…");
    setPhase("previewing");
    const res = await window.skillRecorder.previewSkill({
      sessionId,
      plan: reviewedPlan,
      placement,
    });
    if (res.ok && res.preview) {
      setPreview(res.preview);
      setPhase("preview");
    } else if (res.canceled) {
      setPhase("plan");
    } else {
      setError(res.error ?? "Could not preview the skill delivery");
      setPhase("plan");
    }
  }, [sessionId, plan, placement]);

  const applyPreview = useCallback(async () => {
    if (!preview?.canApply || !preview.previewId) return;

    setError(null);
    setStatusLine("Applying the reviewed delivery…");
    setPhase("applying");
    const res = await window.skillRecorder.createSkill({
      sessionId,
      previewId: preview.previewId,
    });
    if (res.ok && res.skill) {
      setBuiltSkill(res.skill);
      setPreview(null);
      setRemoveConfirmId(null);
      setPhase("done");
    } else if (res.canceled) {
      setPreview(null);
      setStatusLine("Preview discarded. Review the plan and preview it again.");
      setPhase("plan");
    } else {
      setPreview(null);
      setError(res.error ?? "Could not apply the skill delivery");
      setPhase("plan");
    }
  }, [sessionId, preview]);

  const revealDelivery = useCallback(
    async (deliveryId: string) => {
      setError(null);
      setDeliveryBusyId(deliveryId);
      const res = await window.skillRecorder.revealSkill({ sessionId, deliveryId });
      setDeliveryBusyId(null);
      if (!res.ok) setError(res.error ?? "Could not reveal this exact delivery");
    },
    [sessionId],
  );

  const revealLegacyDelivery = useCallback(async () => {
    setError(null);
    setDeliveryBusyId("legacy");
    const res = await window.skillRecorder.revealSkill({ sessionId });
    setDeliveryBusyId(null);
    if (!res.ok) setError(res.error ?? "Could not reveal this legacy skill");
  }, [sessionId]);

  const removeDelivery = useCallback(
    async (deliveryId: string) => {
      if (removeConfirmId !== deliveryId) return;
      setError(null);
      setDeliveryBusyId(deliveryId);
      const res = await window.skillRecorder.removeSkill({ sessionId, deliveryId });
      setDeliveryBusyId(null);
      setRemoveConfirmId(null);
      if (res.ok) {
        setBuiltSkill((current) =>
          res.skill ??
          (current
            ? {
                ...current,
                deliveries: current.deliveries.filter(
                  (delivery) => delivery.id !== deliveryId,
                ),
              }
            : current),
        );
      } else if (res.error) {
        setError(res.error);
      }
    },
    [sessionId, removeConfirmId],
  );

  const cancelRun = useCallback(async () => {
    canceled.current = true;
    inFlight.current = false;
    setStatusLine("Stopping…");
    await window.skillRecorder.cancelSkill(sessionId);
    setPhase(plan ? "plan" : "ready");
  }, [sessionId, plan]);

  const busy =
    phase === "planning" || phase === "previewing" || phase === "applying";

  return (
    <section className="ws">
      <div className="ws-head">
        <div className="ws-titles">
          <span className="eyebrow">{phase === "done" ? "Skill" : "Create skill"}</span>
          <span className="ws-when">{formatWhen(startedAt)}</span>
        </div>
        <div className="ws-head-actions">
          {providerSettings &&
            (phase === "ready" || phase === "planning" || phase === "plan") && (
              <span className="provider-route-chip" title={providerSettings.destination.origin}>
                {providerSettings.destination.label}
                {providerSettings.provider === "openai-compatible"
                  ? ` · ${providerSettings.model}`
                  : ""}
              </span>
            )}
          <button
            className="ghost"
            onClick={onClose}
            disabled={busy || deliveryBusyId !== null}
            title={phase === "done" ? "View this recording's analysis" : "Back to the analysis"}
          >
            {phase === "done" ? "Analysis" : "Close"}
          </button>
        </div>
      </div>

      <div className="ws-body">
        {error && <AnalysisError error={error} />}

        {phase === "loading" && (
          <div className="status-line">
            <span className="spinner" />
            <span className="status-text">Opening the skill…</span>
          </div>
        )}

        {phase === "ready" && (
          <div className="sb-arch">
            <p className="sb-lead">Build a {archLabel(architecture)} skill from this recording.</p>
            <BuilderDestinationDisclosure settings={providerSettings} />
            <div className="sb-placement-picker" role="group" aria-label="Skill destination">
              <span className="eyebrow">Choose the delivery target before planning</span>
              <div className="arch-grid">
                {placementModel.actions.map((action) => {
                  if (action.placement === "install") return null;
                  const skillPlacement = action.placement;
                  return (
                    <button
                      type="button"
                      key={skillPlacement}
                      className={`arch-card${placement === skillPlacement ? " on" : ""}`}
                      aria-pressed={placement === skillPlacement}
                      onClick={() => setPlacement(skillPlacement)}
                      title={action.title}
                    >
                      <span className="arch-name">{action.label}</span>
                      <span className="arch-note">{action.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <button className="record-cta" disabled={!providerSettings?.available} onClick={() => void runPlan()}>
              Plan the skill →
            </button>
          </div>
        )}

        {busy && (
          <div className="status-line">
            <span className="spinner" />
            <span className="status-text">{statusLine || "Working…"}</span>
            {phase === "planning" && (
              <button className="linky status-cancel" onClick={cancelRun}>
                Cancel
              </button>
            )}
          </div>
        )}

        {phase === "plan" && plan && (
          <div className="sb-plan">
            <div className="sb-planhead">
              <EditableText
                as="div"
                className="sb-title ed-title"
                value={plan.title}
                placeholder="Skill title"
                ariaLabel="Skill title"
                onChange={(v) => updatePlan({ title: v })}
              />
              <code className="sb-slug">{plan.name}</code>
            </div>
            <EditableText
              as="p"
              multiline
              className="sb-desc ed-desc"
              value={plan.description}
              placeholder="One-line description of what this skill does"
              ariaLabel="Skill description"
              onChange={(v) => updatePlan({ description: v })}
            />

            <div className="sb-sec sb-plan-prose">
              <span className="eyebrow">Summary</span>
              <EditableText
                as="p"
                multiline
                className="ed-detail"
                value={plan.summary}
                placeholder="Concise summary of the reviewed skill"
                ariaLabel="Skill summary"
                onChange={(v) => updatePlan({ summary: v })}
              />
              <span className="eyebrow">Generalization</span>
              <EditableText
                as="p"
                multiline
                className="ed-detail"
                value={plan.generalization}
                placeholder="How this recording becomes a repeatable procedure"
                ariaLabel="Skill generalization"
                onChange={(v) => updatePlan({ generalization: v })}
              />
            </div>

            <div className="sb-sec">
              <span className="eyebrow">What the skill will do</span>
              <p className="sb-refine-hint">
                Click any step to edit, or a highlighted value to change it. Reorder, add or remove as needed.
              </p>
              <SkillStepTiles
                steps={plan.steps}
                onChange={(steps) => updatePlan({ steps })}
                values={plan.values}
                onChangeValues={(values) => updatePlan({ values })}
              />
            </div>

            <div className="sb-sec sb-tools-review">
              <label className="eyebrow" htmlFor={`skill-allowed-tools-${sessionId}`}>
                Approved allowed tools
              </label>
              <p id={`skill-allowed-tools-help-${sessionId}`} className="sb-refine-hint">
                {placement === "codex-user" || placement === "codex-repository"
                  ? "Current Codex Agent Skill metadata does not enforce this field. Keep it blank; incompatible entries are refused during preview."
                  : plan.architecture === "scout" || plan.architecture === "cowork"
                    ? "One exact target-supported capability per line. Blank omits allowed-tools and does not restrict the destination's default tools."
                    : "This portable profile declares no host-specific allowlist. Keep it blank unless the destination documents exact supported entries."}
              </p>
              <textarea
                id={`skill-allowed-tools-${sessionId}`}
                className="sb-tools-input"
                aria-describedby={`skill-allowed-tools-help-${sessionId}`}
                value={plan.allowedTools.join("\n")}
                onChange={(event) => updatePlan({
                  allowedTools: event.currentTarget.value
                    .split(/\r?\n/u)
                    .map((tool) => tool.trim())
                    .filter(Boolean),
                })}
                placeholder="Leave blank unless the selected host documents exact entries"
                spellCheck={false}
              />
            </div>

            <div className="sb-sec sb-values-review">
              <span className="eyebrow">Approved fixed values</span>
              <p className="sb-refine-hint">
                These exact names and literals are rendered into the skill. Remove any value that should not ship.
              </p>
              {plan.values.map((value, index) => (
                <div className="sb-value-row" key={index}>
                  <label>
                    <span>Token id</span>
                    <input
                      aria-label={`Fixed value ${index + 1} token id`}
                      value={value.id}
                      onChange={(event) => updatePlan({
                        values: plan.values.map((item, at) =>
                          at === index ? { ...item, id: event.currentTarget.value } : item),
                      })}
                    />
                  </label>
                  <label>
                    <span>Name</span>
                    <input
                      aria-label={`Fixed value ${index + 1} name`}
                      value={value.name}
                      onChange={(event) => updatePlan({
                        values: plan.values.map((item, at) =>
                          at === index ? { ...item, name: event.currentTarget.value } : item),
                      })}
                    />
                  </label>
                  <label className="sb-value-literal">
                    <span>Literal</span>
                    <textarea
                      aria-label={`Fixed value ${index + 1} literal`}
                      value={value.value}
                      onChange={(event) => updatePlan({
                        values: plan.values.map((item, at) =>
                          at === index ? { ...item, value: event.currentTarget.value } : item),
                      })}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost"
                    aria-label={`Remove fixed value ${index + 1}`}
                    onClick={() => updatePlan({ values: plan.values.filter((_item, at) => at !== index) })}
                  >
                    Remove
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="ghost sb-value-add"
                onClick={() => updatePlan({
                  values: [
                    ...plan.values,
                    { id: `value_${plan.values.length + 1}`, name: "", value: "" },
                  ],
                })}
              >
                Add fixed value
              </button>
            </div>
          </div>
        )}

        {phase === "preview" && preview && (
          <div className="sb-preview">
            <div className="sb-preview-head">
              <div>
                <span className="eyebrow">Delivery preview</span>
                <h2 className="sb-title">Review the exact package before applying</h2>
              </div>
              <span
                className={`sb-preview-status ${preview.canApply && preview.previewId ? "ready" : "blocked"}`}
              >
                {preview.canApply && preview.previewId ? "Ready to apply" : "Cannot apply"}
              </span>
            </div>

            <dl className="sb-preview-facts">
              <div>
                <dt>Host</dt>
                <dd>{preview.hostLabel}</dd>
              </div>
              <div>
                <dt>Scope</dt>
                <dd>{preview.scopeLabel}</dd>
              </div>
              <div>
                <dt>Placement</dt>
                <dd>
                  {skillPlacementLabel(preview.placement)} · <code>{preview.placement}</code>
                </dd>
              </div>
              <div>
                <dt>Operation</dt>
                <dd>{previewOperationLabel(preview.operation)}</dd>
              </div>
            </dl>

            <div className="sb-preview-section">
              <span className="eyebrow">Canonical destination</span>
              <code className="sb-path">{preview.canonicalDestination}</code>
            </div>

            <div className="sb-preview-section">
              <span className="eyebrow">Exact files</span>
              <ul className="sb-package-files">
                {preview.files.map((file) => (
                  <li key={file.path}>
                    <div>
                      <code>{file.path}</code>
                      {file.ownedMetadata && <span className="sb-file-note">Ownership metadata</span>}
                    </div>
                    <span>{file.bytes.toLocaleString()} bytes</span>
                    <code className="sb-hash">SHA-256 {file.sha256}</code>
                  </li>
                ))}
              </ul>
              <p className="sb-fingerprint">
                Package fingerprint <code>{preview.packageFingerprint}</code>
              </p>
            </div>

            <div className="sb-preview-section">
              <span className="eyebrow">Compatibility</span>
              <p>
                <strong>{compatibilityStatusLabel(preview.compatibility)}</strong>{" "}
                <span>{preview.compatibilityLabel}</span>
              </p>
            </div>

            {preview.warnings.length > 0 && (
              <div className="sb-preview-warning" role="note">
                <strong>Warnings</strong>
                <ul>
                  {preview.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}

            {(!preview.canApply || !preview.previewId) && (
              <div className="sb-preview-refusal" role="alert">
                <strong>Delivery refused</strong>
                <span>
                  {preview.reason ??
                    "This destination cannot be applied from the current validated preview."}
                </span>
              </div>
            )}
          </div>
        )}

        {phase === "done" && builtSkill && (
          <div className="sb-done sb-deliveries">
            <div className="sb-check" aria-hidden>
              ✓
            </div>
            <h2 className="sb-title">Managed skill deliveries</h2>
            <p>
              <code className="sb-slug">{builtSkill.name}</code> was rendered from the reviewed
              plan. Reveal and removal stay bound to each exact owned delivery.
            </p>

            {builtSkill.deliveries.length === 0 && (
              <div className="sb-preview-warning" role="note">
                <strong>No managed deliveries remain.</strong>
                {builtSkill.exportedPath && (
                  <>
                    <span>
                      This legacy v1 path has no delivery ID. Read-only reveal remains available;
                      ownership update and removal are unavailable.
                    </span>
                    <code className="sb-path">{builtSkill.exportedPath}</code>
                    <button
                      type="button"
                      className="record-cta"
                      disabled={deliveryBusyId !== null}
                      onClick={() => void revealLegacyDelivery()}
                    >
                      {deliveryBusyId === "legacy" ? "Revealing…" : "Reveal legacy file"}
                    </button>
                  </>
                )}
              </div>
            )}

            <div className="sb-delivery-list">
              {builtSkill.deliveries.map((delivery) => (
                <article className="sb-delivery" key={delivery.id}>
                  <div className="sb-delivery-head">
                    <div>
                      <strong>{skillPlacementLabel(delivery.placement)}</strong>
                      <span>
                        {skillHostLabel(delivery.host)} · {skillScopeLabel(delivery.scope)} ·{" "}
                        <code>{delivery.placement}</code>
                      </span>
                    </div>
                    <span className="sb-compatibility">
                      {compatibilityStatusLabel(delivery.compatibility)}
                    </span>
                  </div>
                  <code className="sb-path">{delivery.target}</code>
                  <ul className="sb-package-files compact">
                    {delivery.files.map((file) => (
                      <li key={file.path}>
                        <div>
                          <code>{file.path}</code>
                          <span>{file.bytes.toLocaleString()} bytes</span>
                        </div>
                        <code className="sb-hash">SHA-256 {file.sha256}</code>
                      </li>
                    ))}
                  </ul>
                  <p className="sb-fingerprint">
                    Package fingerprint <code>{delivery.packageFingerprint}</code>
                  </p>

                  {removeConfirmId === delivery.id ? (
                    <div className="sb-remove-confirm" role="alert">
                      <span>
                        Remove only this exact unchanged owned delivery? Main-process confirmation
                        and ownership checks still apply.
                      </span>
                      <div>
                        <button
                          type="button"
                          className="ghost danger"
                          disabled={deliveryBusyId === delivery.id}
                          onClick={() => void removeDelivery(delivery.id)}
                        >
                          {deliveryBusyId === delivery.id ? "Removing…" : "Confirm removal"}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={deliveryBusyId === delivery.id}
                          onClick={() => setRemoveConfirmId(null)}
                        >
                          Keep delivery
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="sb-delivery-actions">
                      <button
                        type="button"
                        className="record-cta"
                        disabled={deliveryBusyId === delivery.id}
                        onClick={() => void revealDelivery(delivery.id)}
                      >
                        Reveal exact delivery
                      </button>
                      <button
                        type="button"
                        className="ghost danger"
                        disabled={deliveryBusyId !== null}
                        onClick={() => setRemoveConfirmId(delivery.id)}
                      >
                        Remove…
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          </div>
        )}
      </div>

      {phase === "plan" && plan && (
        <div className="ws-foot">
          <span className="foot-status">
            Target: {skillPlacementLabel(placement)}
          </span>
          <div className="ws-foot-actions">
            <button className="record-cta" onClick={() => void previewDelivery()}>
              Preview delivery →
            </button>
          </div>
        </div>
      )}

      {phase === "preview" && preview && (
        <div className="ws-foot">
          <span className="foot-status">
            {preview.canApply && preview.previewId
              ? "Preview ready for approval"
              : "Delivery blocked"}
          </span>
          <div className="ws-foot-actions">
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setPreview(null);
                setPhase("plan");
              }}
            >
              Back to reviewed plan
            </button>
            <button
              type="button"
              className="record-cta"
              disabled={!preview.canApply || !preview.previewId}
              onClick={() => void applyPreview()}
            >
              Apply reviewed delivery
            </button>
          </div>
        </div>
      )}

      {phase === "done" && builtSkill && (
        <div className="ws-foot">
          <span className="foot-status">
            {builtSkill.deliveries.length} managed{" "}
            {builtSkill.deliveries.length === 1 ? "delivery" : "deliveries"}
          </span>
          {plan && (
            <div className="ws-foot-actions">
              <button
                type="button"
                className="ghost"
                disabled={deliveryBusyId !== null}
                onClick={() => setPhase("plan")}
              >
                Return to reviewed plan
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function archLabel(id: SkillArchitecture): string {
  return ARCHITECTURES.find((a) => a.id === id)?.label ?? id;
}

/* --- Automation builder --------------------------------------------------- */

function AutomationBuilderView({
  sessionId,
  architecture: initialArch,
  startedAt,
  hasAutomation,
  providerSettings,
  onClose,
}: {
  sessionId: string;
  architecture: SkillArchitecture;
  startedAt: number | null;
  hasAutomation: boolean;
  providerSettings: AgentProviderSettings | null;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<BuildPhase>(hasAutomation ? "loading" : "ready");
  const [architecture, setArchitecture] = useState<SkillArchitecture>(initialArch);
  const [plan, setPlan] = useState<AutomationPlan | null>(null);
  const [statusLine, setStatusLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [exportedPath, setExportedPath] = useState("");
  const [builtName, setBuiltName] = useState("");
  const canceled = useRef(false);
  const inFlight = useRef(false);
  // The initial architecture can reflect a prior skill choice while a saved automation loads.
  const automationInstallTargetLabel =
    phase === "done"
      ? buildTargetFor(architecture, "automation").installTargetLabel
      : "";

  const updatePlan = useCallback((part: Partial<AutomationPlan>) => {
    setPlan((prev) => (prev ? { ...prev, ...part } : prev));
  }, []);

  useEffect(() => {
    return () => {
      if (inFlight.current) void window.skillRecorder.cancelAutomation(sessionId);
    };
  }, [sessionId]);

  // Reopen straight to the exported state if this recording already has one.
  useEffect(() => {
    let live = true;
    void window.skillRecorder.getAutomation(sessionId).then((a: BuiltAutomation | null) => {
      if (!live) return;
      if (a?.exportedPath) {
        setBuiltName(a.name);
        setExportedPath(a.exportedPath);
        setArchitecture(a.architecture);
        if (a.plan) setPlan(a.plan);
        setPhase("done");
      } else if (hasAutomation) {
        setPhase("ready");
      }
    });
    return () => {
      live = false;
    };
  }, [sessionId, hasAutomation]);

  useEffect(() => {
    return window.skillRecorder.onAutomationProgress((p: AutomationBuildProgress) => {
      if (p.sessionId === sessionId) setStatusLine(p.message);
    });
  }, [sessionId]);

  const runPlan = useCallback(async () => {
    canceled.current = false;
    inFlight.current = true;
    setError(null);
    setStatusLine("Planning the automation…");
    setPhase("planning");
    const res = await window.skillRecorder.buildAutomation({ sessionId, architecture });
    inFlight.current = false;
    if (res.ok && res.plan) {
      setPlan(res.plan);
      setPhase("plan");
    } else if (!canceled.current) {
      setError(res.error ?? "Planning failed");
      setPhase("ready");
    }
  }, [sessionId, architecture]);

  const create = useCallback(async () => {
    if (!plan) return;
    canceled.current = false;
    inFlight.current = true;
    setError(null);
    setStatusLine("Writing the automation…");
    setPhase("creating");
    const res = await window.skillRecorder.createAutomation(sessionId, plan);
    inFlight.current = false;
    if (res.ok && res.automation) {
      setBuiltName(res.automation.name);
      setExportedPath(res.path ?? res.automation.exportedPath ?? "");
      setPhase("done");
    } else if (!canceled.current) {
      setError(res.error ?? "Could not create the automation");
      setPhase("plan");
    }
  }, [sessionId, plan]);

  const cancelRun = useCallback(async () => {
    canceled.current = true;
    inFlight.current = false;
    setStatusLine("Stopping…");
    await window.skillRecorder.cancelAutomation(sessionId);
    setPhase(plan ? "plan" : "ready");
  }, [sessionId, plan]);

  const busy = phase === "planning" || phase === "creating";

  return (
    <section className="ws">
      <div className="ws-head">
        <div className="ws-titles">
          <span className="eyebrow">{phase === "done" ? "Automation" : "Create automation"}</span>
          <span className="ws-when">{formatWhen(startedAt)}</span>
        </div>
        <div className="ws-head-actions">
          {providerSettings && phase !== "done" && (
            <span className="provider-route-chip" title={providerSettings.destination.origin}>
              {providerSettings.destination.label}
              {providerSettings.provider === "openai-compatible" ? ` · ${providerSettings.model}` : ""}
            </span>
          )}
          <button
            className="ghost"
            onClick={onClose}
            disabled={busy}
            title={phase === "done" ? "View this recording's analysis" : "Back to the analysis"}
          >
            {phase === "done" ? "Analysis" : "Close"}
          </button>
        </div>
      </div>

      <div className="ws-body">
        {error && <AnalysisError error={error} />}

        {phase === "loading" && (
          <div className="status-line">
            <span className="spinner" />
            <span className="status-text">Opening the automation…</span>
          </div>
        )}

        {phase === "ready" && (
          <div className="sb-arch">
            <p className="sb-lead">Build a {archLabel(architecture)} automation from this recording.</p>
            <BuilderDestinationDisclosure settings={providerSettings} />
            <button className="record-cta" disabled={!providerSettings?.available} onClick={() => void runPlan()}>
              Plan the automation →
            </button>
          </div>
        )}

        {busy && (
          <div className="status-line">
            <span className="spinner" />
            <span className="status-text">{statusLine || "Working…"}</span>
            <button className="linky status-cancel" onClick={cancelRun}>
              Cancel
            </button>
          </div>
        )}

        {phase === "plan" && plan && (
          <div className="sb-plan">
            <div className="sb-planhead">
              <EditableText
                as="div"
                className="sb-title ed-title"
                value={plan.title}
                placeholder="Automation title"
                ariaLabel="Automation title"
                onChange={(v) => updatePlan({ title: v })}
              />
              <code className="sb-slug">{plan.name}</code>
            </div>
            <EditableText
              as="p"
              multiline
              className="sb-desc ed-desc"
              value={plan.description}
              placeholder="One-line description of what this automation does"
              ariaLabel="Automation description"
              onChange={(v) => updatePlan({ description: v })}
            />

            <div className="sb-sec">
              <span className="eyebrow">When it runs</span>
              <p className="sb-refine-hint">
                A recording has no schedule of its own — set when this automation should run.
              </p>
              <ScheduleEditor
                schedule={plan.trigger.schedule}
                onChange={(schedule) => updatePlan({ trigger: { ...plan.trigger, schedule } })}
              />
              {plan.trigger.type === "condition" && plan.trigger.condition && (
                <span className="trigger-cond">Only when: {plan.trigger.condition}</span>
              )}
            </div>

            <div className="sb-sec">
              <span className="eyebrow">What the automation will do</span>
              <p className="sb-refine-hint">
                Click any step to edit, or a highlighted value to change it. Reorder, add or remove as needed.
              </p>
              <AutomationStepTiles
                steps={plan.steps}
                onChange={(steps) => updatePlan({ steps })}
                values={plan.values}
                onChangeValues={(values) => updatePlan({ values })}
              />
            </div>
          </div>
        )}

        {phase === "done" && (
          <div className="sb-done">
            <div className="sb-check" aria-hidden>
              ✓
            </div>
            <h2 className="sb-title">Automation ready</h2>
            <p>
              <code className="sb-slug">{builtName}</code> is built for {archLabel(architecture)}.
            </p>
            {exportedPath && <p className="sb-path">{exportedPath}</p>}
            <p className="sb-import-hint">
              Import it into {automationInstallTargetLabel}: open{" "}
              {automationInstallTargetLabel} → Automations → Import, and choose this bundle
              folder.
            </p>
          </div>
        )}
      </div>

      {phase === "plan" && plan && (
        <div className="ws-foot">
          <span className="foot-status" />
          <div className="ws-foot-actions">
            <button
              className="record-cta"
              onClick={() => void create()}
              title="Create and export the automation bundle"
            >
              Create &amp; export automation
            </button>
          </div>
        </div>
      )}

      {phase === "done" && (
        <div className="ws-foot">
          <span className="foot-status">Automation created</span>
          <div className="ws-foot-actions">
            {exportedPath && (
              <button
                className="record-cta"
                onClick={() => void window.skillRecorder.revealAutomation(sessionId)}
              >
                Reveal bundle
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
