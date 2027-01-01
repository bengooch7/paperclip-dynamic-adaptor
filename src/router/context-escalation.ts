/**
 * Bounded context-thrash escalation:
 * - at most one retry onto a 128k seat (Forge, then Caroline)
 * - at most one retry beyond 128k (cloud runner-up, or local-only refusal)
 */

import { readCardClassification } from "./classification-store.js";
import { readPrivateFile, readRouterPolicy, type LocalHostTarget } from "./probes.js";
import {
  CONTEXT_TIER_128K_TOKENS,
  default128kSeatLadder,
  is128kCapableSeat,
  resolveHostContextCap,
} from "./host-tiers.js";
import {
  appendLocalSeatDecisionLog,
  selectLocalSeat,
  type LocalSeatHostConfig,
  type SeatSlot,
} from "./local-seat.js";
import { releaseSeatLease, type SeatLease } from "./occupancy.js";
import type { ProviderConfig, ProviderEvaluation, ProviderKind, RouterMode, RouterPolicy } from "./types.js";
import { resolveInferenceStateDir } from "./inference-state.js";
import { readSeatConfig, seatCountFor } from "./seat-config.js";

export const LOCAL_ONLY_OVERFLOW_ERROR_CODE = "local_only_context_overflow";
export const MAX_128K_ESCALATIONS = 1;
export const MAX_BEYOND_128K_ESCALATIONS = 1;

export interface EscalationDepth {
  to128k: number;
  beyond128k: number;
}

export interface LocalOnlyInspectionInput {
  config?: Record<string, unknown> | null;
  context?: Record<string, unknown> | null;
  env?: Record<string, string | undefined> | null;
  routerMode?: RouterMode | string | null;
  classificationsPath?: string | null;
  issueId?: string | null;
}

export interface CloudRunnerUp {
  providerId: string;
  providerKind: ProviderKind;
  finalScore: number;
  model?: string;
  command?: string;
}

export type EscalationPlan =
  | {
      kind: "retry-128k";
      host: string;
      seat: number;
      model: string | null;
      lease: SeatLease;
      endpoint?: string;
    }
  | {
      kind: "retry-cloud";
      providerId: string;
      providerKind: ProviderKind;
      model?: string;
      command?: string;
    }
  | {
      kind: "local-only-overflow";
      errorCode: typeof LOCAL_ONLY_OVERFLOW_ERROR_CODE;
      localOnly: true;
      leadRoute: "isabelle-decomposition";
      reason: string;
    }
  | {
      kind: "exhausted";
      reason: string;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function isExplicitFalse(value: unknown): boolean {
  if (value === false || value === 0) return true;
  if (typeof value === "string") {
    const normalized = normalizeToken(value);
    return normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off";
  }
  return false;
}

function isExplicitTrue(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = normalizeToken(value);
    return (
      normalized === "true" ||
      normalized === "1" ||
      normalized === "yes" ||
      normalized === "on" ||
      normalized === "local-only"
    );
  }
  return false;
}

function localOnlyFlagIsSet(value: unknown): boolean {
  if (value === undefined) return false;
  if (isExplicitFalse(value)) return false;
  return true;
}

function allowCloudEscalationDenies(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === true || value === 1) return false;
  if (typeof value === "string") {
    const normalized = normalizeToken(value);
    if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") return false;
  }
  return true;
}

function modeIsLocalOnly(value: unknown): boolean {
  return typeof value === "string" && normalizeToken(value) === "local-only";
}

