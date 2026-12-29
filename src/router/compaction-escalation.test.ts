import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_COMPACTION_WINDOW_MS,
  abortChildProcess,
  createCompactionEscalationMonitor,
  isCrossEndpointResumeError,
  resolveCompactionEscalationConfig,
  resumeFailedBeforeWork,
} from "./compaction-escalation.js";

function compactLine(at: string | number, percentage = 90): string {
  return `${JSON.stringify({ type: "auto_compact_started", percentage, timestamp: at })}\n`;
}

describe("compaction escalation monitor", () => {
  it("defaults to a 15 minute window and threshold of 2", () => {
    expect(DEFAULT_COMPACTION_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(DEFAULT_COMPACTION_THRESHOLD).toBe(2);
    expect(resolveCompactionEscalationConfig()).toMatchObject({
      windowMs: 15 * 60 * 1000,
      threshold: 2,
    });
  });

  it("reads window and threshold from env", () => {
    const cfg = resolveCompactionEscalationConfig(
      {},
      {
        PAPERCLIP_COMPACTION_WINDOW_MS: "120000",
        PAPERCLIP_COMPACTION_THRESHOLD: "3",
      },
    );
    expect(cfg.windowMs).toBe(120000);
    expect(cfg.threshold).toBe(3);
  });

  it("does not abort after a single compaction", () => {
    const monitor = createCompactionEscalationMonitor();
    expect(monitor.feed(compactLine("2026-12-25T03:00:00.000Z"))).toBeNull();
    expect(monitor.getState().windowCount).toBe(1);
  });

  it("does not abort when two compactions are more than 15 minutes apart", () => {
    const monitor = createCompactionEscalationMonitor();
    expect(monitor.feed(compactLine("2026-12-25T03:00:00.000Z"))).toBeNull();
    expect(monitor.feed(compactLine("2026-12-25T03:16:00.000Z"))).toBeNull();
    expect(monitor.getState().tripped).toBeNull();
    expect(monitor.getState().windowCount).toBe(1);
  });

  it("trips when the second compaction lands within 15 minutes", () => {
    const onTrip = vi.fn();
    const monitor = createCompactionEscalationMonitor({ onTrip });
    expect(monitor.feed(compactLine("2026-12-25T03:00:00.000Z"))).toBeNull();
    const trip = monitor.feed(compactLine("2026-12-25T03:10:00.000Z"));
    expect(trip?.compactionCount).toBe(2);
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it("keeps a byte-bounded ring of tool calls and progress", () => {
    const monitor = createCompactionEscalationMonitor({ ringBufferBytes: 256 });
    monitor.feed(`${JSON.stringify({ type: "session", sessionId: "sess-live" })}\n`);
    for (let i = 0; i < 20; i += 1) {
      monitor.feed(
        `${JSON.stringify({
          type: "tool_call",
          toolName: "bash",
          rawInput: { command: `echo progress-${i}-${"x".repeat(40)}` },
        })}\n`,
      );
      monitor.feed(`${JSON.stringify({ type: "text", data: `step ${i} ${"y".repeat(40)}` })}\n`);
    }
    const state = monitor.getState();
    expect(state.sessionId).toBe("sess-live");
    expect(state.ringBytes).toBeLessThanOrEqual(256);
    const summary = monitor.buildHandoffSummary("compaction-thrash");
    expect(summary).toContain("compaction-thrash");
    expect(summary).toContain("sess-live");
    expect(summary.length).toBeGreaterThan(20);
  });

  it("detects cross-endpoint resume failures only from resume-phase stderr and zero executed turns", () => {
    expect(isCrossEndpointResumeError("", "unknown session abc")).toBe(true);
    expect(isCrossEndpointResumeError("", "cross-endpoint resume failed")).toBe(true);
    // Prose/Handbook text in stdout tool output must NEVER trigger a false resume error.
    expect(isCrossEndpointResumeError("Handbook: failed to resume single-session fix", "")).toBe(false);
    expect(
      resumeFailedBeforeWork({
        exitCode: 1,
        stdout: "",
        stderr: "session not found",
        summary: "",
      }),
    ).toBe(true);
    // If turns already ran (tool_call / thought / usage in stdout), never misclassify as pre-work resume failure.
    expect(
      resumeFailedBeforeWork({
        exitCode: 1,
        stdout: `${JSON.stringify({ type: "session", sessionId: "s" })}\n${JSON.stringify({ type: "tool_call", toolName: "bash" })}\n`,
        stderr: "failed to resume session",
        summary: "",
      }),
    ).toBe(false);
    expect(
      resumeFailedBeforeWork({
        exitCode: 1,
        stdout: JSON.stringify({ type: "end", usage: { input_tokens: 1200, output_tokens: 50 } }),
        stderr: "session not found",
        summary: "",
      }),
    ).toBe(false);
    expect(
      resumeFailedBeforeWork({
        exitCode: 0,
        stdout: JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" }),
        stderr: "",
        summary: "done",
      }),
    ).toBe(false);
  });

  it("sends SIGTERM then SIGKILL after the grace period", async () => {
    const signals: string[] = [];
    const killFn = (_pid: number, signal: NodeJS.Signals) => {
      signals.push(signal);
    };
    let sigkillSent = false;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGKILL") sigkillSent = true;
      if (signal === 0 && sigkillSent) {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true;
    }) as typeof process.kill);
    await abortChildProcess(4242, 40, killFn);
    killSpy.mockRestore();
    expect(signals[0]).toBe("SIGTERM");
    expect(signals).toContain("SIGKILL");
  });

  it("does not signal a child that has already exited", async () => {
    const signals: string[] = [];
    await abortChildProcess(4242, 40, {
      exited: true,
      killFn: (_pid, signal) => {
        signals.push(signal);
      },
    });
    expect(signals).toEqual([]);
  });
});
