import { homedir } from "node:os";
import path from "node:path";

/** Persistent pool-state dir used by deploy-scripts-release.sh. */
export const DEFAULT_POOL_STATE_DIR = path.join(homedir(), ".paperclip", "pool-state");
export const POOL_CAP_STATE_FILE = "pool-cap-state.json";
export const POOL_CAP_STATE_SHADOW_FILE = "pool-cap-state.shadow.json";

function envPath(name: string, env: NodeJS.ProcessEnv): string {
  const raw = typeof env[name] === "string" ? env[name]!.trim() : "";
  return raw;
}

/**
 * Same override order as pool-cap-switch: POOL_CAP_STATE, then POOL_CAP_DIR,
 * then GULP_HOME. Unset, the live file is the persistent pool-state path
 * (the release dir only holds a symlink to that file).
 */
export function resolvePoolCapStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = envPath("POOL_CAP_STATE", env);
  if (override) return path.resolve(override);
  const dir = envPath("POOL_CAP_DIR", env) || envPath("GULP_HOME", env);
  if (dir) return path.join(path.resolve(dir), POOL_CAP_STATE_FILE);
  return path.join(DEFAULT_POOL_STATE_DIR, POOL_CAP_STATE_FILE);
}

export function resolvePoolCapShadowPath(statePath: string): string {
  return path.join(path.dirname(statePath), POOL_CAP_STATE_SHADOW_FILE);
}

export function resolveHermesAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = envPath("POOL_USAGE_AUTH_PATH", env);
  if (override) return path.resolve(override);
  return path.join(homedir(), ".hermes", "auth.json");
}
