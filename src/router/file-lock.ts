import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return false;
  }
}

function tryExclusiveCreate(lockPath: string): number | null {
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o640);
    writeSync(fd, `${process.pid}\n`, undefined, "utf8");
    return fd;
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return null;
    throw err;
  }
}

function recoverStaleLockfile(lockPath: string): void {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    const holderPid = Number(raw);
    if (!raw) {
      const ageMs = Date.now() - statSync(lockPath).mtimeMs;
      if (ageMs < 1000) return;
    }
    if (!raw || (Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid))) {
      try {
        unlinkSync(lockPath);
      } catch {
        // another waiter recovered it
      }
    }
  } catch {
    // lock vanished
  }
}

/**
 * Exclusive cross-process lockfile around occupancy read-modify-write.
 * O_EXCL create is atomic on local filesystems, so concurrent launches cannot
 * enter the critical section together. Stale locks from dead holders are recovered.
 */
export async function withExclusiveFileLock<T>(lockPath: string, fn: () => T | Promise<T>): Promise<T> {
  const started = Date.now();
  while (true) {
    const fd = tryExclusiveCreate(lockPath);
    if (fd !== null) {
      try {
        return await fn();
      } finally {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }
    }
    recoverStaleLockfile(lockPath);
    if (Date.now() - started > LOCK_TIMEOUT_MS) {
      throw new Error(`timed out waiting for inference occupancy lock at ${lockPath}`);
    }
    await sleepMs(LOCK_RETRY_MS);
  }
}
