/**
 * Sliding-window compaction-thrash monitor and compact handoff ring buffer.
 *
 * Defaults: 2 `auto_compact_started` events within 15 minutes trips escalation.
 * The ring buffer is byte-bounded so streaming cannot grow memory without limit.
 */

export const DEFAULT_COMPACTION_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_COMPACTION_THRESHOLD = 2;
export const DEFAULT_COMPACTION_RING_BYTES = 8_192;
export const DEFAULT_COMPACTION_KILL_GRACE_MS = 2_000;
export const COMPACTION_THRASH_ESCALATION_REASON = "compaction-thrash";

export interface CompactionEscalationConfig {
  enabled: boolean;
  windowMs: number;
  threshold: number;
  ringBufferBytes: number;
  killGraceMs: number;
}

export const DEFAULT_COMPACTION_ESCALATION_CONFIG: Readonly<CompactionEscalationConfig> = Object.freeze({
  enabled: true,
  windowMs: DEFAULT_COMPACTION_WINDOW_MS,
  threshold: DEFAULT_COMPACTION_THRESHOLD,
  ringBufferBytes: DEFAULT_COMPACTION_RING_BYTES,
  killGraceMs: DEFAULT_COMPACTION_KILL_GRACE_MS,
});

export interface CompactionEscalationTrip {
  reason: typeof COMPACTION_THRASH_ESCALATION_REASON;
  compactionCount: number;
  windowMs: number;
  threshold: number;
  firstAt: number;
  lastAt: number;
}

export interface RingEntry {
  kind: "tool_call" | "progress" | "text";
  text: string;
  at: number;
}

export interface CompactionEscalationState {
  compactionCount: number;
  windowCount: number;
  tripped: CompactionEscalationTrip | null;
  sessionId: string | null;
  ringBytes: number;
  ringEntries: RingEntry[];
}

export interface CompactionEscalationMonitor {
  feed: (chunk: string) => CompactionEscalationTrip | null;
  flush: () => CompactionEscalationTrip | null;
  getState: () => CompactionEscalationState;
  buildHandoffSummary: (reason?: string) => string;
  resetWindow: () => void;
}

function envNumber(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key];
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function positiveInt(value: unknown, fallback: number, min = 1): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.floor(num);
}

export function resolveCompactionEscalationConfig(
  raw?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CompactionEscalationConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const windowMs = positiveInt(
    obj.windowMs ?? envNumber(env, "PAPERCLIP_COMPACTION_WINDOW_MS"),
    DEFAULT_COMPACTION_WINDOW_MS,
    1,
  );
  const threshold = positiveInt(
    obj.threshold ?? envNumber(env, "PAPERCLIP_COMPACTION_THRESHOLD"),
    DEFAULT_COMPACTION_THRESHOLD,
    1,
  );
  const ringBufferBytes = positiveInt(
    obj.ringBufferBytes ?? envNumber(env, "PAPERCLIP_COMPACTION_RING_BYTES"),
    DEFAULT_COMPACTION_RING_BYTES,
    256,
  );
  const killGraceMs = positiveInt(
    obj.killGraceMs ?? envNumber(env, "PAPERCLIP_COMPACTION_KILL_GRACE_MS"),
    DEFAULT_COMPACTION_KILL_GRACE_MS,
    1,
  );
  return {
    enabled: obj.enabled !== false,
    windowMs,
    threshold,
    ringBufferBytes,
    killGraceMs,
  };
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && utf8Bytes(text.slice(0, end)) > maxBytes) end -= 1;
  return text.slice(0, end);
}

function eventTimestampMs(ev: Record<string, unknown>, fallback: number): number {
  const candidates = [ev.timestamp, ev.at, ev.time, ev.ts];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate < 1e12 ? Math.floor(candidate * 1000) : Math.floor(candidate);
    }
    if (typeof candidate === "string" && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return parsed;
      const numeric = Number(candidate);
      if (Number.isFinite(numeric)) {
        return numeric < 1e12 ? Math.floor(numeric * 1000) : Math.floor(numeric);
      }
    }
  }
  return fallback;
}

