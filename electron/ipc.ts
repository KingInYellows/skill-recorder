import {
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "electron";
import os from "node:os";
import path from "node:path";

import type {
  AnalysisEditInput,
  AnalysisFeedbackInput,
  AnalyzeResult,
  AutomationBuildInput,
  AutomationCreateResult,
  AutomationPlanResult,
  DebugBundleResult,
  DeleteSessionResult,
  MicrophoneSettingsResult,
  NarrationActionResult,
  ScreenSettingsResult,
  SessionCounts,
  SkillBuildInput,
  SkillCreateResult,
  SkillPlacement,
  SkillPlanResult,
} from "../common/ipc";
import {
  AnalysisFeedbackInputSchema,
  AutomationBuildInputSchema,
  IPC,
  SkillBuildInputSchema,
} from "../common/ipc";
import type { AutomationPlan } from "../common/automation";
import type { NarrationLanguage } from "../common/narration";
import type { SensitiveReport } from "../common/sensitive";
import type { SkillPlan } from "../common/skill";
import {
  assertPersistedAutomationRevealTarget,
  AutomationBuilder,
  loadPersistedAutomation,
} from "./automationbuilder/builder";
import { revealOwnedArtifact } from "./artifact-reveal";
import { openCopilotSignIn } from "./copilot-signin";
import { buildDebugInfo, writeDebugBundle } from "./debug-bundle";
import { Describer, loadPersistedAnalysis } from "./describer/describer";
import type { RedactionContext } from "./describer/tools";
import { runDoctor } from "./doctor";
import { createLogger } from "./logger";
import type { AudioRecorder } from "./audio/recorder";
import type { NarrationManager } from "./narration/manager";
import type { RecorderController } from "./recorder/controller";
import type { ScreenSourceService } from "./video/sources";
import { isValidSessionId } from "./recorder/session-store";
import {
  authorizeExactWindowIpcHandler,
  authorizeLibraryIpcHandler,
  type LibraryWindowPort,
} from "./library-ipc";
import { OcrFrameRedactor, WITHHOLD_FRAME_REDACTOR } from "./sensitive/frame-redact";
import type { SensitiveModelManager } from "./sensitive/model-manager";
import { buildMandatoryProviderTextRedaction } from "./sensitive/provider-text-redaction";
import { loadSensitiveReport, saveSensitiveReport } from "./sensitive/scanner";
import { deleteSession, listSessions } from "./sessions";
import type { SessionOperationGate } from "./session-operation-gate";
import {
  deriveSessionCounts,
  SESSION_COUNTS_ACCESS_DENIED,
} from "./session-counts";
import {
  assertPersistedSkillRevealTarget,
  loadPersistedSkill,
  SkillBuilder,
  type SkillTarget,
} from "./skillbuilder/builder";

const log = createLogger("IPC");

const SAFE_PROVIDER_BLOCK_MESSAGES = new Set([
  "The on-device sensitive-data check failed, so nothing was sent for analysis.",
  "The on-device sensitive-data check failed, so nothing was sent to the provider.",
]);

/** Preserve only repository-authored privacy-block messages; all other thrown
 * values collapse at the renderer/log boundary so paths and captured content
 * cannot escape through an OS, parser, detector, or archiver error. */
function rendererSafeWorkflowError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return SAFE_PROVIDER_BLOCK_MESSAGES.has(message) ? message : fallback;
}

