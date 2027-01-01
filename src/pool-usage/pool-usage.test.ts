import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic-write.js";
import { holdExclusiveLock } from "./file-lock.js";
import { loadPoolUsageConfig, outputPathFor } from "./config.js";
import { parseXUltraBillingResponse } from "./parse-billing.js";
import { createXUltraProvider } from "./providers/x-ultra.js";
import { createRefreshLoop, nextBackoffMs } from "./refresh.js";
import { checkSeatDrift, detectSeatFlagDrift, probeLeasedSeat } from "./seat-drift.js";
import {
  billingFieldsFromFetch,
  mergeOwnedBillingFields,
  readLastGoodFromState,
} from "./state.js";
import type { PoolUsageFetchResult, PoolUsageProvider } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BILLING_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(HERE, "__fixtures__", "x-ultra-billing.redacted.json"), "utf8"),
);
const AUTH_FIXTURE = fs.readFileSync(path.join(HERE, "__fixtures__", "x-ultra-auth.redacted.json"), "utf8");

const temps: string[] = [];

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-usage-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function listen(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("x-ultra provider parse and lastGood", () => {
  it("parses a recorded redacted billing response into the reading", () => {
    const parsed = parseXUltraBillingResponse(BILLING_FIXTURE, "2026-12-31T12:00:00.000Z");
    expect(parsed).not.toBeNull();
    expect(parsed!.reading).toEqual({
      usedPercent: 42.5,
      windowStart: "2026-12-26T18:00:00.000Z",
      windowEnd: "2027-01-02T18:00:00.000Z",
      resetsAt: "2027-01-02T18:00:00.000Z",
      fetchedAt: "2026-12-31T12:00:00.000Z",
    });
    expect(parsed!.products).toEqual([
      { product: "GrokBuild", usagePercent: 30 },
      { product: "GrokBot", usagePercent: 12.5 },
    ]);
  });

  it("parity: fixture percent and period match pool-cap-switch readPoolBilling fields", () => {
    const parsed = parseXUltraBillingResponse(BILLING_FIXTURE, "2026-12-31T12:00:00.000Z");
    const config = BILLING_FIXTURE.config;
    expect(parsed!.reading.usedPercent).toBe(config.creditUsagePercent);
    expect(parsed!.reading.windowStart).toBe(config.currentPeriod.start);
    expect(parsed!.reading.windowEnd).toBe(config.currentPeriod.end);
    const fields = billingFieldsFromFetch(
      {
        ok: true,
        reading: parsed!.reading,
        lastGood: { percent: parsed!.reading.usedPercent, fetchedAt: parsed!.reading.fetchedAt },
        status: 200,
        reason: "ok",
        products: parsed!.products,
        prepaidUsd: parsed!.prepaidUsd,
        fetchedAt: parsed!.reading.fetchedAt,
      },
      { ledgers: { "x-ultra": { weekUsedUsd: 9, caps: { Ada: 1 } } } },
    );
    expect(fields.ledger.billingPercent).toBe(42.5);
    expect(fields.ledger.billingPeriodStart).toBe("2026-12-26T18:00:00.000Z");
    expect(fields.ledger.billingPeriodEnd).toBe("2027-01-02T18:00:00.000Z");
    expect(fields.ledger.billingProducts).toEqual(parsed!.products);
    expect(fields.ledger.billingOk).toBe(true);
    expect(fields.ledger.billingLastGoodPercent).toBe(42.5);
    expect(fields.ledger.billingDepleted).toBe(false);
    expect(fields.billingSource).toBe("live");
    expect(fields.ledger.billingSource).toBe("live");
    expect(fields.ledger.billingFetchedAt).toBe("2026-12-31T12:00:00.000Z");
    expect(fields.ledger.prepaidUsd).toBe(0);
  });

  it("fetches the fixture over HTTP and never returns token values", async () => {
    const dir = scratch();
    const authPath = path.join(dir, "auth.json");
    fs.writeFileSync(authPath, AUTH_FIXTURE, { mode: 0o600 });
    const { server, baseUrl } = await listen((req, res) => {
      expect(String(req.headers.authorization || "")).toBe("Bearer REDACTED_ACCESS_TOKEN");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(BILLING_FIXTURE));
    });
    try {
      const provider = createXUltraProvider({
        authPath,
        billingUrl: `${baseUrl}/v1/billing?format=credits`,
        allowTestUrls: true,
        readLastGood: () => null,
        now: () => new Date("2026-12-31T12:00:00.000Z"),
        log: () => {},
      });
      const result = await provider.fetch();
      expect(result.ok).toBe(true);
      expect(result.reading?.usedPercent).toBe(42.5);
      expect(JSON.stringify(result)).not.toContain("REDACTED_ACCESS_TOKEN");
      expect(JSON.stringify(result)).not.toContain("REDACTED_REFRESH_TOKEN");
    } finally {
      await closeServer(server);
    }
  });

  it("shadow mode skips an expired token without refreshing auth.json", async () => {
    const dir = scratch();
    const authPath = path.join(dir, "auth.json");
    const expired = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
    const token = `aaa.${expired}.bbb`;
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        credential_pool: {
          "xai-oauth": [
            {
              id: "fixture-login",
              label: "bengooch7-grok-oauth",
              access_token: token,
              refresh_token: "REDACTED_REFRESH_TOKEN",
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const before = fs.readFileSync(authPath, "utf8");
    const logs: string[] = [];
    const provider = createXUltraProvider({
      authPath,
      billingUrl: "http://127.0.0.1:9/v1/billing?format=credits",
      allowTestUrls: true,
      allowTokenRefresh: false,
      readLastGood: () => null,
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      log: (message) => logs.push(message),
    });
    const result = await provider.fetch();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("token-expired");
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
    expect(logs.some((line) => line.includes("token expired"))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("keeps lastGood on failure and backs off", async () => {
    const lastGood = { percent: 20, fetchedAt: "2026-12-31T11:50:00.000Z" };
    const dir = scratch();
    const authPath = path.join(dir, "auth.json");
    fs.writeFileSync(authPath, AUTH_FIXTURE, { mode: 0o600 });
    const { server, baseUrl } = await listen((_req, res) => {
      res.writeHead(503);
      res.end("no");
    });
    try {
      const provider = createXUltraProvider({
        authPath,
        billingUrl: `${baseUrl}/v1/billing?format=credits`,
        allowTestUrls: true,
        readLastGood: () => lastGood,
        now: () => new Date("2026-12-31T12:00:00.000Z"),
        log: () => {},
      });
      const result = await provider.fetch();
      expect(result.ok).toBe(false);
      expect(result.lastGood).toEqual(lastGood);
      expect(result.reading).toBeNull();
    } finally {
      await closeServer(server);
    }
    expect(nextBackoffMs(1)).toBe(300_000);
    expect(nextBackoffMs(2)).toBe(600_000);
    expect(nextBackoffMs(3)).toBe(1_200_000);
    expect(nextBackoffMs(4)).toBe(1_800_000);
    expect(nextBackoffMs(8)).toBe(1_800_000);
  });
});

describe("refresh loop, atomic write, and shadow switch", () => {
  function okProvider(percent: number): PoolUsageProvider {
    return {
      id: "x-ultra",
      async fetch(): Promise<PoolUsageFetchResult> {
        const fetchedAt = "2026-12-31T12:00:00.000Z";
        return {
          ok: true,
          reading: {
            usedPercent: percent,
            windowStart: "2026-12-26T18:00:00.000Z",
            windowEnd: "2027-01-02T18:00:00.000Z",
            resetsAt: "2027-01-02T18:00:00.000Z",
            fetchedAt,
          },
          lastGood: { percent, fetchedAt },
          status: 200,
          reason: "ok",
          products: [{ product: "GrokBot", usagePercent: 4 }],
          prepaidUsd: 0,
          fetchedAt,
        };
      },
    };
  }

  it("single-flight prevents overlapping refreshes", async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider: PoolUsageProvider = {
      id: "x-ultra",
      async fetch() {
        started += 1;
        await gate;
        return okProvider(10).fetch();
      },
    };
    const dir = scratch();
    const loop = createRefreshLoop({
      config: loadPoolUsageConfig(
        {},
        {
          shadow: true,
          statePath: path.join(dir, "pool-cap-state.json"),
          shadowPath: path.join(dir, "pool-cap-state.shadow.json"),
        },
      ),
      providers: [provider],
      log: () => {},
    });
    const first = loop.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await loop.tick();
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe("single-flight");
    expect(started).toBe(1);
    release();
    const done = await first;
    expect(done.skipped).toBe(false);
    expect(started).toBe(1);
  });

  it("a second loop skips while pool-cap-state.lock is held", async () => {
    const dir = scratch();
    const statePath = path.join(dir, "pool-cap-state.json");
    const lockPath = path.join(dir, "pool-cap-state.lock");
    const release = await holdExclusiveLock(lockPath, 0);
    expect(release).not.toBeNull();
    try {
      const loop = createRefreshLoop({
        config: loadPoolUsageConfig({}, { shadow: true, statePath, shadowPath: path.join(dir, "pool-cap-state.shadow.json") }),
        providers: [okProvider(10)],
        log: () => {},
      });
      const result = await loop.tick();
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe("lock-held");
      expect(fs.existsSync(path.join(dir, "pool-cap-state.shadow.json"))).toBe(false);
    } finally {
      await release?.();
    }
  });

  it("atomic write leaves no partial file", () => {
    const dir = scratch();
    const target = path.join(dir, "pool-cap-state.json");
    writeFileAtomic(target, `${JSON.stringify({ ok: true, n: 1 }, null, 2)}\n`);
    const names = fs.readdirSync(dir);
    expect(names).toEqual(["pool-cap-state.json"]);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ ok: true, n: 1 });
    writeFileAtomic(target, `${JSON.stringify({ ok: true, n: 2 }, null, 2)}\n`);
    expect(fs.readdirSync(dir)).toEqual(["pool-cap-state.json"]);
    expect(JSON.parse(fs.readFileSync(target, "utf8")).n).toBe(2);
  });

  it("shadow mode never writes the real file and logs diffs", async () => {
    const dir = scratch();
    const statePath = path.join(dir, "pool-cap-state.json");
    const shadowPath = path.join(dir, "pool-cap-state.shadow.json");
    const live = {
      at: "2026-12-31T11:00:00.000Z",
      billingLastGoodPercent: 11,
      ledgers: {
        "x-ultra": {
          billingPercent: 11,
          billingOk: true,
          weekUsedUsd: 3,
          caps: { Ada: 10 },
        },
      },
      decisions: [{ name: "Ada" }],
    };
    fs.writeFileSync(statePath, `${JSON.stringify(live, null, 2)}\n`);
    const before = fs.readFileSync(statePath, "utf8");
    const logs: string[] = [];
    const loop = createRefreshLoop({
      config: loadPoolUsageConfig({}, { shadow: true, statePath, shadowPath }),
      providers: [okProvider(42.5)],
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      log: (message) => logs.push(message),
    });
    const result = await loop.tick();
    expect(result.wrotePath).toBe(shadowPath);
    expect(fs.readFileSync(statePath, "utf8")).toBe(before);
    expect(fs.existsSync(shadowPath)).toBe(true);
    const shadow = JSON.parse(fs.readFileSync(shadowPath, "utf8"));
    expect(shadow.ledgers["x-ultra"].billingPercent).toBe(42.5);
    expect(shadow.ledgers["x-ultra"].weekUsedUsd).toBe(3);
    expect(shadow.decisions).toEqual([{ name: "Ada" }]);
    expect(result.diffs.some((diff) => diff.path === "ledgers.x-ultra.billingPercent")).toBe(true);
    expect(result.diffs.some((diff) => diff.path === "ledgers.x-ultra.billingSource")).toBe(true);
    expect(result.diffs.some((diff) => diff.path === "at" || diff.path.endsWith(".billingFetchedAt"))).toBe(false);
    expect(shadow.ledgers["x-ultra"].billingSource).toBe("live");
    expect(shadow.ledgers["x-ultra"].billingFetchedAt).toBe("2026-12-31T12:00:00.000Z");
    expect(shadow.ledgers["x-ultra"].billingPeriodStart).toBe("2026-12-26T18:00:00.000Z");
    expect(shadow.ledgers["x-ultra"].billingPeriodEnd).toBe("2027-01-02T18:00:00.000Z");
    expect(shadow.ledgers["x-ultra"].prepaidUsd).toBe(0);
    expect(logs.some((line) => line.includes("pool-usage shadow diff") && line.includes("billingPercent"))).toBe(true);
  });

  it("the switch flips the output target and preserves unrelated keys", async () => {
    const dir = scratch();
    const statePath = path.join(dir, "pool-cap-state.json");
    const shadowPath = path.join(dir, "pool-cap-state.shadow.json");
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({ ledgers: { "x-ultra": { weekUsedUsd: 7, billingPercent: 1 } }, keepMe: true }, null, 2)}\n`,
    );
    expect(outputPathFor({ shadow: true, statePath, shadowPath })).toBe(shadowPath);
    expect(outputPathFor({ shadow: false, statePath, shadowPath })).toBe(statePath);

    const shadowLoop = createRefreshLoop({
      config: loadPoolUsageConfig({}, { shadow: true, statePath, shadowPath }),
      providers: [okProvider(15)],
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      log: () => {},
    });
    await shadowLoop.tick();
    expect(JSON.parse(fs.readFileSync(statePath, "utf8")).ledgers["x-ultra"].billingPercent).toBe(1);

    const liveLoop = createRefreshLoop({
      config: loadPoolUsageConfig({}, { shadow: false, statePath, shadowPath }),
      providers: [okProvider(15)],
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      log: () => {},
    });
    const liveTick = await liveLoop.tick();
    expect(liveTick.wrotePath).toBe(statePath);
    const written = JSON.parse(fs.readFileSync(statePath, "utf8"));
    expect(written.keepMe).toBe(true);
    expect(written.ledgers["x-ultra"].weekUsedUsd).toBe(7);
    expect(written.ledgers["x-ultra"].billingPercent).toBe(15);
  });

  it("live mode leaves an unparsable state file unchanged", async () => {
    const dir = scratch();
    const statePath = path.join(dir, "pool-cap-state.json");
    const shadowPath = path.join(dir, "pool-cap-state.shadow.json");
    fs.writeFileSync(statePath, "{not json");
    const before = fs.readFileSync(statePath);
    const loop = createRefreshLoop({
      config: loadPoolUsageConfig({}, { shadow: false, statePath, shadowPath }),
      providers: [okProvider(15)],
      log: () => {},
    });
    const result = await loop.tick();
    expect(result.reason).toBe("state-unreadable");
    expect(result.wrotePath).toBeNull();
    expect(fs.readFileSync(statePath).equals(before)).toBe(true);
  });

  it("shadow mode writes nothing and logs no diffs when the live state file is unparsable", async () => {
    const dir = scratch();
    const statePath = path.join(dir, "pool-cap-state.json");
    const shadowPath = path.join(dir, "pool-cap-state.shadow.json");
    fs.writeFileSync(statePath, "{not json");
    const before = fs.readFileSync(statePath);
    const logs: string[] = [];
    const loop = createRefreshLoop({
      config: loadPoolUsageConfig({}, { shadow: true, statePath, shadowPath }),
      providers: [okProvider(15)],
      log: (message) => logs.push(message),
    });
    const result = await loop.tick();
    expect(result.reason).toBe("state-unreadable");
    expect(result.wrotePath).toBeNull();
    expect(result.diffs).toEqual([]);
    expect(fs.existsSync(shadowPath)).toBe(false);
    expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    expect(logs.some((line) => line.includes("pool-usage shadow diff"))).toBe(false);
  });

  it("read-modify-write keeps lastGood fields from the ledger, not the legacy top-level pair", () => {
    const saved = {
      billingLastGoodPercent: 99,
      billingLastGoodAt: "2026-12-01T00:00:00.000Z",
      ledgers: {
        "x-ultra": {
          billingLastGoodPercent: 18,
          billingLastGoodAt: "2026-12-31T11:40:00.000Z",
        },
      },
    };
    expect(readLastGoodFromState(saved)).toEqual({
      percent: 18,
      fetchedAt: "2026-12-31T11:40:00.000Z",
    });
    const merged = mergeOwnedBillingFields(
      saved,
      billingFieldsFromFetch(
        {
          ok: false,
          reading: null,
          lastGood: { percent: 18, fetchedAt: "2026-12-31T11:40:00.000Z" },
          status: 503,
          reason: "http-error",
          products: [],
          prepaidUsd: null,
          fetchedAt: "2026-12-31T12:00:00.000Z",
        },
        saved,
      ),
    );
    expect(merged.billingLastGoodPercent).toBe(18);
    expect((merged.ledgers as { "x-ultra": { billingPercent: number | null } })["x-ultra"].billingPercent).toBeNull();
  });

  it("moves top-level and ledger billingSource together when the fetch goes stale", () => {
    const saved = {
      billingSource: "live",
      ledgers: {
        "x-ultra": {
          billingSource: "live",
          billingLastGoodPercent: 18,
          billingLastGoodAt: "2026-12-31T11:40:00.000Z",
        },
      },
    };
    const stale = mergeOwnedBillingFields(
      saved,
      billingFieldsFromFetch(
        {
          ok: false,
          reading: null,
          lastGood: { percent: 18, fetchedAt: "2026-12-31T11:40:00.000Z" },
          status: 503,
          reason: "http-error",
          products: [],
          prepaidUsd: null,
          fetchedAt: "2026-12-31T12:00:00.000Z",
        },
        saved,
      ),
    );
    expect(stale.billingSource).toBe("stale");
    expect((stale.ledgers as { "x-ultra": { billingSource: string | null } })["x-ultra"].billingSource).toBe("stale");
    expect(stale.billingSource).toBe(
      (stale.ledgers as { "x-ultra": { billingSource: string | null } })["x-ultra"].billingSource,
    );

    const live = mergeOwnedBillingFields(
      saved,
      billingFieldsFromFetch(
        {
          ok: true,
          reading: {
            usedPercent: 19,
            windowStart: "2026-12-26T18:00:00.000Z",
            windowEnd: "2027-01-02T18:00:00.000Z",
            resetsAt: "2027-01-02T18:00:00.000Z",
            fetchedAt: "2026-12-31T12:05:00.000Z",
          },
          lastGood: { percent: 19, fetchedAt: "2026-12-31T12:05:00.000Z" },
          status: 200,
          reason: "ok",
          products: [],
          prepaidUsd: 0,
          fetchedAt: "2026-12-31T12:05:00.000Z",
        },
        saved,
      ),
    );
    expect(live.billingSource).toBe("live");
    expect((live.ledgers as { "x-ultra": { billingSource: string | null } })["x-ultra"].billingSource).toBe("live");
  });
});

describe("seat-drift check", () => {
  it("flags alwaysApprove and disableWebSearch drift", () => {
    expect(detectSeatFlagDrift({ alwaysApprove: true, disableWebSearch: true }).drifted).toBe(false);
    const drift = detectSeatFlagDrift({ alwaysApprove: false, disableWebSearch: true });
    expect(drift.drifted).toBe(true);
    expect(drift.reasons).toEqual(["alwaysApprove"]);
    const search = detectSeatFlagDrift({ alwaysApprove: true, disableWebSearch: false });
    expect(search.reasons).toEqual(["disableWebSearch"]);
  });

  it("times out cleanly and does not throw", async () => {
    const { server, baseUrl } = await listen(() => {
      // hang until the client aborts
    });
    try {
      const started = Date.now();
      const probe = await probeLeasedSeat(baseUrl, { timeoutMs: 80 });
      const elapsed = Date.now() - started;
      expect(probe.ok).toBe(false);
      expect(probe.timedOut).toBe(true);
      expect(probe.error).toBe("timeout");
      expect(elapsed).toBeLessThan(2000);
      const logs: string[] = [];
      const checked = await checkSeatDrift({
        config: { alwaysApprove: false, disableWebSearch: true },
        baseUrl,
        timeoutMs: 80,
        log: (message) => logs.push(message),
      });
      expect(checked.flags.drifted).toBe(true);
      expect(checked.probe?.timedOut).toBe(true);
      expect(logs.some((line) => line.includes("seat-drift flags="))).toBe(true);
    } finally {
      server.closeAllConnections?.();
      await closeServer(server);
    }
  });
});
