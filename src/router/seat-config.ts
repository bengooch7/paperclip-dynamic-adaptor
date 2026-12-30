import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { withExclusiveFileLock } from "./file-lock.js";
import {
  STATE_FILE_MODE,
  ensureStateDir,
  resolveInferenceStateDir,
  seatConfigPath,
  tryChmod,
} from "./inference-state.js";

export const SEAT_CONFIG_VERSION = 1;
export const FALLBACK_SEATS = 1;
export const MIN_SEATS = 1;
export const MAX_SEATS = 16;
export const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface SeatConfigHostEntry {
  seats: number;
}

export interface SeatConfig {
  version: 1;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  hosts: Record<string, SeatConfigHostEntry>;
}

export type SeatConfigReadResult =
  | {
      ok: true;
      missing: boolean;
      path: string;
      config: SeatConfig;
    }
  | {
      ok: false;
      missing: false;
      path: string;
      error: string;
      config: null;
    };

export class SeatConfigValidationError extends Error {
  readonly status = 400;
}

export class SeatConfigConflictError extends Error {
  readonly status = 409;
  readonly currentRevision: number;
  readonly currentConfig: SeatConfig;

  constructor(message: string, currentRevision: number, currentConfig: SeatConfig) {
    super(message);
    this.currentRevision = currentRevision;
    this.currentConfig = currentConfig;
  }
}

export class SeatConfigNotFoundError extends Error {
  readonly status = 404;
}

export class SeatConfigCorruptError extends Error {
  readonly status = 422;
}

export class SeatConfigSymlinkError extends Error {
  readonly status = 500;
}

export function emptySeatConfig(): SeatConfig {
  return {
    version: SEAT_CONFIG_VERSION,
    revision: 0,
    updatedAt: null,
    updatedBy: null,
    hosts: {},
  };
}

export function isValidHostId(hostId: unknown): hostId is string {
  return typeof hostId === "string" && HOST_ID_RE.test(hostId);
}

export function isValidSeatCount(seats: unknown): seats is number {
  return typeof seats === "number" && Number.isInteger(seats) && seats >= MIN_SEATS && seats <= MAX_SEATS;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

export function parseSeatConfig(rawText: string): { ok: true; config: SeatConfig } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "Invalid JSON in seat-config file" };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "Seat config root must be a JSON object" };
  }

  if (parsed.version !== SEAT_CONFIG_VERSION) {
    return { ok: false, error: `Unsupported seat config version: ${String(parsed.version)}` };
  }

  if (
    typeof parsed.revision !== "number" ||
    !Number.isSafeInteger(parsed.revision) ||
    parsed.revision < 0
  ) {
    return { ok: false, error: "Invalid revision in seat config" };
  }

  let updatedAt: string | null = null;
  if (parsed.updatedAt === null || parsed.updatedAt === undefined) {
    updatedAt = null;
  } else if (typeof parsed.updatedAt === "string" && Number.isFinite(Date.parse(parsed.updatedAt))) {
    updatedAt = parsed.updatedAt;
  } else {
    return { ok: false, error: "Invalid updatedAt timestamp in seat config" };
  }

  let updatedBy: string | null = null;
  if (parsed.updatedBy === null || parsed.updatedBy === undefined) {
    updatedBy = null;
  } else if (typeof parsed.updatedBy === "string" && parsed.updatedBy.trim().length > 0) {
    updatedBy = parsed.updatedBy;
  } else {
    return { ok: false, error: "Invalid updatedBy in seat config" };
  }

  if (!isPlainRecord(parsed.hosts)) {
    return { ok: false, error: "Seat config hosts must be an object" };
  }

  const hosts: Record<string, SeatConfigHostEntry> = {};
  for (const [hostId, entry] of Object.entries(parsed.hosts)) {
    if (!isValidHostId(hostId)) {
      return { ok: false, error: `Invalid host id in seat config: ${hostId}` };
    }
    if (!isPlainRecord(entry) || !isValidSeatCount(entry.seats)) {
      return { ok: false, error: `Invalid seat count for host ${hostId}` };
    }
    hosts[hostId] = { seats: entry.seats };
  }

  return {
    ok: true,
    config: {
      version: SEAT_CONFIG_VERSION,
      revision: parsed.revision,
      updatedAt,
      updatedBy,
      hosts,
    },
  };
}

function assertNotSymlink(targetPath: string, expectedType: "file" | "dir"): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new SeatConfigSymlinkError(`Refusing symlink at ${targetPath}`);
  }
  if (expectedType === "file" && !st.isFile()) {
    throw new SeatConfigSymlinkError(`Expected regular file at ${targetPath}`);
  }
  if (expectedType === "dir" && !st.isDirectory()) {
    throw new SeatConfigSymlinkError(`Expected directory at ${targetPath}`);
  }
}

