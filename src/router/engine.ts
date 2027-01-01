import { resolveJobProfile } from "./classification-store.js";
import { computeSubscriptionPaceMultiplier, resolveBoolOverride } from "./pace.js";
import type {
  CardClassification,
  CardSize,
  ChannelTriplet,
  Decision,
  EffortLevel,
  Job,
  LocalHostReading,
  PaceEvaluation,
  ProviderConfig,
  ProviderEvaluation,
  ResolvedJobProfile,
  RouterPolicy,
  ScoreVariable,
  Snapshot,
  WorkType,
} from "./types.js";

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isFresh(iso: string | null | undefined, nowMs: number, maxAgeMs: number): boolean {
  const ms = parseMs(iso);
  if (ms === null) return false;
  const age = nowMs - ms;
  return age >= 0 && age <= Math.max(0, maxAgeMs);
}

function comparableTokPerSec(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function hasLiveTokPerSecTimestamp(iso: string | null | undefined): boolean {
  return typeof iso === "string" && iso.trim().length > 0;
}

/**
 * High/critical cards need a speed signal when one exists, but idle llama.cpp
 * `/slots` payloads often omit tok/s entirely. Missing tok/s is not treated as slow.
 *
 * Rules:
 * 1. Non-finite tokPerSec (NaN / ±Infinity) is invalid and rejected
 * 2. A live reading (tokPerSecReadAt present) must be fresh and meet the floor
 * 3. A configured baseline (tokPerSec present, tokPerSecReadAt absent) must meet the floor
 * 4. Genuinely absent tokPerSec (null/undefined) stays eligible
 */
function meetsHighPriorityTokPerSec(
  host: LocalHostReading,
  policy: RouterPolicy,
  nowMs: number,
): boolean {
  const minTps = Number(policy.minHighPriorityTokPerSec);
  if (!(minTps > 0)) return true;

  const raw = host.tokPerSec as unknown;
  if (raw === null || raw === undefined || raw === "") return true;

  const n = Number(raw);
  if (!Number.isFinite(n)) return false;

  if (hasLiveTokPerSecTimestamp(host.tokPerSecReadAt)) {
    if (!isFresh(host.tokPerSecReadAt, nowMs, policy.maxTokPerSecAgeMs)) return false;
  }
  return n >= minTps;
}

export function selectEffort(
  size: CardSize,
  workType: WorkType,
  policy: RouterPolicy,
): EffortLevel {
  const rules = Array.isArray(policy?.effortRules) ? policy.effortRules : [];
  const exact = rules.find((r) => r && r.size === size && r.workType === workType);
  if (exact) return exact.effort;
  const bySize = rules.find((r) => r && r.size === size && !r.workType);
  if (bySize) return bySize.effort;
  return size === "light" ? "low" : "medium";
}

function selectEligibleLocalHosts(
  profile: ResolvedJobProfile,
  snapshot: Snapshot,
  policy: RouterPolicy,
  nowMs: number,
): LocalHostReading[] {
  const needsHighSpeed = profile.priority === "high" || profile.priority === "critical";
  const hosts = Array.isArray(snapshot.localHosts) ? snapshot.localHosts : [];

  const eligible = hosts.filter((host) => {
    if (!host || !host.healthy) return false;
    if (!isFresh(host.readAt, nowMs, policy.maxReadingAgeMs)) return false;
    if (!(Number(host.openSeats) > 0)) return false;
    if (!(Number(host.contextCap) >= profile.effectiveEstTokens)) return false;
    if (needsHighSpeed && !meetsHighPriorityTokPerSec(host, policy, nowMs)) return false;
    return true;
  });

  // Rank by: free seats desc, live tok/s desc, smallest sufficient context slack asc.
  return eligible.sort((a, b) => {
    const seatDiff = b.openSeats - a.openSeats;
    if (seatDiff !== 0) return seatDiff;
    const tpsDiff = comparableTokPerSec(b.tokPerSec) - comparableTokPerSec(a.tokPerSec);
    if (tpsDiff !== 0) return tpsDiff;
    return (a.contextCap - profile.effectiveEstTokens) - (b.contextCap - profile.effectiveEstTokens);
  });
}

function resolveVariableTriplet(
  variable: ScoreVariable,
  profile: ResolvedJobProfile,
  job: Job,
): ChannelTriplet | null {
  let raw: unknown;
  if (variable.field in profile) {
    raw = (profile as unknown as Record<string, unknown>)[variable.field];
  } else if (job.extra && variable.field in job.extra) {
    raw = job.extra[variable.field];
  } else {
    return null;
  }

  if (
    variable.field === "previousFailures" &&
    !variable.discrete &&
    Array.isArray(variable.buckets) &&
    profile.routingFailures !== undefined
  ) {
    raw = Math.max(profile.previousFailures, profile.routingFailures);
  }

  if (variable.discrete) {
    const key = String(raw);
    return variable.discrete[key] ?? variable.discrete.default ?? null;
  }

  if (Array.isArray(variable.buckets) && variable.buckets.length > 0) {
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    const sorted = [...variable.buckets].sort((a, b) => a.minInclusive - b.minInclusive);
    let chosen = sorted[0].scores;
    for (const bucket of sorted) {
      if (num >= bucket.minInclusive) chosen = bucket.scores;
      else break;
    }
    return chosen;
  }

  return null;
}

function precedenceIndex(providerId: string, precedence: string[]): number {
  const idx = precedence.indexOf(providerId);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

function scoreProviderFromTriplet(triplet: ChannelTriplet, provider: ProviderConfig): number {
  if (triplet.byProvider && provider.id in triplet.byProvider) {
    return clamp(Number(triplet.byProvider[provider.id]), 0, 255);
  }
  return clamp(Number(triplet[provider.kind]), 0, 255);
}

const POOL_GATE_BLOCK_REASONS = new Set([
  "reserve-locked",
  "exhausted",
  "rate-limited",
  "extra-credits-disabled",
]);

/**
 * Pure deterministic multi-provider router (zero I/O, never throws).
 * Generalized from the 3-channel RGB router algorithm to N named providers
 * across "local", "subscription", and "credits" kinds.
 */
export function route(
  job: Job,
  snapshot: Snapshot,
  policy: RouterPolicy,
  now: Date = new Date(),
  classification?: CardClassification | null,
): Decision {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const profile = resolveJobProfile(job, classification, {
    trajectoryFactor: policy.localTrajectoryFactor,
    turnOverheadTokens: policy.localTurnOverheadTokens,
    maxTurnBudget: policy.maxTurnBudget,
  });
  const effort = selectEffort(profile.size, profile.workType, policy);
  const providers = (Array.isArray(policy.providers) ? policy.providers : []).filter(
    (p) => p && p.enabled !== false,
  );
  const precedence = Array.isArray(policy.fallbackPrecedence) ? policy.fallbackPrecedence : [];
  const eligibleLocalHosts = selectEligibleLocalHosts(profile, snapshot ?? { localHosts: [], subscriptions: [], credits: [] }, policy, nowMs);
  const safeSubscriptions = Array.isArray(snapshot?.subscriptions) ? snapshot.subscriptions : [];
  const safeCredits = Array.isArray(snapshot?.credits) ? snapshot.credits : [];
  const ignoreReserve = resolveBoolOverride(job.overrides?.ignoreReserve, policy.ignoreReserve);

  const paceList: PaceEvaluation[] = [];
  const weightedSums = new Map<string, number>();
  let totalWeight = 0;

  for (const provider of providers) weightedSums.set(provider.id, 0);

  for (const variable of Array.isArray(policy.variables) ? policy.variables : []) {
    const w = clamp(Number(variable?.weight ?? 0), 0, 2);
    if (w === 0) continue;
    const triplet = resolveVariableTriplet(variable, profile, job);
    if (!triplet) continue;
    totalWeight += w;
    for (const provider of providers) {
      const prev = weightedSums.get(provider.id) ?? 0;
      weightedSums.set(provider.id, prev + scoreProviderFromTriplet(triplet, provider) * w);
    }
  }

  const evaluations: ProviderEvaluation[] = providers.map((provider) => {
    let mask: 0 | 1 = 1;
    let maskReason = "eligible";
    let paceMultiplier = 1;

    // Stage 1: mode constraints
    if (profile.mode === "local-only" && provider.kind !== "local") {
      mask = 0;
      maskReason = "mode-local-only";
    } else if (profile.mode === "sub-pool" && provider.kind !== "subscription") {
      mask = 0;
      maskReason = "mode-sub-pool";
    }

    // Stage 1 hard gates + Stage 2 pace multiplier
    if (mask === 1) {
      if (provider.kind === "local") {
        if (eligibleLocalHosts.length === 0) {
          mask = 0;
          maskReason = "no-eligible-local-host";
        }
      } else if (provider.kind === "subscription") {
        const subReading = safeSubscriptions.find((s) => s && s.id === provider.id);
        const pace = computeSubscriptionPaceMultiplier(
          provider,
          subReading,
          policy,
          nowDate,
          job.overrides,
        );
        paceList.push(pace);

        if (pace.rateLimited) {
          mask = 0;
          maskReason = "rate-limited";
          paceMultiplier = 0;
        } else if (profile.mode === "sub-pool") {
          // In sub-pool mode, pace never alters the pick, but stale/exhausted/reserve-locked fail closed.
          if (pace.stale && !ignoreReserve) {
            mask = 0;
            maskReason = "stale-pool";
            paceMultiplier = 0;
          } else if (pace.reason === "reserve-locked" || pace.reason === "exhausted" || pace.reason === "extra-credits-disabled") {
            mask = 0;
            maskReason = pace.reason;
            paceMultiplier = 0;
          } else {
            paceMultiplier = 1;
          }
        } else if (pace.multiplier <= 0) {
          mask = 0;
          maskReason = pace.reason;
          paceMultiplier = 0;
        } else {
          paceMultiplier = pace.multiplier;
        }
      } else if (provider.kind === "credits") {
        if (profile.sensitivity !== "no") {
          mask = 0;
          maskReason = `sensitivity-${profile.sensitivity}`;
        } else {
          const credReading = safeCredits.find((c) => c && c.id === provider.id);
          const limitedUntil = parseMs(credReading?.rateLimitedUntil);
          if (!credReading || !isFresh(credReading.readAt, nowMs, policy.maxReadingAgeMs)) {
            mask = 0;
            maskReason = "stale-credits";
          } else if (limitedUntil !== null && limitedUntil > nowMs) {
            mask = 0;
            maskReason = "rate-limited";
          } else if (!(Number(credReading.balance) > 0)) {
            mask = 0;
            maskReason = "credits-exhausted";
          }
        }
      }
    }

    const baseAvg = totalWeight > 0 ? (weightedSums.get(provider.id) ?? 0) / totalWeight : 0;
    const boostedAvg =
      provider.kind === "local" && profile.sensitivity !== "no"
        ? clamp(baseAvg + Math.max(0, policy.sensitiveLocalBoost), 0, 255)
        : baseAvg;
    const finalScore = mask * clamp(paceMultiplier * boostedAvg, 0, 255);

    return {
      id: provider.id,
      kind: provider.kind,
      mask,
      maskReason,
      paceMultiplier,
      weightedAverage: Number(boostedAvg.toFixed(3)),
      finalScore: Number(finalScore.toFixed(3)),
    };
  });

  // Stage 4: highest final score wins (tie-break by fallbackPrecedence).
  const positive = evaluations
    .filter((e) => e.finalScore > 0)
    .sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      return precedenceIndex(a.id, precedence) - precedenceIndex(b.id, precedence);
    });

  // Pool-gate defer: if a subscription pool gate blocked the intended/preferred subscription
  // route (e.g. repeated failures shifted score toward x-ultra, or policy.deferOnPoolGate is
  // enabled and subscription outscores any remaining candidate), defer the wake instead of
  // spilling/escalating to a weaker provider or holding.
  const poolGateBlockedSubs = evaluations.filter(
    (e) => e.kind === "subscription" && e.mask === 0 && POOL_GATE_BLOCK_REASONS.has(e.maskReason),
  );
  const topBlockedSub = [...poolGateBlockedSubs].sort((a, b) => b.weightedAverage - a.weightedAverage)[0] ?? null;
  const deferCooldownMs = Math.max(0, Math.floor(Number(policy.cooldownMs ?? 60_000)));
  if (topBlockedSub && profile.mode !== "local-only") {
    const bestPositive = positive[0] ?? null;
    const subPreferredOverWinner =
      !bestPositive || topBlockedSub.weightedAverage > bestPositive.weightedAverage;
    let deferForPoolGate =
      (policy.deferOnPoolGate === true && subPreferredOverWinner) ||
      (profile.previousFailures >= 1 && policy.deferOnPoolGate !== false && subPreferredOverWinner);
    if (deferForPoolGate && (profile.routingFailures ?? 0) > profile.previousFailures) {
      // A routing-only penalty must not make a pool-gated card wait. Keep the
      // deferral only if the card would also have deferred without that penalty.
      const unpenalized = route({ ...job, routingFailures: 0 }, snapshot, policy, now, classification);
      deferForPoolGate =
        unpenalized.kind === "wait" && unpenalized.reason.startsWith("pool-gate-deferred:");
    }
    if (deferForPoolGate) {
      return {
        kind: "wait",
        cooldownMs: deferCooldownMs,
        reason: `pool-gate-deferred:${topBlockedSub.maskReason}`,
        evaluations,
        pace: paceList,
        profile,
      };
    }
  }

  if (positive.length > 0) {
    const winner = positive[0];
    const selectedHost = winner.kind === "local" ? eligibleLocalHosts[0] : undefined;
    return {
      kind: "run",
      providerId: winner.id,
      providerKind: winner.kind,
      ...(selectedHost ? { selectedHost, selectedModel: selectedHost.model } : {}),
      effort,
      turnBudget: profile.turnBudget,
      usedFallback: false,
      reason: "highest-score",
      evaluations,
      pace: paceList,
      profile,
    };
  }

  // Stage 5: all-zero fallback walk along fallbackPrecedence.
  const eligibleById = new Map(evaluations.filter((e) => e.mask === 1).map((e) => [e.id, e]));
  for (const id of precedence) {
    const candidate = eligibleById.get(id);
    if (!candidate) continue;
    const selectedHost = candidate.kind === "local" ? eligibleLocalHosts[0] : undefined;
    return {
      kind: "run",
      providerId: candidate.id,
      providerKind: candidate.kind,
      ...(selectedHost ? { selectedHost, selectedModel: selectedHost.model } : {}),
      effort,
      turnBudget: profile.turnBudget,
      usedFallback: true,
      reason: "all-zero-fallback",
      evaluations,
      pace: paceList,
      profile,
    };
  }

  if (topBlockedSub && profile.mode !== "local-only" && policy.deferOnPoolGate === true) {
    return {
      kind: "wait",
      cooldownMs: deferCooldownMs,
      reason: `pool-gate-deferred:${topBlockedSub.maskReason}`,
      evaluations,
      pace: paceList,
      profile,
    };
  }

  const maxRetries = Math.max(0, Math.floor(Number(policy.maxRetries ?? 2)));
  if (profile.retryCount < maxRetries) {
    return {
      kind: "wait",
      cooldownMs: deferCooldownMs,
      reason: "no-eligible-provider",
      evaluations,
      pace: paceList,
      profile,
    };
  }

  return {
    kind: "hold",
    reason: "retry-cap-exhausted",
    evaluations,
    pace: paceList,
    profile,
  };
}
