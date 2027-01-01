import { isTier128kHostId, CONTEXT_TIER_128K_TOKENS } from "./host-tiers.js";
import type { RouterPolicy } from "./types.js";

/**
 * Planning-mode routing rules (Ben, 2026-12-31, after GOO-4457).
 * Policy-driven so the agent list and limits live in router-policy.json:
 *
 *   "planningModeRules": [
 *     { "agentIds": ["<agent id>"], "issueWorkMode": "planning",
 *       "turnBudget": 60, "minLocalContextTokens": 131072 }
 *   ]
 *
 * A rule matches when the run's agent id is listed and the issue work mode
 * (context.paperclipIssue.workMode, or the wake payload) equals issueWorkMode.
 */
export interface PlanningModeRule {
  agentIds: string[];
  issueWorkMode: string;
  turnBudget?: number;
  minLocalContextTokens?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Same sources as adapter-utils readPaperclipIssueWorkModeFromContext. */
export function readIssueWorkMode(context: unknown): string | null {
  const ctx = asRecord(context);
  if (!ctx) return null;
  const issue = asRecord(ctx.paperclipIssue);
  const direct = typeof issue?.workMode === "string" ? issue.workMode.trim() : "";
  if (direct) return direct;
  const wake = asRecord(ctx.paperclipWake);
  const wakeIssue = asRecord(wake?.issue);
  const fromWake = typeof wakeIssue?.workMode === "string" ? wakeIssue.workMode.trim() : "";
  if (fromWake) return fromWake;
  const top = typeof ctx.issueWorkMode === "string" ? ctx.issueWorkMode.trim() : "";
  return top || null;
}

export function matchPlanningModeRule(
  policy: Partial<RouterPolicy> | null | undefined,
  agentId: string | null | undefined,
  context: unknown,
): PlanningModeRule | null {
  const rules = (policy as { planningModeRules?: unknown } | null | undefined)?.planningModeRules;
  if (!Array.isArray(rules) || !agentId) return null;
  const workMode = readIssueWorkMode(context);
  if (!workMode) return null;
  for (const raw of rules) {
    const rule = asRecord(raw);
    if (!rule) continue;
    const agentIds = Array.isArray(rule.agentIds)
      ? rule.agentIds.filter((id): id is string => typeof id === "string").map((id) => id.trim())
      : [];
    const mode = typeof rule.issueWorkMode === "string" && rule.issueWorkMode.trim() ? rule.issueWorkMode.trim() : "planning";
    if (!agentIds.includes(agentId.trim()) || mode !== workMode) continue;
    const turnBudget = Number(rule.turnBudget);
    const minCtx = Number(rule.minLocalContextTokens);
    return {
      agentIds,
      issueWorkMode: mode,
      ...(Number.isFinite(turnBudget) && turnBudget >= 1 ? { turnBudget: Math.floor(turnBudget) } : {}),
      ...(Number.isFinite(minCtx) && minCtx > 0 ? { minLocalContextTokens: Math.floor(minCtx) } : {}),
    };
  }
  return null;
}

/**
 * A local seat meets the planning context floor when its reported context cap
 * is at least the floor. Forge and Caroline are the known 128k tier, so they
 * also qualify for a 131072 floor even if a stale config lists a lower cap.
 */
export function hostMeetsContextFloor(
  host: { id?: string | null; contextCap?: number | null },
  minContextTokens: number,
): boolean {
  const cap = Number(host.contextCap);
  if (Number.isFinite(cap) && cap >= minContextTokens) return true;
  return minContextTokens <= CONTEXT_TIER_128K_TOKENS && isTier128kHostId(host.id ?? "");
}
