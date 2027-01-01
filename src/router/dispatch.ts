import { readCardClassification, resolveJobProfile, resolveTurnBudget } from "./classification-store.js";
import { isLocalOnlyTask } from "./context-escalation.js";
import { DEFAULT_RETRY_STATE_PATH, readIssueRetrySummary } from "../guardrails/circuit-breaker.js";
import { appendDecisionLog } from "./decision-log.js";
import { readDrainState } from "./drain.js";
import { readIssueRoutingFailures } from "./local-routing-penalty.js";
import { route } from "./engine.js";
import {
  buildProviderEvalSteps,
  createFlowDecisionId,
  emitRouteDecisionTrace,
  emitSeatLeaseTrace,
  mapRouteTraceOutcome,
  mapTraceEndpoint,
  mapTraceMode,
  mapTraceProvider,
  resolveHostTier,
  type FlowTraceStep,
} from "./flow-trace.js";
import { resolveInferenceStateDir } from "./inference-state.js";
import { readSeatConfig, seatCountFor } from "./seat-config.js";
import { checkSeatDrift } from "../pool-usage/seat-drift.js";
import {
  applySeatAvailabilityToHosts,
  logResolvedSeatStoreOnce,
  selectLocalSeat,
  type LocalSeatEvalStep,
  type LocalSeatHostConfig,
  type SeatSlot,
} from "./local-seat.js";
import { extractIssueMetadataFromContext } from "./issue-metadata.js";
import { hostMeetsContextFloor, matchPlanningModeRule } from "./planning-mode.js";
import { applyAgentTurnBudgetRule, matchAgentTurnBudgetRule } from "./agent-turn-budget.js";
import { readOccupancy, releaseSeatLease, type SeatLease } from "./occupancy.js";
import { exportGrokPaceSnapshot } from "./pace.js";
import { collectSnapshot, readPrivateFile, readRouterPolicy, type LocalHostTarget } from "./probes.js";
import type {
  AgentRoutingOverrides,
  Decision,
  EffortLevel,
  PaceEvaluation,
  ProviderEvaluation,
  RouterMode,
  Snapshot,
} from "./types.js";

export interface DynamicRouterAdapterConfig {
  enabled: boolean;
  enforce: boolean;
  mode: RouterMode;
  policyPath: string;
  classificationsPath?: string;
  decisionLogPath?: string;
  subscriptionsPath?: string;
  creditsPath?: string;
  localHosts?: LocalHostTarget[];
  /** Optional ranked (host, seat) ladder. Falls back to the default throughput ladder. */
  seatLadder?: Array<string | SeatSlot>;
  providerModels?: Record<string, string>;
  providerCommands?: Record<string, string>;
  overrides?: AgentRoutingOverrides;
  compactionEscalation?: {
    enabled?: boolean;
    windowMs?: number;
    threshold?: number;
    ringBufferBytes?: number;
    killGraceMs?: number;
  };
  localOnly?: boolean;
  allowCloudEscalation?: boolean;
}

export type DynamicRouterErrorCode =
  | "dynamic_router_wait"
  | "dynamic_router_hold"
  | "dynamic_router_misconfigured";

export type DynamicRouteOutcome =
  | { active: false }
  | {
      active: true;
      enforce: false;
      decision: Decision;
      logLine: string;
      decisionId: string;
    }
  | {
      active: true;
      enforce: true;
      blocked: false;
      decision: Extract<Decision, { kind: "run" }>;
      commandOverride?: string;
      modelOverride?: string;
      turnBudgetOverride?: number;
      /** True when turnBudgetOverride is an exact planning-mode budget that may raise config.maxTurns. */
      turnBudgetExact?: boolean;
      effortOverride?: EffortLevel;
      envOverrides?: Record<string, string>;
      secretEnvOverrides?: Record<string, string>;
      selectedSeat?: number;
      seatLease?: SeatLease;
      logLine: string;
      decisionId: string;
    }
  | {
      active: true;
      enforce: true;
      blocked: true;
      decision: Decision;
      errorCode: DynamicRouterErrorCode;
      errorMessage: string;
      logLine: string;
      decisionId: string;
    };

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const VALID_MODES = new Set<RouterMode>(["smart", "sub-pool", "local-only"]);
const DEFAULT_GROK_ENDPOINT_ENV = "GROK_MODELS_BASE_URL";

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseEnvRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

let ignoredConfigSeatsLogged = false;

if (process.env.VITEST !== "true" && process.env.NODE_ENV !== "test") {
  logResolvedSeatStoreOnce();
}

export function resetIgnoredConfigSeatsLogForTests(): void {
  ignoredConfigSeatsLogged = false;
}

