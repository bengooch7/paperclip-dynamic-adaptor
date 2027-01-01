import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isHostDrained, readDrainState, type DrainReadResult } from "./drain.js";
import { isHostCoolingDown, readCooledDownHosts } from "./local-routing-penalty.js";
import {
  leasedSeatKeys,
  pruneLeases,
  readOccupancyUnlocked,
  seatKey,
  writeOccupancyUnlocked,
  withOccupancyLock,
  type SeatLease,
} from "./occupancy.js";
import {
  DEFAULT_LEASE_TTL_SECONDS,
  STATE_FILE_MODE,
  decisionLogPath,
  resolveInferenceStateDir,
  seatConfigPath,
  tryChmod,
} from "./inference-state.js";
import {
  FALLBACK_SEATS,
  readSeatConfig,
  seatCountFor,
  type SeatConfig,
  type SeatConfigReadResult,
} from "./seat-config.js";
import {
  applyIssueMetadataToLease,
  resolveSeatLeaseIssueMetadata,
  type IssueMetadataFetch,
} from "./issue-metadata.js";

export interface SeatSlot {
  host: string;
  seat: number;
}

export interface LocalSeatHostConfig {
  id: string;
  healthy?: boolean;
  seats?: number;
  contextCap?: number;
  openSeats?: number;
  totalSeats?: number;
  model?: string;
}

export const DEFAULT_SEAT_LADDER: readonly SeatSlot[] = [
  { host: "forge", seat: 1 },
  { host: "bluepill", seat: 1 },
  { host: "forge", seat: 2 },
  { host: "forge", seat: 3 },
  { host: "caroline", seat: 1 },
  { host: "pbody", seat: 1 },
  { host: "atlas", seat: 1 },
  { host: "caroline", seat: 2 },
  { host: "pbody", seat: 2 },
  { host: "atlas", seat: 2 },
  { host: "caroline", seat: 3 },
  { host: "caroline", seat: 4 },
  { host: "black-mesa", seat: 1 },
];

const DEFAULT_LADDER_HOSTS: readonly string[] = Array.from(
  new Set(DEFAULT_SEAT_LADDER.map((slot) => slot.host)),
);

let loggedSeatStoreStartup = false;

/** Log the resolved absolute seat-config.json store path once per process. */
export function logResolvedSeatStoreOnce(
  stateDir = resolveInferenceStateDir(),
  log: (message: string) => void = (msg) => console.error(msg),
): string {
  const resolvedPath = path.resolve(seatConfigPath(stateDir));
  if (!loggedSeatStoreStartup) {
    loggedSeatStoreStartup = true;
    log(`seat-config-store path=${resolvedPath}`);
  }
  return resolvedPath;
}

/** Test-only helper to reset the one-time startup store-path log flag. */
export function resetSeatStoreStartupLogForTests(): void {
  loggedSeatStoreStartup = false;
}

export interface SeatSkipSummary {
  unhealthy: string[];
  drained: string[];
  cooldown: string[];
  occupied: string[];
  contextCap: string[];
  unknownHost: string[];
}

export interface LocalSeatEvalStep {
  gate: string;
  target: string;
  result: string;
  reason: string;
  score?: number;
  freeSeats?: number;
  tokPerSec?: number;
}

export interface LocalSeatDecision {
  ok: boolean;
  selectedHost: string | null;
  selectedSeat: number | null;
  model: string | null;
  reason: string;
  lease: SeatLease | null;
  skipped: SeatSkipSummary;
  drainWarning: string | null;
  steps: LocalSeatEvalStep[];
}

export interface LocalSeatDecisionLogEntry {
  at: string;
  jobId: string;
  agentName: string;
  selectedHost: string | null;
  selectedSeat: number | null;
  model: string | null;
  reason: string;
  skipped: SeatSkipSummary;
}

export interface SelectLocalSeatInput {
  hosts?: LocalSeatHostConfig[];
  ladder?: Array<string | SeatSlot>;
  acquire?: boolean;
  jobId?: string;
  agentId?: string;
  agentName?: string;
  issueId?: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  apiBaseUrl?: string;
  authToken?: string;
  fetchImpl?: IssueMetadataFetch;
  model?: string;
  pid?: number;
  ttlSeconds?: number;
  requiredTokens?: number;
  now?: Date;
  stateDir?: string;
  warn?: (message: string) => void;
  logDecision?: boolean;
}

