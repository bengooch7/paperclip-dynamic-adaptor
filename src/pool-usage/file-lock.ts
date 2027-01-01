import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

function lockCommand(lockPath: string, timeoutSeconds: number): [string, string[]] {
  if (process.platform === "linux" && existsSync("/usr/bin/flock")) {
    return [
      "/usr/bin/flock",
      ["-x", "-w", String(timeoutSeconds), lockPath, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"],
    ];
  }
  return [
    "/usr/bin/lockf",
    ["-k", "-s", "-t", String(timeoutSeconds), lockPath, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"],
  ];
}

/**
 * Hold an exclusive flock until release(). Null when the lock cannot be had
 * in time. Same pattern as pool-cap-switch holdAuthLock. release() waits for
 * the holder process to exit so the next tick can take the lock.
 */
export function holdExclusiveLock(
  lockPath: string,
  timeoutSeconds = 0,
): Promise<(() => Promise<void>) | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const [command, args] = lockCommand(lockPath, timeoutSeconds);
      child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    child.stdin?.on("error", () => {});
    let settled = false;
    const settle = (value: (() => Promise<void>) | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const release = () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null || child.killed) {
          done();
          return;
        }
        child.once("exit", () => done());
        child.stdin?.end();
      });
    child.stdout?.on("data", (chunk) => {
      if (String(chunk).includes("locked")) settle(release);
    });
    child.on("error", () => settle(null));
    child.on("exit", () => settle(null));
  });
}
