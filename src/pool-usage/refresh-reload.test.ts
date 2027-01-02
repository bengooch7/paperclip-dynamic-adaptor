import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefreshLoopHandle } from "./refresh.js";
import type { PoolUsageFetchResult, PoolUsageProvider } from "./types.js";

const writes = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("./atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./atomic-write.js")>();
  return {
    ...actual,
    writeFileAtomic: (...args: Parameters<typeof actual.writeFileAtomic>) => {
      actual.writeFileAtomic(...args);
      writes.paths.push(args[0]);
    },
  };
});

const INTERVAL = 300_000;
const realDelay = () => new Promise<void>((resolve) => setImmediate(resolve));

let dir: string;
let loops: RefreshLoopHandle[];
let originalVitest: string | undefined;

async function settle(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await realDelay();
    if (loops.length && loops.every((loop) => !loop.isRunning()) && vi.getTimerCount() > 0) {
      return;
    }
    // Give the lock subprocess time to respond; Node's real I/O drives these callbacks.
    await new Promise<void>((resolve) => fs.stat(dir, () => resolve()));
  }
  throw new Error("refresh loops did not settle");
}

async function loadAndStart(percent: number) {
  vi.resetModules();
  const refresh = await import("./refresh.js");
  const config = await import("./config.js");
  const provider: PoolUsageProvider = {
    id: "x-ultra",
    fetch: vi.fn(async (): Promise<PoolUsageFetchResult> => {
      const fetchedAt = new Date().toISOString();
      return {
        ok: true,
        reading: {
          usedPercent: percent,
          windowStart: "2026-12-26T18:00:00.000Z",
          windowEnd: "2027-01-02T18:00:00.000Z",
          resetsAt: "2027-01-02T18:00:00.000Z",
          fetchedAt,
        },
        lastGood: null,
        status: 200,
        reason: "ok",
        products: [],
        prepaidUsd: null,
        fetchedAt,
      };
    }),
  };
  const options = {
    config: config.loadPoolUsageConfig({}, {
      shadow: true,
      statePath: path.join(dir, "pool-cap-state.json"),
      shadowPath: path.join(dir, "pool-cap-state.shadow.json"),
    }),
    providers: [provider],
    log: () => {},
  };
  const loop = refresh.startPoolUsageRefresh(options);
  if (!loop) throw new Error("refresh did not start");
  loops.push(loop);
  await settle();
  return { refresh, loop, provider, options };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-refresh-reload-"));
  loops = [];
  writes.paths = [];
  originalVitest = process.env.VITEST;
  delete process.env.VITEST;
  vi.stubEnv("POOL_USAGE_REFRESH", "1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(async () => {
  for (const loop of loops) loop.stop();
  const current = await import("./refresh.js");
  current.resetPoolUsageRefreshForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (originalVitest !== undefined) process.env.VITEST = originalVitest;
  vi.resetModules();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("pool-usage refresh across module reloads", () => {
  it("keeps one loop from the newest module after three loads", async () => {
    const first = await loadAndStart(10);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = await loadAndStart(20);
    await vi.advanceTimersByTimeAsync(60_000);
    const third = await loadAndStart(30);

    expect(first.refresh).not.toBe(second.refresh);
    expect(second.refresh).not.toBe(third.refresh);
    expect(vi.getTimerCount()).toBe(1);

    // Repeated starts inside one module keep its existing loop.
    expect(third.refresh.startPoolUsageRefresh(third.options)).toBe(third.loop);
    expect(vi.getTimerCount()).toBe(1);

    for (let cycle = 1; cycle <= 2; cycle++) {
      // Cover a full interval in smaller steps so staggered old loops are also observed.
      writes.paths = [];
      await vi.advanceTimersByTimeAsync(INTERVAL - 1000);
      expect(writes.paths).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
      expect(writes.paths).toEqual([third.options.config.shadowPath]);
      expect(vi.getTimerCount()).toBe(1);
      expect(third.provider.fetch).toHaveBeenCalledTimes(1 + cycle);
      const written = JSON.parse(fs.readFileSync(third.options.config.shadowPath, "utf8"));
      expect(written.ledgers["x-ultra"].billingPercent).toBe(30);
    }
    expect(first.provider.fetch).toHaveBeenCalledTimes(1);
    expect(second.provider.fetch).toHaveBeenCalledTimes(1);
  });


  it("does not reschedule a replaced loop that finishes an in-flight refresh", async () => {
    const first = await loadAndStart(10);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = vi.mocked(first.provider.fetch).getMockImplementation()!;
    vi.mocked(first.provider.fetch).mockImplementationOnce(async () => {
      await gate;
      return original();
    });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    await vi.waitFor(() => expect(first.provider.fetch).toHaveBeenCalledTimes(2));
    expect(first.loop.isRunning()).toBe(true);

    vi.resetModules();
    const refresh = await import("./refresh.js");
    const second = refresh.startPoolUsageRefresh({
      ...first.options,
      providers: [{ id: "x-ultra", fetch: original }],
    });
    if (!second) throw new Error("refresh did not start");
    loops.push(second);

    release();
    await settle();
    while (first.loop.isRunning() || second.isRunning()) await realDelay();
    await realDelay();
    expect(vi.getTimerCount()).toBe(1);
    first.loop.stop();
    expect(vi.getTimerCount()).toBe(1);

    writes.paths = [];
    await vi.advanceTimersByTimeAsync(INTERVAL);
    await settle();
    expect(writes.paths).toEqual([first.options.config.shadowPath]);
    expect(first.provider.fetch).toHaveBeenCalledTimes(2);
  });
});
