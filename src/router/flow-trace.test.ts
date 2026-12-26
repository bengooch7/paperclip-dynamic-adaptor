import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FLOW_TRACE_FILE_MODE,
  appendFlowTraceEvent,
  createFlowDecisionId,
  emitCompactionEscalationTrace,
  emitRouteDecisionTrace,
  emitRunOutcomeTrace,
  emitSeatLeaseTrace,
  flushFlowTraceWrites,
  resolveFlowTracePath,
  sanitizeFlowTraceEvent,
} from "./flow-trace.js";
import { resolveDynamicRoute } from "./dispatch.js";

const NOW = new Date("2026-12-22T20:00:00.000Z");

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function modeOf(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

describe("router flow trace", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await flushFlowTraceWrites();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves the default path beside router-decisions.jsonl and honors the env override", () => {
    expect(resolveFlowTracePath({ homedir: "/home/agent", env: {} })).toBe(
      "/home/agent/.paperclip/router-flow-trace.jsonl",
    );
    expect(
      resolveFlowTracePath({
        env: { PAPERCLIP_ROUTER_FLOW_TRACE_PATH: "/tmp/custom-flow.jsonl" },
      }),
    ).toBe("/tmp/custom-flow.jsonl");
  });

  it("strips prompt text, issue bodies, comments, raw errors, payloads, API keys, and extra keys", async () => {
    const dir = tmpDir("flow-sanitize-");
    dirs.push(dir);
    const logPath = path.join(dir, "router-flow-trace.jsonl");
    const dirty = {
      schemaVersion: 99,
      ts: NOW.toISOString(),
      event: "route_decision",
      decisionId: "dec-sanitize-1",
      runId: "run-1",
      jobId: "issue-1",
      issueId: "issue-1",
      agentId: "agent-1",
      agentName: "Wirt",
      mode: "enforce",
      outcome: "routed",
      provider: "local",
      endpoint: "forge",
      reason: "highest-score",
      prompt: "SECRET PROMPT TEXT do not persist",
      title: "Issue title with customer data",
      body: "Issue body with PII",
      comment: "please rotate the api key",
      error: "Error: boom\n    at foo (bar.ts:1:1)",
      stack: "Error: boom\n    at foo",
      payload: { choices: [{ text: "model output" }] },
      apiKey: "sk-or-v1-secret",
      token: "Bearer abc",
      OPENROUTER_API_KEY: "sk-secret",
      extra: "drop-me",
      steps: [
        {
          gate: "provider-mask",
          target: "local",
          result: "pass",
          reason: "eligible",
          score: 210,
          prompt: "nope",
          freeSeats: 2,
        },
      ],
    };

    const sanitized = sanitizeFlowTraceEvent(dirty);
    expect(sanitized).toMatchObject({
      schemaVersion: 1,
      event: "route_decision",
      decisionId: "dec-sanitize-1",
      outcome: "routed",
    });
    expect(JSON.stringify(sanitized)).not.toMatch(/SECRET PROMPT|Issue title|Issue body|api key|sk-or-v1|Bearer abc|drop-me|model output/i);

    appendFlowTraceEvent(dirty, { path: logPath });
    appendFlowTraceEvent(
      {
        event: "run_outcome",
        decisionId: "dec-sanitize-1",
        status: "failure",
        errorCode: "Error: raw failure text with spaces",
        errorMessage: "raw failure text",
        exitCode: 1,
        durationMs: 12,
        apiKey: "sk-secret",
      },
      { path: logPath },
    );
    await flushFlowTraceWrites();

    const disk = fs.readFileSync(logPath, "utf8");
    expect(disk).not.toMatch(/SECRET PROMPT|Issue title|Issue body|raw failure|sk-or-v1|sk-secret|Bearer abc|drop-me|model output/i);
    const rows = readJsonl(logPath);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.prompt).toBeUndefined();
    expect(rows[0]?.apiKey).toBeUndefined();
    expect(rows[1]?.errorCode).toBeUndefined();
    expect(rows[1]?.errorMessage).toBeUndefined();
    expect(modeOf(logPath)).toBe(FLOW_TRACE_FILE_MODE);
  });

  it("rotates at a small maxBytes, keeps a 4-file cap, and applies 0600 to archives", async () => {
    const dir = tmpDir("flow-rotate-");
    dirs.push(dir);
    const logPath = path.join(dir, "router-flow-trace.jsonl");
    const options = { path: logPath, maxBytes: 180, maxArchives: 3 };

    for (let i = 0; i < 12; i += 1) {
      appendFlowTraceEvent(
        {
          event: "route_decision",
          decisionId: `dec-rotate-${i}`,
          mode: "shadow",
          outcome: "routed",
          reason: "highest-score",
          ts: NOW.toISOString(),
        },
        options,
      );
      await flushFlowTraceWrites();
    }

    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.existsSync(`${logPath}.2`)).toBe(true);
    expect(fs.existsSync(`${logPath}.3`)).toBe(true);
    expect(fs.existsSync(`${logPath}.4`)).toBe(false);
    for (const filePath of [logPath, `${logPath}.1`, `${logPath}.2`, `${logPath}.3`]) {
      expect(modeOf(filePath)).toBe(FLOW_TRACE_FILE_MODE);
    }
  });

  it("absorbs unwritable targets without throwing", async () => {
    const dir = tmpDir("flow-unwritable-");
    dirs.push(dir);
    const blocker = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocker, "nope");
    const logPath = path.join(blocker, "router-flow-trace.jsonl");

    expect(() =>
      appendFlowTraceEvent(
        {
          event: "route_decision",
          decisionId: "dec-unwritable",
          mode: "enforce",
          outcome: "wait",
          reason: "no-local-seat",
        },
        { path: logPath },
      ),
    ).not.toThrow();
    await expect(flushFlowTraceWrites()).resolves.toBeUndefined();
    expect(fs.existsSync(logPath)).toBe(false);
  });

  it("correlates decisionId and runId across route, seat, outcome, and compaction events", async () => {
    const dir = tmpDir("flow-corr-");
    dirs.push(dir);
    const logPath = path.join(dir, "router-flow-trace.jsonl");
    const previous = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
    const previousState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir);
    process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = logPath;
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;

    const policyPath = path.join(dir, "policy.json");
    const classificationsPath = path.join(dir, "classifications.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        providers: [
          { id: "local", kind: "local" },
          { id: "credits", kind: "credits" },
        ],
        fallbackPrecedence: ["local", "credits"],
        maxReadingAgeMs: 900_000,
        maxTokPerSecAgeMs: 300_000,
        minHighPriorityTokPerSec: 20,
        localTrajectoryFactor: 1.5,
        localTurnOverheadTokens: 500,
        sensitiveLocalBoost: 80,
        useExtraCredits: true,
        ignorePace: false,
        ignoreReserve: false,
        defaultBotSharePercent: 25,
        defaultSafetyBufferPercent: 10,
        defaultExtraCreditsMultiplier: 1,
        maxTurnBudget: 60,
        maxRetries: 2,
        cooldownMs: 60_000,
        variables: [{ id: "workType", field: "workType", weight: 1, discrete: { ops: { local: 210, subscription: 100, credits: 50 } } }],
        effortRules: [{ size: "light", effort: "low" }],
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      classificationsPath,
      JSON.stringify({
        version: 1,
        by_id: {
          "issue-1": {
            id: "issue-1",
            identifier: "ITEM-1",
            contentHash: "a".repeat(64),
            size: "light",
            estTokens: 8000,
            workType: "ops",
            securityInfra: false,
            priority: "medium",
            sensitivity: "no",
            piiCategories: [],
            turnBudget: 25,
            source: "local-llm",
            classifiedAt: NOW.toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );

    try {
      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            localHosts: [
              {
                id: "forge",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-forge",
                useConfiguredProfile: true,
              },
            ],
          },
        },
        context: {
          issueId: "issue-1",
          title: "Do not persist this title",
          description: "Do not persist this body",
        },
        agentId: "agent-1",
        agentName: "Wirt",
        runId: "run-corr-1",
        now: NOW,
        fetchImpl: async (url: string) => {
          if (url.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 0, n_ctx: 131072, is_processing: false, predicted_per_second: 80 }],
          };
        },
      });

      expect(outcome.active).toBe(true);
      if (!outcome.active) throw new Error("expected active route");
      const decisionId = outcome.decisionId;
      expect(decisionId).toBeTruthy();

      emitRunOutcomeTrace({
        decisionId,
        runId: "run-corr-1",
        jobId: "issue-1",
        issueId: "issue-1",
        agentId: "agent-1",
        status: "success",
        provider: "openrouter",
        endpoint: "openrouter",
        model: "anthropic/claude-sonnet-4.5",
        modelFamily: "claude",
        exitCode: 0,
        durationMs: 42,
      });
      emitCompactionEscalationTrace({
        decisionId,
        runId: "run-corr-1",
        jobId: "issue-1",
        issueId: "issue-1",
        agentId: "agent-1",
        compactionCount: 2,
        windowMs: 900_000,
        fromHost: "bluepill",
        fromTier: "standard",
        toHost: "forge",
        toTier: "128k",
        reason: "compaction-thrash-escalate-128k",
      });
      emitSeatLeaseTrace({
        decisionId,
        runId: "run-corr-1",
        jobId: "issue-1",
        action: "release",
        host: "forge",
        seatId: "forge/1",
        tier: "128k",
        reason: "run-complete",
      });
      await flushFlowTraceWrites();

      const rows = readJsonl(logPath);
      const disk = fs.readFileSync(logPath, "utf8");
      expect(disk).not.toMatch(/Do not persist this title|Do not persist this body/);
      expect(rows.every((row) => row.schemaVersion === 1)).toBe(true);
      expect(rows.every((row) => row.decisionId === decisionId)).toBe(true);
      expect(rows.some((row) => row.event === "route_decision" && row.runId === "run-corr-1")).toBe(true);
      expect(rows.some((row) => row.event === "seat_lease" && row.action === "acquire")).toBe(true);
      expect(rows.some((row) => row.event === "run_outcome" && row.model === "anthropic/claude-sonnet-4.5")).toBe(true);
      expect(rows.some((row) => row.event === "compaction_escalation" && row.toHost === "forge")).toBe(true);
      const route = rows.find((row) => row.event === "route_decision");
      expect(Array.isArray(route?.steps)).toBe(true);
      expect((route?.steps as unknown[]).length).toBeGreaterThan(0);
      expect(route?.workType).toBe("ops");
      expect(route?.size).toBe("light");
      expect(route?.sensitivity).toBe("no");
      expect(route?.requiredContextTokens).toBe(24500);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previous;
      if (previousState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousState;
    }
  });

  it("does not throw when routing continues after a broken trace path", async () => {
    const dir = tmpDir("flow-route-safe-");
    dirs.push(dir);
    const previous = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
    const previousState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = path.join(dir, "state");
    fs.mkdirSync(process.env.PAPERCLIP_INFERENCE_STATE_DIR);
    const blocker = path.join(dir, "blocked");
    fs.writeFileSync(blocker, "x");
    process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = path.join(blocker, "trace.jsonl");

    const policyPath = path.join(dir, "policy.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        providers: [{ id: "local", kind: "local" }],
        fallbackPrecedence: ["local"],
        maxReadingAgeMs: 900_000,
        maxTokPerSecAgeMs: 300_000,
        minHighPriorityTokPerSec: 0,
        localTrajectoryFactor: 1,
        localTurnOverheadTokens: 0,
        sensitiveLocalBoost: 0,
        useExtraCredits: true,
        ignorePace: true,
        ignoreReserve: true,
        defaultBotSharePercent: 25,
        defaultSafetyBufferPercent: 10,
        defaultExtraCreditsMultiplier: 1,
        maxTurnBudget: 60,
        maxRetries: 2,
        cooldownMs: 1000,
        variables: [],
        effortRules: [],
      }),
      { mode: 0o600 },
    );

    try {
      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            policyPath,
            localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8080/v1", model: "local-forge" }],
          },
        },
        context: { issueId: "issue-safe" },
        now: NOW,
        fetchImpl: async (url: string) => {
          if (url.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
          return { ok: true, status: 200, json: async () => [{ id: 0, n_ctx: 65536, is_processing: false }] };
        },
      });
      expect(outcome.active).toBe(true);
      await flushFlowTraceWrites();
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previous;
      if (previousState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousState;
    }
  });

  it("does not chmod or rotate through a symlink at the trace path", async () => {
    const dir = tmpDir("flow-symlink-");
    dirs.push(dir);
    const targetPath = path.join(dir, "target.jsonl");
    const linkPath = path.join(dir, "router-flow-trace.jsonl");
    fs.writeFileSync(targetPath, `${"x".repeat(200)}\n`, { mode: 0o644 });
    fs.symlinkSync(targetPath, linkPath);
    const beforeMode = fs.statSync(targetPath).mode & 0o777;

    appendFlowTraceEvent(
      {
        event: "route_decision",
        decisionId: "dec-symlink",
        mode: "shadow",
        outcome: "routed",
        reason: "highest-score",
      },
      { path: linkPath, maxBytes: 50, maxArchives: 3 },
    );
    await flushFlowTraceWrites();

    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(`${linkPath}.1`)).toBe(false);
    expect(fs.statSync(targetPath).mode & 0o777).toBe(beforeMode);
    expect(fs.readFileSync(targetPath, "utf8")).toBe(`${"x".repeat(200)}\n`);
  });

  it("omits the current decisionId and runId from foreign expired seat_lease rows", async () => {
    const dir = tmpDir("flow-expired-");
    dirs.push(dir);
    const logPath = path.join(dir, "router-flow-trace.jsonl");
    const previous = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
    const previousState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir);
    process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = logPath;
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;
    fs.writeFileSync(
      path.join(stateDir, "occupancy.json"),
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 1,
            pid: 999_999,
            agentId: "other-agent",
            agentName: "Other",
            jobId: "foreign-job",
            issueId: "foreign-issue",
            model: "local-forge",
            startedAt: "2020-01-01T00:00:00.000Z",
            ttlSeconds: 1,
          },
        ],
      }),
    );

    const policyPath = path.join(dir, "policy.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        providers: [{ id: "local", kind: "local" }],
        fallbackPrecedence: ["local"],
        maxReadingAgeMs: 900_000,
        maxTokPerSecAgeMs: 300_000,
        minHighPriorityTokPerSec: 0,
        localTrajectoryFactor: 1,
        localTurnOverheadTokens: 0,
        sensitiveLocalBoost: 0,
        useExtraCredits: true,
        ignorePace: true,
        ignoreReserve: true,
        defaultBotSharePercent: 25,
        defaultSafetyBufferPercent: 10,
        defaultExtraCreditsMultiplier: 1,
        maxTurnBudget: 60,
        maxRetries: 2,
        cooldownMs: 1000,
        variables: [],
        effortRules: [],
      }),
      { mode: 0o600 },
    );

    try {
      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            policyPath,
            localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8080/v1", model: "local-forge" }],
          },
        },
        context: { issueId: "issue-current" },
        runId: "run-current",
        now: NOW,
        fetchImpl: async (url: string) => {
          if (url.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
          return { ok: true, status: 200, json: async () => [{ id: 0, n_ctx: 65536, is_processing: false }] };
        },
      });
      expect(outcome.active).toBe(true);
      await flushFlowTraceWrites();
      const rows = readJsonl(logPath);
      const expired = rows.find((row) => row.event === "seat_lease" && row.action === "expired");
      expect(expired).toBeTruthy();
      expect(expired?.decisionId).toBeUndefined();
      expect(expired?.runId).toBeUndefined();
      expect(expired?.jobId).toBe("foreign-job");
      expect(expired?.issueId).toBe("foreign-issue");
      const route = rows.find((row) => row.event === "route_decision");
      expect(route?.decisionId).toBeTruthy();
      expect(route?.runId).toBe("run-current");
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previous;
      if (previousState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousState;
    }
  });

  it("keeps optional route_decision classification metadata and drops unsafe values", () => {
    const kept = sanitizeFlowTraceEvent({
      event: "route_decision",
      decisionId: "dec-class-1",
      mode: "enforce",
      outcome: "routed",
      reason: "highest-score",
      workType: "ops",
      size: "light",
      sensitivity: "no",
      prompt: "SECRET PROMPT TEXT",
    });
    expect(kept).toMatchObject({
      event: "route_decision",
      workType: "ops",
      size: "light",
      sensitivity: "no",
    });
    expect(JSON.stringify(kept)).not.toMatch(/SECRET PROMPT/);

    const dropped = sanitizeFlowTraceEvent({
      event: "route_decision",
      decisionId: "dec-class-2",
      mode: "shadow",
      outcome: "wait",
      reason: "no-local-seat",
      workType: "ops with spaces",
      size: "light;drop table",
      sensitivity: "yes please",
    });
    expect(dropped).toMatchObject({ event: "route_decision", decisionId: "dec-class-2" });
    expect(dropped && "workType" in dropped ? dropped.workType : undefined).toBeUndefined();
    expect(dropped && "size" in dropped ? dropped.size : undefined).toBeUndefined();
    expect(dropped && "sensitivity" in dropped ? dropped.sensitivity : undefined).toBeUndefined();
  });

  it("creates a decision id", () => {
    expect(createFlowDecisionId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });
});
