/**
 * Fail-fast circuit breaker helpers:
 * - empty_success: tags exit-0 issue runs that made no progress.
 * - max_turns_exhausted: tags runs that ended with stopReason="MaxTurns".
 * - bounded retries: caps consecutive failures per (issueId, errorCode) using
 *   mode-0600, O_NOFOLLOW state files owned by the current user.
 * - unblockDescriptor-aware blocking: blocks non-in_review, non-pending-stage
 *   issues with a valid owner unblockDescriptor before posting a [lead-alert]
 *   comment (no /interactions POST).
 */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const EMPTY_SUCCESS_ERROR_CODE = "empty_success";
export const MAX_TURNS_ERROR_CODE = "max_turns_exhausted";
export const MAX_TURNS_STDERR_LINE = "Error: max turns reached";
export const DEFAULT_MAX_AUTOMATIC_RETRIES = 2;
export const DEFAULT_MAX_CARD_AUTOMATIC_RETRIES = 4;
export const DEFAULT_BREAKER_EPOCH_AT = "2026-12-29T05:35:00.000Z";
export const BREAKER_LATCHED_STOP_REASON = "breaker_latched";
export const BLOCKED_NOOP_STOP_REASON = "blocked_noop";
export const BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE = "breaker_history_unavailable";
export const TRACKED_BREAKER_ERROR_CODES = new Set<string>([
  EMPTY_SUCCESS_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  "context_thrash",
  "loop_detected",
  "local_only_context_overflow",
]);
export const DEFAULT_RETRY_STATE_PATH = path.join(
  os.homedir(),
  ".paperclip",
  "wrapper-state",
  "circuit-breaker-retries",
);
const CONTEXT_OVERFLOW_ERROR_CODE = "context_thrash";
const CONTEXT_OVERFLOW_RE = /exceed_context_size_error|exceeds the available context size/i;
const PAPERCLIP_FETCH_TIMEOUT_MS = 15000;

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}>;

export interface IssueProgressSnapshot {
  status: string | null;
  executionStateStatus: string | null;
  commentIds: string[];
  documents: Record<string, string>;
  interactionIds: string[];
  stageStamp: string;
}

export interface RetryCapResult {
  count: number;
  tripped: boolean;
  agentCount?: number;
  cardCount?: number;
  cardTripped?: boolean;
}

export interface IssueLatchEntry {
  latched: boolean;
  agentId?: string | null;
  errorCode: string;
  count: number;
  reason?: string;
  trippedAt: string;
}

export interface IssueRetrySummary {
  cardFailures: number;
  agentFailures: number;
  latched: boolean;
}

export interface ServerIssueRunRecord {
  runId?: string;
  id?: string;
  agentId?: string | null;
  contextIssueId?: string | null;
  status?: string | null;
  errorCode?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  invocationSource?: string | null;
  taskRetryRequestId?: string | null;
  resultJson?: {
    stopReason?: string | null;
    finalResponseRecorded?: boolean;
    breakerLatched?: boolean;
    [key: string]: unknown;
  } | null;
  retriedBy?: {
    kind?: string | null;
    [key: string]: unknown;
  } | null;
}

export interface ServerIssueActivityRecord {
  id?: string;
  actorType?: string | null;
  actorId?: string | null;
  action?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  createdAt?: string | null;
  details?: Record<string, unknown> | null;
}

export interface ServerBreakerState {
  latched: boolean;
  latchErrorCode: string | null;
  latchCount: number;
  cardCount: number;
  agentCounts: Record<string, number>;
}

export interface BlockIssueResult {
  blocked: boolean;
  patchStatus: number | null;
  patchError: string | null;
  preservedInReview?: boolean;
  preservedPendingStage?: boolean;
  noBlockerCard?: boolean;
  breakerHold?: boolean;
  escalated?: boolean;
  escalation?: Record<string, unknown>;
  latched?: boolean;
  commentPosted?: boolean;
  reason?: string;
  error?: string;
}

interface RetryStateEntry {
  count?: number;
  updatedAt?: string;
  latched?: boolean;
  agentId?: string | null;
  errorCode?: string;
  reason?: string;
  trippedAt?: string;
}

type RetryStateMap = Record<string, RetryStateEntry>;

function buildStageStamp(issue: Record<string, unknown> | null | undefined): string {
  const execPolicy =
    issue?.executionPolicy && typeof issue.executionPolicy === "object"
      ? (issue.executionPolicy as Record<string, unknown>)
      : {};
  const stages = Array.isArray(execPolicy.stages) ? execPolicy.stages : [];
  const state =
    issue?.executionState && typeof issue.executionState === "object"
      ? (issue.executionState as Record<string, unknown>)
      : {};
  const stageBits = stages.map((s) => {
    const rec = s && typeof s === "object" ? (s as Record<string, unknown>) : {};
    const decisions = Array.isArray(rec.decisions) ? rec.decisions.length : 0;
    return `${String(rec.status ?? "")}:${decisions}`;
  });
  const approvals = Array.isArray(state.approvals) ? state.approvals.length : 0;
  const decisions = Array.isArray(state.decisions) ? state.decisions.length : 0;
  return `${String(state.status ?? "")}|${String(state.currentStageIndex ?? "")}|${approvals}|${decisions}|${stageBits.join(",")}`;
}

