import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETRY_STATE_PATH,
  EMPTY_SUCCESS_ERROR_CODE,
  MAX_TURNS_ERROR_CODE,
  blockIssueAfterRetryCap,
  resolveBreakerMode,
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
      expect(noBlocker.blocked).toBe(false);
      expect(noBlocker.commentPosted).toBe(true);
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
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

const RON = "b9c839a0-af62-441a-9b94-87d1ef650be5";

describe("circuit-breaker supervisor escalation", () => {
  const priorRun = (id: string, agentId = "agent-1") => ({
    runId: id,
    contextIssueId: "issue-esc",
    agentId,
    status: "failed",
    errorCode: "loop_detected",
    createdAt: "2026-12-30T06:00:00Z",
  });

  async function trip(options: {
    issue?: Record<string, unknown>;
    runs?: Array<Record<string, unknown>>;
    record?: Record<string, unknown>;
    okResponse?: { body?: unknown; invalidJson?: boolean };
    reject?: number;
    agentId?: string | null;
    runId?: string | null;
    hasRealBlocker?: boolean;
    breakerMode?: "legacy" | "escalate";
    activity?: Array<Record<string, unknown>>;
    me?: Record<string, unknown>;
  } = {}) {
    const patches: Array<Record<string, unknown>> = [];
    const comments: string[] = [];
    const sequence: string[] = [];
    const issue = options.issue ?? { status: "in_progress", blockedBy: [] };
    const runs = options.runs ?? [priorRun("run-prev")];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        patches.push(body);
        sequence.push("PATCH");
        if (body.breakerEscalation && options.reject) {
          return { ok: false, status: options.reject, json: async () => ({ error: "escalation refused" }) };
        }
        if (body.breakerEscalation) {
          const override = options.okResponse;
          if (override) {
            return {
              ok: true,
              status: 200,
              json: async () => {
                if (override.invalidJson) throw new Error("invalid JSON");
                return override.body as Record<string, unknown>;
              },
            };
          }
          return { ok: true, status: 200, json: async () => ({ ...issue, status: "blocked", breakerEscalation: options.record ?? {} }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (init?.method === "POST" && url.endsWith("/comments")) {
        comments.push(String(JSON.parse(init.body ?? "{}").body));
        sequence.push("COMMENT");
        return { ok: true, status: 201, json: async () => ({}) };
      }
      if (url.endsWith("/runs")) return { ok: true, status: 200, json: async () => runs };
      if (url.includes("/activity")) return { ok: true, status: 200, json: async () => options.activity ?? [] };
      if (url.endsWith("/api/agents/me")) return { ok: true, status: 200, json: async () => options.me ?? { role: "engineer" } };
      return { ok: true, status: 200, json: async () => issue };
    };
    const result = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-esc",
      agentId: options.agentId === undefined ? "agent-1" : options.agentId,
      agentName: "Worker",
      errorCode: "loop_detected",
      count: 2,
      runId: options.runId === undefined ? "run-now" : options.runId,
      currentStatus: "in_progress",
      ...(options.hasRealBlocker === undefined ? {} : { hasRealBlocker: options.hasRealBlocker }),
      breakerMode: options.breakerMode ?? "escalate",
      fetchImpl,
    });
    return { result, patches, comments, sequence };
  }

  const ordinary = {
    status: "blocked",
    unblockDescriptor: { owner: { agentId: "agent-1" }, action: expect.stringContaining("Circuit breaker tripped") },
  };

  it("hands a no-blocker trip to the server escalation, which reassigns it to the supervisor", async () => {
    const record = { hop: "supervisor", fromAgentId: "agent-1", toAgentId: "supervisor-1", status: "blocked" };
    const { result, patches, comments } = await trip({ record });
    expect(patches).toEqual([
      { breakerEscalation: { errorCode: "loop_detected", count: 2, failedRunIds: ["run-prev", "run-now"] } },
    ]);
    expect(JSON.stringify(patches)).not.toContain("breakerTrip");
    expect(result).toMatchObject({ blocked: true, escalated: true, reason: "breaker_escalated" });
    expect(result.escalation).toMatchObject({ hop: "supervisor", toAgentId: "supervisor-1" });
    // The server posts the one evidence comment; the fenced run posts nothing more.
    expect(comments).toEqual([]);
    expect(result.commentPosted).toBe(false);
  });

  it("reports the root hop when the failing agent has no supervisor and the server falls back to Ron", async () => {
    const record = { hop: "root", fromAgentId: "agent-1", toAgentId: RON, status: "blocked" };
    const { result, patches } = await trip({ record });
    expect(patches).toHaveLength(1);
    expect(patches[0]).toHaveProperty("breakerEscalation");
    expect(result.escalation).toMatchObject({ hop: "root", toAgentId: RON });
  });

  it("reports the lead hop when the failing agent is Ron", async () => {
    const record = { hop: "lead", fromAgentId: RON, toAgentId: RON, lead: "richard", status: "blocked" };
    const { result, patches, comments, sequence } = await trip({
      agentId: RON,
      runs: [priorRun("run-prev", RON)],
      record,
      me: { role: "ceo" },
    });
    expect(patches[0]).toEqual({
      breakerEscalation: { errorCode: "loop_detected", count: 2, failedRunIds: ["run-prev", "run-now"] },
    });
    expect(result.escalation).toMatchObject({ hop: "lead", lead: "richard" });
    // The lead hop wakes nobody, so the existing [lead-alert] comment path fires once,
    // before the PATCH, because the run is fenced from comments afterwards.
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("[lead-alert]");
    expect(comments[0]).toContain("lead intervention required");
    expect(sequence).toEqual(["COMMENT", "PATCH"]);
  });

  it("widens to the card's failures when the caller alone is under the agent cap", async () => {
    const { patches } = await trip({
      runs: [priorRun("run-a", "agent-2"), priorRun("run-b", "agent-3"), priorRun("run-c", "agent-4")],
    });
    expect((patches[0].breakerEscalation as { failedRunIds: string[] }).failedRunIds).toEqual([
      "run-a",
      "run-b",
      "run-c",
      "run-now",
    ]);
  });

  it("ignores untracked, foreign, and pre-epoch runs when collecting failed run ids", async () => {
    const { patches } = await trip({
      runs: [
        priorRun("run-prev"),
        { ...priorRun("run-ok"), errorCode: null, status: "succeeded" },
        { ...priorRun("run-foreign"), contextIssueId: "other-issue" },
        { ...priorRun("run-old"), createdAt: "2026-12-01T00:00:00Z" },
      ],
    });
    expect((patches[0].breakerEscalation as { failedRunIds: string[] }).failedRunIds).toEqual(["run-prev", "run-now"]);
  });

  it("keeps the ordinary blocked payload for a card with an open blocker", async () => {
    const { result, patches, comments } = await trip({
      issue: { status: "in_progress", blockedBy: [{ status: "in_progress" }] },
    });
    expect(patches).toEqual([ordinary]);
    expect(result).toMatchObject({ blocked: true, noBlockerCard: false });
    expect(result.escalated).toBeUndefined();
    expect(comments[0]).toContain("unblockDescriptor attached");
  });

  it("latches and alerts on a conversation card without a blocker, as legacy does", async () => {
    const issue = { status: "in_progress", conversationAgentId: "agent-1" };
    const escalated = await trip({ issue, breakerMode: "escalate" });
    const legacy = await trip({ issue, breakerMode: "legacy" });
    expect(escalated.patches).toEqual([]);
    expect(legacy.patches).toEqual([]);
    expect(escalated.result).toMatchObject({ blocked: false, patchStatus: null, noBlockerCard: true, commentPosted: true });
    expect(escalated.result.escalated).toBeUndefined();
    expect(escalated.comments).toHaveLength(1);
    expect(escalated.comments).toEqual(legacy.comments);
    expect(escalated.comments[0]).toContain("[lead-alert]");
    expect(escalated.comments[0]).toContain("blocked=false");
    expect(escalated.comments[0]).toContain("Card latched against automatic wakes without setting status=blocked");
  });

  it("counts a 200 with a breakerEscalation record as escalated", async () => {
    const record = { v: 1, hop: "supervisor", fromAgentId: "agent-1", toAgentId: "supervisor-1", source: "breaker_escalation", status: "blocked" };
    const { result, patches, comments } = await trip({
      okResponse: { body: { status: "blocked", breakerEscalation: record } },
    });
    expect(patches).toHaveLength(1);
    expect(result).toMatchObject({ blocked: true, escalated: true, patchStatus: 200, patchError: null, reason: "breaker_escalated", escalation: record });
    expect(comments).toEqual([]);
  });

  for (const [name, okResponse] of [
    ["no breakerEscalation record", { body: { status: "in_progress" } }],
    ["a null breakerEscalation record", { body: { status: "in_progress", breakerEscalation: null } }],
    ["an empty body", { body: null }],
    ["an unreadable body", { invalidJson: true }],
  ] as Array<[string, { body?: unknown; invalidJson?: boolean }]>) {
    it("treats a 200 with " + name + " as refused", async () => {
      const { result, patches, comments } = await trip({ okResponse });
      expect(patches).toHaveLength(1);
      expect(patches[0]).toHaveProperty("breakerEscalation");
      expect(result).toMatchObject({ blocked: false, escalated: false, patchStatus: 200, reason: "breaker_escalation_rejected_http_200" });
      expect(result.escalation).toBeUndefined();
      expect(result.patchError).toContain("did not contain a breakerEscalation record");
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain("[lead-alert]");
      expect(comments[0]).toContain("blocked=false");
      expect(comments[0]).toContain("did not contain a breakerEscalation record");
      expect(comments[0]).toContain("lead intervention required immediately");
    });
  }

  for (const status of [403, 422]) {
    it("does not fall back to blocked or a hold when the escalation is refused with " + status, async () => {
      const { result, patches, comments } = await trip({ reject: status });
      expect(patches).toHaveLength(1);
      expect(patches[0]).toHaveProperty("breakerEscalation");
      expect(result).toMatchObject({ blocked: false, escalated: false, patchStatus: status });
      expect(result.reason).toBe("breaker_escalation_rejected_http_" + status);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain("[lead-alert]");
      expect(comments[0]).toContain("HTTP " + status);
      expect(comments[0]).toContain("escalation refused");
      expect(comments[0]).not.toContain("circuit-breaker hold");
    });
  }

  for (const status of [400, 401, 404, 409, 500]) {
    it("reports HTTP " + status + " from the escalation and does not retry", async () => {
      const { result, patches, comments } = await trip({ reject: status });
      expect(patches).toHaveLength(1);
      expect(result).toMatchObject({ blocked: false, patchStatus: status, patchError: "escalation refused" });
      expect(comments[0]).toContain("HTTP " + status);
    });
  }
});

