import { mkdirSync } from "node:fs";
import path from "node:path";
import { grokBuildProductPercent } from "./parse-billing.js";
import { readJsonFile, tryReadJson, type JsonReadResult, writeFileAtomic } from "./atomic-write.js";
import type { PoolUsageFetchResult, PoolUsageLastGood, PoolUsageProduct } from "./types.js";

export const DEFAULT_BILLING_POOL = "x-ultra";

/**
 * Keys this module owns on pool-cap-state.json. Card B must keep these;
 * every other key is preserved by read-modify-write and is not this module's.
 */
export const OWNED_TOP_LEVEL_KEYS = [
  "at",
  "billingStatus",
  "billingLastGoodAt",
  "billingLastGoodPercent",
  "billingSource",
] as const;

/** Timestamp keys stay out of the shadow diff so the 24h watch shows real deltas. */
export const SHADOW_DIFF_SKIP_KEYS = new Set(["at", "billingFetchedAt"]);

export const OWNED_LEDGER_KEYS = [
  "billingOk",
  "billingPercent",
  "billingPeriodStart",
  "billingPeriodEnd",
  "billingProducts",
  "billingFetchedAt",
  "billingLastGoodAt",
  "billingLastGoodPercent",
  "billingLastGoodProducts",
  "billingLastGoodGrokBuildPercent",
  "billingDepleted",
  "prepaidUsd",
  "billingStatus",
  "billingSource",
  "weekStart",
  "weekEnd",
] as const;

