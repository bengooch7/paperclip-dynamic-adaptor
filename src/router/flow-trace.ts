/**
 * Metadata-only per-step decision-flow trace writer.
 *
 * Writes `router-flow-trace.jsonl` (schemaVersion 1) beside
 * `router-decisions.jsonl`. Every filesystem error is absorbed so routing
 * and execution never throw, reject, or stall on trace I/O.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { is128kCapableSeat } from "./host-tiers.js";
import type { Decision, ProviderEvaluation, RouterMode } from "./types.js";

export const FLOW_TRACE_SCHEMA_VERSION = 1 as const;
export const FLOW_TRACE_FILE_NAME = "router-flow-trace.jsonl";
export const FLOW_TRACE_PATH_ENV = "PAPERCLIP_ROUTER_FLOW_TRACE_PATH";
export const DEFAULT_FLOW_TRACE_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_FLOW_TRACE_MAX_ARCHIVES = 3;
export const FLOW_TRACE_FILE_MODE = 0o600;
export const FLOW_TRACE_DIR_MODE = 0o700;
export const FLOW_TRACE_MAX_STEPS = 64;

export type FlowTraceEventName =
  | "route_decision"
  | "seat_lease"
  | "run_outcome"
  | "compaction_escalation";

export type FlowTraceMode = "enforce" | "shadow" | RouterMode;
export type FlowTraceRouteOutcome = "routed" | "wait" | "fallback" | "rejected";
export type FlowTraceProvider = "local" | "openrouter" | "xai" | "claude";
export type FlowTraceSeatAction = "acquire" | "release" | "denied" | "expired";
export type FlowTraceRunStatus = "success" | "failure" | "cancelled" | "timeout";

export interface FlowTraceStep {
  gate?: string;
  target?: string;
  result?: string;
  reason?: string;
  score?: number;
  freeSeats?: number;
  tokPerSec?: number;
}

export interface RouteDecisionTraceEvent {
  schemaVersion: typeof FLOW_TRACE_SCHEMA_VERSION;
  ts: string;
  event: "route_decision";
  decisionId: string;
  runId?: string;
  jobId?: string;
  issueId?: string;
  agentId?: string;
  agentName?: string;
  mode: FlowTraceMode;
  outcome: FlowTraceRouteOutcome;
  provider?: string;
  endpoint?: string;
  tier?: string;
  model?: string;
  reason: string;
  priority?: string;
  workType?: string;
  size?: string;
  sensitivity?: string;
  requiredContextTokens?: number;
  selectedScore?: number;
  steps?: FlowTraceStep[];
}

export interface SeatLeaseTraceEvent {
  schemaVersion: typeof FLOW_TRACE_SCHEMA_VERSION;
  ts: string;
  event: "seat_lease";
  decisionId?: string;
  runId?: string;
  jobId?: string;
  issueId?: string;
  agentId?: string;
  action: FlowTraceSeatAction;
  host?: string;
  seatId?: string;
  tier?: string;
  reason?: string;
}

export interface RunOutcomeTraceEvent {
  schemaVersion: typeof FLOW_TRACE_SCHEMA_VERSION;
  ts: string;
  event: "run_outcome";
  decisionId: string;
  runId?: string;
  jobId?: string;
  issueId?: string;
  agentId?: string;
  status: FlowTraceRunStatus;
  provider?: string;
  endpoint?: string;
  model?: string;
  modelFamily?: string;
  exitCode: number | null;
  errorCode?: string;
  durationMs: number | null;
}

export interface CompactionEscalationTraceEvent {
  schemaVersion: typeof FLOW_TRACE_SCHEMA_VERSION;
  ts: string;
  event: "compaction_escalation";
  decisionId: string;
  runId?: string;
  jobId?: string;
  issueId?: string;
  agentId?: string;
  compactionCount?: number;
  windowMs?: number;
  fromHost?: string;
  fromTier?: string;
  toHost?: string;
  toTier?: string;
  reason: string;
}

export type FlowTraceEvent =
  | RouteDecisionTraceEvent
  | SeatLeaseTraceEvent
  | RunOutcomeTraceEvent
  | CompactionEscalationTraceEvent;

export interface FlowTraceWriterOptions {
  path?: string;
  maxBytes?: number;
  maxArchives?: number;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

const EVENT_NAMES = new Set<FlowTraceEventName>([
  "route_decision",
  "seat_lease",
  "run_outcome",
  "compaction_escalation",
]);
const TRACE_MODES = new Set<FlowTraceMode>(["enforce", "shadow"]);
const ROUTE_OUTCOMES = new Set<FlowTraceRouteOutcome>(["routed", "wait", "fallback", "rejected"]);
const SEAT_ACTIONS = new Set<FlowTraceSeatAction>(["acquire", "release", "denied", "expired"]);
const RUN_STATUSES = new Set<FlowTraceRunStatus>(["success", "failure", "cancelled", "timeout"]);
const ROUTER_MODES = new Set<RouterMode>(["smart", "sub-pool", "local-only"]);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,127}$/;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const LABEL_RE = /^[\x20-\x7E]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

let writeChain: Promise<void> = Promise.resolve();

export function createFlowDecisionId(): string {
  return randomUUID();
}

export function resolveFlowTracePath(
  options: FlowTraceWriterOptions = {},
): string {
  if (typeof options.path === "string" && options.path.trim()) return options.path.trim();
  const env = options.env ?? process.env;
  const override = typeof env[FLOW_TRACE_PATH_ENV] === "string" ? env[FLOW_TRACE_PATH_ENV]!.trim() : "";
  if (override) return override;
  const home = typeof options.homedir === "string" && options.homedir.trim()
    ? options.homedir.trim()
    : os.homedir();
  return path.join(home, ".paperclip", FLOW_TRACE_FILE_NAME);
}

export function resolveHostTier(hostId: string | null | undefined, contextCap?: number | null): string {
  return is128kCapableSeat({ host: hostId, contextCap }) ? "128k" : "standard";
}

export function mapTraceProvider(
  providerId?: string | null,
  providerKind?: string | null,
): FlowTraceProvider | string | undefined {
  const id = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  const kind = typeof providerKind === "string" ? providerKind.trim().toLowerCase() : "";
  if (!id && !kind) return undefined;
  if (kind === "local" || id === "local") return "local";
  if (id.includes("claude") || kind === "claude") return "claude";
  if (id.includes("openrouter") || kind === "openrouter" || kind === "credits") return "openrouter";
  if (id.includes("xai") || kind === "subscription" || kind === "xai") return "xai";
  return sanitizeCode(id || kind);
}

export function mapTraceEndpoint(input: {
  provider?: string | null;
  hostId?: string | null;
  providerId?: string | null;
}): string | undefined {
  const host = sanitizeId(input.hostId);
  if (host) return host;
  const provider = typeof input.provider === "string" ? input.provider.trim().toLowerCase() : "";
  if (provider === "local") return sanitizeId(input.hostId);
  if (provider === "openrouter" || provider === "xai" || provider === "claude") return provider;
  return sanitizeId(input.providerId) ?? sanitizeCode(provider);
}

export function deriveModelFamily(model: string | null | undefined): string | undefined {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("gpt") || lower.startsWith("openai/")) return "gpt";
  if (lower.includes("grok")) return "grok";
  const leaf = lower.split("/").pop() ?? lower;
  const family = leaf.split(/[-_:]/)[0] ?? "";
  return sanitizeCode(family);
}

export function mapRouteTraceOutcome(decision: Decision, blocked = false): FlowTraceRouteOutcome {
  if (blocked && decision.kind !== "wait") return "rejected";
  if (decision.kind === "wait") return "wait";
  if (decision.kind === "hold") return "rejected";
  if (decision.kind === "run" && decision.usedFallback) return "fallback";
  if (decision.kind === "run") return "routed";
  return "rejected";
}

export function mapTraceMode(enforce: boolean): FlowTraceMode {
  return enforce ? "enforce" : "shadow";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return ID_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return CODE_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!LABEL_RE.test(trimmed)) return undefined;
  if (/\s{2,}/.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return MODEL_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeIso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!ISO_RE.test(trimmed)) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function sanitizeFinite(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function sanitizeFiniteOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  return sanitizeFinite(value);
}

function sanitizeEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : undefined;
}

function sanitizeMode(value: unknown): FlowTraceMode | undefined {
  const mode = sanitizeEnum(value, TRACE_MODES);
  if (mode) return mode;
  return sanitizeEnum(value, ROUTER_MODES);
}

function sanitizeStep(raw: unknown): FlowTraceStep | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const step: FlowTraceStep = {};
  const gate = sanitizeCode(obj.gate);
  const target = sanitizeId(obj.target);
  const result = sanitizeCode(obj.result);
  const reason = sanitizeCode(obj.reason);
  const score = sanitizeFinite(obj.score);
  const freeSeats = sanitizeFinite(obj.freeSeats);
  const tokPerSec = sanitizeFinite(obj.tokPerSec);
  if (gate) step.gate = gate;
  if (target) step.target = target;
  if (result) step.result = result;
  if (reason) step.reason = reason;
  if (score !== undefined) step.score = score;
  if (freeSeats !== undefined) step.freeSeats = freeSeats;
  if (tokPerSec !== undefined) step.tokPerSec = tokPerSec;
  return Object.keys(step).length > 0 ? step : null;
}

function sanitizeSteps(raw: unknown): FlowTraceStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: FlowTraceStep[] = [];
  for (const row of raw) {
    if (steps.length >= FLOW_TRACE_MAX_STEPS) break;
    const step = sanitizeStep(row);
    if (step) steps.push(step);
  }
  return steps;
}

function copyOptionalId(target: Record<string, unknown>, key: string, value: unknown): void {
  const id = sanitizeId(value);
  if (id) target[key] = id;
}

/**
 * Pure allowlist sanitizer. Copies only schemaVersion 1 fields of valid types
 * and drops every unknown key so prompt text, issue bodies, comments, raw
 * errors, payloads, and secrets cannot be serialized.
 */
