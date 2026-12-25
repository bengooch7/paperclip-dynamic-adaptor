import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withExclusiveFileLock } from "./file-lock.js";

describe("exclusive occupancy lockfile", () => {
  let dir = "";
  let lockPath = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-"));
    lockPath = path.join(dir, "occupancy.lock");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serializes overlapping critical sections in one process", async () => {
    let current = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        await withExclusiveFileLock(lockPath, async () => {
          current += 1;
          max = Math.max(max, current);
          await new Promise((resolve) => setTimeout(resolve, 15));
          current -= 1;
        });
      }),
    );
    expect(max).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("recovers a stale lock left by a dead pid", async () => {
    fs.writeFileSync(lockPath, "999999999\ndeadbeef\n");
    const value = await withExclusiveFileLock(lockPath, () => "recovered");
    expect(value).toBe("recovered");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("does not steal a live holder lock", async () => {
    fs.writeFileSync(lockPath, `${process.pid}\nlive-token\n`);
    let acquired = false;
    const pending = withExclusiveFileLock(lockPath, () => {
      acquired = true;
      return "stolen";
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(acquired).toBe(false);
    expect(fs.readFileSync(lockPath, "utf8")).toContain("live-token");
    fs.unlinkSync(lockPath);
    await expect(pending).resolves.toBe("stolen");
  });

  it("excludes concurrent processes with the same O_EXCL protocol", async () => {
    const scriptPath = path.join(dir, "hold-lock.mjs");
    const compiled = path.resolve("dist/router/file-lock.js");
    if (!fs.existsSync(compiled)) {
      throw new Error("dist/router/file-lock.js is required; run npm run build");
    }
    fs.writeFileSync(
      scriptPath,
      `
        import fs from "node:fs";
        import { withExclusiveFileLock } from ${JSON.stringify(compiled)};
        const lockPath = process.argv[2];
        const marker = process.argv[3];
        await withExclusiveFileLock(lockPath, async () => {
          fs.appendFileSync(marker, "enter " + process.pid + " " + Date.now() + "\\n");
          await new Promise((resolve) => setTimeout(resolve, 40));
          fs.appendFileSync(marker, "exit " + process.pid + " " + Date.now() + "\\n");
        });
        process.stdout.write("done\\n");
      `,
    );

    const marker = path.join(dir, "critical.log");
    const children = Array.from({ length: 6 }, () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath, lockPath, marker], { stdio: ["ignore", "pipe", "pipe"] });
        let err = "";
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(err || `child exited ${code}`));
        });
      }),
    );
    await Promise.all(children);

    const lines = fs.readFileSync(marker, "utf8").trim().split("\n");
    let depth = 0;
    let maxDepth = 0;
    for (const line of lines) {
      if (line.startsWith("enter ")) depth += 1;
      if (line.startsWith("exit ")) depth -= 1;
      maxDepth = Math.max(maxDepth, depth);
    }
    expect(maxDepth).toBe(1);
    expect(lines).toHaveLength(12);
  });
});
