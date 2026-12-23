import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDynamicRoute } from "./dispatch.js";

const NOW = new Date("2026-12-22T20:00:00.000Z");

function writeFixtureFiles(dir: string) {
  const policyPath = path.join(dir, "policy.json");
  const classificationsPath = path.join(dir, "classifications.json");
  const decisionLogPath = path.join(dir, "decision-log.jsonl");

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
      defaultExtraCreditsMultiplier: 1.0,
      maxTurnBudget: 60,
      maxRetries: 2,
      cooldownMs: 60_000,
      variables: [
        {
          id: "workType",
          field: "workType",
          weight: 1.0,
          discrete: {
            ops: { local: 210, subscription: 100, credits: 50 },
          },
        },
      ],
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
          fullDescriptionRead: true,
          size: "light",
          estTokens: 8000,
          workType: "ops",
          securityInfra: true,
          priority: "medium",
          sensitivity: "yes",
          piiCategories: ["email"],
          turnBudget: 25,
          source: "local-llm",
          classifiedAt: NOW.toISOString(),
        },
      },
      by_identifier: { "ITEM-1": "issue-1" },
    }),
    { mode: 0o600 },
  );

  return { policyPath, classificationsPath, decisionLogPath };
}

describe("resolveDynamicRoute", () => {
  it("returns inactive when disabled or policy is unreadable", async () => {
    expect((await resolveDynamicRoute({ config: {}, context: {} })).active).toBe(false);
    expect(
      (await resolveDynamicRoute({
        config: { dynamicRouter: { enabled: true, policyPath: "/nonexistent/policy.json" } },
        context: {},
      })).active,
    ).toBe(false);
  });

  it("logs decision without overrides in shadow mode and applies overrides in enforce mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-"));
    try {
      const files = writeFixtureFiles(dir);
      const healthyFetch = async (url: string) => {
        if (url.endsWith("/v1/models")) {
          return { ok: true, status: 200, json: async () => ({ data: [] }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 0, n_ctx: 65536, is_processing: false, predicted_per_second: 80 }],
        };
      };

      const shadow = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            mode: "smart",
            ...files,
            localHosts: [{ id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-node-1" }],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(shadow.active).toBe(true);
      expect(shadow.active && shadow.enforce).toBe(false);
      if (shadow.active) {
        expect(shadow.logLine).toContain("mode=shadow");
        expect(shadow.logLine).toContain("model=local-node-1");
      }

      const enforced = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [{ id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-node-1" }],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(enforced.active && enforced.enforce && !enforced.blocked).toBe(true);
      if (enforced.active && enforced.enforce && !enforced.blocked) {
        expect(enforced.modelOverride).toBe("local-node-1");
        expect(enforced.turnBudgetOverride).toBe(25);
        expect(enforced.effortOverride).toBe("low");
      }

      const logLines = fs.readFileSync(files.decisionLogPath, "utf8").trim().split("\n");
      expect(logLines).toHaveLength(2);
      expect(JSON.parse(logLines[1]).enforce).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks with wait/hold when enforce=true and no provider is eligible", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-wait-"));
    try {
      const files = writeFixtureFiles(dir);
      const downFetch = async () => { throw new Error("down"); };

      const waited = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "local-only",
            ...files,
            localHosts: [{ id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-node-1" }],
          },
        },
        context: { issueId: "issue-1", routerRetryCount: 0 },
        now: NOW,
        fetchImpl: downFetch,
      });
      expect(waited.active && waited.enforce && waited.blocked).toBe(true);
      if (waited.active && waited.enforce && waited.blocked) {
        expect(waited.decision.kind).toBe("wait");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