function readExistingTarget(targetPath: string): SeatConfigReadResult {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        missing: false,
        path: targetPath,
        error: "Seat config target must be a regular file, not a symlink",
        config: null,
      };
    }
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return {
        ok: true,
        missing: true,
        path: targetPath,
        config: emptySeatConfig(),
      };
    }
    return {
      ok: false,
      missing: false,
      path: targetPath,
      error: err instanceof Error ? err.message : String(err),
      config: null,
    };
  }

  let fd: number | null = null;
  try {
    fd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        ok: false,
        missing: false,
        path: targetPath,
        error: "Seat config target is not a regular file",
        config: null,
      };
    }
    const rawText = readFileSync(fd, "utf8");
    const parsed = parseSeatConfig(rawText);
    if (!parsed.ok) {
      return {
        ok: false,
        missing: false,
        path: targetPath,
        error: parsed.error,
        config: null,
      };
    }
    return {
      ok: true,
      missing: false,
      path: targetPath,
      config: parsed.config,
    };
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return {
        ok: true,
        missing: true,
        path: targetPath,
        config: emptySeatConfig(),
      };
    }
    return {
      ok: false,
      missing: false,
      path: targetPath,
      error: err instanceof Error ? err.message : String(err),
      config: null,
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function readSeatConfig(stateDir = resolveInferenceStateDir()): SeatConfigReadResult {
  return readExistingTarget(seatConfigPath(stateDir));
}

export function seatCountFor(
  configOrResult: SeatConfig | SeatConfigReadResult | null | undefined,
  hostId: string,
  options: { log?: (message: string) => void } = {},
): number {
  const log = options.log ?? ((msg: string) => console.warn(msg));
  if (!configOrResult) {
    log(`seat-config-fallback host=${hostId} reason=missing_config`);
    return FALLBACK_SEATS;
  }
  if ("ok" in configOrResult) {
    if (!configOrResult.ok || !configOrResult.config) {
      log(`seat-config-fallback host=${hostId} reason=invalid_config`);
      return FALLBACK_SEATS;
    }
    const entry = configOrResult.config.hosts[hostId];
    if (entry && isValidSeatCount(entry.seats)) {
      return entry.seats;
    }
    log(`seat-config-fallback host=${hostId} reason=${configOrResult.missing ? "missing_file" : "host_not_set"}`);
    return FALLBACK_SEATS;
  }

  const entry = configOrResult.hosts[hostId];
  if (entry && isValidSeatCount(entry.seats)) {
    return entry.seats;
  }
  log(`seat-config-fallback host=${hostId} reason=host_not_set`);
  return FALLBACK_SEATS;
}

export interface WriteSeatConfigInput {
  stateDir?: string;
  hostId: string;
  expectRevision: number;
  updatedBy: string;
  seats?: number;
  delete?: boolean;
  now?: Date;
  /** Test-only override for deterministic temp-file symlink tests. */
  tempFileName?: string;
}

function seatConfigLockPath(stateDir: string): string {
  return path.join(stateDir, ".seat-config.lock");
}

function writeAtomicNoFollow(
  stateDir: string,
  targetPath: string,
  payload: string,
  tempFileName?: string,
): void {
  const resolvedTmpName = tempFileName ?? `.seat-config.tmp-${process.pid}-${randomUUID()}`;
  const tmpPath = path.join(stateDir, resolvedTmpName);
  let fd: number | null = null;
  try {
    assertNotSymlink(tmpPath, "file");
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      STATE_FILE_MODE,
    );
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new SeatConfigSymlinkError(`Temp file ${tmpPath} is not a regular file`);
    }
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    assertNotSymlink(tmpPath, "file");
    assertNotSymlink(targetPath, "file");
    tryChmod(tmpPath, STATE_FILE_MODE);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export async function writeSeatConfig(input: WriteSeatConfigInput): Promise<SeatConfig> {
  if (!isValidHostId(input.hostId)) {
    throw new SeatConfigValidationError(
      `Invalid hostId "${String(input.hostId)}"; must match ${HOST_ID_RE.source}`,
    );
  }
  if (
    typeof input.expectRevision !== "number" ||
    !Number.isSafeInteger(input.expectRevision) ||
    input.expectRevision < 0
  ) {
    throw new SeatConfigValidationError("expectRevision must be a non-negative integer");
  }
  if (typeof input.updatedBy !== "string" || input.updatedBy.trim().length === 0) {
    throw new SeatConfigValidationError("updatedBy must be a non-empty string");
  }
  if (!input.delete && !isValidSeatCount(input.seats)) {
    throw new SeatConfigValidationError(
      `seats must be an integer between ${MIN_SEATS} and ${MAX_SEATS}`,
    );
  }

  const stateDir = input.stateDir ?? resolveInferenceStateDir();
  ensureStateDir(stateDir);
  assertNotSymlink(stateDir, "dir");

  const targetPath = seatConfigPath(stateDir);
  const lockPath = seatConfigLockPath(stateDir);
  assertNotSymlink(lockPath, "file");

  return withExclusiveFileLock(lockPath, async () => {
    assertNotSymlink(targetPath, "file");
    const existing = readExistingTarget(targetPath);
    if (!existing.ok) {
      if (existing.error.toLowerCase().includes("symlink")) {
        throw new SeatConfigSymlinkError(existing.error);
      }
      throw new SeatConfigCorruptError(
        `Existing seat config at ${targetPath} is invalid (${existing.error}); refusing to overwrite`,
      );
    }

    const current = existing.config;
    if (input.expectRevision !== current.revision) {
      throw new SeatConfigConflictError(
        `Revision conflict: expected ${input.expectRevision}, current is ${current.revision}`,
        current.revision,
        current,
      );
    }

    const nextHosts: Record<string, SeatConfigHostEntry> = { ...current.hosts };
    if (input.delete) {
      if (!Object.hasOwn(nextHosts, input.hostId)) {
        throw new SeatConfigNotFoundError(`Host "${input.hostId}" is not configured`);
      }
      delete nextHosts[input.hostId];
    } else {
      nextHosts[input.hostId] = { seats: input.seats! };
    }

    const nextConfig: SeatConfig = {
      version: SEAT_CONFIG_VERSION,
      revision: current.revision + 1,
      updatedAt: (input.now ?? new Date()).toISOString(),
      updatedBy: input.updatedBy.trim(),
      hosts: nextHosts,
    };

    writeAtomicNoFollow(stateDir, targetPath, `${JSON.stringify(nextConfig, null, 2)}\n`, input.tempFileName);
    return nextConfig;
  });
}
