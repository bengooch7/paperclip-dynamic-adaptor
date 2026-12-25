/**
 * Process-signal cleanup for a held local seat lease.
 *
 * Node drops default terminate behavior once a SIGTERM/SIGINT listener is
 * attached, so the handler must release the lease, abort the child, remove
 * itself, and re-raise when no other non-internal listeners remain.
 */

export interface LeaseSignalGuard {
  attach: () => void;
  detach: () => void;
}

export interface LeaseSignalGuardOptions {
  abortActiveChild: () => void;
  releaseLeaseSync: () => void;
}

function remainingUserListeners(signal: NodeJS.Signals, self: NodeJS.SignalsListener): number {
  return process.listeners(signal).filter((listener) => listener !== self).length;
}

export function createLeaseSignalGuard(options: LeaseSignalGuardOptions): LeaseSignalGuard {
  let attached = false;

  const handler: NodeJS.SignalsListener = (signal) => {
    try {
      options.abortActiveChild();
    } catch {
      // Child may already have exited.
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
