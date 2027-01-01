import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runProcessMock: vi.fn() }));

vi.mock("@paperclipai/adapter-utils/execution-target", () => ({
  adapterExecutionTargetIsRemote: () => false,
  adapterExecutionTargetRemoteCwd: (_t: unknown, cwd: string) => cwd,
  overrideAdapterExecutionTargetRemoteCwd: (target: unknown) => target,
  adapterExecutionTargetSessionIdentity: () => ({ kind: "local" }),
  adapterExecutionTargetSessionMatches: () => true,
  describeAdapterExecutionTarget: () => "local",
  ensureAdapterExecutionTargetCommandResolvable: async () => {},
  ensureAdapterExecutionTargetRuntimeCommandInstalled: async () => {},
  prepareAdapterExecutionTargetRuntime: async () => ({ workspaceRemoteDir: "/remote/workspace", assetDirs: {}, restoreWorkspace: async () => {} }),
  readAdapterExecutionTarget: (input: { executionTarget?: unknown }) => input.executionTarget ?? { kind: "local" },
  resolveAdapterExecutionTargetCommandForLogs: async () => "grok",
  resolveAdapterExecutionTargetTimeoutSec: (_t: unknown, timeoutSec: number) => timeoutSec,
  runAdapterExecutionTargetProcess: (...args: unknown[]) => mocks.runProcessMock(...args),
}));

import { execute } from "../server/execute.js";
import { resolveDynamicRoute } from "./dispatch.js";
import { applyAgentTurnBudgetRule, matchAgentTurnBudgetRule } from "./agent-turn-budget.js";

const RON = "b9c839a0-af62-441a-9b94-87d1ef650be5";
const ISABELLE = "2b9dc387-7ec9-4f83-b364-eeda79bd0469";
const OTHER = "fd07d0ee-0000-4000-8000-000000000000";

let stateDir = "";
let root = "";
let prevState: string | undefined;
let prevPace: string | undefined;

beforeEach(() => {
  prevState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
  prevPace = process.env.GROK_PACE_PATH;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdl270-state-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gdl270-root-"));
  process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;
  process.env.GROK_PACE_PATH = path.join(stateDir, "grok-pace.json");
  mocks.runProcessMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (prevState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
  else process.env.PAPERCLIP_INFERENCE_STATE_DIR = prevState;
  if (prevPace === undefined) delete process.env.GROK_PACE_PATH;
  else process.env.GROK_PACE_PATH = prevPace;
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

function cls(id: string, turnBudget: number) {
  return {
    id,
    identifier: id,
    contentHash: "a".repeat(64),
    fullDescriptionRead: true,
    size: "general",
    estTokens: 32000,
    workType: "ops",
    securityInfra: false,
    priority: "medium",
    sensitivity: "no",
    piiCategories: [],
    turnBudget,
    source: "local-llm",
    classifiedAt: "2027-01-01T00:00:00.000Z",
  };
}

const RON_RULE = { agentIds: [RON], minTurnBudget: 80, maxTurnBudget: 80 };

function writeFiles(extraPolicy: Record<string, unknown> = {}): void {
  const policy: Record<string, unknown> = {
    providers: [
      { id: "local", kind: "local" },
      { id: "x-ultra", kind: "subscription" },
      { id: "openrouter", kind: "credits" },
    ],
    fallbackPrecedence: ["local", "x-ultra", "openrouter"],
    maxReadingAgeMs: 900_000,
    maxTokPerSecAgeMs: 300_000,
    minHighPriorityTokPerSec: 20,
    localTrajectoryFactor: 1.5,
    localTurnOverheadTokens: 500,
    sensitiveLocalBoost: 80,
    useExtraCredits: true,
    ignorePace: true,
    ignoreReserve: true,
    defaultBotSharePercent: 25,
    defaultSafetyBufferPercent: 10,
    defaultExtraCreditsMultiplier: 1,
    maxTurnBudget: 60,
    maxRetries: 2,
    cooldownMs: 60_000,
    slowFirstTokenMs: 120000,
    localHostCooldownSeconds: 300,
    variables: [
      { id: "workType", field: "workType", weight: 1, discrete: { ops: { local: 210, subscription: 120, credits: 40 } } },
    ],
    effortRules: [],
    planningModeRules: [
      { agentIds: [ISABELLE], issueWorkMode: "planning", turnBudget: 60, minLocalContextTokens: 131072 },
    ],
    ...extraPolicy,
  };
  for (const k of Object.keys(policy)) if (policy[k] === undefined) delete policy[k];
  fs.writeFileSync(path.join(root, "router-policy.json"), JSON.stringify(policy), { mode: 0o600 });
  fs.writeFileSync(
    path.join(root, "card-classifications.json"),
    JSON.stringify({
      version: 1,
      by_id: {
        "board-review": cls("board-review", 10),
        "big-card": cls("big-card", 100),
        "plan-open": cls("plan-open", 20),
      },
      by_identifier: {},
    }),
    { mode: 0o600 },
  );
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(root, "subscriptions.json"),
    JSON.stringify([{ id: "x-ultra", readAt: now, cycleStart: now, remainingPercent: 80, botUsedPercent: 10 }]),
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(root, "credits.json"), JSON.stringify([{ id: "openrouter", readAt: now, balance: 10 }]), { mode: 0o600 });
}

function stubHosts(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/issues/")) return { ok: true, status: 200, json: async () => [] };
      if (u.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      const nCtx = u.includes("caroline") || u.includes("forge") ? 131072 : 65536;
      return { ok: true, status: 200, json: async () => [{ id: 0, n_ctx: nCtx, is_processing: false, predicted_per_second: 60 }] };
    }),
  );
}

