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
import { selectLocalSeat, applySeatAvailabilityToHosts } from "./local-seat.js";
import {
  TRACKED_BREAKER_ERROR_CODES,
  evaluateIssueBreakerFromRuns,
} from "../guardrails/circuit-breaker.js";
import {
  classifyLocalAttemptForRouting,
  readCooledDownHosts,
  readIssueRoutingFailures,
  recordLocalRoutingPenalty,
  localRoutingPenaltiesPath,
} from "./local-routing-penalty.js";

const examplePolicy = JSON.parse(
  fs.readFileSync(new URL("../../examples/router-policy.example.json", import.meta.url), "utf8"),
) as { variables: Array<{ id: string; buckets?: Array<{ minInclusive: number }> }>; slowFirstTokenMs?: number; localHostCooldownSeconds?: number };

let stateDir = "";
let root = "";
let prevState: string | undefined;
let prevPace: string | undefined;

beforeEach(() => {
  prevState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
  prevPace = process.env.GROK_PACE_PATH;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "opt2-state-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opt2-root-"));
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

function cls(id: string) {
  return {
    id,
    identifier: id,
    contentHash: "a".repeat(64),
    fullDescriptionRead: true,
    size: "light",
    estTokens: 4000,
    workType: "ops",
    securityInfra: false,
    priority: "medium",
    sensitivity: "no",
    piiCategories: [],
    turnBudget: 25,
    source: "local-llm",
    classifiedAt: new Date().toISOString(),
  };
}

function writePolicy(): string {
  const policyPath = path.join(root, "router-policy.json");
  const policy = JSON.parse(JSON.stringify(examplePolicy)) as Record<string, unknown>;
  // Live GMS policy scoring as of 2026-12-31, with the option 2 change (second bucket at 1).
  const live = {"providers": [{"id": "local", "kind": "local"}, {"id": "x-ultra", "kind": "subscription"}, {"id": "openrouter", "kind": "credits"}], "variables": [{"id": "workType", "field": "workType", "weight": 1, "discrete": {"ops": {"local": 210, "subscription": 120, "credits": 40}, "review": {"local": 180, "subscription": 160, "credits": 60}, "test": {"local": 170, "subscription": 150, "credits": 60}, "fix": {"local": 140, "subscription": 190, "credits": 95}, "build": {"local": 130, "subscription": 200, "credits": 100}, "research": {"local": 140, "subscription": 180, "credits": 90}, "planning": {"local": 110, "subscription": 210, "credits": 110}, "web": {"local": 140, "subscription": 180, "credits": 90}, "general": {"local": 160, "subscription": 140, "credits": 60}}}, {"id": "size", "field": "size", "weight": 1, "discrete": {"light": {"local": 120, "subscription": 60, "credits": 20}, "general": {"local": 80, "subscription": 100, "credits": 60}, "deep": {"local": 20, "subscription": 150, "credits": 120}, "extreme": {"local": 0, "subscription": 180, "credits": 150}}}, {"id": "estTokens", "field": "baseEstTokens", "weight": 0, "buckets": [{"minInclusive": 0, "scores": {"local": 120, "subscription": 50, "credits": 20}}, {"minInclusive": 16000, "scores": {"local": 80, "subscription": 100, "credits": 60}}, {"minInclusive": 45000, "scores": {"local": 20, "subscription": 150, "credits": 120}}, {"minInclusive": 65000, "scores": {"local": 0, "subscription": 180, "credits": 160}}]}, {"id": "priority", "field": "priority", "weight": 1, "discrete": {"low": {"local": 60, "subscription": 20, "credits": 0}, "medium": {"local": 40, "subscription": 40, "credits": 20}, "high": {"local": 10, "subscription": 80, "credits": 60}, "critical": {"local": 0, "subscription": 120, "credits": 100}}}, {"id": "securityInfra", "field": "securityInfra", "weight": 1, "discrete": {"true": {"local": 90, "subscription": 40, "credits": 0}, "false": {"local": 0, "subscription": 0, "credits": 0}}}, {"id": "previousFailures", "field": "previousFailures", "weight": 1.0, "buckets": [{"minInclusive": 0, "scores": {"local": 180, "subscription": 150, "credits": 90}}, {"minInclusive": 1, "scores": {"local": 60, "subscription": 220, "credits": 180}}]}], "fallbackPrecedence": ["local", "x-ultra", "openrouter"]} as { providers: unknown; variables: unknown; fallbackPrecedence: unknown };
  policy.providers = live.providers;
  policy.variables = live.variables;
  policy.fallbackPrecedence = live.fallbackPrecedence;
  policy.ignorePace = true;
  policy.ignoreReserve = true;
  fs.writeFileSync(policyPath, JSON.stringify(policy), { mode: 0o600 });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(root, "card-classifications.json"),
    JSON.stringify({
      version: 1,
      by_id: {
        "issue-one-failure": cls("issue-one-failure"),
        "issue-timeout": cls("issue-timeout"),
        "issue-slow": cls("issue-slow"),
      },
      by_identifier: {},
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(root, "subscriptions.json"),
    JSON.stringify([{ id: "x-ultra", readAt: now, cycleStart: now, remainingPercent: 80, botUsedPercent: 10 }]),
    { mode: 0o600 },
  );
  return policyPath;
}

function stubHosts(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/api/issues/")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (String(url).endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      return { ok: true, status: 200, json: async () => [{ id: 0, n_ctx: 131072, is_processing: false, predicted_per_second: 60 }] };
    }),
  );
}

