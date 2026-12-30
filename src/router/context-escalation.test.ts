import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireSeatLease, readOccupancy } from "./occupancy.js";
import {
  acquire128kSeat,
  classificationRequiresLocal,
  isLocalOnlyTask,
  planThrashEscalation,
  selectCloudRunnerUp,
} from "./context-escalation.js";
import { DEFAULT_128K_ENDPOINTS, is128kCapableSeat } from "./host-tiers.js";
import type { ProviderEvaluation } from "./types.js";

const HOSTS = [
  {
    id: "bluepill",
    endpoint: "http://127.0.0.1:8081",
    model: "bluepill-model",
    seats: 1,
    contextCap: 32768,
    useConfiguredProfile: true,
  },
  {
    id: "forge",
    endpoint: DEFAULT_128K_ENDPOINTS.forge,
    model: "forge-model",
    seats: 3,
    contextCap: 131072,
    useConfiguredProfile: true,
  },
  {
    id: "caroline",
    endpoint: DEFAULT_128K_ENDPOINTS.caroline,
    model: "caroline-model",
    seats: 3,
    contextCap: 131072,
    useConfiguredProfile: true,
  },
];

function evalRow(
  id: string,
  kind: ProviderEvaluation["kind"],
  finalScore: number,
  mask: 0 | 1 = 1,
): ProviderEvaluation {
  return {
    id,
    kind,
    mask,
    maskReason: mask === 1 ? "eligible" : "masked",
    paceMultiplier: 1,
    weightedAverage: finalScore,
    finalScore,
  };
}

