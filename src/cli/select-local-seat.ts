import { readFileSync } from "node:fs";
import { readDrainState, isHostDrained } from "../router/drain.js";
import { readOccupancy, releaseSeatLease } from "../router/occupancy.js";
import {
  defaultHostsFromLadder,
  selectLocalSeat,
  type LocalSeatHostConfig,
  type SeatSlot,
} from "../router/local-seat.js";
import { resolveInferenceStateDir } from "../router/inference-state.js";

export interface CliIo {
  stdout: { write: (chunk: string) => void };
  stderr: { write: (chunk: string) => void };
}

function usage(): string {
  return [
    "Usage: select-local-seat [--acquire|--peek|--occupancy|--drain|--release]",
    "  --acquire              Pick the next ranked seat and write an occupancy lease (requires --pid)",
    "  --peek                 Pick the next ranked seat without leasing (default)",
    "  --occupancy            Print pruned occupancy.json leases",
    "  --drain                Print drain state (optional --host <id>)",
    "  --release              Release a lease by --job-id and/or --host + --seat",
    "  --host <id>            Host id for drain/release",
    "  --seat <n>             1-indexed seat for release",
    "  --job-id <id>          Job id recorded on the lease / decision log",
    "  --agent-id <id>        Agent id recorded on the lease",
    "  --agent-name <name>    Agent name recorded on the lease / decision log",
    "  --issue-id <id>        Optional issue id",
    "  --model <id>           Model recorded on the lease / decision log",
    "  --pid <n>              Holder pid; required for --acquire, optional for --release",
    "  --owner-pid <n>        Alias for --pid",
    "  --ttl <seconds>        Lease TTL (default 1800)",
    "  --required-tokens <n>  Skip hosts whose contextCap is below this",
    "  --hosts <json|path>    Host config array (id, seats, healthy, contextCap)",
    "  --ladder <a/1,b/1>     Override ranked ladder order",
    "  --state-dir <path>     Override PAPERCLIP_INFERENCE_STATE_DIR",
    "",
  ].join("\n");
}

function readFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) return "";
  return value;
}

function readPidFlag(argv: string[]): string | undefined {
  return readFlag(argv, "--pid") ?? readFlag(argv, "--owner-pid");
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

let ignoredCliSeatsLogged = false;

export function resetIgnoredCliSeatsLogForTests(): void {
  ignoredCliSeatsLogged = false;
}

function parseHosts(raw: string | undefined, warn?: (msg: string) => void): LocalSeatHostConfig[] | undefined {
  if (!raw) return undefined;
  const text = raw.trim().startsWith("[") || raw.trim().startsWith("{")
    ? raw
    : readFileSync(raw, "utf8");
  const parsed = JSON.parse(text) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { hosts?: unknown }).hosts)
      ? (parsed as { hosts: unknown[] }).hosts
      : null;
  if (!list) throw new Error("hosts JSON must be an array or { hosts: [...] }");
  return list
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) throw new Error("each host requires an id");
      const host: LocalSeatHostConfig = { id };
      if (row.healthy === false) host.healthy = false;
      if (row.healthy === true) host.healthy = true;
      if (row.seats !== undefined && !ignoredCliSeatsLogged) {
        ignoredCliSeatsLogged = true;
        const msg = "--hosts seats is ignored; using seat-config.json";
        if (warn) warn(msg);
        else console.warn(msg);
      }
      if (Number.isFinite(Number(row.contextCap))) host.contextCap = Number(row.contextCap);
      if (Number.isFinite(Number(row.openSeats))) host.openSeats = Number(row.openSeats);
      if (Number.isFinite(Number(row.totalSeats))) host.totalSeats = Number(row.totalSeats);
      if (typeof row.model === "string") host.model = row.model;
      return host;
    });
}

function parseLadder(raw: string | undefined): Array<string | SeatSlot> | undefined {
  if (!raw) return undefined;
  return raw.split(",").map((part) => part.trim()).filter(Boolean);
}

function writeJson(io: CliIo, value: unknown, exitCode = 0): number {
  io.stdout.write(`${JSON.stringify(value)}\n`);
  return exitCode;
}

