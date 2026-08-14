import path from "node:path";

import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  safeStorage,
  screen,
  shell,
} from "electron";

import { FULL_CAPTURE } from "../common/config";
import { IPC, type RecorderStatus, type StartResult } from "../common/ipc";
import { createCollectors } from "./collectors";
import { installCrashGuards } from "./crash-guards";
import { Describer } from "./describer/describer";
import { processSession } from "./pipeline";
import { registerIpc } from "./ipc";
import { createLogger } from "./logger";
import { NarrationManager } from "./narration/manager";
import { SensitiveModelManager } from "./sensitive/model-manager";
import { RecorderController } from "./recorder/controller";
import { RecordingPrivacySession } from "./recording-privacy";
import { deleteSession } from "./sessions";
import { SkillBuilder } from "./skillbuilder/builder";
import { AutomationBuilder } from "./automationbuilder/builder";
import { createTray } from "./tray";
import { dockIcon } from "./icons";
import { AudioRecorder } from "./audio/recorder";
import { VideoRecorder } from "./video/recorder";
import { ScreenSourceService } from "./video/sources";
import { createAgentRuntime, createUnavailableAgentRuntime } from "./provider-runtime";
import { ProviderController } from "./provider-controller";
import {
  isAuthorizedProviderSettingsSender,
  PROVIDER_SETTINGS_ACCESS_DENIED,
  sendProviderSettingsChanged,
} from "./provider-settings-ipc";
import { AgentSettingsStore, safeStorageIsUsable } from "./provider-settings-store";
import { SessionOperationGate } from "./session-operation-gate";
import {
  authorizeLibraryIpcHandler,
  sendLibraryMessage,
} from "./library-ipc";
import {
  clampRecordingControlsWindow,
  createLibraryWindow,
  createRecorderWindow,
  createRecordingControlsWindow,
  fitRecorderHeight,
  redockLibrary,
  setRecordingControlsExpanded,
} from "./window";

const log = createLogger("Main");

// Contain stray async failures so a lost stream error can't crash the main
// process (and the recording in progress). Registered before any window/IO work.
installCrashGuards(log);

/** Static red-dot tile used for the macOS Dock icon. */
const dock = dockIcon();

let recorderWindow: BrowserWindow | null = null;
let libraryWindow: BrowserWindow | null = null;
let recordingControlsWindow: BrowserWindow | null = null;
let recorderHome: Electron.Rectangle | null = null;
let controlsExpanded = false;
let quitReady = false;
let quitTask: Promise<void> | null = null;
let recordingStartPending = false;
const recordingPrivacy = new RecordingPrivacySession();
const narration = new NarrationManager((status) =>
  broadcast(IPC.narrationStatusChanged, status),
);
const sensitiveModels = new SensitiveModelManager((status) =>
  broadcast(IPC.sensitiveStatusChanged, status),
);
const microphones = new AudioRecorder((status) =>
  broadcast(IPC.microphoneSettingsChanged, status),
);
const screens = new ScreenSourceService((status) =>
  broadcast(IPC.screenSettingsChanged, status),
);
const recorder = new RecorderController({
  resolveConfig: () => ({ ...FULL_CAPTURE }),
  buildCollectors: createCollectors,
  createVideoRecorder: () => new VideoRecorder(),
  createAudioRecorder: (onCaptureEnded) =>
    microphones.createSession(onCaptureEnded),
  deleteSession,
  postProcess: async (dir) => {
    await processSession(dir);
    try {
      await narration.transcribeIfCached(dir);
    } catch {
      log.warn("cached narration processing failed; diagnostic details were withheld");
    }
  },
});

async function startRecording(): Promise<StartResult> {
  if (recordingStartPending) {
    return { ok: false, error: "Recording is already starting." };
  }
  recordingStartPending = true;
  try {
    await Promise.all([
      microphones.whenSettingsSettled(),
      screens.whenSettingsSettled(),
    ]);
    const screenOptions = await screens.startOptions();
    return await recorder.start({
      ...microphones.startOptions(),
      ...screenOptions,
    });
  } finally {
    recordingStartPending = false;
  }
}

