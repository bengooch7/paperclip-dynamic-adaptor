import { describe, expect, it } from "vitest";
import { computeSubscriptionPaceMultiplier } from "./pace.js";
import { route, selectEffort } from "./engine.js";
import type { RouterPolicy, Snapshot } from "./types.js";

const NOW = new Date("2026-12-22T18:00:00.000Z");
const FRESH = "2026-12-22T17:58:00.000Z";
const STALE = "2026-12-22T16:00:00.000Z";
const CYCLE_START = "2026-12-19T18:00:00.000Z"; // 3 days elapsed of 7

function basePolicy(overrides: Partial<RouterPolicy> = {}): RouterPolicy {
  return {
    providers: [
      { id: "local", kind: "local" },
      { id: "sub-primary", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
      { id: "credits", kind: "credits" },
    ],
    fallbackPrecedence: ["sub-primary", "local", "credits"],
    maxReadingAgeMs: 900_000,
    maxTokPerSecAgeMs: 300_000,
    minHighPriorityTokPerSec: 30,
    localTrajectoryFactor: 1.5,
    localTurnOverheadTokens: 500,
    sensitiveLocalBoost: 80,
    useExtraCredits: true,
    ignorePace: false,
    ignoreReserve: false,
    defaultBotSharePercent: 30,
    defaultSafetyBufferPercent: 10,
    defaultExtraCreditsMultiplier: 1.0,
    maxTurnBudget: 60,
    maxRetries: 2,
    cooldownMs: 60_000,
    variables: [
      {
        id: "workType",
        field: "workType",
        weight: 1.0,
        discrete: {
          ops: { local: 200, subscription: 120, credits: 80 },
          build: { local: 120, subscription: 210, credits: 140 },
          research: { local: 100, subscription: 140, credits: 220 },
          default: { local: 140, subscription: 140, credits: 140 },
        },
      },
      {
        id: "previousFailures",
        field: "previousFailures",
        weight: 1.0,
        buckets: [
          { minInclusive: 0, scores: { local: 180, subscription: 140, credits: 100 } },
          { minInclusive: 2, scores: { local: 40, subscription: 220, credits: 200 } },
        ],
      },
    ],
    effortRules: [
      { size: "light", effort: "low" },
      { size: "general", effort: "medium" },
      { size: "deep", effort: "high" },
      { size: "extreme", effort: "high" },
    ],
    ...overrides,
  };
}

function baseSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    localHosts: [
      {
        id: "host-a",
        endpoint: "http://127.0.0.1:8080/v1",
        model: "local-15b",
        readAt: FRESH,
        healthy: true,
        openSeats: 2,
        totalSeats: 4,
        contextCap: 65536,
        tokPerSec: 85,
        tokPerSecReadAt: FRESH,
      },
      {
        id: "host-b",
        endpoint: "http://127.0.0.1:8081/v1",
        model: "local-15b-alt",
        readAt: FRESH,
        healthy: true,
        openSeats: 1,
        totalSeats: 2,
        contextCap: 65536,
        tokPerSec: 45,
        tokPerSecReadAt: FRESH,
      },
    ],
    subscriptions: [
      {
        id: "sub-primary",
        readAt: FRESH,
        cycleStart: CYCLE_START,
        remainingPercent: 80,
        botUsedPercent: 10,
        extraCreditsRemaining: 0,
      },
    ],
    credits: [
      {
        id: "credits",
        readAt: FRESH,
        balance: 25,
      },
    ],
    ...overrides,
  };
}

