import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readOccupancy } from "../router/occupancy.js";

const distChild = path.resolve("dist/server/lease-signal-child.js");

describe("lease signal cleanup", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-signal-"));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("releases the lease and terminates with SIGTERM instead of staying alive", async () => {
    if (!fs.existsSync(distChild)) {
      const built = spawnSync("npm", ["run", "build"], { encoding: "utf8" });
      expect(built.status).toBe(0);
    }
    const child = spawn(process.execPath, [distChild], {
      env: {
        ...process.env,
        PAPERCLIP_INFERENCE_STATE_DIR: stateDir,
        PAPERCLIP_TEST_JOB_ID: "signal-job",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const ready = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child did not become ready")), 8000);
      let stdout = "";
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("ready")) {
          clearTimeout(timer);
          resolve(stdout);
        }
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`child exited before ready code=${code} signal=${signal} stderr=${stderr}`));
      });
    });
    expect(ready).toContain("ready leases=1");

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    child.kill("SIGTERM");

    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("child stayed alive after SIGTERM")), 4000);
    });
    const result = await Promise.race([exited, timeout]);
    expect(result.signal === "SIGTERM" || result.code === 143).toBe(true);

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases).toHaveLength(0);
  });
});
