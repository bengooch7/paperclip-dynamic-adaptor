import { describe, expect, it, vi } from "vitest";
import { LOOP_DETECTED_ERROR_CODE, createStuckDetector, normalizeCounterTokens } from "./stuck-detector.js";

function emitCall(
  detector: ReturnType<typeof createStuckDetector>,
  id: string,
  toolName: string,
  rawInput: Record<string, unknown>,
  update: { status: string; rawOutput?: Record<string, unknown> },
) {
  detector.feed(`${JSON.stringify({ type: "tool_call", toolCallId: id, toolName, rawInput })}\n`);
  return detector.feed(`${JSON.stringify({ type: "tool_call_update", toolCallId: id, ...update })}\n`);
}

describe("stuck-detector", () => {
  it("normalizes counter suffixes in identifiers", () => {
    expect(normalizeCounterTokens("probe16 item53.txt")).toBe("probe<N> item<N>.txt");
  });

  it("trips on 4 identical repeats with identical outputs", () => {
    const onTrip = vi.fn();
    const detector = createStuckDetector({ maxIdenticalRepeats: 4, onTrip });
    for (let i = 1; i <= 3; i += 1) {
      expect(
        emitCall(detector, `c${i}`, "bash", { command: "ls -la" }, {
          status: "completed",
          rawOutput: { exit_code: 0, output: "same" },
        }),
      ).toBeNull();
    }
    const trip = emitCall(detector, "c4", "bash", { command: "ls -la" }, {
      status: "completed",
      rawOutput: { exit_code: 0, output: "same" },
    });
    expect(trip?.errorCode).toBe(LOOP_DETECTED_ERROR_CODE);
    expect(trip?.reason).toBe("identical_repeats");
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it("trips on 3 consecutive identical failures even with varying stderr", () => {
    const detector = createStuckDetector({ maxConsecutiveIdenticalFailures: 3 });
    for (let i = 1; i <= 2; i += 1) {
      expect(
        emitCall(detector, `f${i}`, "bash", { command: "curl http://127.0.0.1:9999" }, {
          status: "failed",
          rawOutput: { exit_code: 7, output: `fail attempt ${i}` },
        }),
      ).toBeNull();
    }
    const trip = emitCall(detector, "f3", "bash", { command: "curl http://127.0.0.1:9999" }, {
      status: "failed",
      rawOutput: { exit_code: 7, output: "fail attempt 3" },
    });
    expect(trip?.errorCode).toBe(LOOP_DETECTED_ERROR_CODE);
    expect(trip?.reason).toBe("consecutive_identical_failures");
    expect(trip?.count).toBe(3);
  });

  it("trips on 1-step counter repeats and 2-step alternating cycles", () => {
    const counterDetector = createStuckDetector({ maxIdenticalRepeats: 4 });
    let trip = null;
    for (let i = 1; i <= 4; i += 1) {
      trip = emitCall(counterDetector, `p${i}`, "bash", { command: `cat probe${i}.txt` }, {
        status: "completed",
        rawOutput: { exit_code: 0, output: `ok probe${i}` },
      });
    }
    expect(trip?.reason).toBe("alternating_cycle");
    expect(trip?.cycleLength).toBe(1);

    const altDetector = createStuckDetector({ maxAlternatingCycleRepeats: 3 });
    let altTrip = null;
    for (let i = 1; i <= 3; i += 1) {
      altTrip = emitCall(altDetector, `a${i}`, "bash", { command: `probe${i}` }, {
        status: "completed",
        rawOutput: { exit_code: 0, output: "pending" },
      });
      altTrip = emitCall(altDetector, `b${i}`, "bash", { command: "status" }, {
        status: "completed",
        rawOutput: { exit_code: 0, output: "running" },
      });
    }
    expect(altTrip?.reason).toBe("alternating_cycle");
    expect(altTrip?.cycleLength).toBe(2);
  });

  it("buffers partial lines across feed() chunks and ignores varied calls", () => {
    const detector = createStuckDetector({ maxConsecutiveIdenticalFailures: 3 });
    const line1 = JSON.stringify({ type: "tool_call", toolCallId: "x1", toolName: "bash", rawInput: { command: "echo 1" } });
    const line2 = JSON.stringify({ type: "tool_call_update", toolCallId: "x1", status: "completed", rawOutput: { exit_code: 0, output: "1" } });
    detector.feed(line1.slice(0, 12));
    detector.feed(`${line1.slice(12)}\n${line2}`);
    detector.flush();
    expect(detector.getState().observed).toBe(1);
    expect(detector.getState().tripped).toBeNull();
  });
});