export function parseSeatSlot(raw: string | SeatSlot): SeatSlot | null {
  if (raw && typeof raw === "object") {
    const host = typeof raw.host === "string" ? raw.host.trim() : "";
    const seat = Number(raw.seat);
    if (!host || !Number.isInteger(seat) || seat < 1) return null;
    return { host, seat };
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = /^([^/\s]+)\/(\d+)$/.exec(trimmed);
  if (!match) return null;
  const seat = Number(match[2]);
  if (!Number.isInteger(seat) || seat < 1) return null;
  return { host: match[1], seat };
}

export function formatSeatSlot(slot: SeatSlot): string {
  return `${slot.host}/${slot.seat}`;
}

function hostSeatCount(host: LocalSeatHostConfig): number {
  if (Number.isInteger(host.seats) && Number(host.seats) > 0) return Number(host.seats);
  return FALLBACK_SEATS;
}

/** Count live leases per host. Out-of-range seats still occupy capacity after a count drop. */
function liveLeaseCountsByHost(leases: SeatLease[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const lease of leases) {
    counts.set(lease.host, (counts.get(lease.host) ?? 0) + 1);
  }
  return counts;
}

function hostIsAtSeatCapacity(host: LocalSeatHostConfig, liveLeaseCounts: Map<string, number>): boolean {
  return (liveLeaseCounts.get(host.id) ?? 0) >= hostSeatCount(host);
}

function defaultLadderForHosts(hosts: LocalSeatHostConfig[]): SeatSlot[] {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const used = new Set<string>();
  const ladder: SeatSlot[] = [];

  for (const slot of DEFAULT_SEAT_LADDER) {
    const host = byId.get(slot.host);
    if (!host) continue;
    if (slot.seat > hostSeatCount(host)) continue;
    ladder.push({ host: slot.host, seat: slot.seat });
    used.add(slot.host);
  }

  for (const host of hosts) {
    const count = hostSeatCount(host);
    for (let seat = 1; seat <= count; seat += 1) {
      const key = seatKey(host.id, seat);
      if (ladder.some((slot) => seatKey(slot.host, slot.seat) === key)) continue;
      ladder.push({ host: host.id, seat });
    }
    used.add(host.id);
  }
  return ladder;
}

export function resolveSeatLadder(
  hosts: LocalSeatHostConfig[],
  configured?: Array<string | SeatSlot>,
): SeatSlot[] {
  const configuredHosts = hosts.length > 0 ? hosts : defaultHostsFromLadder();
  if (Array.isArray(configured) && configured.length > 0) {
    const parsed = configured.map(parseSeatSlot).filter((slot): slot is SeatSlot => slot !== null);
    if (parsed.length > 0) {
      const allowed = new Set(configuredHosts.map((host) => host.id));
      return parsed.filter((slot) => allowed.has(slot.host));
    }
  }
  return defaultLadderForHosts(configuredHosts);
}

export const BLACK_MESA_CONTEXT_CAP = 32768;

export function defaultHostsFromLadder(
  stateDir = resolveInferenceStateDir(),
  options: { seatConfig?: SeatConfig | SeatConfigReadResult | null; log?: (message: string) => void } = {},
): LocalSeatHostConfig[] {
  const seatConfig = options.seatConfig ?? readSeatConfig(stateDir);
  return DEFAULT_LADDER_HOSTS.map((id) => ({
    id,
    seats: seatCountFor(seatConfig, id, { log: options.log }),
    healthy: true,
    ...(id === "black-mesa" ? { contextCap: BLACK_MESA_CONTEXT_CAP } : {}),
  }));
}

function emptySkipSummary(): SeatSkipSummary {
  return { unhealthy: [], drained: [], cooldown: [], occupied: [], contextCap: [], unknownHost: [] };
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function hostIsHealthy(host: LocalSeatHostConfig | undefined): boolean {
  if (!host) return false;
  return host.healthy !== false;
}

function effectiveContextCap(host: LocalSeatHostConfig): number | undefined {
  const reported = Number.isFinite(host.contextCap) && Number(host.contextCap) > 0
    ? Math.floor(Number(host.contextCap))
    : undefined;
  if (host.id === "black-mesa") {
    return Math.min(reported ?? BLACK_MESA_CONTEXT_CAP, BLACK_MESA_CONTEXT_CAP);
  }
  return reported;
}

function hostFitsContext(host: LocalSeatHostConfig, requiredTokens?: number): boolean {
  if (!Number.isFinite(requiredTokens) || Number(requiredTokens) <= 0) return true;
  const cap = effectiveContextCap(host);
  if (cap === undefined) return true;
  return cap >= Number(requiredTokens);
}

export function appendLocalSeatDecisionLog(
  stateDir: string,
  entry: LocalSeatDecisionLogEntry | (LocalSeatDecisionLogEntry & Record<string, unknown>),
  warn?: (message: string) => void,
): void {
  const logPath = decisionLogPath(stateDir);
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: STATE_FILE_MODE });
    tryChmod(logPath, STATE_FILE_MODE);
  } catch (err) {
    const message = `failed to append local-seat decision log at ${logPath}: ${err instanceof Error ? err.message : String(err)}`;
    if (warn) warn(message);
    else console.warn(message);
  }
}