describe("context escalation planner", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-esc-"));
    fs.writeFileSync(
      path.join(stateDir, "seat-config.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: "2026-12-29T00:00:00.000Z",
        updatedBy: "test",
        hosts: { forge: { seats: 3 }, caroline: { seats: 3 }, bluepill: { seats: 1 } },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("recognizes Forge and Caroline as the 128k tier", () => {
    expect(is128kCapableSeat({ host: "forge" })).toBe(true);
    expect(is128kCapableSeat({ host: "caroline" })).toBe(true);
    expect(is128kCapableSeat({ host: "bluepill", contextCap: 32768 })).toBe(false);
    expect(DEFAULT_128K_ENDPOINTS.forge).toContain("100.90.33.121:8095");
    expect(DEFAULT_128K_ENDPOINTS.caroline).toContain("100.65.221.107:52415");
  });

  it("detects local-only flags, labels, mode, and env", () => {
    expect(isLocalOnlyTask({ routerMode: "local-only" })).toBe(true);
    expect(isLocalOnlyTask({ config: { localOnly: true } })).toBe(true);
    expect(isLocalOnlyTask({ context: { "local-only": true } })).toBe(true);
    expect(isLocalOnlyTask({ context: { allowCloudEscalation: false } })).toBe(true);
    expect(isLocalOnlyTask({ context: { labels: ["local-only"] } })).toBe(true);
    expect(isLocalOnlyTask({ env: { PAPERCLIP_LOCAL_ONLY: "1" } })).toBe(true);
    expect(isLocalOnlyTask({ env: { PAPERCLIP_ALLOW_CLOUD_ESCALATION: "false" } })).toBe(true);
    expect(isLocalOnlyTask({ config: { dynamicRouter: { mode: "smart" } }, context: {} })).toBe(false);
    expect(isLocalOnlyTask({ context: { labels: ["Local Only"] } })).toBe(true);
    expect(isLocalOnlyTask({ context: { labels: "bug,local-only" } })).toBe(true);
    expect(isLocalOnlyTask({ context: { localOnly: "local_only" } })).toBe(true);
    expect(isLocalOnlyTask({ context: { localOnly: null } })).toBe(true);
    expect(isLocalOnlyTask({ context: { allowCloudEscalation: 0 } })).toBe(true);
    expect(isLocalOnlyTask({ env: { PAPERCLIP_LOCAL_ONLY: "on" } })).toBe(true);
    expect(isLocalOnlyTask({ routerMode: "Local-Only" })).toBe(true);
    expect(isLocalOnlyTask({ context: { localOnly: false } })).toBe(false);
    expect(isLocalOnlyTask({ context: { issueId: "issue-1" } })).toBe(false);
  });

  it("fails closed on missing, unreadable, or sensitive card classifications", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "class-local-"));
    const storePath = path.join(dir, "cards.json");
    try {
      expect(classificationRequiresLocal(undefined, "issue-1")).toBe(false);
      expect(classificationRequiresLocal("", "issue-1")).toBe(false);
      expect(classificationRequiresLocal(storePath, "")).toBe(true);
      expect(classificationRequiresLocal(storePath, "issue-missing")).toBe(true);
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-yes": {
              id: "issue-yes",
              identifier: "Y-1",
              contentHash: "c".repeat(64),
              sensitivity: "yes",
            },
            "issue-no": {
              id: "issue-no",
              identifier: "N-1",
              contentHash: "d".repeat(64),
              sensitivity: "no",
            },
            "issue-high": {
              id: "issue-high",
              identifier: "H-1",
              contentHash: "e".repeat(64),
              sensitivity: "high",
            },
          },
        }),
        { mode: 0o600 },
      );
      expect(classificationRequiresLocal(storePath, "issue-missing")).toBe(true);
      expect(classificationRequiresLocal(storePath, "issue-yes")).toBe(true);
      expect(classificationRequiresLocal(storePath, "issue-high")).toBe(true);
      expect(classificationRequiresLocal(storePath, "issue-no")).toBe(false);
      fs.chmodSync(storePath, 0o644);
      expect(classificationRequiresLocal(storePath, "issue-no")).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("picks the second-highest cloud provider as runner-up and respects masked evaluations", () => {
    const runner = selectCloudRunnerUp([
      evalRow("local", "local", 200),
      evalRow("sub-a", "subscription", 180),
      evalRow("credits-b", "credits", 150),
      evalRow("sub-c", "subscription", 90),
    ]);
    expect(runner?.providerId).toBe("credits-b");

    // When evaluations explicitly mask all cloud providers (e.g. pool gate + sensitivity), never bypass via raw providers.
    const allMasked = selectCloudRunnerUp(
      [evalRow("local", "local", 200, 1), evalRow("x-ultra", "subscription", 0, 0), evalRow("openrouter", "credits", 0, 0)],
      { providers: [{ id: "x-ultra", kind: "subscription" }, { id: "openrouter", kind: "credits" }] },
    );
    expect(allMasked).toBeNull();
  });

  it("acquires Forge first, then Caroline when Forge is drained or full", async () => {
    const first = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "j1", stateDir });
    expect(first.host).toBe("forge");
    expect(first.ok).toBe(true);

    await acquireSeatLease({ host: "forge", seat: 2, pid: process.pid, jobId: "hold-2", stateDir });
    await acquireSeatLease({ host: "forge", seat: 3, pid: process.pid, jobId: "hold-3", stateDir });
    const caroline = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "j2", stateDir });
    expect(caroline.host).toBe("caroline");
  });

  it("falls back to Caroline when Forge is drained", async () => {
    const drainDir = path.join(stateDir, "drain");
    fs.mkdirSync(drainDir, { recursive: true });
    fs.writeFileSync(
      path.join(drainDir, "hosts.json"),
      JSON.stringify({ hosts: { forge: { drained: true, resumeAt: null, reason: "maint" } } }),
    );
    const picked = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "j-drain", stateDir });
    expect(picked.host).toBe("caroline");
  });

  it("plans a 128k retry from a non-128k seat and refuses cloud for local-only overflow", async () => {
    const to128k = await planThrashEscalation({
      currentHost: "bluepill",
      localHosts: HOSTS,
      localOnly: false,
      depth: { to128k: 0, beyond128k: 0 },
      pid: process.pid,
      jobId: "esc-1",
      stateDir,
    });
    expect(to128k.kind).toBe("retry-128k");
    if (to128k.kind === "retry-128k") {
      expect(to128k.host).toBe("forge");
    }

    const localOnly = await planThrashEscalation({
      currentHost: "forge",
      localHosts: HOSTS,
      localOnly: true,
      evaluations: [evalRow("sub-a", "subscription", 200), evalRow("credits-b", "credits", 180)],
      depth: { to128k: 1, beyond128k: 0 },
      pid: process.pid,
      jobId: "esc-2",
      stateDir,
    });
    expect(localOnly).toMatchObject({
      kind: "local-only-overflow",
      localOnly: true,
      leadRoute: "isabelle-decomposition",
    });
  });

  it("plans a cloud runner-up retry when already on 128k and cloud is allowed", async () => {
    const plan = await planThrashEscalation({
      currentHost: "forge",
      localHosts: HOSTS,
      localOnly: false,
      evaluations: [
        evalRow("local", "local", 210),
        evalRow("sub-a", "subscription", 190),
        evalRow("credits-b", "credits", 170),
      ],
      depth: { to128k: 0, beyond128k: 0 },
      stateDir,
    });
    expect(plan).toMatchObject({ kind: "retry-cloud", providerId: "credits-b" });
  });

  it("does not leak 128k leases after occupancy reads", async () => {
    const acquired = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "lease-1", stateDir });
    expect(acquired.lease).toBeTruthy();
    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases.some((lease) => lease.jobId === "lease-1")).toBe(true);
  });

  it("escalation obeys seat-config.json even when localHosts specifies seats: 3", async () => {
    fs.writeFileSync(
      path.join(stateDir, "seat-config.json"),
      JSON.stringify({
        version: 1,
        revision: 2,
        updatedAt: "2026-12-29T00:00:00.000Z",
        updatedBy: "test",
        hosts: { forge: { seats: 1 }, caroline: { seats: 2 } },
      }),
    );
    const first = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "esc-s3-1", stateDir });
    expect(first.host).toBe("forge");
    expect(first.seat).toBe(1);
    const second = await acquire128kSeat({ localHosts: HOSTS, pid: process.pid, jobId: "esc-s3-2", stateDir });
    expect(second.host).toBe("caroline");
    expect(second.seat).toBe(1);
  });
});
