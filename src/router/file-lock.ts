import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;

interface HeldLock {
  fd: number;
  ino: number;
  token: string;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepMsSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, Math.max(1, ms));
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

function lockPayload(token: string): string {
  return `${process.pid}\n${token}\n`;
}

function parseHolderPid(raw: string): number | null {
  const first = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const pid = Number(first);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function tryExclusiveCreate(lockPath: string): HeldLock | null {
  const token = randomBytes(16).toString("hex");
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o640);
    writeSync(fd, lockPayload(token), undefined, "utf8");
    return { fd, ino: statSync(lockPath).ino, token };
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return null;
    throw err;
  }
}

function recoverStaleLockfile(lockPath: string): void {
  let raw = "";
  let ino: number | null = null;
  try {
    raw = readFileSync(lockPath, "utf8");
    ino = statSync(lockPath).ino;
  } catch {
    return;
  }

  const holderPid = parseHolderPid(raw);
  if (!raw.trim()) {
    try {
      if (Date.now() - statSync(lockPath).mtimeMs < 1000) return;
    } catch {
      return;
    }
  } else if (holderPid !== null && isPidAlive(holderPid)) {
    return;
  } else if (holderPid === null) {
    return;
  }

  const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
  try {
    renameSync(lockPath, stalePath);
  } catch {
    return;
  }

  try {
    const renamedIno = statSync(stalePath).ino;
    const renamedRaw = readFileSync(stalePath, "utf8");
    if (ino !== null && renamedIno === ino && renamedRaw === raw) {
      unlinkSync(stalePath);
      return;
    }
    try {
      renameSync(stalePath, lockPath);
    } catch {
      // another waiter already replaced the lock path
    }
  } catch {
    try {
      unlinkSync(stalePath);
    } catch {
      // ignore
    }
  }
}

function releaseHeldLock(lockPath: string, held: HeldLock): void {
  try {
    closeSync(held.fd);
  } catch {
    // ignore
  }
  try {
    const currentIno = statSync(lockPath).ino;
    const currentRaw = readFileSync(lockPath, "utf8");
    if (currentIno === held.ino && currentRaw === lockPayload(held.token)) {
      unlinkSync(lockPath);
    }
  } catch {
    // lock already recovered or replaced
  }
}

/**
 * Single cross-process lock protocol: exclusive O_EXCL create, dead-PID stale
 * recovery via inode-verified rename-before-unlink, and inode-verified release.
 */
export async function withExclusiveFileLock<T>(lockPath: string, fn: () => T | Promise<T>): Promise<T> {
  const started = Date.now();
  while (true) {
    const held = tryExclusiveCreate(lockPath);
    if (held !== null) {
      try {
        return await fn();
      } finally {
        releaseHeldLock(lockPath, held);
      }
    }
    recoverStaleLockfile(lockPath);
    if (Date.now() - started > LOCK_TIMEOUT_MS) {
      throw new Error(`timed out waiting for inference occupancy lock at ${lockPath}`);
    }
    await sleepMs(LOCK_RETRY_MS);
  }
}

/**
 * Synchronous form of the same O_EXCL lock protocol, for signal handlers that
 * cannot await. Uses the identical exclusive-create / inode-verified release path.
 */
export function withExclusiveFileLockSync<T>(lockPath: string, fn: () => T): T {
  const started = Date.now();
  while (true) {
    const held = tryExclusiveCreate(lockPath);
    if (held !== null) {
      try {
        return fn();
      } finally {
        releaseHeldLock(lockPath, held);
      }
    }
    recoverStaleLockfile(lockPath);
    if (Date.now() - started > LOCK_TIMEOUT_MS) {
      throw new Error(`timed out waiting for inference occupancy lock at ${lockPath}`);
    }
    sleepMsSync(LOCK_RETRY_MS);
  }
}
