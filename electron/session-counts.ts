import {
  SessionCountsSchema,
  type SessionCounts,
} from "../common/ipc";

interface CountableSession {
  readonly analysis: unknown | null;
}

export const SESSION_COUNTS_ACCESS_DENIED =
  "Session counts are available only from the recorder.";

/** Derive and strictly validate the only session aggregate shared with Recorder. */
export function deriveSessionCounts(
  sessions: readonly CountableSession[],
): SessionCounts {
  return SessionCountsSchema.parse({
    total: sessions.length,
    pending: sessions.filter((session) => !session.analysis).length,
  });
}