export function sanitizeFlowTraceEvent(raw: unknown): FlowTraceEvent | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const event = sanitizeEnum(obj.event, EVENT_NAMES);
  if (!event) return null;
  const decisionId = sanitizeId(obj.decisionId);
  if (event !== "seat_lease" && !decisionId) return null;
  const ts = sanitizeIso(obj.ts) ?? new Date().toISOString();

  if (event === "route_decision") {
    const mode = sanitizeMode(obj.mode) ?? (obj.mode === true ? "enforce" : obj.mode === false ? "shadow" : undefined);
    const outcome = sanitizeEnum(obj.outcome, ROUTE_OUTCOMES);
    const reason = sanitizeCode(obj.reason);
    if (!mode || !outcome || !reason) return null;
    const out: RouteDecisionTraceEvent = {
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts,
      event,
      decisionId: decisionId!,
      mode,
      outcome,
      reason,
    };
    copyOptionalId(out as unknown as Record<string, unknown>, "runId", obj.runId);
    copyOptionalId(out as unknown as Record<string, unknown>, "jobId", obj.jobId);
    copyOptionalId(out as unknown as Record<string, unknown>, "issueId", obj.issueId);
    copyOptionalId(out as unknown as Record<string, unknown>, "agentId", obj.agentId);
    const agentName = sanitizeLabel(obj.agentName);
    if (agentName) out.agentName = agentName;
    const provider = sanitizeCode(obj.provider) ?? sanitizeId(obj.provider);
    if (provider) out.provider = provider;
    const endpoint = sanitizeId(obj.endpoint);
    if (endpoint) out.endpoint = endpoint;
    const tier = sanitizeCode(obj.tier);
    if (tier) out.tier = tier;
    const model = sanitizeModel(obj.model);
    if (model) out.model = model;
    const priority = sanitizeCode(obj.priority);
    if (priority) out.priority = priority;
    const workType = sanitizeCode(obj.workType);
    if (workType) out.workType = workType;
    const size = sanitizeCode(obj.size);
    if (size) out.size = size;
    const sensitivity = sanitizeCode(obj.sensitivity);
    if (sensitivity) out.sensitivity = sensitivity;
    const requiredContextTokens = sanitizeFinite(obj.requiredContextTokens);
    if (requiredContextTokens !== undefined) out.requiredContextTokens = requiredContextTokens;
    const selectedScore = sanitizeFinite(obj.selectedScore);
    if (selectedScore !== undefined) out.selectedScore = selectedScore;
    const steps = sanitizeSteps(obj.steps);
    if (steps) out.steps = steps;
    return out;
  }

  if (event === "seat_lease") {
    const action = sanitizeEnum(obj.action, SEAT_ACTIONS);
    if (!action) return null;
    const out: SeatLeaseTraceEvent = {
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts,
      event,
      action,
    };
    if (decisionId) out.decisionId = decisionId;
    copyOptionalId(out as unknown as Record<string, unknown>, "runId", obj.runId);
    copyOptionalId(out as unknown as Record<string, unknown>, "jobId", obj.jobId);
    copyOptionalId(out as unknown as Record<string, unknown>, "issueId", obj.issueId);
    copyOptionalId(out as unknown as Record<string, unknown>, "agentId", obj.agentId);
    const host = sanitizeId(obj.host);
    if (host) out.host = host;
    const seatId = sanitizeId(obj.seatId) ?? (sanitizeFinite(obj.seatId) !== undefined ? String(obj.seatId) : undefined);
    if (seatId && ID_RE.test(seatId)) out.seatId = seatId;
    const tier = sanitizeCode(obj.tier);
    if (tier) out.tier = tier;
    const reason = sanitizeCode(obj.reason);
    if (reason) out.reason = reason;
    return out;
  }

  if (event === "run_outcome") {
    const status = sanitizeEnum(obj.status, RUN_STATUSES);
    if (!status) return null;
    const exitCode = sanitizeFiniteOrNull(obj.exitCode);
    const durationMs = sanitizeFiniteOrNull(obj.durationMs);
    const out: RunOutcomeTraceEvent = {
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts,
      event,
      decisionId: decisionId!,
      status,
      exitCode: exitCode === undefined ? null : exitCode,
      durationMs: durationMs === undefined ? null : durationMs,
    };
    copyOptionalId(out as unknown as Record<string, unknown>, "runId", obj.runId);
    copyOptionalId(out as unknown as Record<string, unknown>, "jobId", obj.jobId);
    copyOptionalId(out as unknown as Record<string, unknown>, "issueId", obj.issueId);
    copyOptionalId(out as unknown as Record<string, unknown>, "agentId", obj.agentId);
    const provider = sanitizeCode(obj.provider) ?? sanitizeId(obj.provider);
    if (provider) out.provider = provider;
    const endpoint = sanitizeId(obj.endpoint);
    if (endpoint) out.endpoint = endpoint;
    const model = sanitizeModel(obj.model);
    if (model) out.model = model;
    const modelFamily = sanitizeCode(obj.modelFamily);
    if (modelFamily) out.modelFamily = modelFamily;
    const errorCode = sanitizeCode(obj.errorCode);
    if (errorCode) out.errorCode = errorCode;
    return out;
  }

  const reason = sanitizeCode(obj.reason);
  if (!reason) return null;
  const out: CompactionEscalationTraceEvent = {
    schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
    ts,
    event: "compaction_escalation",
    decisionId: decisionId!,
    reason,
  };
  copyOptionalId(out as unknown as Record<string, unknown>, "runId", obj.runId);
  copyOptionalId(out as unknown as Record<string, unknown>, "jobId", obj.jobId);
  copyOptionalId(out as unknown as Record<string, unknown>, "issueId", obj.issueId);
  copyOptionalId(out as unknown as Record<string, unknown>, "agentId", obj.agentId);
  const compactionCount = sanitizeFinite(obj.compactionCount);
  if (compactionCount !== undefined) out.compactionCount = compactionCount;
  const windowMs = sanitizeFinite(obj.windowMs);
  if (windowMs !== undefined) out.windowMs = windowMs;
  const fromHost = sanitizeId(obj.fromHost);
  if (fromHost) out.fromHost = fromHost;
  const fromTier = sanitizeCode(obj.fromTier);
  if (fromTier) out.fromTier = fromTier;
  const toHost = sanitizeId(obj.toHost);
  if (toHost) out.toHost = toHost;
  const toTier = sanitizeCode(obj.toTier);
  if (toTier) out.toTier = toTier;
  return out;
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