function appendDecisionLog(stateDir: string, entry: LocalSeatDecisionLogEntry, warn?: (message: string) => void): void {
  appendLocalSeatDecisionLog(stateDir, entry, warn);
}

function pickSeat(input: {
  hosts: LocalSeatHostConfig[];
  ladder: SeatSlot[];
  leased: Set<string>;
  liveLeaseCounts: Map<string, number>;
  drain: DrainReadResult;
  cooledDown?: Set<string>;
  now: Date;
  requiredTokens?: number;
}): {
  slot: SeatSlot | null;
  host: LocalSeatHostConfig | null;
  skipped: SeatSkipSummary;
  reason: string;
  steps: LocalSeatEvalStep[];
} {
  const skipped = emptySkipSummary();
  const steps: LocalSeatEvalStep[] = [];
  const byId = new Map(input.hosts.map((host) => [host.id, host]));

  const record = (slot: SeatSlot, result: string, reason: string, host?: LocalSeatHostConfig) => {
    const step: LocalSeatEvalStep = {
      gate: "seat-ladder",
      target: formatSeatSlot(slot),
      result,
      reason,
    };
    if (host && Number.isFinite(Number(host.openSeats))) step.freeSeats = Number(host.openSeats);
    steps.push(step);
  };

  for (const slot of input.ladder) {
    const host = byId.get(slot.host);
    if (!host) {
      pushUnique(skipped.unknownHost, slot.host);
      record(slot, "skip", "unknown-host");
      continue;
    }
    if (!hostIsHealthy(host)) {
      pushUnique(skipped.unhealthy, host.id);
      record(slot, "skip", "unhealthy", host);
      continue;
    }
    if (isHostDrained(host.id, input.drain, input.now)) {
      pushUnique(skipped.drained, host.id);
      record(slot, "skip", "drained", host);
      continue;
    }
    if (isHostCoolingDown(host.id, input.cooledDown)) {
      pushUnique(skipped.cooldown, host.id);
      record(slot, "skip", "cooldown", host);
      continue;
    }
    if (!hostFitsContext(host, input.requiredTokens)) {
      pushUnique(skipped.contextCap, host.id);
      record(slot, "skip", "context-cap", host);
      continue;
    }
    if (slot.seat > hostSeatCount(host)) {
      record(slot, "skip", "seat-out-of-range", host);
      continue;
    }
    if (Number.isInteger(host.totalSeats) && Number(host.totalSeats) > 0 && slot.seat > Number(host.totalSeats)) {
      record(slot, "skip", "seat-out-of-range", host);
      continue;
    }
    if (input.leased.has(seatKey(slot.host, slot.seat))) {
      pushUnique(skipped.occupied, formatSeatSlot(slot));
      record(slot, "skip", "occupied", host);
      continue;
    }
    if (hostIsAtSeatCapacity(host, input.liveLeaseCounts)) {
      pushUnique(skipped.occupied, formatSeatSlot(slot));
      record(slot, "skip", "occupied", host);
      continue;
    }
    record(slot, "selected", "ranked-ladder", host);
    return { slot, host, skipped, reason: "ranked-ladder", steps };
  }

  const drainedOnly =
    skipped.drained.length > 0 &&
    skipped.occupied.length === 0 &&
    skipped.unhealthy.length === 0;
  const cooldownOnly =
    skipped.cooldown.length > 0 &&
    skipped.drained.length === 0 &&
    skipped.occupied.length === 0 &&
    skipped.unhealthy.length === 0;
  return {
    slot: null,
    host: null,
    skipped,
    reason: drainedOnly ? "all-drained" : cooldownOnly ? "all-cooldown" : "no-seat",
    steps,
  };
}