export async function runSelectLocalSeatCli(argv: string[], io: CliIo = process): Promise<number> {
  if (hasFlag(argv, "--help") || hasFlag(argv, "-h")) {
    io.stdout.write(usage());
    return 0;
  }

  const stateDir = readFlag(argv, "--state-dir") || resolveInferenceStateDir();
  const warnings: string[] = [];
  const warn = (message: string) => {
    if (warnings.includes(message)) return;
    warnings.push(message);
    io.stderr.write(`[select-local-seat] ${message}\n`);
  };

  try {
    if (hasFlag(argv, "--occupancy")) {
      const occupancy = await readOccupancy({ stateDir, warn });
      return writeJson(io, {
        ok: !occupancy.malformed,
        leases: occupancy.leases,
        pruned: occupancy.pruned,
        warning: occupancy.warning,
        stateDir,
      }, occupancy.malformed ? 1 : 0);
    }

    if (hasFlag(argv, "--drain")) {
      const drain = readDrainState({ stateDir, warn });
      const host = readFlag(argv, "--host");
      const now = new Date();
      if (host) {
        return writeJson(io, {
          ok: !drain.malformed,
          host,
          drained: isHostDrained(host, drain, now),
          record: drain.hosts[host] ?? null,
          missing: drain.missing,
          malformed: drain.malformed,
          warning: drain.warning,
          stateDir,
        });
      }
      const hosts: Record<string, { drained: boolean; record: (typeof drain.hosts)[string] }> = {};
      for (const [id, record] of Object.entries(drain.hosts)) {
        hosts[id] = { drained: isHostDrained(id, drain, now), record };
      }
      return writeJson(io, {
        ok: !drain.malformed,
        hosts,
        missing: drain.missing,
        malformed: drain.malformed,
        warning: drain.warning,
        stateDir,
      });
    }

    if (hasFlag(argv, "--release")) {
      const host = readFlag(argv, "--host") ?? "";
      const seatRaw = readFlag(argv, "--seat");
      const seat = seatRaw === undefined ? undefined : Number(seatRaw);
      const jobId = readFlag(argv, "--job-id");
      const pidRaw = readPidFlag(argv);
      const hasHostSeat = Boolean(host) && Number.isInteger(seat) && Number(seat) >= 1;
      if (!hasHostSeat && !jobId) {
        return writeJson(io, { ok: false, error: "--release requires --job-id and/or --host and --seat" }, 2);
      }
      if (pidRaw !== undefined) {
        const pid = Number(pidRaw);
        if (!Number.isInteger(pid) || pid <= 0) {
          return writeJson(io, { ok: false, error: "--pid must be a positive integer" }, 2);
        }
      }
      const released = await releaseSeatLease({
        ...(hasHostSeat ? { host, seat } : {}),
        ...(pidRaw !== undefined ? { pid: Number(pidRaw) } : {}),
        ...(jobId ? { jobId } : {}),
        stateDir,
      });
      return writeJson(io, { ok: released, released, host: host || null, seat: hasHostSeat ? seat : null, jobId: jobId ?? null, stateDir }, released ? 0 : 1);
    }

    const acquire = hasFlag(argv, "--acquire");
    const hosts = parseHosts(readFlag(argv, "--hosts"), warn) ?? defaultHostsFromLadder(stateDir, { log: warn });
    const ttlRaw = readFlag(argv, "--ttl");
    const pidRaw = readPidFlag(argv);
    if (acquire) {
      const pid = Number(pidRaw);
      if (!pidRaw || !Number.isInteger(pid) || pid <= 0) {
        return writeJson(io, { ok: false, error: "--acquire requires --pid <holder-pid>", stateDir }, 2);
      }
    }
    const requiredRaw = readFlag(argv, "--required-tokens");
    const decision = await selectLocalSeat({
      hosts,
      ladder: parseLadder(readFlag(argv, "--ladder")),
      acquire,
      jobId: readFlag(argv, "--job-id"),
      agentId: readFlag(argv, "--agent-id"),
      agentName: readFlag(argv, "--agent-name"),
      issueId: readFlag(argv, "--issue-id"),
      model: readFlag(argv, "--model"),
      pid: pidRaw ? Number(pidRaw) : undefined,
      ttlSeconds: ttlRaw ? Number(ttlRaw) : undefined,
      requiredTokens: requiredRaw ? Number(requiredRaw) : undefined,
      stateDir,
      warn,
    });

    return writeJson(
      io,
      {
        ...decision,
        acquire,
        stateDir,
        warnings,
      },
      decision.ok ? 0 : 1,
    );
  } catch (err) {
    return writeJson(
      io,
      { ok: false, error: err instanceof Error ? err.message : String(err), stateDir },
      2,
    );
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const code = await runSelectLocalSeatCli(argv);
  process.exitCode = code;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return entry.endsWith("select-local-seat.js") || entry.endsWith("select-local-seat.ts");
})();

if (invokedDirectly) {
  void main();
}
