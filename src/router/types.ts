export type ProviderKind = "local" | "subscription" | "credits";

export type RouterMode = "smart" | "sub-pool" | "local-only";

export type Sensitivity = "no" | "unknown" | "yes";

export type CardSize = "light" | "general" | "deep" | "extreme";

export type WorkType =
  | "planning"
  | "research"
  | "web"
  | "review"
  | "build"
  | "fix"
  | "test"
  | "ops"
  | "general";

export type Priority = "low" | "medium" | "high" | "critical";

export type EffortLevel = "low" | "medium" | "high";

export type TriStateBool = boolean | undefined | null;

export interface CardClassification {
  id: string;
  identifier: string;
  contentHash: string;
  fullDescriptionRead?: boolean;
  issueUpdatedAt?: string | null;
  size: CardSize;
  estTokens: number;
  workType: WorkType;
  securityInfra: boolean;
  priority: Priority;
  sensitivity: Sensitivity;
  piiCategories: string[];
  turnBudget: number;
  source: string;
  classifiedAt: string;
}

export interface AgentRoutingOverrides {
  ignorePace?: TriStateBool;
  ignoreReserve?: TriStateBool;
  defaultTurnBudget?: number;
  minTurnBudget?: number;
  maxTurnBudget?: number;
}

export interface Job {
  id: string;
  mode: RouterMode;
  size?: CardSize;
  estTokens?: number;
  workType?: WorkType;
  priority?: Priority;
  securityInfra?: boolean;
  sensitivity?: Sensitivity;
  piiCategories?: string[];
  previousFailures?: number;
  /** Routing-only count from local timeouts and slow first tokens. */
  routingFailures?: number;
  turnBudget?: number;
  retryCount?: number;
  extra?: Record<string, string | number>;
  overrides?: AgentRoutingOverrides;
}

export interface ResolvedJobProfile {
  id: string;
  mode: RouterMode;
  size: CardSize;
  baseEstTokens: number;
  effectiveEstTokens: number;
  workType: WorkType;
  priority: Priority;
  securityInfra: boolean;
  sensitivity: Sensitivity;
  piiCategories: string[];
  previousFailures: number;
  routingFailures?: number;
  turnBudget: number;
  retryCount: number;
  source: string;
}

export interface LocalHostReading {
  id: string;
  endpoint: string;
  model: string;
  readAt: string;
  healthy: boolean;
  openSeats: number;
  totalSeats: number;
  contextCap: number;
  tokPerSec?: number | null;
  tokPerSecReadAt?: string | null;
}

export interface SubscriptionPoolReading {
  id: string;
  readAt: string;
  cycleStart: string;
  cycleDays?: number;
  remainingPercent: number | null;
  botUsedPercent?: number | null;
  extraCreditsRemaining?: number | null;
  rateLimitedUntil?: string | null;
}

export interface CreditsPoolReading {
  id: string;
  readAt: string;
  balance: number | null;
  rateLimitedUntil?: string | null;
}

export interface Snapshot {
  localHosts: LocalHostReading[];
  subscriptions: SubscriptionPoolReading[];
  credits: CreditsPoolReading[];
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  enabled?: boolean;
  /** Optional provider-specific cycle shares for subscription pools. */
  botSharePercent?: number;
  safetyBufferPercent?: number;
  extraCreditsMultiplier?: number;
}

export interface ChannelTriplet {
  local: number;
  subscription: number;
  credits: number;
  /** Optional per-provider overrides keyed by ProviderConfig.id. */
  byProvider?: Record<string, number>;
}

export interface StepBucket {
  /** Inclusive lower-bound breakpoint; matches the highest bucket where value >= minInclusive (or lowest bucket if below all breakpoints). */
  minInclusive: number;
  scores: ChannelTriplet;
}

export interface ScoreVariable {
  id: string;
  /** Input field on Job / ResolvedJobProfile (or job.extra[field]). */
  field:
    | "workType"
    | "size"
    | "priority"
    | "securityInfra"
    | "sensitivity"
    | "estTokens"
    | "effectiveEstTokens"
    | "previousFailures"
    | "turnBudget"
    | string;
  weight: number;
  discrete?: Record<string, ChannelTriplet>;
  buckets?: StepBucket[];
}

export interface EffortRule {
  size: CardSize;
  workType?: WorkType;
  effort: EffortLevel;
}

export interface RouterPolicy {
  providers: ProviderConfig[];
  variables: ScoreVariable[];
  fallbackPrecedence: string[];
  maxReadingAgeMs: number;
  maxTokPerSecAgeMs: number;
  minHighPriorityTokPerSec: number;
  localTrajectoryFactor: number;
  localTurnOverheadTokens: number;
  sensitiveLocalBoost: number;
  useExtraCredits: boolean;
  ignorePace: boolean;
  ignoreReserve: boolean;
  deferOnPoolGate?: boolean;
  defaultBotSharePercent: number;
  defaultSafetyBufferPercent: number;
  defaultExtraCreditsMultiplier: number;
  maxTurnBudget: number;
  maxRetries: number;
  cooldownMs: number;
  /** Local run whose first model output takes longer than this counts as a routing failure (default 120000). */
  slowFirstTokenMs?: number;
  /** Seconds a local host is skipped after one of its runs timed out or was slow to first token (default 300; 0 disables). */
  localHostCooldownSeconds?: number;
  effortRules: EffortRule[];
}

export interface PaceEvaluation {
  providerId: string;
  elapsedDays: number;
  decay: number;
  lockedReserve: number;
  paceTarget: number;
  multiplier: number;
  stale: boolean;
  rateLimited: boolean;
  usingExtraCredits: boolean;
  reason: string;
}

export interface ProviderEvaluation {
  id: string;
  kind: ProviderKind;
  mask: 0 | 1;
  maskReason: string;
  paceMultiplier: number;
  weightedAverage: number;
  finalScore: number;
}

export type Decision =
  | {
      kind: "run";
      providerId: string;
      providerKind: ProviderKind;
      selectedHost?: LocalHostReading;
      selectedSeat?: number;
      selectedModel?: string;
      effort: EffortLevel;
      turnBudget: number;
      usedFallback: boolean;
      reason: string;
      evaluations: ProviderEvaluation[];
      pace: PaceEvaluation[];
      profile: ResolvedJobProfile;
    }
  | {
      kind: "wait";
      cooldownMs: number;
      reason: string;
      evaluations: ProviderEvaluation[];
      pace: PaceEvaluation[];
      profile: ResolvedJobProfile;
    }
  | {
      kind: "hold";
      reason: string;
      evaluations: ProviderEvaluation[];
      pace: PaceEvaluation[];
      profile: ResolvedJobProfile;
    };
