import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { resolveGrokPacePath, STATE_FILE_MODE, tryChmod } from "./inference-state.js";
import type {
  AgentRoutingOverrides,
  PaceEvaluation,
  ProviderConfig,
  RouterPolicy,
  SubscriptionPoolReading,
} from "./types.js";

const MS_PER_DAY = 86_400_000;
export const GROK_PACE_SNAPSHOT_VERSION = 1;
export const GROK_PACE_WRITE_COALESCE_MS = 5000;
export const GROK_PACE_MULTIPLIER_MIN = 0;
export const GROK_PACE_MULTIPLIER_MAX = 2;

export interface GrokPaceSnapshot {
  version: 1;
  paceMultiplier: number;
  reason: string;
  readAt: string;
  poolSnapshotReadAt: string;
}

interface LastGrokPaceWrite {
  path: string;
  paceMultiplier: number;
  reason: string;
  poolSnapshotReadAt: string;
  writtenAtMs: number;
}

let lastGrokPaceWrite: LastGrokPaceWrite | null = null;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function clampPaceMultiplier(value: number): number {
  return clamp(value, GROK_PACE_MULTIPLIER_MIN, GROK_PACE_MULTIPLIER_MAX);
}

export function resetGrokPaceExportState(): void {
  lastGrokPaceWrite = null;
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

function atomicWriteGrokPace(filePath: string, snapshot: GrokPaceSnapshot): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.grok-pace.json.tmp.${process.pid}.${randomBytes(8).toString("hex")}`,
  );
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      STATE_FILE_MODE,
    );
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      fd = undefined;
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // tmp may not exist
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  tryChmod(tmpPath, STATE_FILE_MODE);
  renameSync(tmpPath, filePath);
  tryChmod(filePath, STATE_FILE_MODE);
}

/**
 * Best-effort, non-secret Grok pace snapshot for MDR's usage speedometer.
 * Never throws. Never chown/chgrp. Coalesces unchanged writes within 5s.
 */
export function exportGrokPaceSnapshot(input: {
  paceMultiplier: number;
  reason: string;
  readAt: string;
  poolSnapshotReadAt?: string | null;
  nowMs?: number;
  filePath?: string;
}): boolean {
  try {
    const filePath = input.filePath ?? resolveGrokPacePath();
    const snapshot: GrokPaceSnapshot = {
      version: GROK_PACE_SNAPSHOT_VERSION,
      paceMultiplier: clampPaceMultiplier(input.paceMultiplier),
      reason: typeof input.reason === "string" ? input.reason : "",
      readAt: typeof input.readAt === "string" && input.readAt ? input.readAt : new Date().toISOString(),
      poolSnapshotReadAt:
        typeof input.poolSnapshotReadAt === "string" ? input.poolSnapshotReadAt : "",
    };
    const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
    if (
      lastGrokPaceWrite &&
      lastGrokPaceWrite.path === filePath &&
      lastGrokPaceWrite.paceMultiplier === snapshot.paceMultiplier &&
      lastGrokPaceWrite.reason === snapshot.reason &&
      lastGrokPaceWrite.poolSnapshotReadAt === snapshot.poolSnapshotReadAt &&
      nowMs - lastGrokPaceWrite.writtenAtMs <= GROK_PACE_WRITE_COALESCE_MS
    ) {
      return false;
    }
    atomicWriteGrokPace(filePath, snapshot);
    lastGrokPaceWrite = {
      path: filePath,
      paceMultiplier: snapshot.paceMultiplier,
      reason: snapshot.reason,
      poolSnapshotReadAt: snapshot.poolSnapshotReadAt,
      writtenAtMs: nowMs,
    };
    return true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOTDIR") {
      return false;
    }
    return false;
  }
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveBoolOverride(
  agentValue: boolean | null | undefined,
  globalValue: boolean,
): boolean {
  return typeof agentValue === "boolean" ? agentValue : globalValue;
}

/**
 * Pure Stage-2 pace evaluation for any subscription-kind provider.
 * Implements 48-hour end-of-week decay (D), active locked reserve (L),
 * linear pace target (P), and fail-closed stale / reserve / 429 handling.
 */
export function computeSubscriptionPaceMultiplier(
  provider: ProviderConfig,
  reading: SubscriptionPoolReading | undefined,
  policy: RouterPolicy,
  now: Date,
  overrides?: AgentRoutingOverrides,
): PaceEvaluation {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const ignorePace = resolveBoolOverride(overrides?.ignorePace, policy.ignorePace);
  const ignoreReserve = resolveBoolOverride(overrides?.ignoreReserve, policy.ignoreReserve);

  if (!reading) {
    return {
      providerId: provider.id,
      elapsedDays: 0,
      decay: 1,
      lockedReserve: 0,
      paceTarget: 0,
      multiplier: ignoreReserve ? 1 : 0,
      stale: true,
      rateLimited: false,
      usingExtraCredits: false,
      reason: "missing-reading",
    };
  }

  const readAtMs = parseMs(reading.readAt);
  const stale =
    readAtMs === null ||
    nowMs - readAtMs < 0 ||
    nowMs - readAtMs > Math.max(0, policy.maxReadingAgeMs);

  const limitedUntilMs = parseMs(reading.rateLimitedUntil);
  const rateLimited = limitedUntilMs !== null && limitedUntilMs > nowMs;
  if (rateLimited) {
    return {
      providerId: provider.id,
      elapsedDays: 0,
      decay: 1,
      lockedReserve: 0,
      paceTarget: 0,
      multiplier: 0,
      stale,
      rateLimited: true,
      usingExtraCredits: false,
      reason: "rate-limited",
    };
  }

  const cycleDays = Number.isFinite(reading.cycleDays) && Number(reading.cycleDays) > 0
    ? Number(reading.cycleDays)
    : 7;
  const cycleStartMs = parseMs(reading.cycleStart);
  const elapsedDays = cycleStartMs === null ? 0 : clamp((nowMs - cycleStartMs) / MS_PER_DAY, 0, cycleDays);

  const bBot = clamp(provider.botSharePercent ?? policy.defaultBotSharePercent, 0, 100);
  const bSafe = clamp(provider.safetyBufferPercent ?? policy.defaultSafetyBufferPercent, 0, 100);
  const bBase = Math.max(0, 100 - bBot - bSafe);
  const wUsed = clamp(reading.botUsedPercent ?? 0, 0, 100);

  // 48-hour end-of-cycle decay releases unused bot/safety reserves smoothly.
  const decay = clamp((cycleDays - elapsedDays) / 2, 0, 1);
  const lockedReserve = ignoreReserve ? 0 : (Math.max(0, bBot - wUsed) + bSafe) * decay;
  const paceTarget = Math.max(0.1, bBase * ((cycleDays - elapsedDays) / cycleDays) + lockedReserve);

  if (stale || reading.remainingPercent === null || !Number.isFinite(reading.remainingPercent)) {
    return {
      providerId: provider.id,
      elapsedDays,
      decay,
      lockedReserve,
      paceTarget,
      multiplier: ignoreReserve ? 1 : 0,
      stale: true,
      rateLimited: false,
      usingExtraCredits: false,
      reason: "stale-or-unknown",
    };
  }

  const remaining = clamp(reading.remainingPercent, 0, 100);
  const extraCredits = Number(reading.extraCreditsRemaining ?? 0);

  if (remaining > 0) {
    if (remaining <= lockedReserve && !ignoreReserve) {
      return {
        providerId: provider.id,
        elapsedDays,
        decay,
        lockedReserve,
        paceTarget,
        multiplier: 0,
        stale: false,
        rateLimited: false,
        usingExtraCredits: false,
        reason: "reserve-locked",
      };
    }
    if (ignorePace) {
      return {
        providerId: provider.id,
        elapsedDays,
        decay,
        lockedReserve,
        paceTarget,
        multiplier: 1,
        stale: false,
        rateLimited: false,
        usingExtraCredits: false,
        reason: "ignore-pace",
      };
    }
    const multiplier = clamp((remaining - lockedReserve) / Math.max(0.1, paceTarget - lockedReserve), 0, 2);
    return {
      providerId: provider.id,
      elapsedDays,
      decay,
      lockedReserve,
      paceTarget,
      multiplier,
      stale: false,
      rateLimited: false,
      usingExtraCredits: false,
      reason: "paced",
    };
  }

  if (policy.useExtraCredits && extraCredits > 0) {
    const mult = clamp(
      provider.extraCreditsMultiplier ?? policy.defaultExtraCreditsMultiplier,
      0,
      2,
    );
    return {
      providerId: provider.id,
      elapsedDays,
      decay,
      lockedReserve,
      paceTarget,
      multiplier: mult,
      stale: false,
      rateLimited: false,
      usingExtraCredits: true,
      reason: "extra-credits",
    };
  }

  return {
    providerId: provider.id,
    elapsedDays,
    decay,
    lockedReserve,
    paceTarget,
    multiplier: 0,
    stale: false,
    rateLimited: false,
    usingExtraCredits: false,
    reason: policy.useExtraCredits ? "exhausted" : "extra-credits-disabled",
  };
}