/** Check whether an issue snapshot changed between before and after a run. */
export function hasCardProgress(
  before: IssueProgressSnapshot | null | undefined,
  after: IssueProgressSnapshot | null | undefined,
): boolean | null {
  if (!before || !after) return null;
  if (before.status !== after.status) return true;
  const beforeComments = new Set(Array.isArray(before.commentIds) ? before.commentIds : []);
  const afterComments = Array.isArray(after.commentIds) ? after.commentIds : [];
  if (afterComments.some((id) => !beforeComments.has(id))) return true;
  const beforeDocs = before.documents && typeof before.documents === "object" ? before.documents : {};
  const afterDocs = after.documents && typeof after.documents === "object" ? after.documents : {};
  for (const [key, stamp] of Object.entries(afterDocs)) {
    if (beforeDocs[key] !== stamp) return true;
  }
  const beforeInteractions = new Set(Array.isArray(before.interactionIds) ? before.interactionIds : []);
  const afterInteractions = Array.isArray(after.interactionIds) ? after.interactionIds : [];
  if (afterInteractions.some((id) => !beforeInteractions.has(id))) return true;
  if (before.stageStamp && after.stageStamp && before.stageStamp !== after.stageStamp) return true;
  return false;
}

/** Detect an exit-0 run that made no issue progress. */
export function detectEmptySuccess(input: {
  result: { exitCode?: number | null; timedOut?: boolean; signal?: string | null; errorCode?: string | null } | null;
  issueId?: string | null;
  beforeSnapshot?: IssueProgressSnapshot | null;
  afterSnapshot?: IssueProgressSnapshot | null;
  streamCardProgress?: boolean;
  landedCommit?: boolean;
}): { errorCode: typeof EMPTY_SUCCESS_ERROR_CODE; reason: "no_card_progress" | "no_card_progress_in_stream" } | null {
  const { result, issueId, beforeSnapshot, afterSnapshot, streamCardProgress, landedCommit } = input;
  if (!issueId || !result || typeof result !== "object") return null;
  if (result.exitCode !== 0 || result.timedOut || result.signal || result.errorCode) return null;
  const beforeStatus = String(beforeSnapshot?.status || "").toLowerCase();
  if (beforeStatus === "blocked" || beforeStatus === "waiting") return null;
  if (landedCommit === true) return null;
  const apiProgress = hasCardProgress(beforeSnapshot, afterSnapshot);
  if (apiProgress === true) return null;
  if (apiProgress === false) {
    return {
      errorCode: EMPTY_SUCCESS_ERROR_CODE,
      reason: "no_card_progress",
    };
  }
  if (streamCardProgress === true) return null;
  return {
    errorCode: EMPTY_SUCCESS_ERROR_CODE,
    reason: "no_card_progress_in_stream",
  };
}

/** Last non-empty line of text. Trailing CR is stripped from each line. */
export function lastNonEmptyLine(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/\r+$/, "");
    if (line.trim() !== "") return line;
  }
  return null;
}

/** True when stdout JSONL contains a `{"type":"max_turns_reached"}` event. */
export function hasMaxTurnsReachedEvent(stdout: unknown): boolean {
  if (typeof stdout !== "string" || stdout.length === 0) return false;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes("max_turns_reached")) continue;
    try {
      const ev = JSON.parse(trimmed) as { type?: unknown } | null;
      if (ev && typeof ev === "object" && ev.type === "max_turns_reached") return true;
    } catch {
      // ignore malformed lines
    }
  }
  return false;
}

/**
 * Tag a Grok CLI turn-cap failure with errorCode="max_turns_exhausted" so bounded
 * max-turn continuation and retry-cap blocking apply.
 *
 * Matches real Grok CLI 1.0.41 turn-cap exits: exitCode === 1, not timed out,
 * no signal, no existing errorCode, and either the last non-empty stderr line
 * equals MAX_TURNS_STDERR_LINE or stdout emitted `{"type":"max_turns_reached"}`.
 * Preserves exitCode, errorMessage, resultJson, usage, and session fields.
 */
export function markMaxTurnsExhausted<
  T extends {
    exitCode?: number | null;
    timedOut?: boolean;
    signal?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    resultJson?: Record<string, unknown> | null;
  },
>(
  result: T,
  options?: { stdout?: string; sawMaxTurnsReachedEvent?: boolean },
): T {
  if (!result || typeof result !== "object") return result;
  if (result.exitCode !== 1 || result.timedOut || result.signal) return result;
  if (result.errorCode) return result;
  const stderr =
    result.resultJson && typeof result.resultJson === "object"
      ? result.resultJson.stderr
      : undefined;
  const matchedStderr = lastNonEmptyLine(stderr) === MAX_TURNS_STDERR_LINE;
  const matchedStdout =
    options?.sawMaxTurnsReachedEvent === true || hasMaxTurnsReachedEvent(options?.stdout);
  if (!matchedStderr && !matchedStdout) return result;
  return { ...result, errorCode: MAX_TURNS_ERROR_CODE };
}

/** True when provider/CLI output indicates the request exceeded the endpoint context window. */
export function isContextOverflowError(text: unknown): boolean {
  return typeof text === "string" && CONTEXT_OVERFLOW_RE.test(text);
}

/**
 * Tag a context-window overflow failure with errorCode="context_thrash" so it
 * participates in bounded circuit-breaker retries instead of falling through
 * as a generic adapter failure.
 */
export function markContextOverflow<
  T extends {
    exitCode?: number | null;
    timedOut?: boolean;
    signal?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    resultJson?: Record<string, unknown> | null;
  },
>(
  result: T,
  options?: { stdout?: string; stderr?: string },
): T {
  if (!result || typeof result !== "object") return result;
  if (result.timedOut || result.signal) return result;
  if (result.errorCode && result.errorCode !== "adapter_failed") return result;
  const failed =
    (typeof result.exitCode === "number" && result.exitCode !== 0) ||
    result.errorCode === "adapter_failed";
  if (!failed) return result;
  const stderr =
    options?.stderr ??
    (result.resultJson && typeof result.resultJson === "object"
      ? (result.resultJson.stderr as string | undefined)
      : undefined);
  const matched =
    isContextOverflowError(result.errorMessage) ||
    isContextOverflowError(stderr) ||
    isContextOverflowError(options?.stdout);
  if (!matched) return result;
  return { ...result, errorCode: CONTEXT_OVERFLOW_ERROR_CODE };
}

