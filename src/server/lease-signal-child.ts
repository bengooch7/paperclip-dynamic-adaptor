/**
 * Parent wrapper fixture for SIGTERM lease-cleanup regression tests.
 * Spawns a detached child that traps SIGTERM, holds a seat lease, and waits.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { abortChildProcess } from "../router/compaction-escalation.js";
import { acquireSeatLease, readOccupancy, releaseSeatLeaseSync } from "../router/occupancy.js";
import { createLeaseSignalGuard } from "./lease-signal.js";

const stateDir = process.env.PAPERCLIP_INFERENCE_STATE_DIR ?? "";
const jobId = process.env.PAPERCLIP_TEST_JOB_ID ?? "signal-job";
const graceMs = Number(process.env.PAPERCLIP_COMPACTION_KILL_GRACE_MS ?? "250");

if (!stateDir) {
  console.error("PAPERCLIP_INFERENCE_STATE_DIR is required");
  process.exit(2);
}

const child = spawn(
  process.execPath,
  [
    "-e",
    `
      process.on("SIGTERM", () => {});
      process.stdout.write("child-ready\\n");
      setInterval(() => {}, 1000);
    `,
  ],
  { detached: true, stdio: ["ignore", "pipe", "ignore"] },
);
child.unref();

const childPid = child.pid;
if (!childPid) {
  console.error("failed to spawn detached child");
  process.exit(2);
}

await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("detached child did not become ready")), 5000);
  child.stdout?.on("data", (chunk) => {
    if (String(chunk).includes("child-ready")) {
      clearTimeout(timer);
      resolve();
    }
  });
});

fs.writeFileSync(path.join(stateDir, "detached-child.pid"), `${childPid}\n`);

const lease = await acquireSeatLease({
  host: "forge",
  seat: 1,
  pid: process.pid,
  jobId,
  stateDir,
});

const guard = createLeaseSignalGuard({
  abortActiveChildAndWait: async () => {
    await abortChildProcess(childPid, graceMs, { signalProcessGroup: true, postKillWaitMs: 750 });
  },
  releaseLeaseSync: () => {
    releaseSeatLeaseSync({
      host: lease.host,
      seat: lease.seat,
      pid: lease.pid,
      jobId: lease.jobId,
      stateDir,
    });
  },
  totalTimeoutMs: Math.max(1500, graceMs + 1000),
});
guard.attach();

const occupancy = await readOccupancy({ stateDir });
process.stdout.write(`ready childPid=${childPid} leases=${occupancy.leases.length}\n`);
setInterval(() => undefined, 1000);
