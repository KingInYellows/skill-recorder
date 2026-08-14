import assert from "node:assert/strict";
import test from "node:test";

import {
  isAuthorizedProviderSettingsSender,
  PROVIDER_SETTINGS_ACCESS_DENIED,
  sendProviderSettingsChanged,
  type ProviderSettingsWindowPort,
} from "./provider-settings-ipc";

function fakeWindow(options: { destroyed?: boolean; contentsDestroyed?: boolean } = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const webContents = {
    isDestroyed: () => options.contentsDestroyed === true,
    send(channel: string, payload: unknown) {
      sent.push({ channel, payload });
    },
  };
  const window: ProviderSettingsWindowPort = {
    webContents,
    isDestroyed: () => options.destroyed === true,
  };
  return { sent, webContents, window };
}

test("provider settings authorize only the live Library webContents", () => {
  const live = fakeWindow();
  const destroyed = fakeWindow({ destroyed: true });
  const destroyedContents = fakeWindow({ contentsDestroyed: true });

  assert.equal(
    PROVIDER_SETTINGS_ACCESS_DENIED,
    "Provider settings are available only from the Sessions library.",
  );
  assert.equal(isAuthorizedProviderSettingsSender(null, live.webContents), false);
  assert.equal(isAuthorizedProviderSettingsSender(destroyed.window, destroyed.webContents), false);
  assert.equal(
    isAuthorizedProviderSettingsSender(
      destroyedContents.window,
      destroyedContents.webContents,
    ),
    false,
  );
  assert.equal(isAuthorizedProviderSettingsSender(live.window, { send() {} }), false);
  assert.equal(isAuthorizedProviderSettingsSender(live.window, live.webContents), true);
});

test("settings-changed snapshots go only to a live Library window", () => {
  const live = fakeWindow();
  const destroyed = fakeWindow({ destroyed: true });
  const destroyedContents = fakeWindow({ contentsDestroyed: true });
  const snapshot = { provider: "openai-compatible", hasApiKey: true };

  assert.equal(sendProviderSettingsChanged(null, "settings:changed", snapshot), false);
  assert.equal(sendProviderSettingsChanged(destroyed.window, "settings:changed", snapshot), false);
  assert.deepEqual(destroyed.sent, []);
  assert.equal(
    sendProviderSettingsChanged(destroyedContents.window, "settings:changed", snapshot),
    false,
  );
  assert.deepEqual(destroyedContents.sent, []);

  assert.equal(sendProviderSettingsChanged(live.window, "settings:changed", snapshot), true);
  assert.deepEqual(live.sent, [{ channel: "settings:changed", payload: snapshot }]);
});