function collectLabels(value: unknown, into: string[]): void {
  if (typeof value === "string" && value.trim()) {
    for (const part of value.split(",")) {
      const normalized = normalizeToken(part);
      if (normalized) into.push(normalized);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLabels(item, into);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  if (typeof rec.name === "string") collectLabels(rec.name, into);
  if (typeof rec.label === "string") collectLabels(rec.label, into);
  if (typeof rec.id === "string") collectLabels(rec.id, into);
}

function labelsIndicateLocalOnly(labels: string[]): boolean {
  return labels.some((label) => label === "local-only");
}

/**
 * Fail closed only when a classification store is configured:
 * missing id/entry, unreadable/malformed store, or sensitivity !== "no"
 * requires local-only. An omitted classificationsPath does not force local-only.
 */
export function classificationRequiresLocal(
  classificationsPath?: string | null,
  issueId?: string | null,
): boolean {
  const storePath = typeof classificationsPath === "string" ? classificationsPath.trim() : "";
  const id = typeof issueId === "string" ? issueId.trim() : "";
  if (!storePath) return false;
  if (!id) return true;
  const classification = readCardClassification(storePath, id);
  if (!classification) return true;
  return classification.sensitivity !== "no";
}

/**
 * Detect cards/tasks that must not leave the local network.
 * Supports adapterConfig/context/labels/env conventions used in this repo.
 */
export function isLocalOnlyTask(input: LocalOnlyInspectionInput): boolean {
  const config = asRecord(input.config) ?? {};
  const context = asRecord(input.context) ?? {};
  const env = input.env ?? {};
  const router = asRecord(config.dynamicRouter) ?? {};
  const adapterConfig = asRecord(config.adapterConfig) ?? asRecord(context.adapterConfig) ?? {};

  if (modeIsLocalOnly(input.routerMode) || modeIsLocalOnly(router.mode) || modeIsLocalOnly(config.mode)) {
    return true;
  }
  if (localOnlyFlagIsSet(config.localOnly) || localOnlyFlagIsSet(config["local-only"])) return true;
  if (localOnlyFlagIsSet(context.localOnly) || localOnlyFlagIsSet(context["local-only"])) return true;
  if (
    localOnlyFlagIsSet(router.localOnly) ||
    localOnlyFlagIsSet(adapterConfig.localOnly) ||
    localOnlyFlagIsSet(adapterConfig["local-only"])
  ) {
    return true;
  }
  if (
    allowCloudEscalationDenies(config.allowCloudEscalation) ||
    allowCloudEscalationDenies(context.allowCloudEscalation) ||
    allowCloudEscalationDenies(router.allowCloudEscalation)
  ) {
    return true;
  }

  const labels: string[] = [];
  collectLabels(config.labels, labels);
  collectLabels(context.labels, labels);
  collectLabels(context.issueLabels, labels);
  collectLabels(asRecord(context.issue)?.labels, labels);
  collectLabels(adapterConfig.labels, labels);
  if (labelsIndicateLocalOnly(labels)) return true;

  const envLocalOnly = env.PAPERCLIP_LOCAL_ONLY ?? env.PAPERCLIP_DYNAMIC_ROUTER_LOCAL_ONLY;
  if (typeof envLocalOnly === "string" && envLocalOnly.trim()) {
    if (!isExplicitFalse(envLocalOnly)) return true;
  }
  if (allowCloudEscalationDenies(env.PAPERCLIP_ALLOW_CLOUD_ESCALATION)) return true;

  const classificationsPath =
    input.classificationsPath ??
    (typeof router.classificationsPath === "string" ? router.classificationsPath : null);
  const issueId =
    input.issueId ??
    (typeof context.issueId === "string" ? context.issueId : null) ??
    (typeof context.taskId === "string" ? context.taskId : null);
  if (classificationRequiresLocal(classificationsPath, issueId)) return true;
  return false;
}

export function selectCloudRunnerUp(
  evaluations: ProviderEvaluation[] | null | undefined,
  options: {
    providerModels?: Record<string, string>;
    providerCommands?: Record<string, string>;
    providers?: ProviderConfig[];
    fallbackPrecedence?: string[];
  } = {},
): CloudRunnerUp | null {
  const cloud = (Array.isArray(evaluations) ? evaluations : [])
    .filter((row) => row && row.kind !== "local" && row.mask === 1)
    .sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      return a.id.localeCompare(b.id);
    });
  let chosen: { id: string; kind: ProviderKind; finalScore: number } | null =
    cloud.length >= 2 ? cloud[1] : cloud[0] ?? null;
  if (!chosen && (!Array.isArray(evaluations) || evaluations.length === 0) && Array.isArray(options.providers)) {
    const precedence = Array.isArray(options.fallbackPrecedence) ? options.fallbackPrecedence : [];
    const fallbackCloud = options.providers
      .filter((provider) => provider && provider.enabled !== false && provider.kind !== "local")
      .sort((a, b) => {
        const ai = precedence.indexOf(a.id);
        const bi = precedence.indexOf(b.id);
        return (ai === -1 ? Number.MAX_SAFE_INTEGER : ai) - (bi === -1 ? Number.MAX_SAFE_INTEGER : bi);
      });
    const pick = fallbackCloud.length >= 2 ? fallbackCloud[1] : fallbackCloud[0];
    if (pick) chosen = { id: pick.id, kind: pick.kind, finalScore: 0 };
  }
  if (!chosen) return null;
  return {
    providerId: chosen.id,
    providerKind: chosen.kind,
    finalScore: chosen.finalScore,
    ...(options.providerModels?.[chosen.id] ? { model: options.providerModels[chosen.id] } : {}),
    ...(options.providerCommands?.[chosen.id] ? { command: options.providerCommands[chosen.id] } : {}),
  };
}

