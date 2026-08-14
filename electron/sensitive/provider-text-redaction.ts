import type { SensitiveReport } from "../../common/sensitive";
import type { ProviderTextRedactor } from "../builders/read-tools";
import {
  buildRedactor,
  scanProviderTextValues,
  scanSession,
  type ScanResult,
} from "./scanner";

/** Shared pre-adapter text budget. Applies equally to Copilot and custom transports. */
export const MAX_PROVIDER_TOOL_TEXT_BYTES = 1024 * 1024;

export type ProviderUseTextScanner = (text: string) => Promise<string[]>;

/** Injectable only so deterministic tests can prove a scan failure blocks use. */
export type ProviderSessionTextScanner = (
  sessionId: string,
  providerBoundInputs?: readonly unknown[],
) => Promise<Pick<ScanResult, "report" | "values">>;

export interface MandatoryProviderTextRedactionOptions {
  /** Exact renderer-controlled values that the pending provider turn will include. */
  providerBoundInputs?: readonly unknown[];
  /** Deterministic test seam. Production callers use the strict session scanner. */
  scanner?: ProviderSessionTextScanner;
}

export interface MandatoryProviderTextRedaction {
  redactText: ProviderTextRedactor;
  report: SensitiveReport;
  /** Main-process-only raw matches used by the frame redactor; never persist or expose. */
  values: string[];
}

const strictProviderScanner: ProviderSessionTextScanner = (sessionId, providerBoundInputs = []) =>
  scanSession(sessionId, { strict: true, providerBoundInputs });

/**
 * Build the mandatory provider-bound text redactor for one recorded session.
 * Any scanner/detector failure is converted to a static error before a workflow
 * can create or resume a provider turn; raw detector errors and values never cross IPC.
 */
export async function buildMandatoryProviderTextRedaction(
  sessionId: string,
  optionsOrScanner: MandatoryProviderTextRedactionOptions | ProviderSessionTextScanner = {},
): Promise<MandatoryProviderTextRedaction> {
  const options = typeof optionsOrScanner === "function"
    ? { scanner: optionsOrScanner }
    : optionsOrScanner;
  const scanner = options.scanner ?? strictProviderScanner;
  try {
    const { report, values } = await scanner(sessionId, options.providerBoundInputs ?? []);
    return {
      redactText: buildRedactor(values),
      report,
      values,
    };
  } catch {
    throw new Error(
      "The on-device sensitive-data check failed, so nothing was sent to the provider.",
    );
  }
}

/**
 * Protect an exact provider-bound tool result at the final use site. This closes
 * the gap between the session pre-scan and a later filesystem reread: a file that
 * changes mid-session is strictly scanned again, newly found values are masked,
 * the prior turn's masks are preserved, and every provider adapter sees the same
 * byte ceiling.
 */
export async function protectProviderTextAtUse(
  text: string,
  priorRedactor: ProviderTextRedactor,
  scanner: ProviderUseTextScanner = scanProviderTextValues,
): Promise<string> {
  try {
    if (Buffer.byteLength(text, "utf8") > MAX_PROVIDER_TOOL_TEXT_BYTES) {
      throw new Error("tool result too large");
    }
    const exactValues = await scanner(text);
    const protectedText = buildRedactor(exactValues)(priorRedactor(text));
    if (Buffer.byteLength(protectedText, "utf8") > MAX_PROVIDER_TOOL_TEXT_BYTES) {
      throw new Error("tool result too large");
    }
    return protectedText;
  } catch {
    throw new Error(
      "The provider-bound tool result could not be safely scanned within the allowed size, so it was withheld.",
    );
  }
}
