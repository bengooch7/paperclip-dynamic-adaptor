import { describe, expect, it, vi } from "vitest";
import { CONTEXT_THRASH_ERROR_CODE, createCompactionMonitor, isCardProgressToolCall } from "./compaction-monitor.js";

describe("compaction-monitor", () => {
  it("trips context_thrash on max compactions", () => {
    const onTrip = vi.fn();
    const monitor = createCompactionMonitor({ maxCompactions: 2, onTrip });
    expect(monitor.feed(`${JSON.stringify({ type: "auto_compact_started", percentage: 90 })}\n`)).toBeNull();
    const trip = monitor.feed(`${JSON.stringify({ type: "auto_compact_started", percentage: 92 })}\n`);
    expect(trip?.errorCode).toBe(CONTEXT_THRASH_ERROR_CODE);
    expect(trip?.reason).toBe("max_compactions");
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it("trips on low compaction yield (< 10%) and allows healthy yield (>= 10%)", () => {
    const healthy = createCompactionMonitor({ maxCompactions: 3, minCompactionFreeRatio: 0.1 });
    healthy.feed(`${JSON.stringify({ type: "usage", usage: { input_tokens: 50000 } })}\n`);
    healthy.feed(`${JSON.stringify({ type: "auto_compact_started" })}\n`);
    healthy.feed(`${JSON.stringify({ type: "auto_compact_completed" })}\n`);
    expect(healthy.feed(`${JSON.stringify({ type: "usage", usage: { input_tokens: 30000 } })}\n`)).toBeNull();

    const thrashing = createCompactionMonitor({ maxCompactions: 3, minCompactionFreeRatio: 0.1 });
    thrashing.feed(`${JSON.stringify({ type: "usage", usage: { input_tokens: 50000 } })}\n`);
    thrashing.feed(`${JSON.stringify({ type: "auto_compact_started" })}\n`);
    thrashing.feed(`${JSON.stringify({ type: "auto_compact_completed" })}\n`);
    const trip = thrashing.feed(`${JSON.stringify({ type: "usage", usage: { input_tokens: 48000 } })}\n`);
    expect(trip?.reason).toBe("low_compaction_yield");
    expect(trip?.errorCode).toBe(CONTEXT_THRASH_ERROR_CODE);
  });

  it("detects mutating card progress tool calls", () => {
    expect(
      isCardProgressToolCall({
        type: "tool_call",
        rawInput: { command: "paperclipai issue comment issue-1 --body done" },
      }),
    ).toBe(true);
    expect(
      isCardProgressToolCall({
        type: "tool_call",
        rawInput: { command: "curl -s http://127.0.0.1:3100/api/issues/issue-1" },
      }),
    ).toBe(false);
    expect(
      isCardProgressToolCall({
        type: "tool_call",
        rawInput: { command: "curl -s -X PATCH http://127.0.0.1:3100/api/issues/issue-1 -d '{}'" },
      }),
    ).toBe(true);
  });
});
