import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETRY_STATE_PATH,
  EMPTY_SUCCESS_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  blockIssueAfterRetryCap,
  clearIssueLatch,
  detectEmptySuccess,
  evaluateIssueBreakerFromRuns,
  isIssueLatched,
  latchIssueCircuitBreaker,
  markContextOverflow,
  markMaxTurnsExhausted,
  recordFailureAndCheckRetryCap,
  resetRetryCounters,
} from "./circuit-breaker.js";
import { parseGuardrailsConfig } from "./index.js";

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

    const blockedOnCard = detectEmptySuccess({
      result: { exitCode: 0 },
      issueId: "issue-1",
      beforeSnapshot: { ...snap, status: "blocked" },
      afterSnapshot: { ...snap, status: "blocked" },
      streamCardProgress: false,
    });
    expect(blockedOnCard).toBeNull();

    const committed = detectEmptySuccess({
      result: { exitCode: 0 },
      issueId: "issue-1",
      beforeSnapshot: snap,
      afterSnapshot: snap,
      streamCardProgress: false,
      landedCommit: true,
    });
    expect(committed).toBeNull();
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

  it("blocks with unblockDescriptor only when a real blocker exists, and latches locally without blocking otherwise", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchOk = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body });
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-block-latch-"));
    try {
      const noBlocker = await blockIssueAfterRetryCap({
        apiBaseUrl: "http://127.0.0.1:3100",
        authToken: "test-token",
        issueId: "issue-no-blocker",
        agentId: "agent-1",
        agentName: "Worker",
        errorCode: "loop_detected",
        count: 2,
        currentStatus: "in_progress",
        statePath: dir,
        fetchImpl: fetchOk,
      });
      expect(noBlocker.noBlockerCard).toBe(true);
      expect(noBlocker.latched).toBe(true);
      expect(noBlocker.commentPosted).toBe(true);
      // GOO-4457: a trip with no blocker card must still set the server breaker hold,
      // otherwise Paperclip keeps dispatching wakes that exit before spawn.
      const holdPatch = calls.find((c) => c.method === "PATCH");
      expect(holdPatch, "trip without a blocker card must PATCH breakerTrip").toBeTruthy();
      expect(JSON.parse(holdPatch?.body ?? "{}")).toEqual({
        status: "blocked",
        breakerTrip: { errorCode: "loop_detected", count: 2 },
      });
      expect(noBlocker.blocked).toBe(true);
      expect(noBlocker.breakerHold).toBe(true);
      const holdComment = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"));
      expect(holdComment?.body).toContain("circuit-breaker hold");
      expect(holdComment?.body).not.toContain("post a comment on this card");
      expect(isIssueLatched({ statePath: dir, issueId: "issue-no-blocker" })?.latched).toBe(true);

      calls.length = 0;
      const blocked = await blockIssueAfterRetryCap({
        apiBaseUrl: "http://127.0.0.1:3100",
        authToken: "test-token",
        issueId: "issue-1",
        agentId: "agent-1",
        agentName: "Worker",
        errorCode: "loop_detected",
        count: 2,
        currentStatus: "in_progress",
        hasRealBlocker: true,
        statePath: dir,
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

      calls.length = 0;
      const inReview = await blockIssueAfterRetryCap({
        apiBaseUrl: "http://127.0.0.1:3100",
        authToken: "test-token",
        issueId: "issue-2",
        agentId: "agent-1",
        errorCode: "loop_detected",
        count: 2,
        currentStatus: "in_review",
        hasRealBlocker: true,
        fetchImpl: fetchOk,
      });
      expect(inReview.preservedInReview).toBe(true);
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);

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
        hasRealBlocker: true,
        fetchImpl: fetchOk,
      });
      expect(pendingStage.preservedPendingStage).toBe(true);
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);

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
        hasRealBlocker: true,
        fetchImpl: fetch422,
      });
      expect(failed.blocked).toBe(false);
      expect(failed.patchStatus).toBe(422);
      expect(failed.patchError).toContain("invalid descriptor");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks counts per (issue, agent) across error codes, enforces a card ceiling, and requires board session release for latches", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-agent-ceiling-"));
    try {
      const a1 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-x",
        agentId: "agent-enoch",
        errorCode: "context_thrash",
        maxAutomaticRetries: 2,
        maxCardAutomaticRetries: 4,
      });
      expect(a1).toMatchObject({ count: 1, agentCount: 1, cardCount: 1, tripped: false, cardTripped: false });

      const a2 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-x",
        agentId: "agent-enoch",
        errorCode: "max_turns_exhausted",
        maxAutomaticRetries: 2,
        maxCardAutomaticRetries: 4,
      });
      expect(a2).toMatchObject({ count: 2, agentCount: 2, cardCount: 2, tripped: true, cardTripped: false });

      resetRetryCounters({ statePath: dir, issueId: "issue-x", agentId: "agent-mimir" });
      const b1 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-x",
        agentId: "agent-mimir",
        errorCode: "max_turns_exhausted",
        maxAutomaticRetries: 3,
        maxCardAutomaticRetries: 4,
      });
      expect(b1.cardCount).toBe(3);
      expect(b1.cardTripped).toBe(false);

      const c1 = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: "issue-x",
        agentId: "agent-ron",
        errorCode: "empty_success",
        maxAutomaticRetries: 3,
        maxCardAutomaticRetries: 4,
      });
      expect(c1.cardCount).toBe(4);
      expect(c1.cardTripped).toBe(true);
      expect(c1.tripped).toBe(true);

      latchIssueCircuitBreaker({ statePath: dir, issueId: "issue-x", agentId: "agent-ron", errorCode: "empty_success", count: 4 });
      expect(clearIssueLatch({ statePath: dir, issueId: "issue-x" })).toEqual({
        cleared: false,
        rejected: true,
      });
      expect(clearIssueLatch({ statePath: dir, issueId: "issue-x", actorType: "agent", actorSource: "agent_key" })).toEqual({
        cleared: false,
        rejected: true,
      });
      expect(clearIssueLatch({ statePath: dir, issueId: "issue-x", actorType: "board", actorSource: "board_key" })).toEqual({
        cleared: false,
        rejected: true,
      });
      expect(isIssueLatched({ statePath: dir, issueId: "issue-x" })?.latched).toBe(true);

      expect(clearIssueLatch({ statePath: dir, issueId: "issue-x", taskRetryRequestId: "retry-req-1" })).toEqual({
        cleared: true,
      });
      expect(isIssueLatched({ statePath: dir, issueId: "issue-x" })).toBeNull();

      // Legacy 2-part issueId::errorCode keys are pruned and excluded from cardCount.
      const legacyIssue = "issue-legacy";
      fs.writeFileSync(
        path.join(dir, `${legacyIssue}.json`),
        JSON.stringify({ [`${legacyIssue}::max_turns_exhausted`]: { count: 4, updatedAt: new Date().toISOString() } }),
        { mode: 0o600 },
      );
      const afterLegacy = recordFailureAndCheckRetryCap({
        statePath: dir,
        issueId: legacyIssue,
        agentId: "agent-new",
        errorCode: "max_turns_exhausted",
        maxAutomaticRetries: 2,
        maxCardAutomaticRetries: 4,
      });
      expect(afterLegacy).toMatchObject({ count: 1, agentCount: 1, cardCount: 1, tripped: false, cardTripped: false });
      const writtenLegacy = JSON.parse(fs.readFileSync(path.join(dir, `${legacyIssue}.json`), "utf8")) as Record<string, unknown>;
      expect(`${legacyIssue}::max_turns_exhausted` in writtenLegacy).toBe(false);

      // Failed writeRetryState reports latched: false rather than misreporting success.
      const badStatePath = path.join(dir, "not-a-dir");
      fs.writeFileSync(badStatePath, "blocking-file", { mode: 0o600 });
      expect(latchIssueCircuitBreaker({
        statePath: badStatePath,
        issueId: "issue-write-fail",
        agentId: "agent-1",
        errorCode: "loop_detected",
        count: 2,
      })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives authoritative breaker counts and latch from server runs, handles normalized server stopReason, ignores foreign/pre-epoch runs, and releases via Retry or human UI activity", () => {
    const runs = [
      // Pre-deploy historical failures (< DEFAULT_BREAKER_EPOCH_AT) must not retroactively latch
      { runId: "old-1", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "max_turns_exhausted", createdAt: "2026-12-20T01:00:00Z" },
      { runId: "old-2", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "max_turns_exhausted", createdAt: "2026-12-28T01:00:00Z" },
    ];
    expect(evaluateIssueBreakerFromRuns({ runs, issueId: "issue-srv" })).toEqual({
      latched: false,
      latchErrorCode: null,
      latchCount: 0,
      cardCount: 0,
      agentCounts: {},
    });

    const liveRuns = [
      ...runs,
      // Foreign runs (other card or missing contextIssueId) must be ignored even if on this card's timeline
      { runId: "foreign-1", contextIssueId: "issue-other", agentId: "enoch", status: "failed", errorCode: "loop_detected", createdAt: "2026-12-29T06:01:00Z" },
      { runId: "foreign-2", contextIssueId: "issue-other", agentId: "enoch", status: "failed", errorCode: "loop_detected", createdAt: "2026-12-29T06:02:00Z" },
      { runId: "r1", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "context_thrash", createdAt: "2026-12-29T06:03:00Z" },
      // Server normalized blocked_noop/breaker_latched carries stopReason="completed" and finalResponseRecorded=false -> must NOT reset counters
      { runId: "r-noop", contextIssueId: "issue-srv", agentId: "enoch", status: "succeeded", resultJson: { stopReason: "completed", finalResponseRecorded: false }, createdAt: "2026-12-29T06:04:00Z" },
      // Foreign person Retry on another issue must NOT clear this card
      { runId: "foreign-retry", contextIssueId: "issue-other", agentId: "enoch", status: "succeeded", retriedBy: { kind: "person" }, createdAt: "2026-12-29T06:04:30Z" },
      { runId: "r2", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "max_turns_exhausted", createdAt: "2026-12-29T06:05:00Z" },
      // Server normalized skipped wake (stopReason="completed", finalResponseRecorded=false) keeps latch intact
      { runId: "r3", contextIssueId: "issue-srv", agentId: "enoch", status: "succeeded", resultJson: { stopReason: "completed", finalResponseRecorded: false }, createdAt: "2026-12-29T06:06:00Z" },
      // Automatic recovery retry does NOT unlatch
      { runId: "r5", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "empty_success", retriedBy: { kind: "automatic" }, createdAt: "2026-12-29T06:08:00Z" },
    ];
    const s1 = evaluateIssueBreakerFromRuns({ runs: liveRuns, issueId: "issue-srv", maxAutomaticRetries: 2, maxCardAutomaticRetries: 4 });
    expect(s1.latched).toBe(true);
    expect(s1.cardCount).toBe(3);

    // An agent comment in /activity never unlatches, nor does a pre-latch human comment.
    const sAgentActivity = evaluateIssueBreakerFromRuns({
      runs: liveRuns,
      issueId: "issue-srv",
      activity: [
        { id: "act-pre", actorType: "user", action: "issue.comment_added", createdAt: "2026-12-29T06:00:00Z" },
        { id: "act-agent", actorType: "agent", action: "issue.comment_added", createdAt: "2026-12-29T06:09:00Z" },
      ],
    });
    expect(sAgentActivity.latched).toBe(true);

    // Any human UI comment (`actorType: "user"`) or UI status/assignee update strictly after latch clears it cleanly.
    const sHumanComment = evaluateIssueBreakerFromRuns({
      runs: liveRuns,
      issueId: "issue-srv",
      activity: [{ id: "act-human", actorType: "user", action: "issue.comment_added", createdAt: "2026-12-29T06:09:00Z" }],
    });
    expect(sHumanComment.latched).toBe(false);
    expect(sHumanComment.cardCount).toBe(0);
    expect(sHumanComment.agentCounts).toEqual({});

    const sHumanReassign = evaluateIssueBreakerFromRuns({
      runs: liveRuns,
      issueId: "issue-srv",
      activity: [{ id: "act-assign", actorType: "user", action: "issue.updated", details: { changes: { assigneeAgentId: { from: "enoch", to: "mimir" } } }, createdAt: "2026-12-29T06:09:30Z" }],
    });
    expect(sHumanReassign.latched).toBe(false);

    // Productive server run (stopReason="completed", finalResponseRecorded=true) clears that agent's counter.
    const afterProductiveRun = evaluateIssueBreakerFromRuns({
      runs: [
        { runId: "p1", contextIssueId: "issue-srv", agentId: "enoch", status: "failed", errorCode: "empty_success", createdAt: "2026-12-29T06:01:00Z" },
        { runId: "p2", contextIssueId: "issue-srv", agentId: "enoch", status: "succeeded", resultJson: { stopReason: "completed", finalResponseRecorded: true }, createdAt: "2026-12-29T06:02:00Z" },
      ],
      issueId: "issue-srv",
    });
    expect(afterProductiveRun.cardCount).toBe(0);
    expect(afterProductiveRun.agentCounts).toEqual({});

    // Person retry resets all prior failures and unlatches when it succeeds cleanly
    const afterPersonRetry = [
      ...liveRuns,
      { runId: "r6", contextIssueId: "issue-srv", agentId: "enoch", status: "succeeded", resultJson: { stopReason: "completed", finalResponseRecorded: true }, retriedBy: { kind: "person" }, createdAt: "2026-12-29T06:10:00Z" },
    ];
    const s2 = evaluateIssueBreakerFromRuns({ runs: afterPersonRetry, issueId: "issue-srv", maxAutomaticRetries: 2, maxCardAutomaticRetries: 4 });
    expect(s2.latched).toBe(false);
    expect(s2.cardCount).toBe(0);
    expect(s2.agentCounts).toEqual({});
  });

  it("defaults retryStatePath when enabled and omitted, while honoring explicit disable", () => {
    const defaulted = parseGuardrailsConfig({ enabled: true });
    expect(defaulted?.retryStatePath).toBe(DEFAULT_RETRY_STATE_PATH);
    expect(defaulted?.retryStatePath).toContain("circuit-breaker-retries");

    const explicitUndefined = parseGuardrailsConfig({ enabled: true, retryStatePath: undefined });
    expect(explicitUndefined?.retryStatePath).toBe(DEFAULT_RETRY_STATE_PATH);

    const custom = parseGuardrailsConfig({ enabled: true, retryStatePath: "/tmp/custom-retries" });
    expect(custom?.retryStatePath).toBe("/tmp/custom-retries");

    const disabledNull = parseGuardrailsConfig({ enabled: true, retryStatePath: null });
    expect(disabledNull?.retryStatePath).toBeUndefined();

    const disabledEmpty = parseGuardrailsConfig({ enabled: true, retryStatePath: "" });
    expect(disabledEmpty?.retryStatePath).toBeUndefined();
  });

  it("tags context-window overflow errors as context_thrash without altering unrelated failures", () => {
    const base = {
      exitCode: 1,
      timedOut: false,
      signal: null,
      errorCode: "adapter_failed",
      errorMessage: "exceed_context_size_error: request (68000 tokens) exceeds the available context size (65536 tokens)",
      resultJson: { stderr: "" },
    };
    const tagged = markContextOverflow(base);
    expect(tagged.errorCode).toBe("context_thrash");

    const fromStderr = markContextOverflow(
      { exitCode: 1, errorCode: null, errorMessage: "failed" },
      { stderr: "API error: request exceeds the available context size" },
    );
    expect(fromStderr.errorCode).toBe("context_thrash");

    const unrelated = {
      exitCode: 1,
      errorCode: "adapter_failed",
      errorMessage: "network connection reset",
    };
    expect(markContextOverflow(unrelated)).toBe(unrelated);

    const exitZero = {
      exitCode: 0,
      errorCode: undefined,
      errorMessage: "exceed_context_size_error mentioned in text",
    };
    expect(
      markContextOverflow(exitZero, {
        stdout: '{"type":"text","data":"exceed_context_size_error"}',
        stderr: "request exceeds the available context size",
      }),
    ).toBe(exitZero);

    const exitNullNoError = {
      exitCode: null,
      errorCode: null,
      errorMessage: undefined,
    };
    expect(
      markContextOverflow(exitNullNoError, {
        stdout: "exceed_context_size_error",
        stderr: "exceeds the available context size",
      }),
    ).toBe(exitNullNoError);
  });
});