export async function selectLocalSeat(input: SelectLocalSeatInput = {}): Promise<LocalSeatDecision> {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  logResolvedSeatStoreOnce(stateDir);
  const now = input.now instanceof Date ? input.now : new Date();
  const seatConfig = readSeatConfig(stateDir);
  const logFallback = input.warn ?? ((msg: string) => console.warn(msg));
  const hosts: LocalSeatHostConfig[] =
    Array.isArray(input.hosts) && input.hosts.length > 0
      ? input.hosts.map((host) => ({
          ...host,
          seats: seatCountFor(seatConfig, host.id, { log: logFallback }),
        }))
      : defaultHostsFromLadder(stateDir, { seatConfig, log: logFallback });
  const ladder = resolveSeatLadder(hosts, input.ladder);
  const drain = readDrainState({ stateDir, now, warn: input.warn });
  const acquire = input.acquire === true;
  const logDecision = input.logDecision !== false;
  const issueMetadata = acquire
    ? await resolveSeatLeaseIssueMetadata({
        issueId: input.issueId,
        issueIdentifier: input.issueIdentifier,
        issueTitle: input.issueTitle,
        projectName: input.projectName,
        apiBaseUrl: input.apiBaseUrl,
        authToken: input.authToken,
        fetchImpl: input.fetchImpl,
      })
    : {};

  return withOccupancyLock(stateDir, () => {
    let acquiredLease: SeatLease | null = null;
    try {
      const loaded = readOccupancyUnlocked(stateDir);
      if (loaded.malformed) {
        input.warn?.(loaded.warning ?? "occupancy.json malformed");
        const decision: LocalSeatDecision = {
          ok: false,
          selectedHost: null,
          selectedSeat: null,
          model: input.model ?? null,
          reason: "occupancy-malformed",
          lease: null,
          skipped: emptySkipSummary(),
          drainWarning: drain.warning,
          steps: [{ gate: "occupancy", target: "ledger", result: "fail", reason: "occupancy-malformed" }],
        };
        if (logDecision) {
          appendDecisionLog(stateDir, {
            at: now.toISOString(),
            jobId: input.jobId ?? "",
            agentName: input.agentName ?? "",
            selectedHost: null,
            selectedSeat: null,
            model: input.model ?? null,
            reason: decision.reason,
            skipped: decision.skipped,
          });
        }
        return decision;
      }

      const { kept } = pruneLeases(loaded.ledger.leases, now);
      if (kept.length !== loaded.ledger.leases.length) {
        writeOccupancyUnlocked(stateDir, { leases: kept });
      }

      const picked = pickSeat({
        hosts,
        ladder,
        leased: leasedSeatKeys(kept),
        liveLeaseCounts: liveLeaseCountsByHost(kept),
        drain,
        cooledDown: readCooledDownHosts({ stateDir, now, warn: input.warn }),
        now,
        requiredTokens: input.requiredTokens,
      });

      let lease: SeatLease | null = null;
      if (picked.slot && acquire) {
        lease = {
          host: picked.slot.host,
          seat: picked.slot.seat,
          pid: Number.isInteger(input.pid) && Number(input.pid) > 0 ? Number(input.pid) : process.pid,
          agentId: input.agentId ?? "",
          agentName: input.agentName ?? "",
          jobId: input.jobId ?? "",
          model: input.model ?? picked.host?.model ?? "",
          startedAt: now.toISOString(),
          ttlSeconds:
            Number.isFinite(Number(input.ttlSeconds)) && Number(input.ttlSeconds) > 0
              ? Math.floor(Number(input.ttlSeconds))
              : DEFAULT_LEASE_TTL_SECONDS,
        };
        if (input.issueId && input.issueId.trim()) lease.issueId = input.issueId.trim();
        applyIssueMetadataToLease(lease, issueMetadata);
        kept.push(lease);
        writeOccupancyUnlocked(stateDir, { leases: kept });
        acquiredLease = lease;
      } else if (kept.length !== loaded.ledger.leases.length) {
        writeOccupancyUnlocked(stateDir, { leases: kept });
      }

      const decision: LocalSeatDecision = {
        ok: Boolean(picked.slot),
        selectedHost: picked.slot?.host ?? null,
        selectedSeat: picked.slot?.seat ?? null,
        model: input.model ?? picked.host?.model ?? null,
        reason: picked.reason,
        lease,
        skipped: picked.skipped,
        drainWarning: drain.warning,
        steps: picked.steps,
      };

      if (logDecision) {
        appendDecisionLog(stateDir, {
          at: now.toISOString(),
          jobId: input.jobId ?? "",
          agentName: input.agentName ?? "",
          selectedHost: decision.selectedHost,
          selectedSeat: decision.selectedSeat,
          model: decision.model,
          reason: decision.reason,
          skipped: decision.skipped,
        });
      }

      return decision;
    } catch (err) {
      if (acquiredLease) {
        try {
          const loaded = readOccupancyUnlocked(stateDir);
          if (!loaded.malformed) {
            const next = loaded.ledger.leases.filter(
              (row) =>
                !(
                  row.host === acquiredLease!.host &&
                  row.seat === acquiredLease!.seat &&
                  row.pid === acquiredLease!.pid &&
                  row.jobId === acquiredLease!.jobId
                ),
            );
            writeOccupancyUnlocked(stateDir, { leases: next });
          }
        } catch {
          // Best-effort unwind; TTL/dead-PID pruning still covers a stuck lease.
        }
      }
      throw err;
    }
  });
}

