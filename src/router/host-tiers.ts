/**
 * Host/tier metadata for local inference seats.
 *
 * Forge and Caroline are the 128k-capable tier: 3 dynamic seats each, up to
 * 131072 tokens per slot (`-kvu -c 262144 -np 3 --kv-unified-per-slot 131072`).
 * Escalation prefers Forge, then Caroline.
 */

export const CONTEXT_TIER_128K_TOKENS = 131_072;

export const TIER_128K_HOST_ORDER = ["forge", "caroline"] as const;

export type Tier128kHostId = (typeof TIER_128K_HOST_ORDER)[number];

export interface HostTierMetadata {
  id: string;
  contextCap: number;
  seats: number;
  endpointHost: string;
  endpointPort: number;
  tier: "128k" | "standard";
}

export const DEFAULT_128K_HOSTS: Readonly<Record<Tier128kHostId, HostTierMetadata>> = Object.freeze({
  forge: Object.freeze({
    id: "forge",
    contextCap: CONTEXT_TIER_128K_TOKENS,
    seats: 3,
    endpointHost: "100.90.33.121",
    endpointPort: 8095,
    tier: "128k" as const,
  }),
  caroline: Object.freeze({
    id: "caroline",
    contextCap: CONTEXT_TIER_128K_TOKENS,
    seats: 3,
    endpointHost: "100.65.221.107",
    endpointPort: 52415,
    tier: "128k" as const,
  }),
});

export const DEFAULT_128K_ENDPOINTS: Readonly<Record<Tier128kHostId, string>> = Object.freeze({
  forge: `http://${DEFAULT_128K_HOSTS.forge.endpointHost}:${DEFAULT_128K_HOSTS.forge.endpointPort}`,
  caroline: `http://${DEFAULT_128K_HOSTS.caroline.endpointHost}:${DEFAULT_128K_HOSTS.caroline.endpointPort}`,
});

export function normalizeHostId(hostId: string | null | undefined): string {
  return typeof hostId === "string" ? hostId.trim().toLowerCase() : "";
}

export function isTier128kHostId(hostId: string | null | undefined): hostId is Tier128kHostId {
  const id = normalizeHostId(hostId);
  return id === "forge" || id === "caroline";
}

export function defaultContextCapForHost(hostId: string | null | undefined): number | undefined {
  const id = normalizeHostId(hostId);
  if (id === "forge" || id === "caroline") return CONTEXT_TIER_128K_TOKENS;
  return undefined;
}

export function resolveHostContextCap(input: {
  id?: string | null;
  contextCap?: number | null;
}): number | undefined {
  if (Number.isFinite(Number(input.contextCap)) && Number(input.contextCap) > 0) {
    return Math.floor(Number(input.contextCap));
  }
  return defaultContextCapForHost(input.id);
}

/**
 * A seat is 128k-capable when the host is Forge/Caroline or its context cap
 * is at least 131072 tokens.
 */
export function is128kCapableSeat(input: {
  host?: string | null;
  contextCap?: number | null;
}): boolean {
  if (isTier128kHostId(input.host)) return true;
  const cap = resolveHostContextCap({ id: input.host, contextCap: input.contextCap });
  return Number.isFinite(cap) && Number(cap) >= CONTEXT_TIER_128K_TOKENS;
}

export function compare128kHostPreference(a: string, b: string): number {
  const rank = (host: string): number => {
    const id = normalizeHostId(host);
    const idx = TIER_128K_HOST_ORDER.indexOf(id as Tier128kHostId);
    return idx === -1 ? TIER_128K_HOST_ORDER.length : idx;
  };
  return rank(a) - rank(b);
}

export function default128kSeatLadder(
  hosts: Array<{ id: string; seats?: number; contextCap?: number }>,
): Array<{ host: string; seat: number }> {
  const byId = new Map(hosts.map((host) => [normalizeHostId(host.id), host]));
  const orderedIds = [
    ...TIER_128K_HOST_ORDER.filter((id) => byId.has(id)),
    ...hosts
      .map((host) => normalizeHostId(host.id))
      .filter((id) => id && !isTier128kHostId(id) && is128kCapableSeat({ host: id, contextCap: byId.get(id)?.contextCap })),
  ];
  const seen = new Set<string>();
  const ladder: Array<{ host: string; seat: number }> = [];
  for (const id of orderedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const host = byId.get(id);
    if (!host) continue;
    const seats =
      Number.isInteger(host.seats) && Number(host.seats) > 0
        ? Number(host.seats)
        : (DEFAULT_128K_HOSTS[id as Tier128kHostId]?.seats ?? 1);
    for (let seat = 1; seat <= seats; seat += 1) {
      ladder.push({ host: host.id, seat });
    }
  }
  return ladder;
}
