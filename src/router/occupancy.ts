import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import { isPidAlive, withExclusiveFileLock, withExclusiveFileLockSync } from "./file-lock.js";
import {
  DEFAULT_LEASE_TTL_SECONDS,
  STATE_FILE_MODE,
  ensureStateDir,
  occupancyLockPath,
  occupancyPath,
  resolveInferenceStateDir,
  tryChmod,
} from "./inference-state.js";
import {
  applyIssueMetadataToLease,
  resolveSeatLeaseIssueMetadata,
  sanitizeIssueTitle,
  stripAsciiControlChars,
  type IssueMetadataFetch,
} from "./issue-metadata.js";

export interface SeatLease {
  host: string;
  seat: number;
  pid: number;
  agentId: string;
  agentName: string;
  jobId: string;
  issueId?: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  model: string;
  startedAt: string;
  ttlSeconds: number;
}

export interface OccupancyLedger {
  leases: SeatLease[];
}

export interface OccupancyReadResult {
  leases: SeatLease[];
  pruned: SeatLease[];
  malformed: boolean;
  warning: string | null;
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

function asLease(raw: unknown): SeatLease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const host = typeof obj.host === "string" ? obj.host.trim() : "";
  const seat = Number(obj.seat);
  const pid = Number(obj.pid);
  if (!host || !Number.isInteger(seat) || seat < 1 || !Number.isInteger(pid) || pid <= 0) return null;
  const ttlSeconds = Number.isFinite(Number(obj.ttlSeconds)) && Number(obj.ttlSeconds) > 0
    ? Math.floor(Number(obj.ttlSeconds))
    : DEFAULT_LEASE_TTL_SECONDS;
  const startedAt = typeof obj.startedAt === "string" ? obj.startedAt : "";
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) return null;
  const lease: SeatLease = {
    host,
    seat,
    pid,
    agentId: typeof obj.agentId === "string" ? obj.agentId : "",
    agentName: typeof obj.agentName === "string" ? obj.agentName : "",
    jobId: typeof obj.jobId === "string" ? obj.jobId : "",
    model: typeof obj.model === "string" ? obj.model : "",
    startedAt,
    ttlSeconds,
  };
  if (typeof obj.issueId === "string" && obj.issueId.trim()) lease.issueId = obj.issueId.trim();
  applyParsedIssueMetadata(lease, obj);
  return lease;
}

function sanitizeOptionalLabel(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAsciiControlChars(raw).trim();
  return cleaned ? cleaned : null;
}

function applyParsedIssueMetadata(lease: SeatLease, obj: Record<string, unknown>): void {
  if ("issueIdentifier" in obj) {
    const value = sanitizeOptionalLabel(obj.issueIdentifier);
    if (value !== undefined) lease.issueIdentifier = value;
  }
  if ("issueTitle" in obj) {
    if (obj.issueTitle === null) lease.issueTitle = null;
    else {
      const title = sanitizeIssueTitle(obj.issueTitle);
      if (title) lease.issueTitle = title;
      else if (typeof obj.issueTitle === "string") lease.issueTitle = null;
    }
  }
  if ("projectName" in obj) {
    const value = sanitizeOptionalLabel(obj.projectName);
    if (value !== undefined) lease.projectName = value;
  }
}

function parseLeaseList(list: unknown[]): OccupancyLedger | null {
  const leases: SeatLease[] = [];
  for (const row of list) {
    const lease = asLease(row);
    if (!lease) return null;
    leases.push(lease);
  }
  return { leases };
}

function parseOccupancy(rawText: string): OccupancyLedger | null {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (Array.isArray(parsed)) return parseLeaseList(parsed);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    const list = Array.isArray(obj.leases) ? obj.leases : null;
    if (!list) return null;
    return parseLeaseList(list);
  } catch {
    return null;
  }
}

export function isLeaseExpired(lease: SeatLease, now: Date): boolean {
  const started = Date.parse(lease.startedAt);
  if (!Number.isFinite(started)) return true;
  return now.getTime() >= started + lease.ttlSeconds * 1000;
}

export function isLeaseStale(lease: SeatLease, now: Date): boolean {
  return !isPidAlive(lease.pid) || isLeaseExpired(lease, now);
}

export function pruneLeases(leases: SeatLease[], now: Date): { kept: SeatLease[]; pruned: SeatLease[] } {
  const kept: SeatLease[] = [];
  const pruned: SeatLease[] = [];
  for (const lease of leases) {
    if (isLeaseStale(lease, now)) pruned.push(lease);
    else kept.push(lease);
  }
  return { kept, pruned };
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, STATE_FILE_MODE);
  try {
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  tryChmod(tmpPath, STATE_FILE_MODE);
  renameSync(tmpPath, filePath);
  tryChmod(filePath, STATE_FILE_MODE);
}

