import type { AgentRuntime, AgentSession } from "../agent-runtime/types";
import { createLogger } from "../logger";

/** The minimum every live build carries so the pool can manage it. */
export interface BaseLive {
  sessionId: string;
  session: AgentSession;
}

const MAX_LIVE_SESSIONS = 4;

/**
 * Shared provider-neutral plumbing for the final-stage, multi-turn builders.
 * A runtime is injected by the Electron composition root; no builder knows which
 * provider implements it. Each live conversation is bound to exactly one runtime
 * and is disposed before an atomic provider switch can commit.
 */
export abstract class AgentBuilder<TLive extends BaseLive> {
  protected readonly live = new Map<string, TLive>();
  protected readonly active = new Set<string>();
  protected readonly log;

  constructor(
    name: string,
    protected runtime: AgentRuntime,
  ) {
    this.log = createLogger(name);
  }

  isBuilding(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  isBusy(): boolean {
    return this.active.size > 0;
  }

  async cancel(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (live) await live.session.abort().catch(() => undefined);
  }

  async forget(sessionId: string): Promise<void> {
    await this.disposeLive(sessionId);
  }

  async evictIdle(): Promise<void> {
    for (const [id, live] of this.live) {
      if (this.active.has(id)) continue;
      this.live.delete(id);
      await live.session.dispose().catch(() => undefined);
    }
  }

  /** Dispose all idle state before a composition-root provider swap. */
  async prepareRuntimeSwap(): Promise<void> {
    if (this.isBusy()) throw new Error("Wait for the current build to finish before changing models.");
    await this.evictIdle();
  }

  /** Commit a pre-built runtime synchronously; returns the prior runtime for rollback/disposal. */
  commitRuntimeSwap(next: AgentRuntime): AgentRuntime {
    if (this.live.size > 0 || this.isBusy()) {
      throw new Error("Provider conversations must be idle before changing models.");
    }
    const previous = this.runtime;
    this.runtime = next;
    return previous;
  }

  async dispose(): Promise<void> {
    for (const [id] of this.live) await this.disposeLive(id);
    await this.runtime.dispose().catch(() => undefined);
  }

  /** Add a fresh session, evicting the oldest idle one when over budget. */
  protected registerLive(live: TLive): void {
    this.live.set(live.sessionId, live);
    for (const [id, candidate] of this.live) {
      if (this.live.size <= MAX_LIVE_SESSIONS) break;
      if (id === live.sessionId || this.active.has(id)) continue;
      this.live.delete(id);
      void candidate.session.dispose().catch(() => undefined);
    }
  }

  protected async disposeLive(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    this.live.delete(sessionId);
    await live.session.dispose().catch(() => undefined);
  }
}