export function parseDynamicRouterConfig(raw: unknown): DynamicRouterAdapterConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== true) return null;
  const policyPath = typeof obj.policyPath === "string" ? obj.policyPath.trim() : "";
  if (!policyPath) return null;

  const rawMode = typeof obj.mode === "string" ? obj.mode.trim() : "smart";
  const mode: RouterMode = VALID_MODES.has(rawMode as RouterMode) ? (rawMode as RouterMode) : "smart";

  const localHosts: LocalHostTarget[] = Array.isArray(obj.localHosts)
    ? obj.localHosts
        .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === "object"))
        .filter((h) => typeof h.id === "string" && typeof h.endpoint === "string" && typeof h.model === "string")
        .map((h) => {
          const command = typeof h.command === "string" ? h.command.trim() : "";
          const endpointEnv = typeof h.endpointEnv === "string" ? h.endpointEnv.trim() : "";
          const apiKeyEnv = typeof h.apiKeyEnv === "string" ? h.apiKeyEnv.trim() : "";
          const env = parseEnvRecord(h.env);
          return {
            id: String(h.id),
            endpoint: String(h.endpoint),
            model: String(h.model),
            ...(typeof h.keyPath === "string" ? { keyPath: h.keyPath } : {}),
            ...(command ? { command } : {}),
            ...(endpointEnv ? { endpointEnv } : {}),
            ...(apiKeyEnv ? { apiKeyEnv } : {}),
            ...(h.useConfiguredProfile === true ? { useConfiguredProfile: true } : {}),
            ...(env ? { env } : {}),
            ...(Number.isFinite(Number(h.timeoutMs)) ? { timeoutMs: Number(h.timeoutMs) } : {}),
            ...(Number.isFinite(Number(h.contextCap)) ? { contextCap: Number(h.contextCap) } : {}),
            ...(Number.isFinite(Number(h.tokPerSec)) ? { tokPerSec: Number(h.tokPerSec) } : {}),
            ...(() => {
              if (h.seats !== undefined && !ignoredConfigSeatsLogged) {
                ignoredConfigSeatsLogged = true;
                console.warn("dynamicRouter.localHosts[].seats is ignored; using seat-config.json");
              }
              return {};
            })(),
            ...(h.healthy === false ? { healthy: false } : {}),
            ...(h.healthy === true ? { healthy: true } : {}),
          };
        })
    : [];

  const seatLadder = Array.isArray(obj.seatLadder)
    ? obj.seatLadder.filter((slot): slot is string | SeatSlot => {
        if (typeof slot === "string" && slot.trim()) return true;
        return Boolean(slot && typeof slot === "object" && typeof (slot as SeatSlot).host === "string");
      })
    : undefined;

  const providerModels = parseStringRecord(obj.providerModels);
  const providerCommands = parseStringRecord(obj.providerCommands);

  return {
    enabled: true,
    enforce: obj.enforce === true,
    mode,
    policyPath,
    ...(typeof obj.classificationsPath === "string" && obj.classificationsPath.trim()
      ? { classificationsPath: obj.classificationsPath.trim() }
      : {}),
    ...(typeof obj.decisionLogPath === "string" && obj.decisionLogPath.trim()
      ? { decisionLogPath: obj.decisionLogPath.trim() }
      : {}),
    ...(typeof obj.subscriptionsPath === "string" && obj.subscriptionsPath.trim()
      ? { subscriptionsPath: obj.subscriptionsPath.trim() }
      : {}),
    ...(typeof obj.creditsPath === "string" && obj.creditsPath.trim()
      ? { creditsPath: obj.creditsPath.trim() }
      : {}),
    localHosts,
    ...(seatLadder && seatLadder.length > 0 ? { seatLadder } : {}),
    ...(providerModels ? { providerModels } : {}),
    ...(providerCommands ? { providerCommands } : {}),
    ...(obj.overrides && typeof obj.overrides === "object"
      ? { overrides: obj.overrides as AgentRoutingOverrides }
      : {}),
    ...(obj.compactionEscalation && typeof obj.compactionEscalation === "object" && !Array.isArray(obj.compactionEscalation)
      ? { compactionEscalation: obj.compactionEscalation as DynamicRouterAdapterConfig["compactionEscalation"] }
      : {}),
    ...(obj.localOnly === true ? { localOnly: true } : {}),
    ...(obj.allowCloudEscalation === false ? { allowCloudEscalation: false } : {}),
  };
}

const PRIMARY_GROK_SUBSCRIPTION_ID = "x-ultra";

function selectPrimaryGrokPace(pace: PaceEvaluation[] | undefined): PaceEvaluation | null {
  const list = Array.isArray(pace) ? pace.filter((row) => row && typeof row.providerId === "string") : [];
  if (list.length === 0) return null;
  return list.find((row) => row.providerId === PRIMARY_GROK_SUBSCRIPTION_ID) ?? list[0] ?? null;
}

