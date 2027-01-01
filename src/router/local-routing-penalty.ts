import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withExclusiveFileLockSync } from "./file-lock.js";
import {
  STATE_FILE_MODE,
  ensureStateDir,
  resolveInferenceStateDir,
  tryChmod,
} from "./inference-state.js";
import type { RouterPolicy } from "./types.js";

/**
 * Router-only penalties for local runs that timed out or were very slow to
 * produce a first token (Ben, option 2, 2026-12-31).
 *
 * Kept apart from the circuit breaker on purpose: nothing here is written to
 * the breaker retry state or counted by TRACKED_BREAKER_ERROR_CODES, so a
 * timeout never latches a card.
 *
 * File: <stateDir>/local-routing-penalties.json (never drain/hosts.json, which M.D.R. owns).
 *   {
 *     "version": 1,
 *     "hosts":  { "<hostId>":  { "cooldownUntil": ISO, "reason": "timeout" | "slow_first_token", "at": ISO } },
 *     "issues": { "<issueId>": { "count": n, "reason": "...", "host": "...", "updatedAt": ISO } }
 *   }
 */
export const LOCAL_ROUTING_PENALTIES_FILE_NAME = "local-routing-penalties.json";
export const LOCAL_ROUTING_PENALTIES_LOCK_FILE_NAME = "local-routing-penalties.lock";

/** Default: a local run whose first model output takes longer than 120 s counts as a routing failure. */
export const DEFAULT_SLOW_FIRST_TOKEN_MS = 120_000;
/** Default: a host that timed out or was slow to first token is skipped for 300 s. */
export const DEFAULT_LOCAL_HOST_COOLDOWN_SECONDS = 300;

export type LocalRoutingPenaltyReason =
  | "timeout"
  | "slow_first_token"
  | "max_turns_exhausted"
  | "mid_run_stall";

/** Default: a gap longer than 120 s between a finished tool call and the next model output is a mid-run stall. */
export const DEFAULT_MID_RUN_STALL_MS = 120_000;

interface HostCooldownEntry {
  cooldownUntil: string;
  reason?: string;
  at?: string;
}

interface IssuePenaltyEntry {
  count: number;
  reason?: string;
  host?: string | null;
  updatedAt?: string;
}

interface PenaltyFile {
  version: 1;
  hosts: Record<string, HostCooldownEntry>;
  issues: Record<string, IssuePenaltyEntry>;
}

export function localRoutingPenaltiesPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, LOCAL_ROUTING_PENALTIES_FILE_NAME);
}

function lockPath(stateDir: string): string {
  return path.join(stateDir, LOCAL_ROUTING_PENALTIES_LOCK_FILE_NAME);
}

function emptyFile(): PenaltyFile {
  return { version: 1, hosts: {}, issues: {} };
}

function readPenaltyFile(stateDir: string, warn?: (message: string) => void): PenaltyFile {
  const filePath = localRoutingPenaltiesPath(stateDir);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return emptyFile();
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    const obj = raw as Record<string, unknown>;
    const hosts = obj.hosts && typeof obj.hosts === "object" && !Array.isArray(obj.hosts)
      ? (obj.hosts as Record<string, HostCooldownEntry>)
      : {};
    const issues = obj.issues && typeof obj.issues === "object" && !Array.isArray(obj.issues)
      ? (obj.issues as Record<string, IssuePenaltyEntry>)
      : {};
    return { version: 1, hosts, issues };
  } catch (err) {
    // Fail open: a broken penalty file must not take local hosts out of rotation.
    warn?.(`local routing penalties unreadable at ${filePath}: ${err instanceof Error ? err.message : String(err)}; ignoring`);
    return emptyFile();
  }
}

function writePenaltyFile(stateDir: string, data: PenaltyFile): void {
  ensureStateDir(stateDir);
  const filePath = localRoutingPenaltiesPath(stateDir);
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: STATE_FILE_MODE });
  tryChmod(tmp, STATE_FILE_MODE);
  renameSync(tmp, filePath);
}

function positiveNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function resolveSlowFirstTokenMs(policy: Partial<RouterPolicy> | null | undefined): number {
  return positiveNumber(policy?.slowFirstTokenMs) ?? DEFAULT_SLOW_FIRST_TOKEN_MS;
}

