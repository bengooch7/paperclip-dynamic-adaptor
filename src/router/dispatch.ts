import { readCardClassification } from "./classification-store.js";
import { appendDecisionLog } from "./decision-log.js";
import { route } from "./engine.js";
import { collectSnapshot, readPrivateFile, readRouterPolicy, type LocalHostTarget } from "./probes.js";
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
  providerModels?: Record<string, string>;
  providerCommands?: Record<string, string>;
  overrides?: AgentRoutingOverrides;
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
    }
  | {
      active: true;
      enforce: true;
      blocked: false;
      decision: Extract<Decision, { kind: "run" }>;
      commandOverride?: string;
      modelOverride?: string;
      turnBudgetOverride?: number;
      effortOverride?: EffortLevel;
      envOverrides?: Record<string, string>;
      secretEnvOverrides?: Record<string, string>;
      logLine: string;
    }
  | {
      active: true;
      enforce: true;
      blocked: true;
      decision: Decision;
      errorCode: DynamicRouterErrorCode;
      errorMessage: string;
      logLine: string;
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
          };
        })
    : [];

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
    ...(providerModels ? { providerModels } : {}),
    ...(providerCommands ? { providerCommands } : {}),
    ...(obj.overrides && typeof obj.overrides === "object"
      ? { overrides: obj.overrides as AgentRoutingOverrides }
      : {}),
  };
}

function extractIssueId(context: unknown): string {
  if (!context || typeof context !== "object" || Array.isArray(context)) return "";
  const ctx = context as Record<string, unknown>;
  for (const key of ["issueId", "taskId", "issueIdentifier", "identifier"]) {
    const val = ctx[key];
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

  const retryCount = Number.isFinite(Number(safeContext.routerRetryCount))
    ? Math.max(0, Math.floor(Number(safeContext.routerRetryCount)))
    : 0;
  const previousFailures = Number.isFinite(Number(safeContext.previousFailures))
    ? Math.max(0, Math.floor(Number(safeContext.previousFailures)))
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
    if (decision.providerKind === "local") {
      const target = parsed.localHosts?.find((h) => h.id === decision.selectedHost?.id);
      const hasLocalBinding = Boolean(
        target &&
          (target.command ||
            target.useConfiguredProfile === true ||
            target.endpointEnv === DEFAULT_GROK_ENDPOINT_ENV),
      );
      if (!target || !hasLocalBinding) {
        const hostLabel = decision.selectedHost?.id ?? "unknown";
        return {
          active: true,
          enforce: true,
          blocked: true,
          decision,
          errorCode: "dynamic_router_misconfigured",
          errorMessage: `dynamic router misconfigured: local host "${hostLabel}" selected in enforce mode without command, useConfiguredProfile, or endpointEnv="${DEFAULT_GROK_ENDPOINT_ENV}"`,
          logLine,
        };
      }

      const envOverrides: Record<string, string> = {
        ...(target.env ?? {}),
        PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: decision.providerId,
        PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: decision.providerKind,
        PAPERCLIP_DYNAMIC_ROUTER_HOST: target.id,
        PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: target.endpoint,
      };
      if (target.endpointEnv) {
        envOverrides[target.endpointEnv] = target.endpoint;
      }

      let secretEnvOverrides: Record<string, string> | undefined;
      if (target.apiKeyEnv) {
        const secret = target.keyPath ? readPrivateFile(target.keyPath)?.trim() : null;
        if (!target.keyPath || !secret) {
          return {
            active: true,
            enforce: true,
            blocked: true,
            decision,
            errorCode: "dynamic_router_misconfigured",
            errorMessage: `dynamic router misconfigured: local host "${target.id}" specifies apiKeyEnv "${target.apiKeyEnv}" but keyPath is missing or unreadable`,
            logLine,
          };
        }
        secretEnvOverrides = { [target.apiKeyEnv]: secret };
      }

      return {
        active: true,
        enforce: true,
        blocked: false,
        decision,
        ...(target.command ? { commandOverride: target.command } : {}),
        ...(decision.selectedModel ? { modelOverride: decision.selectedModel } : {}),
        turnBudgetOverride: decision.turnBudget,
        effortOverride: decision.effort,
        envOverrides,
        ...(secretEnvOverrides ? { secretEnvOverrides } : {}),
        logLine,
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

    return {
      active: true,
      enforce: true,
      blocked: false,
      decision,
      ...(commandOverride ? { commandOverride } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      turnBudgetOverride: decision.turnBudget,
      effortOverride: decision.effort,
      envOverrides,
      logLine,
    };
  }

  return {
    active: true,
    enforce: true,
    blocked: true,
    decision,
    errorCode: decision.kind === "wait" ? "dynamic_router_wait" : "dynamic_router_hold",
    errorMessage: `dynamic router ${decision.kind}: ${decision.reason}`,
    logLine,
  };
}
