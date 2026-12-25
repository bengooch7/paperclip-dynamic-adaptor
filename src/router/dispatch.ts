import { readCardClassification } from "./classification-store.js";
import { appendDecisionLog } from "./decision-log.js";
import { readDrainState } from "./drain.js";
import { route } from "./engine.js";
import { resolveInferenceStateDir } from "./inference-state.js";
import {
  applySeatAvailabilityToHosts,
  selectLocalSeat,
  type LocalSeatHostConfig,
  type SeatSlot,
} from "./local-seat.js";
import { readOccupancy, releaseSeatLease, type SeatLease } from "./occupancy.js";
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
      selectedSeat?: number;
      seatLease?: SeatLease;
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
            ...(Number.isFinite(Number(h.seats)) && Number(h.seats) > 0 ? { seats: Math.floor(Number(h.seats)) } : {}),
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
export async function resolveDynamicRoute(input: {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agentId?: string;
  agentName?: string;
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

  const stateDir = resolveInferenceStateDir();
  const occupancy = await readOccupancy({ stateDir, now });
  const drain = readDrainState({ stateDir, now });
  const hostConfigs: LocalSeatHostConfig[] = (parsed.localHosts ?? []).map((host) => ({
    id: host.id,
    seats: host.seats,
    healthy: host.healthy,
    contextCap: host.contextCap,
    model: host.model,
  }));
  const requiredTokens = classification?.estTokens;
  snapshot.localHosts = applySeatAvailabilityToHosts(
    snapshot.localHosts,
    hostConfigs,
    occupancy.leases,
    drain,
    now,
    requiredTokens,
  );
  if (occupancy.malformed) {
    snapshot.localHosts = snapshot.localHosts.map((host) => ({ ...host, openSeats: 0, healthy: false }));
  }

  const retryCount = Number.isFinite(Number(safeContext.routerRetryCount))
    ? Math.max(0, Math.floor(Number(safeContext.routerRetryCount)))
    : 0;
  const previousFailures = Number.isFinite(Number(safeContext.previousFailures))
    ? Math.max(0, Math.floor(Number(safeContext.previousFailures)))
    : 0;

  let decision = route(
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

  const seatHosts: LocalSeatHostConfig[] = snapshot.localHosts.map((reading) => {
    const configured = parsed.localHosts?.find((host) => host.id === reading.id);
    return {
      id: reading.id,
      healthy: reading.healthy && configured?.healthy !== false,
      seats: configured?.seats ?? reading.totalSeats,
      contextCap: configured?.contextCap ?? reading.contextCap,
      totalSeats: reading.totalSeats,
      openSeats: reading.openSeats,
      model: reading.model,
    };
  });

  if (decision.kind === "run" && decision.providerKind === "local") {
    const seatDecision = await selectLocalSeat({
      hosts: seatHosts,
      ladder: parsed.seatLadder,
      acquire: false,
      logDecision: !parsed.enforce,
      jobId,
      agentId: input.agentId,
      agentName: input.agentName,
      issueId: issueId || undefined,
      model: decision.selectedModel,
      requiredTokens,
      now,
      stateDir,
    });
    if (seatDecision.ok && seatDecision.selectedHost) {
      const rankedHost = snapshot.localHosts.find((host) => host.id === seatDecision.selectedHost);
      decision = {
        ...decision,
        ...(rankedHost ? { selectedHost: rankedHost, selectedModel: rankedHost.model } : {}),
        selectedSeat: seatDecision.selectedSeat ?? undefined,
        reason: `${decision.reason};seat=${seatDecision.selectedHost}/${seatDecision.selectedSeat}`,
      };
    } else if (parsed.enforce) {
      decision = {
        kind: "wait",
        cooldownMs: Math.max(0, Math.floor(Number(policy.cooldownMs ?? 60_000))),
        reason: seatDecision.reason === "all-drained" ? "local-hosts-drained" : "no-local-seat",
        evaluations: decision.evaluations,
        pace: decision.pace,
        profile: decision.profile,
      };
    }
  }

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
      const leased = await selectLocalSeat({
        hosts: seatHosts,
        ladder: parsed.seatLadder,
        acquire: true,
        jobId,
        agentId: input.agentId,
        agentName: input.agentName,
        issueId: issueId || undefined,
        model: decision.selectedModel,
        requiredTokens,
        now,
        stateDir,
      });
      if (!leased.ok || !leased.lease || !leased.selectedHost || !leased.selectedSeat) {
        return {
          active: true,
          enforce: true,
          blocked: true,
          decision: {
            kind: "wait",
            cooldownMs: Math.max(0, Math.floor(Number(policy.cooldownMs ?? 60_000))),
            reason: leased.reason === "all-drained" ? "local-hosts-drained" : "no-local-seat",
            evaluations: decision.evaluations,
            pace: decision.pace,
            profile: decision.profile,
          },
          errorCode: "dynamic_router_wait",
          errorMessage: `dynamic router wait: ${leased.reason}`,
          logLine,
        };
      }

      const lease = leased.lease;
      const target = parsed.localHosts?.find((h) => h.id === lease.host);
      const rankedHost = snapshot.localHosts.find((host) => host.id === lease.host);
      const releaseLease = async () => {
        await releaseSeatLease({
          host: lease.host,
          seat: lease.seat,
          pid: lease.pid,
          jobId: lease.jobId,
          stateDir,
        });
      };
      const hasLocalBinding = Boolean(
        target &&
          (target.command ||
            target.useConfiguredProfile === true ||
            target.endpointEnv === DEFAULT_GROK_ENDPOINT_ENV),
      );
      if (!target || !hasLocalBinding) {
        await releaseLease();
        return {
          active: true,
          enforce: true,
          blocked: true,
          decision,
          errorCode: "dynamic_router_misconfigured",
          errorMessage: `dynamic router misconfigured: local host "${lease.host}" selected in enforce mode without command, useConfiguredProfile, or endpointEnv="${DEFAULT_GROK_ENDPOINT_ENV}"`,
          logLine,
        };
      }

      let secretEnvOverrides: Record<string, string> | undefined;
      if (target.apiKeyEnv) {
        const secret = target.keyPath ? readPrivateFile(target.keyPath)?.trim() : null;
        if (!target.keyPath || !secret) {
          await releaseLease();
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
      return {
        active: true,
        enforce: true,
        blocked: false,
        decision: {
          ...decision,
          ...(rankedHost ? { selectedHost: rankedHost } : {}),
          selectedSeat: lease.seat,
          selectedModel,
        },
        ...(target.command ? { commandOverride: target.command } : {}),
        modelOverride: selectedModel,
        turnBudgetOverride: decision.turnBudget,
        effortOverride: decision.effort,
        envOverrides,
        ...(secretEnvOverrides ? { secretEnvOverrides } : {}),
        selectedSeat: lease.seat,
        seatLease: lease,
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
