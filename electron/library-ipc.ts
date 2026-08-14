/**
 * Structural ports keep the Library renderer trust boundary deterministic and
 * testable without importing Electron in the ordinary Node test process.
 */
export interface LibraryWebContentsPort {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface LibraryWindowPort {
  readonly webContents: LibraryWebContentsPort;
  isDestroyed(): boolean;
}

export interface LibraryIpcInvokeEventPort {
  readonly sender: unknown;
}

export const LIBRARY_IPC_ACCESS_DENIED =
  "This action is available only from the Sessions library.";

/** Authorize only the webContents owned by the one currently live Library window. */
export function isAuthorizedLibrarySender(
  libraryWindow: LibraryWindowPort | null,
  sender: unknown,
): boolean {
  return Boolean(
    libraryWindow &&
      !libraryWindow.isDestroyed() &&
      !libraryWindow.webContents.isDestroyed() &&
      sender === libraryWindow.webContents,
  );
}

/**
 * Wrap a privileged invoke handler at registration time. The live-window getter
 * is evaluated for every call so a closed/replaced Library cannot retain access.
 * Rejection occurs before argument validation or any scanner/runtime/dialog/file
 * work in the downstream handler.
 */
export function authorizeLibraryIpcHandler<
  TEvent extends LibraryIpcInvokeEventPort,
  TArgs extends unknown[],
  TResult,
>(
  getLibraryWindow: () => LibraryWindowPort | null,
  handler: (event: TEvent, ...args: TArgs) => TResult,
): (event: TEvent, ...args: TArgs) => TResult {
  return authorizeExactWindowIpcHandler(
    getLibraryWindow,
    LIBRARY_IPC_ACCESS_DENIED,
    handler,
  );
}

/** Apply the same exact-live-webContents rule to another app-owned window. */
export function authorizeExactWindowIpcHandler<
  TEvent extends LibraryIpcInvokeEventPort,
  TArgs extends unknown[],
  TResult,
>(
  getWindow: () => LibraryWindowPort | null,
  accessDenied: string,
  handler: (event: TEvent, ...args: TArgs) => TResult,
): (event: TEvent, ...args: TArgs) => TResult {
  return (event, ...args) => {
    if (!isAuthorizedLibrarySender(getWindow(), event.sender)) {
      throw new Error(accessDenied);
    }
    return handler(event, ...args);
  };
}

/** Send privileged state only to the currently live Library renderer. */
export function sendLibraryMessage(
  libraryWindow: LibraryWindowPort | null,
  channel: string,
  payload: unknown,
): boolean {
  if (
    !libraryWindow ||
    libraryWindow.isDestroyed() ||
    libraryWindow.webContents.isDestroyed()
  ) {
    return false;
  }
  libraryWindow.webContents.send(channel, payload);
  return true;
}
