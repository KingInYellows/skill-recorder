import assert from "node:assert/strict";
import test from "node:test";

import { readMacosActiveWindow } from "./collectors/macos-active-window";
import { RecordingPrivacySession } from "./recording-privacy";

test("macOS active-window parsing never exposes captured data in failures", async () => {
  const calls: Array<{ binary: string; args: readonly string[] }> = [];
  const valid = await readMacosActiveWindow(
    { accessibilityPermission: false, screenRecordingPermission: false },
    async (binary, args) => {
      calls.push({ binary, args });
      return JSON.stringify({
        title: "Reviewed title",
        id: 7,
        owner: { name: "Browser" },
      });
    },
    "/synthetic/get-windows/main",
  );
  assert.equal(valid?.title, "Reviewed title");
  assert.deepEqual(calls, [
    {
      binary: "/synthetic/get-windows/main",
      args: [
        "--no-accessibility-permission",
        "--no-screen-recording-permission",
      ],
    },
  ]);

  await assert.rejects(
    readMacosActiveWindow(
      { accessibilityPermission: true, screenRecordingPermission: true },
      async () => '{"title":"api_key=active-window-secret-canary"',
      "/synthetic/get-windows/main",
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "The active-window helper returned invalid data.");
      assert.doesNotMatch(error.message, /active-window-secret-canary/);
      return true;
    },
  );
});

test("warns before every start until the detailed disclosure is reviewed", () => {
  const privacy = new RecordingPrivacySession();

  assert.equal(privacy.startDecision(), "show-warning");
  assert.equal(privacy.startDecision(), "show-warning");

  privacy.markReviewed();
  assert.equal(privacy.startDecision(), "start");
});

test("review acknowledgement does not survive a new app process", () => {
  const firstLaunch = new RecordingPrivacySession();
  firstLaunch.markReviewed();

  const nextLaunch = new RecordingPrivacySession();
  assert.equal(nextLaunch.startDecision(), "show-warning");
});
