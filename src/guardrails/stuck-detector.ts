/**
 * Streaming stuck/loop detector for Grok Build streaming-json stdout.
 *
 * Watches tool_call and tool_call_update events and trips with
 * errorCode="loop_detected" on:
 * 1. identical_repeats: same (toolName, argsKey, resultHash) N times in a row (default 4).
 * 2. consecutive_identical_failures: same (toolName, argsKey) failing M times in a row (default 3).
 * 3. alternating_cycle: parameterized 1-step counter repeats (N times in a row,
 *    e.g. probe16 -> probe17 -> probe18 -> probe19) or 2-step alternating [A, B]
 *    cycles repeated K times in a row (default 3 => 6 calls) with matching normalized output.
 */
import { createHash } from "node:crypto";

export const LOOP_DETECTED_ERROR_CODE = "loop_detected";

export interface StuckDetectorConfig {
  enabled: boolean;
  maxIdenticalRepeats: number;
  maxConsecutiveIdenticalFailures: number;
  maxAlternatingCycleRepeats: number;
}

export const DEFAULT_STUCK_DETECTOR_CONFIG: Readonly<StuckDetectorConfig> = Object.freeze({
  enabled: true,
  maxIdenticalRepeats: 4,
  maxConsecutiveIdenticalFailures: 3,
  maxAlternatingCycleRepeats: 3,
});

export interface StuckTripInfo {
  errorCode: typeof LOOP_DETECTED_ERROR_CODE;
  reason: "identical_repeats" | "consecutive_identical_failures" | "alternating_cycle";
  cycleLength?: 1 | 2;
  count: number;
  limit: number;
  toolName: string;
  message: string;
}

export interface StuckDetectorState {
  tripped: StuckTripInfo | null;
  observed: number;
  identicalRun: number;
  failureRun: number;
  normRun: number;
}

export interface StuckDetector {
  feed: (chunk: string) => StuckTripInfo | null;
  flush: () => StuckTripInfo | null;
  getState: () => StuckDetectorState;
}

function parseMinTwoInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 2
    ? Math.floor(value)
    : fallback;
}

export function resolveStuckDetectorConfig(raw: unknown): StuckDetectorConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_STUCK_DETECTOR_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const failLimitRaw =
    obj.maxConsecutiveIdenticalFailures != null
      ? obj.maxConsecutiveIdenticalFailures
      : obj.maxConsecutiveFailures;
  return {
    enabled: obj.enabled !== false,
    maxIdenticalRepeats: parseMinTwoInt(
      obj.maxIdenticalRepeats,
      DEFAULT_STUCK_DETECTOR_CONFIG.maxIdenticalRepeats,
    ),
    maxConsecutiveIdenticalFailures: parseMinTwoInt(
      failLimitRaw,
      DEFAULT_STUCK_DETECTOR_CONFIG.maxConsecutiveIdenticalFailures,
    ),
    maxAlternatingCycleRepeats: parseMinTwoInt(
      obj.maxAlternatingCycleRepeats,
      DEFAULT_STUCK_DETECTOR_CONFIG.maxAlternatingCycleRepeats,
    ),
  };
}

const ARGS_IGNORED_KEYS = new Set(["description", "timeout", "background"]);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function collapseWs(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

/** Replace trailing digits in identifiers (e.g. probe16 -> probe<N>, item53.txt -> item<N>.txt). */
export function normalizeCounterTokens(text: string): string {
  return String(text ?? "").replace(/\b([A-Za-z_]+)\d+\b/g, "$1<N>");
}

/** Normalized tool arguments: collapsed command for shell tools, else sorted-key JSON without metadata keys. */
export function normalizeToolArgs(rawInput: unknown): string {
  if (rawInput == null) return "";
  if (typeof rawInput === "string") return collapseWs(rawInput);
  if (typeof rawInput !== "object") return String(rawInput);
  const rec = rawInput as Record<string, unknown>;
  if (typeof rec.command === "string") return collapseWs(rec.command);
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!ARGS_IGNORED_KEYS.has(k)) kept[k] = typeof v === "string" ? collapseWs(v) : v;
  }
  return stableStringify(kept);
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const nested = c.content && typeof c.content === "object" ? (c.content as Record<string, unknown>) : null;
    if (c.type === "content" && nested && typeof nested.text === "string") {
      parts.push(nested.text);
    } else if (c.type === "diff") {
      parts.push(`${String(c.path ?? "")}\n${String(c.oldText ?? "")}\n${String(c.newText ?? "")}`);
    } else if (typeof c.text === "string") {
      parts.push(c.text);
    }
  }
  return parts.join("\n");
}