/** Snapshot issue status, comment IDs, document revisions, and stage stamp from Paperclip API. */
export async function fetchIssueProgressSnapshot(input: {
  apiBaseUrl: string;
  authToken: string;
  issueId: string;
  fetchImpl?: FetchLike;
}): Promise<IssueProgressSnapshot | null> {
  const { apiBaseUrl, authToken, issueId } = input;
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (!apiBaseUrl || !authToken || !issueId || typeof fetchImpl !== "function") return null;
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${authToken}` };
  try {
    const [issueRes, commentsRes, docsRes, interactionsRes] = await Promise.all([
      fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}`, {
        headers,
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      }),
      fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/comments`, {
        headers,
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      }),
      fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/documents`, {
        headers,
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      }),
      fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/interactions`, {
        headers,
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      }).catch((): { ok: boolean; json?: () => Promise<unknown> } => ({ ok: false })),
    ]);
    if (!issueRes?.ok || typeof issueRes.json !== "function") return null;
    const issue = (await issueRes.json()) as Record<string, unknown>;
    const commentsRaw = commentsRes?.ok && typeof commentsRes.json === "function" ? await commentsRes.json() : [];
    const docsRaw = docsRes?.ok && typeof docsRes.json === "function" ? await docsRes.json() : [];
    const interactionsRaw =
      interactionsRes?.ok && typeof interactionsRes.json === "function" ? await interactionsRes.json() : [];

    const commentsList = Array.isArray(commentsRaw)
      ? commentsRaw
      : ((commentsRaw as { comments?: unknown[] } | null)?.comments ?? []);
    const docsList = Array.isArray(docsRaw)
      ? docsRaw
      : ((docsRaw as { documents?: unknown[] } | null)?.documents ?? []);
    const interactionsList = Array.isArray(interactionsRaw)
      ? interactionsRaw
      : ((interactionsRaw as { interactions?: unknown[] } | null)?.interactions ?? []);

    const documents: Record<string, string> = {};
    for (const d of docsList) {
      if (!d || typeof d !== "object") continue;
      const doc = d as Record<string, unknown>;
      const k = typeof doc.key === "string" ? doc.key : typeof doc.id === "string" ? doc.id : "";
      if (!k) continue;
      documents[k] = `${String(doc.latestRevisionNumber ?? 0)}:${String(doc.updatedAt ?? "")}`;
    }

    const execState =
      issue?.executionState && typeof issue.executionState === "object"
        ? (issue.executionState as Record<string, unknown>)
        : null;

    return {
      status: typeof issue?.status === "string" ? issue.status : null,
      executionStateStatus: typeof execState?.status === "string" ? execState.status : null,
      commentIds: commentsList
        .map((c) => (c && typeof c === "object" ? (c as { id?: unknown }).id : null))
        .filter((id): id is string => typeof id === "string" && id.length > 0),
      documents,
      interactionIds: interactionsList
        .map((i) => (i && typeof i === "object" ? (i as { id?: unknown }).id : null))
        .filter((id): id is string => typeof id === "string" && id.length > 0),
      stageStamp: buildStageStamp(issue),
    };
  } catch {
    return null;
  }
}

function resolveIssueStateFile(statePath: string, issueId: string): string {
  if (statePath.endsWith(".json")) return statePath;
  const safeId = String(issueId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(statePath, `${safeId}.json`);
}

function readRetryState(filePath: string): RetryStateMap {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return {};
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return {};
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return {};
    if ((st.mode & 0o077) !== 0) return {};
    const parsed = JSON.parse(readFileSync(fd, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as RetryStateMap)
      : {};
  } catch {
    return {};
  } finally {
    closeSync(fd);
  }
}

function writeRetryState(filePath: string, state: RetryStateMap): boolean {
  const dir = path.dirname(filePath);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  let fd: number | null = null;
  try {
    const dirExisted = existsSync(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!dirExisted) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // best-effort permission hardening on newly created dirs
      }
    }
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(fd, JSON.stringify(state, null, 2), "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmp, filePath);
    return true;
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    return false;
  }
}

function latchStateKey(issueId: string): string {
  return `latch::${issueId}`;
}

function parseIssueLatch(state: RetryStateMap, issueId: string): IssueLatchEntry | null {
  const entry = state[latchStateKey(issueId)];
  if (!entry || entry.latched !== true) return null;
  return {
    latched: true,
    agentId: entry.agentId ?? null,
    errorCode: typeof entry.errorCode === "string" ? entry.errorCode : "unknown",
    count: typeof entry.count === "number" ? entry.count : 0,
    ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
    trippedAt: typeof entry.trippedAt === "string" ? entry.trippedAt : "",
  };
}

/** Read persistent breaker latch state for an issue. */
export function isIssueLatched(input: { statePath: string; issueId: string }): IssueLatchEntry | null {
  const { statePath, issueId } = input;
  if (!statePath || !issueId) return null;
  const state = readRetryState(resolveIssueStateFile(statePath, issueId));
  return parseIssueLatch(state, issueId);
}

/** Latch an issue so automatic wakes exit 0 before spawning grok until a board session clears it. */
export function latchIssueCircuitBreaker(input: {
  statePath: string;
  issueId: string;
  agentId?: string | null;
  errorCode: string;
  count: number;
  reason?: string;
}): IssueLatchEntry | null {
  const { statePath, issueId, agentId = null, errorCode, count, reason } = input;
  if (!statePath || !issueId) return null;
  const filePath = resolveIssueStateFile(statePath, issueId);
  const state = readRetryState(filePath);
  const entry: IssueLatchEntry = {
    latched: true,
    agentId,
    errorCode,
    count,
    ...(reason ? { reason } : {}),
    trippedAt: new Date().toISOString(),
  };
  state[latchStateKey(issueId)] = entry;
  if (!writeRetryState(filePath, state)) {
    return null;
  }
  return entry;
}

/** Clear an active breaker latch (and optionally counters). Fails closed unless given a release credential. */
export function clearIssueLatch(input: {
  statePath: string;
  issueId: string;
  taskRetryRequestId?: string | null;
  actorType?: string | null;
  actorSource?: string | null;
  resetCounters?: boolean;
}): { cleared: boolean; rejected?: boolean } {
  const { statePath, issueId, taskRetryRequestId, actorType, actorSource, resetCounters = true } = input;
  if (!statePath || !issueId) return { cleared: false };
  const hasRetryRequest = typeof taskRetryRequestId === "string" && taskRetryRequestId.trim().length > 0;
  const isHumanUser = actorType === "user";
  const isBoardSession = actorType === "board" && actorSource === "session";
  if (!hasRetryRequest && !isHumanUser && !isBoardSession) {
    return { cleared: false, rejected: true };
  }
  const filePath = resolveIssueStateFile(statePath, issueId);
  const state = readRetryState(filePath);
  let changed = false;
  if (latchStateKey(issueId) in state) {
    delete state[latchStateKey(issueId)];
    changed = true;
  }
  if (resetCounters) {
    const prefix = `${issueId}::`;
    for (const key of Object.keys(state)) {
      if (key.startsWith(prefix)) {
        delete state[key];
        changed = true;
      }
    }
  }
  if (changed) writeRetryState(filePath, state);
  return { cleared: changed };
}

/** Fetch immutable issue run history from Paperclip server (`GET /api/issues/:id/runs`). */
export async function fetchIssueRunsSnapshot(input: {
  apiBaseUrl: string;
  authToken: string;
  issueId: string;
  fetchImpl?: FetchLike;
}): Promise<ServerIssueRunRecord[] | null> {
  const { apiBaseUrl, authToken, issueId } = input;
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (!apiBaseUrl || !authToken || !issueId || typeof fetchImpl !== "function") return null;
  const base = apiBaseUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/runs`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
    });
    if (!res?.ok || typeof res.json !== "function") return null;
    const raw = (await res.json()) as unknown;
    return Array.isArray(raw) ? (raw as ServerIssueRunRecord[]) : null;
  } catch {
    return null;
  }
}

