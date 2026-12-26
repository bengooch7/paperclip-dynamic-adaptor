import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendDecisionLog } from "./decision-log.js";
import { route } from "./engine.js";
import {
  collectSnapshot,
  probeLocalHost,
  readCreditsPoolSnapshot,
  readRouterPolicy,
  readSubscriptionPoolSnapshot,
} from "./probes.js";
import type { RouterPolicy } from "./types.js";

const NOW = new Date("2026-12-22T20:00:00.000Z");

describe("probeLocalHost", () => {
  it("parses healthy /v1/models and /slots responses with openSeats and tokPerSec", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-ok-"));
    try {
      const keyPath = path.join(dir, "key");
      fs.writeFileSync(keyPath, "local-test-token\n", { mode: 0o600 });
      const seenAuth: string[] = [];

      const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
        seenAuth.push(init?.headers?.Authorization ?? "");
        if (url.endsWith("/v1/models")) {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: "local-15b" }] }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 0, n_ctx: 65536, is_processing: false, predicted_per_second: 84.5 },
            { id: 1, n_ctx: 65536, is_processing: true, predicted_per_second: 72.0 },
          ],
        };
      };

      const reading = await probeLocalHost(
        { id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-15b", keyPath },
        { fetchImpl, now: NOW },
      );
      expect(reading.healthy).toBe(true);
      expect(reading.totalSeats).toBe(2);
      expect(reading.openSeats).toBe(1);
      expect(reading.contextCap).toBe(65536);
      expect(reading.tokPerSec).toBe(84.5);
      expect(seenAuth).toEqual(["Bearer local-test-token", "Bearer local-test-token"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves tokPerSec null for idle slots and falls back to a configured baseline", async () => {
    const idleFetch = async (url: string) => {
      if (url.endsWith("/v1/models")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "local-15b" }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: 0, n_ctx: 65536, is_processing: false, speculative: false },
          { id: 1, n_ctx: 65536, is_processing: false, speculative: false },
        ],
      };
    };

    const idle = await probeLocalHost(
      { id: "caroline", endpoint: "http://127.0.0.1:8080/v1", model: "local-15b" },
      { fetchImpl: idleFetch, now: NOW },
    );
    expect(idle.healthy).toBe(true);
    expect(idle.openSeats).toBe(2);
    expect(idle.tokPerSec).toBeNull();
    expect(idle.tokPerSecReadAt).toBeNull();

    const withBaseline = await probeLocalHost(
      { id: "caroline", endpoint: "http://127.0.0.1:8080/v1", model: "local-15b", tokPerSec: 42 },
      { fetchImpl: idleFetch, now: NOW },
    );
    expect(withBaseline.healthy).toBe(true);
    expect(withBaseline.tokPerSec).toBe(42);
    expect(withBaseline.tokPerSecReadAt).toBe(NOW.toISOString());
  });

  it("reads tok/s from nested timings and next_token slot shapes", async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/v1/models")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "local-15b" }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          slots: [
            {
              id: 0,
              n_ctx: 65536,
              is_processing: true,
              timings: { predicted_per_second: 33.5 },
            },
            {
              id: 1,
              n_ctx: 65536,
              is_processing: true,
              next_token: [{ predicted_per_second: 41.25, n_decoded: 12 }],
            },
          ],
        }),
      };
    };

    const reading = await probeLocalHost(
      { id: "atlas", endpoint: "http://127.0.0.1:8080/v1", model: "local-15b" },
      { fetchImpl, now: NOW },
    );
    expect(reading.healthy).toBe(true);
    expect(reading.openSeats).toBe(0);
    expect(reading.tokPerSec).toBe(41.25);
    expect(reading.tokPerSecReadAt).toBe(NOW.toISOString());
  });

  function highPriorityPolicy(): RouterPolicy {
    return {
      providers: [{ id: "local", kind: "local" }],
      variables: [],
      fallbackPrecedence: ["local"],
      maxReadingAgeMs: 900_000,
      maxTokPerSecAgeMs: 300_000,
      minHighPriorityTokPerSec: 20,
      localTrajectoryFactor: 1.5,
      localTurnOverheadTokens: 500,
      sensitiveLocalBoost: 80,
      useExtraCredits: true,
      ignorePace: false,
      ignoreReserve: false,
      defaultBotSharePercent: 30,
      defaultSafetyBufferPercent: 10,
      defaultExtraCreditsMultiplier: 1,
      maxTurnBudget: 60,
      maxRetries: 2,
      cooldownMs: 60_000,
      effortRules: [{ size: "light", effort: "low" }],
    };
  }

  it("preserves an explicit slot tok/s of 0 and does not replace it with a configured baseline", async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/v1/models")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "local-15b" }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: 0, n_ctx: 65536, is_processing: true, predicted_per_second: 0 },
          { id: 1, n_ctx: 65536, is_processing: false },
        ],
      };
    };

    const reading = await probeLocalHost(
      { id: "pbody", endpoint: "http://127.0.0.1:8080/v1", model: "local-15b", tokPerSec: 40 },
      { fetchImpl, now: NOW },
    );
    expect(reading.healthy).toBe(true);
    expect(reading.openSeats).toBe(1);
    expect(reading.tokPerSec).toBe(0);
    expect(reading.tokPerSecReadAt).toBe(NOW.toISOString());

    for (const priority of ["high", "critical"] as const) {
      const decision = route(
        { id: `zero-${priority}`, mode: "local-only", size: "light", priority, retryCount: 0 },
        { localHosts: [reading], subscriptions: [], credits: [] },
        highPriorityPolicy(),
        NOW,
      );
      expect(decision.kind).toBe("wait");
    }
  });

  it("fails closed on group-readable key, symlink key, HTTP errors, and network throws", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-bad-"));
    try {
      const openKey = path.join(dir, "open-key");
      fs.writeFileSync(openKey, "token\n", { mode: 0o644 });
      const symKey = path.join(dir, "sym-key");
      fs.symlinkSync(openKey, symKey);

      const okFetch = async () => ({ ok: true, status: 200, json: async () => [] });
      expect((await probeLocalHost({ id: "a", endpoint: "http://127.0.0.1:8080", model: "m", keyPath: openKey }, { fetchImpl: okFetch, now: NOW })).healthy).toBe(false);
      expect((await probeLocalHost({ id: "b", endpoint: "http://127.0.0.1:8080", model: "m", keyPath: symKey }, { fetchImpl: okFetch, now: NOW })).healthy).toBe(false);

      const errFetch = async () => { throw new Error("ECONNREFUSED"); };
      expect((await probeLocalHost({ id: "c", endpoint: "http://127.0.0.1:8080", model: "m" }, { fetchImpl: errFetch, now: NOW })).healthy).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("private snapshot readers and decision log", () => {
  it("reads mode-0600 subscriptions, credits, policy and rejects insecure files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-"));
    try {
      const subPath = path.join(dir, "subs.json");
      const credPath = path.join(dir, "creds.json");
      const polPath = path.join(dir, "policy.json");
      fs.writeFileSync(subPath, JSON.stringify({ subscriptions: [{ id: "sub-1", readAt: NOW.toISOString(), cycleStart: NOW.toISOString(), remainingPercent: 50 }] }), { mode: 0o600 });
      fs.writeFileSync(credPath, JSON.stringify([{ id: "cred-1", readAt: NOW.toISOString(), balance: 12 }]), { mode: 0o600 });
      fs.writeFileSync(polPath, JSON.stringify({ providers: [{ id: "local", kind: "local" }] }), { mode: 0o600 });

      expect(readSubscriptionPoolSnapshot(subPath)).toHaveLength(1);
      expect(readCreditsPoolSnapshot(credPath)).toHaveLength(1);
      expect(readRouterPolicy(polPath)?.providers).toHaveLength(1);

      const snap = await collectSnapshot({ subscriptionsPath: subPath, creditsPath: credPath, localHosts: [] }, { now: NOW });
      expect(snap.subscriptions).toHaveLength(1);
      expect(snap.credits).toHaveLength(1);

      fs.chmodSync(polPath, 0o644);
      expect(readRouterPolicy(polPath)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends sanitized mode-0600 JSONL decision log and refuses symlinks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlog-"));
    try {
      const logPath = path.join(dir, "nested", "decision-log.jsonl");
      const ok = appendDecisionLog(logPath, {
        at: NOW.toISOString(),
        jobId: "ITEM-42",
        mode: "smart",
        enforce: false,
        kind: "run",
        providerId: "local",
        providerKind: "local",
        hostId: "node-1",
        model: "local-15b",
        effort: "low",
        turnBudget: 30,
        usedFallback: false,
        reason: "highest-score",
        sensitivity: "no",
        size: "light",
        workType: "ops",
        contentHash: "c".repeat(64),
        evaluations: [{ id: "local", mask: 1, maskReason: "eligible", finalScore: 200 }],
      });
      expect(ok).toBe(true);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
      const parsed = JSON.parse(fs.readFileSync(logPath, "utf8").trim());
      expect(parsed.jobId).toBe("ITEM-42");

      const symPath = path.join(dir, "sym.jsonl");
      fs.symlinkSync(logPath, symPath);
      expect(appendDecisionLog(symPath, parsed)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
