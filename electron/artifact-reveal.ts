export const ARTIFACT_REVEAL_REFUSED =
  "The exported artifact could not be safely revealed.";

export interface PersistedExportArtifact {
  exportedPath?: string;
}

export type ArtifactRevealResult =
  | { ok: true }
  | { ok: false; error: typeof ARTIFACT_REVEAL_REFUSED };

/**
 * Reveal only the path returned by the caller's ownership validator. Persisted
 * paths are untrusted hints and never flow directly to Electron's shell API.
 * Validation and shell failures collapse to one static renderer-safe refusal.
 */
export function revealOwnedArtifact<T extends PersistedExportArtifact>(
  artifact: T | null,
  assertOwnedTarget: (artifact: T & { exportedPath: string }) => string,
  reveal: (target: string) => void,
): ArtifactRevealResult {
  if (!artifact || typeof artifact.exportedPath !== "string" || !artifact.exportedPath) {
    return { ok: false, error: ARTIFACT_REVEAL_REFUSED };
  }

  try {
    const target = assertOwnedTarget(artifact as T & { exportedPath: string });
    reveal(target);
    return { ok: true };
  } catch {
    return { ok: false, error: ARTIFACT_REVEAL_REFUSED };
  }
}
