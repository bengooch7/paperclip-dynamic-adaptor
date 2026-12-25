import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;

const PYTHON_FLOCK_HOLDER = `
import fcntl, os, sys, time
path = sys.argv[1]
timeout = float(sys.argv[2])
fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o640)
deadline = time.time() + timeout
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.time() > deadline:
            sys.stderr.write("lock-timeout\\n")
            sys.exit(2)
        time.sleep(0.015)
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
sys.stdin.read()
try:
    fcntl.flock(fd, fcntl.LOCK_UN)
finally:
    os.close(fd)
`;

type FlockAttempt<T> = { held: true; value: T } | { held: false; reason: "unavailable" | "timeout" };

let pythonFlockAvailable: boolean | null = null;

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

function python3SupportsFcntl(): boolean {
  if (pythonFlockAvailable !== null) return pythonFlockAvailable;
  const probe = spawnSync("python3", ["-c", "import fcntl"], { stdio: "ignore" });
  pythonFlockAvailable = probe.status === 0;
  return pythonFlockAvailable;
}

function waitForLocked(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs + 250);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (String(chunk).includes("LOCKED")) {
        clearTimeout(timer);
        finish(true);
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    child.on("exit", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function releaseHolder(child: ChildProcess): Promise<void> {
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 1000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function withPythonFlock<T>(lockPath: string, fn: () => T | Promise<T>): Promise<FlockAttempt<T>> {
  if (!python3SupportsFcntl()) return { held: false, reason: "unavailable" };

  let child: ChildProcess;
  try {
    child = spawn("python3", ["-c", PYTHON_FLOCK_HOLDER, lockPath, String(LOCK_TIMEOUT_MS / 1000)], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    return { held: false, reason: "unavailable" };
  }

  const locked = await waitForLocked(child, LOCK_TIMEOUT_MS);
  if (!locked) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return { held: false, reason: "timeout" };
  }

  try {
    return { held: true, value: await fn() };
  } finally {
    await releaseHolder(child);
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
  let raw = "";
  let ino: number | null = null;
  try {
    raw = readFileSync(lockPath, "utf8").trim();
    ino = statSync(lockPath).ino;
  } catch {
    return;
  }

  const holderPid = Number(raw);
  if (!raw) {
    try {
      if (Date.now() - statSync(lockPath).mtimeMs < 1000) return;
    } catch {
      return;
    }
  } else if (!(Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid))) {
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
    const renamedRaw = readFileSync(stalePath, "utf8").trim();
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

async function withLockfile<T>(lockPath: string, fn: () => T | Promise<T>): Promise<T> {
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

/**
 * Hold an OS advisory flock via python3/fcntl when available. If python3 is
 * missing, fall back to an exclusive lockfile whose stale recovery renames the
 * observed inode before unlinking it.
 */
export async function withExclusiveFileLock<T>(lockPath: string, fn: () => T | Promise<T>): Promise<T> {
  const flocked = await withPythonFlock(lockPath, fn);
  if (flocked.held) return flocked.value;
  if (flocked.reason === "timeout") {
    throw new Error(`timed out waiting for inference occupancy flock at ${lockPath}`);
  }
  return withLockfile(lockPath, fn);
}
