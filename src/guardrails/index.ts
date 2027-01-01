import {
  BLOCKED_NOOP_STOP_REASON,
  BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
  BREAKER_LATCHED_STOP_REASON,
  DEFAULT_BREAKER_EPOCH_AT,
  DEFAULT_MAX_AUTOMATIC_RETRIES,
  DEFAULT_MAX_CARD_AUTOMATIC_RETRIES,
  DEFAULT_RETRY_STATE_PATH,
  EMPTY_SUCCESS_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  MAX_TURNS_STDERR_LINE,
  TRACKED_BREAKER_ERROR_CODES,
  blockIssueAfterRetryCap,
  resolveBreakerMode,
  clearIssueLatch,
  detectEmptySuccess,
  evaluateIssueBreakerFromRuns,
  fetchIssueActivitySnapshot,
  fetchIssueProgressSnapshot,
  fetchIssueRunsSnapshot,
  hasCardProgress,
  hasMaxTurnsReachedEvent,
  isContextOverflowError,
  isIssueLatched,
  lastNonEmptyLine,
  latchIssueCircuitBreaker,
  markContextOverflow,
  markMaxTurnsExhausted,
  readIssueRetrySummary,
  recordFailureAndCheckRetryCap,
  resetRetryCounters,
} from "./circuit-breaker.js";
import type {
  BlockIssueResult,
  FetchLike,
  IssueLatchEntry,
  IssueProgressSnapshot,
  IssueRetrySummary,
  RetryCapResult,
  ServerBreakerState,
  ServerIssueActivityRecord,
  ServerIssueRunRecord,
} from "./circuit-breaker.js";
import {
  CONTEXT_THRASH_ERROR_CODE,
  DEFAULT_COMPACTION_MONITOR_CONFIG,
  createCardProgressTracker,
  createCompactionMonitor,
  isCardProgressToolCall,
  promptTokensFromUsageEvent,
  resolveCompactionMonitorConfig,
} from "./compaction-monitor.js";
import type {
  CardProgressTracker,
  CompactionMonitor,
  CompactionMonitorConfig,
  CompactionMonitorState,
  CompactionTripInfo,
} from "./compaction-monitor.js";
import {
  DEFAULT_STUCK_DETECTOR_CONFIG,
  LOOP_DETECTED_ERROR_CODE,
  createStuckDetector,
  isFailedToolResult,
  normalizeCounterTokens,
  normalizeToolArgs,
  resolveStuckDetectorConfig,
  toolResultText,
} from "./stuck-detector.js";
import type {
  StuckDetector,
  StuckDetectorConfig,
  StuckDetectorState,
  StuckTripInfo,
} from "./stuck-detector.js";
import {
  DEFAULT_TOOL_OUTPUT_HEAD_BYTES,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  DEFAULT_TOOL_OUTPUT_SPILL_ROOT,
  DEFAULT_TOOL_OUTPUT_TAIL_BYTES,
  capToolOutput,
  countLines,
  formatCappedOutput,
  resolveToolOutputCapConfig,
  sanitizeSegment,
  sliceUtf8Head,
  sliceUtf8Tail,
  writeSpillFile,
} from "./tool-output-cap.js";
import type { CappedOutputResult, SpillFileResult, ToolOutputCapConfig } from "./tool-output-cap.js";

export interface GuardrailsAdapterConfig {
  enabled: boolean;
  stuckDetector: StuckDetectorConfig;
  compactionMonitor: CompactionMonitorConfig;
  emptySuccessEnabled: boolean;
  maxAutomaticRetries: number;
  maxCardAutomaticRetries: number;
  breakerEpochAt: string | null;
  retryStatePath?: string;
  blockOnRetryCap: boolean;
  apiBaseUrl?: string;
}

/**
 * Parse opt-in `config.guardrails`. Returns null when absent or not enabled,
 * leaving default execute() behavior unchanged.
 */
