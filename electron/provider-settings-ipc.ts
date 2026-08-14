import {
  isAuthorizedLibrarySender,
  sendLibraryMessage,
  type LibraryWebContentsPort,
  type LibraryWindowPort,
} from "./library-ipc";

export type ProviderSettingsWebContentsPort = LibraryWebContentsPort;
export type ProviderSettingsWindowPort = LibraryWindowPort;

export const PROVIDER_SETTINGS_ACCESS_DENIED =
  "Provider settings are available only from the Sessions library.";

/** Provider settings are privileged to the one currently live Library renderer. */
export function isAuthorizedProviderSettingsSender(
  libraryWindow: ProviderSettingsWindowPort | null,
  sender: unknown,
): boolean {
  return isAuthorizedLibrarySender(libraryWindow, sender);
}

/** Never broadcast provider state to recorder or recording-controls renderers. */
export function sendProviderSettingsChanged(
  libraryWindow: ProviderSettingsWindowPort | null,
  channel: string,
  payload: unknown,
): boolean {
  return sendLibraryMessage(libraryWindow, channel, payload);
}