const ISA = "2b9dc387-7ec9-4f83-b364-eeda79bd0469";

describe("breakerMode gate", () => {
  it("defaults to legacy and lets a per-agent rule or the global setting choose escalate", () => {
    expect(resolveBreakerMode({})).toBe("legacy");
    expect(resolveBreakerMode({ policy: {}, agentId: ISA })).toBe("legacy");
    expect(resolveBreakerMode({ policy: { breakerMode: "escalate" }, agentId: "agent-1" })).toBe("escalate");
    expect(resolveBreakerMode({ policy: { breakerMode: "nonsense" }, agentId: "agent-1" })).toBe("legacy");
    const policy = { breakerModeRules: [{ agentIds: [ISA], mode: "escalate" }] };
    expect(resolveBreakerMode({ policy, agentId: ISA })).toBe("escalate");
    expect(resolveBreakerMode({ policy, agentId: "agent-1" })).toBe("legacy");
    expect(
      resolveBreakerMode({
        policy: { breakerMode: "escalate", breakerModeRules: [{ agentIds: [ISA], mode: "legacy" }] },
        agentId: ISA,
      }),
    ).toBe("legacy");
    // S6 reads guardrails.breakerMode; honor it when the policy says nothing.
    expect(resolveBreakerMode({ policy: {}, agentId: ISA, guardrailsBreakerMode: "escalate" })).toBe("escalate");
    expect(resolveBreakerMode({ policy: { breakerMode: "legacy" }, agentId: ISA, guardrailsBreakerMode: "escalate" })).toBe("legacy");
  });

  it("keeps the legacy no-blocker trip byte-for-byte when breakerMode is legacy", async () => {
    const calls: Array<{ method?: string; body?: string }> = [];
    const fetchImpl = async (_url: string, init?: { method?: string; body?: string }) => {
      calls.push({ method: init?.method, body: init?.body });
      return { ok: true, status: 200, json: async () => ({ status: "in_progress", blockedBy: [] }) };
    };
    const result = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-legacy",
      agentId: "agent-1",
      agentName: "Worker",
      errorCode: "loop_detected",
      count: 2,
      runId: "run-now",
      currentStatus: "in_progress",
      breakerMode: "legacy",
      fetchImpl,
    });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const comment = calls.find((c) => c.method === "POST");
    expect(JSON.parse(comment?.body ?? "{}").body).toBe(
      "[lead-alert] Circuit breaker tripped for Worker (agentId=agent-1 errorCode=loop_detected count=2 blocked=false latched=false runId=run-now): 2 automatic failures with errorCode=loop_detected. Card latched against automatic wakes without setting status=blocked (no real blocker card). To release and run the agent from the Paperclip UI: post a comment on this card (or reassign / change status, or click Retry if shown); automatic wakes stay suppressed until a human board action clears the latch.",
    );
    expect(result).toEqual({
      blocked: false,
      patchStatus: null,
      patchError: null,
      preservedInReview: false,
      preservedPendingStage: false,
      noBlockerCard: true,
      latched: false,
      commentPosted: true,
    });
  });
});

