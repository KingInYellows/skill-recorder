import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { SessionCountsSchema } from "../common/ipc";
import {
  authorizeExactWindowIpcHandler,
  authorizeLibraryIpcHandler,
  isAuthorizedLibrarySender,
  LIBRARY_IPC_ACCESS_DENIED,
  sendLibraryMessage,
  type LibraryWindowPort,
} from "./library-ipc";
import {
  deriveSessionCounts,
  SESSION_COUNTS_ACCESS_DENIED,
} from "./session-counts";

function fakeWindow(options: { destroyed?: boolean; contentsDestroyed?: boolean } = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const webContents = {
    isDestroyed: () => options.contentsDestroyed === true,
    send(channel: string, payload: unknown) {
      sent.push({ channel, payload });
    },
  };
  const window: LibraryWindowPort = {
    webContents,
    isDestroyed: () => options.destroyed === true,
  };
  return { sent, webContents, window };
}

test("Library IPC authorizes only the exact live Library webContents", () => {
  const live = fakeWindow();
  const destroyed = fakeWindow({ destroyed: true });
  const destroyedContents = fakeWindow({ contentsDestroyed: true });

  assert.equal(
    LIBRARY_IPC_ACCESS_DENIED,
    "This action is available only from the Sessions library.",
  );
  assert.equal(isAuthorizedLibrarySender(null, live.webContents), false);
  assert.equal(isAuthorizedLibrarySender(destroyed.window, destroyed.webContents), false);
  assert.equal(
    isAuthorizedLibrarySender(destroyedContents.window, destroyedContents.webContents),
    false,
  );
  assert.equal(isAuthorizedLibrarySender(live.window, { send() {} }), false);
  assert.equal(isAuthorizedLibrarySender(live.window, live.webContents), true);
});

test("unauthorized Library IPC stops before any downstream call", async () => {
  const live = fakeWindow();
  const destroyed = fakeWindow({ destroyed: true });
  const destroyedContents = fakeWindow({ contentsDestroyed: true });
  let current: LibraryWindowPort | null = live.window;
  let downstreamCalls = 0;
  const guarded = authorizeLibraryIpcHandler(
    () => current,
    async (_event, value: string) => {
      downstreamCalls += 1;
      return `handled:${value}`;
    },
  );

  const unauthorized: Array<{ window: LibraryWindowPort | null; sender: unknown }> = [
    { window: null, sender: live.webContents },
    { window: live.window, sender: { invoke: true } },
    { window: destroyed.window, sender: destroyed.webContents },
    { window: destroyedContents.window, sender: destroyedContents.webContents },
  ];
  for (const attempt of unauthorized) {
    current = attempt.window;
    assert.throws(
      () => guarded({ sender: attempt.sender }, "secret input"),
      (error: unknown) =>
        error instanceof Error && error.message === LIBRARY_IPC_ACCESS_DENIED,
    );
    assert.equal(downstreamCalls, 0, "scanner/runtime/dialog/shell/file work must not start");
  }

  current = live.window;
  assert.equal(await guarded({ sender: live.webContents }, "safe input"), "handled:safe input");
  assert.equal(downstreamCalls, 1);
});

test("Library-only messages never broadcast to another renderer", () => {
  const library = fakeWindow();
  const recorder = fakeWindow();
  const destroyed = fakeWindow({ contentsDestroyed: true });
  const payload = { sessionId: "synthetic", message: "C:\\private\\export" };

  assert.equal(sendLibraryMessage(null, "skill:progress", payload), false);
  assert.equal(sendLibraryMessage(destroyed.window, "skill:progress", payload), false);
  assert.deepEqual(destroyed.sent, []);
  assert.equal(sendLibraryMessage(library.window, "skill:progress", payload), true);
  assert.deepEqual(library.sent, [{ channel: "skill:progress", payload }]);
  assert.deepEqual(recorder.sent, [], "recorder/controls renderers receive no provider progress");
});