export interface OwnedBillingFields {
  at: string;
  billingStatus: number | null;
  billingLastGoodAt: string | null;
  billingLastGoodPercent: number | null;
  billingSource: "live" | "stale" | null;
  ledger: {
    billingOk: boolean;
    billingPercent: number | null;
    billingPeriodStart: string | null;
    billingPeriodEnd: string | null;
    billingProducts: PoolUsageProduct[];
    billingFetchedAt: string | null;
    billingLastGoodAt: string | null;
    billingLastGoodPercent: number | null;
    billingLastGoodProducts: PoolUsageProduct[];
    billingLastGoodGrokBuildPercent: number | null;
    billingDepleted: boolean;
    prepaidUsd: number | null;
    billingStatus: number | null;
    billingSource: "live" | "stale" | null;
    weekStart: string | null;
    weekEnd: string | null;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finitePercent(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function productsOf(value: unknown): PoolUsageProduct[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((row) => {
      const item = asRecord(row);
      const product = typeof item?.product === "string" ? item.product : "";
      const usagePercent = finitePercent(item?.usagePercent);
      return product && usagePercent !== null ? { product, usagePercent } : null;
    })
    .filter((row): row is PoolUsageProduct => row !== null);
}

export function readLastGoodFromState(
  saved: unknown,
  poolId = DEFAULT_BILLING_POOL,
): PoolUsageLastGood | null {
  const root = asRecord(saved);
  if (!root) return null;
  const ledgers = asRecord(root.ledgers);
  const ledger = asRecord(ledgers?.[poolId]);
  const ledgerPercent = finitePercent(ledger?.billingLastGoodPercent);
  if (ledgerPercent !== null && typeof ledger?.billingLastGoodAt === "string" && ledger.billingLastGoodAt) {
    return { percent: ledgerPercent, fetchedAt: ledger.billingLastGoodAt };
  }
  // Legacy top-level pair is intentionally not used (out of scope).
  return null;
}

function previousLedger(saved: unknown, poolId: string): Record<string, unknown> {
  const root = asRecord(saved);
  const ledgers = asRecord(root?.ledgers);
  return asRecord(ledgers?.[poolId]) ?? {};
}

function lastGoodProducts(
  result: PoolUsageFetchResult,
  prev: Record<string, unknown>,
): PoolUsageProduct[] {
  if (result.ok && result.products.length > 0) return result.products;
  const kept = productsOf(prev.billingLastGoodProducts);
  if (kept.length > 0) return kept;
  if (prev.billingOk === true) return productsOf(prev.billingProducts);
  return [];
}

function lastGoodGrokBuild(result: PoolUsageFetchResult, prev: Record<string, unknown>): number | null {
  if (result.ok) {
    const live = grokBuildProductPercent(result.products);
    if (live !== null) return live;
  }
  const kept = finitePercent(prev.billingLastGoodGrokBuildPercent);
  if (kept !== null) return kept;
  return grokBuildProductPercent(productsOf(prev.billingLastGoodProducts).concat(productsOf(prev.billingProducts)));
}

function billingWindow(
  result: PoolUsageFetchResult,
  prev: Record<string, unknown>,
  nowIso: string,
): { weekStart: string | null; weekEnd: string | null } {
  if (result.ok && result.reading?.windowStart && result.reading.windowEnd) {
    const start = Date.parse(result.reading.windowStart);
    const end = Date.parse(result.reading.windowEnd);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return { weekStart: result.reading.windowStart, weekEnd: result.reading.windowEnd };
    }
  }
  const prevStart = typeof prev.weekStart === "string" ? prev.weekStart : null;
  const prevEnd = typeof prev.weekEnd === "string" ? prev.weekEnd : null;
  if (prevStart && prevEnd) {
    const ps = Date.parse(prevStart);
    const pe = Date.parse(prevEnd);
    const now = Date.parse(nowIso);
    if (Number.isFinite(ps) && Number.isFinite(pe) && Number.isFinite(now) && now >= ps && now < pe) {
      return { weekStart: prevStart, weekEnd: prevEnd };
    }
  }
  return {
    weekStart: typeof prev.weekStart === "string" ? prev.weekStart : null,
    weekEnd: typeof prev.weekEnd === "string" ? prev.weekEnd : null,
  };
}

/** Pure mapping from a fetch result onto the ledger fields pool-share reads. */
export function billingFieldsFromFetch(
  result: PoolUsageFetchResult,
  saved: unknown,
  poolId = DEFAULT_BILLING_POOL,
  nowIso = result.fetchedAt,
): OwnedBillingFields {
  const prev = previousLedger(saved, poolId);
  const lastGood = result.lastGood ?? readLastGoodFromState(saved, poolId);
  const window = billingWindow(result, prev, nowIso);
  const live = result.ok && result.reading !== null;
  const billingSource: "live" | "stale" | null = live ? "live" : lastGood ? "stale" : null;
  return {
    at: nowIso,
    billingStatus: Number.isInteger(result.status) ? result.status : null,
    billingLastGoodAt: lastGood?.fetchedAt ?? null,
    billingLastGoodPercent: lastGood ? lastGood.percent : null,
    billingSource,
    ledger: {
      billingOk: live,
      billingPercent: live ? result.reading!.usedPercent : null,
      billingPeriodStart: live ? result.reading!.windowStart : (typeof prev.billingPeriodStart === "string" ? prev.billingPeriodStart : null),
      billingPeriodEnd: live ? result.reading!.windowEnd : (typeof prev.billingPeriodEnd === "string" ? prev.billingPeriodEnd : null),
      billingProducts: live ? result.products : [],
      billingFetchedAt: result.fetchedAt,
      billingLastGoodAt: lastGood?.fetchedAt ?? null,
      billingLastGoodPercent: lastGood ? lastGood.percent : null,
      billingLastGoodProducts: lastGoodProducts(result, prev),
      billingLastGoodGrokBuildPercent: lastGoodGrokBuild(result, prev),
      billingDepleted: Boolean(live && result.reading!.usedPercent >= 100),
      prepaidUsd: live
        ? result.prepaidUsd
        : (typeof prev.prepaidUsd === "number" && Number.isFinite(prev.prepaidUsd) ? prev.prepaidUsd : null),
      billingStatus: Number.isInteger(result.status) ? result.status : null,
      billingSource,
      weekStart: window.weekStart,
      weekEnd: window.weekEnd,
    },
  };
}

export function mergeOwnedBillingFields(
  saved: unknown,
  fields: OwnedBillingFields,
  poolId = DEFAULT_BILLING_POOL,
): Record<string, unknown> {
  const root = asRecord(saved) ? { ...(saved as Record<string, unknown>) } : {};
  const ledgers = asRecord(root.ledgers) ? { ...(root.ledgers as Record<string, unknown>) } : {};
  const prevLedger = asRecord(ledgers[poolId]) ? { ...(ledgers[poolId] as Record<string, unknown>) } : {};
  ledgers[poolId] = { ...prevLedger, ...fields.ledger };
  return {
    ...root,
    at: fields.at,
    billingStatus: fields.billingStatus,
    billingLastGoodAt: fields.billingLastGoodAt,
    billingLastGoodPercent: fields.billingLastGoodPercent,
    billingSource: fields.billingSource,
    ledgers,
  };
}

export interface FieldDiff {
  path: string;
  live: unknown;
  shadow: unknown;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function diffOwnedBillingFields(
  live: unknown,
  shadow: unknown,
  poolId = DEFAULT_BILLING_POOL,
): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  const liveRoot = asRecord(live) ?? {};
  const shadowRoot = asRecord(shadow) ?? {};
  for (const key of OWNED_TOP_LEVEL_KEYS) {
    if (SHADOW_DIFF_SKIP_KEYS.has(key)) continue;
    if (!sameValue(liveRoot[key], shadowRoot[key])) {
      diffs.push({ path: key, live: liveRoot[key], shadow: shadowRoot[key] });
    }
  }
  const liveLedger = asRecord(asRecord(liveRoot.ledgers)?.[poolId]) ?? {};
  const shadowLedger = asRecord(asRecord(shadowRoot.ledgers)?.[poolId]) ?? asRecord(shadowRoot.ledger) ?? {};
  for (const key of OWNED_LEDGER_KEYS) {
    if (SHADOW_DIFF_SKIP_KEYS.has(key)) continue;
    if (!sameValue(liveLedger[key], shadowLedger[key])) {
      diffs.push({ path: `ledgers.${poolId}.${key}`, live: liveLedger[key], shadow: shadowLedger[key] });
    }
  }
  return diffs;
}

export function writeOwnedBillingState(filePath: string, merged: Record<string, unknown>): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
}

export function readStateFile(filePath: string): unknown | null {
  return tryReadJson(filePath);
}

export function readStateFileResult(filePath: string): JsonReadResult {
  return readJsonFile(filePath);
}