describe("circuit-breaker server hold", () => {
  async function trip(options: {
    issue?: Record<string, unknown>;
    rejectHold?: number;
    failFallback?: number;
  } = {}) {
    const patches: Array<Record<string, unknown>> = [];
    const comments: string[] = [];
    const issue = options.issue ?? { status: "in_progress", blockedBy: [] };
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        patches.push(body);
        if (body.breakerTrip && options.rejectHold) {
          return { ok: false, status: options.rejectHold, json: async () => ({ error: "initial patch failure" }) };
        }
        if (!body.breakerTrip && options.failFallback) {
          return { ok: false, status: options.failFallback, json: async () => ({ error: "fallback patch failure" }) };
        }
        // Paperclip requires a blocker, pending interaction/approval, descriptor, or breakerTrip.
        const open = Array.isArray(issue.blockedBy) &&
          (issue.blockedBy as Array<{ status?: string }>).some((b) => b.status !== "done" && b.status !== "cancelled");
        if (!body.breakerTrip && !body.unblockDescriptor && !open) {
          return {
            ok: false,
            status: 422,
            json: async () => ({ error: "Entering blocked requires unresolved blockers, a pending interaction/approval, or unblockDescriptor" }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (init?.method === "POST" && url.endsWith("/comments")) {
        comments.push(String(JSON.parse(init.body ?? "{}").body));
      }
      return { ok: true, status: 200, json: async () => issue };
    };
    const result = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-hold",
      agentId: "agent-1",
      agentName: "Worker",
      errorCode: "loop_detected",
      count: 2,
      currentStatus: "in_progress",
      fetchImpl,
    });
    return { result, patches, comments };
  }

  const hold = { status: "blocked", breakerTrip: { errorCode: "loop_detected", count: 2 } };
  const fallback = {
    status: "blocked",
    unblockDescriptor: { owner: { agentId: "agent-1" }, action: expect.stringContaining("Circuit breaker tripped") },
  };

  it("sets the server hold when the card has only resolved blockers", async () => {
    const { result, patches, comments } = await trip({
      issue: { status: "in_progress", blockedBy: [{ status: "done" }, { status: "cancelled" }] },
    });
    expect(patches).toEqual([hold]);
    expect(result).toMatchObject({ blocked: true, breakerHold: true });
    expect(comments[0]).toContain("under a circuit-breaker hold");
  });

  it("keeps the ordinary blocked payload for a card with an open blocker", async () => {
    const { result, patches, comments } = await trip({
      issue: { status: "in_progress", blockedBy: [{ status: "in_progress" }] },
      rejectHold: 422,
    });
    expect(patches).toEqual([fallback]);
    expect(result).toMatchObject({ blocked: true, breakerHold: false, noBlockerCard: false });
    expect(comments[0]).toContain("unblockDescriptor attached");
  });

  for (const status of [403, 422]) {
    it(`retries once without breakerTrip when Paperclip returns ${status} and blocks the card`, async () => {
      const { result, patches, comments } = await trip({ rejectHold: status });
      expect(patches).toEqual([hold, fallback]);
      expect(result).toMatchObject({ blocked: true, breakerHold: false, patchStatus: 200, patchError: null });
      expect(result.reason).toContain(String(status));
      expect(comments[0]).toContain("without a server circuit-breaker hold");
      expect(comments[0]).not.toContain("under a circuit-breaker hold");
    });
  }

  it("blocks a known conversation issue directly without breakerTrip", async () => {
    const { result, patches } = await trip({
      issue: { status: "in_progress", conversationAgentId: "agent-1" },
      rejectHold: 422,
    });
    expect(patches).toEqual([fallback]);
    expect(result).toMatchObject({ blocked: true, breakerHold: false });
    expect(result.reason).toContain("conversation");
  });

  for (const status of [400, 401, 404, 409, 500]) {
    it(`does not retry HTTP ${status} and reports the failure`, async () => {
      const { result, patches, comments } = await trip({ rejectHold: status });
      expect(patches).toEqual([hold]);
      expect(result).toMatchObject({ blocked: false, breakerHold: false, patchStatus: status, patchError: "initial patch failure" });
      expect(comments[0]).toContain(`HTTP ${status}`);
      expect(comments[0]).toContain("initial patch failure");
    });
  }

  it("reports a failed fallback and does not retry again", async () => {
    const { result, patches, comments } = await trip({ rejectHold: 403, failFallback: 409 });
    expect(patches).toEqual([hold, fallback]);
    expect(result).toMatchObject({ blocked: false, breakerHold: false, patchStatus: 409, patchError: "fallback patch failure" });
    expect(comments[0]).toContain("HTTP 409");
    expect(comments[0]).toContain("fallback patch failure");
  });
});
