import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { route } from "./engine.js";
import {
  GROK_PACE_WRITE_COALESCE_MS,
  clampPaceMultiplier,
  exportGrokPaceSnapshot,
  resetGrokPaceExportState,
} from "./pace.js";
import type { RouterPolicy, Snapshot } from "./types.js";

function makePaceDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grok-pace-"));
}

describe("grok-pace.json export", () => {
  let dir = "";
  let pacePath = "";
  let previousPath: string | undefined;

  beforeEach(() => {
    previousPath = process.env.GROK_PACE_PATH;
    dir = makePaceDir();
    pacePath = path.join(dir, "grok-pace.json");
    process.env.GROK_PACE_PATH = pacePath;
    resetGrokPaceExportState();
  });

  afterEach(() => {
    if (previousPath === undefined) delete process.env.GROK_PACE_PATH;
    else process.env.GROK_PACE_PATH = previousPath;
    resetGrokPaceExportState();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("atomically writes a clamped non-secret snapshot", () => {
    const wrote = exportGrokPaceSnapshot({
      paceMultiplier: 0.77,
      reason: "on_pace",
      readAt: "2026-12-26T12:00:00.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
      nowMs: 1_000,
    });
    expect(wrote).toBe(true);
    const raw = fs.readFileSync(pacePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toEqual({
      version: 1,
      paceMultiplier: 0.77,
      reason: "on_pace",
      readAt: "2026-12-26T12:00:00.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
    });
    expect(Object.keys(parsed).sort()).toEqual(
      ["paceMultiplier", "poolSnapshotReadAt", "readAt", "reason", "version"].sort(),
    );
    expect(raw).not.toMatch(/token|secret|authorization|bearer|api[_-]?key/i);
    const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp."));
    expect(leftovers).toEqual([]);
    const mode = fs.statSync(pacePath).mode & 0o777;
    expect(mode).toBe(0o640);
  });

  it("clamps paceMultiplier into [0, 2] and rejects non-finite values", () => {
    expect(clampPaceMultiplier(3.5)).toBe(2);
    expect(clampPaceMultiplier(-4)).toBe(0);
    expect(clampPaceMultiplier(Number.NaN)).toBe(0);
    expect(clampPaceMultiplier(Number.POSITIVE_INFINITY)).toBe(0);

    exportGrokPaceSnapshot({
      paceMultiplier: 9,
      reason: "paced",
      readAt: "2026-12-26T12:00:00.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
    });
    expect(JSON.parse(fs.readFileSync(pacePath, "utf8")).paceMultiplier).toBe(2);
  });

  it("coalesces unchanged writes within 5000ms and rewrites after a change", () => {
    const first = exportGrokPaceSnapshot({
      paceMultiplier: 0.5,
      reason: "paced",
      readAt: "2026-12-26T12:00:00.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
      nowMs: 10_000,
    });
    expect(first).toBe(true);
    const firstRaw = fs.readFileSync(pacePath, "utf8");

    const skipped = exportGrokPaceSnapshot({
      paceMultiplier: 0.5,
      reason: "paced",
      readAt: "2026-12-26T12:00:01.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
      nowMs: 10_000 + GROK_PACE_WRITE_COALESCE_MS,
    });
    expect(skipped).toBe(false);
    expect(fs.readFileSync(pacePath, "utf8")).toBe(firstRaw);

    const changed = exportGrokPaceSnapshot({
      paceMultiplier: 0.9,
      reason: "paced",
      readAt: "2026-12-26T12:00:02.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
      nowMs: 10_100,
    });
    expect(changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(pacePath, "utf8")).paceMultiplier).toBe(0.9);

    const elapsed = exportGrokPaceSnapshot({
      paceMultiplier: 0.9,
      reason: "paced",
      readAt: "2026-12-26T12:00:08.000Z",
      poolSnapshotReadAt: "2026-12-26T11:58:00.000Z",
      filePath: pacePath,
      nowMs: 10_100 + GROK_PACE_WRITE_COALESCE_MS + 1,
    });
    expect(elapsed).toBe(true);
    expect(JSON.parse(fs.readFileSync(pacePath, "utf8")).readAt).toBe("2026-12-26T12:00:08.000Z");
  });

  it("honors GROK_PACE_PATH override", () => {
    const override = path.join(dir, "custom-pace.json");
    process.env.GROK_PACE_PATH = override;
    resetGrokPaceExportState();
    expect(
      exportGrokPaceSnapshot({
        paceMultiplier: 1,
        reason: "ignore-pace",
        readAt: "2026-12-26T12:00:00.000Z",
        poolSnapshotReadAt: "2026-12-26T11:59:00.000Z",
      }),
    ).toBe(true);
    expect(fs.existsSync(override)).toBe(true);
    expect(fs.existsSync(pacePath)).toBe(false);
  });

  it("never fails routing when the target directory is missing", () => {
    const missing = path.join(dir, "missing-dir", "grok-pace.json");
    expect(() =>
      exportGrokPaceSnapshot({
        paceMultiplier: 1,
        reason: "paced",
        readAt: "2026-12-26T12:00:00.000Z",
        poolSnapshotReadAt: "",
        filePath: missing,
      }),
    ).not.toThrow();
    expect(
      exportGrokPaceSnapshot({
        paceMultiplier: 1,
        reason: "paced",
        readAt: "2026-12-26T12:00:00.000Z",
        poolSnapshotReadAt: "",
        filePath: missing,
      }),
    ).toBe(false);

    const policy: RouterPolicy = {
      providers: [
        { id: "local", kind: "local" },
        { id: "sub-primary", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
      ],
      fallbackPrecedence: ["local", "sub-primary"],
      maxReadingAgeMs: 900_000,
      maxTokPerSecAgeMs: 300_000,
      minHighPriorityTokPerSec: 0,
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
      variables: [],
      effortRules: [],
    };
    const snapshot: Snapshot = {
      localHosts: [
        {
          id: "host-a",
          endpoint: "http://127.0.0.1:8080/v1",
          model: "local-15b",
          readAt: "2026-12-22T17:58:00.000Z",
          healthy: true,
          openSeats: 1,
          totalSeats: 1,
          contextCap: 65536,
        },
      ],
      subscriptions: [
        {
          id: "sub-primary",
          readAt: "2026-12-22T17:58:00.000Z",
          cycleStart: "2026-12-19T18:00:00.000Z",
          remainingPercent: 80,
          botUsedPercent: 10,
        },
      ],
      credits: [],
    };
    process.env.GROK_PACE_PATH = missing;
    resetGrokPaceExportState();
    const decision = route(
      { id: "j-pace", mode: "smart", size: "light", workType: "ops", sensitivity: "no" },
      snapshot,
      policy,
      new Date("2026-12-22T18:00:00.000Z"),
    );
    expect(decision.kind).toBe("run");
  });

  it("exports a snapshot from route() after subscription pace evaluation", () => {
    const policy: RouterPolicy = {
      providers: [{ id: "sub-primary", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 }],
      fallbackPrecedence: ["sub-primary"],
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
    };
    route(
      { id: "j-export", mode: "smart", size: "light", sensitivity: "no" },
      {
        localHosts: [],
        subscriptions: [
          {
            id: "sub-primary",
            readAt: "2026-12-22T17:58:00.000Z",
            cycleStart: "2026-12-19T18:00:00.000Z",
            remainingPercent: 80,
            botUsedPercent: 10,
          },
        ],
        credits: [],
      },
      policy,
      new Date("2026-12-22T18:00:00.000Z"),
    );
    const parsed = JSON.parse(fs.readFileSync(pacePath, "utf8")) as Record<string, unknown>;
    expect(parsed.version).toBe(1);
    expect(typeof parsed.paceMultiplier).toBe("number");
    expect(parsed.paceMultiplier).toBeGreaterThanOrEqual(0);
    expect(parsed.paceMultiplier).toBeLessThanOrEqual(2);
    expect(parsed.poolSnapshotReadAt).toBe("2026-12-22T17:58:00.000Z");
    expect(parsed.readAt).toBe("2026-12-22T18:00:00.000Z");
    expect(JSON.stringify(parsed)).not.toMatch(/token|secret|authorization|bearer/i);
  });
});
