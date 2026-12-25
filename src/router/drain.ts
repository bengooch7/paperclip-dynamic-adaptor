import { readFileSync } from "node:fs";
import { drainHostsPath, resolveInferenceStateDir } from "./inference-state.js";

export interface HostDrainRecord {
  drained: boolean;
  resumeAt: string | null;
  reason?: string;
}

export interface DrainReadResult {
  hosts: Record<string, HostDrainRecord>;
  missing: boolean;
  malformed: boolean;
  warning: string | null;
}

function asDrainRecord(raw: unknown): HostDrainRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.drained !== "boolean") return null;
  let resumeAt: string | null = null;
  if (obj.resumeAt === null || obj.resumeAt === undefined) {
    resumeAt = null;
  } else if (typeof obj.resumeAt === "string") {
    resumeAt = obj.resumeAt;
  } else {
    return null;
  }
  const record: HostDrainRecord = { drained: obj.drained, resumeAt };
  if (typeof obj.reason === "string" && obj.reason.trim()) record.reason = obj.reason.trim();
  return record;
}

function parseDrainDocument(raw: unknown): Record<string, HostDrainRecord> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const source =
    obj.hosts && typeof obj.hosts === "object" && !Array.isArray(obj.hosts)
      ? (obj.hosts as Record<string, unknown>)
      : obj;
  const hosts: Record<string, HostDrainRecord> = {};
  for (const [hostId, value] of Object.entries(source)) {
    if (hostId === "hosts") continue;
    const record = asDrainRecord(value);
    if (!record) return null;
    hosts[hostId] = record;
  }
  return hosts;
}

/**
 * Canonical drain file shape (written by M.D.R., read-only here):
 *   { "hosts": { "<hostId>": { "drained": boolean, "resumeAt": string | null, "reason"?: string } } }
 * A direct `{ "<hostId>": { ... } }` map is also accepted.
 *
 * A host is drained iff drained === true AND (resumeAt === null OR Date.parse(resumeAt) > now).
 * Missing file → all hosts available.
 * Malformed file or malformed resumeAt → warn and fail closed (treat hosts as drained).
 */
export function readDrainState(
  options: { stateDir?: string; now?: Date; warn?: (message: string) => void } = {},
): DrainReadResult {
  const stateDir = options.stateDir ?? resolveInferenceStateDir();
  const filePath = drainHostsPath(stateDir);
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT") {
      return { hosts: {}, missing: true, malformed: false, warning: null };
    }
    const warning = `drain/hosts.json unreadable at ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
    options.warn?.(warning);
    return { hosts: {}, missing: false, malformed: true, warning };
  }

  try {
    const parsed = parseDrainDocument(JSON.parse(rawText) as unknown);
    if (!parsed) {
      const warning = `drain/hosts.json is malformed at ${filePath}; treating all hosts as drained`;
      options.warn?.(warning);
      return { hosts: {}, missing: false, malformed: true, warning };
    }
    return { hosts: parsed, missing: false, malformed: false, warning: null };
  } catch (err) {
    const warning = `drain/hosts.json is malformed at ${filePath}: ${err instanceof Error ? err.message : String(err)}; treating all hosts as drained`;
    options.warn?.(warning);
    return { hosts: {}, missing: false, malformed: true, warning };
  }
}

export function isHostDrained(
  hostId: string,
  drain: DrainReadResult | Record<string, HostDrainRecord>,
  now: Date = new Date(),
): boolean {
  if ("malformed" in drain && (drain as DrainReadResult).malformed) return true;
  const hosts = "hosts" in drain && drain.hosts && typeof drain.hosts === "object" && "missing" in drain
    ? (drain as DrainReadResult).hosts
    : (drain as Record<string, HostDrainRecord>);
  const record = hosts[hostId];
  if (!record || record.drained !== true) return false;
  if (record.resumeAt === null) return true;
  const resumeMs = Date.parse(record.resumeAt);
  if (!Number.isFinite(resumeMs)) return true;
  return resumeMs > now.getTime();
}