function exportPrimaryGrokPaceSnapshot(input: {
  decision: Decision;
  snapshot: Snapshot;
  now: Date;
  overrides?: AgentRoutingOverrides;
}): void {
  // A per-agent ignorePace override must not reset the global speedometer to 1.00.
  if (input.overrides?.ignorePace === true) return;
  const primary = selectPrimaryGrokPace(input.decision.pace);
  if (!primary) return;
  const reading = (Array.isArray(input.snapshot.subscriptions) ? input.snapshot.subscriptions : []).find(
    (row) => row && row.id === primary.providerId,
  );
  exportGrokPaceSnapshot({
    paceMultiplier: primary.multiplier,
    reason: primary.reason,
    readAt: input.now.toISOString(),
    poolSnapshotReadAt: reading?.readAt ?? "",
  });
}

function extractIssueId(context: unknown): string {
  if (!context || typeof context !== "object" || Array.isArray(context)) return "";
  const ctx = context as Record<string, unknown>;
  for (const key of ["issueId", "taskId", "issueIdentifier", "identifier"]) {
    const val = ctx[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const nested = ctx.issue;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedId = (nested as { id?: unknown }).id;
    if (typeof nestedId === "string" && nestedId.trim()) return nestedId.trim();
  }
  return "";
}

function formatLogLine(enforce: boolean, decision: Decision): string {
  const modeTag = enforce ? "enforce" : "shadow";
  if (decision.kind === "run") {
    return (
      `[dynamic-router] mode=${modeTag} kind=run provider=${decision.providerId} ` +
      `host=${decision.selectedHost?.id ?? "none"} seat=${decision.selectedSeat ?? "none"} model=${decision.selectedModel ?? "default"} ` +
      `effort=${decision.effort} turns=${decision.turnBudget} sens=${decision.profile.sensitivity} ` +
      `size=${decision.profile.size} reason=${decision.reason}`
    );
  }
  return (
    `[dynamic-router] mode=${modeTag} kind=${decision.kind} ` +
    `sens=${decision.profile.sensitivity} size=${decision.profile.size} reason=${decision.reason}`
  );
}

/**
 * Evaluate the opt-in dynamic router for one adapter execution turn.
 * Returns { active: false } when disabled or policy cannot be read.
 */
function seatIdOf(host: string | null | undefined, seat: number | null | undefined): string | undefined {
  if (!host || !Number.isInteger(seat) || Number(seat) < 1) return undefined;
  return `${host}/${seat}`;
}

function emitExpiredLeaseTraces(pruned: SeatLease[]): void {
  for (const lease of pruned) {
    emitSeatLeaseTrace({
      jobId: lease.jobId || undefined,
      issueId: lease.issueId,
      agentId: lease.agentId || undefined,
      action: "expired",
      host: lease.host,
      seatId: seatIdOf(lease.host, lease.seat),
      tier: resolveHostTier(lease.host),
      reason: "ttl-or-dead-pid",
    });
  }
}

function pickEligibleCloudProvider(
  evaluations: ProviderEvaluation[],
  fallbackPrecedence: string[],
): ProviderEvaluation | null {
  const eligible = (Array.isArray(evaluations) ? evaluations : []).filter(
    (row) => row && row.kind !== "local" && row.mask === 1,
  );
  const scored = eligible
    .filter((row) => row.finalScore > 0)
    .sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      const ai = fallbackPrecedence.indexOf(a.id);
      const bi = fallbackPrecedence.indexOf(b.id);
      return (ai === -1 ? Number.MAX_SAFE_INTEGER : ai) - (bi === -1 ? Number.MAX_SAFE_INTEGER : bi);
    });
  if (scored[0]) return scored[0];
  for (const id of fallbackPrecedence) {
    const candidate = eligible.find((row) => row.id === id);
    if (candidate) return candidate;
  }
  return eligible[0] ?? null;
}

function decisionAfterLocalSeatMiss(input: {
  decision: Extract<Decision, { kind: "run" }>;
  seatReason: string;
  localOnly: boolean;
  cooldownMs: number;
  fallbackPrecedence: string[];
}): Decision {
  const waitReason = input.seatReason === "all-drained" ? "local-hosts-drained" : "no-local-seat";
  if (!input.localOnly) {
    const cloud = pickEligibleCloudProvider(input.decision.evaluations, input.fallbackPrecedence);
    if (cloud) {
      return {
        kind: "run",
        providerId: cloud.id,
        providerKind: cloud.kind,
        effort: input.decision.effort,
        turnBudget: input.decision.turnBudget,
        usedFallback: true,
        reason: `${waitReason};cloud-fallback=${cloud.id}`,
        evaluations: input.decision.evaluations,
        pace: input.decision.pace,
        profile: input.decision.profile,
      };
    }
  }
  return {
    kind: "wait",
    cooldownMs: input.cooldownMs,
    reason: waitReason,
    evaluations: input.decision.evaluations,
    pace: input.decision.pace,
    profile: input.decision.profile,
  };
}

