import type { AgentRoutingOverrides, RouterPolicy } from "./types.js";

/**
 * Per-agent turn budget rules (GOO-4335; Ben, 2027-01-01 8:10 AM CST, Ron at 80).
 * Policy-driven, same shape family as planningModeRules, so the agent list lives
 * in router-policy.json and no agent adapter config has to change:
 *
 *   "agentTurnBudgetRules": [
 *     { "agentIds": ["<agent id>"], "minTurnBudget": 80, "maxTurnBudget": 80 }
 *   ]
 *
 * minTurnBudget is a floor applied after the global maxTurnBudget clamp, so it can
 * lift the named agent above that clamp. maxTurnBudget replaces the global clamp
 * for the named agent only. Either bound may be omitted.
 *
 * Precedence, highest first:
 *   1. A matching planningModeRules turnBudget. It is exact for that agent and
 *      work mode, so the per-agent rule is not applied on that run.
 *   2. The agent adapter config dynamicRouter.overrides minTurnBudget or
 *      maxTurnBudget (#21), when either is valid.
 *   3. The first agentTurnBudgetRules entry naming the agent.
 * With no agentTurnBudgetRules, resolution is unchanged.
 */
export interface AgentTurnBudgetRule {
  agentIds: string[];
  minTurnBudget?: number;
  maxTurnBudget?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Same validity rule as the #21 adapter overrides: a finite number >= 1, floored. */
function bound(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  return floored >= 1 ? floored : undefined;
}

export function matchAgentTurnBudgetRule(
  policy: Partial<RouterPolicy> | null | undefined,
  agentId: string | null | undefined,
): AgentTurnBudgetRule | null {
  const rules = (policy as { agentTurnBudgetRules?: unknown } | null | undefined)?.agentTurnBudgetRules;
  if (!Array.isArray(rules) || typeof agentId !== "string" || !agentId.trim()) return null;
  const wanted = agentId.trim();
  for (const raw of rules) {
    const rule = asRecord(raw);
    if (!rule) continue;
    const agentIds = Array.isArray(rule.agentIds)
      ? rule.agentIds.filter((id): id is string => typeof id === "string").map((id) => id.trim())
      : [];
    if (!agentIds.includes(wanted)) continue;
    const minTurnBudget = bound(rule.minTurnBudget);
    const maxTurnBudget = bound(rule.maxTurnBudget);
    if (minTurnBudget === undefined && maxTurnBudget === undefined) continue;
    return {
      agentIds,
      ...(minTurnBudget !== undefined ? { minTurnBudget } : {}),
      ...(maxTurnBudget !== undefined ? { maxTurnBudget } : {}),
    };
  }
  return null;
}

/**
 * Overrides to use for turn-budget resolution. Returns adapterOverrides unchanged
 * (same reference) unless a policy rule applies and neither higher-precedence
 * source does, so the default path is identical to before.
 */
export function applyAgentTurnBudgetRule(
  adapterOverrides: AgentRoutingOverrides | undefined,
  rule: AgentTurnBudgetRule | null,
  planningTurnBudget: number | undefined,
): AgentRoutingOverrides | undefined {
  if (!rule || planningTurnBudget !== undefined) return adapterOverrides;
  if (bound(adapterOverrides?.minTurnBudget) !== undefined || bound(adapterOverrides?.maxTurnBudget) !== undefined) {
    return adapterOverrides;
  }
  return {
    ...(adapterOverrides ?? {}),
    ...(rule.minTurnBudget !== undefined ? { minTurnBudget: rule.minTurnBudget } : {}),
    ...(rule.maxTurnBudget !== undefined ? { maxTurnBudget: rule.maxTurnBudget } : {}),
  };
}
