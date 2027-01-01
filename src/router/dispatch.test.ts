import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDynamicRoute } from "./dispatch.js";
import { resetGrokPaceExportState } from "./pace.js";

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
  let previousStateDir: string | undefined;
  let previousPacePath: string | undefined;
  let stateDir = "";
  let pacePath = "";

  beforeEach(() => {
    previousStateDir = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    previousPacePath = process.env.GROK_PACE_PATH;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-inference-"));
    pacePath = path.join(stateDir, "grok-pace.json");
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;
    process.env.GROK_PACE_PATH = pacePath;
    resetGrokPaceExportState();
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousStateDir;
    if (previousPacePath === undefined) delete process.env.GROK_PACE_PATH;
    else process.env.GROK_PACE_PATH = previousPacePath;
    resetGrokPaceExportState();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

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

      const keyPath = path.join(dir, "local-node.key");
      fs.writeFileSync(keyPath, "local-test-token-value-12345\n", { mode: 0o600 });

      const enforced = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                command: "local-grok-wrapper",
                endpointEnv: "OPENAI_BASE_URL",
                keyPath,
                apiKeyEnv: "LOCAL_INFERENCE_API_KEY",
                env: { LOCAL_ROUTER_TAG: "unit-test" },
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(enforced.active && enforced.enforce && !enforced.blocked).toBe(true);
      if (enforced.active && enforced.enforce && !enforced.blocked) {
        expect(enforced.commandOverride).toBe("local-grok-wrapper");
        expect(enforced.modelOverride).toBe("local-node-1");
        expect(enforced.turnBudgetOverride).toBe(25);
        expect(enforced.effortOverride).toBe("low");
        expect(enforced.envOverrides).toMatchObject({
          LOCAL_ROUTER_TAG: "unit-test",
          OPENAI_BASE_URL: "http://127.0.0.1:8080/v1",
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: "local",
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: "local",
          PAPERCLIP_DYNAMIC_ROUTER_HOST: "node-1",
          PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: "http://127.0.0.1:8080/v1",
        });
        expect(enforced.secretEnvOverrides).toEqual({
          LOCAL_INFERENCE_API_KEY: "local-test-token-value-12345",
        });
      }

      const logLines = fs.readFileSync(files.decisionLogPath, "utf8").trim().split("\n");
      expect(logLines).toHaveLength(2);
      expect(JSON.parse(logLines[1]).enforce).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses local enforce dispatch when host lacks command, endpointEnv, or useConfiguredProfile", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-misconfig-"));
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

      const outcome = await resolveDynamicRoute({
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
      expect(outcome.active && outcome.enforce && outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && outcome.blocked) {
        expect(outcome.errorCode).toBe("dynamic_router_misconfigured");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unrecognized endpointEnv without command and accepts GROK_MODELS_BASE_URL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-endpoint-env-"));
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

      const rejected = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                endpointEnv: "OPENAI_BASE_URL",
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(rejected.active && rejected.enforce && rejected.blocked).toBe(true);
      if (rejected.active && rejected.enforce && rejected.blocked) {
        expect(rejected.errorCode).toBe("dynamic_router_misconfigured");
      }

      const accepted = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                endpointEnv: "GROK_MODELS_BASE_URL",
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(accepted.active && accepted.enforce && !accepted.blocked).toBe(true);
      if (accepted.active && accepted.enforce && !accepted.blocked) {
        expect(accepted.commandOverride).toBeUndefined();
        expect(accepted.modelOverride).toBe("local-node-1");
        expect(accepted.envOverrides?.GROK_MODELS_BASE_URL).toBe("http://127.0.0.1:8080/v1");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows local enforce dispatch with useConfiguredProfile=true and fails closed on unreadable apiKeyEnv", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-profile-"));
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

      const ok = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "profile-local-1",
                useConfiguredProfile: true,
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(ok.active && ok.enforce && !ok.blocked).toBe(true);
      if (ok.active && ok.enforce && !ok.blocked) {
        expect(ok.commandOverride).toBeUndefined();
        expect(ok.modelOverride).toBe("profile-local-1");
        expect(ok.envOverrides?.PAPERCLIP_DYNAMIC_ROUTER_HOST).toBe("node-1");
        if (ok.seatLease) {
          const { releaseSeatLease } = await import("./occupancy.js");
          await releaseSeatLease({
            host: ok.seatLease.host,
            seat: ok.seatLease.seat,
            pid: ok.seatLease.pid,
            jobId: ok.seatLease.jobId,
            stateDir,
          });
        }
      }

      const missingKey = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "profile-local-1",
                useConfiguredProfile: true,
                apiKeyEnv: "LOCAL_INFERENCE_API_KEY",
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(missingKey.active && missingKey.enforce && missingKey.blocked).toBe(true);
      if (missingKey.active && missingKey.enforce && missingKey.blocked) {
        expect(missingKey.errorCode).toBe("dynamic_router_misconfigured");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies providerModels/providerCommands for credits winners and preserves defaults when unset", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-credits-"));
    try {
      const files = writeFixtureFiles(dir);
      const creditsPath = path.join(dir, "credits.json");
      fs.writeFileSync(
        creditsPath,
        JSON.stringify([{ id: "credits", readAt: NOW.toISOString(), balance: 50 }]),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        files.classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-2": {
              id: "issue-2",
              identifier: "ITEM-2",
              contentHash: "b".repeat(64),
              fullDescriptionRead: true,
              size: "light",
              estTokens: 4000,
              workType: "ops",
              securityInfra: false,
              priority: "medium",
              sensitivity: "no",
              piiCategories: [],
              turnBudget: 20,
              source: "local-llm",
              classifiedAt: NOW.toISOString(),
            },
          },
          by_identifier: { "ITEM-2": "issue-2" },
        }),
        { mode: 0o600 },
      );
      const downFetch = async () => { throw new Error("down"); };

      const withOverrides = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            creditsPath,
            providerModels: { credits: "cloud-model-1" },
            providerCommands: { credits: "cloud-grok" },
          },
        },
        context: { issueId: "issue-2" },
        now: NOW,
        fetchImpl: downFetch,
      });
      expect(withOverrides.active && withOverrides.enforce && !withOverrides.blocked).toBe(true);
      if (withOverrides.active && withOverrides.enforce && !withOverrides.blocked) {
        expect(withOverrides.decision.providerKind).toBe("credits");
        expect(withOverrides.commandOverride).toBe("cloud-grok");
        expect(withOverrides.modelOverride).toBe("cloud-model-1");
        expect(withOverrides.envOverrides).toEqual({
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER: "credits",
          PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND: "credits",
        });
      }

      const withoutOverrides = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            creditsPath,
          },
        },
        context: { issueId: "issue-2" },
        now: NOW,
        fetchImpl: downFetch,
      });
      expect(withoutOverrides.active && withoutOverrides.enforce && !withoutOverrides.blocked).toBe(true);
      if (withoutOverrides.active && withoutOverrides.enforce && !withoutOverrides.blocked) {
        expect(withoutOverrides.commandOverride).toBeUndefined();
        expect(withoutOverrides.modelOverride).toBeUndefined();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles null context without throwing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-null-ctx-"));
    try {
      const files = writeFixtureFiles(dir);
      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            mode: "local-only",
            ...files,
          },
        },
        context: null as unknown as Record<string, unknown>,
        now: NOW,
      });
      expect(outcome.active).toBe(true);
      expect(outcome.active && outcome.enforce).toBe(false);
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
        expect(waited.errorCode).toBe("dynamic_router_wait");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds child env, endpoint, and model from the single acquired lease host", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-lease-bind-"));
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

      const { selectLocalSeat } = await import("./local-seat.js");
      const occupied = await selectLocalSeat({
        hosts: [
          { id: "forge", seats: 1, healthy: true },
          { id: "bluepill", seats: 1, healthy: true },
        ],
        acquire: true,
        pid: process.pid,
        jobId: "hold-forge",
        stateDir,
      });
      expect(`${occupied.selectedHost}/${occupied.selectedSeat}`).toBe("forge/1");

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "forge",
                endpoint: "http://127.0.0.1:8095/v1",
                model: "forge-model",
                seats: 1,
                command: "forge-wrapper",
                endpointEnv: "GROK_MODELS_BASE_URL",
              },
              {
                id: "bluepill",
                endpoint: "http://127.0.0.1:8101/v1",
                model: "bluepill-model",
                seats: 1,
                command: "bluepill-wrapper",
                endpointEnv: "GROK_MODELS_BASE_URL",
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });

      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.seatLease?.host).toBe("bluepill");
        expect(outcome.seatLease?.seat).toBe(1);
        expect(outcome.commandOverride).toBe("bluepill-wrapper");
        expect(outcome.modelOverride).toBe("bluepill-model");
        expect(outcome.envOverrides).toMatchObject({
          PAPERCLIP_DYNAMIC_ROUTER_HOST: "bluepill",
          PAPERCLIP_DYNAMIC_ROUTER_SEAT: "1",
          PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT: "http://127.0.0.1:8101/v1",
          GROK_MODELS_BASE_URL: "http://127.0.0.1:8101/v1",
        });
        expect(outcome.decision.kind).toBe("run");
        if (outcome.decision.kind === "run") {
          expect(outcome.decision.selectedHost?.id).toBe("bluepill");
          expect(outcome.decision.selectedSeat).toBe(1);
          expect(outcome.decision.selectedModel).toBe("bluepill-model");
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects local seats with trajectory-adjusted effectiveEstTokens, not raw estTokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-effective-tokens-"));
    try {
      const files = writeFixtureFiles(dir);
      const fetchByHost = async (url: string) => {
        if (url.endsWith("/v1/models")) {
          return { ok: true, status: 200, json: async () => ({ data: [] }) };
        }
        const nCtx = url.includes("8095") ? 131072 : 20000;
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 0, n_ctx: nCtx, is_processing: false, predicted_per_second: 80 }],
        };
      };

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            seatLadder: ["bluepill/1", "forge/1"],
            localHosts: [
              {
                id: "bluepill",
                endpoint: "http://127.0.0.1:8101/v1",
                model: "bluepill-model",
                seats: 1,
                contextCap: 20000,
                command: "bluepill-wrapper",
              },
              {
                id: "forge",
                endpoint: "http://127.0.0.1:8095/v1",
                model: "forge-model",
                seats: 1,
                contextCap: 131072,
                command: "forge-wrapper",
              },
            ],
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: fetchByHost,
      });

      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.decision.kind).toBe("run");
        if (outcome.decision.kind === "run") {
          expect(outcome.decision.profile.baseEstTokens).toBe(8000);
          expect(outcome.decision.profile.effectiveEstTokens).toBe(24500);
          expect(outcome.decision.selectedHost?.id).toBe("forge");
          expect(outcome.seatLease?.host).toBe("forge");
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the next eligible cloud provider when local seats are unavailable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-cloud-fallback-"));
    try {
      const files = writeFixtureFiles(dir);
      const creditsPath = path.join(dir, "credits.json");
      fs.writeFileSync(
        creditsPath,
        JSON.stringify([{ id: "credits", readAt: NOW.toISOString(), balance: 50 }]),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        files.classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-cloud": {
              id: "issue-cloud",
              identifier: "ITEM-CLOUD",
              contentHash: "c".repeat(64),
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

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            creditsPath,
            seatLadder: ["missing-host/1"],
            localHosts: [
              {
                id: "forge",
                endpoint: "http://127.0.0.1:8095/v1",
                model: "forge-model",
                seats: 1,
                command: "forge-wrapper",
              },
            ],
            providerModels: { credits: "cloud-model-1" },
            providerCommands: { credits: "cloud-grok" },
          },
        },
        context: { issueId: "issue-cloud" },
        now: NOW,
        fetchImpl: healthyFetch,
      });

      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.decision.kind).toBe("run");
        if (outcome.decision.kind === "run") {
          expect(outcome.decision.providerId).toBe("credits");
          expect(outcome.decision.providerKind).toBe("credits");
          expect(outcome.decision.usedFallback).toBe(true);
          expect(outcome.decision.reason).toContain("cloud-fallback=credits");
        }
        expect(outcome.commandOverride).toBe("cloud-grok");
        expect(outcome.modelOverride).toBe("cloud-model-1");
        expect(outcome.seatLease).toBeUndefined();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps local-only and sensitive cards waiting when no local seat is available", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-local-only-wait-"));
    try {
      const files = writeFixtureFiles(dir);
      const creditsPath = path.join(dir, "credits.json");
      fs.writeFileSync(
        creditsPath,
        JSON.stringify([{ id: "credits", readAt: NOW.toISOString(), balance: 50 }]),
        { mode: 0o600 },
      );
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
      const localHosts = [
        {
          id: "forge",
          endpoint: "http://127.0.0.1:8095/v1",
          model: "forge-model",
          seats: 1,
          command: "forge-wrapper",
        },
      ];

      const localOnly = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "local-only",
            ...files,
            creditsPath,
            seatLadder: ["missing-host/1"],
            localHosts,
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(localOnly.active && localOnly.enforce && localOnly.blocked).toBe(true);
      if (localOnly.active && localOnly.enforce && localOnly.blocked) {
        expect(localOnly.decision.kind).toBe("wait");
        expect(localOnly.errorCode).toBe("dynamic_router_wait");
        expect(localOnly.decision.reason).toBe("no-local-seat");
      }

      const sensitive = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            creditsPath,
            seatLadder: ["missing-host/1"],
            localHosts,
          },
        },
        context: { issueId: "issue-1" },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(sensitive.active && sensitive.enforce && sensitive.blocked).toBe(true);
      if (sensitive.active && sensitive.enforce && sensitive.blocked) {
        expect(sensitive.decision.kind).toBe("wait");
        expect(sensitive.errorCode).toBe("dynamic_router_wait");
        expect(sensitive.decision.profile.sensitivity).toBe("yes");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to cloud when every local host is drained and the card may leave the network", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-drained-fallback-"));
    try {
      const files = writeFixtureFiles(dir);
      const creditsPath = path.join(dir, "credits.json");
      fs.writeFileSync(
        creditsPath,
        JSON.stringify([{ id: "credits", readAt: NOW.toISOString(), balance: 50 }]),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        files.classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-cloud": {
              id: "issue-cloud",
              identifier: "ITEM-CLOUD",
              contentHash: "c".repeat(64),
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
      fs.mkdirSync(path.join(stateDir, "drain"), { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, "drain", "hosts.json"),
        JSON.stringify({ hosts: { forge: { drained: true, resumeAt: null, reason: "maint" } } }),
      );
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

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            creditsPath,
            localHosts: [
              {
                id: "forge",
                endpoint: "http://127.0.0.1:8095/v1",
                model: "forge-model",
                seats: 1,
                command: "forge-wrapper",
              },
            ],
          },
        },
        context: { issueId: "issue-cloud" },
        now: NOW,
        fetchImpl: healthyFetch,
      });

      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.decision.kind).toBe("run");
        if (outcome.decision.kind === "run") {
          expect(outcome.decision.providerKind).toBe("credits");
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("copies optional issue metadata from dispatch context onto the seat lease", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-meta-"));
    try {
      const files = writeFixtureFiles(dir);
      const keyPath = path.join(dir, "local-node.key");
      fs.writeFileSync(keyPath, "local-test-token-value-12345\n", { mode: 0o600 });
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
      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            ...files,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                command: "local-grok-wrapper",
                endpointEnv: "GROK_MODELS_BASE_URL",
              },
            ],
          },
        },
        context: {
          issueId: "issue-1",
          issueIdentifier: "GOO-3566",
          title: "Context title",
          projectName: "CCOE Dashboard",
        },
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.seatLease?.issueIdentifier).toBe("GOO-3566");
        expect(outcome.seatLease?.issueTitle).toBe("Context title");
        expect(outcome.seatLease?.projectName).toBe("CCOE Dashboard");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes grok-pace.json for the primary subscription and prefers x-ultra", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-pace-"));
    try {
      const policyPath = path.join(dir, "policy.json");
      const subscriptionsPath = path.join(dir, "subscriptions.json");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          providers: [
            { id: "sub-primary", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
            { id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
          ],
          fallbackPrecedence: ["x-ultra", "sub-primary"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 0,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: false,
          ignoreReserve: false,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [],
          effortRules: [],
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        subscriptionsPath,
        JSON.stringify([
          {
            id: "sub-primary",
            readAt: "2026-12-22T19:50:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 40,
            botUsedPercent: 10,
          },
          {
            id: "x-ultra",
            readAt: "2026-12-22T19:58:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 80,
            botUsedPercent: 10,
          },
        ]),
        { mode: 0o600 },
      );

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            mode: "smart",
            policyPath,
            subscriptionsPath,
          },
        },
        context: { issueId: "issue-pace" },
        now: NOW,
      });
      expect(outcome.active).toBe(true);
      expect(fs.existsSync(pacePath)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(pacePath, "utf8")) as Record<string, unknown>;
      expect(parsed.version).toBe(1);
      expect(parsed.poolSnapshotReadAt).toBe("2026-12-22T19:58:00.000Z");
      expect(parsed.readAt).toBe(NOW.toISOString());
      expect(typeof parsed.paceMultiplier).toBe("number");
      expect(parsed.reason).not.toBe("ignore-pace");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes grok-pace.json under PAPERCLIP_INFERENCE_STATE_DIR when GROK_PACE_PATH is unset", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-pace-state-dir-"));
    const previousPacePath = process.env.GROK_PACE_PATH;
    delete process.env.GROK_PACE_PATH;
    try {
      const policyPath = path.join(dir, "policy.json");
      const subscriptionsPath = path.join(dir, "subscriptions.json");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          providers: [{ id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 }],
          fallbackPrecedence: ["x-ultra"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 0,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: false,
          ignoreReserve: false,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [],
          effortRules: [],
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        subscriptionsPath,
        JSON.stringify([
          {
            id: "x-ultra",
            readAt: "2026-12-22T19:58:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 80,
            botUsedPercent: 10,
          },
        ]),
        { mode: 0o600 },
      );

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            mode: "smart",
            policyPath,
            subscriptionsPath,
          },
        },
        context: { issueId: "issue-pace-state-dir" },
        now: NOW,
      });
      expect(outcome.active).toBe(true);
      const redirectedPacePath = path.join(stateDir, "grok-pace.json");
      expect(fs.existsSync(redirectedPacePath)).toBe(true);
      expect(path.resolve(redirectedPacePath).startsWith(path.resolve("/var/lib/paperclip-inference-state"))).toBe(
        false,
      );
      const parsed = JSON.parse(fs.readFileSync(redirectedPacePath, "utf8")) as Record<string, unknown>;
      expect(parsed.version).toBe(1);
      expect(parsed.poolSnapshotReadAt).toBe("2026-12-22T19:58:00.000Z");
    } finally {
      if (previousPacePath === undefined) delete process.env.GROK_PACE_PATH;
      else process.env.GROK_PACE_PATH = previousPacePath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips grok-pace.json writes when a per-agent ignorePace override is active", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-pace-ignore-"));
    try {
      const policyPath = path.join(dir, "policy.json");
      const subscriptionsPath = path.join(dir, "subscriptions.json");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          providers: [{ id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 }],
          fallbackPrecedence: ["x-ultra"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 0,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: false,
          ignoreReserve: false,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [],
          effortRules: [],
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        subscriptionsPath,
        JSON.stringify([
          {
            id: "x-ultra",
            readAt: "2026-12-22T19:58:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 80,
            botUsedPercent: 10,
          },
        ]),
        { mode: 0o600 },
      );

      const outcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: false,
            mode: "smart",
            policyPath,
            subscriptionsPath,
            overrides: { ignorePace: true },
          },
        },
        context: { issueId: "issue-pace-ignore" },
        now: NOW,
      });
      expect(outcome.active).toBe(true);
      if (outcome.active) {
        expect(outcome.decision.pace[0]?.reason).toBe("ignore-pace");
        expect(outcome.decision.pace[0]?.multiplier).toBe(1);
      }
      expect(fs.existsSync(pacePath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("populates previousFailures and routerRetryCount from retryStatePath to shift repeated failures toward x-ultra or defer on pool gate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-retry-feedback-"));
    try {
      const retryDir = path.join(dir, "retries");
      const policyPath = path.join(dir, "router-policy.json");
      const subscriptionsPath = path.join(dir, "subscriptions.json");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          providers: [
            { id: "local", kind: "local" },
            { id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
          ],
          fallbackPrecedence: ["local", "x-ultra"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 0,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: false,
          ignoreReserve: false,
          deferOnPoolGate: true,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [
            {
              id: "previousFailures",
              field: "previousFailures",
              weight: 1,
              buckets: [
                { minInclusive: 0, scores: { local: 200, subscription: 100, credits: 50 } },
                { minInclusive: 2, scores: { local: 40, subscription: 240, credits: 120 } },
              ],
            },
          ],
          effortRules: [],
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        subscriptionsPath,
        JSON.stringify([
          {
            id: "x-ultra",
            readAt: "2026-12-22T19:58:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 85,
            botUsedPercent: 10,
          },
        ]),
        { mode: 0o600 },
      );

      const { recordFailureAndCheckRetryCap } = await import("../guardrails/circuit-breaker.js");
      recordFailureAndCheckRetryCap({ statePath: retryDir, issueId: "issue-rf", agentId: "agent-1", errorCode: "max_turns_exhausted" });
      recordFailureAndCheckRetryCap({ statePath: retryDir, issueId: "issue-rf", agentId: "agent-1", errorCode: "context_thrash" });

      const healthyFetch = async () => ({
        ok: true,
        status: 200,
        json: async () => [{ id: 0, n_ctx: 65536, is_processing: false, predicted_per_second: 50 }],
      });

      const outcome = await resolveDynamicRoute({
        config: {
          guardrails: { enabled: true, retryStatePath: retryDir },
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            subscriptionsPath,
            localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-model", seats: 1 }],
          },
        },
        context: { issueId: "issue-rf" },
        agentId: "agent-1",
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(outcome.active && outcome.enforce && !outcome.blocked).toBe(true);
      if (outcome.active && outcome.enforce && !outcome.blocked) {
        expect(outcome.decision.providerId).toBe("x-ultra");
        expect(outcome.decision.profile.previousFailures).toBe(2);
        expect(outcome.decision.profile.retryCount).toBe(2);
      }

      // Now simulate x-ultra reserve-locked -> must defer with dynamic_router_wait instead of falling back to local or holding.
      fs.writeFileSync(
        subscriptionsPath,
        JSON.stringify([
          {
            id: "x-ultra",
            readAt: "2026-12-22T19:58:00.000Z",
            cycleStart: "2026-12-19T20:00:00.000Z",
            remainingPercent: 5,
            botUsedPercent: 10,
          },
        ]),
        { mode: 0o600 },
      );
      const deferred = await resolveDynamicRoute({
        config: {
          guardrails: { enabled: true, retryStatePath: retryDir },
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            subscriptionsPath,
            localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-model", seats: 1 }],
          },
        },
        context: { issueId: "issue-rf" },
        agentId: "agent-1",
        now: NOW,
        fetchImpl: healthyFetch,
      });
      expect(deferred.active && deferred.enforce && deferred.blocked).toBe(true);
      if (deferred.active && deferred.enforce && deferred.blocked) {
        expect(deferred.decision.kind).toBe("wait");
        expect(deferred.errorCode).toBe("dynamic_router_wait");
        expect(deferred.decision.reason).toContain("pool-gate-deferred:");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs turnBudgetOverride in decisionLogPath only when valid minTurnBudget or maxTurnBudget applies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-tb-override-"));
    try {
      const policyPath = path.join(dir, "router-policy.json");
      const classificationsPath = path.join(dir, "classifications.json");
      const decisionLogPath = path.join(dir, "decisions.jsonl");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          providers: [{ id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 }],
          fallbackPrecedence: ["x-ultra"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 0,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: true,
          ignoreReserve: true,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [],
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-90": {
              id: "issue-90",
              identifier: "TASK-90",
              contentHash: "a".repeat(64),
              size: "light",
              estTokens: 8000,
              workType: "build",
              securityInfra: false,
              priority: "medium",
              sensitivity: "no",
              piiCategories: [],
              turnBudget: 90,
              source: "local-llm",
              classifiedAt: "2026-12-22T18:00:00Z",
            },
          },
        }),
        { mode: 0o600 },
      );

      // No overrides -> no turnBudgetOverride logged, 90 capped at global 60.
      const baseOutcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            decisionLogPath,
          },
        },
        context: { issueId: "issue-90" },
        now: NOW,
      });
      expect(baseOutcome.active && baseOutcome.enforce && !baseOutcome.blocked ? baseOutcome.turnBudgetOverride : null).toBe(60);

      // Invalid overrides -> treated as unset, no turnBudgetOverride logged.
      await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            decisionLogPath,
            overrides: { minTurnBudget: 0, maxTurnBudget: -1 },
          },
        },
        context: { issueId: "issue-90" },
        now: NOW,
      });

      // Active per-agent override -> raises ceiling to 120, turnBudget becomes 90, logged with before=60 after=90.
      const raisedOutcome = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            decisionLogPath,
            overrides: { maxTurnBudget: 120 },
          },
        },
        context: { issueId: "issue-90" },
        now: NOW,
      });
      expect(raisedOutcome.active && raisedOutcome.enforce && !raisedOutcome.blocked ? raisedOutcome.turnBudgetOverride : null).toBe(90);

      const lines = fs
        .readFileSync(decisionLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { turnBudgetOverride?: Record<string, number> });
      expect(lines).toHaveLength(3);
      expect(lines[0]?.turnBudgetOverride).toBeUndefined();
      expect(lines[1]?.turnBudgetOverride).toBeUndefined();
      expect(lines[2]?.turnBudgetOverride).toEqual({ maxTurnBudget: 120, before: 60, after: 90 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores per-agent localHosts[].seats and logs once while enforcing seat-config.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-s3-store-"));
    const prevState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const { resetIgnoredConfigSeatsLogForTests } = await import("./dispatch.js");
      resetIgnoredConfigSeatsLogForTests();
      const { policyPath, classificationsPath } = writeFixtureFiles(dir);
      fs.writeFileSync(
        path.join(stateDir, "seat-config.json"),
        JSON.stringify({ version: 1, revision: 1, updatedAt: "2026-12-29T00:00:00.000Z", updatedBy: "test", hosts: { forge: { seats: 2 } } }),
      );

      const { parseDynamicRouterConfig } = await import("./dispatch.js");
      const parsed = parseDynamicRouterConfig({
        enabled: true,
        policyPath,
        localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-m", seats: 5 }],
      });
      parseDynamicRouterConfig({
        enabled: true,
        policyPath,
        localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-m", seats: 5 }],
      });
      expect(parsed?.localHosts?.[0]?.seats).toBeUndefined();
      expect(warnSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes("dynamicRouter.localHosts[].seats is ignored"))).toHaveLength(1);

      const healthy3 = async (url: string) => {
        if (url.endsWith("/v1/models")) {
          return { ok: true, status: 200, json: async () => ({ data: [] }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 0, n_ctx: 131072, is_processing: false, predicted_per_second: 80 },
            { id: 1, n_ctx: 131072, is_processing: false, predicted_per_second: 80 },
            { id: 2, n_ctx: 131072, is_processing: false, predicted_per_second: 80 },
          ],
        };
      };
      const r1 = await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            localHosts: [{ id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-m", seats: 3, useConfiguredProfile: true }],
          },
        },
        context: { issueId: "issue-1" },
        agentId: "a1",
        now: NOW,
        fetchImpl: healthy3,
      });
      expect(
        r1.active && r1.enforce && !r1.blocked && r1.decision.kind === "run"
          ? r1.decision.selectedHost?.openSeats
          : -1,
      ).toBe(2);
    } finally {
      warnSpy.mockRestore();
      if (prevState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = prevState;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs seat-config-fallback exactly once per missing host during a resolveDynamicRoute call", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-s3-fallback-once-"));
    const prevState = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.PAPERCLIP_INFERENCE_STATE_DIR = stateDir;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const { policyPath, classificationsPath } = writeFixtureFiles(dir);
      fs.writeFileSync(
        path.join(stateDir, "seat-config.json"),
        JSON.stringify({ version: 1, revision: 1, updatedAt: "2026-12-29T00:00:00.000Z", updatedBy: "test", hosts: { forge: { seats: 2 } } }),
      );
      const healthy2 = async (url: string) => {
        if (url.endsWith("/v1/models")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 0, n_ctx: 131072, is_processing: false, predicted_per_second: 80 },
            { id: 1, n_ctx: 131072, is_processing: false, predicted_per_second: 80 },
          ],
        };
      };
      await resolveDynamicRoute({
        config: {
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath,
            classificationsPath,
            localHosts: [
              { id: "forge", endpoint: "http://127.0.0.1:8095/v1", model: "forge-m" },
              { id: "caroline", endpoint: "http://127.0.0.1:8096/v1", model: "caroline-m" },
            ],
          },
        },
        context: { issueId: "issue-1" },
        agentId: "a1",
        now: NOW,
        fetchImpl: healthy2,
      });
      const carolineWarns = warnSpy.mock.calls.filter((c: unknown[]) =>
        String(c[0]).includes("seat-config-fallback host=caroline"),
      );
      expect(carolineWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
      if (prevState === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = prevState;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
