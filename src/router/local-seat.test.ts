import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isHostDrained, readDrainState } from "./drain.js";
import {
  DEFAULT_SEAT_LADDER,
  applySeatAvailabilityToHosts,
  defaultHostsFromLadder,
  logResolvedSeatStoreOnce,
  resetSeatStoreStartupLogForTests,
  resolveSeatLadder,
  selectLocalSeat,
} from "./local-seat.js";
import { FALLBACK_SEATS } from "./seat-config.js";
import { is128kCapableSeat, TIER_128K_HOST_ORDER } from "./host-tiers.js";
import { readOccupancy, releaseSeatLease } from "./occupancy.js";
import { resetIgnoredCliSeatsLogForTests, runSelectLocalSeatCli } from "../cli/select-local-seat.js";

const HOSTS = [
  { id: "forge", seats: 3, healthy: true, contextCap: 131072 },
  { id: "bluepill", seats: 1, healthy: true, contextCap: 32768 },
  { id: "caroline", seats: 4, healthy: true, contextCap: 131072 },
  { id: "pbody", seats: 2, healthy: true, contextCap: 32768 },
  { id: "atlas", seats: 2, healthy: true, contextCap: 32768 },
  { id: "black-mesa", seats: 1, healthy: true, contextCap: 32768 },
];

function makeStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "local-seat-"));
}

function writeDrain(stateDir: string, body: unknown): void {
  const drainDir = path.join(stateDir, "drain");
  fs.mkdirSync(drainDir, { recursive: true });
  fs.writeFileSync(path.join(drainDir, "hosts.json"), typeof body === "string" ? body : JSON.stringify(body));
}

function writeSeatStore(stateDir: string, hosts: Record<string, { seats: number }>): void {
  fs.writeFileSync(
    path.join(stateDir, "seat-config.json"),
    JSON.stringify({
      version: 1,
      revision: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      updatedBy: "test",
      hosts,
    }),
    { mode: 0o640 },
  );
}