const localHosts = [
  { id: "forge", endpoint: "http://forge/v1", model: "m-forge", contextCap: 131072, useConfiguredProfile: true },
  { id: "caroline", endpoint: "http://caroline/v1", model: "m-caroline", contextCap: 131072, useConfiguredProfile: true },
  { id: "bluepill", endpoint: "http://bluepill/v1", model: "m-bluepill", contextCap: 65536, useConfiguredProfile: true },
];

function routerConfig(overrides?: Record<string, unknown>) {
  return {
    enabled: true,
    enforce: true,
    mode: "smart",
    policyPath: path.join(root, "router-policy.json"),
    classificationsPath: path.join(root, "card-classifications.json"),
    subscriptionsPath: path.join(root, "subscriptions.json"),
    creditsPath: path.join(root, "credits.json"),
    decisionLogPath: path.join(root, "decisions.jsonl"),
    localHosts,
    seatLadder: ["bluepill/1", "caroline/1", "forge/1"],
    ...(overrides ? { overrides } : {}),
  };
}

async function route(
  issueId: string,
  agentId: string,
  opts: { workMode?: string; overrides?: Record<string, unknown> } = {},
) {
  const outcome = await resolveDynamicRoute({
    config: { dynamicRouter: routerConfig(opts.overrides) },
    context: { issueId, paperclipIssue: { workMode: opts.workMode ?? "standard" } },
    agentId,
  });
  if (!outcome.active) throw new Error("router inactive");
  return outcome;
}

function budget(out: Awaited<ReturnType<typeof route>>): number | null | undefined {
  return out.decision.kind === "run" ? out.decision.turnBudget : null;
}

/** Decision log with the wall-clock "at" removed, so runs can be compared byte for byte. */
function readLog(): string {
  return fs
    .readFileSync(path.join(root, "decisions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const o = JSON.parse(l) as Record<string, unknown>;
      delete o.at;
      return JSON.stringify(o);
    })
    .join("\n");
}

/** Fresh inference state so seat leases from an earlier pass do not change routing. */
function resetState(): void {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.rmSync(path.join(root, "decisions.jsonl"), { force: true });
}

