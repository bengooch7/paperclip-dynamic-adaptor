/** Provider-neutral pool reading. Math stays in callers; providers only fetch. */
export interface PoolUsageReading {
  usedPercent: number;
  windowStart: string | null;
  windowEnd: string | null;
  resetsAt: string | null;
  fetchedAt: string;
}

export interface PoolUsageLastGood {
  percent: number;
  fetchedAt: string;
}

export interface PoolUsageProduct {
  product: string;
  usagePercent: number;
}

export interface PoolUsageFetchResult {
  ok: boolean;
  reading: PoolUsageReading | null;
  lastGood: PoolUsageLastGood | null;
  status: number;
  reason: string;
  products: PoolUsageProduct[];
  prepaidUsd: number | null;
  fetchedAt: string;
}

export interface PoolUsageProvider {
  readonly id: string;
  fetch(): Promise<PoolUsageFetchResult>;
}

export interface PoolUsageProviderConfig {
  id: string;
}

export interface PoolUsageConfig {
  /** When true (the default), write the shadow file and never the live ledger. */
  shadow: boolean;
  providers: PoolUsageProviderConfig[];
  intervalMs: number;
  backoffCapMs: number;
  statePath: string;
  shadowPath: string;
  authPath: string;
}
