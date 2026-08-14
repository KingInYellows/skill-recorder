import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

test("audio stop reports a queued chunk failure without an unhandled rejection", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sent: unknown[][] = [];
  const ipcRenderer = {
    on(channel: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(channel, handler);
    },
    send(...args: unknown[]) {
      sent.push(args);
    },
  };
  const stream = {
    getTracks: () => [{ stop: () => undefined }],
    getAudioTracks: () => [{
      addEventListener: () => undefined,
      getSettings: () => ({ deviceId: "test-device", groupId: "test-group" }),
      label: "Test microphone",
    }],
  };

  let recorder: {
    ondataavailable?: (event: { data: { size: number; arrayBuffer(): Promise<ArrayBuffer> } }) => void;
    onstart?: () => void;
    onstop?: () => void;
    state: string;
  } | undefined;
  class FakeMediaRecorder {
    static isTypeSupported(): boolean { return true; }
    state = "inactive";
    ondataavailable?: (event: { data: { size: number; arrayBuffer(): Promise<ArrayBuffer> } }) => void;
    onstart?: () => void;
    onstop?: () => void;
    onerror?: (event: unknown) => void;
    constructor() {
      recorder = this as typeof recorder;
    }
    start(): void {
      this.state = "recording";
      this.onstart?.();
    }
    stop(): void {
      this.state = "inactive";
      this.onstop?.();
    }
  }

  const source = readFileSync(path.join(process.cwd(), "electron", "audio", "capture-preload.cjs"), "utf8");
  vm.runInNewContext(source, {
    require(specifier: string) {
      if (specifier === "electron") return { ipcRenderer };
      if (specifier === "node:fs/promises") return { readFile: async () => Buffer.alloc(0) };
      throw new Error(`Unexpected require: ${specifier}`);
    },
    navigator: {
      mediaDevices: {
        addEventListener: () => undefined,
        enumerateDevices: async () => [],
        getUserMedia: async () => stream,
      },
    },
    MediaRecorder: FakeMediaRecorder,
    performance: { timeOrigin: 1_000, now: () => 25 },
    Uint8Array,
    Buffer,
    setTimeout,
    clearTimeout,
    console,
  });

  const start = handlers.get("audio:start");
  assert.ok(start);
  await start({}, { id: "segment-1", bitsPerSecond: 64_000 });
  assert.ok(recorder);
  recorder.ondataavailable?.({
    data: {
      size: 1,
      arrayBuffer: async () => { throw new Error("chunk conversion failed"); },
    },
  });
  recorder.onstop?.();
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(sent.some((entry) =>
    entry[0] === "audio:error" && entry[1] === "segment-1" && entry[2] === "chunk conversion failed"),
  JSON.stringify(sent));
  assert.ok(sent.some((entry) => entry[0] === "audio:stopped" && entry[1] === "segment-1"));
});