export function readOccupancyUnlocked(stateDir: string): { ledger: OccupancyLedger; malformed: boolean; warning: string | null } {
  const filePath = occupancyPath(stateDir);
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return { ledger: { leases: [] }, malformed: false, warning: null };
    }
    return {
      ledger: { leases: [] },
      malformed: true,
      warning: `occupancy.json unreadable at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const parsed = parseOccupancy(rawText);
  if (!parsed) {
    return {
      ledger: { leases: [] },
      malformed: true,
      warning: `occupancy.json is malformed at ${filePath}`,
    };
  }
  return { ledger: parsed, malformed: false, warning: null };
}

export function writeOccupancyUnlocked(stateDir: string, ledger: OccupancyLedger): void {
  atomicWriteJson(occupancyPath(stateDir), { leases: ledger.leases });
}

export async function withOccupancyLock<T>(
  stateDir: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  ensureStateDir(stateDir);
  return withExclusiveFileLock(occupancyLockPath(stateDir), fn);
}

export function withOccupancyLockSync<T>(stateDir: string, fn: () => T): T {
  ensureStateDir(stateDir);
  return withExclusiveFileLockSync(occupancyLockPath(stateDir), fn);
}

export async function readOccupancy(
  options: { stateDir?: string; now?: Date; warn?: (message: string) => void } = {},
): Promise<OccupancyReadResult> {
  const stateDir = options.stateDir ?? resolveInferenceStateDir();
  const now = options.now instanceof Date ? options.now : new Date();
  return withOccupancyLock(stateDir, () => {
    const loaded = readOccupancyUnlocked(stateDir);
    if (loaded.malformed) {
      options.warn?.(loaded.warning ?? "occupancy.json malformed");
      return { leases: [], pruned: [], malformed: true, warning: loaded.warning };
    }
    const { kept, pruned } = pruneLeases(loaded.ledger.leases, now);
    if (pruned.length > 0) writeOccupancyUnlocked(stateDir, { leases: kept });
    return { leases: kept, pruned, malformed: false, warning: null };
  });
}

export function seatKey(host: string, seat: number): string {
  return `${host}/${seat}`;
}

export function leasedSeatKeys(leases: SeatLease[]): Set<string> {
  return new Set(leases.map((lease) => seatKey(lease.host, lease.seat)));
}

export interface AcquireLeaseInput {
  host: string;
  seat: number;
  pid?: number;
  agentId?: string;
  agentName?: string;
  jobId?: string;
  issueId?: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  apiBaseUrl?: string;
  authToken?: string;
  fetchImpl?: IssueMetadataFetch;
  model?: string;
  ttlSeconds?: number;
  now?: Date;
  stateDir?: string;
}

export async function acquireSeatLease(input: AcquireLeaseInput): Promise<SeatLease> {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  const now = input.now instanceof Date ? input.now : new Date();
  const metadata = await resolveSeatLeaseIssueMetadata({
    issueId: input.issueId,
    issueIdentifier: input.issueIdentifier,
    issueTitle: input.issueTitle,
    projectName: input.projectName,
    apiBaseUrl: input.apiBaseUrl,
    authToken: input.authToken,
    fetchImpl: input.fetchImpl,
  });
  const lease: SeatLease = {
    host: input.host,
    seat: input.seat,
    pid: Number.isInteger(input.pid) && Number(input.pid) > 0 ? Number(input.pid) : process.pid,
    agentId: input.agentId ?? "",
    agentName: input.agentName ?? "",
    jobId: input.jobId ?? "",
    model: input.model ?? "",
    startedAt: now.toISOString(),
    ttlSeconds:
      Number.isFinite(Number(input.ttlSeconds)) && Number(input.ttlSeconds) > 0
        ? Math.floor(Number(input.ttlSeconds))
        : DEFAULT_LEASE_TTL_SECONDS,
  };
  if (input.issueId && input.issueId.trim()) lease.issueId = input.issueId.trim();
  applyIssueMetadataToLease(lease, metadata);

  return withOccupancyLock(stateDir, () => {
    const loaded = readOccupancyUnlocked(stateDir);
    if (loaded.malformed) {
      throw new Error(loaded.warning ?? "occupancy.json is malformed");
    }
    const { kept } = pruneLeases(loaded.ledger.leases, now);
    if (kept.some((row) => row.host === lease.host && row.seat === lease.seat)) {
      throw new Error(`seat ${lease.host}/${lease.seat} is already leased`);
    }
    kept.push(lease);
    writeOccupancyUnlocked(stateDir, { leases: kept });
    return lease;
  });
}

export interface ReleaseLeaseInput {
  host?: string;
  seat?: number;
  pid?: number;
  jobId?: string;
  stateDir?: string;
  now?: Date;
}

function leaseMatchesRelease(lease: SeatLease, input: ReleaseLeaseInput): boolean {
  const host = typeof input.host === "string" ? input.host.trim() : "";
  const seat = Number(input.seat);
  const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
  const pid = Number(input.pid);
  const hasHostSeat = Boolean(host) && Number.isInteger(seat) && seat >= 1;
  const hasJobId = Boolean(jobId);
  const hasPid = Number.isInteger(pid) && pid > 0;
  if (!hasHostSeat && !hasJobId) return false;
  if (hasHostSeat && (lease.host !== host || lease.seat !== seat)) return false;
  if (hasJobId && lease.jobId !== jobId) return false;
  if (hasPid && lease.pid !== pid) return false;
  return true;
}

function releaseSeatLeaseUnlocked(stateDir: string, input: ReleaseLeaseInput, now: Date): boolean {
  const loaded = readOccupancyUnlocked(stateDir);
  if (loaded.malformed) return false;
  const { kept } = pruneLeases(loaded.ledger.leases, now);
  const next = kept.filter((row) => !leaseMatchesRelease(row, input));
  const released = next.length !== kept.length;
  writeOccupancyUnlocked(stateDir, { leases: next });
  return released;
}

export async function releaseSeatLease(input: ReleaseLeaseInput): Promise<boolean> {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  const now = input.now instanceof Date ? input.now : new Date();
  return withOccupancyLock(stateDir, () => releaseSeatLeaseUnlocked(stateDir, input, now));
}

export function releaseSeatLeaseSync(input: ReleaseLeaseInput): boolean {
  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  const now = input.now instanceof Date ? input.now : new Date();
  return withOccupancyLockSync(stateDir, () => releaseSeatLeaseUnlocked(stateDir, input, now));
}
