import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_SUCCESS_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  blockIssueAfterRetryCap,
  detectEmptySuccess,
  markMaxTurnsExhausted,
  recordFailureAndCheckRetryCap,
  resetRetryCounters,
} from "./circuit-breaker.js";

describe("circuit-breaker", () => {
  it("detects empty_success when snapshot shows no progress", () => {
    const snap = {
      status: "in_progress",
      executionStateStatus: null,
      commentIds: ["c1"],
      documents: { plan: "1:t1" },
      interactionIds: [],
      stageStamp: "||||",
    };
    const empty = detectEmptySuccess({
      result: { exitCode: 0 },
      issueId: "issue-1",
      beforeSnapshot: snap,
      afterSnapshot: snap,
      streamCardProgress: false,
    });
    expect(empty?.errorCode).toBe(EMPTY_SUCCESS_ERROR_CODE);

    const progressed = detectEmptySuccess({
      result: { exitCode: 0 },
      issueId: "issue-1",
      beforeSnapshot: snap,
      afterSnapshot: { ...snap, commentIds: ["c1", "c2"] },
      streamCardProgress: false,
    });
    expect(progressed).toBeNull();
  });

  it("tags real Grok CLI 1.0.41 turn-cap exits with max_turns_exhausted and leaves other failures untouched", () => {
    const byStderr = markMaxTurnsExhausted<{
      exitCode: number;
      errorCode?: string | null;
      errorMessage?: string | null;
      resultJson: Record<string, unknown>;
    }>({
      exitCode: 1,
      errorMessage: "Error: max turns reached",
      resultJson: {
        stopReason: "cancelled",
        stderr: "some warning\nError: max turns reached\r\n\n",
      },
    });
    expect(byStderr.exitCode).toBe(1);
    expect(byStderr.errorCode).toBe(MAX_TURNS_ERROR_CODE);
    expect(byStderr.errorMessage).toBe("Error: max turns reached");
    expect(byStderr.resultJson.stopReason).toBe("cancelled");

    const byStdout = markMaxTurnsExhausted<{
      exitCode: number;
      errorCode?: string | null;
      resultJson: Record<string, unknown>;
    }>(
      {
        exitCode: 1,
        resultJson: { stopReason: "cancelled", stderr: "" },
      },
      {
        stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n${JSON.stringify({ type: "end", stopReason: "cancelled" })}\n`,
      },
    );
    expect(byStdout.errorCode).toBe(MAX_TURNS_ERROR_CODE);

    const tokenLimit = markMaxTurnsExhausted<{
      exitCode: number;
      errorCode?: string | null;
      resultJson: Record<string, unknown>;
    }>({
      exitCode: 1,
      resultJson: { stopReason: "cancelled", stderr: "Error: max tokens reached\n" },
    });
    expect(tokenLimit.errorCode).toBeUndefined();

    const exitZero = markMaxTurnsExhausted<{
      exitCode: number;
      errorCode?: string | null;
      resultJson: Record<string, unknown>;
    }>(
      {
        exitCode: 0,
        resultJson: { stopReason: "cancelled", stderr: "Error: max turns reached\n" },
      },
      { stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n` },
    );
    expect(exitZero.errorCode).toBeUndefined();
  });

  it("tracks retry counts in mode-0600 files, rejects symlinks, and resets on success", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-retry-"));
    try {
      const r1 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-1",
        errorCode: "loop_detected",
        maxAutomaticRetries: 2,
      });
      expect(r1).toEqual({ count: 1, tripped: false });

      const r2 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-1",
        errorCode: "loop_detected",
        maxAutomaticRetries: 2,
      });
      expect(r2).toEqual({ count: 2, tripped: true });

      const stateFile = path.join(dir, "issue-1.json");
      expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);

      // Symlinked state files are ignored by readRetryState (O_NOFOLLOW).
      const realTarget = path.join(dir, "target.json");
      fs.writeFileSync(
        realTarget,
        JSON.stringify({ "issue-sym::loop_detected": { count: 99, updatedAt: new Date().toISOString() } }),
        { mode: 0o600 },
      );
      const symPath = path.join(dir, "issue-sym.json");
      fs.symlinkSync(realTarget, symPath);
      const rSym = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-sym",
        errorCode: "loop_detected",
        maxAutomaticRetries: 2,
      });
      expect(rSym).toEqual({ count: 1, tripped: false });

      resetRetryCounters({ statePath: dir, issueId: "issue-1" });
      const r3 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-1",
        errorCode: "loop_detected",
        maxAutomaticRetries: 2,
      });
      expect(r3.count).toBe(1);

      // A .json retryStatePath inside a pre-existing shared dir must not chmod the parent dir.
      const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-shared-"));
      try {
        fs.chmodSync(sharedDir, 0o755);
        const jsonPath = path.join(sharedDir, "retries.json");
        recordFailureAndCheckRetryCap({
          statePath: jsonPath,
          issueId: "issue-shared",
          errorCode: "loop_detected",
          maxAutomaticRetries: 2,
        });
        expect(fs.statSync(sharedDir).mode & 0o777).toBe(0o755);
        expect(fs.statSync(jsonPath).mode & 0o777).toBe(0o600);
      } finally {
        fs.rmSync(sharedDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks with unblockDescriptor and posts [lead-alert], preserving in_review and pending stages", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchOk = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body });
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const blocked = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-1",
      agentId: "agent-1",
      agentName: "Worker",
      errorCode: "loop_detected",
      count: 2,
      currentStatus: "in_progress",
      fetchImpl: fetchOk,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.commentPosted).toBe(true);
    const patchCall = calls.find((c) => c.method === "PATCH");
    expect(JSON.parse(patchCall?.body ?? "{}")).toMatchObject({
      status: "blocked",
      unblockDescriptor: { owner: { agentId: "agent-1" } },
    });
    const commentCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"));
    expect(commentCall?.body).toContain("[lead-alert]");

    // Preserve in_review (skip PATCH)
    calls.length = 0;
    const inReview = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-2",
      agentId: "agent-1",
      errorCode: "loop_detected",
      count: 2,
      currentStatus: "in_review",
      fetchImpl: fetchOk,
    });
    expect(inReview.preservedInReview).toBe(true);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    // Preserve pending stage (skip PATCH)
    calls.length = 0;
    const pendingStage = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-3",
      agentId: "agent-1",
      errorCode: "loop_detected",
      count: 2,
      currentStatus: "in_progress",
      executionStateStatus: "pending",
      fetchImpl: fetchOk,
    });
    expect(pendingStage.preservedPendingStage).toBe(true);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    // Report HTTP 422 honestly
    const fetch422 = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "PATCH") {
        return { ok: false, status: 422, json: async () => ({ error: "invalid descriptor" }) };
      }
      return { ok: true, status: 201, json: async () => ({}) };
    });
    const failed = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-4",
      agentId: "agent-1",
      errorCode: "loop_detected",
      count: 2,
      currentStatus: "in_progress",
      fetchImpl: fetch422,
    });
    expect(failed.blocked).toBe(false);
    expect(failed.patchStatus).toBe(422);
    expect(failed.patchError).toContain("invalid descriptor");
  });
});
