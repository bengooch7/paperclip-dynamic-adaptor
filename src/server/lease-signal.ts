/**
 * Process-signal cleanup for a held local seat lease.
 *
 * Node drops default terminate behavior once a SIGTERM/SIGINT listener is
 * attached, so the handler must wait for the child to exit, then release the
 * lease, remove itself, and re-raise when no other non-internal listeners remain.
 */

export interface LeaseSignalGuard {
  attach: () => void;
  detach: () => void;
}

export interface LeaseSignalGuardOptions {
  abortActiveChildAndWait: () => Promise<void>;
  releaseLeaseSync: () => void;
  totalTimeoutMs?: number;
}

function remainingUserListeners(signal: NodeJS.Signals, self: NodeJS.SignalsListener): number {
  return process.listeners(signal).filter((listener) => listener !== self).length;
}

export function createLeaseSignalGuard(options: LeaseSignalGuardOptions): LeaseSignalGuard {
  let attached = false;
  let handling = false;
  const totalTimeoutMs =
    Number.isFinite(Number(options.totalTimeoutMs)) && Number(options.totalTimeoutMs) > 0
      ? Math.floor(Number(options.totalTimeoutMs))
      : 4_000;

  const handler: NodeJS.SignalsListener = (signal) => {
    if (handling) return;
    handling = true;
    void (async () => {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          options.abortActiveChildAndWait(),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, totalTimeoutMs);
          }),
        ]);
      } catch {
        // Child abort is best-effort; still release and re-raise.
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      try {
        options.releaseLeaseSync();
      } catch {
        // Best-effort; TTL pruning still covers a stuck lease.
      }
      detach();
      if (remainingUserListeners(signal, handler) === 0) {
        process.kill(process.pid, signal);
      }
    })();
  };

  function attach(): void {
    if (attached) return;
    attached = true;
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  }

  function detach(): void {
    if (!attached) return;
    attached = false;
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  }

  return { attach, detach };
}
