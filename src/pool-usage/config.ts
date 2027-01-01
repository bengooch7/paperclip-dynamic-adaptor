import { readFileSync } from "node:fs";
import {
  resolveHermesAuthPath,
  resolvePoolCapShadowPath,
  resolvePoolCapStatePath,
} from "./paths.js";
import type { PoolUsageConfig, PoolUsageProviderConfig } from "./types.js";

/**
 * pool-cap-switch polls on router-config.json `poolPollIntervalMs` (300000).
 * The snapshot export timer uses the same 300s cadence (`OnUnitActiveSec=300s`).
 */
export const POOL_USAGE_INTERVAL_MS = 300_000;

/**
 * Last-good billing stays usable for 30 minutes in pool-cap-switch. Cap backoff
 * at that same window so a long outage retries once per stale window, not faster.
 */
export const POOL_USAGE_BACKOFF_CAP_MS = 1_800_000;

export const DEFAULT_POOL_USAGE_PROVIDERS: PoolUsageProviderConfig[] = [{ id: "x-ultra" }];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseProviders(value: unknown): PoolUsageProviderConfig[] {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_POOL_USAGE_PROVIDERS;
  const providers: PoolUsageProviderConfig[] = [];
  for (const row of value) {
    if (typeof row === "string" && row.trim()) {
      providers.push({ id: row.trim() });
      continue;
    }
    const obj = asRecord(row);
    if (obj && typeof obj.id === "string" && obj.id.trim()) {
      providers.push({ id: obj.id.trim() });
    }
  }
  return providers.length > 0 ? providers : DEFAULT_POOL_USAGE_PROVIDERS;
}

function readConfigFile(filePath: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

function shadowFromEnv(env: NodeJS.ProcessEnv): boolean | null {
  const raw = typeof env.POOL_USAGE_SHADOW === "string" ? env.POOL_USAGE_SHADOW.trim() : "";
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return null;
}

export function loadPoolUsageConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileConfig?: Record<string, unknown> | null,
): PoolUsageConfig {
  const configPath = typeof env.POOL_USAGE_CONFIG === "string" ? env.POOL_USAGE_CONFIG.trim() : "";
  const file = fileConfig ?? (configPath ? readConfigFile(configPath) : null);
  const statePath =
    (typeof file?.statePath === "string" && file.statePath.trim()) || resolvePoolCapStatePath(env);
  const envShadow = shadowFromEnv(env);
  const fileShadow = typeof file?.shadow === "boolean" ? file.shadow : null;
  return {
    shadow: envShadow ?? fileShadow ?? true,
    providers: parseProviders(file?.providers),
    intervalMs:
      typeof file?.intervalMs === "number" && file.intervalMs > 0
        ? file.intervalMs
        : POOL_USAGE_INTERVAL_MS,
    backoffCapMs:
      typeof file?.backoffCapMs === "number" && file.backoffCapMs > 0
        ? file.backoffCapMs
        : POOL_USAGE_BACKOFF_CAP_MS,
    statePath,
    shadowPath:
      (typeof file?.shadowPath === "string" && file.shadowPath.trim()) ||
      resolvePoolCapShadowPath(statePath),
    authPath:
      (typeof file?.authPath === "string" && file.authPath.trim()) || resolveHermesAuthPath(env),
  };
}

/** Flip the single shadow switch. `shadow: false` writes the live ledger. */
export function outputPathFor(config: Pick<PoolUsageConfig, "shadow" | "statePath" | "shadowPath">): string {
  return config.shadow ? config.shadowPath : config.statePath;
}
