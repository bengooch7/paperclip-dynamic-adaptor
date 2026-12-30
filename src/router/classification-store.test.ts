import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  mergeSensitivity,
  readCardClassification,
  resolveJobProfile,
} from "./classification-store.js";
import type { CardClassification } from "./types.js";

function sampleRecord(overrides: Partial<CardClassification> = {}): CardClassification {
  return {
    id: "card-uuid-1",
    identifier: "TASK-101",
    contentHash: "a".repeat(64),
    fullDescriptionRead: true,
    issueUpdatedAt: "2026-12-22T18:00:00Z",
    size: "general",
    estTokens: 32000,
    workType: "ops",
    securityInfra: true,
    priority: "high",
    sensitivity: "no",
    piiCategories: [],
    turnBudget: 45,
    source: "local-llm",
    classifiedAt: "2026-12-22T18:00:00Z",
    ...overrides,
  };
}

describe("readCardClassification", () => {
  it("reads mode-0600 store by UUID or identifier and rejects group/world-readable or symlinked files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-cls-"));
    try {
      const storePath = path.join(dir, "card-classifications.json");
      const rec = sampleRecord();
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          version: 1,
          by_id: { [rec.id]: rec },
          by_identifier: { [rec.identifier]: rec.id },
        }),
        { mode: 0o600 },
      );

      expect(readCardClassification(storePath, rec.id)?.identifier).toBe("TASK-101");
      expect(readCardClassification(storePath, rec.identifier)?.id).toBe("card-uuid-1");
      expect(readCardClassification(storePath, "MISSING")).toBeNull();

      const linkPath = path.join(dir, "link.json");
      fs.symlinkSync(storePath, linkPath);
      expect(readCardClassification(linkPath, rec.id)).toBeNull();

      fs.chmodSync(storePath, 0o644);
      expect(readCardClassification(storePath, rec.id)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coerces malformed sensitivity and enum fields fail-closed to unknown/defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-cls-bad-"));
    try {
      const storePath = path.join(dir, "card-classifications.json");
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          version: 1,
          by_id: {
            "bad-1": {
              id: "bad-1",
              identifier: "TASK-999",
              contentHash: "b".repeat(64),
              size: "gigantic",
              workType: "mystery",
              priority: "urgentish",
              sensitivity: "definitely-safe",
              piiCategories: ["email", 42, ""],
              turnBudget: "oops",
              source: "local-llm",
              classifiedAt: "2026-12-22T18:00:00Z",
            },
          },
        }),
        { mode: 0o600 },
      );

      const loaded = readCardClassification(storePath, "bad-1");
      expect(loaded).not.toBeNull();
      expect(loaded?.sensitivity).toBe("unknown");
      expect(loaded?.size).toBe("general");
      expect(loaded?.workType).toBe("general");
      expect(loaded?.priority).toBe("medium");
      expect(loaded?.piiCategories).toEqual(["email"]);
      expect(loaded?.turnBudget).toBe(30);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mergeSensitivity and resolveJobProfile", () => {
  it("enforces monotonic high-water mark (yes > unknown > no)", () => {
    expect(mergeSensitivity("yes", "no")).toBe("yes");
    expect(mergeSensitivity("no", "yes")).toBe("yes");
    expect(mergeSensitivity("unknown", "no")).toBe("unknown");
    expect(mergeSensitivity("no", "no")).toBe("no");
  });

  it("computes trajectory-adjusted effectiveEstTokens and fails closed to unknown sensitivity", () => {
    const noSignal = resolveJobProfile({ id: "t-1", mode: "smart" }, null);
    expect(noSignal.sensitivity).toBe("unknown");
    expect(noSignal.baseEstTokens).toBe(32000);
    expect(noSignal.effectiveEstTokens).toBe(63000);

    const rec = sampleRecord({ size: "light", estTokens: 8000, turnBudget: 20, sensitivity: "no" });
    const merged = resolveJobProfile(
      { id: "t-2", mode: "smart", sensitivity: "yes", piiCategories: ["email"] },
      rec,
      { trajectoryFactor: 1.5, turnOverheadTokens: 500, maxTurnBudget: 60 },
    );
    expect(merged.sensitivity).toBe("yes");
    expect(merged.piiCategories).toEqual(["email"]);
    expect(merged.effectiveEstTokens).toBe(22000);
  });

  it("applies per-agent minTurnBudget and maxTurnBudget overrides and ignores invalid bounds", () => {
    // No overrides: 10 stays 10, 90 caps at global 60.
    expect(resolveJobProfile({ id: "t-base-10", mode: "smart", turnBudget: 10 }, null, { maxTurnBudget: 60 }).turnBudget).toBe(10);
    expect(resolveJobProfile({ id: "t-base-90", mode: "smart", turnBudget: 90 }, null, { maxTurnBudget: 60 }).turnBudget).toBe(60);

    // min 80 and max 80: raw 10 becomes 80.
    expect(
      resolveJobProfile(
        { id: "t-pin-80", mode: "smart", turnBudget: 10, overrides: { minTurnBudget: 80, maxTurnBudget: 80 } },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(80);

    // min 80 alone may exceed global ceiling 60.
    expect(
      resolveJobProfile(
        { id: "t-floor-only", mode: "smart", turnBudget: 10, overrides: { minTurnBudget: 80 } },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(80);

    // raw 100: max 80 -> 80, max 120 -> 100.
    expect(
      resolveJobProfile(
        { id: "t-cap-80", mode: "smart", turnBudget: 100, overrides: { maxTurnBudget: 80 } },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(80);
    expect(
      resolveJobProfile(
        { id: "t-cap-120", mode: "smart", turnBudget: 100, overrides: { maxTurnBudget: 120 } },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(100);

    // min above per-agent max is clamped to per-agent max.
    expect(
      resolveJobProfile(
        { id: "t-clamp", mode: "smart", turnBudget: 10, overrides: { minTurnBudget: 120, maxTurnBudget: 80 } },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(80);

    // Fractional values floor >= 1; invalid values are ignored without throwing.
    expect(
      resolveJobProfile(
        {
          id: "t-floor-frac",
          mode: "smart",
          turnBudget: 10,
          overrides: { minTurnBudget: 45.9 },
        },
        null,
        { maxTurnBudget: 60 },
      ).turnBudget,
    ).toBe(45);
    const bad = resolveJobProfile(
      {
        id: "t-invalid",
        mode: "smart",
        turnBudget: 90,
        overrides: {
          minTurnBudget: 0,
          maxTurnBudget: -5,
        },
      },
      null,
      { maxTurnBudget: 60 },
    );
    expect(bad.turnBudget).toBe(60);
    const nonNumeric = resolveJobProfile(
      {
        id: "t-nonnum",
        mode: "smart",
        turnBudget: 90,
        overrides: {
          minTurnBudget: Number.NaN,
          maxTurnBudget: "120" as unknown as number,
        },
      },
      null,
      { maxTurnBudget: 60 },
    );
    expect(nonNumeric.turnBudget).toBe(60);
  });
});