async function route(issueId: string, context: Record<string, unknown> = {}) {
  const outcome = await resolveDynamicRoute({
    config: {
      dynamicRouter: {
        enabled: true,
        enforce: false,
        mode: "smart",
        policyPath: path.join(root, "router-policy.json"),
        classificationsPath: path.join(root, "card-classifications.json"),
        subscriptionsPath: path.join(root, "subscriptions.json"),
        localHosts: [
          { id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-model", seats: 1, useConfiguredProfile: true },
          { id: "atlas", endpoint: "http://127.0.0.1:8096/v1", model: "atlas-model", seats: 1, useConfiguredProfile: true },
        ],
      },
    },
    context: { issueId, ...context },
    agentId: "agent-1",
  });
  if (!outcome.active) throw new Error("router inactive");
  return outcome.decision;
}

async function makeCtx(runId: string, issueId: string): Promise<AdapterExecutionContext> {
  return {
    runId,
    agent: { id: "agent-1", companyId: "company-1", name: "Grok Agent", adapterType: "grok_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      cwd: root,
      model: "configured-model",
      timeoutSec: 30,
      dynamicRouter: {
        enabled: true,
        enforce: true,
        mode: "smart",
        policyPath: path.join(root, "router-policy.json"),
        classificationsPath: path.join(root, "card-classifications.json"),
        subscriptionsPath: path.join(root, "subscriptions.json"),
        localHosts: [
          { id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-model", seats: 1, useConfiguredProfile: true },
          { id: "atlas", endpoint: "http://127.0.0.1:8096/v1", model: "atlas-model", seats: 1, useConfiguredProfile: true },
        ],
      },
    },
    context: { issueId },
    authToken: "run-token",
    onLog: async () => {},
  } as unknown as AdapterExecutionContext;
}

interface TestProcessOptions {
  env?: Record<string, string>;
  onSpawn?: (pid: number) => Promise<void>;
  onLog?: (stream: string, chunk: string) => Promise<void>;
}

describe("option 2: local timeout counts as a routing failure", () => {
  it("repo default policy switches to the second previousFailures bucket at 1", () => {
    const variable = examplePolicy.variables.find((v) => v.id === "previousFailures");
    expect(variable?.buckets?.map((b) => b.minInclusive)).toEqual([0, 1]);
    expect(examplePolicy.slowFirstTokenMs).toBe(120000);
    expect(examplePolicy.localHostCooldownSeconds).toBe(300);
  });

  it("1 counted failure uses the second bucket and routes off local", async () => {
    writePolicy();
    stubHosts();
    const before = await route("issue-one-failure");
    expect(before.kind === "run" && before.providerKind).toBe("local");

    recordLocalRoutingPenalty({
      stateDir,
      issueId: "issue-one-failure",
      hostId: null,
      reason: "timeout",
      cooldownSeconds: 0,
    });
    const after = await route("issue-one-failure");
    expect(after.profile.routingFailures).toBe(1);
    expect(after.profile.previousFailures).toBe(0);
    expect(after.kind === "run" && after.providerKind).not.toBe("local");
  });

  it("a timeout on a local run makes the next attempt route off local", async () => {
    writePolicy();
    stubHosts();
    const first = await route("issue-timeout");
    expect(first.kind === "run" && first.providerKind).toBe("local");

    let hostUsed = "";
    mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
      const opts = options as { env?: Record<string, string>; onSpawn?: (pid: number) => Promise<void> };
      hostUsed = opts.env?.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? "";
      await opts.onSpawn?.(4242);
      return { pid: 4242, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
    });
    const res = await execute(await makeCtx("run-timeout-1", "issue-timeout"));
    expect(res.timedOut).toBe(true);
    expect(hostUsed).not.toBe("");
    expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(1);
    expect(readCooledDownHosts({ stateDir }).has(hostUsed)).toBe(true);

    const next = await route("issue-timeout");
    expect(next.profile.routingFailures).toBe(1);
    expect(next.profile.previousFailures).toBe(0);
    expect(next.kind === "run" && next.providerKind).not.toBe("local");
  });

  it("a very slow first token on a local run counts too", async () => {
    writePolicy();
    const policyPath = path.join(root, "router-policy.json");
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as Record<string, unknown>;
    policy.slowFirstTokenMs = 20;
    fs.writeFileSync(policyPath, JSON.stringify(policy));
    stubHosts();
    mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
      const opts = options as { onSpawn?: (pid: number) => Promise<void>; onLog?: (s: string, c: string) => Promise<void> };
      await opts.onSpawn?.(4243);
      await new Promise((resolve) => setTimeout(resolve, 80));
      await opts.onLog?.("stdout", JSON.stringify({ type: "text", data: "late" }) + "\n");
      return {
        pid: 4243,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({ type: "text", data: "late" }) + "\n" + JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" }),
        stderr: "",
      };
    });
    await execute(await makeCtx("run-slow-1", "issue-slow"));
    expect(readIssueRoutingFailures("issue-slow", { stateDir })).toBe(1);
  });

  it("cooldown excludes the host, then expires", async () => {
    const now = new Date("2026-12-31T20:00:00.000Z");
    recordLocalRoutingPenalty({ stateDir, issueId: "issue-cd", hostId: "forge", reason: "timeout", cooldownSeconds: 300, now });
    const hosts = [
      { id: "forge", seats: 1, healthy: true, contextCap: 131072 },
      { id: "atlas", seats: 1, healthy: true, contextCap: 131072 },
    ];
    const during = await selectLocalSeat({ hosts, ladder: ["forge/1", "atlas/1"], stateDir, now: new Date(now.getTime() + 60_000), acquire: false, logDecision: false });
    expect(during.selectedHost).toBe("atlas");
    expect(during.skipped.cooldown).toContain("forge");

    const readings = [
      { id: "forge", healthy: true, openSeats: 1, totalSeats: 1, contextCap: 131072 },
      { id: "atlas", healthy: true, openSeats: 1, totalSeats: 1, contextCap: 131072 },
    ];
    const drain = { hosts: {}, missing: true, malformed: false, warning: null };
    const applied = applySeatAvailabilityToHosts(readings, hosts, [], drain, new Date(now.getTime() + 60_000), undefined, { stateDir });
    expect(applied.find((h) => h.id === "forge")?.openSeats).toBe(0);
    expect(applied.find((h) => h.id === "atlas")?.openSeats).toBe(1);

    const later = new Date(now.getTime() + 301_000);
    const after = await selectLocalSeat({ hosts, ladder: ["forge/1", "atlas/1"], stateDir, now: later, acquire: false, logDecision: false });
    expect(after.selectedHost).toBe("forge");
    const appliedAfter = applySeatAvailabilityToHosts(readings, hosts, [], drain, later, undefined, { stateDir });
    expect(appliedAfter.find((h) => h.id === "forge")?.openSeats).toBe(1);
    expect(fs.existsSync(path.join(stateDir, "drain", "hosts.json"))).toBe(false);
    expect(localRoutingPenaltiesPath(stateDir).startsWith(stateDir)).toBe(true);
  });

  it("timeouts do not trip the circuit breaker", () => {
    expect(TRACKED_BREAKER_ERROR_CODES.has("timeout")).toBe(false);
    expect(TRACKED_BREAKER_ERROR_CODES.has("timed_out")).toBe(false);
    const runs = [1, 2, 3, 4].map((n) => ({
      runId: "r" + n,
      agentId: "agent-1",
      contextIssueId: "issue-breaker",
      status: "timed_out",
      errorCode: null,
      createdAt: "2026-12-31T0" + n + ":00:00Z",
      finishedAt: "2026-12-31T0" + n + ":30:00Z",
    }));
    const state = evaluateIssueBreakerFromRuns({ runs, issueId: "issue-breaker", breakerEpochAt: null });
    expect(state.latched).toBe(false);
    expect(state.cardCount).toBe(0);
  });

  it("classifies timeout and slow first token", () => {
    expect(classifyLocalAttemptForRouting({ timedOut: true, startedAtMs: 0, firstOutputAtMs: null, endedAtMs: 10, slowFirstTokenMs: 120000 })).toBe("timeout");
    expect(classifyLocalAttemptForRouting({ timedOut: false, startedAtMs: 0, firstOutputAtMs: 130000, endedAtMs: 200000, slowFirstTokenMs: 120000 })).toBe("slow_first_token");
    expect(classifyLocalAttemptForRouting({ timedOut: false, startedAtMs: 0, firstOutputAtMs: 5000, endedAtMs: 900000, slowFirstTokenMs: 120000 })).toBe(null);
    expect(classifyLocalAttemptForRouting({ timedOut: false, startedAtMs: 0, firstOutputAtMs: null, endedAtMs: 900000, slowFirstTokenMs: 120000, streamedStdout: false })).toBe(null);
  });

  it("a successful non-local run clears a local timeout and restores the first bucket", async () => {
    writePolicy();
    stubHosts();
    const initial = await route("issue-timeout");
    const scores = (decision: typeof initial) => decision.evaluations.map((e) => [e.id, e.finalScore]);

    mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
      await (options as TestProcessOptions).onSpawn?.(4242);
      return { pid: 4242, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
    });
    await execute(await makeCtx("run-clear-timeout", "issue-timeout"));
    expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(1);
    const penalized = await route("issue-timeout");
    expect(penalized.profile.routingFailures).toBe(1);
    expect(penalized.profile.previousFailures).toBe(0);
    expect(scores(penalized)).not.toEqual(scores(initial));

    let providerUsed = "";
    mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
      const opts = options as TestProcessOptions;
      providerUsed = opts.env?.PAPERCLIP_DYNAMIC_ROUTER_PROVIDER ?? "";
      await opts.onSpawn?.(4244);
      const stdout = JSON.stringify({ type: "text", data: "done" }) + "\n";
      await opts.onLog?.("stdout", stdout);
      return {
        pid: 4244, exitCode: 0, signal: null, timedOut: false,
        stdout: stdout + JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" }),
        stderr: "",
      };
    });
    const result = await execute(await makeCtx("run-clear-remote", "issue-timeout"));
    expect(providerUsed).toBe("x-ultra");
    expect(result.resultJson?.fallbackProvider).toBe("x-ultra");
    // Handbook v21 §5: this fallback run finished normally, so it is not barred from approval.
    expect(result.resultJson?.countsAsApproval).not.toBe(false);
    expect(result.resultJson?.unfinished).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(0);

    const filePath = localRoutingPenaltiesPath(stateDir);
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    data.hosts = {};
    fs.writeFileSync(filePath, JSON.stringify(data));

    const next = await route("issue-timeout");
    expect(next.profile.routingFailures ?? 0).toBe(0);
    expect(next.profile.previousFailures).toBe(0);
    expect(next.kind === "run" && next.providerKind).toBe("local");
    expect(scores(next)).toEqual(scores(initial));
  });

  it("a failed non-local run and an unenforced success keep the existing routing failure count", async () => {
    writePolicy();
    stubHosts();
    recordLocalRoutingPenalty({
      stateDir, issueId: "issue-timeout", hostId: null, reason: "timeout", cooldownSeconds: 0,
    });
    let calls = 0;
    mocks.runProcessMock.mockImplementation(async () => {
      calls++;
      return { pid: 4245, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
    });
    await execute(await makeCtx("run-remote-timeout", "issue-timeout"));
    expect(calls).toBeGreaterThan(0);
    expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(1);

    mocks.runProcessMock.mockImplementation(async () => ({
      pid: 4245, exitCode: 0, signal: null, timedOut: false,
      stdout: JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" }),
      stderr: "",
    }));
    const ctx = await makeCtx("run-shadow-success", "issue-timeout");
    (ctx.config as { dynamicRouter: { enforce: boolean } }).dynamicRouter.enforce = false;
    await execute(ctx);
    expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(1);
  });

  it("prunes issue entries older than 7 days when recording a penalty", () => {
    const now = new Date("2026-12-31T20:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    const record = (issueId: string, ageMs: number) => recordLocalRoutingPenalty({
      stateDir, issueId, hostId: "forge", reason: "timeout", cooldownSeconds: 300,
      now: new Date(now.getTime() - ageMs),
    });
    record("stale", 7 * day + 1);
    record("stale-current", 8 * day);
    record("boundary", 7 * day);
    record("recent", 6 * day);

    const recorded = record("stale-current", 0);
    const data = JSON.parse(fs.readFileSync(localRoutingPenaltiesPath(stateDir), "utf8"));
    expect(Object.keys(data.issues).sort()).toEqual(["boundary", "recent", "stale-current"]);
    expect(recorded.issueCount).toBe(1);
    expect(readIssueRoutingFailures("stale", { stateDir })).toBe(0);
    expect(readIssueRoutingFailures("recent", { stateDir })).toBe(1);
    expect(readCooledDownHosts({ stateDir, now }).has("forge")).toBe(true);
  });

  it("detects first model output split across stdout chunks", async () => {
    const policyPath = writePolicy();
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    policy.slowFirstTokenMs = 1000;
    fs.writeFileSync(policyPath, JSON.stringify(policy));
    stubHosts();

    let clock = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    let localHost = "";
    try {
      mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
        const opts = options as TestProcessOptions;
        localHost = opts.env?.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? "";
        await opts.onSpawn?.(4246);
        const chunks = ['{"type":"session"}\n{"ty', 'pe":"te', 'xt","data":"hello"}\n'];
        clock += 500;
        for (const chunk of chunks) await opts.onLog?.("stdout", chunk);
        clock += 5000;
        await opts.onLog?.("stdout", '{"type":"end","stopReason":"EndTurn","sessionId":"s"}\n');
        return {
          pid: 4246, exitCode: 0, signal: null, timedOut: false,
          stdout: chunks.join("") + JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" }),
          stderr: "",
        };
      });
      await execute(await makeCtx("run-split", "issue-slow"));
    } finally {
      nowSpy.mockRestore();
    }
    expect(localHost).not.toBe("");
    expect(readIssueRoutingFailures("issue-slow", { stateDir })).toBe(0);
  });

  it.each([undefined, true])(
    "a pool-gated subscription and one local timeout run locally instead of deferring (deferOnPoolGate=%s)",
    async (deferOnPoolGate) => {
      const policyPath = writePolicy();
      const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as Record<string, unknown>;
      if (deferOnPoolGate === undefined) delete policy.deferOnPoolGate;
      else policy.deferOnPoolGate = deferOnPoolGate;
      fs.writeFileSync(policyPath, JSON.stringify(policy));
      const now = new Date().toISOString();
      fs.writeFileSync(
        path.join(root, "subscriptions.json"),
        JSON.stringify([{ id: "x-ultra", readAt: now, cycleStart: now, remainingPercent: 0, botUsedPercent: 100 }]),
      );
      stubHosts();

      const initial = await route("issue-timeout");
      expect(initial.kind).toBe("run");
      expect(initial.evaluations.find((e) => e.id === "x-ultra")?.maskReason).toBe("exhausted");

      let hostUsed = "";
      mocks.runProcessMock.mockImplementation(async (_r, _t, _c, _a, options) => {
        const opts = options as TestProcessOptions;
        hostUsed = opts.env?.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? "";
        await opts.onSpawn?.(4247);
        return { pid: 4247, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" };
      });
      const result = await execute(await makeCtx("run-pool-timeout", "issue-timeout"));
      expect(result.timedOut).toBe(true);
      expect(hostUsed).not.toBe("");
      expect(readIssueRoutingFailures("issue-timeout", { stateDir })).toBe(1);
      expect(readCooledDownHosts({ stateDir }).has(hostUsed)).toBe(true);

      const next = await route("issue-timeout");
      expect(next.kind).toBe("run");
      expect(next.reason).not.toContain("pool-gate-deferred");
      if (next.kind !== "run") throw new Error("expected a run decision");
      expect(next.providerKind).toBe("local");
      expect(next.selectedHost?.id).toBe(hostUsed === "forge" ? "atlas" : "forge");
      expect(next.evaluations.find((e) => e.id === "x-ultra")?.weightedAverage).toBe(88);
      expect(next.profile.previousFailures).toBe(0);
      expect(next.profile.routingFailures).toBe(1);

      const breaker = await route("issue-timeout", { previousFailures: 1 });
      expect(breaker.kind).toBe("wait");
      expect(breaker.reason).toBe("pool-gate-deferred:exhausted");
      expect(breaker.profile.previousFailures).toBe(1);
    },
  );


});
