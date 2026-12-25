/**
 * Child fixture for SIGTERM lease-cleanup regression tests.
 * Acquires a seat lease, installs the signal guard, then waits.
 */
import { acquireSeatLease, readOccupancy } from "../router/occupancy.js";
import { createLeaseSignalGuard } from "./lease-signal.js";
import { releaseSeatLeaseSync } from "../router/occupancy.js";

const stateDir = process.env.PAPERCLIP_INFERENCE_STATE_DIR ?? "";
const jobId = process.env.PAPERCLIP_TEST_JOB_ID ?? "signal-job";

if (!stateDir) {
  console.error("PAPERCLIP_INFERENCE_STATE_DIR is required");
  process.exit(2);
}

const lease = await acquireSeatLease({
  host: "forge",
  seat: 1,
  pid: process.pid,
  jobId,
  stateDir,
});

const guard = createLeaseSignalGuard({
  abortActiveChild: () => undefined,
  releaseLeaseSync: () => {
    releaseSeatLeaseSync({
      host: lease.host,
      seat: lease.seat,
      pid: lease.pid,
      jobId: lease.jobId,
      stateDir,
    });
  },
});
guard.attach();

const occupancy = await readOccupancy({ stateDir });
process.stdout.write(`ready leases=${occupancy.leases.length}\n`);
setInterval(() => undefined, 1000);