test("Recorder receives only validated counts and cannot read the full session list", async () => {
  const sessions = [
    { analysis: null },
    { analysis: { title: "must not cross the count channel" } },
  ];
  const counts = deriveSessionCounts(sessions);
  assert.deepEqual(counts, { total: 2, pending: 1 });
  assert.deepEqual(Object.keys(counts).sort(), ["pending", "total"]);
  assert.throws(
    () => SessionCountsSchema.parse({ ...counts, sessionId: "must-not-leak" }),
    /unrecognized key/i,
  );

  const library = fakeWindow();
  const recorder = fakeWindow();
  const controls = fakeWindow();
  let countCalls = 0;
  const countHandler = authorizeExactWindowIpcHandler(
    () => recorder.window,
    SESSION_COUNTS_ACCESS_DENIED,
    async () => {
      countCalls += 1;
      return deriveSessionCounts(sessions);
    },
  );
  assert.deepEqual(await countHandler({ sender: recorder.webContents }), counts);
  assert.equal(countCalls, 1);
  assert.throws(
    () => countHandler({ sender: controls.webContents }),
    (error: unknown) =>
      error instanceof Error && error.message === SESSION_COUNTS_ACCESS_DENIED,
  );
  assert.equal(countCalls, 1, "non-recorder windows cannot trigger the disk-backed count read");

  let fullListCalls = 0;
  const guardedList = authorizeLibraryIpcHandler(
    () => library.window,
    () => {
      fullListCalls += 1;
      return [{ id: "private-session" }];
    },
  );
  assert.throws(
    () => guardedList({ sender: recorder.webContents }),
    (error: unknown) =>
      error instanceof Error && error.message === LIBRARY_IPC_ACCESS_DENIED,
  );
  assert.equal(fullListCalls, 0);
});

test("every privileged registration is wrapped at its source", () => {
  const ipcSource = readFileSync(new URL("./ipc.ts", import.meta.url), "utf8");
  const guardedChannels = [
    "copilotSignIn",
    "narrationTranscribe",
    "analyze",
    "analyzeFeedback",
    "getAnalysis",
    "sensitiveGetReport",
    "updateAnalysis",
    "cancelAnalysis",
    "listSessions",
    "deleteSession",
    "exportDebugBundle",
    "buildSkill",
    "previewSkill",
    "createSkill",
    "getSkill",
    "cancelSkill",
    "revealSkill",
    "removeSkill",
    "buildAutomation",
    "createAutomation",
    "getAutomation",
    "cancelAutomation",
    "revealAutomation",
  ] as const;

  for (const channel of guardedChannels) {
    assert.match(
      ipcSource,
      new RegExp(`handleLibrary\\(\\s*IPC\\.${channel},`),
      `${channel} must check the current Library sender before its handler body`,
    );
  }

  // The recorder HUD receives only aggregate counts, never Library titles/intents.
  assert.match(ipcSource, /ipcMain\.handle\(\s*IPC\.sessionCounts,/);
  assert.match(ipcSource, /deriveSessionCounts\(await listSessions\(\)\)/);
  assert.match(ipcSource, /authorizeExactWindowIpcHandler\(\s*getRecorderWindow,/);

  const recorderSource = readFileSync(new URL("../src/Recorder.tsx", import.meta.url), "utf8");
  assert.match(recorderSource, /window\.skillRecorder\.sessionCounts\(\)/);
  assert.doesNotMatch(recorderSource, /window\.skillRecorder\.listSessions\(\)/);
  const preloadSource = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  assert.match(preloadSource, /sessionCounts: "sessions:counts"/);
  assert.match(preloadSource, /sessionCounts: \(\) => ipcRenderer\.invoke\(IPC\.sessionCounts\)/);

  const mainSource = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  for (const channel of ["analyzeProgress", "skillProgress", "automationProgress"] as const) {
    assert.doesNotMatch(mainSource, new RegExp(`broadcast\\(IPC\\.${channel},`));
    assert.match(
      mainSource,
      new RegExp(`sendLibraryMessage\\(libraryWindow, IPC\\.${channel},`),
    );
  }
  assert.match(
    mainSource,
    /registerIpc\([\s\S]*?\(\) => recorderWindow,[\s\S]*?\(\) => libraryWindow[\s\S]*?\);/,
  );
  assert.match(
    mainSource,
    /ipcMain\.handle\(\s*IPC\.closeLibrary,\s*authorizeLibraryIpcHandler\(/,
  );
});