describe("escalation window and lead hop", () => {
  const priorRun = (id: string, agentId: string, createdAt: string) => ({
    runId: id,
    contextIssueId: "issue-esc",
    agentId,
    status: "failed",
    errorCode: "loop_detected",
    createdAt,
  });

  async function trip(options: {
    runs: Array<Record<string, unknown>>;
    activity?: Array<Record<string, unknown>>;
    me?: Record<string, unknown>;
    record?: Record<string, unknown>;
    agentId?: string;
  }) {
    const patches: Array<Record<string, unknown>> = [];
    const comments: string[] = [];
    const sequence: string[] = [];
    const issue = { status: "in_progress", blockedBy: [] };
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
        sequence.push("PATCH");
        return { ok: true, status: 200, json: async () => ({ ...issue, status: "blocked", breakerEscalation: options.record ?? {} }) };
      }
      if (init?.method === "POST" && url.endsWith("/comments")) {
        comments.push(String(JSON.parse(init.body ?? "{}").body));
        sequence.push("COMMENT");
        return { ok: true, status: 201, json: async () => ({}) };
      }
      if (url.endsWith("/runs")) return { ok: true, status: 200, json: async () => options.runs };
      if (url.includes("/activity")) return { ok: true, status: 200, json: async () => options.activity ?? [] };
      if (url.endsWith("/api/agents/me")) return { ok: true, status: 200, json: async () => options.me ?? { role: "engineer" } };
      return { ok: true, status: 200, json: async () => issue };
    };
    const result = await blockIssueAfterRetryCap({
      apiBaseUrl: "http://127.0.0.1:3100",
      authToken: "test-token",
      issueId: "issue-esc",
      agentId: options.agentId ?? "supervisor-1",
      agentName: "Supervisor",
      errorCode: "loop_detected",
      count: 2,
      runId: "run-now",
      currentStatus: "in_progress",
      breakerMode: "escalate",
      fetchImpl,
    });
    return { result, patches, comments, sequence };
  }

  it("drops failures from before the latest issue.breaker_escalated", async () => {
    const { patches } = await trip({
      runs: [
        priorRun("run-worker-1", "agent-1", "2026-12-30T06:00:00Z"),
        priorRun("run-worker-2", "agent-1", "2026-12-30T06:05:00Z"),
        priorRun("run-sup-1", "supervisor-1", "2026-12-30T07:00:00Z"),
      ],
      activity: [
        {
          action: "issue.breaker_escalated",
          actorType: "system",
          createdAt: "2026-12-30T06:10:00Z",
          details: { hop: "supervisor" },
        },
      ],
      record: { hop: "root", fromAgentId: "supervisor-1", toAgentId: RON },
    });
    const ids = (patches[0].breakerEscalation as { failedRunIds: string[] }).failedRunIds;
    expect(ids).toEqual(["run-sup-1", "run-now"]);
    expect(ids).not.toContain("run-worker-1");
  });

  it("alerts once before the PATCH when the failing agent is the root", async () => {
    const { comments, sequence, patches } = await trip({
      agentId: RON,
      me: { role: "ceo" },
      runs: [priorRun("run-prev", RON, "2026-12-30T06:00:00Z")],
      record: { hop: "lead", fromAgentId: RON, toAgentId: RON, lead: "richard" },
    });
    expect(patches).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("[lead-alert]");
    expect(sequence).toEqual(["COMMENT", "PATCH"]);
  });

  it("alerts once when a prior root hop makes this trip the lead hop", async () => {
    const { comments, sequence } = await trip({
      runs: [priorRun("run-ron", RON, "2026-12-30T08:00:00Z")],
      activity: [
        {
          action: "issue.breaker_escalated",
          actorType: "system",
          createdAt: "2026-12-30T07:00:00Z",
          details: { hop: "root" },
        },
      ],
      record: { hop: "lead", lead: "richard" },
    });
    expect(comments.filter((c) => c.includes("[lead-alert]"))).toHaveLength(1);
    expect(sequence).toEqual(["COMMENT", "PATCH"]);
  });

  it("does not alert before a supervisor hop", async () => {
    const { comments, sequence } = await trip({
      agentId: "agent-1",
      runs: [priorRun("run-prev", "agent-1", "2026-12-30T06:00:00Z")],
      record: { hop: "supervisor", toAgentId: "supervisor-1" },
    });
    expect(comments).toEqual([]);
    expect(sequence).toEqual(["PATCH"]);
  });
});

