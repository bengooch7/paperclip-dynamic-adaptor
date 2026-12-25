import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

/** Production default. Tests and callers override with PAPERCLIP_INFERENCE_STATE_DIR. */
export const DEFAULT_INFERENCE_STATE_DIR = "/var/lib/paperclip-inference-state";

export const OCCUPANCY_FILE_NAME = "occupancy.json";
export const OCCUPANCY_LOCK_FILE_NAME = "occupancy.lock";
export const DECISION_LOG_FILE_NAME = "local-seat-decisions.jsonl";
export const DRAIN_DIR_NAME = "drain";
export const DRAIN_HOSTS_FILE_NAME = "hosts.json";

export const DEFAULT_LEASE_TTL_SECONDS = 1800;
export const STATE_FILE_MODE = 0o640;
export const STATE_DIR_MODE = 0o750;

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

export function drainHostsPath(stateDir = resolveInferenceStateDir()): string {
  return path.join(stateDir, DRAIN_DIR_NAME, DRAIN_HOSTS_FILE_NAME);
}

export function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Tests and restricted hosts may deny chmod; never crash the router.
  }
}

export function ensureStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: STATE_DIR_MODE });
  tryChmod(stateDir, STATE_DIR_MODE);
  const drainDir = path.join(stateDir, DRAIN_DIR_NAME);
  mkdirSync(drainDir, { recursive: true, mode: STATE_DIR_MODE });
  tryChmod(drainDir, STATE_DIR_MODE);
}