/** Fetch immutable issue activity history (`GET /api/issues/:id/activity?view=recent`). */
export async function fetchIssueActivitySnapshot(input: {
  apiBaseUrl: string;
  authToken: string;
  issueId: string;
  fetchImpl?: FetchLike;
}): Promise<ServerIssueActivityRecord[] | null> {
  const { apiBaseUrl, authToken, issueId } = input;
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (!apiBaseUrl || !authToken || !issueId || typeof fetchImpl !== "function") return null;
  const base = apiBaseUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/activity?view=recent`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
    });
    if (!res?.ok || typeof res.json !== "function") return null;
    const raw = (await res.json()) as unknown;
    return Array.isArray(raw) ? (raw as ServerIssueActivityRecord[]) : null;
  } catch {
    return null;
  }
}

function runSortTimestamp(run: ServerIssueRunRecord): number {
  const raw = run.finishedAt || run.startedAt || run.createdAt || "";
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

function isTerminalRunStatus(status: unknown): boolean {
  const s = String(status || "").toLowerCase();
  return s === "succeeded" || s === "failed" || s === "cancelled" || s === "timed_out";
}

function isHumanUiReleaseActivity(act: ServerIssueActivityRecord, issueId?: string | null): boolean {
  if (!act || typeof act !== "object") return false;
  if (act.actorType !== "user") return false;
  if (issueId && typeof act.entityId === "string" && act.entityId !== issueId) return false;
  if (act.action === "issue.comment_added") return true;
  if (act.action === "issue.updated") {
    const details = act.details && typeof act.details === "object" ? act.details : null;
    const changes =
      details?.changes && typeof details.changes === "object"
        ? (details.changes as Record<string, unknown>)
        : null;
    return Boolean(
      changes?.status !== undefined ||
        changes?.assigneeAgentId !== undefined ||
        details?.reopened === true ||
        details?.resumeIntent === true,
    );
  }
  return false;
}

/**
 * Derive authoritative breaker counts and latch status from Paperclip server run & activity history.
 * Filters strictly by `contextIssueId === issueId` and `breakerEpochAt` so foreign cross-card
 * activity runs and pre-deploy historical runs cannot poison or retroactively latch the card.
 * Uses server-preserved `resultJson.finalResponseRecorded` (`false` on latched skip / blocked no-op)
 * and honors human board UI actions (`retriedBy.kind === "person"` or `actorType === "user"` comment /
 * status / assignee updates) as unforgeable release signals.
 */
export function evaluateIssueBreakerFromRuns(input: {
  runs: ServerIssueRunRecord[];
  activity?: ServerIssueActivityRecord[];
  issueId?: string | null;
  maxAutomaticRetries?: number;
  maxCardAutomaticRetries?: number;
  breakerEpochAt?: string | null;
  excludeRunId?: string | null;
}): ServerBreakerState {
  const maxRetries =
    typeof input.maxAutomaticRetries === "number" && input.maxAutomaticRetries >= 1
      ? Math.floor(input.maxAutomaticRetries)
      : DEFAULT_MAX_AUTOMATIC_RETRIES;
  const maxCardRetries =
    typeof input.maxCardAutomaticRetries === "number" && input.maxCardAutomaticRetries >= 1
      ? Math.floor(input.maxCardAutomaticRetries)
      : Math.max(DEFAULT_MAX_CARD_AUTOMATIC_RETRIES, maxRetries * 2);
  const epochRaw = input.breakerEpochAt === undefined ? DEFAULT_BREAKER_EPOCH_AT : input.breakerEpochAt;
  const epochMs = typeof epochRaw === "string" && epochRaw.trim().length > 0 ? Date.parse(epochRaw) : NaN;
  const hasEpoch = Number.isFinite(epochMs);
  const expectedIssueId = typeof input.issueId === "string" && input.issueId.trim().length > 0 ? input.issueId.trim() : null;

  type TimelineEvent =
    | { kind: "run"; ts: number; sortKey: string; run: ServerIssueRunRecord }
    | { kind: "reset"; ts: number; sortKey: string };

  const events: TimelineEvent[] = [];

  for (const run of Array.isArray(input.runs) ? input.runs : []) {
    if (!run || typeof run !== "object") continue;
    if (expectedIssueId && run.contextIssueId !== expectedIssueId) continue;
    const rid = run.runId ?? run.id ?? null;
    const ts = runSortTimestamp(run);
    if (hasEpoch && ts < epochMs) continue;

    if (input.excludeRunId && rid === input.excludeRunId) {
      if (run.retriedBy?.kind === "person") {
        events.push({ kind: "reset", ts, sortKey: `p:${String(rid ?? "")}` });
      }
      continue;
    }

    if (isTerminalRunStatus(run.status)) {
      events.push({ kind: "run", ts, sortKey: String(rid ?? ""), run });
    } else if (run.retriedBy?.kind === "person") {
      events.push({ kind: "reset", ts, sortKey: `p:${String(rid ?? "")}` });
    }
  }

  for (const act of Array.isArray(input.activity) ? input.activity : []) {
    if (!isHumanUiReleaseActivity(act, expectedIssueId)) continue;
    const ts = Date.parse(String(act.createdAt ?? ""));
    if (!Number.isFinite(ts)) continue;
    if (hasEpoch && ts < epochMs) continue;
    events.push({ kind: "reset", ts, sortKey: `a:${String(act.id ?? "")}` });
  }

  events.sort((a, b) => {
    const diff = a.ts - b.ts;
    if (diff !== 0) return diff;
    const rankA = a.kind === "run" ? 0 : 1;
    const rankB = b.kind === "run" ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    return a.sortKey.localeCompare(b.sortKey);
  });

  const agentCounts: Record<string, number> = {};
  let cardCount = 0;
  let latched = false;
  let latchErrorCode: string | null = null;
  let latchCount = 0;

  const resetAll = () => {
    for (const k of Object.keys(agentCounts)) delete agentCounts[k];
    cardCount = 0;
    latched = false;
    latchErrorCode = null;
    latchCount = 0;
  };

  for (const ev of events) {
    if (ev.kind === "reset") {
      resetAll();
      continue;
    }
    const run = ev.run;
    if (run.retriedBy?.kind === "person") {
      resetAll();
    }

    const agentKey =
      typeof run.agentId === "string" && run.agentId.trim().length > 0 ? run.agentId.trim() : "unknown";
    const errCode = typeof run.errorCode === "string" ? run.errorCode.trim() : "";
    const status = String(run.status || "").toLowerCase();
    const stopReason = typeof run.resultJson?.stopReason === "string" ? run.resultJson.stopReason : "";

    if (errCode && TRACKED_BREAKER_ERROR_CODES.has(errCode)) {
      const nextAgent = (agentCounts[agentKey] ?? 0) + 1;
      agentCounts[agentKey] = nextAgent;
      cardCount += 1;
      if (nextAgent >= maxRetries || cardCount >= maxCardRetries) {
        latched = true;
        latchErrorCode = errCode;
        latchCount = cardCount >= maxCardRetries ? cardCount : nextAgent;
      }
      continue;
    }

    const isSkippedOrNoop =
      run.resultJson?.finalResponseRecorded === false ||
      stopReason === BREAKER_LATCHED_STOP_REASON ||
      stopReason === BLOCKED_NOOP_STOP_REASON ||
      run.resultJson?.breakerLatched === true;

    if (status === "succeeded" && !errCode && !isSkippedOrNoop) {
      const cleared = agentCounts[agentKey] ?? 0;
      if (cleared > 0) {
        delete agentCounts[agentKey];
        cardCount = Math.max(0, cardCount - cleared);
      }
    }
  }

  return {
    latched,
    latchErrorCode,
    latchCount,
    cardCount,
    agentCounts,
  };
}

function isAgentScopedCounterKey(entryKey: string, issuePrefix: string): boolean {
  if (!entryKey.startsWith(issuePrefix)) return false;
  return entryKey.slice(issuePrefix.length).includes("::");
}

/**
 * Increment consecutive failure count for (issueId, agentId, errorCode), prune legacy
 * two-part keys, compute per-agent and per-card totals across error codes, and report
 * if either cap tripped.
 */
export function recordFailureAndCheckRetryCap(input: {
  statePath: string;
  issueId: string;
  errorCode: string;
  agentId?: string | null;
  maxAutomaticRetries?: number;
  maxCardAutomaticRetries?: number;
}): RetryCapResult {
  const { statePath, issueId, errorCode, agentId } = input;
  const maxRetries =
    typeof input.maxAutomaticRetries === "number" && input.maxAutomaticRetries >= 1
      ? Math.floor(input.maxAutomaticRetries)
      : DEFAULT_MAX_AUTOMATIC_RETRIES;
  const hasExplicitCardCap =
    typeof input.maxCardAutomaticRetries === "number" && input.maxCardAutomaticRetries >= 1;
  const maxCardRetries = hasExplicitCardCap
    ? Math.floor(input.maxCardAutomaticRetries!)
    : Math.max(DEFAULT_MAX_CARD_AUTOMATIC_RETRIES, maxRetries * 2);
  if (!statePath || !issueId || !errorCode) {
    return { count: 0, tripped: false };
  }
  const filePath = resolveIssueStateFile(statePath, issueId);
  const state = readRetryState(filePath);
  const issuePrefix = `${issueId}::`;
  for (const existingKey of Object.keys(state)) {
    if (existingKey.startsWith(issuePrefix) && !isAgentScopedCounterKey(existingKey, issuePrefix)) {
      delete state[existingKey];
    }
  }
  const hasAgentScope = typeof agentId === "string" && agentId.trim().length > 0;
  const agentKeyPart = hasAgentScope ? agentId!.trim() : "unknown";
  const key = `${issueId}::${agentKeyPart}::${errorCode}`;
  const prev = typeof state[key]?.count === "number" ? state[key].count : 0;
  const nextEntryCount = prev + 1;
  state[key] = { count: nextEntryCount, updatedAt: new Date().toISOString() };
  writeRetryState(filePath, state);

  let cardCount = 0;
  let agentCount = 0;
  const agentScopedPrefix = hasAgentScope ? `${issueId}::${agentKeyPart}::` : null;
  for (const [entryKey, entryVal] of Object.entries(state)) {
    if (!isAgentScopedCounterKey(entryKey, issuePrefix)) continue;
    const c = typeof entryVal?.count === "number" ? entryVal.count : 0;
    cardCount += c;
    if (agentScopedPrefix && entryKey.startsWith(agentScopedPrefix)) {
      agentCount += c;
    }
  }

  const effectiveCount = agentScopedPrefix ? agentCount : cardCount;
  const agentTripped = effectiveCount >= maxRetries;
  const cardTripped = cardCount >= maxCardRetries;
  if (!hasAgentScope && !hasExplicitCardCap) {
    return { count: effectiveCount, tripped: agentTripped };
  }
  return {
    count: effectiveCount,
    tripped: agentTripped || cardTripped,
    agentCount,
    cardCount,
    cardTripped,
  };
}

/** Clear failure counters for an issue (scoped to agentId when provided) and prune legacy 2-part keys. */
export function resetRetryCounters(input: { statePath: string; issueId: string; agentId?: string | null }): void {
  const { statePath, issueId, agentId } = input;
  if (!statePath || !issueId) return;
  const filePath = resolveIssueStateFile(statePath, issueId);
  const state = readRetryState(filePath);
  const hasAgentScope = typeof agentId === "string" && agentId.trim().length > 0;
  const issuePrefix = `${issueId}::`;
  const prefix = hasAgentScope ? `${issueId}::${agentId!.trim()}::` : issuePrefix;
  let changed = false;
  for (const key of Object.keys(state)) {
    if (key.startsWith(prefix) || (key.startsWith(issuePrefix) && !isAgentScopedCounterKey(key, issuePrefix))) {
      delete state[key];
      changed = true;
    }
  }
  if (changed) writeRetryState(filePath, state);
}

/**
 * Safely read persisted failure counts and latch status for an issue from retryStatePath.
 * Counts only agent-scoped `<issueId>::<agentId>::<errorCode>` entries (ignoring legacy 2-part keys).
 */
export function readIssueRetrySummary(input: {
  statePath: string;
  issueId: string;
  agentId?: string | null;
}): IssueRetrySummary {
  const { statePath, issueId, agentId } = input;
  if (!statePath || !issueId) {
    return { cardFailures: 0, agentFailures: 0, latched: false };
  }
  const state = readRetryState(resolveIssueStateFile(statePath, issueId));
  const issuePrefix = `${issueId}::`;
  const hasAgentScope = typeof agentId === "string" && agentId.trim().length > 0;
  const agentPrefix = hasAgentScope ? `${issueId}::${agentId!.trim()}::` : null;
  let cardFailures = 0;
  let agentFailures = 0;
  for (const [key, entry] of Object.entries(state)) {
    if (!isAgentScopedCounterKey(key, issuePrefix)) continue;
    const count =
      typeof entry?.count === "number" && Number.isFinite(entry.count) && entry.count > 0
        ? Math.floor(entry.count)
        : 0;
    cardFailures += count;
    if (agentPrefix && key.startsWith(agentPrefix)) {
      agentFailures += count;
    }
  }
  return {
    cardFailures,
    agentFailures,
    latched: Boolean(parseIssueLatch(state, issueId)),
  };
}

function issueHasRealBlockerCard(issue: Record<string, unknown> | null | undefined): boolean {
  if (!issue || typeof issue !== "object") return false;
  if (Array.isArray(issue.unresolvedBlockerIssueIds) && issue.unresolvedBlockerIssueIds.length > 0) {
    return true;
  }
  if (typeof issue.unresolvedBlockerCount === "number" && issue.unresolvedBlockerCount > 0) {
    return true;
  }
  if (Array.isArray(issue.blockedBy)) {
    return issue.blockedBy.some((b) => {
      if (!b || typeof b !== "object") return false;
      const st = String((b as { status?: unknown }).status ?? "").toLowerCase();
      return st !== "done" && st !== "cancelled";
    });
  }
  return false;
}

/**
 * Collect the failed run ids the server recounts for breakerEscalation.
 * The server requires every id to belong to this issue, fall in the current cycle, and carry a
 * tracked breaker errorCode (the in-flight calling run excepted). Agent cap: every id is the
 * caller's and there are at least 2 of them. Card cap: at least 4 ids. Prefer the caller's own
 * failures; widen to the whole card only when the caller alone is under the agent cap.
 */
async function collectBreakerFailedRunIds(input: {
  fetchImpl: FetchLike;
  base: string;
  authToken: string;
  issueId: string;
  agentId: string | null;
  runId: string | null;
}): Promise<string[]> {
  const { fetchImpl, base, authToken, issueId, agentId, runId } = input;
  const own: string[] = [];
  const card: string[] = [];
  const runs = await fetchIssueRunsSnapshot({ apiBaseUrl: base, authToken, issueId, fetchImpl }).catch(() => null);
  const epochMs = Date.parse(DEFAULT_BREAKER_EPOCH_AT);
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run !== "object") continue;
    const rid = run.runId ?? run.id ?? null;
    if (!rid || rid === runId) continue;
    if (run.contextIssueId && run.contextIssueId !== issueId) continue;
    const err = typeof run.errorCode === "string" ? run.errorCode.trim() : "";
    if (!err || !TRACKED_BREAKER_ERROR_CODES.has(err)) continue;
    const ts = Date.parse(String(run.startedAt ?? run.createdAt ?? ""));
    if (Number.isFinite(ts) && Number.isFinite(epochMs) && ts < epochMs) continue;
    if (!card.includes(rid)) card.push(rid);
    if (agentId && run.agentId === agentId && !own.includes(rid)) own.push(rid);
  }
  if (runId) {
    own.push(runId);
    card.push(runId);
  }
  if (own.length >= 2) return own;
  if (card.length >= 4) return card;
  return own.length > 0 ? own : card;
}

/**
 * After hitting the retry cap, record the local breaker latch and post a [lead-alert] comment.
 * A card with an open blocker card is set to blocked with an unblockDescriptor, as before.
 * A card without an open blocker (and not a chat conversation) is handed to the failing
 * agent's supervisor through the server's breakerEscalation route (Handbook section 7.2):
 * the server reassigns it, sets blocked, names the supervisor in unblockDescriptor, posts
 * one evidence comment, and wakes the supervisor once. No breakerTrip hold is set.
 */
export async function blockIssueAfterRetryCap(input: {
  apiBaseUrl: string;
  authToken: string;
  issueId: string;
  agentId?: string | null;
  agentName?: string;
  errorCode: string;
  count: number;
  runId?: string | null;
  currentStatus?: string | null;
  executionStateStatus?: string | null;
  statePath?: string;
  hasRealBlocker?: boolean;
  fetchImpl?: FetchLike;
}): Promise<BlockIssueResult> {
  const {
    apiBaseUrl,
    authToken,
    issueId,
    agentId = null,
    agentName,
    errorCode,
    count,
    runId = null,
    currentStatus = null,
    executionStateStatus = null,
    statePath,
    hasRealBlocker,
  } = input;
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  let latched = false;
  if (statePath) {
    latched = Boolean(
      latchIssueCircuitBreaker({
        statePath,
        issueId,
        agentId,
        errorCode,
        count,
        reason: `retry_cap_reached:${errorCode}`,
      }),
    );
  }
  if (!apiBaseUrl || !authToken || !issueId || typeof fetchImpl !== "function") {
    return {
      blocked: false,
      patchStatus: null,
      patchError: null,
      latched,
      reason: "missing_api_credentials",
    };
  }
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${authToken}`,
    "Content-Type": "application/json",
  };
  try {
    let status = currentStatus;
    let execStateStatus = executionStateStatus;
    let hasBlockerCard = hasRealBlocker;
    let isConversation = false;
    if (!status || hasBlockerCard === undefined) {
      const getRes = await fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}`, {
        headers: { Authorization: `Bearer ${authToken}` },
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      });
      if (getRes?.ok && typeof getRes.json === "function") {
        const issue = (await getRes.json()) as Record<string, unknown>;
        status = status ?? (typeof issue?.status === "string" ? issue.status : null);
        const execState =
          issue?.executionState && typeof issue.executionState === "object"
            ? (issue.executionState as Record<string, unknown>)
            : null;
        execStateStatus = execStateStatus ?? (typeof execState?.status === "string" ? execState.status : null);
        if (hasBlockerCard === undefined) {
          hasBlockerCard = issueHasRealBlockerCard(issue);
        }
        isConversation = Boolean(issue?.conversationAgentId);
      }
    }

    const isInReview = String(status || "").toLowerCase() === "in_review";
    const hasPendingStage = String(execStateStatus || "").toLowerCase() === "pending";
    const noBlockerCard = hasBlockerCard !== true;
    // GOO-4457 / Handbook 7.2: a trip outside review on a card without open blockers is
    // escalated by the server to the failing agent's supervisor. A gfBreakerHold (breakerTrip)
    // is not set: it skips every wake on the card, the supervisor's included, and the server
    // refuses breakerEscalation with 409 while a hold is set.
    // Cards with open blockers keep the ordinary payload so closing the blocker still wakes the builder.
    const skipPatch = isInReview || hasPendingStage;
    let blocked = false;
    let breakerHold = false;
    let escalated = false;
    let escalationRecord: Record<string, unknown> | null = null;
    let holdTrace: string | undefined;
    let patchStatus: number | null = null;
    let patchError: string | null = null;
    const escalate = !skipPatch && noBlockerCard && !isConversation;

    const readError = async (res: { json?: () => Promise<unknown>; text?: () => Promise<string> } | null | undefined) => {
      let extracted = "";
      try {
        if (typeof res?.json === "function") {
          const errBody = (await res.json()) as Record<string, unknown> | null;
          extracted =
            typeof errBody?.error === "string"
              ? errBody.error
              : typeof errBody?.message === "string"
                ? errBody.message
                : errBody != null
                  ? JSON.stringify(errBody)
                  : "";
        } else if (typeof res?.text === "function") {
          extracted = await res.text();
        }
      } catch {
        try {
          if (typeof res?.text === "function") extracted = await res.text();
        } catch {
          extracted = "";
        }
      }
      const trimmed = String(extracted || "").trim();
      return trimmed ? trimmed.slice(0, 240) : null;
    };

    if (escalate) {
      const failedRunIds = await collectBreakerFailedRunIds({ fetchImpl, base, authToken, issueId, agentId, runId });
      const patchRes = await fetchImpl(base + "/api/issues/" + encodeURIComponent(issueId), {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          breakerEscalation: {
            errorCode,
            count: Number.isInteger(count) && count >= 1 ? count : 1,
            failedRunIds,
          },
        }),
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      });
      patchStatus = typeof patchRes?.status === "number" ? patchRes.status : null;
      escalated = Boolean(patchRes?.ok);
      blocked = escalated;
      if (escalated) {
        try {
          const okBody = typeof patchRes?.json === "function" ? ((await patchRes.json()) as Record<string, unknown> | null) : null;
          const rec = okBody?.breakerEscalation;
          escalationRecord = rec && typeof rec === "object" ? (rec as Record<string, unknown>) : null;
        } catch {
          escalationRecord = null;
        }
        holdTrace = "breaker_escalated";
      } else {
        // No fallback to blocked: a plain blocked PATCH needs a descriptor the agent may only
        // own itself, which would wake the failing agent again, and breakerTrip is a board-only hold.
        holdTrace = "breaker_escalation_rejected_http_" + String(patchStatus ?? "unknown");
        patchError = await readError(patchRes);
      }
    } else if (!skipPatch) {
      const action =
        ("Circuit breaker tripped for " + (agentName || "agent") + " after " + count + " automatic failures (" + errorCode + "). Wait for lead review and remediation before resuming.").slice(
          0,
          2000,
        );
      const patchPayload: Record<string, unknown> = { status: "blocked" };
      if (agentId) patchPayload.unblockDescriptor = { owner: { agentId }, action };
      if (noBlockerCard && isConversation) holdTrace = "breaker_hold_skipped_conversation";
      const patchRes = await fetchImpl(base + "/api/issues/" + encodeURIComponent(issueId), {
        method: "PATCH",
        headers,
        body: JSON.stringify(patchPayload),
        signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
      });
      patchStatus = typeof patchRes?.status === "number" ? patchRes.status : null;
      blocked = Boolean(patchRes?.ok);
      if (!blocked) patchError = await readError(patchRes);
    }

    const metaParts = [
      `agentId=${agentId ?? "unknown"}`,
      `errorCode=${errorCode}`,
      `count=${count}`,
      `blocked=${blocked}`,
      `latched=${latched}`,
      ...(runId ? [`runId=${runId}`] : []),
    ].join(" ");

    const body = isInReview
      ? `[lead-alert] Circuit breaker tripped for ${agentName || "agent"} (${metaParts}): ${count} automatic failures with errorCode=${errorCode}. Card remains in_review; lead intervention required.`
      : hasPendingStage
        ? `[lead-alert] Circuit breaker tripped for ${agentName || "agent"} (${metaParts}): ${count} automatic failures with errorCode=${errorCode}. Card has an active pending execution stage (status=${status}); skipping PATCH blocked to avoid stage conflict; lead intervention required.`
        : noBlockerCard && isConversation
          ? blocked
            ? "[lead-alert] Circuit breaker tripped for " + (agentName || "agent") + " (" + metaParts + "): " + count + " automatic failures with errorCode=" + errorCode + ". Chat-conversation card set to blocked (unblockDescriptor attached); breaker escalation is not permitted on conversation cards; lead review required."
            : "[lead-alert] Circuit breaker tripped for " + (agentName || "agent") + " (" + metaParts + "): " + count + " automatic failures with errorCode=" + errorCode + ". Attempted to set chat-conversation card to blocked but Paperclip returned HTTP " + (patchStatus ?? "unknown") + (patchError ? " (detail: " + patchError + ")" : "") + "; lead intervention required immediately."
          : noBlockerCard
          ? escalated
            ? ""
            : "[lead-alert] Circuit breaker tripped for " + (agentName || "agent") + " (" + metaParts + "): " + count + " automatic failures with errorCode=" + errorCode + ". Attempted the server breaker escalation to the failing agent's supervisor (no real blocker card) but Paperclip returned HTTP " + (patchStatus ?? "unknown") + (patchError ? " (detail: " + patchError + ")" : "") + "; the card was not blocked or held; automatic wakes are still skipped by the adaptor latch; lead intervention required immediately."
          : blocked
            ? `[lead-alert] Circuit breaker tripped for ${agentName || "agent"} (${metaParts}): ${count} automatic failures with errorCode=${errorCode}. Card set to blocked (unblockDescriptor attached) so it is not re-woken; lead review required.`
            : `[lead-alert] Circuit breaker tripped for ${agentName || "agent"} (${metaParts}): ${count} automatic failures with errorCode=${errorCode}. Attempted to set card to blocked but Paperclip returned HTTP ${patchStatus ?? "unknown"}${patchError ? ` (detail: ${patchError})` : ""}; lead intervention required immediately.`;

    // A successful escalation already posts the server's one evidence comment, and the
    // outgoing run is fenced from further writes on the card (403 issue_breaker_escalated).
    const commentRes = escalated
      ? null
      : await fetchImpl(`${base}/api/issues/${encodeURIComponent(issueId)}/comments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(PAPERCLIP_FETCH_TIMEOUT_MS),
    });

    return {
      blocked,
      patchStatus,
      patchError,
      preservedInReview: isInReview,
      preservedPendingStage: hasPendingStage,
      noBlockerCard,
      latched,
      breakerHold,
      ...(escalate ? { escalated } : {}),
      ...(escalationRecord ? { escalation: escalationRecord } : {}),
      ...(holdTrace ? { reason: holdTrace } : {}),
      commentPosted: Boolean(commentRes?.ok),
    };
  } catch (err) {
    return {
      blocked: false,
      patchStatus: null,
      patchError: null,
      latched,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