export function hostConfigsFromLocalHosts(
  localHosts: LocalHostTarget[] | undefined,
  stateDir = resolveInferenceStateDir(),
): LocalSeatHostConfig[] {
  const seatConfig = readSeatConfig(stateDir);
  return (localHosts ?? []).map((host) => ({
    id: host.id,
    seats: seatCountFor(seatConfig, host.id),
    healthy: host.healthy,
    contextCap: resolveHostContextCap({ id: host.id, contextCap: host.contextCap }),
    model: host.model,
  }));
}

export function currentSeatIs128k(input: {
  host?: string | null;
  contextCap?: number | null;
  localHosts?: LocalHostTarget[];
}): boolean {
  const configured = input.localHosts?.find((host) => host.id === input.host);
  return is128kCapableSeat({
    host: input.host,
    contextCap: input.contextCap ?? configured?.contextCap,
  });
}

export async function acquire128kSeat(input: {
  localHosts: LocalHostTarget[];
  jobId?: string;
  agentId?: string;
  agentName?: string;
  issueId?: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  pid?: number;
  stateDir?: string;
  now?: Date;
}): Promise<{
  ok: boolean;
  host: string | null;
  seat: number | null;
  model: string | null;
  lease: SeatLease | null;
  reason: string;
  endpoint?: string;
}> {
  const hosts = hostConfigsFromLocalHosts(input.localHosts, input.stateDir).filter((host) =>
    is128kCapableSeat({ host: host.id, contextCap: host.contextCap }),
  );
  if (hosts.length === 0) {
    return { ok: false, host: null, seat: null, model: null, lease: null, reason: "no-128k-host" };
  }
  const ladder: SeatSlot[] = default128kSeatLadder(hosts);
  const decision = await selectLocalSeat({
    hosts,
    ladder,
    acquire: true,
    requiredTokens: CONTEXT_TIER_128K_TOKENS,
    jobId: input.jobId,
    agentId: input.agentId,
    agentName: input.agentName,
    issueId: input.issueId,
    issueIdentifier: input.issueIdentifier,
    issueTitle: input.issueTitle,
    projectName: input.projectName,
    pid: input.pid,
    stateDir: input.stateDir,
    now: input.now,
    logDecision: true,
  });
  const target = decision.selectedHost
    ? input.localHosts.find((host) => host.id === decision.selectedHost)
    : undefined;
  return {
    ok: Boolean(decision.ok && decision.lease && decision.selectedHost && decision.selectedSeat),
    host: decision.selectedHost,
    seat: decision.selectedSeat,
    model: decision.model,
    lease: decision.lease,
    reason: decision.reason,
    ...(target?.endpoint ? { endpoint: target.endpoint } : {}),
  };
}

export async function releaseHeldSeatLease(
  lease: SeatLease | null | undefined,
  stateDir?: string,
): Promise<void> {
  if (!lease) return;
  await releaseSeatLease({
    host: lease.host,
    seat: lease.seat,
    pid: lease.pid,
    jobId: lease.jobId,
    stateDir,
  });
}

