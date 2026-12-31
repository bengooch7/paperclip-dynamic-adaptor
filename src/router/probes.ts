import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type {
  CreditsPoolReading,
  LocalHostReading,
  RouterPolicy,
  Snapshot,
  SubscriptionPoolReading,
} from "./types.js";

export interface LocalHostTarget {
  id: string;
  endpoint: string;
  model: string;
  keyPath?: string;
  command?: string;
  endpointEnv?: string;
  apiKeyEnv?: string;
  useConfiguredProfile?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  contextCap?: number;
  tokPerSec?: number | null;
  tokPerSecReadAt?: string | null;
  /** Deprecated/ignored in routing: seat counts now come exclusively from seat-config.json. */
  seats?: number;
  /** When false, the ranked seat router skips every seat on this host. */
  healthy?: boolean;
}

export interface SnapshotCollectorConfig {
  localHosts?: LocalHostTarget[];
  subscriptionsPath?: string;
  creditsPath?: string;
}

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Safely read a regular file owned by the current user with no group/world access.
 * Uses O_NOFOLLOW to refuse symlinks. Returns null on any error or unsafe file.
 */
export function readPrivateFile(filePath: string): string | null {
  if (!filePath || typeof filePath !== "string") return null;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function readPrivateJson(filePath: string | undefined): unknown {
  if (!filePath) return null;
  const raw = readPrivateFile(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stripTrailingV1(endpoint: string): string {
  return endpoint.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readFiniteNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nestedTokPerSecRecords(value: unknown): Record<string, unknown>[] {
  const direct = asRecord(value);
  if (direct) return [direct];
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

/**
 * llama.cpp `/slots` has reported generation speed in several shapes across
 * server builds: top-level `predicted_per_second`, `tok_per_sec`, nested
 * `timings.predicted_per_second`, and occasionally the same field under
 * `next_token`. Idle slots typically omit all of these.
 */
function readSlotTokPerSec(slot: Record<string, unknown>): number | null {
  const candidates: unknown[] = [
    slot.predicted_per_second,
    slot.tok_per_sec,
    slot.n_predict_per_second,
  ];
  for (const nested of [
    ...nestedTokPerSecRecords(slot.timings),
    ...nestedTokPerSecRecords(slot.next_token),
  ]) {
    candidates.push(nested.predicted_per_second, nested.tok_per_sec, nested.n_predict_per_second);
  }

  let maxPositive: number | null = null;
  let zeroSeen = false;
  for (const candidate of candidates) {
    const n = readFiniteNumber(candidate);
    if (n === null) continue;
    if (n > 0) maxPositive = maxPositive === null ? n : Math.max(maxPositive, n);
    else if (n === 0) zeroSeen = true;
  }
  if (maxPositive !== null) return maxPositive;
  if (zeroSeen) return 0;
  return null;
}

function parseSlotsPayload(
  payload: unknown,
  fallbackContextCap: number,
): { totalSeats: number; openSeats: number; contextCap: number; tokPerSec: number | null } | null {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { slots?: unknown }).slots)
      ? (payload as { slots: unknown[] }).slots
      : null;
  if (!list || list.length === 0) return null;

  let busy = 0;
  let contextCap = fallbackContextCap;
  let maxTps: number | null = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const slot = item as Record<string, unknown>;
    if (slot.is_processing === true) busy += 1;
    const nCtx = Number(slot.n_ctx);
    if (Number.isFinite(nCtx) && nCtx > 0) contextCap = Math.min(contextCap, Math.floor(nCtx));
    const tps = readSlotTokPerSec(slot);
    if (tps !== null) {
      maxTps = maxTps === null ? tps : Math.max(maxTps, tps);
    }
  }
  const totalSeats = list.length;
  return {
    totalSeats,
    openSeats: Math.max(0, totalSeats - busy),
    contextCap,
    tokPerSec: maxTps,
  };
}

/**
 * Probe one OpenAI-compatible local inference server (/v1/models + /slots).
 * Never throws and never echoes API keys.
 */
export async function probeLocalHost(
  target: LocalHostTarget,
  options: { fetchImpl?: FetchLike; now?: Date } = {},
): Promise<LocalHostReading> {
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const readAt = nowDate.toISOString();
  const fallbackContextCap = Number.isFinite(target.contextCap) && Number(target.contextCap) > 0
    ? Math.floor(Number(target.contextCap))
    : 65_536;
  const unavailable: LocalHostReading = {
    id: target.id,
    endpoint: target.endpoint,
    model: target.model,
    readAt,
    healthy: false,
    openSeats: 0,
    totalSeats: 0,
    contextCap: fallbackContextCap,
    tokPerSec: null,
    tokPerSecReadAt: null,
  };

  const fetchImpl: FetchLike | undefined = options.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (typeof fetchImpl !== "function") return unavailable;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (target.keyPath) {
    const key = readPrivateFile(target.keyPath)?.trim();
    if (!key) return unavailable;
    headers.Authorization = `Bearer ${key}`;
  }

  const timeoutMs = Number.isFinite(target.timeoutMs) && Number(target.timeoutMs) > 0
    ? Math.floor(Number(target.timeoutMs))
    : 5_000;
  const baseUrl = stripTrailingV1(target.endpoint);

  try {
    const modelsRes = await fetchImpl(`${baseUrl}/v1/models`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!modelsRes?.ok) return unavailable;

    const slotsRes = await fetchImpl(`${baseUrl}/slots`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!slotsRes?.ok) return unavailable;

    const slotsPayload = await slotsRes.json();
    const parsed = parseSlotsPayload(slotsPayload, fallbackContextCap);
    if (!parsed) return unavailable;

    const tokPerSec = parsed.tokPerSec !== null ? parsed.tokPerSec : (target.tokPerSec ?? null);
    const tokPerSecReadAt = parsed.tokPerSec !== null
      ? readAt
      : (target.tokPerSecReadAt ?? (tokPerSec !== null ? readAt : null));

    return {
      id: target.id,
      endpoint: target.endpoint,
      model: target.model,
      readAt,
      healthy: true,
      openSeats: parsed.openSeats,
      totalSeats: parsed.totalSeats,
      contextCap: parsed.contextCap,
      tokPerSec,
      tokPerSecReadAt,
    };
  } catch {
    return unavailable;
  }
}

export function readSubscriptionPoolSnapshot(filePath: string | undefined): SubscriptionPoolReading[] {
  const data = readPrivateJson(filePath);
  if (Array.isArray(data)) {
    return data.filter((row): row is SubscriptionPoolReading =>
      Boolean(row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"),
    );
  }
  if (data && typeof data === "object" && Array.isArray((data as { subscriptions?: unknown }).subscriptions)) {
    return ((data as { subscriptions: unknown[] }).subscriptions).filter(
      (row): row is SubscriptionPoolReading =>
        Boolean(row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"),
    );
  }
  return [];
}

export function readCreditsPoolSnapshot(filePath: string | undefined): CreditsPoolReading[] {
  const data = readPrivateJson(filePath);
  if (Array.isArray(data)) {
    return data.filter((row): row is CreditsPoolReading =>
      Boolean(row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"),
    );
  }
  if (data && typeof data === "object" && Array.isArray((data as { credits?: unknown }).credits)) {
    return ((data as { credits: unknown[] }).credits).filter(
      (row): row is CreditsPoolReading =>
        Boolean(row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"),
    );
  }
  return [];
}

export function readRouterPolicy(filePath: string | undefined): RouterPolicy | null {
  const data = readPrivateJson(filePath);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Partial<RouterPolicy>;
  if (!Array.isArray(obj.providers)) return null;
  return obj as RouterPolicy;
}

/**
 * Collect a live Snapshot from configured local hosts plus subscription/credits files.
 */
export async function collectSnapshot(
  config: SnapshotCollectorConfig,
  options: { fetchImpl?: FetchLike; now?: Date } = {},
): Promise<Snapshot> {
  const hosts = Array.isArray(config.localHosts) ? config.localHosts : [];
  const localHosts = await Promise.all(hosts.map((target) => probeLocalHost(target, options)));
  const subscriptions = readSubscriptionPoolSnapshot(config.subscriptionsPath);
  const credits = readCreditsPoolSnapshot(config.creditsPath);
  return { localHosts, subscriptions, credits };
}