/** Text returned to the model from a finished tool call event. */
export function toolResultText(ev: Record<string, unknown> | null | undefined): string {
  const ro = ev?.rawOutput;
  if (ro && typeof ro === "object") {
    const rec = ro as Record<string, unknown>;
    if (typeof rec.output_for_prompt === "string") return rec.output_for_prompt;
    const nested = rec.Result && typeof rec.Result === "object" ? (rec.Result as Record<string, unknown>) : null;
    if (nested && typeof nested.output === "string") return nested.output;
    if (typeof rec.output === "string") return rec.output;
    if (Array.isArray(rec.stdout)) {
      try {
        return Buffer.from(rec.stdout as number[]).toString("utf8");
      } catch {
        // ignore decode failures
      }
    }
  }
  const ct = contentText(ev?.content);
  if (ct) return ct;
  if (ro != null) return stableStringify(ro);
  return "";
}

/** True when a finished tool call failed: status failed/error, non-zero exit code, signal, or timeout. */
export function isFailedToolResult(ev: Record<string, unknown> | null | undefined): boolean {
  if (!ev) return false;
  if (ev.status === "failed" || ev.status === "error") return true;
  const ro = ev.rawOutput;
  if (ro && typeof ro === "object") {
    const rec = ro as Record<string, unknown>;
    const nested = rec.Result && typeof rec.Result === "object" ? (rec.Result as Record<string, unknown>) : null;
    const candidates = nested ? [rec, nested] : [rec];
    for (const r of candidates) {
      if (typeof r.exit_code === "number" && r.exit_code !== 0) return true;
      if (r.timed_out === true) return true;
      if (typeof r.signal === "string" && r.signal) return true;
    }
  }
  return false;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(String(s)).digest("hex");
}

/**
 * Stateful line-buffered stuck detector for streaming-json stdout.
 */
