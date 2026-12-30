import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import type { Decision } from "./types.js";

export interface DecisionLogEntry {
  at: string;
  jobId: string;
  mode: string;
  enforce: boolean;
  kind: Decision["kind"];
  providerId: string | null;
  providerKind: string | null;
  hostId: string | null;
  model: string | null;
  effort: string | null;
  turnBudget: number | null;
  turnBudgetOverride?: {
    minTurnBudget?: number;
    maxTurnBudget?: number;
    before: number;
    after: number;
  };
  usedFallback: boolean;
  reason: string;
  sensitivity: string;
  size: string;
  workType: string;
  contentHash: string | null;
  evaluations: Array<{
    id: string;
    mask: 0 | 1;
    maskReason: string;
    finalScore: number;
  }>;
}

/**
 * Append one sanitized routing decision line (JSONL, mode 0600, O_NOFOLLOW).
 * Never persists card titles, descriptions, prompts, or secrets.
 */
export function appendDecisionLog(logPath: string, entry: DecisionLogEntry): boolean {
  if (!logPath || typeof logPath !== "string") return false;
  let fd: number | null = null;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    fd = openSync(
      logPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    const st = fstatSync(fd);
    if (!st.isFile()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) return false;
    const line = `${JSON.stringify(entry)}\n`;
    writeSync(fd, line, undefined, "utf8");
    return true;
  } catch {
    return false;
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
