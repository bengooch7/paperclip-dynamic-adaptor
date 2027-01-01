import type { PoolUsageProduct, PoolUsageReading } from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * Parse a recorded x-ultra billing payload into the provider-neutral reading.
 * Matches pool-cap-switch readPoolBilling: creditUsagePercent, currentPeriod
 * (falling back to billingPeriodStart/End), and productUsage rows.
 */
export function parseXUltraBillingResponse(
  body: unknown,
  fetchedAt: string,
): { reading: PoolUsageReading; products: PoolUsageProduct[]; prepaidUsd: number | null } | null {
  const root = asRecord(body);
  const config = asRecord(root?.config) ?? {};
  const percent = finiteNumber(config.creditUsagePercent);
  if (percent === null) return null;

  const period = asRecord(config.currentPeriod);
  const windowStart = isoOrNull(period?.start) ?? isoOrNull(config.billingPeriodStart);
  const windowEnd = isoOrNull(period?.end) ?? isoOrNull(config.billingPeriodEnd);

  const products: PoolUsageProduct[] = Array.isArray(config.productUsage)
    ? config.productUsage
        .map((row) => {
          const item = asRecord(row);
          const product = typeof item?.product === "string" ? item.product : "";
          const usagePercent = finiteNumber(item?.usagePercent);
          return product && usagePercent !== null ? { product, usagePercent } : null;
        })
        .filter((row): row is PoolUsageProduct => row !== null)
    : [];

  const prepaid = asRecord(config.prepaidBalance);
  const prepaidUsd = finiteNumber(prepaid?.val);

  return {
    reading: {
      usedPercent: percent,
      windowStart,
      windowEnd,
      resetsAt: windowEnd,
      fetchedAt,
    },
    products,
    prepaidUsd,
  };
}

export function grokBuildProductPercent(products: PoolUsageProduct[]): number | null {
  const row = products.find((item) => /grokbuild/i.test(item.product) && !/bot/i.test(item.product));
  return row && Number.isFinite(row.usagePercent) ? row.usagePercent : null;
}