async function chmodQuiet(targetPath: string, mode: number): Promise<void> {
  try {
    await chmod(targetPath, mode);
  } catch {
    // Best-effort; never throw from trace I/O.
  }
}

async function unlinkQuiet(targetPath: string): Promise<void> {
  try {
    await unlink(targetPath);
  } catch {
    // Missing archives and races are ignored.
  }
}

async function renameQuiet(fromPath: string, toPath: string): Promise<void> {
  try {
    await rename(fromPath, toPath);
    await chmodQuiet(toPath, FLOW_TRACE_FILE_MODE);
  } catch {
    // Rotation races must not affect routing.
  }
}

async function rotateIfNeeded(filePath: string, maxBytes: number, maxArchives: number): Promise<void> {
  let size = 0;
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    size = st.size;
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return;
    return;
  }
  if (size < maxBytes) return;

  const archives = Math.max(1, Math.floor(maxArchives));
  await unlinkQuiet(`${filePath}.${archives}`);
  for (let index = archives - 1; index >= 1; index -= 1) {
    await renameQuiet(`${filePath}.${index}`, `${filePath}.${index + 1}`);
  }
  await renameQuiet(filePath, `${filePath}.1`);
}

async function appendLine(filePath: string, line: string, maxBytes: number, maxArchives: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: FLOW_TRACE_DIR_MODE });
  await rotateIfNeeded(filePath, maxBytes, maxArchives);
  const handle = await open(
    filePath,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    FLOW_TRACE_FILE_MODE,
  );
  try {
    const st = await handle.stat();
    if (!st.isFile()) return;
    await handle.chmod(FLOW_TRACE_FILE_MODE);
    await handle.writeFile(line, "utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
  await chmodQuiet(filePath, FLOW_TRACE_FILE_MODE);
}

function enqueueWrite(task: () => Promise<void>): void {
  writeChain = writeChain.then(task).catch(() => undefined);
}

/**
 * Best-effort, non-blocking append. Never throws and never returns a rejecting
 * promise to callers.
 */
export function appendFlowTraceEvent(raw: unknown, options: FlowTraceWriterOptions = {}): void {
  try {
    const sanitized = sanitizeFlowTraceEvent(raw);
    if (!sanitized) return;
    const filePath = resolveFlowTracePath(options);
    const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
      ? Math.floor(Number(options.maxBytes))
      : DEFAULT_FLOW_TRACE_MAX_BYTES;
    const maxArchives = Number.isFinite(Number(options.maxArchives)) && Number(options.maxArchives) > 0
      ? Math.floor(Number(options.maxArchives))
      : DEFAULT_FLOW_TRACE_MAX_ARCHIVES;
    const line = `${JSON.stringify(sanitized)}\n`;
    enqueueWrite(() => appendLine(filePath, line, maxBytes, maxArchives));
  } catch {
    // Serialization or option errors must never affect routing.
  }
}

export async function flushFlowTraceWrites(): Promise<void> {
  try {
    await writeChain;
  } catch {
    // Absorbed.
  }
}

export function emitRouteDecisionTrace(
  event: Omit<RouteDecisionTraceEvent, "schemaVersion" | "ts" | "event"> & { ts?: string },
  options?: FlowTraceWriterOptions,
): void {
  appendFlowTraceEvent(
    {
      ...event,
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts: event.ts ?? new Date().toISOString(),
      event: "route_decision",
    },
    options,
  );
}

export function emitSeatLeaseTrace(
  event: Omit<SeatLeaseTraceEvent, "schemaVersion" | "ts" | "event"> & { ts?: string },
  options?: FlowTraceWriterOptions,
): void {
  appendFlowTraceEvent(
    {
      ...event,
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts: event.ts ?? new Date().toISOString(),
      event: "seat_lease",
    },
    options,
  );
}

export function emitRunOutcomeTrace(
  event: Omit<RunOutcomeTraceEvent, "schemaVersion" | "ts" | "event"> & { ts?: string },
  options?: FlowTraceWriterOptions,
): void {
  appendFlowTraceEvent(
    {
      ...event,
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts: event.ts ?? new Date().toISOString(),
      event: "run_outcome",
    },
    options,
  );
}

export function emitCompactionEscalationTrace(
  event: Omit<CompactionEscalationTraceEvent, "schemaVersion" | "ts" | "event"> & { ts?: string },
  options?: FlowTraceWriterOptions,
): void {
  appendFlowTraceEvent(
    {
      ...event,
      schemaVersion: FLOW_TRACE_SCHEMA_VERSION,
      ts: event.ts ?? new Date().toISOString(),
      event: "compaction_escalation",
    },
    options,
  );
}

export function buildProviderEvalSteps(
  evaluations: ProviderEvaluation[],
  hosts: Array<{ id: string; openSeats?: number; tokPerSec?: number | null }> = [],
): FlowTraceStep[] {
  const localHost = hosts[0];
  return evaluations.map((evaluation) => {
    const step: FlowTraceStep = {
      gate: "provider-mask",
      target: evaluation.id,
      result: evaluation.mask === 1 ? "pass" : "fail",
      reason: evaluation.maskReason,
      score: evaluation.finalScore,
    };
    if (evaluation.kind === "local" && localHost) {
      if (Number.isFinite(Number(localHost.openSeats))) step.freeSeats = Number(localHost.openSeats);
      if (Number.isFinite(Number(localHost.tokPerSec))) step.tokPerSec = Number(localHost.tokPerSec);
    }
    return step;
  });
}
