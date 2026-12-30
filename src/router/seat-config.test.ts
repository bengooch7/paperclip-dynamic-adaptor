import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FALLBACK_SEATS,
  MAX_SEATS,
  MIN_SEATS,
  SeatConfigConflictError,
  SeatConfigCorruptError,
  SeatConfigNotFoundError,
  SeatConfigSymlinkError,
  SeatConfigValidationError,
  readSeatConfig,
  seatCountFor,
  writeSeatConfig,
} from "./seat-config.js";
import { seatConfigPath } from "./inference-state.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("seat-config store", () => {
  it("returns missing empty config when file does not exist and logs fallback", () => {
    const dir = makeTempDir();
    const res = readSeatConfig(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.missing).toBe(true);
    expect(res.config.revision).toBe(0);
    expect(res.config.hosts).toEqual({});

    const logs: string[] = [];
    expect(seatCountFor(res, "host-a", { log: (m) => logs.push(m) })).toBe(FALLBACK_SEATS);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("seat-config-fallback");
  });

  it("writes and reads valid seat counts with mode 0640 and increments revision", async () => {
    const dir = makeTempDir();
    const created = await writeSeatConfig({
      stateDir: dir,
      hostId: "host-a",
      seats: 4,
      expectRevision: 0,
      updatedBy: "user-1",
      now: new Date("2026-12-30T15:00:00.000Z"),
    });
    expect(created).toEqual({
      version: 1,
      revision: 1,
      updatedAt: "2026-12-30T15:00:00.000Z",
      updatedBy: "user-1",
      hosts: { "host-a": { seats: 4 } },
    });
    const mode = fs.statSync(seatConfigPath(dir)).mode & 0o777;
    expect(mode).toBe(0o640);

    const updated = await writeSeatConfig({
      stateDir: dir,
      hostId: "host-b",
      seats: 5,
      expectRevision: 1,
      updatedBy: "user-2",
    });
    expect(updated.revision).toBe(2);
    expect(seatCountFor(updated, "host-a")).toBe(4);
    expect(seatCountFor(updated, "host-b")).toBe(5);

    const logs: string[] = [];
    expect(seatCountFor(updated, "unknown-host", { log: (m) => logs.push(m) })).toBe(FALLBACK_SEATS);
    expect(logs[0]).toContain("seat-config-fallback");
  });

  it("validates hostId and seats bounds (1..16) and expectRevision", async () => {
    const dir = makeTempDir();
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "Bad_Host", seats: 2, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "-bad", seats: 2, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: MIN_SEATS - 1, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: MAX_SEATS + 1, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 1.5, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 2, expectRevision: -1, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigValidationError);
  });

  it("deletes an existing host entry and throws 404 for absent host or inherited Object property names", async () => {
    const dir = makeTempDir();
    await writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 4, expectRevision: 0, updatedBy: "u" });
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-b", delete: true, expectRevision: 1, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigNotFoundError);
    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "constructor", delete: true, expectRevision: 1, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigNotFoundError);

    const after = await writeSeatConfig({
      stateDir: dir,
      hostId: "host-a",
      delete: true,
      expectRevision: 1,
      updatedBy: "u",
    });
    expect(after.revision).toBe(2);
    expect(after.hosts).toEqual({});
  });

  it("serializes concurrent writes and rejects stale revisions with 409", async () => {
    const dir = makeTempDir();
    await writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 4, expectRevision: 0, updatedBy: "u" });

    const [a, b] = await Promise.allSettled([
      writeSeatConfig({ stateDir: dir, hostId: "host-b", seats: 5, expectRevision: 1, updatedBy: "u" }),
      writeSeatConfig({ stateDir: dir, hostId: "host-c", seats: 2, expectRevision: 1, updatedBy: "u" }),
    ]);

    const fulfilled = [a, b].filter((r) => r.status === "fulfilled");
    const rejected = [a, b].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SeatConfigConflictError);

    const current = readSeatConfig(dir);
    expect(current.ok && current.config.revision).toBe(2);
  });

  it("refuses to overwrite an invalid existing file", async () => {
    const dir = makeTempDir();
    const target = seatConfigPath(dir);
    const badText = '{"version": 1, "revision": 0, "hosts": {"host-a": {"seats": 99}}}';
    fs.writeFileSync(target, badText, "utf8");

    const readRes = readSeatConfig(dir);
    expect(readRes.ok).toBe(false);
    const logs: string[] = [];
    expect(seatCountFor(readRes, "host-a", { log: (m) => logs.push(m) })).toBe(FALLBACK_SEATS);
    expect(logs[0]).toContain("seat-config-fallback");

    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 2, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigCorruptError);
    expect(fs.readFileSync(target, "utf8")).toBe(badText);
  });

  it("refuses to read or write through a symlinked target or temp file", async () => {
    const dir = makeTempDir();
    const target = seatConfigPath(dir);
    const decoys = path.join(dir, "real.json");
    fs.writeFileSync(decoys, '{"version":1,"revision":0,"updatedAt":null,"updatedBy":null,"hosts":{}}\n');
    fs.symlinkSync(decoys, target);

    const readRes = readSeatConfig(dir);
    expect(readRes.ok).toBe(false);

    await expect(
      writeSeatConfig({ stateDir: dir, hostId: "host-a", seats: 4, expectRevision: 0, updatedBy: "u" }),
    ).rejects.toBeInstanceOf(SeatConfigSymlinkError);

    const dir2 = makeTempDir();
    const symlinkTmpName = ".seat-config.tmp-symlink";
    const decoyTmp = path.join(dir2, "decoy-tmp.json");
    fs.writeFileSync(decoyTmp, "decoy", "utf8");
    fs.symlinkSync(decoyTmp, path.join(dir2, symlinkTmpName));

    await expect(
      writeSeatConfig({
        stateDir: dir2,
        hostId: "host-a",
        seats: 4,
        expectRevision: 0,
        updatedBy: "u",
        tempFileName: symlinkTmpName,
      }),
    ).rejects.toBeInstanceOf(SeatConfigSymlinkError);
    expect(fs.readFileSync(decoyTmp, "utf8")).toBe("decoy");
  });
});
