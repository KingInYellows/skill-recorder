/**
 * @github/copilot-sdk 1.0.7 forwards spawned CLI stderr with these prefixes even
 * when its runtime log level is `none`. Keep this filter coupled to that SDK
 * behavior: re-audit the exact prefixes and direct-write sites on every SDK
 * upgrade before changing or removing it.
 */
const BLOCKED_LINE_PREFIXES = [
  "[CLI subprocess] ",
  "[copilot-sdk] ",
] as const;

const FILTER_MARKER = Symbol.for("skill-recorder.copilot-stderr-filter");

type StderrWrite = typeof process.stderr.write;
type MarkedStderrWrite = StderrWrite & { [FILTER_MARKER]?: true };

export interface StderrWriteTarget {
  write: StderrWrite;
}

interface FilteredChunk<T> {
  chunk: T;
  changed: boolean;
}

function stringLineEnd(value: string, start: number): {
  contentEnd: number;
  next: number;
} {
  let contentEnd = start;
  while (
    contentEnd < value.length &&
    value.charCodeAt(contentEnd) !== 10 &&
    value.charCodeAt(contentEnd) !== 13
  ) {
    contentEnd += 1;
  }
  if (contentEnd === value.length) return { contentEnd, next: contentEnd };
  const next =
    value.charCodeAt(contentEnd) === 13 &&
    value.charCodeAt(contentEnd + 1) === 10
      ? contentEnd + 2
      : contentEnd + 1;
  return { contentEnd, next };
}

function filterString(value: string): FilteredChunk<string> {
  const kept: string[] = [];
  let keptStart = 0;
  let lineStart = 0;
  let changed = false;
  while (lineStart < value.length) {
    const { contentEnd, next } = stringLineEnd(value, lineStart);
    const blocked = BLOCKED_LINE_PREFIXES.some(
      (prefix) =>
        contentEnd - lineStart >= prefix.length &&
        value.startsWith(prefix, lineStart),
    );
    if (blocked) {
      if (keptStart < lineStart) kept.push(value.slice(keptStart, lineStart));
      keptStart = next;
      changed = true;
    }
    lineStart = next;
  }
  if (!changed) return { chunk: value, changed: false };
  if (keptStart < value.length) kept.push(value.slice(keptStart));
  return { chunk: kept.join(""), changed: true };
}

const BLOCKED_BYTE_PREFIXES = BLOCKED_LINE_PREFIXES.map((prefix) =>
  Buffer.from(prefix, "ascii"),
);

function byteLineEnd(value: Uint8Array, start: number): {
  contentEnd: number;
  next: number;
} {
  let contentEnd = start;
  while (
    contentEnd < value.byteLength &&
    value[contentEnd] !== 10 &&
    value[contentEnd] !== 13
  ) {
    contentEnd += 1;
  }
  if (contentEnd === value.byteLength) return { contentEnd, next: contentEnd };
  const next =
    value[contentEnd] === 13 && value[contentEnd + 1] === 10
      ? contentEnd + 2
      : contentEnd + 1;
  return { contentEnd, next };
}

function startsWithBytes(
  value: Uint8Array,
  start: number,
  contentEnd: number,
  prefix: Uint8Array,
): boolean {
  if (contentEnd - start < prefix.byteLength) return false;
  for (let index = 0; index < prefix.byteLength; index += 1) {
    if (value[start + index] !== prefix[index]) return false;
  }
  return true;
}

function filterBytes(value: Uint8Array): FilteredChunk<Uint8Array> {
  const kept: Uint8Array[] = [];
  let keptStart = 0;
  let lineStart = 0;
  let changed = false;
  while (lineStart < value.byteLength) {
    const { contentEnd, next } = byteLineEnd(value, lineStart);
    const blocked = BLOCKED_BYTE_PREFIXES.some((prefix) =>
      startsWithBytes(value, lineStart, contentEnd, prefix),
    );
    if (blocked) {
      if (keptStart < lineStart) kept.push(value.subarray(keptStart, lineStart));
      keptStart = next;
      changed = true;
    }
    lineStart = next;
  }
  if (!changed) return { chunk: value, changed: false };
  if (keptStart < value.byteLength) kept.push(value.subarray(keptStart));
  const combined = Buffer.concat(
    kept.map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)),
  );
  return {
    chunk: Buffer.isBuffer(value) ? combined : Uint8Array.from(combined),
    changed: true,
  };
}

function filterChunk(value: unknown): FilteredChunk<unknown> {
  if (typeof value === "string") return filterString(value);
  if (value instanceof Uint8Array) return filterBytes(value);
  return { chunk: value, changed: false };
}

function byteLength(value: unknown): number | null {
  if (typeof value === "string") return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  return null;
}

function callbackFrom(args: readonly unknown[]): (() => void) | null {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (typeof args[index] === "function") return args[index] as () => void;
  }
  return null;
}

/**
 * Wrap a stderr writer without decoding binary chunks. Only complete lines that
 * begin with an SDK-owned prefix are removed; all other chunks and overload
 * arguments are forwarded unchanged. A callback for a fully suppressed write is
 * still completed asynchronously, matching Writable.write's contract.
 */
export function createCopilotStderrWriteFilter(
  original: StderrWrite,
  schedule: (callback: () => void) => void = (callback) =>
    process.nextTick(callback),
): StderrWrite {
  return function filteredStderrWrite(
    this: unknown,
    chunk: string | Uint8Array,
    ...args: unknown[]
  ): boolean {
    const filtered = filterChunk(chunk);
    if (!filtered.changed) {
      return Reflect.apply(original, this, [chunk, ...args]) as boolean;
    }
    if (byteLength(filtered.chunk) !== 0) {
      return Reflect.apply(original, this, [filtered.chunk, ...args]) as boolean;
    }
    const callback = callbackFrom(args);
    if (callback) schedule(callback);
    return true;
  } as StderrWrite;
}

/** Install the SDK stderr boundary once for the main process. */
export function installCopilotStderrFilter(
  target: StderrWriteTarget = process.stderr,
): void {
  const current = target.write as MarkedStderrWrite;
  if (current[FILTER_MARKER]) return;
  const filtered = createCopilotStderrWriteFilter(current) as MarkedStderrWrite;
  Object.defineProperty(filtered, FILTER_MARKER, { value: true });
  target.write = filtered;
}