describe("breaker reset at system escalation", () => {
  const failed = (id: string, agentId: string, startedAt: string, finishedAt: string) => ({
    runId: id,
    contextIssueId: "issue-reset",
    agentId,
    status: "failed",
    errorCode: "loop_detected",
    createdAt: startedAt,
    startedAt,
    finishedAt,
  });
  // The worker's second run requests the escalation and only finishes afterwards.
  const workerRuns = [
    failed("worker-1", "worker", "2026-12-30T06:00:00Z", "2026-12-30T06:01:00Z"),
    failed("worker-2", "worker", "2026-12-30T06:02:00Z", "2026-12-30T06:04:00Z"),
  ];
  const escalated = {
    id: "act-escalated",
    action: "issue.breaker_escalated",
    actorType: "system",
    entityType: "issue",
    entityId: "issue-reset",
    createdAt: "2026-12-30T06:03:00Z",
    details: { hop: "supervisor" },
  };
  const evaluate = (runs: typeof workerRuns, activity: Array<Record<string, unknown>>) =>
    evaluateIssueBreakerFromRuns({
      runs,
      activity,
      issueId: "issue-reset",
      excludeRunId: "supervisor-wake",
    });

  it("clears the latch and failure count for the supervisor's wake after the card is escalated", () => {
    expect(evaluate(workerRuns, [])).toMatchObject({ latched: true, cardCount: 2 });
    expect(evaluate(workerRuns, [escalated])).toEqual({
      latched: false,
      latchErrorCode: null,
      latchCount: 0,
      cardCount: 0,
      agentCounts: {},
    });
  });

  it("counts only supervisor failures that started after the escalation", () => {
    const one = failed("supervisor-1", "supervisor", "2026-12-30T06:05:00Z", "2026-12-30T06:06:00Z");
    const two = failed("supervisor-2", "supervisor", "2026-12-30T06:07:00Z", "2026-12-30T06:08:00Z");
    expect(evaluate([...workerRuns, one], [escalated])).toMatchObject({
      latched: false,
      cardCount: 1,
      agentCounts: { supervisor: 1 },
    });
    expect(evaluate([...workerRuns, one, two], [escalated])).toMatchObject({
      latched: true,
      cardCount: 2,
      agentCounts: { supervisor: 2 },
    });
  });

  it("does not reset for an agent-written, foreign, or pre-epoch escalation entry", () => {
    for (const entry of [
      { ...escalated, actorType: "agent" },
      { ...escalated, entityId: "other-issue" },
      { ...escalated, createdAt: "2026-12-01T00:00:00Z" },
    ]) {
      expect(evaluate(workerRuns, [entry])).toMatchObject({ latched: true, cardCount: 2 });
    }
  });
});