export function applySeatAvailabilityToHosts<T extends { id: string; healthy: boolean; openSeats: number; totalSeats: number; contextCap: number }>(
  readings: T[],
  hostConfigs: LocalSeatHostConfig[],
  leases: SeatLease[],
  drain: DrainReadResult,
  now: Date,
  requiredTokens?: number,
  seatStore: {
    stateDir?: string;
    seatConfig?: SeatConfig | SeatConfigReadResult | null;
    log?: (message: string) => void;
  } = {},
): T[] {
  const leased = leasedSeatKeys(leases);
  const liveLeaseCounts = liveLeaseCountsByHost(leases);
  const cooledDown = readCooledDownHosts({
    stateDir: seatStore.stateDir ?? resolveInferenceStateDir(),
    now,
    warn: seatStore.log,
  });
  const configById = new Map(hostConfigs.map((host) => [host.id, host]));
  const seatConfig = seatStore.seatConfig ?? readSeatConfig(seatStore.stateDir ?? resolveInferenceStateDir());
  return readings.map((reading) => {
    const config = configById.get(reading.id) ?? { id: reading.id, contextCap: reading.contextCap };
    const storedSeats = seatCountFor(seatConfig, reading.id, { log: seatStore.log });
    const merged: LocalSeatHostConfig = {
      ...config,
      id: reading.id,
      healthy: reading.healthy && config.healthy !== false,
      contextCap: config.contextCap ?? reading.contextCap,
      totalSeats: reading.totalSeats || config.totalSeats,
      seats: storedSeats,
    };
    const ladder = resolveSeatLadder([merged]);
    let free = 0;
    for (const slot of ladder) {
      if (!merged.healthy) break;
      if (isHostDrained(merged.id, drain, now)) break;
      if (isHostCoolingDown(merged.id, cooledDown)) break;
      if (!hostFitsContext(merged, requiredTokens)) break;
      if (Number.isInteger(merged.totalSeats) && Number(merged.totalSeats) > 0 && slot.seat > Number(merged.totalSeats)) {
        continue;
      }
      if (leased.has(seatKey(slot.host, slot.seat))) continue;
      free += 1;
    }
    const remainingByCount = Math.max(0, hostSeatCount(merged) - (liveLeaseCounts.get(merged.id) ?? 0));
    free = Math.min(free, remainingByCount);
    const probeOpen = Number.isFinite(reading.openSeats) ? Math.max(0, reading.openSeats) : 0;
    return {
      ...reading,
      healthy: Boolean(merged.healthy) && !isHostDrained(merged.id, drain, now) && !isHostCoolingDown(merged.id, cooledDown),
      openSeats: merged.healthy ? Math.min(probeOpen, free) : 0,
    };
  });
}