export function parseGuardrailsConfig(raw: unknown): GuardrailsAdapterConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== true) return null;

  const hasExplicitRetryPath = obj.retryStatePath !== undefined;
  const retryStatePath = hasExplicitRetryPath
    ? typeof obj.retryStatePath === "string"
      ? obj.retryStatePath.trim()
      : ""
    : DEFAULT_RETRY_STATE_PATH;
  const apiBaseUrl = typeof obj.apiBaseUrl === "string" ? obj.apiBaseUrl.trim() : "";
  const maxAutomaticRetries =
    typeof obj.maxAutomaticRetries === "number" &&
    Number.isFinite(obj.maxAutomaticRetries) &&
    obj.maxAutomaticRetries >= 1
      ? Math.floor(obj.maxAutomaticRetries)
      : DEFAULT_MAX_AUTOMATIC_RETRIES;
  const maxCardAutomaticRetries =
    typeof obj.maxCardAutomaticRetries === "number" &&
    Number.isFinite(obj.maxCardAutomaticRetries) &&
    obj.maxCardAutomaticRetries >= 1
      ? Math.floor(obj.maxCardAutomaticRetries)
      : Math.max(DEFAULT_MAX_CARD_AUTOMATIC_RETRIES, maxAutomaticRetries * 2);

  const breakerEpochAt =
    obj.breakerEpochAt === null
      ? null
      : typeof obj.breakerEpochAt === "string" && obj.breakerEpochAt.trim().length > 0
        ? obj.breakerEpochAt.trim()
        : typeof process.env.PAPERCLIP_BREAKER_EPOCH_AT === "string" &&
            process.env.PAPERCLIP_BREAKER_EPOCH_AT.trim().length > 0
          ? process.env.PAPERCLIP_BREAKER_EPOCH_AT.trim()
          : DEFAULT_BREAKER_EPOCH_AT;

  return {
    enabled: true,
    stuckDetector: resolveStuckDetectorConfig(obj.stuckDetector),
    compactionMonitor: resolveCompactionMonitorConfig(obj.compactionMonitor),
    emptySuccessEnabled: obj.emptySuccessEnabled !== false,
    maxAutomaticRetries,
    maxCardAutomaticRetries,
    breakerEpochAt,
    ...(retryStatePath ? { retryStatePath } : {}),
    blockOnRetryCap: obj.blockOnRetryCap !== false,
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
  };
}

export {
  BLOCKED_NOOP_STOP_REASON,
  BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
  BREAKER_LATCHED_STOP_REASON,
  CONTEXT_THRASH_ERROR_CODE,
  DEFAULT_BREAKER_EPOCH_AT,
  DEFAULT_COMPACTION_MONITOR_CONFIG,
  DEFAULT_MAX_AUTOMATIC_RETRIES,
  DEFAULT_MAX_CARD_AUTOMATIC_RETRIES,
  DEFAULT_RETRY_STATE_PATH,
  DEFAULT_STUCK_DETECTOR_CONFIG,
  DEFAULT_TOOL_OUTPUT_HEAD_BYTES,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  DEFAULT_TOOL_OUTPUT_SPILL_ROOT,
  DEFAULT_TOOL_OUTPUT_TAIL_BYTES,
  EMPTY_SUCCESS_ERROR_CODE,
  LOOP_DETECTED_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  MAX_TURNS_STDERR_LINE,
  TRACKED_BREAKER_ERROR_CODES,
  blockIssueAfterRetryCap,
  resolveBreakerMode,
  capToolOutput,
  clearIssueLatch,
  countLines,
  createCardProgressTracker,
  createCompactionMonitor,
  createStuckDetector,
  detectEmptySuccess,
  evaluateIssueBreakerFromRuns,
  fetchIssueActivitySnapshot,
  fetchIssueProgressSnapshot,
  fetchIssueRunsSnapshot,
  formatCappedOutput,
  hasCardProgress,
  hasMaxTurnsReachedEvent,
  isCardProgressToolCall,
  isContextOverflowError,
  isFailedToolResult,
  isIssueLatched,
  lastNonEmptyLine,
  latchIssueCircuitBreaker,
  markContextOverflow,
  markMaxTurnsExhausted,
  normalizeCounterTokens,
  normalizeToolArgs,
  promptTokensFromUsageEvent,
  readIssueRetrySummary,
  recordFailureAndCheckRetryCap,
  resetRetryCounters,
  resolveCompactionMonitorConfig,
  resolveStuckDetectorConfig,
  resolveToolOutputCapConfig,
  sanitizeSegment,
  sliceUtf8Head,
  sliceUtf8Tail,
  toolResultText,
  writeSpillFile,
};

export type {
  BlockIssueResult,
  CappedOutputResult,
  CardProgressTracker,
  CompactionMonitor,
  CompactionMonitorConfig,
  CompactionMonitorState,
  CompactionTripInfo,
  FetchLike,
  IssueLatchEntry,
  IssueProgressSnapshot,
  IssueRetrySummary,
  RetryCapResult,
  ServerBreakerState,
  ServerIssueActivityRecord,
  ServerIssueRunRecord,
  SpillFileResult,
  StuckDetector,
  StuckDetectorConfig,
  StuckDetectorState,
  StuckTripInfo,
  ToolOutputCapConfig,
};