describe("dynamic router engine", () => {
  it("routes sensitive or unknown cards away from credits and boosts local", () => {
    const decision = route(
      { id: "j-1", mode: "smart", size: "light", workType: "research", sensitivity: "yes" },
      baseSnapshot(),
      basePolicy(),
      NOW,
    );
    expect(decision.kind).toBe("run");
    if (decision.kind === "run") {
      const creditsEval = decision.evaluations.find((e) => e.id === "credits");
      expect(creditsEval?.mask).toBe(0);
      expect(creditsEval?.maskReason).toBe("sensitivity-yes");
      expect(decision.providerId).toBe("local");
      expect(decision.selectedHost?.id).toBe("host-a");
    }

    const unknownSens = route(
      { id: "j-2", mode: "smart", size: "light", workType: "research" },
      baseSnapshot(),
      basePolicy(),
      NOW,
    );
    if (unknownSens.kind === "run") {
      expect(unknownSens.evaluations.find((e) => e.id === "credits")?.mask).toBe(0);
      expect(unknownSens.evaluations.find((e) => e.id === "credits")?.maskReason).toBe("sensitivity-unknown");
    }
  });

  it("allows credits when sensitivity is explicitly no and balance is positive", () => {
    const snap = baseSnapshot({
      localHosts: [],
      subscriptions: [{ id: "sub-primary", readAt: FRESH, cycleStart: CYCLE_START, remainingPercent: 0 }],
    });
    const decision = route(
      { id: "j-3", mode: "smart", size: "light", workType: "research", sensitivity: "no" },
      snap,
      basePolicy(),
      NOW,
    );
    expect(decision.kind).toBe("run");
    if (decision.kind === "run") {
      expect(decision.providerId).toBe("credits");
      expect(decision.providerKind).toBe("credits");
    }
  });

  it("locks subscription pool at reserve threshold unless ignoreReserve is true", () => {
    const policy = basePolicy();
    const locked = computeSubscriptionPaceMultiplier(
      policy.providers[1],
      { id: "sub-primary", readAt: FRESH, cycleStart: CYCLE_START, remainingPercent: 25, botUsedPercent: 10 },
      policy,
      NOW,
    );
    expect(locked.multiplier).toBe(0);
    expect(locked.reason).toBe("reserve-locked");

    const overridden = computeSubscriptionPaceMultiplier(
      policy.providers[1],
      { id: "sub-primary", readAt: FRESH, cycleStart: CYCLE_START, remainingPercent: 25, botUsedPercent: 10 },
      policy,
      NOW,
      { ignoreReserve: true, ignorePace: true },
    );
    expect(overridden.multiplier).toBe(1);
    expect(overridden.reason).toBe("ignore-pace");
  });

  it("applies 48-hour end-of-cycle decay to release reserves smoothly", () => {
    const policy = basePolicy();
    const endOfCycle = new Date("2026-12-26T18:00:00.000Z"); // 7 days elapsed
    const reading = {
      id: "sub-primary",
      readAt: endOfCycle.toISOString(),
      cycleStart: CYCLE_START,
      remainingPercent: 5,
      botUsedPercent: 0,
    };
    const res = computeSubscriptionPaceMultiplier(policy.providers[1], reading, policy, endOfCycle);
    expect(res.decay).toBe(0);
    expect(res.lockedReserve).toBe(0);
    expect(res.multiplier).toBeGreaterThan(0);
  });

  it("respects useExtraCredits=false and HTTP 429 rate limits", () => {
    const policyNoExtra = basePolicy({ useExtraCredits: false });
    const extraRes = computeSubscriptionPaceMultiplier(
      policyNoExtra.providers[1],
      {
        id: "sub-primary",
        readAt: FRESH,
        cycleStart: CYCLE_START,
        remainingPercent: 0,
        extraCreditsRemaining: 100,
      },
      policyNoExtra,
      NOW,
    );
    expect(extraRes.multiplier).toBe(0);
    expect(extraRes.reason).toBe("extra-credits-disabled");

    const limitedRes = computeSubscriptionPaceMultiplier(
      policyNoExtra.providers[1],
      {
        id: "sub-primary",
        readAt: FRESH,
        cycleStart: CYCLE_START,
        remainingPercent: 90,
        rateLimitedUntil: "2026-12-22T18:30:00.000Z",
      },
      policyNoExtra,
      NOW,
    );
    expect(limitedRes.rateLimited).toBe(true);
    expect(limitedRes.multiplier).toBe(0);
  });

  it("fails closed in sub-pool mode when snapshot is stale and never spills to local or credits", () => {
    const snap = baseSnapshot({
      subscriptions: [{ id: "sub-primary", readAt: STALE, cycleStart: CYCLE_START, remainingPercent: 90 }],
    });
    const waitDecision = route(
      { id: "j-4", mode: "sub-pool", size: "light", sensitivity: "no", retryCount: 0 },
      snap,
      basePolicy(),
      NOW,
    );
    expect(waitDecision.kind).toBe("wait");

    const holdDecision = route(
      { id: "j-5", mode: "sub-pool", size: "light", sensitivity: "no", retryCount: 2 },
      snap,
      basePolicy(),
      NOW,
    );
    expect(holdDecision.kind).toBe("hold");
  });

  it("supports N named providers (local + two subscriptions + credits)", () => {
    const multiPolicy = basePolicy({
      providers: [
        { id: "local", kind: "local" },
        { id: "sub-a", kind: "subscription", botSharePercent: 20, safetyBufferPercent: 10 },
        { id: "sub-b", kind: "subscription", botSharePercent: 20, safetyBufferPercent: 10 },
        { id: "credits", kind: "credits" },
      ],
      fallbackPrecedence: ["sub-b", "sub-a", "local", "credits"],
      variables: [
        {
          id: "workType",
          field: "workType",
          weight: 1.0,
          discrete: {
            build: {
              local: 80,
              subscription: 140,
              credits: 100,
              byProvider: { "sub-a": 100, "sub-b": 240 },
            },
          },
        },
      ],
    });
    const multiSnap = baseSnapshot({
      subscriptions: [
        { id: "sub-a", readAt: FRESH, cycleStart: CYCLE_START, remainingPercent: 75, botUsedPercent: 5 },
        { id: "sub-b", readAt: FRESH, cycleStart: CYCLE_START, remainingPercent: 85, botUsedPercent: 5 },
      ],
    });
    const decision = route(
      { id: "j-6", mode: "smart", size: "general", workType: "build", sensitivity: "yes" },
      multiSnap,
      multiPolicy,
      NOW,
    );
    expect(decision.kind).toBe("run");
    if (decision.kind === "run") {
      expect(decision.providerId).toBe("sub-b");
    }
  });

  it("filters local hosts by trajectory context cap and live high-priority tok/s", () => {
    const snap = baseSnapshot({
      localHosts: [
        {
          id: "host-fast-stale",
          endpoint: "http://127.0.0.1:8080/v1",
          model: "local-15b",
          readAt: FRESH,
          healthy: true,
          openSeats: 2,
          totalSeats: 2,
          contextCap: 65536,
          tokPerSec: 90,
          tokPerSecReadAt: STALE,
        },
        {
          id: "host-slow",
          endpoint: "http://127.0.0.1:8081/v1",
          model: "local-15b",
          readAt: FRESH,
          healthy: true,
          openSeats: 2,
          totalSeats: 2,
          contextCap: 65536,
          tokPerSec: 15,
          tokPerSecReadAt: FRESH,
        },
      ],
    });
    const d = route(
      { id: "j-7", mode: "local-only", size: "light", priority: "high", retryCount: 0 },
      snap,
      basePolicy({ minHighPriorityTokPerSec: 30 }),
      NOW,
    );
    expect(d.kind).toBe("wait");
  });

  it("uses selectEffort rules and all-zero fallback precedence walk", () => {
    const policy = basePolicy({
      variables: [],
    });
    expect(selectEffort("light", "ops", policy)).toBe("low");
    expect(selectEffort("deep", "build", policy)).toBe("high");
    const d = route(
      { id: "j-8", mode: "smart", size: "general", workType: "ops", sensitivity: "no" },
      baseSnapshot(),
      policy,
      NOW,
    );
    expect(d.kind).toBe("run");
    if (d.kind === "run") {
      expect(d.usedFallback).toBe(true);
      expect(d.providerId).toBe("sub-primary");
    }
  });

  it("never throws when effortRules or optional snapshot arrays are omitted", () => {
    const partialPolicy = { ...basePolicy(), effortRules: undefined } as unknown as RouterPolicy;
    const partialSnapshot = {} as unknown as Snapshot;
    expect(() =>
      route({ id: "j-9", mode: "smart", size: "light", sensitivity: "no" }, partialSnapshot, partialPolicy, NOW),
    ).not.toThrow();
    const d = route({ id: "j-9", mode: "smart", size: "light", sensitivity: "no" }, partialSnapshot, partialPolicy, NOW);
    expect(d.kind).toBe("wait");
  });
});