function emitResolvedRouteTrace(input: {
  decisionId: string;
  runId?: string;
  jobId: string;
  issueId: string;
  agentId?: string;
  agentName?: string;
  enforce: boolean;
  decision: Decision;
  blocked?: boolean;
  requiredContextTokens?: number;
  steps: FlowTraceStep[];
  now: Date;
}): void {
  const decision = input.decision;
  const provider = decision.kind === "run"
    ? mapTraceProvider(decision.providerId, decision.providerKind)
    : undefined;
  const hostId = decision.kind === "run" ? decision.selectedHost?.id : undefined;
  const selectedEval = decision.kind === "run"
    ? decision.evaluations.find((row) => row.id === decision.providerId)
    : undefined;
  emitRouteDecisionTrace({
    ts: input.now.toISOString(),
    decisionId: input.decisionId,
    runId: input.runId,
    jobId: input.jobId,
    issueId: input.issueId || undefined,
    agentId: input.agentId,
    agentName: input.agentName,
    mode: mapTraceMode(input.enforce),
    outcome: mapRouteTraceOutcome(decision, input.blocked === true),
    provider,
    endpoint: mapTraceEndpoint({ provider, hostId, providerId: decision.kind === "run" ? decision.providerId : undefined }),
    tier: hostId ? resolveHostTier(hostId, decision.kind === "run" ? decision.selectedHost?.contextCap : undefined) : undefined,
    model: decision.kind === "run" ? decision.selectedModel : undefined,
    reason: decision.reason.split(";")[0] || decision.reason,
    priority: decision.profile.priority,
    workType: decision.profile.workType,
    size: decision.profile.size,
    sensitivity: decision.profile.sensitivity,
    requiredContextTokens: input.requiredContextTokens ?? decision.profile.effectiveEstTokens,
    selectedScore: selectedEval?.finalScore,
    steps: input.steps,
  });
}