/** Send an event to every live window (recorder HUD + library, if open). */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

let describer: Describer;
let builder: SkillBuilder;
let automationBuilder: AutomationBuilder;
let providerController: ProviderController;

/** Open, focus, and re-dock the Sessions library window (creating it lazily). */
function openLibrary(): void {
  if (recorder.state === "recording") return;
  if (!recorderWindow || recorderWindow.isDestroyed()) return;
  if (libraryWindow && !libraryWindow.isDestroyed()) {
    redockLibrary(recorderWindow, libraryWindow);
    libraryWindow.show();
    libraryWindow.focus();
    return;
  }
  recorderHome = recorderWindow.getBounds();
  libraryWindow = createLibraryWindow(recorderWindow);
  libraryWindow.on("closed", () => {
    libraryWindow = null;
    // Return the recorder to where it sat before it made room for the library.
    if (recorderWindow && !recorderWindow.isDestroyed() && recorderHome) {
      recorderWindow.setBounds(recorderHome);
    }
    recorderHome = null;
    // Drop idle agent conversations now that the library is gone.
    void describer.evictIdle();
    void builder.evictIdle();
    void automationBuilder.evictIdle();
  });
}

function ensureRecordingControlsWindow(): BrowserWindow {
  if (recordingControlsWindow && !recordingControlsWindow.isDestroyed()) {
    return recordingControlsWindow;
  }
  controlsExpanded = false;
  recordingControlsWindow = createRecordingControlsWindow();
  recordingControlsWindow.on("closed", () => {
    recordingControlsWindow = null;
    controlsExpanded = false;
  });
  return recordingControlsWindow;
}

function showRecordingControls(): void {
  const win = ensureRecordingControlsWindow();
  clampRecordingControlsWindow(win);
  if (!win.isVisible()) win.showInactive();
  win.moveTop();
}

function showRecorderWindow(): BrowserWindow {
  if (!recorderWindow || recorderWindow.isDestroyed()) {
    recorderWindow = createRecorderWindow();
  }
  recorderWindow.show();
  recorderWindow.focus();
  return recorderWindow;
}

function showRecordingPrivacyWarning(): void {
  const win = showRecorderWindow();
  const notify = () => {
    if (!win.isDestroyed()) win.webContents.send(IPC.recordingPrivacyWarningRequested);
  };
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", notify);
  } else {
    notify();
  }
}

async function requestStartRecording(): Promise<StartResult> {
  if (recordingPrivacy.startDecision() === "start") return startRecording();
  showRecordingPrivacyWarning();
  return { ok: false, privacyWarningRequired: true };
}

/** Keep the full HUD and compact overlay mutually exclusive. */
function syncRecordingWindows(status: RecorderStatus): void {
  if (status.state === "recording") {
    if (libraryWindow && !libraryWindow.isDestroyed()) libraryWindow.close();
    if (recorderWindow && !recorderWindow.isDestroyed()) recorderWindow.hide();
    showRecordingControls();
    return;
  }
  // A start emits an idle/starting status before the session folder exists.
  if (status.transition === "starting") return;

  if (recordingControlsWindow && !recordingControlsWindow.isDestroyed()) {
    const controls = recordingControlsWindow;
    if (controlsExpanded) {
      setRecordingControlsExpanded(controls, false);
      controlsExpanded = false;
    }
    controls.hide();
    // Let an overlay-originated stop/discard IPC reply reach its renderer before
    // tearing that renderer down. A recording restarted in the same turn reuses it.
    setTimeout(() => {
      if (
        recorder.state === "idle" &&
        recordingControlsWindow === controls &&
        !controls.isDestroyed()
      ) {
        controls.destroy();
        recordingControlsWindow = null;
      }
    }, 500);
  }
  if (recorderWindow && !recorderWindow.isDestroyed()) {
    const wasHidden = !recorderWindow.isVisible();
    recorderWindow.show();
    if (wasHidden) recorderWindow.focus();
  }
}

