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

import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "../server/execute.js";
import { resolveDynamicRoute } from "./dispatch.js";
import {
  readCooledDownHosts,
  readIssueRoutingFailures,
  MidRunStallTracker,
  resolveMidRunStallMs,
} from "./local-routing-penalty.js";

const ISABELLE = "2b9dc387-7ec9-4f83-b364-eeda79bd0469";

let stateDir = "";
let root = "";
let prevState: string | undefined;
let prevPace: string | undefined;

beforeEach(() => {
  prevState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
  prevPace = process.env.GROK_PACE_PATH;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdl318-state-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gdl318-root-"));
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

function cls(id: string, sensitivity: string, turnBudget: number) {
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
    sensitivity,
    piiCategories: [],
    turnBudget,
    source: "local-llm",
    classifiedAt: new Date().toISOString(),
  };
}

function writeFiles(extraPolicy: Record<string, unknown> = {}): void {
  const policy = {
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
      {
        id: "workType",
        field: "workType",
        weight: 1,
        discrete: { ops: { local: 210, subscription: 120, credits: 40 } },
      },
      {
        id: "previousFailures",
        field: "previousFailures",
        weight: 1,
        buckets: [
          { minInclusive: 0, scores: { local: 180, subscription: 150, credits: 90 } },
          { minInclusive: 1, scores: { local: 60, subscription: 220, credits: 180 } },
        ],
      },
    ],
    effortRules: [],
    planningModeRules: [
      {
        agentIds: [ISABELLE],
        issueWorkMode: "planning",
        turnBudget: 60,
        minLocalContextTokens: 131072,
      },
    ],
    ...extraPolicy,
  };
  fs.writeFileSync(path.join(root, "router-policy.json"), JSON.stringify(policy), { mode: 0o600 });
  fs.writeFileSync(
    path.join(root, "card-classifications.json"),
    JSON.stringify({
      version: 1,
      by_id: {
        "plan-open": cls("plan-open", "no", 20),
        "plan-sensitive": cls("plan-sensitive", "yes", 20),
        "plan-unknown": cls("plan-unknown", "unknown", 30),
        "std-open": cls("std-open", "no", 20),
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
  fs.writeFileSync(
    path.join(root, "credits.json"),
    JSON.stringify([{ id: "openrouter", readAt: now, balance: 10 }]),
    { mode: 0o600 },
  );
}

/** bluepill healthy 65k; caroline 128k healthy unless carolineDown; forge 128k down. */
function stubHosts(opts: { carolineDown?: boolean } = {}): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/issues/")) return { ok: true, status: 200, json: async () => [] };
      if (u.includes("caroline") && opts.carolineDown) throw new Error("caroline down");
      if (u.includes("forge")) throw new Error("forge down");
      if (u.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      const nCtx = u.includes("caroline") ? 131072 : 65536;
      return { ok: true, status: 200, json: async () => [{ id: 0, n_ctx: nCtx, is_processing: false, predicted_per_second: 60 }] };
    }),
  );
}

const localHosts = [
  { id: "forge", endpoint: "http://forge/v1", model: "m-forge", contextCap: 131072, useConfiguredProfile: true },
  { id: "caroline", endpoint: "http://caroline/v1", model: "m-caroline", contextCap: 131072, useConfiguredProfile: true },
  { id: "bluepill", endpoint: "http://bluepill/v1", model: "m-bluepill", contextCap: 65536, useConfiguredProfile: true },
];

function routerConfig(enforce: boolean) {
  return {
    enabled: true,
    enforce,
    mode: "smart",
    policyPath: path.join(root, "router-policy.json"),
    classificationsPath: path.join(root, "card-classifications.json"),
    subscriptionsPath: path.join(root, "subscriptions.json"),
    creditsPath: path.join(root, "credits.json"),
    localHosts,
    seatLadder: ["bluepill/1", "caroline/1", "forge/1"],
  };
}

async function route(issueId: string, opts: { agentId?: string; workMode?: string | null; enforce?: boolean } = {}) {
  const outcome = await resolveDynamicRoute({
    config: { dynamicRouter: routerConfig(opts.enforce ?? true) },
    context: {
      issueId,
      ...(opts.workMode === null ? {} : { paperclipIssue: { workMode: opts.workMode ?? "planning" } }),
    },
    agentId: opts.agentId ?? ISABELLE,
  });
  if (!outcome.active) throw new Error("router inactive");
  return outcome;
}

describe("planning-mode rules: 60 turns and 128k local seats", () => {
  it("Isabelle planning card classified non-sensitive at 20 turns starts with 60", async () => {
    writeFiles();
    stubHosts();
    const out = await route("plan-open");
    expect(out.decision.kind === "run" && out.decision.turnBudget).toBe(60);
    if (out.active && out.enforce && !out.blocked) expect(out.turnBudgetOverride).toBe(60);
  });

  it("Isabelle planning card with unknown sensitivity also starts with 60", async () => {
    writeFiles();
    stubHosts();
    const out = await route("plan-unknown");
    expect(out.decision.kind === "run" && out.decision.turnBudget).toBe(60);
  });

  it("Isabelle planning card routed local lands on a 128k seat, not the 65k ladder head", async () => {
    writeFiles();
    stubHosts();
    const out = await route("plan-open");
    expect(out.decision.kind === "run" && out.decision.providerKind).toBe("local");
    expect(out.decision.kind === "run" && out.decision.selectedHost?.id).toBe("caroline");
    if (out.active && out.enforce && !out.blocked) expect(out.seatLease?.host).toBe("caroline");
  });

  it("non-sensitive planning card with no 128k seat goes to the next best non-local route", async () => {
    writeFiles();
    stubHosts({ carolineDown: true });
    const out = await route("plan-open");
    expect(out.decision.kind).toBe("run");
    expect(out.decision.kind === "run" && out.decision.providerKind).not.toBe("local");
  });

  it("sensitive planning card with no 128k seat waits and never goes to cloud", async () => {
    writeFiles();
    stubHosts({ carolineDown: true });
    const out = await route("plan-sensitive");
    expect(out.decision.kind).toBe("wait");
    expect(out.decision.reason).toContain("planning-128k");
  });

  it("unknown-sensitivity planning card with no 128k seat waits", async () => {
    writeFiles();
    stubHosts({ carolineDown: true });
    const out = await route("plan-unknown");
    expect(out.decision.kind).toBe("wait");
  });

  it("Isabelle non-planning card keeps its classified budget and may use 65k seats", async () => {
    writeFiles();
    stubHosts();
    const out = await route("std-open", { workMode: "standard" });
    expect(out.decision.kind === "run" && out.decision.turnBudget).toBe(20);
    expect(out.decision.kind === "run" && out.decision.selectedHost?.id).toBe("bluepill");
  });

  it("another agent's planning card is unaffected", async () => {
    writeFiles();
    stubHosts();
    const out = await route("std-open", { agentId: "someone-else" });
    expect(out.decision.kind === "run" && out.decision.turnBudget).toBe(20);
    expect(out.decision.kind === "run" && out.decision.selectedHost?.id).toBe("bluepill");
  });

  it("no planningModeRules in policy means no change", async () => {
    writeFiles({ planningModeRules: undefined });
    stubHosts();
    const out = await route("plan-open");
    expect(out.decision.kind === "run" && out.decision.turnBudget).toBe(20);
    expect(out.decision.kind === "run" && out.decision.selectedHost?.id).toBe("bluepill");
  });
});

function ev(o: Record<string, unknown>): string {
  return JSON.stringify(o) + "\n";
}

describe("mid-run stall tracker", () => {
  it("default threshold is 120000 ms and policy can change it", () => {
    expect(resolveMidRunStallMs(null)).toBe(120000);
    expect(resolveMidRunStallMs({ midRunStallMs: 90000 } as never)).toBe(90000);
  });

  it("flags a gap over the threshold between a finished tool call and the next model output", () => {
    const t = new MidRunStallTracker(120000);
    t.feed(ev({ type: "tool_call", toolCallId: "a" }), 0);
    t.feed(ev({ type: "tool_call_update", toolCallId: "a", status: "completed" }), 1000);
    t.feed(ev({ type: "thought" }), 1000 + 150000);
    expect(t.stalled).toBe(true);
    expect(t.maxGapMs).toBe(150000);
  });

  it("does not count time the tool itself spent running, and ignores short gaps", () => {
    const t = new MidRunStallTracker(120000);
    t.feed(ev({ type: "tool_call", toolCallId: "a" }), 0);
    t.feed(ev({ type: "tool_call_update", toolCallId: "a", status: "in_progress" }), 300000);
    t.feed(ev({ type: "tool_call_update", toolCallId: "a", status: "completed" }), 400000);
    t.feed(ev({ type: "thought" }), 400000 + 5000);
    t.finish(500000);
    expect(t.stalled).toBe(false);
  });

  it("handles events split across chunks", () => {
    const t = new MidRunStallTracker(120000);
    const line = ev({ type: "tool_call_update", toolCallId: "a", status: "completed" });
    t.feed(line.slice(0, 10), 0);
    t.feed(line.slice(10), 0);
    const next = ev({ type: "text" });
    t.feed(next.slice(0, 5), 130000);
    t.feed(next.slice(5), 130000);
    expect(t.stalled).toBe(true);
  });
});

async function makeCtx(runId: string, issueId: string): Promise<AdapterExecutionContext> {
  return {
    runId,
    agent: { id: "agent-1", companyId: "company-1", name: "Grok Agent", adapterType: "grok_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      cwd: root,
      model: "configured-model",
      timeoutSec: 30,
      dynamicRouter: { ...routerConfig(true) },
    },
    context: { issueId },
    authToken: "run-token",
    onLog: async () => {},
  } as unknown as AdapterExecutionContext;
}

describe("max turns and mid-run stalls count as local routing failures", () => {
  it("max_turns_exhausted on a local run records a routing failure for the card without cooling the host", async () => {
    writeFiles();
    stubHosts();
    const stdout = ev({ type: "thought" }) + ev({ type: "max_turns_reached" });
    mocks.runProcessMock.mockImplementation(async (_r, _t, _c, args, options) => {
      const opts = options as { onSpawn?: (pid: number) => Promise<void>; onLog?: (s: string, c: string) => Promise<void> };
      await opts.onSpawn?.(4242);
      await opts.onLog?.("stdout", stdout);
      return { pid: 4242, exitCode: 1, signal: null, timedOut: false, stdout, stderr: "" };
    });
    await execute(await makeCtx("run-mt-1", "std-open"));
    expect(readIssueRoutingFailures("std-open", { stateDir })).toBe(1);
    expect(readCooledDownHosts({ stateDir }).size).toBe(0);
  });

  it("a mid-run stall over the threshold records a routing failure and cools the host", async () => {
    writeFiles();
    stubHosts();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-31T20:00:00Z"));
      mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
        const opts = options as { onSpawn?: (pid: number) => Promise<void>; onLog?: (s: string, c: string) => Promise<void> };
        await opts.onSpawn?.(4242);
        await opts.onLog?.("stdout", ev({ type: "thought" }) + ev({ type: "tool_call", toolCallId: "a" }));
        await opts.onLog?.("stdout", ev({ type: "tool_call_update", toolCallId: "a", status: "completed" }));
        vi.setSystemTime(new Date("2026-12-31T20:02:30Z"));
        await opts.onLog?.("stdout", ev({ type: "thought" }));
        const stdout = ev({ type: "thought" });
        return { pid: 4242, exitCode: 0, signal: null, timedOut: false, stdout, stderr: "" };
      });
      await execute(await makeCtx("run-stall-1", "std-open"));
    } finally {
      vi.useRealTimers();
    }
    expect(readIssueRoutingFailures("std-open", { stateDir })).toBe(1);
    const penalty = JSON.parse(fs.readFileSync(path.join(stateDir, "local-routing-penalties.json"), "utf8"));
    expect(penalty.issues["std-open"].count).toBe(1);
    expect((Object.values(penalty.hosts)[0] as { reason?: string } | undefined)?.reason).toBe("mid_run_stall");
  });
});