/** Wire the renderer-facing invoke channels to the recorder, describer, builders + doctor. */
export function registerIpc(
  recorder: RecorderController,
  describer: Describer,
  builder: SkillBuilder,
  automationBuilder: AutomationBuilder,
  narration: NarrationManager,
  microphones: AudioRecorder,
  screens: ScreenSourceService,
  sensitiveModels: SensitiveModelManager,
  isRecordingStartPending: () => boolean,
  isProviderSwitching: () => boolean,
  sessionOperations: SessionOperationGate,
  getRecorderWindow: () => LibraryWindowPort | null,
  getLibraryWindow: () => LibraryWindowPort | null,
): void {
  const deletionInProgress = { ok: false, error: "This recording is being deleted." } as const;
  const sessionBusy = {
    ok: false,
    error: "Another operation is already using this recording. Wait for it to finish.",
  } as const;
  const operationUnavailable = (sessionId: string) =>
    sessionOperations.isDeleting(sessionId) ? deletionInProgress : sessionBusy;
  const providerChangeInProgress = {
    ok: false,
    error: "Provider settings are changing. Wait for the destination disclosure to update.",
  } as const;
  const handleLibrary = <TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult,
  ): void => {
    ipcMain.handle(channel, authorizeLibraryIpcHandler(getLibraryWindow, handler));
  };

  ipcMain.handle(IPC.stop, () => recorder.stop());
  ipcMain.handle(IPC.discard, () => recorder.discard());
  ipcMain.handle(IPC.microphone, (_event, enabled: boolean) =>
    recorder.setMicrophoneEnabled(enabled, microphones.effectiveDeviceId()),
  );
  ipcMain.handle(IPC.microphoneSettings, () => microphones.settings());
  ipcMain.handle(
    IPC.microphoneNarration,
    async (_event, enabled: boolean): Promise<MicrophoneSettingsResult> => {
      if (typeof enabled !== "boolean") {
        return {
          ok: false,
          status: microphones.settings(),
          error: "Invalid narration preference.",
        };
      }
      if (recorder.state === "recording" || isRecordingStartPending()) {
        return {
          ok: false,
          status: microphones.settings(),
          error: "Choose the next recording's narration state after this recording ends.",
        };
      }
      return microphones.setNarrationEnabled(enabled);
    },
  );
  ipcMain.handle(IPC.screenSettings, () => screens.refresh());
  ipcMain.handle(
    IPC.screenSource,
    async (_event, sourceId: string): Promise<ScreenSettingsResult> => {
      if (typeof sourceId !== "string" || !sourceId) {
        return {
          ok: false,
          status: screens.settings(),
          error: "Invalid screen selection.",
        };
      }
      if (recorder.state === "recording") {
        return {
          ok: false,
          status: screens.settings(),
          error: "Choose the next recording's screen after this recording ends.",
        };
      }
      return screens.selectSource(sourceId);
    },
  );
  ipcMain.handle(
    IPC.microphoneDevice,
    async (_event, deviceId: string): Promise<MicrophoneSettingsResult> => {
      if (typeof deviceId !== "string" || !deviceId) {
        return {
          ok: false,
          status: microphones.settings(),
          error: "Invalid microphone selection.",
        };
      }
      const previousDeviceId = microphones.effectiveDeviceId();
      const selected = await microphones.selectDevice(deviceId);
      if (
        !selected.ok ||
        recorder.status().microphone.state !== "on" ||
        microphones.effectiveDeviceId() === previousDeviceId
      ) {
        return selected;
      }
      const switched = await recorder.setMicrophoneDevice(
        microphones.effectiveDeviceId(),
      );
      if (!switched.ok) {
        return {
          ok: false,
          status: microphones.settings(),
          error: switched.error ?? "Could not switch microphones.",
        };
      }
      return { ok: true, status: microphones.settings() };
    },
  );
  ipcMain.handle(IPC.narrationLanguage, (_event, language: NarrationLanguage) =>
    recorder.setNarrationLanguage(language),
  );
  ipcMain.handle(IPC.status, () => recorder.status());
  ipcMain.handle(IPC.marker, (_event, note: string) => recorder.marker(note));
  ipcMain.handle(IPC.doctor, () => runDoctor());
  handleLibrary(IPC.copilotSignIn, () => openCopilotSignIn());
  ipcMain.handle(IPC.narrationStatus, () => narration.status());
  ipcMain.handle(IPC.narrationDownload, () => narration.downloadModel());
  handleLibrary(
    IPC.narrationTranscribe,
    async (_event, sessionId: string): Promise<NarrationActionResult> => {
      if (!isValidSessionId(sessionId)) return { ok: false, error: "Unknown session." };
      const attempt = await sessionOperations.runOperation(
        sessionId,
        () => narration.transcribeSession(sessionId),
      );
      if (!attempt.acquired) {
        return attempt.reason === "deleting" ? deletionInProgress : sessionBusy;
      }
      return attempt.value;
    },
  );

  const resolveSessionId = (sessionId?: string): string | null => {
    if (sessionId) return sessionId;
    const dir = recorder.lastSessionDir();
    return dir ? path.basename(dir) : null;
  };

  ipcMain.handle(IPC.sensitiveModelStatus, () => sensitiveModels.status());
  ipcMain.handle(IPC.sensitiveSetAdvanced, (_event, enabled: boolean) => {
    if (typeof enabled !== "boolean") return { ok: false, error: "Invalid preference." };
    return sensitiveModels.setAdvanced(enabled);
  });
  ipcMain.handle(IPC.sensitiveDownloadModels, () => sensitiveModels.downloadModels());

  /**
   * Run the on-device pre-send scan and build the redaction context threaded into
   * the describer. Text scanning is mandatory. Screen images are available only
   * when the local OCR layer is enabled and ready; otherwise they are withheld.
   * A scanner failure blocks analysis instead of failing open.
   */
  const buildRedaction = async (
    sessionId: string,
    providerBoundInputs: readonly unknown[] = [],
  ): Promise<{ redaction: RedactionContext; report?: SensitiveReport }> => {
    try {
      const { report, values, redactText } =
        await buildMandatoryProviderTextRedaction(sessionId, { providerBoundInputs });
      if (!sensitiveModels.isAdvancedEnabled()) {
        return {
          redaction: { redactText, frameRedactor: WITHHOLD_FRAME_REDACTOR },
          report,
        };
      }
      // Blur on-screen matches in frames too. If the OCR model is still provisioning
      // (typically a fresh first run) wait briefly for it rather than dropping frames;
      // only withhold if it can't be made ready in time (so Analyze never hangs, e.g.
      // offline).
      await sensitiveModels.ensureReady();
      const frameRedactor = new OcrFrameRedactor({ ocr: sensitiveModels.getOcr(), knownValues: values });
      return { redaction: { redactText, frameRedactor }, report };
    } catch {
      log.warn("sensitive pre-send scan failed; analysis blocked");
      throw new Error("The on-device sensitive-data check failed, so nothing was sent for analysis.");
    }
  };

  /**
   * Fold the frame-blur tally (known only after the describer has pulled frames)
   * into the pre-send text report, and decide whether there's anything worth
   * surfacing. Returns undefined when protection was off/failed or nothing was
   * hidden, so the UI shows a review only when it has something to say.
   */
  const summarizeProtection = (
    report: SensitiveReport | undefined,
    redaction: RedactionContext,
  ): SensitiveReport | undefined => {
    if (!report) return undefined;
    const { framesBlurred, regionsBlurred } = redaction.frameRedactor?.stats ?? {
      framesBlurred: 0,
      regionsBlurred: 0,
    };
    const images = regionsBlurred > 0 ? { framesBlurred, regionsBlurred } : undefined;
    if (report.totalFindings === 0 && !images) return undefined;
    return images ? { ...report, images } : report;
  };

  handleLibrary(
    IPC.analyze,
    async (_event, sessionId?: string): Promise<AnalyzeResult> => {
      const id = resolveSessionId(sessionId);
      if (!id) return { ok: false, error: "No completed session to analyze yet." };
      if (!isValidSessionId(id)) return { ok: false, error: "Unknown session." };
      if (isProviderSwitching()) return providerChangeInProgress;
      if (!sessionOperations.beginOperation(id)) return operationUnavailable(id);
      try {
        // Transcribe any recorded voice first so analysis never silently runs without
        // the user's spoken intent. A failure falls through with the existing visible
        // narration warning and the audio remains saved.
        await narration.ensureTranscribedForAnalysis(id);
        // Mandatory pre-send scan: text is masked, and frames are either locally
        // redacted or withheld, before any configured provider is invoked.
        const { redaction, report } = await buildRedaction(id);
        const analysis = await describer.analyze(id, redaction);
        const review = summarizeProtection(report, redaction);
        saveSensitiveReport(id, review);
        return { ok: true, analysis, review };
      } catch (err) {
        const error = rendererSafeWorkflowError(
          err,
          "Analysis failed before a validated result was produced.",
        );
        log.warn("analysis failed before a validated result was produced");
        return { ok: false, error };
      } finally {
        sessionOperations.endOperation(id);
      }
    },
  );

  handleLibrary(
    IPC.analyzeFeedback,
    async (_event, input: AnalysisFeedbackInput): Promise<AnalyzeResult> => {
      const parsedInput = AnalysisFeedbackInputSchema.safeParse(input);
      if (!parsedInput.success) {
        return { ok: false, error: "The analysis feedback request is invalid." };
      }
      const request = parsedInput.data;
      if (!isValidSessionId(request.sessionId)) return { ok: false, error: "Unknown session." };
      if (isProviderSwitching()) return providerChangeInProgress;
      if (!sessionOperations.beginOperation(request.sessionId)) {
        return operationUnavailable(request.sessionId);
      }
      try {
        const feedback = { overall: request.overall, steps: request.steps };
        // Re-scan + rebind the redactor so the feedback round stays masked too.
        const { redaction, report } = await buildRedaction(request.sessionId, [feedback]);
        const analysis = await describer.feedback(
          request.sessionId,
          feedback,
          redaction,
        );
        const review = summarizeProtection(report, redaction);
        saveSensitiveReport(request.sessionId, review);
        return { ok: true, analysis, review };
      } catch (err) {
        const error = rendererSafeWorkflowError(
          err,
          "Analysis feedback failed before a validated revision was produced.",
        );
        log.warn("analysis feedback failed before a validated revision was produced");
        return { ok: false, error };
      } finally {
        sessionOperations.endOperation(request.sessionId);
      }
    },
  );

  handleLibrary(IPC.getAnalysis, (_event, sessionId: string) =>
    isValidSessionId(sessionId) ? loadPersistedAnalysis(sessionId) : null,
  );

  handleLibrary(IPC.sensitiveGetReport, (_event, sessionId: string) =>
    isValidSessionId(sessionId) ? loadSensitiveReport(sessionId) : null,
  );

  handleLibrary(IPC.updateAnalysis, async (_event, input: AnalysisEditInput): Promise<AnalyzeResult> => {
    if (!isValidSessionId(input?.sessionId)) return { ok: false, error: "Unknown session." };
    if (!sessionOperations.beginOperation(input.sessionId)) {
      return operationUnavailable(input.sessionId);
    }
    try {
      const analysis = await describer.edit(input.sessionId, {
        title: input.title,
        intent: input.intent,
        steps: input.steps,
      });
      return { ok: true, analysis };
    } catch {
      log.warn("analysis update failed validation or persistence");
      return { ok: false, error: "The analysis edit could not be safely applied." };
    } finally {
      sessionOperations.endOperation(input.sessionId);
    }
  });

  handleLibrary(IPC.cancelAnalysis, async (_event, sessionId: string) => {
    if (isValidSessionId(sessionId)) await describer.cancel(sessionId);
    return { ok: true };
  });

  ipcMain.handle(
    IPC.sessionCounts,
    authorizeExactWindowIpcHandler(
      getRecorderWindow,
      SESSION_COUNTS_ACCESS_DENIED,
      async (): Promise<SessionCounts> => deriveSessionCounts(await listSessions()),
    ),
  );

  handleLibrary(IPC.listSessions, () => listSessions());

  handleLibrary(IPC.deleteSession, async (_event, sessionId: string): Promise<DeleteSessionResult> => {
    if (!isValidSessionId(sessionId)) return { ok: false, error: "Unknown session." };
    if (recorder.status().sessionId === sessionId) {
      return { ok: false, error: "You can't delete a recording while it's still in progress." };
    }
    if (recorder.isPostProcessing(sessionId)) {
      return {
        ok: false,
        error: "This recording is still being processed. Wait for that to finish before deleting it.",
      };
    }
    if (describer.isAnalyzing(sessionId)) {
      return { ok: false, error: "This recording is being analyzed. Cancel that first, then delete." };
    }
    if (narration.isBusyWith(sessionId)) {
      return { ok: false, error: "This recording is being transcribed. Wait for that to finish before deleting it." };
    }
    if (builder.isBuilding(sessionId)) {
      return { ok: false, error: "This recording is being turned into a skill. Cancel that first, then delete." };
    }
    if (automationBuilder.isBuilding(sessionId)) {
      return {
        ok: false,
        error: "This recording is being turned into an automation. Cancel that first, then delete.",
      };
    }
    if (!sessionOperations.beginDeletion(sessionId)) {
      return { ok: false, error: "This recording is busy or already being deleted." };
    }
    try {
      await describer.forget(sessionId); // release any idle agent holding the folder
      await builder.forget(sessionId);
      await automationBuilder.forget(sessionId);
      await deleteSession(sessionId);
      recorder.forgetSession(sessionId); // clear the "last completed" pointer if it was this one
      return { ok: true };
    } catch {
      log.warn("session deletion failed");
      return { ok: false, error: "The recording could not be deleted." };
    } finally {
      sessionOperations.endDeletion(sessionId);
    }
  });

  handleLibrary(
    IPC.exportDebugBundle,
    async (event, sessionId: string): Promise<DebugBundleResult> => {
      if (!isValidSessionId(sessionId)) return { ok: false, error: "Unknown session." };
      // The session folder is still being written while it records; refuse to zip
      // a moving target. Analyzing/building are read-only, so those are allowed.
      if (recorder.status().sessionId === sessionId) {
        return {
          ok: false,
          error: "You can't download details while this recording is still in progress.",
        };
      }
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const opts: SaveDialogOptions = {
        title: "Download session details",
        defaultPath: path.join(
          os.homedir(),
          "Downloads",
          `skill-recorder-debug-${sessionId}.zip`,
        ),
        filters: [{ name: "Zip archive", extensions: ["zip"] }],
      };
      const result = win
        ? await dialog.showSaveDialog(win, opts)
        : await dialog.showSaveDialog(opts);
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      try {
        await writeDebugBundle(sessionId, result.filePath, buildDebugInfo(sessionId));
        shell.showItemInFolder(result.filePath); // hand the file to the user to attach
        return { ok: true, path: result.filePath };
      } catch {
        log.warn("debug bundle export failed");
        return { ok: false, error: "The diagnostic bundle could not be created." };
      }
    },
  );

  handleLibrary(IPC.buildSkill, async (_event, input: SkillBuildInput): Promise<SkillPlanResult> => {
    const parsedInput = SkillBuildInputSchema.safeParse(input);
    if (!parsedInput.success) return { ok: false, error: "The Skill planning request is invalid." };
    const request = parsedInput.data;
    if (!isValidSessionId(request.sessionId)) return { ok: false, error: "Unknown session." };
    if (isProviderSwitching()) return providerChangeInProgress;
    if (!sessionOperations.beginOperation(request.sessionId)) {
      return operationUnavailable(request.sessionId);
    }
    try {
      const { redactText } = await buildMandatoryProviderTextRedaction(request.sessionId, {
        providerBoundInputs: request.feedback === undefined ? [] : [request.feedback],
      });
      const plan = await builder.build(request, redactText);
      return { ok: true, plan };
    } catch (err) {
      const error = rendererSafeWorkflowError(
        err,
        "Skill planning failed before a validated plan was produced.",
      );
      log.warn("Skill planning failed before a validated plan was produced");
      return { ok: false, error };
    } finally {
      sessionOperations.endOperation(request.sessionId);
    }
  });

  handleLibrary(
    IPC.createSkill,
    async (
      event,
      sessionId: string,
      plan: SkillPlan,
      placement: SkillPlacement = "install",
    ): Promise<SkillCreateResult> => {
      if (!isValidSessionId(sessionId)) return { ok: false, error: "Unknown session." };
      if (isProviderSwitching()) return providerChangeInProgress;
      if (!sessionOperations.beginOperation(sessionId)) return operationUnavailable(sessionId);
      try {
        let target: SkillTarget = { kind: "install" };
        if (placement === "export") {
          // Export == download: let the user pick a destination folder; we drop a
          // ready-to-use <name>/SKILL.md inside it. A dismissed dialog is a cancel, not an error.
          const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
          const opts: OpenDialogOptions = {
            title: "Export skill to folder",
            defaultPath: path.join(os.homedir(), "Downloads"),
            properties: ["openDirectory", "createDirectory"],
          };
          const result = win
            ? await dialog.showOpenDialog(win, opts)
            : await dialog.showOpenDialog(opts);
          if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true };
          target = { kind: "export", dir: result.filePaths[0] };
        }
        // Final Skill export is deterministic and local-only. No provider turn or
        // sensitive-data detector is needed after the reviewed plan is approved.
        const { skill, path: file } = await builder.create(sessionId, plan, target);
        return { ok: true, skill, path: file, placement };
      } catch (err) {
        const error = "The reviewed Skill could not be safely created.";
        if (err instanceof Error && err.name === "UnauthorizedAllowedToolsError") {
          log.warn("create skill rejected an unauthorized allowed-tools request");
        } else {
          log.warn("reviewed Skill creation failed");
        }
        return { ok: false, error };
      } finally {
        sessionOperations.endOperation(sessionId);
      }
    },
  );

  handleLibrary(IPC.getSkill, (_event, sessionId: string) =>
    isValidSessionId(sessionId) ? loadPersistedSkill(sessionId) : null,
  );

  handleLibrary(IPC.cancelSkill, async (_event, sessionId: string) => {
    if (isValidSessionId(sessionId)) await builder.cancel(sessionId);
    return { ok: true };
  });

  handleLibrary(IPC.revealSkill, (_event, sessionId: string) => {
    if (!isValidSessionId(sessionId)) return { ok: false };
    const skill = loadPersistedSkill(sessionId);
    return revealOwnedArtifact(
      skill,
      () => assertPersistedSkillRevealTarget(sessionId),
      (target) => shell.showItemInFolder(target),
    );
  });

  handleLibrary(
    IPC.buildAutomation,
    async (_event, input: AutomationBuildInput): Promise<AutomationPlanResult> => {
      const parsedInput = AutomationBuildInputSchema.safeParse(input);
      if (!parsedInput.success) {
        return { ok: false, error: "The Automation planning request is invalid." };
      }
      const request = parsedInput.data;
      if (!isValidSessionId(request.sessionId)) return { ok: false, error: "Unknown session." };
      if (isProviderSwitching()) return providerChangeInProgress;
      if (!sessionOperations.beginOperation(request.sessionId)) {
        return operationUnavailable(request.sessionId);
      }
      try {
        const { redactText } = await buildMandatoryProviderTextRedaction(request.sessionId, {
          providerBoundInputs: request.feedback === undefined ? [] : [request.feedback],
        });
        const plan = await automationBuilder.build(request, redactText);
        return { ok: true, plan };
      } catch (err) {
        const error = rendererSafeWorkflowError(
          err,
          "Automation planning failed before a validated plan was produced.",
        );
        log.warn("Automation planning failed before a validated plan was produced");
        return { ok: false, error };
      } finally {
        sessionOperations.endOperation(request.sessionId);
      }
    },
  );

  handleLibrary(IPC.createAutomation, async (_event, sessionId: string, plan: AutomationPlan): Promise<AutomationCreateResult> => {
    if (!isValidSessionId(sessionId)) return { ok: false, error: "Unknown session." };
    if (isProviderSwitching()) return providerChangeInProgress;
    if (!sessionOperations.beginOperation(sessionId)) return operationUnavailable(sessionId);
    try {
      // Export is deterministic and local-only: no provider turn or detector is needed.
      const { automation, path: file } = await automationBuilder.create(sessionId, plan);
      return { ok: true, automation, path: file };
    } catch {
      log.warn("reviewed Automation creation failed");
      return { ok: false, error: "The reviewed Automation could not be safely created." };
    } finally {
      sessionOperations.endOperation(sessionId);
    }
  });

  handleLibrary(IPC.getAutomation, (_event, sessionId: string) =>
    isValidSessionId(sessionId) ? loadPersistedAutomation(sessionId) : null,
  );

  handleLibrary(IPC.cancelAutomation, async (_event, sessionId: string) => {
    if (isValidSessionId(sessionId)) await automationBuilder.cancel(sessionId);
    return { ok: true };
  });

  handleLibrary(IPC.revealAutomation, (_event, sessionId: string) => {
    if (!isValidSessionId(sessionId)) return { ok: false };
    const automation = loadPersistedAutomation(sessionId);
    return revealOwnedArtifact(
      automation,
      () => assertPersistedAutomationRevealTarget(sessionId),
      (target) => shell.showItemInFolder(target),
    );
  });
}
