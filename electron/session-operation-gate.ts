/**
 * Coordinates session mutations with deletion. JavaScript runs each acquire
 * synchronously, so deletion can establish a tombstone before its first await;
 * later workflow requests then fail closed until removal finishes.
 */
export class SessionOperationGate {
  private readonly active = new Set<string>();
  private readonly deleting = new Set<string>();

  beginOperation(sessionId: string): boolean {
    if (this.deleting.has(sessionId) || this.active.has(sessionId)) return false;
    this.active.add(sessionId);
    return true;
  }

  endOperation(sessionId: string): void {
    this.active.delete(sessionId);
  }

  async runOperation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<
    | { acquired: false; reason: "deleting" | "busy" }
    | { acquired: true; value: T }
  > {
    if (!this.beginOperation(sessionId)) {
      return {
        acquired: false,
        reason: this.deleting.has(sessionId) ? "deleting" : "busy",
      };
    }
    try {
      return { acquired: true, value: await operation() };
    } finally {
      this.endOperation(sessionId);
    }
  }

  beginDeletion(sessionId: string): boolean {
    if (this.deleting.has(sessionId) || this.active.has(sessionId)) return false;
    this.deleting.add(sessionId);
    return true;
  }

  endDeletion(sessionId: string): void {
    this.deleting.delete(sessionId);
  }

  isDeleting(sessionId: string): boolean {
    return this.deleting.has(sessionId);
  }

  hasActivity(): boolean {
    return this.active.size > 0 || this.deleting.size > 0;
  }
}