export function resolveMidRunStallMs(policy: Partial<RouterPolicy> | null | undefined): number {
  const raw = (policy as { midRunStallMs?: unknown } | null | undefined)?.midRunStallMs;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    return Number(raw);
  }
  return DEFAULT_MID_RUN_STALL_MS;
}

export function resolveLocalHostCooldownSeconds(policy: Partial<RouterPolicy> | null | undefined): number {
  const raw = policy?.localHostCooldownSeconds;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    return Number(raw);
  }
  return DEFAULT_LOCAL_HOST_COOLDOWN_SECONDS;
}

/** Host ids whose cooldown has not expired at `now`. */
export function readCooledDownHosts(
  options: { stateDir?: string; now?: Date; warn?: (message: string) => void } = {},
): Set<string> {
  const stateDir = options.stateDir ?? resolveInferenceStateDir();
  const nowMs = (options.now ?? new Date()).getTime();
  const data = readPenaltyFile(stateDir, options.warn);
  const cooled = new Set<string>();
  for (const [hostId, entry] of Object.entries(data.hosts)) {
    const until = Date.parse(String(entry?.cooldownUntil ?? ""));
    if (Number.isFinite(until) && until > nowMs) cooled.add(hostId);
  }
  return cooled;
}

export function isHostCoolingDown(hostId: string, cooled: Set<string> | null | undefined): boolean {
  return Boolean(cooled && cooled.has(hostId));
}

