import { readCardClassification } from "./classification-store.js";
import { appendDecisionLog } from "./decision-log.js";
import { route } from "./engine.js";
import { collectSnapshot, readRouterPolicy, type LocalHostTarget } from "./probes.js";
import type { AgentRoutingOverrides, Decision, EffortLevel, RouterMode } from "./types.js";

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
  overrides?: AgentRoutingOverrides;
}

export type DynamicRouteOutcome =
  | { active: false }
  | {
      active: true;
      enforce: false;
      decision: Decision;
      logLine: string;
    }
  | {
      active: true;
      enforce: true;
      blocked: false;
      decision: Extract<Decision, { kind: "run" }>;
      modelOverride?: string;
      turnBudgetOverride?: number;
      effortOverride?: EffortLevel;
      logLine: string;
    }
  | {
      active: true;
      enforce: true;
      blocked: true;
      decision: Extract<Decision, { kind: "wait" | "hold" }>;
      logLine: string;
    };

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const VALID_MODES = new Set<RouterMode>(["smart", "sub-pool", "local-only"]);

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
        .map((h) => ({
          id: String(h.id),
          endpoint: String(h.endpoint),
          model: String(h.model),
          ...(typeof h.keyPath === "string" ? { keyPath: h.keyPath } : {}),
          ...(Number.isFinite(Number(h.timeoutMs)) ? { timeoutMs: Number(h.timeoutMs) } : {}),
          ...(Number.isFinite(Number(h.contextCap)) ? { contextCap: Number(h.contextCap) } : {}),
          ...(Number.isFinite(Number(h.tokPerSec)) ? { tokPerSec: Number(h.tokPerSec) } : {}),
        }))
    : [];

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
    ...(obj.overrides && typeof obj.overrides === "object"
      ? { overrides: obj.overrides as AgentRoutingOverrides }
      : {}),
  };
}

function extractIssueId(context: Record<string, unknown>): string {
  for (const key of ["issueId", "taskId", "issueIdentifier", "identifier"]) {
    const val = context[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function formatLogLine(enforce: boolean, decision: Decision): string {
  const modeTag = enforce ? "enforce" : "shadow";
  if (decision.kind === "run") {
    return (
      `[dynamic-router] mode=${modeTag} kind=run provider=${decision.providerId} ` +
      `host=${decision.selectedHost?.id ?? "none"} model=${decision.selectedModel ?? "default"} ` +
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
export async function resolveDynamicRoute(input: {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agentId?: string;
  now?: Date;
  fetchImpl?: FetchLike;
}): Promise<DynamicRouteOutcome> {
  const parsed = parseDynamicRouterConfig(input.config.dynamicRouter);
  if (!parsed) return { active: false };

  const policy = readRouterPolicy(parsed.policyPath);
  if (!policy) return { active: false };

  const now = input.now instanceof Date ? input.now : new Date();
  const issueId = extractIssueId(input.context);
  const jobId = issueId || input.agentId || "unknown-job";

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

  const retryCount = Number.isFinite(Number(input.context.routerRetryCount))
    ? Math.max(0, Math.floor(Number(input.context.routerRetryCount)))
    : 0;
  const previousFailures = Number.isFinite(Number(input.context.previousFailures))
    ? Math.max(0, Math.floor(Number(input.context.previousFailures)))
    : 0;

  const decision = route(
    {
      id: jobId,
      mode: parsed.mode,
      retryCount,
      previousFailures,
      overrides: parsed.overrides,
    },
    snapshot,
    policy,
    now,
    classification,
  );

  const logLine = formatLogLine(parsed.enforce, decision);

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
    return { active: true, enforce: false, decision, logLine };
  }

  if (decision.kind === "run") {
    return {
      active: true,
      enforce: true,
      blocked: false,
      decision,
      ...(decision.selectedModel ? { modelOverride: decision.selectedModel } : {}),
      turnBudgetOverride: decision.turnBudget,
      effortOverride: decision.effort,
      logLine,
    };
  }

  return {
    active: true,
    enforce: true,
    blocked: true,
    decision,
    logLine,
  };
}