function clampControlsToDisplay(): void {
  if (recordingControlsWindow && !recordingControlsWindow.isDestroyed()) {
    clampRecordingControlsWindow(recordingControlsWindow);
  }
}

app.whenReady().then(async () => {
  if (process.platform === "win32") Menu.setApplicationMenu(null);
  if (dock && app.dock) app.dock.setIcon(dock);

  const userData = app.getPath("userData");
  const configuredPath = process.env.SKILL_RECORDER_CONFIG_FILE?.trim();
  const settingsStore = new AgentSettingsStore({
    configPath: configuredPath
      ? path.resolve(configuredPath)
      : path.join(userData, "agent-provider.json"),
    secretPath: path.join(userData, "agent-provider.secrets.json"),
    codec: {
      available: () => safeStorageIsUsable(safeStorage),
      encrypt: (value) => safeStorage.encryptString(value),
      decrypt: (value) => safeStorage.decryptString(value),
    },
    // Windows and macOS provide native encrypted storage. Avoid probing the
    // credential service during startup; Linux must still reject basic_text.
    secureStorageAvailable:
      process.platform === "linux" ? safeStorageIsUsable(safeStorage) : true,
    requireConfigFile: Boolean(configuredPath),
  });
  let runtime;
  try {
    runtime = createAgentRuntime(settingsStore.runtimeConfiguration());
  } catch {
    const blocked = settingsStore.snapshot();
    runtime = createUnavailableAgentRuntime(blocked.provider);
    log.warn("provider configuration is invalid; provider requests are blocked until repaired");
  }
  describer = new Describer(
    (progress) => sendLibraryMessage(libraryWindow, IPC.analyzeProgress, progress),
    runtime,
  );
  builder = new SkillBuilder(
    (progress) => sendLibraryMessage(libraryWindow, IPC.skillProgress, progress),
    runtime,
  );
  automationBuilder = new AutomationBuilder(
    (progress) => sendLibraryMessage(libraryWindow, IPC.automationProgress, progress),
    runtime,
  );
  const sessionOperations = new SessionOperationGate();
  providerController = new ProviderController(settingsStore, [
    describer,
    builder,
    automationBuilder,
  ], undefined, () => sessionOperations.hasActivity());

  narration.initialize();
  try {
    await microphones.initialize();
  } catch {
    log.warn("microphone service initialization failed; diagnostic details were withheld");
  }
  try {
    await screens.initialize();
  } catch {
    log.warn("screen source initialization failed; diagnostic details were withheld");
  }
  registerIpc(
    recorder,
    describer,
    builder,
    automationBuilder,
    narration,
    microphones,
    screens,
    sensitiveModels,
    () => recordingStartPending,
    () => providerController.isSwitching(),
    sessionOperations,
    () => recorderWindow,
    () => libraryWindow,
  );
  sensitiveModels.initialize();
  ipcMain.handle(IPC.start, () => requestStartRecording());
  ipcMain.handle(IPC.startConfirmed, () => startRecording());
  ipcMain.handle(IPC.recordingPrivacyReviewed, () => recordingPrivacy.markReviewed());
  log.info("Capture: recording all sources");

  ipcMain.handle(IPC.openLibrary, () => openLibrary());
  ipcMain.handle(
    IPC.closeLibrary,
    authorizeLibraryIpcHandler(() => libraryWindow, () => {
      if (libraryWindow && !libraryWindow.isDestroyed()) libraryWindow.close();
    }),
  );
  ipcMain.handle(IPC.recordingControlsExpanded, (event, expanded: boolean) => {
    const win = recordingControlsWindow;
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      typeof expanded !== "boolean" ||
      recorder.state !== "recording"
    ) {
      return;
    }
    controlsExpanded = expanded;
    setRecordingControlsExpanded(win, expanded);
  });
  ipcMain.on(IPC.fitRecorderHeight, (event, height: unknown) => {
    const win = recorderWindow;
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      typeof height !== "number"
    ) {
      return;
    }
    fitRecorderHeight(win, height);
  });

  ipcMain.handle(IPC.agentSettings, (event) => {
    if (!isAuthorizedProviderSettingsSender(libraryWindow, event.sender)) {
      throw new Error(PROVIDER_SETTINGS_ACCESS_DENIED);
    }
    return providerController.snapshot();
  });
  ipcMain.handle(IPC.agentSettingsSave, async (event, input) => {
    if (!isAuthorizedProviderSettingsSender(libraryWindow, event.sender)) {
      return { ok: false, error: PROVIDER_SETTINGS_ACCESS_DENIED };
    }
    try {
      const settings = await providerController.save(input);
      sendProviderSettingsChanged(libraryWindow, IPC.agentSettingsChanged, settings);
      return { ok: true, settings };
    } catch {
      return { ok: false, error: "Provider settings could not be activated." };
    }
  });
  ipcMain.handle(IPC.agentSettingsTest, (event, input) => {
    if (!isAuthorizedProviderSettingsSender(libraryWindow, event.sender)) {
      return { ok: false, message: PROVIDER_SETTINGS_ACCESS_DENIED, latencyMs: 0 };
    }
    return providerController.test(input);
  });
  ipcMain.handle(IPC.agentSettingsReload, async (event) => {
    if (!isAuthorizedProviderSettingsSender(libraryWindow, event.sender)) {
      return { ok: false, error: PROVIDER_SETTINGS_ACCESS_DENIED };
    }
    try {
      const settings = await providerController.reload();
      sendProviderSettingsChanged(libraryWindow, IPC.agentSettingsChanged, settings);
      return { ok: true, settings };
    } catch {
      return {
        ok: false,
        settings: providerController.snapshot(),
        error: "Provider settings could not be reloaded.",
      };
    }
  });
  ipcMain.handle(IPC.agentSettingsReveal, async (event) => {
    if (!isAuthorizedProviderSettingsSender(libraryWindow, event.sender)) {
      return { ok: false, error: PROVIDER_SETTINGS_ACCESS_DENIED };
    }
    try {
      const result = await shell.openPath(
        path.dirname(providerController.snapshot().configPath),
      );
      if (result) throw new Error("Could not open the provider configuration folder.");
      return { ok: true };
    } catch {
      return { ok: false, error: "The provider configuration folder could not be opened." };
    }
  });

  recorder.onStatusChanged((status) => {
    broadcast(IPC.statusChanged, status);
    syncRecordingWindows(status);
  });
  recorderWindow = createRecorderWindow();

  const handleDisplayChange = () => {
    clampControlsToDisplay();
    void screens.refresh();
  };
  screen.on("display-added", handleDisplayChange);
  screen.on("display-removed", handleDisplayChange);
  screen.on("display-metrics-changed", handleDisplayChange);

  try {
    createTray(
      recorder,
      requestStartRecording,
      showRecorderWindow,
      showRecordingControls,
    );
  } catch {
    log.warn("the system tray is unavailable");
  }

  const toggle = () => {
    const status = recorder.status();
    if (status.transition !== "none") return;
    void (status.state === "recording" ? recorder.stop() : requestStartRecording());
  };
  if (!globalShortcut.register("CommandOrControl+Shift+R", toggle)) {
    log.warn("Global shortcut registration failed");
  }

  app.on("activate", () => {
    if (recorder.state === "recording") {
      showRecordingControls();
      return;
    }
    showRecorderWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (quitReady) return;
  event.preventDefault();
  if (quitTask) return;
  recorder.beginShutdown();
  quitTask = (async () => {
    // stop() is serialized behind any start/mic/discard operation already in
    // flight, and is a harmless "Not recording" result when the app is idle.
    await recorder.stop();
    await recorder.whenProcessed();
  })()
    .catch(() => {
      log.warn("graceful shutdown failed; diagnostic details were withheld");
    })
    .finally(() => {
      quitReady = true;
      app.quit();
    });
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  void describer.dispose();
  void builder.dispose();
  void automationBuilder.dispose();
  microphones.dispose();
  void sensitiveModels.dispose();
});