function decisionLog(): Record<string, unknown>[] {
  const p = path.join(root, "decisions.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("agentTurnBudgetRules: per-agent turn budget override (GOO-4335)", () => {
  it("lifts the named agent above the global maxTurnBudget clamp", async () => {
    writeFiles({ agentTurnBudgetRules: [RON_RULE] });
    stubHosts();
    const out = await route("board-review", RON);
    expect(budget(out)).toBe(80);
    expect("turnBudgetOverride" in out && out.turnBudgetOverride).toBe(80);
    const log = decisionLog();
    expect(log.at(-1)?.turnBudgetOverride).toEqual({ minTurnBudget: 80, maxTurnBudget: 80, before: 10, after: 80 });
  });

  it("a per-agent ceiling above the global clamp lets a larger raw budget through, capped at that ceiling", async () => {
    writeFiles({ agentTurnBudgetRules: [{ agentIds: [RON], maxTurnBudget: 90 }] });
    stubHosts();
    expect(budget(await route("big-card", RON))).toBe(90);
  });

  it("applies to the named agent only; other agents are unchanged", async () => {
    writeFiles({ agentTurnBudgetRules: [RON_RULE] });
    stubHosts();
    expect(budget(await route("board-review", OTHER))).toBe(10);
    expect(budget(await route("big-card", OTHER))).toBe(60);
    expect(budget(await route("board-review", ISABELLE))).toBe(10);
    for (const entry of decisionLog()) expect(entry).not.toHaveProperty("turnBudgetOverride");
  });

  it("with no agentTurnBudgetRules the decision log is byte-identical to a policy without the key", async () => {
    writeFiles();
    stubHosts();
    await route("board-review", RON);
    await route("big-card", OTHER);
    await route("plan-open", ISABELLE, { workMode: "planning" });
    const without = readLog();

    resetState();
    writeFiles({ agentTurnBudgetRules: [] });
    await route("board-review", RON);
    await route("big-card", OTHER);
    await route("plan-open", ISABELLE, { workMode: "planning" });
    const emptyRules = readLog();

    resetState();
    writeFiles({ agentTurnBudgetRules: [{ agentIds: [RON], minTurnBudget: "eighty", maxTurnBudget: 0 }] });
    await route("board-review", RON);
    await route("big-card", OTHER);
    await route("plan-open", ISABELLE, { workMode: "planning" });
    const invalidRules = readLog();

    expect(emptyRules).toBe(without);
    expect(invalidRules).toBe(without);
    expect(without).not.toContain("turnBudgetOverride");
  });

  it("planningModeRules wins: a matching planning budget stays exact even when the agent has a rule", async () => {
    writeFiles({ agentTurnBudgetRules: [{ agentIds: [ISABELLE], minTurnBudget: 80, maxTurnBudget: 80 }] });
    stubHosts();
    expect(budget(await route("plan-open", ISABELLE, { workMode: "planning" }))).toBe(60);
    // The same agent's non-planning card does get the per-agent rule.
    expect(budget(await route("plan-open", ISABELLE, { workMode: "standard" }))).toBe(80);
  });

  it("a valid adapter-config turn override wins over the policy rule", async () => {
    writeFiles({ agentTurnBudgetRules: [RON_RULE] });
    stubHosts();
    expect(budget(await route("board-review", RON, { overrides: { minTurnBudget: 40, maxTurnBudget: 40 } }))).toBe(40);
    // Adapter overrides that do not touch turns leave the policy rule in charge.
    expect(budget(await route("board-review", RON, { overrides: { ignorePace: true } }))).toBe(80);
  });

  it("execute passes --max-turns 80 for the named agent and still caps it at adapterConfig.maxTurns", async () => {
    writeFiles({ agentTurnBudgetRules: [RON_RULE] });
    stubHosts();
    const seen: string[] = [];
    mocks.runProcessMock.mockImplementation(async (_r: unknown, _t: unknown, _c: unknown, args: unknown) => {
      const list = (args as unknown[]).map(String);
      seen.push(list[list.indexOf("--max-turns") + 1] ?? "");
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "done",
        stderr: "",
        pid: 1234,
        startedAt: new Date().toISOString(),
      };
    });
    const run = async (runId: string, agentId: string, maxTurns: number) => {
      const ctx = {
        runId,
        agent: { id: agentId, companyId: "company-1", name: "Agent", adapterType: "grok_dynamic", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { cwd: root, maxTurns, dynamicRouter: routerConfig() },
        context: { issueId: "board-review", paperclipIssue: { workMode: "standard" } },
        authToken: undefined,
        onLog: async () => {},
      } as unknown as Parameters<typeof execute>[0];
      return execute(ctx);
    };
    await run("gdl270-ron-128", RON, 128);
    await run("gdl270-ron-50", RON, 50);
    await run("gdl270-other-128", OTHER, 128);
    expect(seen).toEqual(["80", "50", "10"]);
  });
});

describe("matchAgentTurnBudgetRule", () => {
  it("ignores malformed rules and invalid bounds, and never throws", () => {
    expect(matchAgentTurnBudgetRule(null, RON)).toBeNull();
    expect(matchAgentTurnBudgetRule({ agentTurnBudgetRules: "x" } as never, RON)).toBeNull();
    expect(matchAgentTurnBudgetRule({ agentTurnBudgetRules: [null, 3, { agentIds: RON }] } as never, RON)).toBeNull();
    expect(matchAgentTurnBudgetRule({ agentTurnBudgetRules: [{ agentIds: [RON], minTurnBudget: Infinity }] } as never, RON)).toBeNull();
    expect(matchAgentTurnBudgetRule({ agentTurnBudgetRules: [RON_RULE] } as never, undefined)).toBeNull();
    expect(matchAgentTurnBudgetRule({ agentTurnBudgetRules: [{ agentIds: [RON], minTurnBudget: 80.9 }] } as never, RON)).toEqual({
      agentIds: [RON],
      minTurnBudget: 80,
    });
  });

  it("returns the adapter overrides by reference when no rule applies", () => {
    const ov = { ignorePace: true };
    expect(applyAgentTurnBudgetRule(ov, null, undefined)).toBe(ov);
    expect(applyAgentTurnBudgetRule(undefined, null, undefined)).toBeUndefined();
    expect(applyAgentTurnBudgetRule(ov, { agentIds: [RON], minTurnBudget: 80 }, 60)).toBe(ov);
  });
});