export function createStuckDetector(
  options: Partial<StuckDetectorConfig> & { onTrip?: (info: StuckTripInfo) => void } = {},
): StuckDetector {
  const cfg = resolveStuckDetectorConfig(options);
  const onTrip = typeof options.onTrip === "function" ? options.onTrip : null;

  let buffer = "";
  const pending = new Map<string, { toolName: string; argsKey: string }>();
  const finished = new Set<string>();
  let lastTriple: string | null = null;
  let identicalRun = 0;
  let lastFailKey: string | null = null;
  let failureRun = 0;
  let lastNormFp: string | null = null;
  let normRun = 0;
  const maxWindow = Math.max(cfg.maxAlternatingCycleRepeats * 2, 6);
  const normWindow: string[] = [];
  let tripped: StuckTripInfo | null = null;
  let observed = 0;

  function trigger(info: Omit<StuckTripInfo, "errorCode">): void {
    if (tripped) return;
    tripped = { errorCode: LOOP_DETECTED_ERROR_CODE, ...info };
    if (onTrip) onTrip(tripped);
  }

  function hasAlternatingCycle(): boolean {
    const needed = cfg.maxAlternatingCycleRepeats * 2;
    if (normWindow.length < needed) return false;
    const tail = normWindow.slice(-needed);
    const a = tail[0];
    const b = tail[1];
    if (a === b) return false;
    for (let i = 0; i < needed; i += 1) {
      if (tail[i] !== (i % 2 === 0 ? a : b)) return false;
    }
    return true;
  }

  function record(call: { toolName: string; argsKey: string }, ev: Record<string, unknown>): void {
    observed += 1;
    const failed = isFailedToolResult(ev);
    const rawResult = collapseWs(toolResultText(ev));
    const status = typeof ev.status === "string" ? ev.status : "";
    const resultHash = sha256Hex(`${status}|${failed ? "F" : "S"}|${rawResult}`);
    const triple = `${call.toolName}\u0000${call.argsKey}\u0000${resultHash}`;
    const failKey = `${call.toolName}\u0000${call.argsKey}`;

    const normArgs = normalizeCounterTokens(call.argsKey);
    const normResultHash = sha256Hex(
      `${status}|${failed ? "F" : "S"}|${normalizeCounterTokens(rawResult.slice(0, 240))}`,
    );
    const normFp = `${call.toolName}\u0000${normArgs}\u0000${normResultHash}`;

    identicalRun = triple === lastTriple ? identicalRun + 1 : 1;
    lastTriple = triple;

    normRun = normFp === lastNormFp ? normRun + 1 : 1;
    lastNormFp = normFp;

    normWindow.push(normFp);
    if (normWindow.length > maxWindow) normWindow.shift();

    if (failed) {
      failureRun = failKey === lastFailKey ? failureRun + 1 : 1;
      lastFailKey = failKey;
    } else {
      failureRun = 0;
      lastFailKey = null;
    }

    if (identicalRun >= cfg.maxIdenticalRepeats) {
      trigger({
        reason: "identical_repeats",
        count: identicalRun,
        limit: cfg.maxIdenticalRepeats,
        toolName: call.toolName,
        message: `dynamic-adaptor: loop_detected (${identicalRun} identical tool calls/outputs in a row)`,
      });
    } else if (failed && failureRun >= cfg.maxConsecutiveIdenticalFailures) {
      trigger({
        reason: "consecutive_identical_failures",
        count: failureRun,
        limit: cfg.maxConsecutiveIdenticalFailures,
        toolName: call.toolName,
        message: `dynamic-adaptor: loop_detected (${failureRun} consecutive identical tool failures)`,
      });
    } else if (normRun >= cfg.maxIdenticalRepeats) {
      trigger({
        reason: "alternating_cycle",
        cycleLength: 1,
        count: normRun,
        limit: cfg.maxIdenticalRepeats,
        toolName: call.toolName,
        message: `dynamic-adaptor: loop_detected (${normRun} parameterized counter repeats in a row)`,
      });
    } else if (hasAlternatingCycle()) {
      trigger({
        reason: "alternating_cycle",
        cycleLength: 2,
        count: cfg.maxAlternatingCycleRepeats,
        limit: cfg.maxAlternatingCycleRepeats,
        toolName: call.toolName,
        message: `dynamic-adaptor: loop_detected (2-step alternating cycle repeated ${cfg.maxAlternatingCycleRepeats} times)`,
      });
    }
  }

  function processEvent(ev: unknown): void {
    if (tripped || !ev || typeof ev !== "object") return;
    const rec = ev as Record<string, unknown>;
    if (rec.type === "tool_call") {
      const id = rec.toolCallId;
      if (typeof id !== "string") return;
      const toolName =
        typeof rec.toolName === "string"
          ? rec.toolName
          : typeof rec.title === "string"
            ? rec.title
            : "";
      pending.set(id, {
        toolName,
        argsKey: normalizeToolArgs(rec.rawInput),
      });
      return;
    }
    if (rec.type === "tool_call_update") {
      if (rec.status !== "completed" && rec.status !== "failed" && rec.status !== "error") return;
      const id = rec.toolCallId;
      if (typeof id !== "string" || finished.has(id)) return;
      const call = pending.get(id);
      if (!call) return;
      finished.add(id);
      pending.delete(id);
      record(call, rec);
    }
  }

  function processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let ev: unknown;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    processEvent(ev);
  }

  function feed(chunk: string): StuckTripInfo | null {
    if (typeof chunk !== "string" || chunk.length === 0) return tripped;
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      processLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
    return tripped;
  }

  function flush(): StuckTripInfo | null {
    if (buffer.length > 0) {
      const rem = buffer;
      buffer = "";
      processLine(rem);
    }
    return tripped;
  }

  return {
    feed,
    flush,
    getState: () => ({ tripped, observed, identicalRun, failureRun, normRun }),
  };
}
