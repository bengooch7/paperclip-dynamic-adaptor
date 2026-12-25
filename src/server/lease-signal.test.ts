import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readOccupancy } from "../router/occupancy.js";

const distChild = path.resolve("dist/server/lease-signal-child.js");

function ensureBuilt(): void {
  if (!fs.existsSync(distChild)) {
    const built = spawnSync("npm", ["run", "build"], { encoding: "utf8" });
    expect(built.status).toBe(0);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("lease signal cleanup", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-signal-"));
  });

  afterEach(() => {
    const pidPath = path.join(stateDir, "detached-child.pid");
    if (fs.existsSync(pidPath)) {
      const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("waits for a SIGTERM-trapping detached child to die before releasing the lease", async () => {
    ensureBuilt();
    const parent = spawn(process.execPath, [distChild], {
      env: {
        ...process.env,
        PAPERCLIP_INFERENCE_STATE_DIR: stateDir,
        PAPERCLIP_TEST_JOB_ID: "signal-job",
        PAPERCLIP_COMPACTION_KILL_GRACE_MS: "300",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const ready = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("parent wrapper did not become ready")), 8000);
      let stdout = "";
      let stderr = "";
      parent.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("ready")) {
          clearTimeout(timer);
          resolve(stdout);
        }
      });
      parent.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      parent.on("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`parent exited before ready code=${code} signal=${signal} stderr=${stderr}`));
      });
    });
    const childPid = Number(/childPid=(\d+)/.exec(ready)?.[1] ?? "");
    expect(childPid).toBeGreaterThan(1);
    expect(ready).toContain("leases=1");
    expect(isAlive(childPid)).toBe(true);

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      parent.on("exit", (code, signal) => resolve({ code, signal }));
    });
    parent.kill("SIGTERM");

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(isAlive(childPid)).toBe(true);
    const duringGrace = await readOccupancy({ stateDir });
    expect(duringGrace.leases).toHaveLength(1);

    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("parent stayed alive after SIGTERM")), 5000);
    });
    const result = await Promise.race([exited, timeout]);
    expect(result.signal === "SIGTERM" || result.code === 143).toBe(true);
    expect(isAlive(childPid)).toBe(false);

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(0);
  });
});
