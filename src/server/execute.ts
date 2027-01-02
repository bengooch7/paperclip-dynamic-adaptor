import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { withWorkspaceRestore } from "@paperclipai/adapter-utils/workspace-restore-result";
import { cancellableSandboxStartup } from "@paperclipai/adapter-utils/acpx-engine/startup-cancellation";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function readGitHeadSha(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd,
      timeout: 3000,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

async function didLandCommitSince(cwd: string, beforeHeadSha: string | null): Promise<boolean> {
  if (!cwd || !beforeHeadSha) return false;
  const afterHeadSha = await readGitHeadSha(cwd);
  if (!afterHeadSha || afterHeadSha === beforeHeadSha) return false;
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", beforeHeadSha, afterHeadSha], {
      cwd,
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

export const DEFAULT_HIGH_CONTEXT_CLEAR_TOKENS = 48_000;

const X_ULTRA_PROVIDER_ID = "x-ultra";
const APPROVAL_WORD_RE = /\b(?:APPROVED?|PASS(?:ED)?|LGTM|SHIP\s+IT)\b/gi;

export type UnfinishedReason = "truncated" | "timeout" | "turn-cap";

/** Stop reasons the CLI emits when the model's output was cut by the length or output cap. */
const TRUNCATED_STOP_REASONS = new Set(["length", "max_tokens", "max_output_tokens", "max_output_reached"]);
/** Stop reasons the CLI emits when the run hit its turn cap. */
const TURN_CAP_STOP_REASONS = new Set(["maxturns", "max_turns", "max_turns_reached", "turn_cap"]);

/**
 * Handbook v21 §5 (Unfinished runs): the one shared unfinished determination.
 * Keyed only on the adaptor's own emitted end state: the run's timeout flag,
 * the parsed stop reason, and the turn-cap markers (errorCode or the
 * structured max_turns_reached event). It never reads prose and never looks at
 * which model or provider ran. A tool-call timeout that was retried leaves the
 * run's own end state normal, so it is not unfinished.
 */
export function classifyUnfinishedRun(
  result: {
    timedOut?: boolean;
    errorCode?: string | null;
    resultJson?: Record<string, unknown> | null;
  },
  stdout?: string,
): UnfinishedReason | null {
  if (result.timedOut === true) return "timeout";
  const rawStop = result.resultJson && typeof result.resultJson.stopReason === "string"
    ? result.resultJson.stopReason
    : "";
  const stop = rawStop.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    result.errorCode === MAX_TURNS_ERROR_CODE ||
    TURN_CAP_STOP_REASONS.has(stop) ||
    hasMaxTurnsReachedEvent(stdout)
  ) {
    return "turn-cap";
  }
  if (TRUNCATED_STOP_REASONS.has(stop)) return "truncated";
  return null;
}

/** Exact v21 §5 verdict string, with the reason and model filled in. */
export function unfinishedVerdict(reason: UnfinishedReason, model: string): string {
  return "BLOCKED (unfinished: " + reason + "; model: " + model + "; needs verification)";
}

/** Keeps naming the fallback provider and model on x-ultra fallback results (no approval ban). */
function stampFallbackModel(
  result: AdapterExecutionResult,
  resolvedModel: string,
): AdapterExecutionResult {
  const modelName = (typeof result.model === "string" && result.model.trim()) || resolvedModel || "unknown";
  return {
    ...result,
    resultJson: {
      ...(result.resultJson ?? {}),
      fallbackProvider: X_ULTRA_PROVIDER_ID,
      fallbackModel: modelName,
    },
  };
}

/** The end state the run itself produced, captured before guardrails rewrite it. */
function originalEndState(result: AdapterExecutionResult): {
  timedOut?: boolean;
  errorCode?: string | null;
  resultJson?: Record<string, unknown> | null;
} {
  return {
    timedOut: result.timedOut,
    errorCode: result.errorCode ?? null,
    resultJson: result.resultJson ? { ...result.resultJson } : result.resultJson,
  };
}

/** Handbook v21 §5: every run, finished or not, names the model it ran on in its verdict. */
const MODEL_NAMING_NOTE = "Name the model you ran on in your verdict.";

/**
 * After an unfinished run, dismiss the APPROVE reviews that run posted mid-run through
 * gh-review.mjs --dismiss-unfinished-run (paperclip-scripts). Best-effort: logged, never throws.
 */
/** gh-review.mjs used for unfinished-run dismissals: PAPERCLIP_GH_REVIEW_SCRIPT, else the live scripts-current release. */
export function resolveGhReviewScriptPath(): string {
  return process.env.PAPERCLIP_GH_REVIEW_SCRIPT?.trim()
    || "/home/agent/.paperclip/scripts-current/gh-review.mjs";
}

async function dismissUnfinishedRunApprovals(
  runId: string,
  reason: UnfinishedReason,
  model: string,
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>,
): Promise<void> {
  let line: string;
  let failed = false;
  try {
    await execFileAsync(
      process.execPath,
      [resolveGhReviewScriptPath(), "--dismiss-unfinished-run", runId, "--reason", reason, "--model", model || "unknown"],
      { timeout: 30_000 },
    );
    line = `[unfinished-run] dismissed mid-run approvals run=${runId} reason=${reason}\n`;
  } catch (error) {
    failed = true;
    line = `[unfinished-run] dismiss failed run=${runId} reason=${reason}: ${error instanceof Error ? error.message : String(error)}\n`;
  }
  try {
    await onLog(failed ? "stderr" : "stdout", line);
  } catch {
    // Logging must never change the run result.
  }
}

function applyUnfinishedReporting(
  result: AdapterExecutionResult,
  resolvedModel: string,
  stdout?: string,
  endState?: ReturnType<typeof originalEndState>,
): AdapterExecutionResult {
  // Classify from the original end state: guardrails may rewrite stopReason
  // (blocked_noop) or errorCode (loop_detected, context_thrash, empty_success).
  const reason = classifyUnfinishedRun(endState ?? result, stdout);
  if (!reason) return result;
  const modelName = (typeof result.model === "string" && result.model.trim()) || resolvedModel || "unknown";
  const verdict = unfinishedVerdict(reason, modelName);
  const rawSummary = typeof result.summary === "string" ? result.summary.trim() : "";
  const sanitizedBody = rawSummary.replace(APPROVAL_WORD_RE, "[approval-prohibited]");
  const nextSummary = sanitizedBody ? `${verdict} ${sanitizedBody}` : verdict;
  return {
    ...result,
    summary: nextSummary,
    resultJson: {
      ...(result.resultJson ?? {}),
      unfinished: true,
      unfinishedReason: reason,
      countsAsApproval: false,
      approvalProhibited: true,
      unfinishedReportVerdict: verdict,
    },
  };
}

function readTaskRetryRequestId(context: Record<string, unknown>): string | null {
  const raw = context.taskRetryRequestId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function isAuthorizedTaskRetryWake(context: Record<string, unknown>): boolean {
  const wakeReason = typeof context.wakeReason === "string" ? context.wakeReason.trim() : "";
  const triggeredBy = typeof context.triggeredBy === "string"
    ? context.triggeredBy.trim().toLowerCase()
    : "";
  const retryReason = typeof context.retryReason === "string" ? context.retryReason.trim() : "";
  if (triggeredBy === "agent") return false;
  if (retryReason.length > 0) return false;
  return wakeReason === "task_retry" && readTaskRetryRequestId(context) !== null;
}
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  overrideAdapterExecutionTargetRemoteCwd,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCommandForLogs,
  resolveAdapterExecutionTargetTimeoutSec,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  ensureAbsoluteDirectory,
  ensurePathInEnv,
  joinPromptSections,
  materializePaperclipSkillCopy,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  readPaperclipRuntimeSkillEntries,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  resolveLegacyPaperclipDesiredSkillNames,
  refreshPaperclipWorkspaceEnvForExecution,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import { selectPaperclipPromptSections } from "./interaction-wake.js";
import { DEFAULT_GROK_LOCAL_MODEL } from "../index.js";
import {
  BLOCKED_NOOP_STOP_REASON,
  BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
  BREAKER_LATCHED_STOP_REASON,
  CONTEXT_THRASH_ERROR_CODE,
  EMPTY_SUCCESS_ERROR_CODE,
  LOOP_DETECTED_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  hasMaxTurnsReachedEvent,
  TRACKED_BREAKER_ERROR_CODES,
  blockIssueAfterRetryCap,
  resolveBreakerMode,
  clearIssueLatch,
  createCardProgressTracker,
  createCompactionMonitor,
  createStuckDetector,
  detectEmptySuccess,
  evaluateIssueBreakerFromRuns,
  fetchIssueActivitySnapshot,
  fetchIssueProgressSnapshot,
  fetchIssueRunsSnapshot,
  hasCardProgress,
  isContextOverflowError,
  isIssueLatched,
  markContextOverflow,
  markMaxTurnsExhausted,
  parseGuardrailsConfig,
  recordFailureAndCheckRetryCap,
  resetRetryCounters,
} from "../guardrails/index.js";
import type { CompactionTripInfo, IssueProgressSnapshot, StuckTripInfo } from "../guardrails/index.js";
import { parseDynamicRouterConfig, resolveDynamicRoute } from "../router/dispatch.js";
import {
  deriveModelFamily,
  emitCompactionEscalationTrace,
  emitRunOutcomeTrace,
  emitSeatLeaseTrace,
  mapTraceEndpoint,
  mapTraceProvider,
  resolveHostTier,
  type FlowTraceRunStatus,
} from "../router/flow-trace.js";
import {
  abortChildProcess,
  createCompactionEscalationMonitor,
  resolveCompactionEscalationConfig,
  resumeFailedBeforeWork,
} from "../router/compaction-escalation.js";
import {
  LOCAL_ONLY_OVERFLOW_ERROR_CODE,
  bindEscalatedLocalHost,
  isLocalOnlyTask,
  loadEscalationPolicy,
  logEscalationDecision,
  planThrashEscalation,
  releaseHeldSeatLease,
} from "../router/context-escalation.js";
import { resolveInferenceStateDir } from "../router/inference-state.js";
import {
  chunkHasModelOutput,
  classifyLocalAttemptForRouting,
  clearIssueRoutingFailures,
  recordLocalRoutingPenalty,
  resolveLocalHostCooldownSeconds,
  resolveMidRunStallMs,
  resolveSlowFirstTokenMs,
  MidRunStallTracker,
} from "../router/local-routing-penalty.js";
import { readRouterPolicy } from "../router/probes.js";
import { checkSeatDrift } from "../pool-usage/index.js";
import type { ProviderEvaluation } from "../router/types.js";
import { releaseSeatLease, releaseSeatLeaseSync, type SeatLease } from "../router/occupancy.js";
import { createLeaseSignalGuard } from "./lease-signal.js";
import { resolveExecutionBiller, resolveExecutionProvider } from "./execution-provider.js";
import { copyBackGrokAuth } from "./grok-auth-copyback.js";
import { grokHomeHasSession, grokHomeHasUsableAuth, resolveManagedGrokHomeDir, stageGrokHomeForSync } from "./grok-home.js";
import { isGrokUnknownSessionError, parseGrokJsonl } from "./parse.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function hasNonEmptyEnvValue(env: Record<string, string | undefined>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

function renderApiAccessNote(env: Record<string, string>): string {
  if (!hasNonEmptyEnvValue(env, "PAPERCLIP_API_URL") || !hasNonEmptyEnvValue(env, "PAPERCLIP_API_KEY")) return "";
  return [
    "Paperclip API access note:",
    "Use shell commands with curl to make Paperclip API requests when needed.",
    "Include X-Paperclip-Run-Id on mutating requests.",
    "",
    "",
  ].join("\n");
}

type StageCleanup = {
  kind: "file" | "dir";
  path: string;
};

type StagedGrokAssets = {
  cleanup: () => Promise<void>;
  stagedSkillsCount: number;
  stagedInstructionsPath: string | null;
  rulesFilePath: string | null;
};

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

async function stageGrokProjectAssets(input: {
  cwd: string;
  instructionsFilePath: string;
  skillEntries: Array<{ key: string; runtimeName: string; source: string }>;
  desiredSkillNames: string[];
  onLog: AdapterExecutionContext["onLog"];
}): Promise<StagedGrokAssets> {
  const cleanup: StageCleanup[] = [];
  const ensureCleanupDir = (candidate: string) => {
    cleanup.push({ kind: "dir", path: candidate });
  };
  const ensureCleanupFile = (candidate: string) => {
    cleanup.push({ kind: "file", path: candidate });
  };

  let stagedInstructionsPath: string | null = null;
  let rulesFilePath: string | null = null;
  let stagedSkillsCount = 0;

  const instructionsTarget = path.join(input.cwd, "Agents.md");
  if (input.instructionsFilePath) {
    if (!await pathExists(instructionsTarget)) {
      await fs.copyFile(input.instructionsFilePath, instructionsTarget);
      ensureCleanupFile(instructionsTarget);
      stagedInstructionsPath = instructionsTarget;
    } else if (path.resolve(instructionsTarget) !== path.resolve(input.instructionsFilePath)) {
      rulesFilePath = input.instructionsFilePath;
      await input.onLog(
        "stdout",
        `[paperclip] Grok workspace already contains ${instructionsTarget}; using --rules @${input.instructionsFilePath} instead of overwriting it.\n`,
      );
    }
  } else {
    const canonicalAgents = path.join(input.cwd, "AGENTS.md");
    if (!await pathExists(instructionsTarget) && await pathExists(canonicalAgents)) {
      await fs.copyFile(canonicalAgents, instructionsTarget);
      ensureCleanupFile(instructionsTarget);
      stagedInstructionsPath = instructionsTarget;
    }
  }

  const desiredSet = new Set(input.desiredSkillNames);
  const selectedSkills = input.skillEntries.filter((entry) => desiredSet.has(entry.key));
  if (selectedSkills.length > 0) {
    const claudeDir = path.join(input.cwd, ".claude");
    const skillsRoot = path.join(claudeDir, "skills");
    if (!await pathExists(claudeDir)) {
      await fs.mkdir(claudeDir, { recursive: true });
      ensureCleanupDir(claudeDir);
    }
    if (!await pathExists(skillsRoot)) {
      await fs.mkdir(skillsRoot, { recursive: true });
      ensureCleanupDir(skillsRoot);
    }

    for (const skill of selectedSkills) {
      const target = path.join(skillsRoot, skill.runtimeName);
      if (await pathExists(target)) {
        await input.onLog(
          "stdout",
          `[paperclip] Grok skill target already exists at ${target}; leaving it unchanged.\n`,
        );
        continue;
      }
      await materializePaperclipSkillCopy(skill.source, target);
      ensureCleanupDir(target);
      stagedSkillsCount += 1;
    }
  }

  return {
    stagedSkillsCount,
    stagedInstructionsPath,
    rulesFilePath,
    cleanup: async () => {
      for (const entry of [...cleanup].reverse()) {
        if (entry.kind === "file") {
          await fs.rm(entry.path, { force: true }).catch(() => undefined);
          continue;
        }
        await fs.rm(entry.path, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

function resolveBillingType(env: Record<string, string>): "api" | "subscription" {
  return hasNonEmptyEnvValue(env, "XAI_API_KEY") ? "api" : "subscription";
}

interface CapturedRunOutcome {
  decisionId: string;
  runId: string;
  jobId?: string;
  issueId?: string;
  agentId?: string;
  provider?: string;
  endpoint?: string;
  model?: string;
  durationMs: number;
  result: AdapterExecutionResult | null;
}

const capturedRunOutcomes = new Map<string, CapturedRunOutcome>();

function isCancellationFailure(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  return name === "AbortError";
}

function emitSettledFlowRunOutcome(
  ctx: AdapterExecutionContext,
  settled: AdapterExecutionResult | null | undefined,
  thrown?: unknown,
): void {
  const captured = capturedRunOutcomes.get(ctx.runId);
  capturedRunOutcomes.delete(ctx.runId);
  if (!captured) return;
  try {
    const cancelled = settled?.errorCode === "cancelled" || isCancellationFailure(thrown, ctx.signal);
    const result: AdapterExecutionResult = cancelled
      ? {
          exitCode: settled?.exitCode ?? captured.result?.exitCode ?? null,
          signal: settled?.signal ?? captured.result?.signal ?? null,
          timedOut: false,
          ...(captured.result ?? {}),
          ...(settled ?? {}),
          errorCode: "cancelled",
        }
      : (settled ?? captured.result ?? {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorCode: "execute_error",
        });
    const model = captured.model
      || (typeof result.model === "string" && result.model.trim())
      || undefined;
    emitRunOutcomeTrace({
      decisionId: captured.decisionId,
      runId: captured.runId,
      jobId: captured.jobId,
      issueId: captured.issueId,
      agentId: captured.agentId,
      status: mapRunTraceStatus(result),
      provider: captured.provider ?? (typeof result.provider === "string" ? result.provider : undefined),
      endpoint: captured.endpoint,
      model,
      modelFamily: deriveModelFamily(model),
      exitCode: typeof result.exitCode === "number" && Number.isFinite(result.exitCode) ? result.exitCode : null,
      errorCode: shortTraceCode(result.errorCode) ?? (cancelled ? "cancelled" : thrown ? "execute_error" : undefined),
      durationMs: captured.durationMs,
    });
  } catch {
    // Trace emission must never affect execution.
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const target = ctx.executionTarget;
  if (!ctx.signal || !ctx.stopRemoteStartup || target?.kind !== "remote" || target.transport !== "sandbox" || !target.runner) {
    try {
      const result = await executeTurn(ctx);
      emitSettledFlowRunOutcome(ctx, result);
      return result;
    } catch (error) {
      emitSettledFlowRunOutcome(ctx, null, error);
      throw error;
    }
  }

  // Direct remote commands have no host child process to kill. Register before
  // setup and retain ownership until the host verifies this sandbox has stopped.
  await ctx.onCancellationReady?.();
  const cancelled = (result?: AdapterExecutionResult): AdapterExecutionResult => ({
    exitCode: null,
    signal: null,
    timedOut: false,
    ...result,
    errorCode: "cancelled",
    errorMessage: "Grok execution was cancelled",
    resultJson: {
      ...result?.resultJson,
      executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString() },
    },
  });
  if (ctx.signal.aborted) {
    // The host may already have acquired a lease before adapter registration.
    await ctx.stopRemoteStartup();
    return { ...cancelled(), executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };
  }
  // Keep the existing setup boundary armed for the whole direct CLI invocation:
  // unlike ACP adapters, Grok has no turn-level cancellation protocol.
  const cancellation = cancellableSandboxStartup(ctx);
  let result: AdapterExecutionResult | undefined;
  let failure: unknown;
  let failed = false;
  try {
    result = await executeTurn(cancellation.context);
  } catch (error) {
    failure = error;
    failed = true;
  }
  try {
    await cancellation.finish();
  } catch (error) {
    failure = error;
    failed = true;
  }
  if (cancellation.stopAcknowledged()) {
    const cancelledResult = cancelled(result);
    emitSettledFlowRunOutcome(ctx, cancelledResult);
    return cancelledResult;
  }
  if (failed) {
    emitSettledFlowRunOutcome(ctx, result ?? null, failure);
    throw failure;
  }
  emitSettledFlowRunOutcome(ctx, result!);
  return result!;
}

function mapRunTraceStatus(result: {
  exitCode: number | null;
  timedOut?: boolean;
  signal?: string | null;
  errorCode?: string | null;
}): FlowTraceRunStatus {
  if (result.timedOut) return "timeout";
  if (result.errorCode === "cancelled") return "cancelled";
  if ((result.exitCode ?? 0) === 0 && !result.errorCode) return "success";
  return "failure";
}

function shortTraceCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(trimmed) ? trimmed : undefined;
}

function sanitizeRouterErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = raw
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@")
    .trim();
  return redacted.length > 240 ? `${redacted.slice(0, 240)}...` : redacted;
}

async function executeTurn(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  let command = asString(config.command, "grok");
  let model = asString(config.model, DEFAULT_GROK_LOCAL_MODEL).trim();
  // No default permission mode: Grok >= 1.0 enforces `dontAsk` as
  // deny-by-default and it overrides --always-approve, so passing it broke
  // every unattended run (the first tool call died with "User cancelled the
  // execution for tool ..."). --always-approve alone is the unattended policy.
  const permissionMode = asString(config.permissionMode, "").trim();
  let reasoningEffort = asString(config.reasoningEffort, "").trim();
  let maxTurns = asNumber(config.maxTurns, 0);
  await checkSeatDrift({
    config: {
      alwaysApprove: config.alwaysApprove,
      disableWebSearch: config.disableWebSearch,
    },
  });
  const alwaysApprove = asBoolean(config.alwaysApprove, true);
  const disableWebSearch = asBoolean(config.disableWebSearch, true);
  const guardrailsConfig = parseGuardrailsConfig(config.guardrails);
  let dynamicRouteEnvOverrides: Record<string, string> | undefined;
  let dynamicRouteSecretEnvOverrides: Record<string, string> | undefined;
  let localSeatLease: SeatLease | null = null;
  let routedProviderKind: string | null = null;
  let routedProviderId: string | null = null;
  let routedEvaluations: ProviderEvaluation[] = [];
  let flowDecisionId: string | null = null;
  let flowJobId: string | undefined;
  let flowIssueId: string | undefined;
  let flowEndpoint: string | undefined;
  let lastResolvedModel: string | null = null;
  let lastFlowResult: AdapterExecutionResult | null = null;
  let preflightFailureCount = 0;
  let isXUltraFallbackRun = false;
  const flowStartedAt = Date.now();
  const parsedDynamicRouter = parseDynamicRouterConfig(config.dynamicRouter);
  const flowIssueFromContext =
    (typeof context.issueId === "string" && context.issueId.trim()) ||
    (typeof context.taskId === "string" && context.taskId.trim()) ||
    "";
  if (flowIssueFromContext) {
    flowIssueId = flowIssueFromContext;
    flowJobId = flowIssueFromContext;
  } else if (agent.id) {
    flowJobId = agent.id;
  }

  const earlyGuardrailIssueId: string | null = (() => {
    if (typeof context.issueId === "string" && context.issueId.trim().length > 0) {
      return context.issueId.trim();
    }
    if (context.issue && typeof context.issue === "object") {
      const nestedId = (context.issue as { id?: unknown }).id;
      if (typeof nestedId === "string" && nestedId.trim().length > 0) return nestedId.trim();
    }
    if (typeof context.taskId === "string" && context.taskId.trim().length > 0) {
      return context.taskId.trim();
    }
    return null;
  })();

  const earlyGuardrailApiBaseUrl =
    guardrailsConfig?.apiBaseUrl ||
    asString(parseObject(config.env).PAPERCLIP_API_URL, "").trim() ||
    (typeof process.env.PAPERCLIP_API_URL === "string" ? process.env.PAPERCLIP_API_URL.trim() : "") ||
    "";
  const hasEarlyServerCredentials = Boolean(earlyGuardrailApiBaseUrl && authToken);

  if (guardrailsConfig && guardrailsConfig.blockOnRetryCap && earlyGuardrailIssueId) {
    const wakeReasonRaw = typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
    if (isAuthorizedTaskRetryWake(context)) {
      if (!hasEarlyServerCredentials && guardrailsConfig.retryStatePath) {
        const clearRes = clearIssueLatch({
          statePath: guardrailsConfig.retryStatePath,
          issueId: earlyGuardrailIssueId,
          taskRetryRequestId: readTaskRetryRequestId(context),
        });
        if (clearRes.cleared) {
          await onLog(
            "stdout",
            `[guardrails] breaker-latch-cleared issueId=${earlyGuardrailIssueId} wakeReason=${wakeReasonRaw ?? "task_retry"}\n`,
          );
        }
      }
    } else {
      let latchedErrorCode: string | null = null;
      let latchSource: "server_runs" | "local_state" | null = null;

      if (hasEarlyServerCredentials) {
        const serverRuns = await fetchIssueRunsSnapshot({
          apiBaseUrl: earlyGuardrailApiBaseUrl,
          authToken: authToken ?? "",
          issueId: earlyGuardrailIssueId,
        });
        if (serverRuns === null) {
          await onLog(
            "stderr",
            `[guardrails] breaker-history-unavailable source=server_runs issueId=${earlyGuardrailIssueId} wakeReason=${wakeReasonRaw ?? "automatic"}; failing closed without spawning grok\n`,
          );
          return {
            exitCode: 1,
            signal: null,
            timedOut: false,
            errorCode: BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
            errorMessage: `Circuit breaker failed closed for issue ${earlyGuardrailIssueId}: unable to read Paperclip server run history.`,
            summary: `Circuit breaker failed closed for issue ${earlyGuardrailIssueId}: Paperclip run history unavailable.`,
            resultJson: {
              stopReason: BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
              finalResponseRecorded: false,
              breakerHistoryUnavailable: true,
              latchSource: "server_runs",
              wakeReason: wakeReasonRaw,
            },
          };
        }

        let serverState = evaluateIssueBreakerFromRuns({
          runs: serverRuns,
          issueId: earlyGuardrailIssueId,
          maxAutomaticRetries: guardrailsConfig.maxAutomaticRetries,
          maxCardAutomaticRetries: guardrailsConfig.maxCardAutomaticRetries,
          breakerEpochAt: guardrailsConfig.breakerEpochAt,
          excludeRunId: runId,
        });

        if (serverState.latched) {
          const serverActivity = await fetchIssueActivitySnapshot({
            apiBaseUrl: earlyGuardrailApiBaseUrl,
            authToken: authToken ?? "",
            issueId: earlyGuardrailIssueId,
          });
          if (serverActivity === null) {
            await onLog(
              "stderr",
              `[guardrails] breaker-history-unavailable source=server_activity issueId=${earlyGuardrailIssueId} wakeReason=${wakeReasonRaw ?? "automatic"}; failing closed without spawning grok\n`,
            );
            return {
              exitCode: 1,
              signal: null,
              timedOut: false,
              errorCode: BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
              errorMessage: `Circuit breaker failed closed for issue ${earlyGuardrailIssueId}: unable to read Paperclip issue activity.`,
              summary: `Circuit breaker failed closed for issue ${earlyGuardrailIssueId}: Paperclip issue activity unavailable.`,
              resultJson: {
                stopReason: BREAKER_HISTORY_UNAVAILABLE_ERROR_CODE,
                finalResponseRecorded: false,
                breakerHistoryUnavailable: true,
                latchSource: "server_activity",
                wakeReason: wakeReasonRaw,
              },
            };
          }
          serverState = evaluateIssueBreakerFromRuns({
            runs: serverRuns,
            activity: serverActivity,
            issueId: earlyGuardrailIssueId,
            maxAutomaticRetries: guardrailsConfig.maxAutomaticRetries,
            maxCardAutomaticRetries: guardrailsConfig.maxCardAutomaticRetries,
            breakerEpochAt: guardrailsConfig.breakerEpochAt,
            excludeRunId: runId,
          });
        }

        if (serverState.latched) {
          latchedErrorCode = serverState.latchErrorCode ?? "unknown";
          latchSource = "server_runs";
        }
        preflightFailureCount = serverState.cardCount;
      } else if (guardrailsConfig.retryStatePath) {
        const activeLatch = isIssueLatched({
          statePath: guardrailsConfig.retryStatePath,
          issueId: earlyGuardrailIssueId,
        });
        if (activeLatch) {
          latchedErrorCode = activeLatch.errorCode;
          latchSource = "local_state";
        }
      }

      if (latchedErrorCode !== null) {
        await onLog(
          "stderr",
          `[guardrails] breaker-latched source=${latchSource} issueId=${earlyGuardrailIssueId} errorCode=${latchedErrorCode} wakeReason=${wakeReasonRaw ?? "automatic"}; exiting 0 before spawn\n`,
        );
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorCode: null,
          errorMessage: null,
          summary: `Circuit breaker latch active for issue ${earlyGuardrailIssueId} (${latchedErrorCode}); skipped automatic wake without spawning grok.`,
          resultJson: {
            stopReason: BREAKER_LATCHED_STOP_REASON,
            finalResponseRecorded: false,
            breakerLatched: true,
            skippedBeforeSpawn: true,
            latchSource,
            latchErrorCode: latchedErrorCode,
            wakeReason: wakeReasonRaw,
          },
        };
      }
    }
  }

  const captureFlowRunOutcome = (result: AdapterExecutionResult | null, resolvedModel?: string | null) => {
    if (!flowDecisionId) return;
    try {
      const provider = mapTraceProvider(routedProviderId, routedProviderKind)
        ?? (typeof result?.provider === "string" ? result.provider : undefined);
      const resolved = (typeof resolvedModel === "string" && resolvedModel.trim())
        || (typeof result?.model === "string" && result.model.trim())
        || model;
      capturedRunOutcomes.set(runId, {
        decisionId: flowDecisionId,
        runId,
        jobId: flowJobId,
        issueId: flowIssueId,
        agentId: agent.id,
        provider,
        endpoint: flowEndpoint ?? mapTraceEndpoint({ provider, hostId: localSeatLease?.host, providerId: routedProviderId }),
        model: resolved,
        durationMs: Math.max(0, Date.now() - flowStartedAt),
        result,
      });
    } catch {
      // Trace capture must never affect execution.
    }
  };

  if (config.dynamicRouter) {
    const isEnforce = Boolean(
      typeof config.dynamicRouter === "object" &&
        config.dynamicRouter !== null &&
        (config.dynamicRouter as Record<string, unknown>).enforce === true,
    );
    try {
      const routeOutcome = await resolveDynamicRoute({
        config,
        context,
        agentId: agent.id,
        agentName: agent.name,
        runId,
        ...(preflightFailureCount > 0 ? { previousFailures: preflightFailureCount } : {}),
        authToken,
        apiBaseUrl:
          (typeof process.env.PAPERCLIP_API_URL === "string" && process.env.PAPERCLIP_API_URL.trim()) ||
          undefined,
      });
      if (routeOutcome.active) {
        flowDecisionId = routeOutcome.decisionId;
        await onLog("stdout", `${routeOutcome.logLine}\n`);
        if (routeOutcome.decision.kind === "run") {
          routedProviderKind = routeOutcome.decision.providerKind;
          routedProviderId = routeOutcome.decision.providerId;
          routedEvaluations = routeOutcome.decision.evaluations;
          flowEndpoint = mapTraceEndpoint({
            provider: mapTraceProvider(routeOutcome.decision.providerId, routeOutcome.decision.providerKind),
            hostId: routeOutcome.decision.selectedHost?.id,
            providerId: routeOutcome.decision.providerId,
          });
          isXUltraFallbackRun =
            routeOutcome.decision.providerId === X_ULTRA_PROVIDER_ID &&
            (routeOutcome.decision.usedFallback ||
              routeOutcome.decision.profile.previousFailures > 0 ||
              (routeOutcome.decision.profile.routingFailures ?? 0) > 0 ||
              routeOutcome.decision.reason.includes("cloud-fallback"));
        }
        if (routeOutcome.enforce) {
          if (routeOutcome.blocked) {
            const blockedResult: AdapterExecutionResult = {
              exitCode: 1,
              signal: null,
              timedOut: false,
              errorCode: routeOutcome.errorCode,
              errorMessage: routeOutcome.errorMessage,
              resultJson: {
                dynamicRouter: {
                  kind: routeOutcome.decision.kind,
                  reason: routeOutcome.decision.reason,
                  ...(routeOutcome.decision.kind === "wait"
                    ? { cooldownMs: routeOutcome.decision.cooldownMs }
                    : {}),
                },
              },
            };
            captureFlowRunOutcome(blockedResult);
            return blockedResult;
          }
          if (routeOutcome.seatLease) {
            localSeatLease = routeOutcome.seatLease;
            flowEndpoint = routeOutcome.seatLease.host;
          }
          if (routeOutcome.commandOverride) command = routeOutcome.commandOverride;
          if (routeOutcome.modelOverride) model = routeOutcome.modelOverride;
          if (
            routeOutcome.turnBudgetOverride &&
            (routeOutcome.turnBudgetExact || maxTurns <= 0 || routeOutcome.turnBudgetOverride < maxTurns)
          ) {
            maxTurns = routeOutcome.turnBudgetOverride;
          }
          if (routeOutcome.effortOverride && !reasoningEffort) {
            reasoningEffort = routeOutcome.effortOverride;
          }
          dynamicRouteEnvOverrides = routeOutcome.envOverrides;
          dynamicRouteSecretEnvOverrides = routeOutcome.secretEnvOverrides;
        }
      }
    } catch (err) {
      const errMsg = sanitizeRouterErrorMessage(err);
      await onLog("stderr", `[dynamic-router] mode=${isEnforce ? "enforce" : "shadow"} error=${errMsg}\n`);
      if (isEnforce) {
        const errorResult: AdapterExecutionResult = {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorCode: "dynamic_router_error",
          errorMessage: `dynamic router error: ${errMsg}`,
        };
        captureFlowRunOutcome(errorResult);
        return errorResult;
      }
    }
  }

  let stagedAssets: StagedGrokAssets = {
    stagedSkillsCount: 0,
    stagedInstructionsPath: null,
    rulesFilePath: null,
    cleanup: async () => undefined,
  };
  let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
  // Declared here (not inside the try) so the outer `finally` can remove it on
  // every exit path (teardown and setup failure alike), mirroring the Codex
  // adapter's `stagedCodexHomeDir` handling.
  let stagedGrokHomeDir: string | null = null;

  let lastSpawnedPid: number | null = null;
  let lastChildExited = true;

  const abortActiveChildAndWait = async () => {
    if (lastChildExited || lastSpawnedPid == null || lastSpawnedPid <= 1) return;
    await abortChildProcess(lastSpawnedPid, 2_000, {
      exited: () => lastChildExited,
      signalProcessGroup: true,
    });
  };

  const releaseLocalSeat = async () => {
    if (!localSeatLease) return;
    const lease = localSeatLease;
    localSeatLease = null;
    signalGuard.detach();
    await releaseSeatLease({
      host: lease.host,
      seat: lease.seat,
      pid: lease.pid,
      jobId: lease.jobId,
    }).catch(() => undefined);
    if (flowDecisionId) {
      emitSeatLeaseTrace({
        decisionId: flowDecisionId,
        runId,
        jobId: lease.jobId || flowJobId,
        issueId: lease.issueId || flowIssueId,
        agentId: lease.agentId || agent.id,
        action: "release",
        host: lease.host,
        seatId: `${lease.host}/${lease.seat}`,
        tier: resolveHostTier(lease.host),
        reason: "run-complete",
      });
    }
  };
  const releaseLocalSeatSync = () => {
    if (!localSeatLease) return;
    const lease = localSeatLease;
    localSeatLease = null;
    try {
      releaseSeatLeaseSync({
        host: lease.host,
        seat: lease.seat,
        pid: lease.pid,
        jobId: lease.jobId,
      });
    } catch {
      // Best-effort during signal teardown.
    }
    if (flowDecisionId) {
      emitSeatLeaseTrace({
        decisionId: flowDecisionId,
        runId,
        jobId: lease.jobId || flowJobId,
        issueId: lease.issueId || flowIssueId,
        agentId: lease.agentId || agent.id,
        action: "release",
        host: lease.host,
        seatId: `${lease.host}/${lease.seat}`,
        tier: resolveHostTier(lease.host),
        reason: "signal-teardown",
      });
    }
  };
  const signalGuard = createLeaseSignalGuard({
    abortActiveChildAndWait,
    releaseLeaseSync: releaseLocalSeatSync,
  });
  if (localSeatLease) signalGuard.attach();
  const onAbortSignal = () => {
    void abortActiveChildAndWait().finally(() => {
      void releaseLocalSeat();
    });
  };
  if (ctx.signal) {
    if (ctx.signal.aborted) onAbortSignal();
    else ctx.signal.addEventListener("abort", onAbortSignal, { once: true });
  }
  try {
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const grokSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredGrokSkillNames = resolveLegacyPaperclipDesiredSkillNames(config, grokSkillEntries);
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  stagedAssets = await stageGrokProjectAssets({
    cwd,
    instructionsFilePath,
    skillEntries: grokSkillEntries,
    desiredSkillNames: desiredGrokSkillNames,
    onLog,
  });

  const executeTurn = async (): Promise<AdapterExecutionResult> => {
    const envConfig = parseObject(config.env);
    const env: Record<string, string> = {
      ...buildPaperclipEnv(agent, ctx.agentIdentity),
      ...buildRuntimeToolsEnv(ctx.runtimeTools),
    };
    env.PAPERCLIP_RUN_ID = runId;
    const wakeTaskId =
      (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
      (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
      null;
    const wakeReason =
      typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
        ? context.wakeReason.trim()
        : null;
    const wakeCommentId =
      (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
      (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
      null;
    const approvalId =
      typeof context.approvalId === "string" && context.approvalId.trim().length > 0
        ? context.approvalId.trim()
        : null;
    const approvalStatus =
      typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
        ? context.approvalStatus.trim()
        : null;
    const linkedIssueIds = Array.isArray(context.issueIds)
      ? context.issueIds.filter((value: unknown): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
    if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
    if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
    if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
    if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
    if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
    if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
    if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
    refreshPaperclipWorkspaceEnvForExecution({
      env,
      envConfig,
      workspaceCwd: effectiveWorkspaceCwd,
      workspaceSource,
      workspaceId,
      workspaceRepoUrl,
      workspaceRepoRef,
      workspaceHints,
      agentHome,
      executionTargetIsRemote,
      executionCwd: effectiveExecutionCwd,
    });
    if (authToken) {
      env.PAPERCLIP_API_KEY = authToken;
    }
    if (dynamicRouteEnvOverrides) {
      Object.assign(env, dynamicRouteEnvOverrides);
    }
    if (isXUltraFallbackRun) {
      env.PAPERCLIP_FALLBACK_PROVIDER = X_ULTRA_PROVIDER_ID;
      env.PAPERCLIP_FALLBACK_MODEL = model;
    }
    // Held before the remote block below, so the remote lane can stage this
    // same host home into the sandbox without re-resolving it.
    const hostGrokHome = config.managedAiConnection ? asString(env.GROK_HOME, "") : resolveManagedGrokHomeDir(process.env, agent.companyId);
    // Subscription mode (no XAI_API_KEY): pin GROK_HOME to the company-scoped
    // home a completed device login wrote. Do not pin an empty local home —
    // that shadows the host `~/.grok` login and fails with "Not signed in"
    // (#13568). Remote/sandbox runs and managed AI connections still pin so
    // they cannot fall through to the host credential. The API-key path below
    // (`resolveBillingType`) stays unchanged when the key exists.
    // Explicit empty overrides clear inherited API keys in the child process.
    // Use the same precedence here when selecting its credential home.
    const isGrokSubscriptionMode = !hasNonEmptyEnvValue(
      config.managedAiConnection ? env : { ...process.env, ...env },
      "XAI_API_KEY",
    );
    if (isGrokSubscriptionMode) {
      const pinManagedHome =
        executionTargetIsRemote ||
        Boolean(config.managedAiConnection) ||
        (hostGrokHome.length > 0 && await grokHomeHasUsableAuth(hostGrokHome));
      if (pinManagedHome) {
        env.GROK_HOME = hostGrokHome;
      }
    }

    const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const graceSec = asNumber(config.graceSec, 20);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
      detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env,
      timeoutSec,
      graceSec,
      onLog,
    });

    if (executionTargetIsRemote) {
      await onLog(
        "stdout",
        `[paperclip] Syncing Grok workspace to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
      );
      // Stage only the credential file the remote lane needs into a curated
      // temp dir and ship THAT as the `home` asset, the same curated-snapshot
      // approach the Codex adapter uses. Subscription mode only: an API-key
      // run authenticates from the environment variable and needs no home.
      if (isGrokSubscriptionMode) {
        stagedGrokHomeDir = await stageGrokHomeForSync(hostGrokHome, { runId });
      }
      const preparedExecutionTargetRuntime = await prepareAdapterExecutionTargetRuntime({
        runId,
        target: executionTarget,
        adapterKey: "grok",
        workspaceLocalDir: cwd,
        timeoutSec,
        installCommand: ctx.runtimeCommandSpec?.installCommand ?? null,
        detectCommand: ctx.runtimeCommandSpec?.detectCommand ?? command,
        onProgress: (line) => onLog("stdout", line),
        onRuntimeProgress: ctx.onRuntimeProgress,
        assets: stagedGrokHomeDir
          ? [
              {
                key: "home",
                localDir: stagedGrokHomeDir,
                followSymlinks: true,
                // Outbound (sandbox to host) copy-out: at teardown, read the
                // sandbox's `auth.json` and — guarded by the direction-
                // agnostic decision predicate under a directory lock —
                // atomically install it onto the shared host credential when
                // it is a strictly-later same-identity copy. The destination
                // is always the server-derived managed Grok home, never a
                // value read from `env.GROK_HOME`. A copy-out failure never
                // fails the run: `copyBackGrokAuth` logs the errno code and
                // rethrows, and this callback swallows that rejection.
                restore: async ({ assetDir, readFile }) =>
                  void (await copyBackGrokAuth({
                    readSandboxAuth: () => readFile(path.posix.join(assetDir, "auth.json")),
                    hostHomeDir: hostGrokHome,
                    log: (line) => onLog("stdout", `${line}\n`),
                    env: process.env,
                  }).catch(() => undefined)),
              },
            ]
          : undefined,
      });
      restoreRemoteWorkspace = () =>
        preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line));
      effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
      refreshPaperclipWorkspaceEnvForExecution({
        env,
        envConfig,
        workspaceCwd: effectiveWorkspaceCwd,
        workspaceSource,
        workspaceId,
        workspaceRepoUrl,
        workspaceRepoRef,
        workspaceHints,
        agentHome,
        executionTargetIsRemote,
        executionCwd: effectiveExecutionCwd,
      });
      if (dynamicRouteEnvOverrides) {
        Object.assign(env, dynamicRouteEnvOverrides);
      }
      // Set GROK_HOME after the refresh above, so the refresh cannot overwrite
      // it. The fixed fallback path mirrors `prepareAdapterExecutionTargetRuntime`'s
      // own `home` asset layout, in case `assetDirs.home` is absent.
      if (isGrokSubscriptionMode) {
        env.GROK_HOME =
          preparedExecutionTargetRuntime.assetDirs.home ??
          path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "grok", "home");
      }
    }

    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    const effectiveEnv = Object.fromEntries(
      Object.entries({ ...process.env, ...env }).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const runtimeEnv = ensurePathInEnv(effectiveEnv);
    await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv, {
      installCommand: ctx.runtimeCommandSpec?.installCommand ?? null,
      timeoutSec,
    });
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    const loggedEnv = buildInvocationEnvForLogs(env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });
    const billingType = resolveBillingType(effectiveEnv);
    const currentExecutionProvider = () =>
      resolveExecutionProvider({
        providerKind: routedProviderKind,
        providerId: routedProviderId,
        env: {
          ...effectiveEnv,
          ...env,
          ...(dynamicRouteEnvOverrides ?? {}),
          GROK_MODELS_BASE_URL: env.GROK_MODELS_BASE_URL ?? "",
          PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: env.PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT ?? "",
        },
        model,
      });
    const runtimeSessionParams = parseObject(runtime.sessionParams);
    const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
    const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
    const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
    const missingManagedSession = !executionTargetIsRemote && Boolean(config.managedAiConnection) &&
      Boolean(runtimeSessionId) && !await grokHomeHasSession(asString(env.GROK_HOME, ""), runtimeSessionId);
    const canResumeSession =
      runtimeSessionId.length > 0 &&
      !missingManagedSession &&
      (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
      adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
    const sessionId = canResumeSession ? runtimeSessionId : null;
    if (missingManagedSession) {
      await onLog("stdout", "[paperclip] Selected Grok session history is unavailable. Starting a fresh session with the task handoff instead of remote subscription recovery.\n");
    } else if (executionTargetIsRemote && runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] Grok session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
      );
    } else if (runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] Grok session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
      );
    }

    const commandNotes = (() => {
      const notes: string[] = [
        executionTargetIsRemote
          ? "Prompt is passed to Grok via --single in headless mode."
          : "Prompt is passed to Grok via --prompt-file (0600 temp file, removed after the run) in headless mode.",
      ];
      if (alwaysApprove) notes.push("Added --always-approve for unattended execution.");
      if (stagedAssets.stagedInstructionsPath) {
        notes.push(`Staged project instructions at ${stagedAssets.stagedInstructionsPath} for native Grok discovery.`);
      }
      if (stagedAssets.rulesFilePath) {
        notes.push(`Applied fallback instructions via --rules @${stagedAssets.rulesFilePath}.`);
      }
      if (stagedAssets.stagedSkillsCount > 0) {
        notes.push(`Staged ${stagedAssets.stagedSkillsCount} Paperclip skill(s) into .claude/skills for native Grok discovery.`);
      }
      return notes;
    })();

    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    const paperclipEnvNote = renderPaperclipEnvNote(env);
    const apiAccessNote = renderApiAccessNote(env);

    const buildArgs = (resumeSessionId: string | null, prompt: string, promptFilePath: string | null = null) => {
      const args = ["--cwd", effectiveExecutionCwd, "--output-format", "streaming-json"];
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      if (model && model !== DEFAULT_GROK_LOCAL_MODEL) args.push("--model", model);
      if (reasoningEffort) args.push("--reasoning-effort", reasoningEffort);
      if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
      if (permissionMode) args.push("--permission-mode", permissionMode);
      if (alwaysApprove) args.push("--always-approve");
      if (disableWebSearch) args.push("--disable-web-search");
      if (stagedAssets.rulesFilePath) args.push("--rules", `@${stagedAssets.rulesFilePath}`);
      const extraArgs = (() => {
        const fromExtraArgs = asStringArray(config.extraArgs);
        if (fromExtraArgs.length > 0) return fromExtraArgs;
        return asStringArray(config.args);
      })();
      if (extraArgs.length > 0) args.push(...extraArgs);
      if (promptFilePath) {
        args.push("--prompt-file", promptFilePath);
      } else {
        args.push("--single", prompt);
      }
      return args;
    };

    const escalationConfig = resolveCompactionEscalationConfig(parsedDynamicRouter?.compactionEscalation);
    const escalationEnabled = Boolean(localSeatLease) && escalationConfig.enabled;

    const runAttempt = async (resumeSessionId: string | null, handoffSummary?: string | null) => {
    await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
      ctx.signal?.throwIfAborted();
      const attemptSections = selectPaperclipPromptSections(context, {
        resumedSession: Boolean(resumeSessionId),
        includeCommunicationGuidance: false,
      });
      const attemptWakePrompt = attemptSections.wakePrompt;
      const attemptRenderedPrompt = Boolean(resumeSessionId) && attemptWakePrompt.length > 0 && !attemptSections.preserveTemplatePrompt
        || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      const attemptBasePrompt = joinPromptSections([
        attemptWakePrompt,
        attemptSections.taskContextNote,
        sessionHandoffNote,
        paperclipEnvNote,
        apiAccessNote,
        attemptRenderedPrompt,
      ]);
      const prompt = joinPromptSections([
        MODEL_NAMING_NOTE,
        handoffSummary ?? "",
        selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
        attemptBasePrompt,
      ]);
      const promptMetrics = {
        promptChars: prompt.length,
        wakePromptChars: attemptWakePrompt.length,
        taskContextChars: attemptSections.taskContextNote.length,
        sessionHandoffChars: sessionHandoffNote.length,
        runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length,
        heartbeatPromptChars: attemptRenderedPrompt.length,
      };
      // Avoid Linux MAX_ARG_STRLEN (spawn E2BIG) on local runs by handing the
      // CLI a mode-0600 temp file inside a fresh mode-0700 directory.
      if (!executionTargetIsRemote && prompt.length === 0) {
        throw new Error("Grok prompt is empty; refusing to start Grok.");
      }
      const promptDir = executionTargetIsRemote
        ? null
        : await fs.mkdtemp(path.join(os.tmpdir(), "pc-grok-prompt-"));
      try {
      const promptFilePath = promptDir ? path.join(promptDir, "prompt.txt") : null;
      if (promptFilePath) {
        await fs.writeFile(promptFilePath, prompt, { encoding: "utf8", mode: 0o600, flag: "wx" });
      }
      const args = buildArgs(resumeSessionId, prompt, promptFilePath);
      if (onMeta) {
        await onMeta({
          adapterType: "grok_local",
          command: resolvedCommand,
          cwd: effectiveExecutionCwd,
          commandNotes,
          commandArgs: args.map((value, index) => (
            index === args.length - 1 ? `<prompt ${prompt.length} chars>` : value
          )),
          env: loggedEnv,
          prompt,
          promptMetrics: { ...promptMetrics, promptChars: prompt.length },
          context,
        });
      }

      const childEnv = dynamicRouteSecretEnvOverrides
        ? { ...env, ...dynamicRouteSecretEnvOverrides }
        : env;
      const stuckDetector =
        guardrailsConfig && guardrailsConfig.stuckDetector.enabled
          ? createStuckDetector({
              ...guardrailsConfig.stuckDetector,
              onTrip: () => stopForGuardrail(),
            })
          : null;
      const compactionMonitor =
        guardrailsConfig && guardrailsConfig.compactionMonitor.enabled
          ? createCompactionMonitor({
              ...guardrailsConfig.compactionMonitor,
              onTrip: () => stopForGuardrail(),
            })
          : null;
      const cardProgressTracker =
        guardrailsConfig && guardrailsConfig.emptySuccessEnabled
          ? createCardProgressTracker()
          : null;
      let spawnedPid: number | null = null;
      let spawnedAtMs: number | null = null;
      let firstOutputAtMs: number | null = null;
      const stallPolicy = parsedDynamicRouter?.policyPath ? readRouterPolicy(parsedDynamicRouter.policyPath) : null;
      const stallTracker = new MidRunStallTracker(resolveMidRunStallMs(stallPolicy));
      let pendingOutputLine = "";
      let pendingOutputAtMs: number | null = null;
      let killedForGuardrail = false;
      let sawStdoutLogChunks = false;
      let sawStderrLogChunks = false;
      lastChildExited = true;
      const escalationMonitor = escalationEnabled
        ? createCompactionEscalationMonitor({
            ...escalationConfig,
            onTrip: () => {
              stopForGuardrail();
              void abortChildProcess(spawnedPid, escalationConfig.killGraceMs, {
                exited: () => lastChildExited,
              });
            },
          })
        : null;

      const stopForGuardrail = () => {
        if (spawnedPid != null && spawnedPid > 1 && !killedForGuardrail) {
          killedForGuardrail = true;
          try {
            process.kill(spawnedPid, "SIGTERM");
          } catch {
            // process may already have exited
          }
        }
      };

      const guardedOnSpawn: typeof onSpawn = async (pidOrMeta: unknown, meta?: unknown) => {
        const rawPid =
          typeof pidOrMeta === "number"
            ? pidOrMeta
            : pidOrMeta && typeof pidOrMeta === "object"
              ? (pidOrMeta as { pid?: unknown }).pid
              : null;
        spawnedPid = typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
        if (spawnedAtMs === null) spawnedAtMs = Date.now();
        lastSpawnedPid = spawnedPid;
        lastChildExited = spawnedPid == null;
        if (
          stuckDetector?.getState().tripped ||
          compactionMonitor?.getState().tripped ||
          escalationMonitor?.getState().tripped
        ) {
          stopForGuardrail();
        }
        if (typeof onSpawn === "function") {
          return (onSpawn as (a: unknown, b?: unknown) => unknown)(pidOrMeta, meta) as Promise<void>;
        }
      };

      const guardedOnLog: typeof onLog = async (stream, chunk) => {
        if ((stream === "stdout" || stream === "stderr") && typeof chunk === "string") {
          if (stream === "stdout") {
            sawStdoutLogChunks = true;
            if (firstOutputAtMs === null) {
              const newline = chunk.lastIndexOf("\n");
              if (newline !== -1) {
                const completed = pendingOutputLine + chunk.slice(0, newline);
                if (chunkHasModelOutput(completed)) {
                  firstOutputAtMs = Date.now();
                }
                pendingOutputLine = chunk.slice(newline + 1);
              } else {
                pendingOutputLine += chunk;
              }
              if (firstOutputAtMs !== null) {
                pendingOutputLine = "";
              } else if (pendingOutputLine) {
                pendingOutputAtMs = Date.now();
              }
            }
            stallTracker.feed(chunk);
            stuckDetector?.feed(chunk);
            compactionMonitor?.feed(chunk);
            cardProgressTracker?.feed(chunk);
          } else {
            sawStderrLogChunks = true;
          }
          escalationMonitor?.feed(chunk);
        }
        return onLog(stream, chunk);
      };

      let proc: Awaited<ReturnType<typeof runAdapterExecutionTargetProcess>>;
      const attemptStartedAtMs = Date.now();
      try {
        proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
          onProcessStopped: providerStop.beginInvocation(),
          cwd,
          env: childEnv,
          timeoutSec,
          graceSec,
          onSpawn: guardedOnSpawn,
          onRuntimeProgress: ctx.onRuntimeProgress,
          onLog: guardedOnLog,
        });
      } finally {
        lastChildExited = true;
      }

      let stuckTrip: StuckTripInfo | null = null;
      let compactionTrip: CompactionTripInfo | null = null;
      let compactionCount = 0;
      let lastUsageTokens: number | null = null;
      let streamCardProgress = false;
      if (guardrailsConfig) {
        if (!sawStdoutLogChunks && proc.stdout) {
          stuckDetector?.feed(proc.stdout);
          compactionMonitor?.feed(proc.stdout);
          cardProgressTracker?.feed(proc.stdout);
        }
        stuckDetector?.flush();
        compactionMonitor?.flush();
        cardProgressTracker?.flush();
      }
      if (escalationMonitor) {
        if (!sawStdoutLogChunks && proc.stdout) escalationMonitor.feed(proc.stdout);
        if (!sawStderrLogChunks && proc.stderr) escalationMonitor.feed(proc.stderr);
        escalationMonitor.flush();
      }
      if (guardrailsConfig) {
        stuckTrip = stuckDetector?.getState().tripped ?? null;
        const compactionState = compactionMonitor?.getState();
        compactionTrip = compactionState?.tripped ?? null;
        compactionCount = compactionState?.compactionCount ?? 0;
        lastUsageTokens = compactionState?.lastUsageTokens ?? null;
        streamCardProgress = Boolean(
          cardProgressTracker?.hasProgress() || compactionState?.streamCardProgress,
        );
      }

      if (firstOutputAtMs === null && chunkHasModelOutput(pendingOutputLine)) {
        firstOutputAtMs = pendingOutputAtMs;
      }
      pendingOutputLine = "";
      const parsed = parseGrokJsonl(proc.stdout);
      const attemptEndedAtMs = Date.now();
      if (parsed.model) lastResolvedModel = parsed.model;
      const escalationState = escalationMonitor?.getState();
      return {
        proc,
        parsed,
        timing: {
          startedAtMs: spawnedAtMs ?? attemptStartedAtMs,
          firstOutputAtMs,
          endedAtMs: attemptEndedAtMs,
          streamedStdout: sawStdoutLogChunks,
          midRunStall: (() => {
            stallTracker.finish(attemptEndedAtMs);
            if (stallTracker.stalled) priorLocalMidRunStall = true;
            return stallTracker.stalled;
          })(),
          midRunStallMaxGapMs: stallTracker.maxGapMs,
        },
        guardrails: { stuckTrip, compactionTrip, compactionCount, lastUsageTokens, streamCardProgress },
        escalation: {
          tripped: Boolean(escalationState?.tripped),
          sessionId: escalationState?.sessionId ?? parsed.sessionId,
          handoffSummary: escalationMonitor?.buildHandoffSummary() ?? "",
          compactionCount: escalationState?.compactionCount ?? 0,
          windowMs: escalationConfig.windowMs,
        },
      };
      } finally {
        if (promptDir) {
          await fs.rm(promptDir, { recursive: true, force: true }).catch(async (error) => {
            await onLog(
              "stderr",
              `[paperclip] Failed to remove prompt temp dir "${promptDir}": ${error instanceof Error ? error.message : String(error)}\n`,
            ).catch(() => undefined);
          });
        }
      }
    };

    const toResult = (
      attempt: {
        proc: {
          exitCode: number | null;
          signal: string | null;
          timedOut: boolean;
          stdout: string;
          stderr: string;
        };
        parsed: ReturnType<typeof parseGrokJsonl>;
      },
      clearSessionOnMissingSession = false,
      isRetry = false,
    ): AdapterExecutionResult => {
      const failed = attempt.proc.timedOut || (attempt.proc.exitCode ?? 0) !== 0;
      const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
      const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
      const fallbackErrorMessage =
        parsedError ||
        stderrLine ||
        `Grok exited with code ${attempt.proc.exitCode ?? -1}`;

      const canFallbackToRuntimeSession = !isRetry && !missingManagedSession;
      const resolvedSessionId = attempt.parsed.sessionId
        ?? (canFallbackToRuntimeSession ? (runtimeSessionId ?? runtime.sessionId ?? null) : null);
      const resolvedSessionParams = resolvedSessionId
        ? ({
          sessionId: resolvedSessionId,
          cwd: effectiveExecutionCwd,
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          ...(executionTargetIsRemote
            ? {
                remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
              }
            : {}),
        } as Record<string, unknown>)
        : null;

      return {
        exitCode: attempt.proc.exitCode,
        signal: attempt.proc.signal,
        timedOut: attempt.proc.timedOut,
        errorMessage: attempt.proc.timedOut ? `Timed out after ${timeoutSec}s` : failed ? fallbackErrorMessage : null,
        usage: {
          inputTokens: attempt.parsed.inputTokens,
          outputTokens: attempt.parsed.outputTokens,
          cachedInputTokens: attempt.parsed.cachedInputTokens,
        },
        // Each `--single` invocation reports usage for just that process, not
        // a running total for the resumed session, so the server must not
        // delta it against the previous run's usage.
        usageBasis: "per_run",
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        provider: currentExecutionProvider(),
        biller: resolveExecutionBiller(currentExecutionProvider(), billingType),
        model,
        billingType,
        // Subscription billing (OAuth/SuperGrok) has no marginal dollar cost per run,
        // so we only surface costUsd for metered API-key billing. Local runs have
        // no xAI dollar cost even when an API key is present in the environment.
        costUsd: currentExecutionProvider() === "local" ? null : billingType === "api" ? attempt.parsed.costUsd : null,
        resultJson: {
          stopReason: attempt.parsed.stopReason,
          finalResponseRecorded: attempt.parsed.stopReason === "EndTurn" && Boolean(attempt.parsed.summary?.trim()),
          requestId: attempt.parsed.requestId,
          ...(failed ? { stderr: attempt.proc.stderr } : {}),
        },
        summary: attempt.parsed.summary,
        clearSession: Boolean(clearSessionOnMissingSession && !resolvedSessionId),
      };
    };

    const guardrailIssueId: string | null = (() => {
      if (typeof context.issueId === "string" && context.issueId.trim().length > 0) {
        return context.issueId.trim();
      }
      if (context.issue && typeof context.issue === "object") {
        const nestedId = (context.issue as { id?: unknown }).id;
        if (typeof nestedId === "string" && nestedId.trim().length > 0) return nestedId.trim();
      }
      if (typeof context.taskId === "string" && context.taskId.trim().length > 0) {
        return context.taskId.trim();
      }
      return null;
    })();
    const guardrailApiBaseUrl =
      guardrailsConfig?.apiBaseUrl ?? env.PAPERCLIP_API_URL ?? process.env.PAPERCLIP_API_URL ?? "";
    const beforeSnapshot: IssueProgressSnapshot | null =
      guardrailsConfig &&
      guardrailsConfig.emptySuccessEnabled &&
      guardrailIssueId &&
      guardrailApiBaseUrl &&
      authToken
        ? await fetchIssueProgressSnapshot({
            apiBaseUrl: guardrailApiBaseUrl,
            authToken,
            issueId: guardrailIssueId,
          }).catch(() => null)
        : null;
    const beforeHeadSha: string | null = guardrailsConfig
      ? await readGitHeadSha(cwd)
      : null;

    const recordGuardrailCountersAndBlock = async (
      finalResult: AdapterExecutionResult,
      options?: {
        afterSnapshot?: IssueProgressSnapshot | null;
        landedCommit?: boolean;
      },
    ): Promise<void> => {
      if (!guardrailsConfig || !guardrailIssueId) return;
      const hasServerCredentials = Boolean(guardrailApiBaseUrl && authToken);
      const isAuthorizedRetryRun = isAuthorizedTaskRetryWake(context);
      const trackedFailure = Boolean(
        finalResult.errorCode && TRACKED_BREAKER_ERROR_CODES.has(finalResult.errorCode),
      );
      if (trackedFailure && finalResult.errorCode) {
        let count = 0;
        let cardCount = 0;
        let tripped = false;
        let cardTripped = false;

        if (hasServerCredentials) {
          const agentKey =
            typeof agent.id === "string" && agent.id.trim().length > 0 ? agent.id.trim() : "unknown";
          if (isAuthorizedRetryRun) {
            count = 1;
            cardCount = 1;
            cardTripped = cardCount >= guardrailsConfig.maxCardAutomaticRetries;
            tripped = count >= guardrailsConfig.maxAutomaticRetries || cardTripped;
          } else {
            const serverRuns = await fetchIssueRunsSnapshot({
              apiBaseUrl: guardrailApiBaseUrl,
              authToken: authToken ?? "",
              issueId: guardrailIssueId,
            }).catch(() => null);
            if (serverRuns !== null) {
              let prior = evaluateIssueBreakerFromRuns({
                runs: serverRuns,
                issueId: guardrailIssueId,
                maxAutomaticRetries: guardrailsConfig.maxAutomaticRetries,
                maxCardAutomaticRetries: guardrailsConfig.maxCardAutomaticRetries,
                breakerEpochAt: guardrailsConfig.breakerEpochAt,
                excludeRunId: runId,
              });
              if (prior.latched || prior.cardCount > 0) {
                const serverActivity = await fetchIssueActivitySnapshot({
                  apiBaseUrl: guardrailApiBaseUrl,
                  authToken: authToken ?? "",
                  issueId: guardrailIssueId,
                }).catch(() => null);
                if (serverActivity !== null) {
                  prior = evaluateIssueBreakerFromRuns({
                    runs: serverRuns,
                    activity: serverActivity,
                    issueId: guardrailIssueId,
                    maxAutomaticRetries: guardrailsConfig.maxAutomaticRetries,
                    maxCardAutomaticRetries: guardrailsConfig.maxCardAutomaticRetries,
                    breakerEpochAt: guardrailsConfig.breakerEpochAt,
                    excludeRunId: runId,
                  });
                }
              }
              const serverAgentCount = (prior.agentCounts[agentKey] ?? 0) + 1;
              const serverCardCount = prior.cardCount + 1;
              count = serverAgentCount;
              cardCount = serverCardCount;
              cardTripped = serverCardCount >= guardrailsConfig.maxCardAutomaticRetries;
              tripped = serverAgentCount >= guardrailsConfig.maxAutomaticRetries || cardTripped;
            }
          }
        } else if (guardrailsConfig.retryStatePath) {
          if (isAuthorizedRetryRun) {
            resetRetryCounters({
              statePath: guardrailsConfig.retryStatePath,
              issueId: guardrailIssueId,
            });
          }
          const localRetryInfo = recordFailureAndCheckRetryCap({
            statePath: guardrailsConfig.retryStatePath,
            issueId: guardrailIssueId,
            agentId: agent.id ?? null,
            errorCode: finalResult.errorCode,
            maxAutomaticRetries: guardrailsConfig.maxAutomaticRetries,
            maxCardAutomaticRetries: guardrailsConfig.maxCardAutomaticRetries,
          });
          count = localRetryInfo.count;
          cardCount = localRetryInfo.cardCount ?? localRetryInfo.count;
          tripped = localRetryInfo.tripped;
          cardTripped = localRetryInfo.cardTripped ?? false;
        }

        if (tripped && guardrailsConfig.blockOnRetryCap) {
          const blockRes = await blockIssueAfterRetryCap({
            apiBaseUrl: guardrailApiBaseUrl,
            authToken: authToken ?? "",
            issueId: guardrailIssueId,
            agentId: agent.id ?? null,
            agentName: agent.name ?? agent.id ?? "agent",
            errorCode: finalResult.errorCode,
            count: cardTripped ? cardCount : count,
            runId,
            currentStatus: beforeSnapshot?.status ?? null,
            executionStateStatus: beforeSnapshot?.executionStateStatus ?? null,
            ...(hasServerCredentials ? {} : { statePath: guardrailsConfig.retryStatePath }),
            breakerMode: resolveBreakerMode({
              policy: readRouterPolicy(
                parsedDynamicRouter?.policyPath || path.join(os.homedir(), ".paperclip", "router-policy.json"),
              ),
              guardrailsBreakerMode: (config.guardrails as Record<string, unknown> | undefined)?.breakerMode,
            }),
            breakerEpochAt: guardrailsConfig.breakerEpochAt,
          }).catch(() => ({
            blocked: false,
            patchStatus: null,
            patchError: "block_request_failed",
            latched: false,
          }));
          await onLog(
            "stderr",
            `[guardrails] circuit-breaker-blocked issueId=${guardrailIssueId} errorCode=${finalResult.errorCode} count=${count} cardCount=${cardCount} latched=${blockRes.latched ?? false} blocked=${blockRes.blocked} patchStatus=${blockRes.patchStatus ?? "none"}${("reason" in blockRes && blockRes.reason) ? ` reason=${blockRes.reason}` : ""}\n`,
          );
        }
        return;
      }

      if (!hasServerCredentials && finalResult.exitCode === 0 && !finalResult.errorCode) {
        const cardProgress =
          hasCardProgress(beforeSnapshot, options?.afterSnapshot) === true ||
          options?.landedCommit === true;
        if (cardProgress && guardrailsConfig.retryStatePath) {
          resetRetryCounters({
            statePath: guardrailsConfig.retryStatePath,
            issueId: guardrailIssueId,
            agentId: agent.id ?? null,
          });
        }
      }
    };

    const applyLocalRoutingPenalty = async (
      attempt: Awaited<ReturnType<typeof runAttempt>>,
      baseResult: AdapterExecutionResult,
    ): Promise<void> => {
      if (!parsedDynamicRouter?.policyPath || parsedDynamicRouter.enforce !== true) return;
      const hostId = localSeatLease?.host ?? env.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? null;
      const ranLocal = routedProviderKind === "local" || Boolean(localSeatLease);
      if (ctx.signal?.aborted || baseResult.errorCode === "cancelled") return;
      const issueId = guardrailIssueId ?? flowIssueId ?? null;
      const warn = (message: string) => {
        void onLog("stderr", "[dynamic-router] " + message + "\n").catch(() => undefined);
      };
      if (ranLocal) {
        const policy = readRouterPolicy(parsedDynamicRouter.policyPath);
        let reason: ReturnType<typeof classifyLocalAttemptForRouting> | "max_turns_exhausted" | "mid_run_stall" =
          classifyLocalAttemptForRouting({
            timedOut: Boolean(attempt.proc.timedOut),
            startedAtMs: attempt.timing.startedAtMs,
            firstOutputAtMs: attempt.timing.firstOutputAtMs,
            endedAtMs: attempt.timing.endedAtMs,
            streamedStdout: attempt.timing.streamedStdout,
            slowFirstTokenMs: resolveSlowFirstTokenMs(policy),
          });
        if (!reason && (priorLocalMidRunStall || attempt.timing.midRunStall)) {
          reason = "mid_run_stall";
        }
        const maxTurnsHit =
          baseResult.errorCode === MAX_TURNS_ERROR_CODE ||
          hasMaxTurnsReachedEvent(attempt.proc.stdout);
        if (!reason && maxTurnsHit) {
          reason = "max_turns_exhausted";
        }
        if (reason) {
          const recorded = recordLocalRoutingPenalty({
            stateDir: resolveInferenceStateDir(),
            issueId,
            hostId,
            reason,
            // Running out of turns is the card's failure, not evidence the host is slow.
            cooldownSeconds: reason === "max_turns_exhausted" ? 0 : resolveLocalHostCooldownSeconds(policy),
            warn,
          });
          await onLog(
            "stderr",
            "[dynamic-router] local-routing-penalty reason=" + reason +
              " host=" + (hostId ?? "unknown") +
              " issueId=" + (issueId ?? "none") +
              " routingFailures=" + recorded.issueCount +
              " cooldownUntil=" + (recorded.cooldownUntil ?? "none") + "\n",
          ).catch(() => undefined);
          return;
        }
      }
      const succeeded =
        !attempt.proc.timedOut &&
        (baseResult.exitCode ?? 0) === 0 &&
        !baseResult.errorCode;
      if (succeeded && issueId) {
        clearIssueRoutingFailures(issueId, { stateDir: resolveInferenceStateDir(), warn });
      }
    };

    const finalizeWithGuardrails = async (
      attempt: Awaited<ReturnType<typeof runAttempt>>,
      baseResult: AdapterExecutionResult,
    ): Promise<AdapterExecutionResult> => {
      await applyLocalRoutingPenalty(attempt, baseResult);
      const endState = originalEndState(baseResult);
      if (!guardrailsConfig) {
        const reported = applyUnfinishedReporting(baseResult, model, attempt.proc.stdout, endState);
        if (reported.resultJson?.unfinished === true) {
          await dismissUnfinishedRunApprovals(ctx.runId, reported.resultJson.unfinishedReason as UnfinishedReason, String(reported.model ?? model), onLog);
        }
        return isXUltraFallbackRun ? stampFallbackModel(reported, model) : reported;
      }
      let finalResult: AdapterExecutionResult = baseResult;
      const { stuckTrip, compactionTrip, streamCardProgress } = attempt.guardrails;

      if (stuckTrip) {
        finalResult = {
          ...finalResult,
          exitCode: typeof finalResult.exitCode === "number" && finalResult.exitCode !== 0 ? finalResult.exitCode : 1,
          errorCode: LOOP_DETECTED_ERROR_CODE,
          errorMessage: stuckTrip.message,
        };
        await onLog(
          "stderr",
          `[guardrails] errorCode=${LOOP_DETECTED_ERROR_CODE} reason=${stuckTrip.reason} count=${stuckTrip.count} tool=${stuckTrip.toolName}\n`,
        );
      } else if (compactionTrip) {
        const detail =
          compactionTrip.reason === "low_compaction_yield"
            ? `compaction freed ${Math.round((compactionTrip.freedRatio ?? 0) * 100)}% (< ${Math.round(guardrailsConfig.compactionMonitor.minCompactionFreeRatio * 100)}%)`
            : `compaction count reached ${compactionTrip.compactionCount} (limit ${guardrailsConfig.compactionMonitor.maxCompactions})`;
        finalResult = {
          ...finalResult,
          exitCode: typeof finalResult.exitCode === "number" && finalResult.exitCode !== 0 ? finalResult.exitCode : 1,
          errorCode: CONTEXT_THRASH_ERROR_CODE,
          errorMessage: `dynamic-adaptor: ${CONTEXT_THRASH_ERROR_CODE} (${detail})`,
        };
        await onLog(
          "stderr",
          `[guardrails] errorCode=${CONTEXT_THRASH_ERROR_CODE} reason=${compactionTrip.reason} compactions=${compactionTrip.compactionCount}\n`,
        );
      } else {
        finalResult = markMaxTurnsExhausted(finalResult, { stdout: attempt.proc.stdout });
        if (finalResult !== baseResult) {
          await onLog("stderr", `[guardrails] errorCode=${MAX_TURNS_ERROR_CODE}\n`);
        } else {
          finalResult = markContextOverflow(finalResult, {
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
          });
          if (finalResult !== baseResult) {
            await onLog("stderr", `[guardrails] errorCode=${CONTEXT_THRASH_ERROR_CODE} reason=context_overflow\n`);
          }
        }
      }

      let afterSnapshot: IssueProgressSnapshot | null = null;
      let landedCommit = false;
      if (!finalResult.errorCode && finalResult.exitCode === 0) {
        landedCommit = await didLandCommitSince(cwd, beforeHeadSha);
        if (beforeSnapshot && guardrailIssueId && guardrailApiBaseUrl && authToken) {
          afterSnapshot = await fetchIssueProgressSnapshot({
            apiBaseUrl: guardrailApiBaseUrl,
            authToken,
            issueId: guardrailIssueId,
          }).catch(() => null);
        }
      }

      if (
        guardrailsConfig.emptySuccessEnabled &&
        guardrailIssueId &&
        !finalResult.errorCode &&
        finalResult.exitCode === 0
      ) {
        const empty = detectEmptySuccess({
          result: finalResult,
          issueId: guardrailIssueId,
          beforeSnapshot,
          afterSnapshot,
          streamCardProgress,
          landedCommit,
        });
        if (empty) {
          finalResult = {
            ...finalResult,
            exitCode: 1,
            errorCode: EMPTY_SUCCESS_ERROR_CODE,
            errorMessage: `dynamic-adaptor: ${EMPTY_SUCCESS_ERROR_CODE} (${empty.reason})`,
          };
          await onLog(
            "stderr",
            `[guardrails] errorCode=${EMPTY_SUCCESS_ERROR_CODE} reason=${empty.reason}\n`,
          );
        } else {
          const beforeStatus = String(beforeSnapshot?.status ?? "").toLowerCase();
          const madeProgress =
            hasCardProgress(beforeSnapshot, afterSnapshot) === true ||
            landedCommit === true ||
            streamCardProgress === true;
          if ((beforeStatus === "blocked" || beforeStatus === "waiting") && !madeProgress) {
            finalResult = {
              ...finalResult,
              resultJson: {
                ...(finalResult.resultJson ?? {}),
                stopReason: BLOCKED_NOOP_STOP_REASON,
                finalResponseRecorded: false,
              },
            };
          } else if (madeProgress && finalResult.resultJson?.finalResponseRecorded !== true) {
            finalResult = {
              ...finalResult,
              resultJson: {
                ...(finalResult.resultJson ?? {}),
                finalResponseRecorded: true,
              },
            };
          }
        }
      }

      const observedContextTokens =
        attempt.guardrails.lastUsageTokens ??
        (attempt.parsed.inputTokens + attempt.parsed.cachedInputTokens);
      const sawCompaction =
        attempt.guardrails.compactionCount > 0 || attempt.escalation.compactionCount > 0;
      const clearBloatedSession =
        finalResult.errorCode === CONTEXT_THRASH_ERROR_CODE ||
        (finalResult.errorCode === MAX_TURNS_ERROR_CODE &&
          (sawCompaction || observedContextTokens >= DEFAULT_HIGH_CONTEXT_CLEAR_TOKENS));
      if (clearBloatedSession) {
        finalResult = {
          ...finalResult,
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          clearSession: true,
        };
      }

      await recordGuardrailCountersAndBlock(finalResult, { afterSnapshot, landedCommit });

      const reported = applyUnfinishedReporting(finalResult, model, attempt.proc.stdout, endState);
      if (reported.resultJson?.unfinished === true) {
        await dismissUnfinishedRunApprovals(ctx.runId, reported.resultJson.unfinishedReason as UnfinishedReason, String(reported.model ?? model), onLog);
      }
      return isXUltraFallbackRun ? stampFallbackModel(reported, model) : reported;
    };

    const overflowed = (attempt: Awaited<ReturnType<typeof runAttempt>>): boolean =>
      isContextOverflowError(attempt.proc.stdout) ||
      isContextOverflowError(attempt.proc.stderr) ||
      isContextOverflowError(attempt.parsed.errorMessage);

    const shouldEscalate = (attempt: Awaited<ReturnType<typeof runAttempt>>): boolean =>
      escalationEnabled && (attempt.escalation.tripped || overflowed(attempt));

    const applyLocalDispatch = (nextEnv: Record<string, string>, secret?: Record<string, string>) => {
      Object.assign(env, nextEnv);
      dynamicRouteEnvOverrides = { ...(dynamicRouteEnvOverrides ?? {}), ...nextEnv };
      dynamicRouteSecretEnvOverrides = secret;
    };

    const runEscalatedAttempt = async (
      resumeSessionId: string | null,
      handoffSummary: string,
    ): Promise<Awaited<ReturnType<typeof runAttempt>>> => {
      if (resumeSessionId) {
        const resumed = await runAttempt(resumeSessionId);
        if (
          resumeFailedBeforeWork({
            exitCode: resumed.proc.exitCode,
            stdout: resumed.proc.stdout,
            stderr: resumed.proc.stderr,
            summary: resumed.parsed.summary,
          })
        ) {
          await onLog(
            "stdout",
            `[paperclip] Cross-endpoint resume of "${resumeSessionId}" failed; retrying once with a compact handoff summary.\n`,
          );
          return await runAttempt(null, handoffSummary);
        }
        return resumed;
      }
      return await runAttempt(null, handoffSummary);
    };

    const escalateAfterThrash = async (
      attempt: Awaited<ReturnType<typeof runAttempt>>,
      depth: { to128k: number; beyond128k: number },
    ): Promise<AdapterExecutionResult | null> => {
      await abortChildProcess(lastSpawnedPid, escalationConfig.killGraceMs, {
        exited: () => lastChildExited,
      });
      const previousLease = localSeatLease;
      const previousHost = previousLease?.host ?? env.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? null;
      if (previousLease) {
        localSeatLease = null;
        signalGuard.detach();
        await releaseHeldSeatLease(previousLease, resolveInferenceStateDir());
        if (flowDecisionId) {
          emitSeatLeaseTrace({
            decisionId: flowDecisionId,
            runId,
            jobId: previousLease.jobId || flowJobId,
            issueId: previousLease.issueId || flowIssueId,
            agentId: previousLease.agentId || agent.id,
            action: "release",
            host: previousLease.host,
            seatId: `${previousLease.host}/${previousLease.seat}`,
            tier: resolveHostTier(previousLease.host),
            reason: "compaction-escalation",
          });
        }
      }
      const emitEscalation = (toHost: string | null, reason: string) => {
        if (!flowDecisionId) return;
        emitCompactionEscalationTrace({
          decisionId: flowDecisionId,
          runId,
          jobId: previousLease?.jobId || flowJobId,
          issueId: previousLease?.issueId || flowIssueId,
          agentId: agent.id,
          compactionCount: attempt.escalation.compactionCount,
          windowMs: attempt.escalation.windowMs,
          fromHost: previousHost ?? undefined,
          fromTier: previousHost ? resolveHostTier(previousHost) : undefined,
          toHost: toHost ?? undefined,
          toTier: toHost ? resolveHostTier(toHost) : undefined,
          reason,
        });
      };
      const localOnly = isLocalOnlyTask({
        config,
        context,
        env: { ...process.env, ...env },
        routerMode: parsedDynamicRouter?.mode,
        classificationsPath: parsedDynamicRouter?.classificationsPath,
        issueId:
          (typeof context.issueId === "string" && context.issueId.trim()) ||
          (typeof context.taskId === "string" && context.taskId.trim()) ||
          previousLease?.issueId ||
          null,
      });
      const policy = loadEscalationPolicy(parsedDynamicRouter?.policyPath);
      const plan = await planThrashEscalation({
        currentHost: previousHost,
        localHosts: parsedDynamicRouter?.localHosts ?? [],
        localOnly,
        evaluations: routedEvaluations,
        providerModels: parsedDynamicRouter?.providerModels,
        providerCommands: parsedDynamicRouter?.providerCommands,
        providers: policy?.providers,
        fallbackPrecedence: policy?.fallbackPrecedence,
        depth,
        jobId: previousLease?.jobId,
        agentId: agent.id,
        agentName: agent.name,
        issueId: previousLease?.issueId,
        issueIdentifier: previousLease?.issueIdentifier,
        issueTitle: previousLease?.issueTitle,
        projectName: previousLease?.projectName,
        pid: process.pid,
        stateDir: resolveInferenceStateDir(),
      });
      const handoff = attempt.escalation.handoffSummary;

      if (plan.kind === "retry-128k") {
        const target = parsedDynamicRouter?.localHosts?.find((host) => host.id === plan.host);
        const bound = bindEscalatedLocalHost({
          target,
          providerId: routedProviderId ?? "local",
          host: plan.host,
          seat: plan.seat,
        });
        if (!bound.ok || !bound.envOverrides) {
          await releaseHeldSeatLease(plan.lease, resolveInferenceStateDir());
          emitEscalation(plan.host, "compaction-thrash-128k-misconfigured");
          logEscalationDecision({
            jobId: previousLease?.jobId,
            agentName: agent.name,
            reason: "compaction-thrash-128k-misconfigured",
            extra: { fromHost: previousHost, error: bound.error ?? "misconfigured" },
          });
          return null;
        }
        localSeatLease = plan.lease;
        signalGuard.attach();
        flowEndpoint = plan.host;
        if (flowDecisionId) {
          emitSeatLeaseTrace({
            decisionId: flowDecisionId,
            runId,
            jobId: plan.lease.jobId || flowJobId,
            issueId: plan.lease.issueId || flowIssueId,
            agentId: plan.lease.agentId || agent.id,
            action: "acquire",
            host: plan.host,
            seatId: `${plan.host}/${plan.seat}`,
            tier: resolveHostTier(plan.host),
            reason: "compaction-thrash-escalate-128k",
          });
        }
        emitEscalation(plan.host, "compaction-thrash-escalate-128k");
        depth.to128k += 1;
        if (bound.command) command = bound.command;
        if (bound.model) model = bound.model;
        routedProviderKind = "local";
        routedProviderId = routedProviderId ?? "local";
        applyLocalDispatch(bound.envOverrides, bound.secretEnvOverrides);
        logEscalationDecision({
          jobId: plan.lease.jobId,
          agentName: agent.name,
          selectedHost: plan.host,
          selectedSeat: plan.seat,
          model,
          reason: "compaction-thrash-escalate-128k",
          extra: { fromHost: previousHost, endpoint: plan.endpoint ?? target?.endpoint ?? null },
        });
        await onLog(
          "stdout",
          `[compaction-escalation] thrash on ${previousHost ?? "unknown"}; retrying on ${plan.host}/${plan.seat} with a fresh session\n`,
        );
        const retried = await runEscalatedAttempt(null, handoff);
        if (shouldEscalate(retried) || overflowed(retried) || retried.escalation.tripped) {
          return await escalateAfterThrash(retried, depth);
        }
        return await finalizeWithGuardrails(retried, toResult(retried, true, true));
      }

      if (plan.kind === "retry-cloud") {
        depth.beyond128k += 1;
        routedProviderKind = plan.providerKind;
        routedProviderId = plan.providerId;
        if (plan.providerId === X_ULTRA_PROVIDER_ID) {
          isXUltraFallbackRun = true;
        }
        flowEndpoint = mapTraceEndpoint({
          provider: mapTraceProvider(plan.providerId, plan.providerKind),
          providerId: plan.providerId,
        });
        emitEscalation(plan.providerId, "compaction-thrash-escalate-cloud");
        command = plan.command ?? asString(config.command, "grok");
        model = plan.model ?? asString(config.model, DEFAULT_GROK_LOCAL_MODEL).trim();
        delete env.PAPERCLIP_DYNAMIC_ROUTER_HOST;
        delete env.PAPERCLIP_DYNAMIC_ROUTER_SEAT;
        delete env.PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT;
        delete env.GROK_MODELS_BASE_URL;
        applyLocalDispatch({
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: plan.providerId,
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: plan.providerKind,
          ...(plan.providerId === X_ULTRA_PROVIDER_ID
            ? {
                PAPERCLIP_FALLBACK_PROVIDER: X_ULTRA_PROVIDER_ID,
                PAPERCLIP_FALLBACK_MODEL: model,
              }
            : {}),
        });
        logEscalationDecision({
          jobId: previousLease?.jobId,
          agentName: agent.name,
          model,
          reason: "compaction-thrash-escalate-cloud",
          extra: {
            fromHost: previousHost,
            providerId: plan.providerId,
            providerKind: plan.providerKind,
          },
        });
        await onLog(
          "stdout",
          `[compaction-escalation] beyond-128k; retrying on cloud runner-up ${plan.providerId} with a fresh session\n`,
        );
        const retried = await runEscalatedAttempt(null, handoff);
        return await finalizeWithGuardrails(retried, toResult(retried, true, true));
      }

      if (plan.kind === "local-only-overflow") {
        emitEscalation(null, "compaction-thrash-local-only-overflow");
        logEscalationDecision({
          jobId: previousLease?.jobId,
          agentName: agent.name,
          reason: "compaction-thrash-local-only-overflow",
          extra: {
            fromHost: previousHost,
            localOnly: true,
            leadRoute: plan.leadRoute,
          },
        });
        const overflowResult: AdapterExecutionResult = {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorCode: LOCAL_ONLY_OVERFLOW_ERROR_CODE,
          errorMessage: "local-only context overflow beyond 128k; route card back to Isabelle for decomposition",
          provider: "local",
          biller: "local",
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          clearSession: true,
          resultJson: {
            localOnly: true,
            contextOverflowBeyond128k: true,
            leadRoute: plan.leadRoute,
            reason: plan.reason,
          },
        };
        await recordGuardrailCountersAndBlock(overflowResult);
        return overflowResult;
      }

      emitEscalation(null, `compaction-thrash-${plan.reason}`.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64));
      logEscalationDecision({
        jobId: previousLease?.jobId,
        agentName: agent.name,
        reason: `compaction-thrash-${plan.reason}`,
        extra: { fromHost: previousHost },
      });
      return null;
    };

    let priorLocalMidRunStall = false;
    const initial = await runAttempt(sessionId);
    ctx.signal?.throwIfAborted();
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      isGrokUnknownSessionError(initial.proc.stdout, initial.proc.stderr)
    ) {
      await onLog(
        "stdout",
        `[paperclip] Grok resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
      );
      const retry = await runAttempt(null);
      if (shouldEscalate(retry)) {
        const escalated = await escalateAfterThrash(retry, { to128k: 0, beyond128k: 0 });
        if (escalated) return escalated;
      }
      return await finalizeWithGuardrails(retry, toResult(retry, true, true));
    }

    if (shouldEscalate(initial)) {
      const escalated = await escalateAfterThrash(initial, { to128k: 0, beyond128k: 0 });
      if (escalated) return escalated;
    }

    return await finalizeWithGuardrails(initial, toResult(initial, missingManagedSession));
  };

    return await withWorkspaceRestore(
      async () => {
        let result: AdapterExecutionResult;
        let collectionFailed = false;
        const collectionFailureMessage = "Instruction collection failed after provider stop. No instruction save is claimed.";
        try {
          result = await executeTurn();
        } finally {
          try {
            await providerStop.collectBeforeRestore();
          } catch {
            collectionFailed = true;
            await onLog("stderr", `[paperclip] ${collectionFailureMessage}\n`).catch(() => undefined);
          }
        }
        if (!collectionFailed) {
          lastFlowResult = result;
          return result;
        }
        const providerFailed = result.timedOut || result.signal || result.errorCode
          || (result.exitCode !== null && result.exitCode !== 0);
        const failedResult = {
          ...result,
          ...(!providerFailed ? { errorCode: "instruction_collection_failed" } : {}),
          errorMessage: [result.errorMessage, collectionFailureMessage].filter(Boolean).join(" "),
          resultJson: { ...result.resultJson, instructionCollectionFailure: "collection_failed" },
        };
        lastFlowResult = failedResult;
        return failedResult;
      },
      async () => { await restoreRemoteWorkspace?.(); },
    );
  } finally {
    if (lastFlowResult) captureFlowRunOutcome(lastFlowResult, lastResolvedModel);
    else if (flowDecisionId) {
      captureFlowRunOutcome({
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "execute_error",
      });
    }
    ctx.signal?.removeEventListener("abort", onAbortSignal);
    signalGuard.detach();
    await releaseLocalSeat();
    // Cleanup runs after settlement on both success and failure.
    if (stagedGrokHomeDir) {
      await fs.rm(stagedGrokHomeDir, { recursive: true, force: true }).catch(async (error) => {
        await onLog(
          "stderr",
          `[paperclip] Failed to remove staged Grok home "${stagedGrokHomeDir}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
    }
    await stagedAssets.cleanup();
  }
}