describe("lead-hop alert followed by a refused escalation", () => {
  for (const status of [422, 200]) {
    it("posts one follow-up refusal alert after the earlier lead-hop alert, HTTP " + status, async () => {
      const comments: string[] = [];
      const sequence: string[] = [];
      const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST" && url.endsWith("/comments")) {
          comments.push(String(JSON.parse(init.body ?? "{}").body));
          sequence.push("COMMENT");
          return { ok: true, status: 201, json: async () => ({}) };
        }
        if (init?.method === "PATCH") {
          sequence.push("PATCH");
          return status === 200
            ? { ok: true, status, json: async () => ({ status: "in_progress" }) }
            : { ok: false, status, json: async () => ({ error: "escalation refused" }) };
        }
        if (url.endsWith("/runs") || url.endsWith("/activity")) {
          return { ok: true, status: 200, json: async () => [] };
        }
        if (url.endsWith("/api/agents/me")) {
          return { ok: true, status: 200, json: async () => ({ role: "ceo" }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: "in_progress", blockedBy: [] }) };
      };
      const result = await blockIssueAfterRetryCap({
        apiBaseUrl: "http://127.0.0.1:3100",
        authToken: "test-token",
        issueId: "issue-esc",
        agentId: RON,
        agentName: "Ron",
        errorCode: "loop_detected",
        count: 2,
        runId: "run-now",
        breakerMode: "escalate",
        fetchImpl,
      });
      expect(sequence).toEqual(["COMMENT", "PATCH", "COMMENT"]);
      expect(comments[0]).toContain("Server breaker escalation reaches the lead hop");
      expect(comments[1]).toContain("[lead-alert]");
      expect(comments[1]).toContain("blocked=false");
      expect(comments[1]).toContain("but Paperclip returned HTTP " + status);
      expect(result).toMatchObject({ blocked: false, escalated: false, commentPosted: true });
    });
  }
});
