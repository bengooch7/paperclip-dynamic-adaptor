import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

/** Production default. Tests and callers override with PAPERCLIP_INFERENCE_STATE_DIR. */
export const DEFAULT_INFERENCE_STATE_DIR = "/var/lib/paperclip-inference-state";

export const OCCUPANCY_FILE_NAME = "occupancy.json";
export const OCCUPANCY_LOCK_FILE_NAME = "occupancy.lock";
export const DECISION_LOG_FILE_NAME = "local-seat-decisions.jsonl";
export const SEAT_CONFIG_FILE_NAME = "seat-config.json";
export const DRAIN_DIR_NAME = "drain";
export const DRAIN_HOSTS_FILE_NAME = "hosts.json";
export const GROK_PACE_FILE_NAME = "grok-pace.json";
export const GROK_PACE_PATH_ENV = "GROK_PACE_PATH";
export const DEFAULT_GROK_PACE_PATH = path.join(DEFAULT_INFERENCE_STATE_DIR, GROK_PACE_FILE_NAME);

export const DEFAULT_LEASE_TTL_SECONDS = 1800;
export const STATE_FILE_MODE = 0o640;

export function resolveInferenceStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.PAPERCLIP_INFERENCE_STATE_DIR === "string"
    ? env.PAPERCLIP_INFERENCE_STATE_DIR.trim()
    : "";
  return override || DEFAULT_INFERENCE_STATE_DIR;
}

export function occupancyPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, OCCUPANCY_FILE_NAME);
}

export function occupancyLockPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, OCCUPANCY_LOCK_FILE_NAME);
}

export function decisionLogPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, DECISION_LOG_FILE_NAME);
}

export function seatConfigPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, SEAT_CONFIG_FILE_NAME);
}

export function drainHostsPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, DRAIN_DIR_NAME, DRAIN_HOSTS_FILE_NAME);
}

export function resolveGrokPacePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.GROK_PACE_PATH === "string" ? env.GROK_PACE_PATH.trim() : "";
  if (override) return override;
  // Follow PAPERCLIP_INFERENCE_STATE_DIR so tests/e2e that redirect the state dir
  // cannot fall through to the live /var/lib/paperclip-inference-state/grok-pace.json.
  return path.join(resolveInferenceStateDir(env), GROK_PACE_FILE_NAME);
}

function isSameOrChildPath(parentDir: string, candidatePath: string): boolean {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** When Vitest is running, refuse any write under the live inference-state directory. */
export function assertVitestDoesNotWriteLiveInferenceState(targetPath: string): void {
  if (!process.env.VITEST) return;
  if (isSameOrChildPath(DEFAULT_INFERENCE_STATE_DIR, targetPath)) {
    throw new Error(
      `Refusing to write live inference state from tests: ${path.resolve(targetPath)}`,
    );
  }
}

export function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Tests and restricted hosts may deny chmod; never crash the router.
  }
}

export function ensureStateDir(stateDir: string): void {
  assertVitestDoesNotWriteLiveInferenceState(stateDir);
  // Create missing directories only. Never chmod an existing stateDir: provisioning
  // owns setgid bits and default ACLs on /var/lib/paperclip-inference-state.
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(path.join(stateDir, DRAIN_DIR_NAME), { recursive: true });
}
