import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  loadPoolUsageConfig,
  outputPathFor,
  POOL_USAGE_BACKOFF_CAP_MS,
  POOL_USAGE_INTERVAL_MS,
} from "./config.js";
import { holdExclusiveLock } from "./file-lock.js";
import { createProviders } from "./registry.js";
import {
  billingFieldsFromFetch,
  DEFAULT_BILLING_POOL,
  diffOwnedBillingFields,
  mergeOwnedBillingFields,
  readLastGoodFromState,
  readStateFile,
  readStateFileResult,
  writeOwnedBillingState,
} from "./state.js";
import type { PoolUsageConfig, PoolUsageFetchResult, PoolUsageProvider } from "./types.js";

export interface RefreshLoopHandle {
  start: () => void;
  stop: () => void;
  tick: () => Promise<RefreshTickResult>;
  isRunning: () => boolean;
}

export interface RefreshTickResult {
  skipped: boolean;
  reason?: string;
  results: Record<string, PoolUsageFetchResult>;
  wrotePath: string | null;
  diffs: Array<{ path: string; live: unknown; shadow: unknown }>;
  nextDelayMs: number;
}

export interface RefreshLoopOptions {
  config?: PoolUsageConfig;
  providers?: PoolUsageProvider[];
  now?: () => Date;
  log?: (message: string) => void;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export function nextBackoffMs(
  consecutiveFailures: number,
  intervalMs = POOL_USAGE_INTERVAL_MS,
  capMs = POOL_USAGE_BACKOFF_CAP_MS,
): number {
  if (consecutiveFailures <= 0) return intervalMs;
  const delay = intervalMs * 2 ** (consecutiveFailures - 1);
  return Math.min(capMs, delay);
}

export function createRefreshLoop(options: RefreshLoopOptions = {}): RefreshLoopHandle {
  const log = options.log ?? ((message: string) => console.error(message));
  const now = options.now ?? (() => new Date());
  const setTimeoutFn = options.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
  const config = options.config ?? loadPoolUsageConfig();

  let inFlight = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;

  const providers =
    options.providers ??
    createProviders(config.providers, {
      authPath: config.authPath,
      readLastGood: () => readLastGoodFromState(readStateFile(config.statePath), DEFAULT_BILLING_POOL),
      log,
      allowTokenRefresh: config.shadow !== true,
    });

  async function tick(): Promise<RefreshTickResult> {
    if (inFlight) {
      return {
        skipped: true,
        reason: "single-flight",
        results: {},
        wrotePath: null,
        diffs: [],
        nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
      };
    }
    inFlight = true;
    const results: Record<string, PoolUsageFetchResult> = {};
    mkdirSync(path.dirname(config.statePath), { recursive: true });
    const lockPath = path.join(path.dirname(config.statePath), "pool-cap-state.lock");
    const release = await holdExclusiveLock(lockPath, 0);
    if (!release) {
      inFlight = false;
      log(`pool-usage refresh skipped: pool-cap-state.lock held`);
      return {
        skipped: true,
        reason: "lock-held",
        results: {},
        wrotePath: null,
        diffs: [],
        nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
      };
    }
    try {
      for (const provider of providers) {
        results[provider.id] = await provider.fetch();
      }
      const primary = results[DEFAULT_BILLING_POOL] ?? results[providers[0]?.id ?? ""];
      if (config.shadow && primary?.reason === "token-expired") {
        log(`pool-usage shadow skip: token expired, tick not written`);
        return {
          skipped: true,
          reason: "token-expired",
          results,
          wrotePath: null,
          diffs: [],
          nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
        };
      }
      if (!primary) {
        consecutiveFailures += 1;
        return {
          skipped: false,
          reason: "no-provider",
          results,
          wrotePath: null,
          diffs: [],
          nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
        };
      }

      const liveRead = readStateFileResult(config.statePath);
      if (liveRead.status === "unreadable") {
        consecutiveFailures += 1;
        log(`pool-usage refresh skipped: ${config.statePath} exists but cannot be parsed`);
        return {
          skipped: false,
          reason: "state-unreadable",
          results,
          wrotePath: null,
          diffs: [],
          nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
        };
      }
      const live = liveRead.status === "ok" ? liveRead.value : null;
      const fields = billingFieldsFromFetch(primary, live, DEFAULT_BILLING_POOL, now().toISOString());
      const merged = mergeOwnedBillingFields(live, fields, DEFAULT_BILLING_POOL);
      const target = outputPathFor(config);
      // Shadow writes the same owned-field shape to a sibling file. Live mode
      // read-modify-writes pool-cap-state.json and preserves every other key.
      writeOwnedBillingState(target, merged);

      const diffs = config.shadow ? diffOwnedBillingFields(live, merged, DEFAULT_BILLING_POOL) : [];
      if (config.shadow) {
        if (diffs.length === 0) {
          log(`pool-usage shadow: no field diffs against ${config.statePath}`);
        } else {
          for (const diff of diffs) {
            log(
              `pool-usage shadow diff ${diff.path}: live=${JSON.stringify(diff.live)} shadow=${JSON.stringify(diff.shadow)}`,
            );
          }
        }
      }

      consecutiveFailures = primary.ok ? 0 : consecutiveFailures + 1;
      return {
        skipped: false,
        results,
        wrotePath: target,
        diffs,
        nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
      };
    } catch (error) {
      consecutiveFailures += 1;
      log(`pool-usage refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      return {
        skipped: false,
        reason: "error",
        results,
        wrotePath: null,
        diffs: [],
        nextDelayMs: nextBackoffMs(consecutiveFailures, config.intervalMs, config.backoffCapMs),
      };
    } finally {
      await release();
      inFlight = false;
    }
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    timer = setTimeoutFn(() => {
      void tick().then((result) => {
        schedule(result.nextDelayMs);
      });
    }, delayMs);
    timer.unref?.();
  }

  return {
    tick,
    isRunning: () => inFlight,
    stop: () => {
      stopped = true;
      if (timer) clearTimeoutFn(timer);
      timer = null;
    },
    start: () => {
      stopped = false;
      void tick().then((result) => schedule(result.nextDelayMs));
    },
  };
}

let started: RefreshLoopHandle | null = null;

export function startPoolUsageRefresh(options: RefreshLoopOptions = {}): RefreshLoopHandle | null {
  if (process.env.VITEST) return null;
  if (process.env.POOL_USAGE_REFRESH === "0") return null;
  if (started) return started;
  const loop = createRefreshLoop(options);
  started = loop;
  loop.start();
  return loop;
}

export function resetPoolUsageRefreshForTests(): void {
  started?.stop();
  started = null;
}