describe("ranked local seat router", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = makeStateDir();
    writeSeatStore(stateDir, {
      forge: { seats: 3 },
      bluepill: { seats: 1 },
      caroline: { seats: 4 },
      pbody: { seats: 2 },
      atlas: { seats: 2 },
      "black-mesa": { seats: 1 },
    });
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("uses the default throughput ladder order", () => {
    expect(DEFAULT_SEAT_LADDER.map((slot) => `${slot.host}/${slot.seat}`)).toEqual([
      "forge/1",
      "bluepill/1",
      "forge/2",
      "forge/3",
      "caroline/1",
      "pbody/1",
      "atlas/1",
      "caroline/2",
      "pbody/2",
      "atlas/2",
      "caroline/3",
      "caroline/4",
      "black-mesa/1",
    ]);
    expect(resolveSeatLadder(HOSTS).map((slot) => `${slot.host}/${slot.seat}`)).toEqual(
      DEFAULT_SEAT_LADDER.map((slot) => `${slot.host}/${slot.seat}`),
    );
  });

  it("falls back from occupied and unhealthy higher seats", async () => {
    const first = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-1",
      agentName: "Ada",
      stateDir,
    });
    expect(first.selectedHost).toBe("forge");
    expect(first.selectedSeat).toBe(1);

    const second = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-2",
      stateDir,
    });
    expect(`${second.selectedHost}/${second.selectedSeat}`).toBe("bluepill/1");

    const third = await selectLocalSeat({
      hosts: HOSTS.map((host) => (host.id === "forge" ? { ...host, healthy: false } : host)),
      acquire: false,
      stateDir,
    });
    expect(`${third.selectedHost}/${third.selectedSeat}`).toBe("caroline/1");
  });

  it("honors a configured ladder and extra host seats", async () => {
    const decision = await selectLocalSeat({
      hosts: [...HOSTS, { id: "node-1", seats: 1, healthy: true }],
      ladder: ["node-1/1", "forge/1"],
      acquire: false,
      stateDir,
    });
    expect(`${decision.selectedHost}/${decision.selectedSeat}`).toBe("node-1/1");
  });

  it("treats drain resumeAt rules correctly", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");

    writeDrain(stateDir, { hosts: { forge: { drained: true, resumeAt: null, reason: "maint" } } });
    expect(isHostDrained("forge", readDrainState({ stateDir, now }), now)).toBe(true);
    const drained = await selectLocalSeat({ hosts: HOSTS, now, stateDir, acquire: false });
    expect(`${drained.selectedHost}/${drained.selectedSeat}`).toBe("bluepill/1");
    expect(drained.skipped.drained).toContain("forge");

    writeDrain(stateDir, { forge: { drained: true, resumeAt: "2026-12-25T13:00:00.000Z" } });
    const future = await selectLocalSeat({ hosts: HOSTS, now, stateDir, acquire: false });
    expect(future.selectedHost).toBe("bluepill");

    writeDrain(stateDir, { hosts: { forge: { drained: true, resumeAt: "2026-12-25T11:00:00.000Z" } } });
    const expired = await selectLocalSeat({ hosts: HOSTS, now, stateDir, acquire: false });
    expect(`${expired.selectedHost}/${expired.selectedSeat}`).toBe("forge/1");

    fs.rmSync(path.join(stateDir, "drain", "hosts.json"));
    const missing = readDrainState({ stateDir, now });
    expect(missing.missing).toBe(true);
    expect(isHostDrained("forge", missing, now)).toBe(false);

    const warnings: string[] = [];
    writeDrain(stateDir, "{not-json");
    const malformed = readDrainState({ stateDir, now, warn: (message) => warnings.push(message) });
    expect(malformed.malformed).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
    expect(isHostDrained("forge", malformed, now)).toBe(true);
    const afterMalformed = await selectLocalSeat({
      hosts: HOSTS,
      now,
      stateDir,
      acquire: false,
      warn: (message) => warnings.push(message),
    });
    expect(afterMalformed.ok).toBe(false);
    expect(afterMalformed.reason).toBe("all-drained");

    writeDrain(stateDir, { hosts: { forge: { drained: true, resumeAt: "not-a-timestamp" } } });
    const badResume = readDrainState({ stateDir, now });
    expect(isHostDrained("forge", badResume, now)).toBe(true);
    const afterBadResume = await selectLocalSeat({ hosts: HOSTS, now, stateDir, acquire: false });
    expect(afterBadResume.selectedHost).toBe("bluepill");
  });

  it("treats invalid occupancy lease rows as occupancy-malformed", async () => {
    fs.writeFileSync(
      path.join(stateDir, "occupancy.json"),
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 1,
            pid: process.pid,
            agentId: "a",
            agentName: "ok",
            jobId: "good",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
          { host: "forge", seat: "nope" },
        ],
      }),
    );
    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.malformed).toBe(true);
    const decision = await selectLocalSeat({ hosts: HOSTS, acquire: true, pid: process.pid, stateDir });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe("occupancy-malformed");
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "occupancy.json"), "utf8")) as {
      leases: unknown[];
    };
    expect(raw.leases).toHaveLength(2);
  });

  it("does not chmod an existing stateDir during acquire, release, or decision-log writes", async () => {
    const customMode = 0o2750;
    fs.chmodSync(stateDir, customMode);
    const before = fs.statSync(stateDir).mode & 0o7777;
    expect(before).toBe(customMode);

    const acquired = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "mode-job",
      stateDir,
    });
    expect(acquired.ok).toBe(true);
    await releaseSeatLease({
      host: acquired.selectedHost!,
      seat: acquired.selectedSeat!,
      pid: process.pid,
      jobId: "mode-job",
      stateDir,
    });

    const after = fs.statSync(stateDir).mode & 0o7777;
    expect(after).toBe(before);
    expect(after & 0o2000).toBe(0o2000);
  });

  it("prunes stale leases by dead pid and TTL expiry", async () => {
    const occupancyFile = path.join(stateDir, "occupancy.json");
    fs.writeFileSync(
      occupancyFile,
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 1,
            pid: 999_999_999,
            agentId: "a",
            agentName: "dead",
            jobId: "dead-job",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
          {
            host: "bluepill",
            seat: 1,
            pid: process.pid,
            agentId: "a",
            agentName: "ttl",
            jobId: "ttl-job",
            model: "m",
            startedAt: "2020-01-01T00:00:00.000Z",
            ttlSeconds: 1,
          },
        ],
      }),
    );

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(0);
    expect(occupancy.pruned).toHaveLength(2);

    const next = await selectLocalSeat({ hosts: HOSTS, acquire: true, pid: process.pid, stateDir });
    expect(`${next.selectedHost}/${next.selectedSeat}`).toBe("forge/1");
  });

  it("does not double-book a seat under concurrent acquisition", async () => {
    writeSeatStore(stateDir, { forge: { seats: 1 } });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        selectLocalSeat({
          hosts: [{ id: "forge", seats: 1, healthy: true }],
          acquire: true,
          pid: process.pid,
          jobId: `job-${idx}`,
          stateDir,
        }),
      ),
    );
    const winners = results.filter((row) => row.ok);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.selectedSeat).toBe(1);

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(1);
  });

  it("serializes concurrent process acquisitions with the occupancy lock", async () => {
    writeSeatStore(stateDir, { forge: { seats: 1 } });
    if (!fs.existsSync(path.resolve("dist/router/local-seat.js"))) {
      throw new Error("dist/router/local-seat.js is required for the concurrent process test; run npm run build");
    }

    const childScript = `
      import { selectLocalSeat } from ${JSON.stringify(path.resolve("dist/router/local-seat.js"))};
      const decision = await selectLocalSeat({
        hosts: [{ id: "forge", seats: 1, healthy: true }],
        acquire: true,
        pid: process.pid,
        jobId: "child-" + process.pid,
        stateDir: process.argv[2],
      });
      process.stdout.write(JSON.stringify({ ok: decision.ok, host: decision.selectedHost, seat: decision.selectedSeat, pid: process.pid }) + "\\n");
      setInterval(() => {}, 1000);
    `;
    const scriptPath = path.join(stateDir, "child-acquire.mjs");
    fs.writeFileSync(scriptPath, childScript);

    const children = Array.from({ length: 6 }, () => {
      const child = spawn(process.execPath, [scriptPath, stateDir], { stdio: ["ignore", "pipe", "pipe"] });
      const result = new Promise<string>((resolve, reject) => {
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
          if (out.includes("\n")) resolve(out);
        });
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("exit", (code) => {
          if (!out) reject(new Error(err || `child exited ${code}`));
        });
      });
      return { child, result };
    });

    try {
      const parsed = (await Promise.all(children.map((row) => row.result))).map(
        (row) => JSON.parse(row) as { ok: boolean },
      );
      expect(parsed.filter((row) => row.ok)).toHaveLength(1);
      const occupancy = await readOccupancy({ stateDir });
      expect(occupancy.leases).toHaveLength(1);
    } finally {
      for (const row of children) {
        row.child.kill("SIGKILL");
      }
    }
  });

  it("releases a lease cleanly", async () => {
    const acquired = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "release-me",
      stateDir,
    });
    expect(acquired.lease).toBeTruthy();
    const released = await releaseSeatLease({
      host: acquired.selectedHost!,
      seat: acquired.selectedSeat!,
      pid: process.pid,
      jobId: "release-me",
      stateDir,
    });
    expect(released).toBe(true);
    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(0);
  });

  it("appends a JSONL decision log and serves CLI JSON", async () => {
    const peek = await selectLocalSeat({
      hosts: HOSTS,
      acquire: false,
      jobId: "log-job",
      agentName: "Wirt",
      model: "local-model",
      stateDir,
    });
    expect(peek.ok).toBe(true);
    const logPath = path.join(stateDir, "local-seat-decisions.jsonl");
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry.jobId).toBe("log-job");
    expect(entry.selectedHost).toBe("forge");
    expect(entry.selectedSeat).toBe(1);
    expect(entry.reason).toBe("ranked-ladder");

    let stdout = "";
    const code = await runSelectLocalSeatCli(
      ["--peek", "--state-dir", stateDir, "--hosts", JSON.stringify(HOSTS), "--job-id", "cli-job"],
      {
        stdout: { write: (chunk) => { stdout += chunk; } },
        stderr: { write: () => undefined },
      },
    );
    expect(code).toBe(0);
    const cli = JSON.parse(stdout) as { ok: boolean; selectedHost: string; selectedSeat: number };
    expect(cli.ok).toBe(true);
    expect(cli.selectedHost).toBe("forge");
    expect(cli.selectedSeat).toBe(1);
  });

  it("keeps a CLI --acquire lease after the helper exits and releases by --job-id", async () => {
    writeSeatStore(stateDir, { forge: { seats: 1 } });
    if (!fs.existsSync(path.resolve("dist/cli/select-local-seat.js"))) {
      throw new Error("dist/cli/select-local-seat.js is required for the CLI subprocess test; run npm run build");
    }

    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const holderPid = holder.pid;
    expect(holderPid).toBeGreaterThan(0);
    const cli = path.resolve("select-local-seat.mjs");
    const hosts = JSON.stringify([{ id: "forge", seats: 1, healthy: true }]);

    try {
      const missingPid = spawnSync(process.execPath, [cli, "--acquire", "--state-dir", stateDir, "--hosts", hosts], {
        encoding: "utf8",
      });
      expect(missingPid.status).toBe(2);
      expect(JSON.parse(missingPid.stdout)).toMatchObject({ ok: false });

      const acquired = spawnSync(
        process.execPath,
        [cli, "--acquire", "--owner-pid", String(holderPid), "--job-id", "cli-lease-1", "--state-dir", stateDir, "--hosts", hosts],
        { encoding: "utf8" },
      );
      expect(acquired.status).toBe(0);
      expect(JSON.parse(acquired.stdout)).toMatchObject({ ok: true, selectedHost: "forge", selectedSeat: 1 });

      const peek = spawnSync(
        process.execPath,
        [cli, "--peek", "--state-dir", stateDir, "--hosts", hosts],
        { encoding: "utf8" },
      );
      expect(JSON.parse(peek.stdout)).toMatchObject({ ok: false, selectedHost: null });

      const secondAcquire = spawnSync(
        process.execPath,
        [cli, "--acquire", "--pid", String(holderPid), "--job-id", "cli-lease-2", "--state-dir", stateDir, "--hosts", hosts],
        { encoding: "utf8" },
      );
      expect(JSON.parse(secondAcquire.stdout)).toMatchObject({ ok: false, selectedHost: null });

      const occupancy = await readOccupancy({ stateDir });
      expect(occupancy.leases).toHaveLength(1);
      expect(occupancy.leases[0]?.jobId).toBe("cli-lease-1");
      expect(occupancy.leases[0]?.pid).toBe(holderPid);

      const released = spawnSync(
        process.execPath,
        [cli, "--release", "--job-id", "cli-lease-1", "--state-dir", stateDir],
        { encoding: "utf8" },
      );
      expect(released.status).toBe(0);
      expect(JSON.parse(released.stdout)).toMatchObject({ ok: true, released: true });
      expect((await readOccupancy({ stateDir })).leases).toHaveLength(0);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("does not throw or leak a lease when the decision log path is a directory", async () => {
    fs.mkdirSync(path.join(stateDir, "local-seat-decisions.jsonl"));
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "eisdir-job",
      stateDir,
    });
    expect(decision.ok).toBe(true);
    expect(decision.lease).toBeTruthy();
    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(1);
    expect(occupancy.leases[0]?.jobId).toBe("eisdir-job");
    const released = await releaseSeatLease({
      host: decision.lease!.host,
      seat: decision.lease!.seat,
      pid: decision.lease!.pid,
      jobId: decision.lease!.jobId,
      stateDir,
    });
    expect(released).toBe(true);
    expect((await readOccupancy({ stateDir })).leases).toHaveLength(0);
  });

  it("places black-mesa last with one seat and a 32k ceiling, outside the 128k tier", () => {
    expect(DEFAULT_SEAT_LADDER.at(-1)).toEqual({ host: "black-mesa", seat: 1 });
    expect(FALLBACK_SEATS).toBe(1);
    const defaults = defaultHostsFromLadder(stateDir);
    const blackMesa = defaults.find((host) => host.id === "black-mesa");
    expect(blackMesa?.seats).toBe(1);
    expect(blackMesa?.contextCap).toBe(32768);
    expect(TIER_128K_HOST_ORDER).not.toContain("black-mesa");
    expect(is128kCapableSeat({ host: "black-mesa", contextCap: 32768 })).toBe(false);
  });

  it("skips black-mesa when drain/hosts.json marks it drained with reason game-mode", async () => {
    const now = new Date("2026-12-25T18:00:00.000Z");
    writeDrain(stateDir, {
      hosts: {
        forge: { drained: true, resumeAt: null },
        bluepill: { drained: true, resumeAt: null },
        caroline: { drained: true, resumeAt: null },
        pbody: { drained: true, resumeAt: null },
        atlas: { drained: true, resumeAt: null },
        "black-mesa": { drained: true, resumeAt: null, reason: "game-mode" },
      },
    });
    const drained = await selectLocalSeat({ hosts: HOSTS, now, stateDir, acquire: false });
    expect(drained.selectedHost).toBeNull();
    expect(drained.skipped.drained).toContain("black-mesa");
    const state = readDrainState({ stateDir, now });
    expect(state.hosts["black-mesa"]?.reason).toBe("game-mode");
    expect(isHostDrained("black-mesa", state, now)).toBe(true);
  });

  it("does not assign black-mesa a request above its 32k context ceiling", async () => {
    const now = new Date("2026-12-25T18:00:00.000Z");
    writeDrain(stateDir, {
      hosts: {
        forge: { drained: true, resumeAt: null },
        bluepill: { drained: true, resumeAt: null },
        caroline: { drained: true, resumeAt: null },
        pbody: { drained: true, resumeAt: null },
        atlas: { drained: true, resumeAt: null },
      },
    });
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      now,
      stateDir,
      acquire: false,
      requiredTokens: 65536,
    });
    expect(decision.selectedHost).toBeNull();
    expect(decision.skipped.contextCap).toContain("black-mesa");
  });


  it("rejects a 65536-token request when a dispatch probe reports black-mesa contextCap 65536, and accepts <= 32768", async () => {
    const now = new Date("2026-12-25T18:00:00.000Z");
    writeDrain(stateDir, {
      hosts: {
        forge: { drained: true, resumeAt: null },
        bluepill: { drained: true, resumeAt: null },
        caroline: { drained: true, resumeAt: null },
        pbody: { drained: true, resumeAt: null },
        atlas: { drained: true, resumeAt: null },
      },
    });
    const probeHosts = HOSTS.map((host) => ({
      ...host,
      contextCap: host.id === "black-mesa" ? 65536 : host.contextCap,
      openSeats: host.seats,
      totalSeats: host.seats,
    }));
    const drain = readDrainState({ stateDir, now });
    const tooBig = applySeatAvailabilityToHosts(probeHosts, probeHosts, [], drain, now, 65536);
    const blackMesaBig = tooBig.find((host) => host.id === "black-mesa");
    expect(blackMesaBig?.openSeats).toBe(0);

    const fits = applySeatAvailabilityToHosts(probeHosts, probeHosts, [], drain, now, 32768);
    const blackMesaFits = fits.find((host) => host.id === "black-mesa");
    expect(blackMesaFits?.openSeats).toBe(1);

    const rejected = await selectLocalSeat({
      hosts: probeHosts,
      now,
      stateDir,
      acquire: false,
      requiredTokens: 65536,
    });
    expect(rejected.selectedHost).toBeNull();
    expect(rejected.skipped.contextCap).toContain("black-mesa");

    const accepted = await selectLocalSeat({
      hosts: probeHosts,
      now,
      stateDir,
      acquire: false,
      requiredTokens: 32768,
    });
    expect(accepted.selectedHost).toBe("black-mesa");
    expect(accepted.selectedSeat).toBe(1);
  });

  it("enforces stored 2 with 3 probed slots and stored 4 with 3 probed slots without falling back to totalSeats", async () => {
    const now = new Date("2026-12-29T12:00:00.000Z");
    const drain = readDrainState({ stateDir, now });

    // Stored 2 with 3 probed open slots: never leases seat 3.
    writeSeatStore(stateDir, { forge: { seats: 2 } });
    const probedThree = [{ id: "forge", healthy: true, openSeats: 3, totalSeats: 3, contextCap: 131072, seats: 3 }];
    const availTwo = applySeatAvailabilityToHosts(probedThree, probedThree, [], drain, now, 32768, { stateDir });
    expect(availTwo[0]?.openSeats).toBe(2);

    const a1 = await selectLocalSeat({ hosts: probedThree, acquire: true, pid: process.pid, jobId: "s3-2-a", stateDir });
    const a2 = await selectLocalSeat({ hosts: probedThree, acquire: true, pid: process.pid, jobId: "s3-2-b", stateDir });
    const a3 = await selectLocalSeat({ hosts: probedThree, acquire: true, pid: process.pid, jobId: "s3-2-c", stateDir });
    expect([a1.selectedSeat, a2.selectedSeat, a3.ok]).toEqual([1, 2, false]);

    // Stored 4 with 3 probed slots: capped at 3 probed slots.
    const cleanDir = makeStateDir();
    try {
      writeSeatStore(cleanDir, { caroline: { seats: 4 } });
      const cleanDrain = readDrainState({ stateDir: cleanDir, now });
      const probedCar = [{ id: "caroline", healthy: true, openSeats: 3, totalSeats: 3, contextCap: 131072 }];
      const availCar = applySeatAvailabilityToHosts(probedCar, probedCar, [], cleanDrain, now, 32768, { stateDir: cleanDir });
      expect(availCar[0]?.openSeats).toBe(3);

      const c1 = await selectLocalSeat({ hosts: probedCar, acquire: true, pid: process.pid, jobId: "c1", stateDir: cleanDir });
      const c2 = await selectLocalSeat({ hosts: probedCar, acquire: true, pid: process.pid, jobId: "c2", stateDir: cleanDir });
      const c3 = await selectLocalSeat({ hosts: probedCar, acquire: true, pid: process.pid, jobId: "c3", stateDir: cleanDir });
      const c4 = await selectLocalSeat({ hosts: probedCar, acquire: true, pid: process.pid, jobId: "c4", stateDir: cleanDir });
      expect([c1.selectedSeat, c2.selectedSeat, c3.selectedSeat, c4.ok]).toEqual([1, 2, 3, false]);
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  });

  it("applies store edits on the next decision without restart and lets running leases above a lowered count finish", async () => {
    writeSeatStore(stateDir, { forge: { seats: 3 } });
    const r1 = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "f1", stateDir });
    const r2 = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "f2", stateDir });
    const r3 = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "f3", stateDir });
    expect([r1.selectedSeat, r2.selectedSeat, r3.selectedSeat]).toEqual([1, 2, 3]);

    // Drop stored count to 2 while forge/3 lease is still running.
    writeSeatStore(stateDir, { forge: { seats: 2 } });
    expect((await readOccupancy({ stateDir })).leases).toHaveLength(3);

    // Live leases still number 3, so the host is full even though seats 1-3 remain leased.
    const overCapacity = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      acquire: true,
      pid: process.pid,
      jobId: "f-over",
      stateDir,
    });
    expect(overCapacity.ok).toBe(false);
    expect(overCapacity.reason).toBe("no-seat");
    expect((await readOccupancy({ stateDir })).leases).toHaveLength(3);

    // Releasing forge/2 leaves leases on 1 and 3: still at the lowered count of 2.
    await releaseSeatLease({ host: "forge", seat: 2, pid: process.pid, jobId: "f2", stateDir });
    const onlySeat3 = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      ladder: ["forge/3"],
      acquire: false,
      stateDir,
    });
    expect(onlySeat3.ok).toBe(false);

    const stillFull = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "f2b", stateDir });
    expect(stillFull.ok).toBe(false);
    expect((await readOccupancy({ stateDir })).leases.map((lease) => lease.seat).sort()).toEqual([1, 3]);

    // After the out-of-range lease drains, one live lease remains and seat 2 is leasable.
    await releaseSeatLease({ host: "forge", seat: 3, pid: process.pid, jobId: "f3", stateDir });
    const reacquired = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "f2b", stateDir });
    expect(reacquired.selectedSeat).toBe(2);

    // Raise without restart -> seat 3 becomes available immediately.
    writeSeatStore(stateDir, { forge: { seats: 4 } });
    const raised = await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: false, stateDir });
    expect(raised.selectedSeat).toBe(3);
  });

  it("does not lease a 2-seat host that already holds live leases on seats 2 and 3", async () => {
    writeSeatStore(stateDir, { forge: { seats: 2 }, bluepill: { seats: 1 } });
    fs.writeFileSync(
      path.join(stateDir, "occupancy.json"),
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 2,
            pid: process.pid,
            agentId: "a",
            agentName: "held-2",
            jobId: "held-2",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
          {
            host: "forge",
            seat: 3,
            pid: process.pid,
            agentId: "a",
            agentName: "held-3",
            jobId: "held-3",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
        ],
      }),
    );

    const blocked = await selectLocalSeat({
      hosts: [
        { id: "forge", healthy: true },
        { id: "bluepill", healthy: true },
      ],
      acquire: true,
      pid: process.pid,
      jobId: "after-reduce",
      stateDir,
    });
    expect(`${blocked.selectedHost}/${blocked.selectedSeat}`).toBe("bluepill/1");
    expect(blocked.skipped.occupied).toContain("forge/1");
    expect(blocked.steps.some((step) => step.target === "forge/1" && step.result === "skip" && step.reason === "occupied")).toBe(true);

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases.filter((lease) => lease.host === "forge")).toHaveLength(2);
    expect(occupancy.leases.some((lease) => lease.host === "forge" && lease.seat === 1)).toBe(false);

    const logPath = path.join(stateDir, "local-seat-decisions.jsonl");
    const lastLog = JSON.parse(fs.readFileSync(logPath, "utf8").trim().split("\n").at(-1)!) as {
      skipped: { occupied: string[] };
      selectedHost: string;
    };
    expect(lastLog.selectedHost).toBe("bluepill");
    expect(lastLog.skipped.occupied).toContain("forge/1");

    const now = new Date();
    const drain = readDrainState({ stateDir, now });
    const probed = [
      { id: "forge", healthy: true, openSeats: 1, totalSeats: 3, contextCap: 131072 },
      { id: "bluepill", healthy: true, openSeats: 1, totalSeats: 1, contextCap: 32768 },
    ];
    const availability = applySeatAvailabilityToHosts(probed, probed, occupancy.leases, drain, now, undefined, { stateDir });
    expect(availability.find((host) => host.id === "forge")?.openSeats).toBe(0);
  });

  it("leases seat 1 on a 2-seat host after one of the seats 2 and 3 leases drains", async () => {
    writeSeatStore(stateDir, { forge: { seats: 2 } });
    fs.writeFileSync(
      path.join(stateDir, "occupancy.json"),
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 2,
            pid: process.pid,
            agentId: "a",
            agentName: "held-2",
            jobId: "held-2",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
          {
            host: "forge",
            seat: 3,
            pid: process.pid,
            agentId: "a",
            agentName: "held-3",
            jobId: "held-3",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
        ],
      }),
    );

    await releaseSeatLease({ host: "forge", seat: 3, pid: process.pid, jobId: "held-3", stateDir });
    const leased = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      acquire: true,
      pid: process.pid,
      jobId: "after-drain",
      stateDir,
    });
    expect(leased.ok).toBe(true);
    expect(leased.selectedHost).toBe("forge");
    expect(leased.selectedSeat).toBe(1);

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases.map((lease) => lease.seat).sort()).toEqual([1, 2]);
  });

  it("still hands out the remaining seat on a normal 2-seat host with one lease", async () => {
    writeSeatStore(stateDir, { forge: { seats: 2 } });
    const first = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      acquire: true,
      pid: process.pid,
      jobId: "normal-1",
      stateDir,
    });
    expect(first.selectedSeat).toBe(1);

    const second = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      acquire: true,
      pid: process.pid,
      jobId: "normal-2",
      stateDir,
    });
    expect(second.ok).toBe(true);
    expect(second.selectedHost).toBe("forge");
    expect(second.selectedSeat).toBe(2);

    const third = await selectLocalSeat({
      hosts: [{ id: "forge", healthy: true }],
      acquire: true,
      pid: process.pid,
      jobId: "normal-3",
      stateDir,
    });
    expect(third.ok).toBe(false);
  });

  it("handles missing/invalid store and missing ladder hosts with FALLBACK_SEATS=1 and seat-config-fallback logging", async () => {
    const emptyDir = makeStateDir();
    try {
      const warnings: string[] = [];
      const hosts = defaultHostsFromLadder(emptyDir, { log: (m) => warnings.push(m) });
      expect(hosts.map((h) => h.id)).toEqual(["forge", "bluepill", "caroline", "pbody", "atlas", "black-mesa"]);
      expect(hosts.every((h) => h.seats === 1)).toBe(true);
      expect(warnings.some((w) => w.includes("seat-config-fallback host=forge reason=missing_file"))).toBe(true);

      // Malformed file falls back to 1 and logs invalid_config.
      fs.writeFileSync(path.join(emptyDir, "seat-config.json"), "{bad json");
      const badWarnings: string[] = [];
      const pick = await selectLocalSeat({
        hosts: [{ id: "forge", seats: 5, healthy: true }],
        acquire: false,
        stateDir: emptyDir,
        warn: (m) => badWarnings.push(m),
      });
      expect(pick.selectedSeat).toBe(1);
      expect(badWarnings.some((w) => w.includes("seat-config-fallback host=forge reason=invalid_config"))).toBe(true);

      // Store listing only forge leaves remaining ladder hosts present at 1 seat each.
      writeSeatStore(emptyDir, { forge: { seats: 2 } });
      const partialWarnings: string[] = [];
      const partialHosts = defaultHostsFromLadder(emptyDir, { log: (m) => partialWarnings.push(m) });
      expect(partialHosts.find((h) => h.id === "forge")?.seats).toBe(2);
      expect(partialHosts.find((h) => h.id === "caroline")?.seats).toBe(1);
      expect(partialWarnings.some((w) => w.includes("seat-config-fallback host=caroline reason=host_not_set"))).toBe(true);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("ignores CLI --hosts seats and logs resolved store path once", async () => {
    writeSeatStore(stateDir, { forge: { seats: 2 } });
    resetIgnoredCliSeatsLogForTests();
    resetSeatStoreStartupLogForTests();
    const startupLogs: string[] = [];
    const logged = logResolvedSeatStoreOnce(stateDir, (m) => startupLogs.push(m));
    logResolvedSeatStoreOnce(stateDir, (m) => startupLogs.push(m));
    expect(logged).toBe(path.resolve(stateDir, "seat-config.json"));
    expect(startupLogs).toEqual([`seat-config-store path=${path.resolve(stateDir, "seat-config.json")}`]);

    const cliWarnings: string[] = [];
    await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "s1", stateDir });
    await selectLocalSeat({ hosts: [{ id: "forge", healthy: true }], acquire: true, pid: process.pid, jobId: "s2", stateDir });

    let stdout = "";
    let stderr = "";
    const code = await runSelectLocalSeatCli(
      ["--peek", "--state-dir", stateDir, "--hosts", JSON.stringify([{ id: "forge", seats: 5, healthy: true }])],
      {
        stdout: { write: (c) => { stdout += c; } },
        stderr: { write: (c) => { stderr += c; } },
      },
    );
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, selectedHost: null });
    expect(stderr).toContain("--hosts seats is ignored");
    void cliWarnings;
  });

});