function readSessionId(ev: Record<string, unknown>): string | null {
  for (const key of ["sessionId", "session_id", "sessionID"]) {
    const value = ev[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function summarizeToolCall(ev: Record<string, unknown>): string {
  const toolName = typeof ev.toolName === "string" ? ev.toolName : typeof ev.name === "string" ? ev.name : "tool";
  const rawInput = ev.rawInput && typeof ev.rawInput === "object" ? (ev.rawInput as Record<string, unknown>) : null;
  const command = rawInput && typeof rawInput.command === "string" ? rawInput.command : "";
  const detail = command || (rawInput ? JSON.stringify(rawInput) : "");
  const clipped = clipUtf8(detail.replace(/\s+/g, " ").trim(), 240);
  return clipped ? `${toolName}: ${clipped}` : toolName;
}

function summarizeProgress(ev: Record<string, unknown>): string | null {
  const type = typeof ev.type === "string" ? ev.type : "";
  if (type === "text" || type === "thought") {
    const data = typeof ev.data === "string" ? ev.data : "";
    const clipped = clipUtf8(data.replace(/\s+/g, " ").trim(), 240);
    return clipped || null;
  }
  if (type === "tool_call_update") {
    const status = typeof ev.status === "string" ? ev.status : "";
    const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
    if (!status && !toolCallId) return null;
    return `tool_update ${toolCallId} ${status}`.trim();
  }
  if (type === "auto_compact_started" || type === "auto_compact_completed") {
    const percentage = typeof ev.percentage === "number" ? ` ${ev.percentage}%` : "";
    return `${type}${percentage}`;
  }
  return null;
}

export function createCompactionEscalationMonitor(
  options: Partial<CompactionEscalationConfig> & {
    now?: () => number;
    onTrip?: (info: CompactionEscalationTrip) => void;
  } = {},
): CompactionEscalationMonitor {
  const cfg = resolveCompactionEscalationConfig(options);
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const onTrip = typeof options.onTrip === "function" ? options.onTrip : null;

  let buffer = "";
  let compactionTimes: number[] = [];
  let compactionCount = 0;
  let tripped: CompactionEscalationTrip | null = null;
  let sessionId: string | null = null;
  const ring: RingEntry[] = [];
  let ringBytes = 0;

  function pruneWindow(now: number): void {
    const cutoff = now - cfg.windowMs;
    compactionTimes = compactionTimes.filter((ts) => ts >= cutoff);
  }

  function pushRing(entry: RingEntry): void {
    const text = clipUtf8(entry.text, cfg.ringBufferBytes);
    if (!text) return;
    const bytes = utf8Bytes(text);
    ring.push({ ...entry, text });
    ringBytes += bytes;
    while (ring.length > 0 && ringBytes > cfg.ringBufferBytes) {
      const dropped = ring.shift();
      if (!dropped) break;
      ringBytes -= utf8Bytes(dropped.text);
    }
  }

  function trigger(now: number): void {
    if (tripped) return;
    pruneWindow(now);
    if (compactionTimes.length < cfg.threshold) return;
    tripped = {
      reason: COMPACTION_THRASH_ESCALATION_REASON,
      compactionCount: compactionTimes.length,
      windowMs: cfg.windowMs,
      threshold: cfg.threshold,
      firstAt: compactionTimes[0] ?? now,
      lastAt: compactionTimes[compactionTimes.length - 1] ?? now,
    };
    if (onTrip) onTrip(tripped);
  }

  function processEvent(ev: unknown): void {
    if (!ev || typeof ev !== "object") return;
    const rec = ev as Record<string, unknown>;
    const now = eventTimestampMs(rec, nowFn());
    const sid = readSessionId(rec);
    if (sid) sessionId = sid;

    if (rec.type === "tool_call") {
      pushRing({ kind: "tool_call", text: summarizeToolCall(rec), at: now });
    } else {
      const progress = summarizeProgress(rec);
      if (progress) {
        pushRing({
          kind: rec.type === "text" || rec.type === "thought" ? "text" : "progress",
          text: progress,
          at: now,
        });
      }
    }

    if (rec.type === "auto_compact_started") {
      compactionCount += 1;
      pruneWindow(now);
      compactionTimes.push(now);
      trigger(now);
    }
  }

  function processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      processEvent(JSON.parse(trimmed));
    } catch {
      // ignore malformed stream lines
    }
  }

  function feed(chunk: string): CompactionEscalationTrip | null {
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

  function flush(): CompactionEscalationTrip | null {
    if (buffer.length > 0) {
      const rem = buffer;
      buffer = "";
      processLine(rem);
    }
    return tripped;
  }

  function buildHandoffSummary(reason = COMPACTION_THRASH_ESCALATION_REASON): string {
    const toolCalls = ring.filter((entry) => entry.kind === "tool_call").map((entry) => `- ${entry.text}`);
    const progress = ring.filter((entry) => entry.kind !== "tool_call").map((entry) => `- ${entry.text}`);
    const lines = [
      "Compact handoff summary from the aborted run:",
      `Reason: ${reason}`,
      sessionId ? `Previous session: ${sessionId}` : "Previous session: unavailable",
      `Compactions in window: ${compactionTimes.length} (threshold ${cfg.threshold} / ${cfg.windowMs}ms)`,
      "Recent tool calls:",
      ...(toolCalls.length > 0 ? toolCalls : ["- none recorded"]),
      "Recent progress:",
      ...(progress.length > 0 ? progress : ["- none recorded"]),
      "Continue the original task from this state. Do not repeat completed work.",
    ];
    return clipUtf8(lines.join("\n"), Math.max(cfg.ringBufferBytes * 2, 1024));
  }

  return {
    feed,
    flush,
    getState: () => ({
      compactionCount,
      windowCount: compactionTimes.length,
      tripped,
      sessionId,
      ringBytes,
      ringEntries: ring.map((entry) => ({ ...entry })),
    }),
    buildHandoffSummary,
    resetWindow: () => {
      buffer = "";
      compactionTimes = [];
      compactionCount = 0;
      tripped = null;
    },
  };
}

export interface AbortChildProcessOptions {
  exited?: boolean | (() => boolean);
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  signalProcessGroup?: boolean;
  postKillWaitMs?: number;
}

function childHasExited(exited: AbortChildProcessOptions["exited"]): boolean {
  if (typeof exited === "function") return exited();
  return exited === true;
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) !== "ESRCH";
  }
}