export async function resolveDynamicRoute(input: {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agentId?: string;
  agentName?: string;
  runId?: string;
  previousFailures?: number;
  routerRetryCount?: number;
  now?: Date;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
  authToken?: string;
}): Promise<DynamicRouteOutcome> {
  const safeConfig =
    input.config && typeof input.config === "object" && !Array.isArray(input.config)
      ? input.config
      : {};
  const safeContext =
    input.context && typeof input.context === "object" && !Array.isArray(input.context)
      ? input.context
      : {};

  const parsed = parseDynamicRouterConfig(safeConfig.dynamicRouter);
  if (!parsed) return { active: false };

  const policy = readRouterPolicy(parsed.policyPath);
  if (!policy) return { active: false };

  const now = input.now instanceof Date ? input.now : new Date();
  const issueId = extractIssueId(safeContext);
  const issueMetadata = extractIssueMetadataFromContext(safeContext);
  const jobId = issueId || input.agentId || "unknown-job";
  const decisionId = createFlowDecisionId();
  const runId = typeof input.runId === "string" && input.runId.trim() ? input.runId.trim() : undefined;
  const flowSteps: FlowTraceStep[] = [];

  const classification =
    parsed.classificationsPath && issueId
      ? readCardClassification(parsed.classificationsPath, issueId)
      : null;

  const snapshot = await collectSnapshot(
    {
      localHosts: parsed.localHosts,
      subscriptionsPath: parsed.subscriptionsPath,
      creditsPath: parsed.creditsPath,
    },
    { fetchImpl: input.fetchImpl, now },
  );

  const stateDir = resolveInferenceStateDir();
  logResolvedSeatStoreOnce(stateDir);
  const seatConfig = readSeatConfig(stateDir);
  const seenFallbacks = new Set<string>();
  const logSeatFallbackOnce = (message: string): void => {
    if (seenFallbacks.has(message)) return;
    seenFallbacks.add(message);
    console.warn(message);
  };
  const occupancy = await readOccupancy({ stateDir, now });
  emitExpiredLeaseTraces(occupancy.pruned);
  const drain = readDrainState({ stateDir, now });
  const seatsByHost = new Map<string, number>();
  const hostConfigs: LocalSeatHostConfig[] = (parsed.localHosts ?? []).map((host) => {
    const seats = seatCountFor(seatConfig, host.id, { log: logSeatFallbackOnce });
    seatsByHost.set(host.id, seats);
    return {
      id: host.id,
      seats,
      healthy: host.healthy,
      contextCap: host.contextCap,
      model: host.model,
    };
  });
  const parseNonNegInt = (v: unknown): number | null =>
    v !== undefined && v !== null && String(v).trim() !== "" && Number.isFinite(Number(v))
      ? Math.max(0, Math.floor(Number(v)))
      : null;

  const guardrailsObj =
    safeConfig.guardrails && typeof safeConfig.guardrails === "object" && !Array.isArray(safeConfig.guardrails)
      ? (safeConfig.guardrails as Record<string, unknown>)
      : null;
  const hasExplicitRetryPath = guardrailsObj?.retryStatePath !== undefined;
  const retryStatePath = hasExplicitRetryPath
    ? typeof guardrailsObj?.retryStatePath === "string"
      ? guardrailsObj.retryStatePath.trim()
      : ""
    : DEFAULT_RETRY_STATE_PATH;
  const retrySummary =
    retryStatePath && issueId
      ? readIssueRetrySummary({ statePath: retryStatePath, issueId, agentId: input.agentId })
      : { cardFailures: 0, agentFailures: 0, latched: false };

  const ctxRetryCount = parseNonNegInt(safeContext.routerRetryCount);
  const inputRetryCount = parseNonNegInt(input.routerRetryCount);
  const retryCount = ctxRetryCount ?? inputRetryCount ?? retrySummary.cardFailures;

  const ctxPrevFailures = parseNonNegInt(safeContext.previousFailures);
  const inputPrevFailures = parseNonNegInt(input.previousFailures);
  // Separate routing-only count: local timeouts and slow first tokens (option 2).
  // Never part of the circuit breaker counts.
  const routingFailures = issueId ? readIssueRoutingFailures(issueId, { stateDir }) : 0;
  const previousFailures = Math.max(
    ctxPrevFailures ?? 0,
    inputPrevFailures ?? 0,
    retrySummary.cardFailures,
  );
  const planningRule = matchPlanningModeRule(policy, input.agentId, safeContext);
  const planningTurnBudget = planningRule?.turnBudget;
  const planningContextFloor = planningRule?.minLocalContextTokens;
  const job = {
    id: jobId,
    mode: parsed.mode,
    retryCount,
    previousFailures,
    ...(routingFailures > 0 ? { routingFailures } : {}),
    ...(planningTurnBudget !== undefined ? { turnBudget: planningTurnBudget } : {}),
    // GOO-4335: policy agentTurnBudgetRules for this agent, unless a planning-mode
    // budget or a valid adapter-config turn override takes precedence.
    overrides: applyAgentTurnBudgetRule(
      parsed.overrides,
      matchAgentTurnBudgetRule(policy, input.agentId),
      planningTurnBudget,
    ),
  };
  const profile = resolveJobProfile(job, classification, {
    trajectoryFactor: policy.localTrajectoryFactor,
    turnOverheadTokens: policy.localTurnOverheadTokens,
    maxTurnBudget: policy.maxTurnBudget,
  });
  const turnBudgetResolution = resolveTurnBudget(job, classification, policy.maxTurnBudget);
  const requiredTokens = profile.effectiveEstTokens;
  snapshot.localHosts = applySeatAvailabilityToHosts(
    snapshot.localHosts,
    hostConfigs,
    occupancy.leases,
    drain,
    now,
    requiredTokens,
    { stateDir, seatConfig, log: logSeatFallbackOnce },
  );
  if (occupancy.malformed) {
    snapshot.localHosts = snapshot.localHosts.map((host) => ({ ...host, openSeats: 0, healthy: false }));
  }

  let decision = route(job, snapshot, policy, now, classification);
  const planningUnfilteredWasLocal = decision.kind === "run" && decision.providerKind === "local";
  const seatRequiredTokens =
    planningContextFloor !== undefined ? Math.max(requiredTokens, planningContextFloor) : requiredTokens;
  if (planningContextFloor !== undefined) {
    // Planning rule: a local route may only use seats at or above the context floor.
    const belowFloor = (host: { id: string; contextCap?: number }) => {
      const configured = parsed.localHosts?.find((h) => h.id === host.id);
      return !hostMeetsContextFloor({ id: host.id, contextCap: configured?.contextCap ?? host.contextCap }, planningContextFloor);
    };
    snapshot.localHosts = snapshot.localHosts.map((host) =>
      belowFloor(host) ? { ...host, openSeats: 0 } : host,
    );
    if (planningUnfilteredWasLocal) {
      decision = route(job, snapshot, policy, now, classification);
    }
  }
  exportPrimaryGrokPaceSnapshot({
    decision,
    snapshot,
    now,
    overrides: parsed.overrides,
  });
  const cooldownMs = Math.max(0, Math.floor(Number(policy.cooldownMs ?? 60_000)));
  const fallbackPrecedence = Array.isArray(policy.fallbackPrecedence) ? policy.fallbackPrecedence : [];
  const localOnly = isLocalOnlyTask({
    config: safeConfig,
    context: safeContext,
    env: process.env,
    routerMode: parsed.mode,
    classificationsPath: parsed.classificationsPath,
    issueId: issueId || null,
  });

  const seatHosts: LocalSeatHostConfig[] = snapshot.localHosts.map((reading) => {
    const configured = parsed.localHosts?.find((host) => host.id === reading.id);
    return {
      id: reading.id,
      healthy: reading.healthy && configured?.healthy !== false,
      seats: seatsByHost.get(reading.id) ?? seatCountFor(seatConfig, reading.id, { log: logSeatFallbackOnce }),
      contextCap:
        planningContextFloor !== undefined &&
        hostMeetsContextFloor({ id: reading.id, contextCap: configured?.contextCap ?? reading.contextCap }, planningContextFloor)
          ? Math.max(Number(configured?.contextCap ?? reading.contextCap) || 0, planningContextFloor)
          : configured?.contextCap ?? reading.contextCap,
      totalSeats: reading.totalSeats,
      openSeats: reading.openSeats,
      model: reading.model,
    };
  });

  let peekSeatSteps: LocalSeatEvalStep[] = [];
  if (decision.kind === "run" && decision.providerKind === "local") {
    const seatDecision = await selectLocalSeat({
      hosts: seatHosts,
      ladder: parsed.seatLadder,
      acquire: false,
      logDecision: !parsed.enforce,
      warn: logSeatFallbackOnce,
      jobId,
      agentId: input.agentId,
      agentName: input.agentName,
      issueId: issueId || undefined,
      issueIdentifier: issueMetadata.issueIdentifier,
      issueTitle: issueMetadata.issueTitle,
      projectName: issueMetadata.projectName,
      model: decision.selectedModel,
      requiredTokens: seatRequiredTokens,
      now,
      stateDir,
    });
    peekSeatSteps = seatDecision.steps ?? [];
    if (seatDecision.ok && seatDecision.selectedHost) {
      const rankedHost = snapshot.localHosts.find((host) => host.id === seatDecision.selectedHost);
      decision = {
        ...decision,
        ...(rankedHost ? { selectedHost: rankedHost, selectedModel: rankedHost.model } : {}),
        selectedSeat: seatDecision.selectedSeat ?? undefined,
        reason: `${decision.reason};seat=${seatDecision.selectedHost}/${seatDecision.selectedSeat}`,
      };
    } else if (parsed.enforce || !localOnly) {
      decision = decisionAfterLocalSeatMiss({
        decision,
        seatReason: seatDecision.reason,
        localOnly,
        cooldownMs,
        fallbackPrecedence,
      });
    }
  }

  if (
    planningContextFloor !== undefined &&
    planningUnfilteredWasLocal &&
    decision.kind === "run" &&
    decision.providerKind !== "local" &&
    (localOnly || decision.profile.sensitivity !== "no")
  ) {
    decision = {
      kind: "wait",
      cooldownMs,
      reason: "planning-128k-no-seat",
      evaluations: decision.evaluations,
      pace: decision.pace,
      profile: decision.profile,
    };
  } else if (
    planningContextFloor !== undefined &&
    planningUnfilteredWasLocal &&
    decision.kind === "run" &&
    decision.providerKind !== "local"
  ) {
    decision = { ...decision, reason: `${decision.reason};planning-128k-no-seat` };
  }

  const logLine = formatLogLine(parsed.enforce, decision);
  flowSteps.push(
    { gate: "mode", target: parsed.mode, result: "pass", reason: parsed.mode },
    ...buildProviderEvalSteps(decision.evaluations, snapshot.localHosts),
    ...peekSeatSteps,
  );

  if (parsed.decisionLogPath) {
    appendDecisionLog(parsed.decisionLogPath, {
      at: now.toISOString(),
      jobId,
      mode: parsed.mode,
      enforce: parsed.enforce,
      kind: decision.kind,
      providerId: decision.kind === "run" ? decision.providerId : null,
      providerKind: decision.kind === "run" ? decision.providerKind : null,
      hostId: decision.kind === "run" ? (decision.selectedHost?.id ?? null) : null,
      model: decision.kind === "run" ? (decision.selectedModel ?? null) : null,
      effort: decision.kind === "run" ? decision.effort : null,
      turnBudget: decision.kind === "run" ? decision.turnBudget : null,
      ...(turnBudgetResolution.override ? { turnBudgetOverride: turnBudgetResolution.override } : {}),
      usedFallback: decision.kind === "run" ? decision.usedFallback : false,
      reason: decision.reason,
      sensitivity: decision.profile.sensitivity,
      size: decision.profile.size,
      workType: decision.profile.workType,
      contentHash: classification?.contentHash ?? null,
      evaluations: decision.evaluations.map((e) => ({
        id: e.id,
        mask: e.mask,
        maskReason: e.maskReason,
        finalScore: e.finalScore,
      })),
    });
  }

  if (!parsed.enforce) {
    emitResolvedRouteTrace({
      decisionId,
      runId,
      jobId,
      issueId,
      agentId: input.agentId,
      agentName: input.agentName,
      enforce: false,
      decision,
      requiredContextTokens: requiredTokens,
      steps: flowSteps,
      now,
    });
    return { active: true, enforce: false, decision, logLine, decisionId };
  }

  if (decision.kind === "run") {
    if (decision.providerKind === "local") {
      const leased = await selectLocalSeat({
        hosts: seatHosts,
        ladder: parsed.seatLadder,
        acquire: true,
        warn: logSeatFallbackOnce,
        jobId,
        agentId: input.agentId,
        agentName: input.agentName,
        issueId: issueId || undefined,
        issueIdentifier: issueMetadata.issueIdentifier,
        issueTitle: issueMetadata.issueTitle,
        projectName: issueMetadata.projectName,
        apiBaseUrl: input.apiBaseUrl,
        authToken: input.authToken,
        model: decision.selectedModel,
        requiredTokens: seatRequiredTokens,
        now,
        stateDir,
      });
      if (!leased.ok || !leased.lease || !leased.selectedHost || !leased.selectedSeat) {
        emitSeatLeaseTrace({
          decisionId,
          runId,
          jobId,
          issueId: issueId || undefined,
          agentId: input.agentId,
          action: "denied",
          reason: leased.reason === "all-drained" ? "all-drained" : "no-seat",
        });
        const missed = decisionAfterLocalSeatMiss({
          decision,
          seatReason: leased.reason,
          localOnly,
          cooldownMs,
          fallbackPrecedence,
        });
        if (missed.kind === "run" && missed.providerKind !== "local") {
          const commandOverride = parsed.providerCommands?.[missed.providerId];
          const modelOverride = parsed.providerModels?.[missed.providerId] ?? missed.selectedModel;
          emitResolvedRouteTrace({
            decisionId,
            runId,
            jobId,
            issueId,
            agentId: input.agentId,
            agentName: input.agentName,
            enforce: true,
            decision: missed,
            requiredContextTokens: requiredTokens,
            steps: [...flowSteps, ...(leased.steps ?? [])],
            now,
          });
          return {
            active: true,
            enforce: true,
            blocked: false,
            decision: missed,
            ...(commandOverride ? { commandOverride } : {}),
            ...(modelOverride ? { modelOverride } : {}),
            turnBudgetOverride: missed.turnBudget,
            ...(planningTurnBudget !== undefined ? { turnBudgetExact: true } : {}),
            effortOverride: missed.effort,
            envOverrides: {
              PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: missed.providerId,
              PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: missed.providerKind,
            },
            logLine: formatLogLine(true, missed),
            decisionId,
          };
        }
        const waitDecision: Decision = missed.kind === "wait"
          ? missed
          : {
              kind: "wait",
              cooldownMs,
              reason: leased.reason === "all-drained" ? "local-hosts-drained" : "no-local-seat",
              evaluations: decision.evaluations,
              pace: decision.pace,
              profile: decision.profile,
            };
        emitResolvedRouteTrace({
          decisionId,
          runId,
          jobId,
          issueId,
          agentId: input.agentId,
          agentName: input.agentName,
          enforce: true,
          decision: waitDecision,
          blocked: true,
          requiredContextTokens: requiredTokens,
          steps: [...flowSteps, ...(leased.steps ?? [])],
          now,
        });
        return {
          active: true,
          enforce: true,
          blocked: true,
          decision: waitDecision,
          errorCode: "dynamic_router_wait",
          errorMessage: `dynamic router wait: ${leased.reason}`,
          logLine,
          decisionId,
        };
      }

      const lease = leased.lease;
      const target = parsed.localHosts?.find((h) => h.id === lease.host);
      const rankedHost = snapshot.localHosts.find((host) => host.id === lease.host);
      const leaseTrace = {
        decisionId,
        runId,
        jobId,
        issueId: issueId || undefined,
        agentId: input.agentId,
        host: lease.host,
        seatId: seatIdOf(lease.host, lease.seat),
        tier: resolveHostTier(lease.host, rankedHost?.contextCap ?? target?.contextCap),
      };
      emitSeatLeaseTrace({ ...leaseTrace, action: "acquire", reason: "ranked-ladder" });
      if (target?.endpoint) {
        void checkSeatDrift({
          baseUrl: target.endpoint,
          fetchImpl: input.fetchImpl as
            | ((url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>)
            | undefined,
        }).catch(() => {});
      }
      const releaseLease = async () => {
        await releaseSeatLease({
          host: lease.host,
          seat: lease.seat,
          pid: lease.pid,
          jobId: lease.jobId,
          stateDir,
        });
        emitSeatLeaseTrace({ ...leaseTrace, action: "release", reason: "dispatch-unwind" });
      };
      const hasLocalBinding = Boolean(
        target &&
          (target.command ||
            target.useConfiguredProfile === true ||
            target.endpointEnv === DEFAULT_GROK_ENDPOINT_ENV),
      );
      if (!target || !hasLocalBinding) {
        await releaseLease();
        emitResolvedRouteTrace({
          decisionId,
          runId,
          jobId,
          issueId,
          agentId: input.agentId,
          agentName: input.agentName,
          enforce: true,
          decision,
          blocked: true,
          requiredContextTokens: requiredTokens,
          steps: [...flowSteps, ...(leased.steps ?? [])],
          now,
        });
        return {
          active: true,
          enforce: true,
          blocked: true,
          decision,
          errorCode: "dynamic_router_misconfigured",
          errorMessage: `dynamic router misconfigured: local host "${lease.host}" selected in enforce mode without command, useConfiguredProfile, or endpointEnv="${DEFAULT_GROK_ENDPOINT_ENV}"`,
          logLine,
          decisionId,
        };
      }

      let secretEnvOverrides: Record<string, string> | undefined;
      if (target.apiKeyEnv) {
        const secret = target.keyPath ? readPrivateFile(target.keyPath)?.trim() : null;
        if (!target.keyPath || !secret) {
          await releaseLease();
          emitResolvedRouteTrace({
            decisionId,
            runId,
            jobId,
            issueId,
            agentId: input.agentId,
            agentName: input.agentName,
            enforce: true,
            decision,
            blocked: true,
            requiredContextTokens: requiredTokens,
            steps: [...flowSteps, ...(leased.steps ?? [])],
            now,
          });
          return {
            active: true,
            enforce: true,
            blocked: true,
            decision,
            errorCode: "dynamic_router_misconfigured",
            errorMessage: `dynamic router misconfigured: local host "${target.id}" specifies apiKeyEnv "${target.apiKeyEnv}" but keyPath is missing or unreadable`,
            logLine,
            decisionId,
          };
        }
        secretEnvOverrides = { [target.apiKeyEnv]: secret };
      }

      const envOverrides: Record<string, string> = {
        ...(target.env ?? {}),
        PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: decision.providerId,
        PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: decision.providerKind,
        PAPERCLIP_DYNAMIC_ROUTER_HOST: lease.host,
        PAPERCLIP_DYNAMIC_ROUTER_SEAT: String(lease.seat),
        PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: target.endpoint,
      };
      if (target.endpointEnv) {
        envOverrides[target.endpointEnv] = target.endpoint;
      }

      const selectedModel = rankedHost?.model ?? target.model;
      const leasedDecision = {
        ...decision,
        ...(rankedHost ? { selectedHost: rankedHost } : {}),
        selectedSeat: lease.seat,
        selectedModel,
      };
      emitResolvedRouteTrace({
        decisionId,
        runId,
        jobId,
        issueId,
        agentId: input.agentId,
        agentName: input.agentName,
        enforce: true,
        decision: leasedDecision,
        requiredContextTokens: requiredTokens,
        steps: [...flowSteps, ...(leased.steps ?? [])],
        now,
      });
      return {
        active: true,
        enforce: true,
        blocked: false,
        decision: leasedDecision,
        ...(target.command ? { commandOverride: target.command } : {}),
        modelOverride: selectedModel,
        turnBudgetOverride: decision.turnBudget,
        ...(planningTurnBudget !== undefined ? { turnBudgetExact: true } : {}),
        effortOverride: decision.effort,
        envOverrides,
        ...(secretEnvOverrides ? { secretEnvOverrides } : {}),
        selectedSeat: lease.seat,
        seatLease: lease,
        logLine,
        decisionId,
      };
    }

    // For "subscription" and "credits" providers, optional providerCommands /
    // providerModels let operators steer the binary or model per provider ID.
    // When unset, the adapter preserves the agent's configured command and model.
    const commandOverride = parsed.providerCommands?.[decision.providerId];
    const modelOverride = parsed.providerModels?.[decision.providerId] ?? decision.selectedModel;
    const envOverrides: Record<string, string> = {
      PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: decision.providerId,
      PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: decision.providerKind,
    };

    emitResolvedRouteTrace({
      decisionId,
      runId,
      jobId,
      issueId,
      agentId: input.agentId,
      agentName: input.agentName,
      enforce: true,
      decision,
      requiredContextTokens: requiredTokens,
      steps: flowSteps,
      now,
    });
    return {
      active: true,
      enforce: true,
      blocked: false,
      decision,
      ...(commandOverride ? { commandOverride } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      turnBudgetOverride: decision.turnBudget,
        ...(planningTurnBudget !== undefined ? { turnBudgetExact: true } : {}),
      effortOverride: decision.effort,
      envOverrides,
      logLine,
      decisionId,
    };
  }

  emitResolvedRouteTrace({
    decisionId,
    runId,
    jobId,
    issueId,
    agentId: input.agentId,
    agentName: input.agentName,
    enforce: true,
    decision,
    blocked: true,
    requiredContextTokens: requiredTokens,
    steps: flowSteps,
    now,
  });
  return {
    active: true,
    enforce: true,
    blocked: true,
    decision,
    errorCode: decision.kind === "wait" ? "dynamic_router_wait" : "dynamic_router_hold",
    errorMessage: `dynamic router ${decision.kind}: ${decision.reason}`,
    logLine,
    decisionId,
  };
}
