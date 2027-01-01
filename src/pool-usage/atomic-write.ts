import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
}

/** Follow a state-file symlink so rename updates the persistent target. */
export function resolveWriteTarget(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    let cur = targetPath;
    for (let i = 0; i < 16; i += 1) {
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        break;
      }
      if (!st.isSymbolicLink()) break;
      const linkTarget = readlinkSync(cur);
      cur = path.resolve(path.dirname(cur), linkTarget);
    }
    return cur;
  }
}

/**
 * Write `data` via tmp + fsync + rename. A failed write unlinks the tmp file
 * so readers never observe a partial target.
 */
export function writeFileAtomic(targetPath: string, data: string, mode = 0o600): string {
  const realTarget = resolveWriteTarget(targetPath);
  const dir = path.dirname(realTarget);
  const tmpPath = path.join(
    dir,
    `.${path.basename(realTarget)}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      mode,
    );
    writeSync(fd, data, undefined, "utf8");
    fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      fd = undefined;
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // tmp may not exist
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    renameSync(tmpPath, realTarget);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Some platforms cannot fsync a directory; the file itself is already fsynced.
  }
  return realTarget;
}

export type JsonReadResult =
  | { status: "missing" }
  | { status: "unreadable" }
  | { status: "ok"; value: unknown };

/** Distinguish a missing state file from one that exists but cannot be parsed. */
export function readJsonFile(filePath: string): JsonReadResult {
  let raw: string;
  try {
    raw = readFileSync(resolveWriteTarget(filePath), "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return { status: "missing" };
    return { status: "unreadable" };
  }
  try {
    return { status: "ok", value: JSON.parse(raw) };
  } catch {
    return { status: "unreadable" };
  }
}

export function tryReadJson(filePath: string): unknown | null {
  const read = readJsonFile(filePath);
  return read.status === "ok" ? read.value : null;
}