function isChildAlive(pid: number, signalProcessGroup: boolean): boolean {
  if (signalProcessGroup && process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      if (errnoCode(err) !== "ESRCH") return true;
      // Not a process group, or the group is already gone; fall back to the pid.
    }
  }
  return isPidAlive(pid);
}

function signalPidOrGroup(
  pid: number,
  signal: NodeJS.Signals,
  signalProcessGroup: boolean,
  killFn?: (pid: number, signal: NodeJS.Signals) => void,
): void {
  if (killFn) {
    killFn(pid, signal);
    return;
  }
  if (signalProcessGroup && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Child is not a process-group leader; fall back to the pid.
    }
  }
  process.kill(pid, signal);
}

async function waitForChildExit(
  pid: number,
  signalProcessGroup: boolean,
  deadlineMs: number,
  exited?: AbortChildProcessOptions["exited"],
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < Math.max(1, deadlineMs)) {
    if (childHasExited(exited) || !isChildAlive(pid, signalProcessGroup)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return childHasExited(exited) || !isChildAlive(pid, signalProcessGroup);
}

export async function abortChildProcess(
  pid: number | null | undefined,
  graceMs = DEFAULT_COMPACTION_KILL_GRACE_MS,
  killFnOrOptions?: ((pid: number, signal: NodeJS.Signals) => void) | AbortChildProcessOptions,
): Promise<void> {
  if (!Number.isInteger(pid) || Number(pid) <= 1) return;
  const options: AbortChildProcessOptions =
    typeof killFnOrOptions === "function" ? { killFn: killFnOrOptions } : (killFnOrOptions ?? {});
  if (childHasExited(options.exited)) return;
  const target = Number(pid);
  const signalProcessGroup = options.signalProcessGroup !== false;
  const postKillWaitMs =
    Number.isFinite(Number(options.postKillWaitMs)) && Number(options.postKillWaitMs) > 0
      ? Math.floor(Number(options.postKillWaitMs))
      : 750;
  if (!isChildAlive(target, signalProcessGroup)) return;
  try {
    signalPidOrGroup(target, "SIGTERM", signalProcessGroup, options.killFn);
  } catch {
    return;
  }
  if (await waitForChildExit(target, signalProcessGroup, Math.max(1, graceMs), options.exited)) return;
  try {
    signalPidOrGroup(target, "SIGKILL", signalProcessGroup, options.killFn);
  } catch {
    // already exited
  }
  await waitForChildExit(target, signalProcessGroup, postKillWaitMs, options.exited);
}

const RESUME_ERROR_RE =
  /unknown\s+session|session(?:\s+.*)?\s+not\s+found|resume\s+.*\s+not\s+found|invalid\s+session|cannot\s+resume|failed\s+to\s+resume|resume\s+failed|cross[-\s]?endpoint|session(?:\s+.*)?\s+mismatch|no\s+such\s+session/i;

const EXECUTED_TURN_EVENT_TYPES = new Set([
  "thought",
  "text",
  "assistant",
  "tool_call",
  "tool_call_update",
  "tool_result",
  "usage",
  "turn_end",
  "max_turns_reached",
  "auto_compact_started",
]);

function hasExecutedTurns(stdout: string): boolean {
  if (typeof stdout !== "string" || stdout.length === 0) return false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as { type?: unknown; stopReason?: unknown; usage?: Record<string, unknown> } | null;
      if (!ev || typeof ev !== "object") continue;
      if (typeof ev.type === "string" && EXECUTED_TURN_EVENT_TYPES.has(ev.type)) return true;
      if (ev.type === "end") {
        if (ev.stopReason === "EndTurn") return true;
        const u = ev.usage;
        if (u && typeof u === "object") {
          const inTok = typeof u.input_tokens === "number" ? u.input_tokens : 0;
          const outTok = typeof u.output_tokens === "number" ? u.output_tokens : 0;
          if (inTok > 0 || outTok > 0) return true;
        }
      }
    } catch {
      // ignore non-JSON stdout lines
    }
  }
  return false;
}

/**
 * Scan only resume-phase stderr lines for cross-endpoint / unknown-session errors.
 * Stdout (which can contain tool output, file reads, or Handbook text) is ignored
 * so prose matching RESUME_ERROR_RE never triggers false resume-failure retries.
 */
export function isCrossEndpointResumeError(_stdout: string, stderr: string): boolean {
  const haystack = (typeof stderr === "string" ? stderr : "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return RESUME_ERROR_RE.test(haystack);
}

/**
 * Return true only when `--resume` exited non-zero before running any turns and
 * stderr reported a resume/session error.
 */
export function resumeFailedBeforeWork(input: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  summary?: string | null;
}): boolean {
  if ((input.exitCode ?? 0) === 0) return false;
  if (typeof input.summary === "string" && input.summary.trim()) return false;
  if (hasExecutedTurns(input.stdout)) return false;
  return isCrossEndpointResumeError("", input.stderr);
}
