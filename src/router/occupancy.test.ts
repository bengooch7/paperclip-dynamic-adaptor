import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectLocalSeat } from "./local-seat.js";
import {
  ISSUE_METADATA_LOOKUP_TIMEOUT_MS,
  lookupIssueMetadata,
  sanitizeIssueTitle,
} from "./issue-metadata.js";
import { acquireSeatLease, readOccupancy } from "./occupancy.js";

const HOSTS = [{ id: "forge", seats: 1, healthy: true, contextCap: 131072 }];

function makeStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "occupancy-meta-"));
}

describe("SeatLease optional issue metadata", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = makeStateDir();
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("records identifier, title, and project name when provided", async () => {
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-meta",
      issueId: "issue-uuid-1",
      issueIdentifier: "GOO-3566",
      issueTitle: "Ship occupancy metadata",
      projectName: "CCOE Dashboard",
      stateDir,
    });
    expect(decision.ok).toBe(true);
    expect(decision.lease?.issueIdentifier).toBe("GOO-3566");
    expect(decision.lease?.issueTitle).toBe("Ship occupancy metadata");
    expect(decision.lease?.projectName).toBe("CCOE Dashboard");

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.leases[0]?.issueIdentifier).toBe("GOO-3566");
    expect(occupancy.leases[0]?.issueTitle).toBe("Ship occupancy metadata");
    expect(occupancy.leases[0]?.projectName).toBe("CCOE Dashboard");
  });

  it("keeps leases backwards-compatible when metadata is absent", async () => {
    const lease = await acquireSeatLease({
      host: "forge",
      seat: 1,
      pid: process.pid,
      jobId: "legacy-job",
      issueId: "issue-legacy",
      stateDir,
    });
    expect(lease.issueId).toBe("issue-legacy");
    expect(lease.issueIdentifier).toBeUndefined();
    expect(lease.issueTitle).toBeUndefined();
    expect(lease.projectName).toBeUndefined();

    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "occupancy.json"), "utf8")) as {
      leases: Array<Record<string, unknown>>;
    };
    expect(raw.leases[0]?.issueIdentifier).toBeUndefined();
    expect(raw.leases[0]?.issueTitle).toBeUndefined();
    expect(raw.leases[0]?.projectName).toBeUndefined();

    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.malformed).toBe(false);
    expect(occupancy.leases).toHaveLength(1);
    expect(occupancy.leases[0]?.jobId).toBe("legacy-job");
  });

  it("strips ASCII control characters from issue titles", async () => {
    expect(sanitizeIssueTitle("Hello\x00\x1f\x7f World")).toBe("Hello World");
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-ctrl",
      issueTitle: "Fix\nlogin\tbug\x07",
      stateDir,
    });
    expect(decision.lease?.issueTitle).toBe("Fixloginbug");
  });

  it("caps issue titles at 140 characters", async () => {
    const longTitle = `${"A".repeat(140)}OVERFLOW`;
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-cap",
      issueTitle: longTitle,
      stateDir,
    });
    expect(decision.lease?.issueTitle).toHaveLength(140);
    expect(decision.lease?.issueTitle).toBe("A".repeat(140));
  });

  it("reads legacy occupancy.json rows that omit the new optional fields", async () => {
    fs.writeFileSync(
      path.join(stateDir, "occupancy.json"),
      JSON.stringify({
        leases: [
          {
            host: "forge",
            seat: 1,
            pid: process.pid,
            agentId: "a",
            agentName: "Ada",
            jobId: "legacy-row",
            issueId: "issue-legacy",
            model: "m",
            startedAt: new Date().toISOString(),
            ttlSeconds: 1800,
          },
        ],
      }),
    );
    const occupancy = await readOccupancy({ stateDir });
    expect(occupancy.malformed).toBe(false);
    expect(occupancy.leases[0]?.issueId).toBe("issue-legacy");
    expect(occupancy.leases[0]?.issueTitle).toBeUndefined();
  });

  it("fail-opens a slow issue lookup and still acquires the seat", async () => {
    const started = Date.now();
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-timeout",
      issueId: "issue-slow",
      apiBaseUrl: "http://127.0.0.1:9",
      authToken: "secret-token-value",
      fetchImpl: () => new Promise(() => undefined),
      stateDir,
    });
    const elapsed = Date.now() - started;
    expect(decision.ok).toBe(true);
    expect(decision.lease?.issueId).toBe("issue-slow");
    expect(decision.lease?.issueTitle).toBeUndefined();
    expect(elapsed).toBeLessThan(ISSUE_METADATA_LOOKUP_TIMEOUT_MS + 400);
  });

  it("fills missing metadata from a successful lookup without logging secrets", async () => {
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const decision = await selectLocalSeat({
        hosts: HOSTS,
        acquire: true,
        pid: process.pid,
        jobId: "job-lookup",
        issueId: "issue-lookup",
        apiBaseUrl: "http://paperclip.test",
        authToken: "super-secret-auth-token",
        fetchImpl: async (url, init) => {
          expect(url).toBe("http://paperclip.test/api/issues/issue-lookup");
          expect(init?.headers?.Authorization).toBe("Bearer super-secret-auth-token");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              issue: { identifier: "GOO-3566", title: "Lookup title" },
              project: { name: "MDR" },
            }),
          };
        },
        stateDir,
      });
      expect(decision.lease?.issueIdentifier).toBe("GOO-3566");
      expect(decision.lease?.issueTitle).toBe("Lookup title");
      expect(decision.lease?.projectName).toBe("MDR");
      expect(logs.join("\n")).not.toMatch(/super-secret-auth-token|Authorization|Bearer /);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
  });

  it("does not look up when context metadata is already complete", async () => {
    let calls = 0;
    const metadata = await lookupIssueMetadata({
      issueId: "issue-skip",
      apiBaseUrl: "http://paperclip.test",
      authToken: "token",
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    expect(metadata).toEqual({});
    expect(calls).toBe(1);

    calls = 0;
    const decision = await selectLocalSeat({
      hosts: HOSTS,
      acquire: true,
      pid: process.pid,
      jobId: "job-complete",
      issueId: "issue-complete",
      issueIdentifier: "GULP-1",
      issueTitle: "Already present",
      projectName: "GULP",
      apiBaseUrl: "http://paperclip.test",
      authToken: "token",
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({}) };
      },
      stateDir,
    });
    expect(decision.lease?.projectName).toBe("GULP");
    expect(calls).toBe(0);
  });
});
