import { createXUltraProvider, type XUltraProviderOptions } from "./providers/x-ultra.js";
import type { PoolUsageProvider, PoolUsageProviderConfig } from "./types.js";

export type ProviderFactory = (id: string) => PoolUsageProvider;

/**
 * Adding a subscription is one new provider file plus a config entry.
 * x-ultra is first in the default list.
 */
export function createProviders(
  configs: PoolUsageProviderConfig[],
  xUltra: XUltraProviderOptions,
  extra: Record<string, ProviderFactory> = {},
): PoolUsageProvider[] {
  return configs.map((row) => {
    if (row.id === "x-ultra") return createXUltraProvider(xUltra);
    const factory = extra[row.id];
    if (!factory) {
      throw new Error(`unknown pool-usage provider: ${row.id}`);
    }
    return factory(row.id);
  });
}