/** Separate routing failure count for an issue (timeouts / slow first tokens on local). */
export function readIssueRoutingFailures(
  issueId: string | null | undefined,
  options: { stateDir?: string; warn?: (message: string) => void } = {},
): number {
  if (!issueId) return 0;
  const stateDir = options.stateDir ?? resolveInferenceStateDir();
  const entry = readPenaltyFile(stateDir, options.warn).issues[issueId];
  const count = Number(entry?.count);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function recordLocalRoutingPenalty(input: {
  stateDir?: string;
  issueId?: string | null;
  hostId?: string | null;
  reason: LocalRoutingPenaltyReason;
  cooldownSeconds: number;
  now?: Date;
  warn?: (message: string) => void;
}): { issueCount: number; cooldownUntil: string | null } {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  const now = input.now ?? new Date();
  try {
    ensureStateDir(stateDir);
    return withExclusiveFileLockSync(lockPath(stateDir), () => {
      const data = readPenaltyFile(stateDir, input.warn);
      const cutoff = now.getTime() - 7 * 24 * 60 * 60 * 1000;
      for (const [id, entry] of Object.entries(data.issues)) {
        const updated = Date.parse(String(entry?.updatedAt ?? ""));
        if (Number.isFinite(updated) && updated < cutoff) delete data.issues[id];
      }
      let issueCount = 0;
      const issueId = typeof input.issueId === "string" ? input.issueId.trim() : "";
      if (issueId) {
        const prev = Number(data.issues[issueId]?.count);
        issueCount = (Number.isFinite(prev) && prev > 0 ? Math.floor(prev) : 0) + 1;
        data.issues[issueId] = {
          count: issueCount,
          reason: input.reason,
          host: input.hostId ?? null,
          updatedAt: now.toISOString(),
        };
      }
      let cooldownUntil: string | null = null;
      const hostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
      if (hostId && input.cooldownSeconds > 0) {
        cooldownUntil = new Date(now.getTime() + input.cooldownSeconds * 1000).toISOString();
        data.hosts[hostId] = { cooldownUntil, reason: input.reason, at: now.toISOString() };
      }
      // Drop expired host cooldowns while we hold the lock.
      for (const [id, entry] of Object.entries(data.hosts)) {
        const until = Date.parse(String(entry?.cooldownUntil ?? ""));
        if (!Number.isFinite(until) || until <= now.getTime()) delete data.hosts[id];
      }
      writePenaltyFile(stateDir, data);
      return { issueCount, cooldownUntil };
    });
  } catch (err) {
    input.warn?.(`failed to record local routing penalty: ${err instanceof Error ? err.message : String(err)}`);
    return { issueCount: 0, cooldownUntil: null };
  }
}

/** A later clean success on the card clears its routing penalty count. Host cooldowns expire on their own. */
export function clearIssueRoutingFailures(
  issueId: string | null | undefined,
  options: { stateDir?: string; warn?: (message: string) => void } = {},
): void {
  if (!issueId) return;
  const stateDir = options.stateDir ?? resolveInferenceStateDir();
  try {
    const before = readPenaltyFile(stateDir, options.warn);
    if (!before.issues[issueId]) return;
    withExclusiveFileLockSync(lockPath(stateDir), () => {
      const data = readPenaltyFile(stateDir, options.warn);
      if (!data.issues[issueId]) return;
      delete data.issues[issueId];
      writePenaltyFile(stateDir, data);
    });
  } catch (err) {
    options.warn?.(`failed to clear local routing penalty: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const FIRST_OUTPUT_EVENT_RE = /"type"\s*:\s*"(?:text|thought|tool_call)"/;

/** True when a stdout chunk carries model output (text, thought, or a tool call), not just a session banner. */
export function chunkHasModelOutput(chunk: unknown): boolean {
  return typeof chunk === "string" && FIRST_OUTPUT_EVENT_RE.test(chunk);
}

/**
 * Classify a finished local attempt for routing.
 * - timedOut -> "timeout"
 * - first model output later than slowFirstTokenMs -> "slow_first_token"
 * - no model output at all and the attempt ran longer than slowFirstTokenMs -> "slow_first_token"
 */
export function classifyLocalAttemptForRouting(input: {
  timedOut: boolean;
  startedAtMs: number;
  firstOutputAtMs: number | null;
  endedAtMs: number;
  slowFirstTokenMs: number;
  /** False when stdout was not delivered through onLog, so first-output timing is unknown. */
  streamedStdout?: boolean;
}): LocalRoutingPenaltyReason | null {
  if (input.timedOut) return "timeout";
  const limit = input.slowFirstTokenMs;
  if (!(limit > 0)) return null;
  if (input.firstOutputAtMs !== null) {
    return input.firstOutputAtMs - input.startedAtMs > limit ? "slow_first_token" : null;
  }
  // No model output arrived. Only judge that when stdout was actually streamed;
  // otherwise a long run whose output arrived in one piece would look slow.
  if (input.streamedStdout === false) return null;
  return input.endedAtMs - input.startedAtMs > limit ? "slow_first_token" : null;
}


const MODEL_OUTPUT_TYPES = new Set(["thought", "text", "tool_call"]);

/**
 * Watches streamed Grok stdout JSONL for mid-run stalls: a gap longer than
 * thresholdMs between a finished tool call (tool_call_update completed/failed)
 * and the next model output (thought, text, or the next tool_call).
 * Time the tool itself spends running is not counted.
 */
export class MidRunStallTracker {
  private pending = "";
  private toolFinishedAtMs: number | null = null;
  stalled = false;
  maxGapMs = 0;

  constructor(private readonly thresholdMs: number) {}

  feed(chunk: unknown, atMs: number = Date.now()): void {
    if (typeof chunk !== "string" || !(this.thresholdMs > 0)) return;
    this.pending += chunk;
    let idx = this.pending.indexOf("\n");
    while (idx !== -1) {
      this.observe(this.pending.slice(0, idx), atMs);
      this.pending = this.pending.slice(idx + 1);
      idx = this.pending.indexOf("\n");
    }
  }

  /** Close the stream. A tool that finished and never got a next model output counts up to endMs. */
  finish(endMs: number = Date.now()): void {
    if (this.pending) {
      this.observe(this.pending, endMs);
      this.pending = "";
    }
    if (this.toolFinishedAtMs !== null) {
      this.noteGap(endMs - this.toolFinishedAtMs);
      this.toolFinishedAtMs = null;
    }
  }

  private noteGap(gap: number): void {
    if (gap > this.maxGapMs) this.maxGapMs = gap;
    if (gap > this.thresholdMs) this.stalled = true;
  }

  private observe(line: string, atMs: number): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let ev: { type?: unknown; status?: unknown } | null = null;
    try {
      ev = JSON.parse(trimmed) as { type?: unknown; status?: unknown };
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "tool_call_update" && (ev.status === "completed" || ev.status === "failed")) {
      this.toolFinishedAtMs = atMs;
      return;
    }
    if (typeof ev.type === "string" && MODEL_OUTPUT_TYPES.has(ev.type) && this.toolFinishedAtMs !== null) {
      this.noteGap(atMs - this.toolFinishedAtMs);
      this.toolFinishedAtMs = null;
    }
  }
}
