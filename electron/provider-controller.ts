import type {
  AgentProviderSettings,
  AgentProviderSettingsInput,
  AgentProviderTestResult,
} from "../common/provider-settings";
import type { AgentRuntime } from "./agent-runtime/types";
import {
  AgentSettingsStore,
  type PreparedAgentConfiguration,
} from "./provider-settings-store";
import {
  createAgentRuntime,
  type AgentRuntimeConfiguration,
} from "./provider-runtime";

export interface RuntimeConsumer {
  isBusy(): boolean;
  prepareRuntimeSwap(): Promise<void>;
  commitRuntimeSwap(next: AgentRuntime): AgentRuntime;
}

export type RuntimeFactory = (
  configuration: AgentRuntimeConfiguration,
  label?: string,
) => AgentRuntime;

/** Coordinates one atomic provider identity across every business workflow. */
export class ProviderController {
  private switching = false;

  constructor(
    private readonly store: AgentSettingsStore,
    private readonly consumers: readonly RuntimeConsumer[],
    private readonly createRuntime: RuntimeFactory = createAgentRuntime,
    private readonly hasWorkflowActivity: () => boolean = () => false,
  ) {}

  snapshot(): AgentProviderSettings {
    return this.store.snapshot();
  }

  isSwitching(): boolean {
    return this.switching;
  }

  async test(input: AgentProviderSettingsInput): Promise<AgentProviderTestResult> {
    const startedAt = Date.now();
    let runtime: AgentRuntime | undefined;
    try {
      const prepared = this.store.prepare(input);
      runtime = this.createRuntime(prepared.runtime, "SettingsProbe");
      await runtime.checkConnection();
      return {
        ok: true,
        message: runtime.id === "copilot"
          ? "GitHub Copilot authentication and connection are ready."
          : runtime.capabilities.vision
            ? "The endpoint completed a synthetic tool-call and image-transport probe."
            : "The endpoint completed a synthetic function-call probe.",
        latencyMs: Date.now() - startedAt,
      };
    } catch {
      return {
        ok: false,
        message: "The provider connection test could not be completed.",
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      await runtime?.dispose().catch(() => undefined);
    }
  }

  async save(input: AgentProviderSettingsInput): Promise<AgentProviderSettings> {
    const prepared = this.store.prepare(input);
    return this.switchAndCommit(prepared, () => this.store.commitPrepared(prepared));
  }

  async reload(): Promise<AgentProviderSettings> {
    let prepared: PreparedAgentConfiguration;
    try {
      prepared = this.store.prepareReload();
    } catch (error) {
      this.store.noteReloadError(error);
      throw error;
    }
    return this.switchAndCommit(prepared, () => this.store.acceptReload(prepared));
  }

  private async switchAndCommit(
    prepared: PreparedAgentConfiguration,
    commitSettings: () => AgentProviderSettings,
  ): Promise<AgentProviderSettings> {
    if (this.switching) throw new Error("A provider change is already in progress.");
    if (this.hasWorkflowActivity() || this.consumers.some((consumer) => consumer.isBusy())) {
      throw new Error("Wait for the current analysis or build to finish before changing models.");
    }

    this.switching = true;
    let staged: AgentRuntime | undefined;
    const replaced: { consumer: RuntimeConsumer; previous: AgentRuntime }[] = [];
    try {
      staged = this.createRuntime(prepared.runtime, "SkillRecorder");
      // This is either Copilot authentication or the custom adapter's synthetic
      // function/image probe; it never sends a user recording.
      await staged.checkConnection();
      for (const consumer of this.consumers) await consumer.prepareRuntimeSwap();

      // Every potentially failing async operation is complete. These synchronous
      // swaps now commit one provider identity across all three workflows.
      for (const consumer of this.consumers) {
        replaced.push({ consumer, previous: consumer.commitRuntimeSwap(staged) });
      }

      const settings = commitSettings();

      for (const previous of new Set(replaced.map((entry) => entry.previous))) {
        await previous.dispose().catch(() => undefined);
      }
      return settings;
    } catch (error) {
      // If a synchronous consumer swap failed, restore every consumer already
      // changed before disposing the staged runtime.
      for (const { consumer, previous } of [...replaced].reverse()) {
        try {
          consumer.commitRuntimeSwap(previous);
        } catch {
          // A failed rollback is surfaced by keeping the original error; callers
          // never persist the candidate settings in this path.
        }
      }
      await staged?.dispose().catch(() => undefined);
      throw error;
    } finally {
      this.switching = false;
    }
  }
}