export function logEscalationDecision(input: {
  stateDir?: string;
  jobId?: string;
  agentName?: string;
  selectedHost?: string | null;
  selectedSeat?: number | null;
  model?: string | null;
  reason: string;
  extra?: Record<string, unknown>;
}): void {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  try {
    appendLocalSeatDecisionLog(stateDir, {
      at: new Date().toISOString(),
      jobId: input.jobId ?? "",
      agentName: input.agentName ?? "",
      selectedHost: input.selectedHost ?? null,
      selectedSeat: input.selectedSeat ?? null,
      model: input.model ?? null,
      reason: input.reason,
      skipped: { unhealthy: [], drained: [], cooldown: [], occupied: [], contextCap: [], unknownHost: [] },
      ...(input.extra ?? {}),
    });
  } catch (err) {
    console.warn(
      `failed to record escalation decision: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function planBeyond128k(input: {
  localOnly: boolean;
  evaluations?: ProviderEvaluation[] | null;
  providerModels?: Record<string, string>;
  providerCommands?: Record<string, string>;
  providers?: ProviderConfig[];
  fallbackPrecedence?: string[];
  depth: EscalationDepth;
}): EscalationPlan {
  if (input.depth.beyond128k >= MAX_BEYOND_128K_ESCALATIONS) {
    return { kind: "exhausted", reason: "beyond-128k-escalation-cap" };
  }
  if (input.localOnly) {
    return {
      kind: "local-only-overflow",
      errorCode: LOCAL_ONLY_OVERFLOW_ERROR_CODE,
      localOnly: true,
      leadRoute: "isabelle-decomposition",
      reason: "local-only context overflow beyond 128k",
    };
  }
  const runnerUp = selectCloudRunnerUp(input.evaluations, {
    providerModels: input.providerModels,
    providerCommands: input.providerCommands,
    providers: input.providers,
    fallbackPrecedence: input.fallbackPrecedence,
  });
  if (!runnerUp) {
    return { kind: "exhausted", reason: "no-cloud-runner-up" };
  }
  return {
    kind: "retry-cloud",
    providerId: runnerUp.providerId,
    providerKind: runnerUp.providerKind,
    ...(runnerUp.model ? { model: runnerUp.model } : {}),
    ...(runnerUp.command ? { command: runnerUp.command } : {}),
  };
}

export async function planThrashEscalation(input: {
  currentHost?: string | null;
  currentContextCap?: number | null;
  localHosts: LocalHostTarget[];
  localOnly: boolean;
  evaluations?: ProviderEvaluation[] | null;
  providerModels?: Record<string, string>;
  providerCommands?: Record<string, string>;
  providers?: ProviderConfig[];
  fallbackPrecedence?: string[];
  depth: EscalationDepth;
  jobId?: string;
  agentId?: string;
  agentName?: string;
  issueId?: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  pid?: number;
  stateDir?: string;
  now?: Date;
}): Promise<EscalationPlan> {
  const on128k = currentSeatIs128k({
    host: input.currentHost,
    contextCap: input.currentContextCap,
    localHosts: input.localHosts,
  });

  if (!on128k && input.depth.to128k < MAX_128K_ESCALATIONS) {
    const acquired = await acquire128kSeat({
      localHosts: input.localHosts,
      jobId: input.jobId,
      agentId: input.agentId,
      agentName: input.agentName,
      issueId: input.issueId,
      issueIdentifier: input.issueIdentifier,
      issueTitle: input.issueTitle,
      projectName: input.projectName,
      pid: input.pid,
      stateDir: input.stateDir,
      now: input.now,
    });
    if (acquired.ok && acquired.lease && acquired.host && acquired.seat) {
      return {
        kind: "retry-128k",
        host: acquired.host,
        seat: acquired.seat,
        model: acquired.model,
        lease: acquired.lease,
        ...(acquired.endpoint ? { endpoint: acquired.endpoint } : {}),
      };
    }
  }

  return planBeyond128k({
    localOnly: input.localOnly,
    evaluations: input.evaluations,
    providerModels: input.providerModels,
    providerCommands: input.providerCommands,
    providers: input.providers,
    fallbackPrecedence: input.fallbackPrecedence,
    depth: input.depth,
  });
}

export function loadEscalationPolicy(policyPath?: string): RouterPolicy | null {
  return policyPath ? readRouterPolicy(policyPath) : null;
}

const DEFAULT_GROK_ENDPOINT_ENV = "GROK_MODELS_BASE_URL";

export function bindEscalatedLocalHost(input: {
  target: LocalHostTarget | undefined;
  providerId: string;
  host: string;
  seat: number;
}): {
  ok: boolean;
  command?: string;
  model?: string;
  envOverrides?: Record<string, string>;
  secretEnvOverrides?: Record<string, string>;
  error?: string;
} {
  const target = input.target;
  const hasLocalBinding = Boolean(
    target &&
      (target.command ||
        target.useConfiguredProfile === true ||
        target.endpointEnv === DEFAULT_GROK_ENDPOINT_ENV),
  );
  if (!target || !hasLocalBinding) {
    return {
      ok: false,
      error: `local host "${input.host}" selected for 128k escalation without command, useConfiguredProfile, or endpointEnv="${DEFAULT_GROK_ENDPOINT_ENV}"`,
    };
  }
  let secretEnvOverrides: Record<string, string> | undefined;
  if (target.apiKeyEnv) {
    const secret = target.keyPath ? readPrivateFile(target.keyPath)?.trim() : null;
    if (!target.keyPath || !secret) {
      return {
        ok: false,
        error: `local host "${target.id}" specifies apiKeyEnv "${target.apiKeyEnv}" but keyPath is missing or unreadable`,
      };
    }
    secretEnvOverrides = { [target.apiKeyEnv]: secret };
  }
  const envOverrides: Record<string, string> = {
    ...(target.env ?? {}),
    PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: input.providerId || "local",
    PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: "local",
    PAPERCLIP_DYNAMIC_ROUTER_HOST: input.host,
    PAPERCLIP_DYNAMIC_ROUTER_SEAT: String(input.seat),
    PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: target.endpoint,
  };
  if (target.endpointEnv) envOverrides[target.endpointEnv] = target.endpoint;
  return {
    ok: true,
    ...(target.command ? { command: target.command } : {}),
    model: target.model,
    envOverrides,
    ...(secretEnvOverrides ? { secretEnvOverrides } : {}),
  };
}

