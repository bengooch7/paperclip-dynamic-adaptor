import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { flushFlowTraceWrites } from "../router/flow-trace.js";

// Bundles the remote-lane mock state and every mocked execution-target
// function behind one hoisted object, so the `vi.mock` factory below (which
// runs before the top-level `import`s) can close over it. `state.isRemote`
// lets a test force the remote lane on; `state.prepareRuntimeResult` lets a
// test override what `prepareAdapterExecutionTargetRuntime` hands back
// (`workspaceRemoteDir` / `assetDirs`) without a fresh `vi.mock` per case.
const mocks = vi.hoisted(() => {
  const state: {
    isRemote: boolean;
    prepareRuntimeResult: { workspaceRemoteDir?: string | null; assetDirs?: Record<string, string> } | null;
  } = { isRemote: false, prepareRuntimeResult: null };
  return {
    state,
    ensureRuntimeInstalledMock: vi.fn(async () => {}),
    ensureCommandMock: vi.fn(async () => {}),
    resolveCommandForLogsMock: vi.fn(async () => "grok"),
    runProcessMock: vi.fn(),
    prepareRuntimeMock: vi.fn(
      async (input: { assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean }> }) => {
        const override = state.prepareRuntimeResult;
        const assetDirs =
          override?.assetDirs ??
          Object.fromEntries(
            (input.assets ?? []).map((asset) => [asset.key, `/remote/workspace/.paperclip-runtime/grok/${asset.key}`]),
          );
        const workspaceRemoteDir = override && "workspaceRemoteDir" in override
          ? override.workspaceRemoteDir
          : "/remote/workspace";
        return { workspaceRemoteDir, assetDirs, restoreWorkspace: async () => {} };
      },
    ),
  };
});

const {
  state: remoteState,
  ensureRuntimeInstalledMock,
  ensureCommandMock,
  resolveCommandForLogsMock,
  runProcessMock,
  prepareRuntimeMock,
} = mocks;

vi.mock("@paperclipai/adapter-utils/execution-target", () => ({
  adapterExecutionTargetIsRemote: () => mocks.state.isRemote,
  adapterExecutionTargetRemoteCwd: (_target: unknown, cwd: string) =>
    mocks.state.isRemote ? "/remote/workspace" : cwd,
  overrideAdapterExecutionTargetRemoteCwd: (target: unknown, _cwd: string) => target,
  adapterExecutionTargetSessionIdentity: () => ({ kind: mocks.state.isRemote ? "remote" : "local" }),
  adapterExecutionTargetSessionMatches: () => true,
  describeAdapterExecutionTarget: () => (mocks.state.isRemote ? "remote" : "local"),
  ensureAdapterExecutionTargetCommandResolvable: (...args: unknown[]) =>
    (mocks.ensureCommandMock as (...args: unknown[]) => unknown)(...args),
  ensureAdapterExecutionTargetRuntimeCommandInstalled: (...args: unknown[]) =>
    (mocks.ensureRuntimeInstalledMock as (...args: unknown[]) => unknown)(...args),
  prepareAdapterExecutionTargetRuntime: (...args: unknown[]) =>
    (mocks.prepareRuntimeMock as (...args: unknown[]) => unknown)(...args),
  readAdapterExecutionTarget: (input: { executionTarget?: unknown }) => input.executionTarget ??
    (mocks.state.isRemote ? { kind: "remote", transport: "ssh" } : { kind: "local" }),
  resolveAdapterExecutionTargetCommandForLogs: (...args: unknown[]) =>
    (mocks.resolveCommandForLogsMock as (...args: unknown[]) => unknown)(...args),
  resolveAdapterExecutionTargetTimeoutSec: (_target: unknown, timeoutSec: number) => timeoutSec,
  runAdapterExecutionTargetProcess: (...args: unknown[]) =>
    (mocks.runProcessMock as (...args: unknown[]) => unknown)(...args),
}));

import { execute, resolveGhReviewScriptPath } from "./execute.js";
import { resolveManagedGrokHomeDir } from "./grok-home.js";

const tempRoots: string[] = [];

async function makeTempRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-grok-local-"));
  tempRoots.push(root);
  return root;
}

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

const GROK_IDENTITY = "https://auth.x.ai::11111111-1111-1111-1111-111111111111";
const NOW = Date.now();
const NEWER_EXPIRY = new Date(NOW + 2 * 60_000).toISOString();
const OLDER_EXPIRY = new Date(NOW + 60_000).toISOString();

function grokAuth(input: { key: string; expiresAt: string }): string {
  return JSON.stringify({
    [GROK_IDENTITY]: { key: input.key, refresh_token: `${input.key}-refresh`, expires_at: input.expiresAt },
  });
}

// Captures the sandbox `auth.json` bytes a mocked remote teardown hands back
// to the `home` asset's `restore` contribution — mirrors the sandbox core's
// own restore closure without needing a live sandbox. `error`, when set, makes
// the injected `readFile` reject instead of resolving.
const sandboxAuthFixture: { bytes: Buffer | null; error: (Error & { code?: string }) | null } = {
  bytes: null,
  error: null,
};

function makeRestoreWorkspace(
  assets: Array<{ restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void> }>,
) {
  return async () => {
    for (const asset of assets) {
      if (!asset.restore) continue;
      await asset.restore({
        assetDir: "/remote/workspace/.paperclip-runtime/grok/home",
        readFile: async () => {
          if (sandboxAuthFixture.error) throw sandboxAuthFixture.error;
          if (sandboxAuthFixture.bytes === null) {
            throw Object.assign(new Error("ENOENT: no such file or directory, open 'auth.json'"), { code: "ENOENT" });
          }
          return sandboxAuthFixture.bytes;
        },
      });
    }
  };
}

function makeSuccessfulRunResult(overrides: Partial<{ sessionId: string }> = {}) {
  return {
    pid: null,
    startedAt: new Date().toISOString(),
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "end",
      stopReason: "EndTurn",
      sessionId: overrides.sessionId ?? "sess-1",
      requestId: "req-1",
    }),
    stderr: "",
  };
}

async function makeCtx(runId: string, cwd: string): Promise<AdapterExecutionContext> {
  return {
    runId,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Grok Agent",
      adapterType: "grok_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { cwd },
    context: {},
    authToken: "run-token",
    onLog: async () => {},
  };
}

describe("grok_local execute", () => {
  it.each([false, true])("resumes a managed connection only when its isolated history exists (%s)", async present => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("managed-resume", root);
    ctx.config.managedAiConnection = true;
    ctx.config.env = { GROK_HOME: path.join(root, "home"), XAI_API_KEY: "fixture-key" };
    ctx.runtime.sessionParams = { sessionId: "fixture-session", cwd: root };
    if (present) await fs.mkdir(path.join(root, "home", "sessions", "encoded-cwd", "fixture-session"), { recursive: true });
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult({ sessionId: "next-session" }));
    const result = await execute(ctx);
    expect((runProcessMock.mock.calls[0][3] as string[]).includes("--resume")).toBe(present);
    expect(result.sessionParams?.sessionId).toBe("next-session");
  });
  it("resumes the conversation while rotating runtime tool access", async () => {
    const root = await makeTempRoot();
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult({ sessionId: "existing-session" }));
    const first = await execute(await makeCtx("before-tools", root));
    const second = await makeCtx("after-tools", root);
    second.runtime.sessionParams = first.sessionParams ?? null;
    second.context.refreshTools = true;
    second.runtimeTools = { version: 1, guidance: "GitHub is now connected", mcpEndpoint: "https://example.test/current-tools/mcp",
      rest: { connectionsSearch: "https://example.test/search", connectionRequest: "https://example.test/request" },
      bearerToken: "current-tool-token", expiresAt: "2027-01-01T00:00:00Z", tools: ["connections_search", "connection_request"] };
    const result = await execute(second);
    const args = runProcessMock.mock.calls[1][3] as string[];
    expect(args[args.indexOf("--resume") + 1]).toBe("existing-session");
    expect(runProcessMock.mock.calls[1][4].env.PAPERCLIP_RUNTIME_TOOLS_MCP_URL).toBe("https://example.test/current-tools/mcp");
    expect(result.sessionParams?.sessionId).toBe("existing-session");
  });

  it("clears an unavailable managed session when the fresh turn provides no replacement ID", async () => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("missing-history", root);
    ctx.config.managedAiConnection = true;
    ctx.config.env = { GROK_HOME: path.join(root, "home"), XAI_API_KEY: "fixture-key" };
    ctx.runtime.sessionParams = { sessionId: "discarded-session", cwd: root };
    runProcessMock.mockResolvedValue({ ...makeSuccessfulRunResult(), stdout: JSON.stringify({ type: "end", stopReason: "EndTurn" }) });
    const result = await execute(ctx);
    expect((runProcessMock.mock.calls[0][3] as string[]).includes("--resume")).toBe(false);
    expect(result.sessionParams).toBeNull();
    expect(result.clearSession).toBe(true);
  });

  it.each(["grok-4.7", "grok-4.6"])("forwards the explicit %s model and xhigh effort", async (model) => {
    const root = await makeTempRoot();
    const ctx = await makeCtx("model-selection", root);
    ctx.config = { cwd: root, model, reasoningEffort: "xhigh" };
    runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

    await execute(ctx);

    const args = runProcessMock.mock.calls[0][3] as string[];
    expect(args[args.indexOf("--model") + 1]).toBe(model);
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("xhigh");
  });

  beforeEach(() => {
    mocks.state.isRemote = false;
    mocks.state.prepareRuntimeResult = null;
    ensureRuntimeInstalledMock.mockClear();
    ensureCommandMock.mockClear();
    prepareRuntimeMock.mockClear();
    resolveCommandForLogsMock.mockClear();
    runProcessMock.mockReset();
  });

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function cancellableContext(stop: () => Promise<void>) {
    const ctx = await makeCtx("remote-cancellation", await makeTempRoot());
    const controller = new AbortController();
    const remoteExecute = vi.fn(async () => makeSuccessfulRunResult());
    ctx.signal = controller.signal;
    ctx.stopRemoteStartup = vi.fn(stop);
    ctx.onCancellationReady = vi.fn(async () => {});
    ctx.executionTarget = { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: "/remote/workspace",
      runner: { execute: remoteExecute } };
    remoteState.isRemote = true;
    runProcessMock.mockImplementation(async (_runId, target) => {
      expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
      return target.runner.execute({ command: "grok" });
    });
    return { ctx, controller, remoteExecute };
  }

  it("settles remote cancellation only after the sandbox stop receipt, even if the command RPC hangs", async () => {
    let confirmStop!: () => void;
    const receipt = new Promise<void>(resolve => { confirmStop = resolve; });
    const f = await cancellableContext(() => receipt);
    f.remoteExecute.mockImplementation(() => new Promise(() => {}));
    let settled = false;
    const execution = execute(f.ctx).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort(new Error("Interrupted to send queued messages"));
    await vi.waitFor(() => expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    confirmStop();
    expect(await execution).toMatchObject({ errorCode: "cancelled",
      resultJson: { executionCancellation: { state: "acknowledged" } } });
    expect(runProcessMock).toHaveBeenCalledOnce();
  });

  it("keeps ownership of the command when remote termination cannot be verified", async () => {
    const f = await cancellableContext(async () => { throw new Error("stop unverified"); });
    let finishCommand!: (result: ReturnType<typeof makeSuccessfulRunResult>) => void;
    f.remoteExecute.mockImplementation(() => new Promise(resolve => { finishCommand = resolve; }));
    let settled = false;
    const execution = execute(f.ctx).catch(error => error).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort();
    await vi.waitFor(() => expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    finishCommand(makeSuccessfulRunResult());
    expect(await execution).toEqual(new Error("stop unverified"));
    expect(runProcessMock).toHaveBeenCalledOnce();
  });

  it("does not start Grok when cancellation was requested before registration", async () => {
    const f = await cancellableContext(async () => {});
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    expect(await execute(f.ctx)).toMatchObject({ errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: { executionCancellation: { state: "acknowledged" } } });
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(prepareRuntimeMock).not.toHaveBeenCalled();
    expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce();
  });

  it("does not acknowledge an early cancellation when its acquired sandbox cannot stop", async () => {
    const f = await cancellableContext(async () => { throw new Error("stop unverified"); });
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    await expect(execute(f.ctx)).rejects.toThrow("stop unverified");
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("retains workspace recovery evidence when a confirmed stop prevents copy-back", async () => {
    const f = await cancellableContext(async () => {});
    prepareRuntimeMock.mockImplementationOnce(async () => ({ workspaceRemoteDir: "/remote/workspace", assetDirs: {},
      restoreWorkspace: async () => { throw new Error("sandbox stopped during restore"); },
    }));
    f.remoteExecute.mockImplementation(() => new Promise(() => {}));
    const execution = execute(f.ctx);
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort();
    const result = await execution;
    expect(result.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    expect(result.resultJson?.workspaceRestoreFailure).toBeTruthy();
  });

  it("does not stop the sandbox after a normal completed turn", async () => {
    const f = await cancellableContext(async () => {});
    expect(await execute(f.ctx)).toMatchObject({ exitCode: 0 });
    f.controller.abort();
    expect(f.ctx.stopRemoteStartup).not.toHaveBeenCalled();
  });

  it("stages Grok-native instructions and skills into the workspace for the run and cleans them up afterward", async () => {
    const root = await makeTempRoot();
    const instructionsPath = path.join(root, "managed", "AGENTS.md");
    const skillSource = path.join(root, "runtime-skills", "paperclip");
    await fs.mkdir(path.dirname(instructionsPath), { recursive: true });
    await fs.writeFile(instructionsPath, "You are Grok.\n", "utf8");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\ndescription: test\n---\n", "utf8");

    runProcessMock.mockImplementation(async (_runId, _target, _command, args, options) => {
      expect(args).toEqual(
        expect.arrayContaining([
          "--output-format",
          "streaming-json",
          "--always-approve",
        ]),
      );
      // Grok >= 1.0 enforces `dontAsk` as deny-by-default over --always-approve,
      // so no permission mode may be passed unless explicitly configured.
      expect(args).not.toContain("--permission-mode");
      expect(await fs.readFile(path.join(root, "Agents.md"), "utf8")).toContain("You are Grok.");
      expect(await pathExists(path.join(root, ".claude", "skills", "paperclip", "SKILL.md"))).toBe(true);
      await options.onLog?.("stdout", '{"type":"text","data":"done"}\n');
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "text", data: "done" }),
          JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-1", requestId: "req-1" }),
        ].join("\n"),
        stderr: "",
      };
    });

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const ctx: AdapterExecutionContext = {
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        cwd: root,
        instructionsFilePath: instructionsPath,
        paperclipRuntimeSkills: [{
          key: "paperclip",
          runtimeName: "paperclip",
          source: skillSource,
          required: false,
        }],
        paperclipSkillSync: { desiredSkills: ["paperclip"] },
      },
      context: {},
      authToken: "run-token",
      onLog: async (stream: "stdout" | "stderr", chunk: string) => {
        logs.push({ stream, chunk });
      },
    };

    const result = await execute(ctx);

    expect(result).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "done",
      sessionId: "sess-1",
      sessionDisplayId: "sess-1",
    });
    expect(await pathExists(path.join(root, "Agents.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".claude", "skills", "paperclip"))).toBe(false);
    expect(logs.map((entry) => entry.chunk)).not.toEqual([]);
  });

  it("reports real per-run token usage, marks it as per_run, and only surfaces cost for API billing", async () => {
    runProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "done" }),
        JSON.stringify({
          type: "end",
          stopReason: "EndTurn",
          sessionId: "sess-1",
          requestId: "req-1",
          usage: { input_tokens: 2384, output_tokens: 261, cache_read_input_tokens: 23040 },
          total_cost_usd: 0.013246,
        }),
      ].join("\n"),
      stderr: "",
    }));

    const previousApiKey = process.env.XAI_API_KEY;
    try {
      // Subscription billing (no XAI_API_KEY): token usage is populated, but
      // there is no marginal dollar cost so costUsd stays null. Clear the key
      // explicitly so the ambient environment (dev machine or CI with provider
      // secrets) cannot flip this branch to API billing.
      delete process.env.XAI_API_KEY;
      const subscriptionResult = await execute(await makeCtx("run-subscription", await makeTempRoot()));
      expect(subscriptionResult).toMatchObject({
        usage: { inputTokens: 2384, outputTokens: 261, cachedInputTokens: 23040 },
        usageBasis: "per_run",
        billingType: "subscription",
        costUsd: null,
      });

      // API-key billing: same token usage, plus the real dollar cost.
      process.env.XAI_API_KEY = "test-key";
      const apiResult = await execute(await makeCtx("run-api", await makeTempRoot()));
      expect(apiResult).toMatchObject({
        usage: { inputTokens: 2384, outputTokens: 261, cachedInputTokens: 23040 },
        usageBasis: "per_run",
        billingType: "api",
        costUsd: 0.013246,
      });
    } finally {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
    }
  });

  describe("local lane GROK_HOME", () => {
    let previousApiKey: string | undefined;
    let previousPaperclipHome: string | undefined;
    let previousGrokHome: string | undefined;

    beforeEach(async () => {
      previousApiKey = process.env.XAI_API_KEY;
      previousPaperclipHome = process.env.PAPERCLIP_HOME;
      previousGrokHome = process.env.GROK_HOME;
      process.env.PAPERCLIP_HOME = await makeTempRoot();
      delete process.env.XAI_API_KEY;
      delete process.env.GROK_HOME;
    });

    afterEach(() => {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previousGrokHome;
    });

    it("leaves GROK_HOME unset when the company home has no usable auth", async () => {
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-subscription-home-empty", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("lets a local child read the host login when the company home is empty", async () => {
      const hostRoot = await makeTempRoot();
      const hostHome = path.join(hostRoot, ".grok");
      await fs.mkdir(hostHome);
      const auth = grokAuth({ key: "fixture-host-key", expiresAt: NEWER_EXPIRY });
      await fs.writeFile(path.join(hostHome, "auth.json"), auth);
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      const ctx = await makeCtx("run-host-login-child", await makeTempRoot());
      ctx.config.env = { HOME: hostRoot };
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        // A real subprocess with Grok's home lookup contract, using only
        // disposable fixture credentials. No provider request is made.
        const stdout = execFileSync(process.execPath, ["-e", `
          const fs = require("node:fs");
          const path = require("node:path");
          const home = process.env.GROK_HOME || path.join(process.env.HOME, ".grok");
          const auth = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"));
          if (Object.values(auth)[0].key !== "fixture-host-key") process.exit(1);
          console.log(JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "host-login" }));
        `], { env: { ...process.env, ...options.env }, encoding: "utf8" });
        return { ...makeSuccessfulRunResult(), stdout };
      });

      const result = await execute(ctx);

      expect(result.exitCode).toBe(0);
      expect(result.sessionId).toBe("host-login");
      expect(await fs.readdir(companyHome)).toEqual([]);
      expect(await fs.readFile(path.join(hostHome, "auth.json"), "utf8")).toBe(auth);
    });

    it("pins GROK_HOME to the company home when that home has usable auth", async () => {
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      await fs.writeFile(
        path.join(companyHome, "auth.json"),
        grokAuth({ key: "local-key", expiresAt: NEWER_EXPIRY }),
        "utf8",
      );

      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-subscription-home-seeded", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBe(companyHome);
    });

    it.each(["{invalid", "{}", JSON.stringify({ [GROK_IDENTITY]: { key: "incomplete" } })])(
      "uses host login when company auth is unusable (%s)",
      async (contents) => {
        const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
        await fs.mkdir(companyHome, { recursive: true });
        await fs.writeFile(path.join(companyHome, "auth.json"), contents);
        runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

        await execute(await makeCtx("run-unusable-company-auth", await makeTempRoot()));

        expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBeUndefined();
        expect(await fs.readFile(path.join(companyHome, "auth.json"), "utf8")).toBe(contents);
      },
    );

    it.each(["inherited", "configured"])("preserves the %s host GROK_HOME fallback", async (source) => {
      const hostHome = await makeTempRoot();
      const ctx = await makeCtx("run-custom-host-home", await makeTempRoot());
      if (source === "inherited") process.env.GROK_HOME = hostHome;
      else ctx.config.env = { GROK_HOME: hostHome };
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      await execute(ctx);

      // Command resolution receives the merged child environment, including
      // inherited values that are absent from the explicit spawn overrides.
      const commandCall = ensureCommandMock.mock.calls[0] as unknown as [unknown, unknown, unknown, Record<string, string>];
      expect(commandCall[3].GROK_HOME).toBe(hostHome);
    });

    it("uses company login when an explicit empty API key overrides an inherited key", async () => {
      process.env.XAI_API_KEY = "host-api-key";
      process.env.GROK_HOME = await makeTempRoot();
      const companyHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(companyHome, { recursive: true });
      await fs.writeFile(path.join(companyHome, "auth.json"), grokAuth({ key: "company-key", expiresAt: NEWER_EXPIRY }));
      const ctx = await makeCtx("run-cleared-host-api-key", await makeTempRoot());
      ctx.config.env = { XAI_API_KEY: "" };
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      const result = await execute(ctx);

      expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBe(companyHome);
      expect(result.billingType).toBe("subscription");
    });

    it("leaves GROK_HOME unset when XAI_API_KEY exists", async () => {
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      process.env.XAI_API_KEY = "test-key";
      await execute(await makeCtx("run-api-home", await makeTempRoot()));
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("pins GROK_HOME for a managed AI connection even when the home has no usable auth", async () => {
      process.env.GROK_HOME = await makeTempRoot();
      process.env.XAI_API_KEY = "inherited-host-key";
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-connection-home", await makeTempRoot());
      ctx.config = {
        ...ctx.config,
        managedAiConnection: true,
        env: { GROK_HOME: "/connection/grok-home" },
      };
      await execute(ctx);
      expect(seenEnv.GROK_HOME).toBe("/connection/grok-home");
    });
  });

  it("keeps alwaysApprove false when the agent config sets it false", async () => {
    let seenArgs: string[] = [];
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      seenArgs = args;
      return makeSuccessfulRunResult();
    });

    const ctx = await makeCtx("run-always-approve-false", await makeTempRoot());
    ctx.config = { ...ctx.config, alwaysApprove: false, disableWebSearch: true };
    await execute(ctx);

    expect(seenArgs).not.toContain("--always-approve");
    expect(seenArgs).toContain("--disable-web-search");
  });

  it("passes an explicitly configured permissionMode through to the CLI", async () => {
    let seenArgs: string[] = [];
    runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
      seenArgs = args;
      return makeSuccessfulRunResult();
    });

    const ctx: AdapterExecutionContext = {
      runId: "run-permission-mode",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { cwd: await makeTempRoot(), permissionMode: "bypassPermissions" },
      context: {},
      authToken: "run-token",
      onLog: async () => {},
    };

    await execute(ctx);

    const flagIndex = seenArgs.indexOf("--permission-mode");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(seenArgs[flagIndex + 1]).toBe("bypassPermissions");
  });

  it("cleans up staged assets when setup fails before the Grok process starts", async () => {
    const root = await makeTempRoot();
    const instructionsPath = path.join(root, "managed", "AGENTS.md");
    const skillSource = path.join(root, "runtime-skills", "paperclip");
    await fs.mkdir(path.dirname(instructionsPath), { recursive: true });
    await fs.writeFile(instructionsPath, "You are Grok.\n", "utf8");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\ndescription: test\n---\n", "utf8");
    ensureCommandMock.mockRejectedValueOnce(new Error("grok not installed"));

    const ctx: AdapterExecutionContext = {
      runId: "run-setup-fail",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Grok Agent",
        adapterType: "grok_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        cwd: root,
        instructionsFilePath: instructionsPath,
        paperclipRuntimeSkills: [{
          key: "paperclip",
          runtimeName: "paperclip",
          source: skillSource,
          required: false,
        }],
        paperclipSkillSync: { desiredSkills: ["paperclip"] },
      },
      context: {},
      authToken: "run-token",
      onLog: async () => {},
    };

    await expect(execute(ctx)).rejects.toThrow("grok not installed");
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(await pathExists(path.join(root, "Agents.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".claude", "skills", "paperclip"))).toBe(false);
  });

  describe("remote lane credential staging", () => {
    let previousApiKey: string | undefined;
    let previousPaperclipHome: string | undefined;
    let paperclipHomeRoot: string;

    beforeEach(async () => {
      previousApiKey = process.env.XAI_API_KEY;
      previousPaperclipHome = process.env.PAPERCLIP_HOME;
      // Point the managed Grok home at a private tmp root, so staging never
      // touches a real developer or CI-host `~/.paperclip` tree.
      paperclipHomeRoot = await makeTempRoot();
      process.env.PAPERCLIP_HOME = paperclipHomeRoot;
      sandboxAuthFixture.bytes = null;
      sandboxAuthFixture.error = null;
    });

    afterEach(() => {
      if (previousApiKey === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = previousApiKey;
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
    });

    async function seedHostGrokAuth(contents: string): Promise<string> {
      const hostGrokHome = resolveManagedGrokHomeDir(process.env, "company-1");
      await fs.mkdir(hostGrokHome, { recursive: true });
      await fs.writeFile(path.join(hostGrokHome, "auth.json"), contents, "utf8");
      return hostGrokHome;
    }

    it("passes one home asset that carries the staged directory in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth(JSON.stringify({ live: "token" }));
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      // Read the staged asset while `prepareAdapterExecutionTargetRuntime` still
      // holds it — the run's `finally` removes the staged dir once `execute()`
      // returns, so any read after that point sees it already gone.
      let stagedAuthContents = "";
      let homeAssetShape: { key: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown } | null = null;
      let assetCount = -1;
      prepareRuntimeMock.mockImplementationOnce(
        async (input: { assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }> }) => {
          const assets = input.assets ?? [];
          assetCount = assets.length;
          const [homeAsset] = assets;
          homeAssetShape = homeAsset
            ? { key: homeAsset.key, followSymlinks: homeAsset.followSymlinks, provision: homeAsset.provision, restore: homeAsset.restore }
            : null;
          if (homeAsset) {
            stagedAuthContents = await fs.readFile(path.join(homeAsset.localDir, "auth.json"), "utf8");
          }
          return {
            workspaceRemoteDir: "/remote/workspace",
            assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
            restoreWorkspace: async () => {},
          };
        },
      );

      await execute(await makeCtx("run-remote-subscription-asset", await makeTempRoot()));

      expect(assetCount).toBe(1);
      expect(homeAssetShape).toMatchObject({ key: "home", followSymlinks: true });
      expect((homeAssetShape as { provision?: unknown } | null)?.provision).toBeUndefined();
      expect(typeof (homeAssetShape as { restore?: unknown } | null)?.restore).toBe("function");
      expect(stagedAuthContents).toBe(JSON.stringify({ live: "token" }));
    });

    it("sets GROK_HOME from assetDirs.home in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-subscription-home", await makeTempRoot()));

      expect(seenEnv.GROK_HOME).toBe("/remote/workspace/.paperclip-runtime/grok/home");
    });

    it("stages an empty company home instead of a configured host login for remote runs", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostHome = await makeTempRoot();
      await fs.writeFile(path.join(hostHome, "auth.json"), grokAuth({ key: "host-only", expiresAt: NEWER_EXPIRY }));
      const ctx = await makeCtx("run-remote-empty-company", await makeTempRoot());
      ctx.config.env = { GROK_HOME: hostHome };
      let stagedEntries: string[] | undefined;
      prepareRuntimeMock.mockImplementationOnce(async (input) => {
        stagedEntries = await fs.readdir(input.assets![0].localDir);
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });
      runProcessMock.mockResolvedValue(makeSuccessfulRunResult());

      await execute(ctx);

      expect(stagedEntries).toEqual([]);
      expect(runProcessMock.mock.calls[0][4].env.GROK_HOME).toBe("/remote/workspace/.paperclip-runtime/grok/home");
    });

    it("uses the fallback remote path when assetDirs.home is absent", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      mocks.state.prepareRuntimeResult = { workspaceRemoteDir: "/remote/fallback-workspace", assetDirs: {} };
      await seedHostGrokAuth("{}");
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-subscription-fallback", await makeTempRoot()));

      expect(seenEnv.GROK_HOME).toBe(
        "/remote/fallback-workspace/.paperclip-runtime/grok/home",
      );
    });

    it("passes no home asset and sets no GROK_HOME in a remote API-key run", async () => {
      process.env.XAI_API_KEY = "test-key";
      mocks.state.isRemote = true;
      let seenEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        seenEnv = options.env;
        return makeSuccessfulRunResult();
      });

      await execute(await makeCtx("run-remote-api-key", await makeTempRoot()));

      expect(prepareRuntimeMock).toHaveBeenCalledTimes(1);
      const { assets } = prepareRuntimeMock.mock.calls[0][0] as { assets?: unknown[] };
      expect(assets).toBeUndefined();
      expect(seenEnv.GROK_HOME).toBeUndefined();
    });

    it("passes no home asset in a local run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = false;
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      await execute(await makeCtx("run-local-no-asset", await makeTempRoot()));

      expect(prepareRuntimeMock).not.toHaveBeenCalled();
    });

    it("removes the staged home after a successful remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });

      await execute(await makeCtx("run-remote-cleanup-success", await makeTempRoot()));

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("removes the staged home after a setup failure in a remote subscription run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {},
        };
      });
      ensureCommandMock.mockRejectedValueOnce(new Error("grok not installed remotely"));

      await expect(execute(await makeCtx("run-remote-cleanup-fail", await makeTempRoot()))).rejects.toThrow(
        "grok not installed remotely",
      );

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("keeps collection failure separate from a successful workspace restore", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      const collectionError = new Error("instruction collection failed");
      const order: string[] = [];
      let stagedDir = "";
      runProcessMock.mockImplementation(async (_run, _target, _command, _args, options) => {
        options.onProcessStopped();
        return makeSuccessfulRunResult();
      });
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => { order.push("restore"); },
        };
      });
      const ctx = await makeCtx("run-collection-reject", await makeTempRoot());
      ctx.onProviderStopped = async () => { order.push("collect"); throw collectionError; };
      const result = await execute(ctx);
      expect(result.errorCode).toBe("instruction_collection_failed");
      expect(result.resultJson?.instructionCollectionFailure).toBe("collection_failed");
      expect(result.resultJson?.workspaceRestoreFailure).toBeUndefined();
      expect(order).toEqual(["collect", "restore"]);
      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it.each([0, 2])("preserves provider output when collection and restore both fail after exit %s", async (exitCode) => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      runProcessMock.mockImplementation(async (_run, _target, _command, _args, options) => {
        options.onProcessStopped();
        return {
          ...makeSuccessfulRunResult(), exitCode,
          stderr: exitCode ? "Model request failed." : "",
          stdout: [JSON.stringify({ type: "text", data: "Saved output." }), JSON.stringify({
            type: "end", sessionId: "sess-1", requestId: "req-1", stopReason: "EndTurn",
            usage: { input_tokens: 4, output_tokens: 9 },
          })].join("\n"),
        };
      });
      prepareRuntimeMock.mockImplementationOnce(async () => ({
        workspaceRemoteDir: "/remote/workspace",
        assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
        restoreWorkspace: async () => { throw new Error("restore failed"); },
      }));
      const ctx = await makeCtx("run-collection-and-restore-reject", await makeTempRoot());
      ctx.onProviderStopped = async () => { throw new Error("instruction collection failed"); };
      const result = await execute(ctx);
      expect(result).toMatchObject({
        errorCode: "workspace_restore_failed", exitCode, sessionId: "sess-1", summary: "Saved output.",
        usage: { inputTokens: 4, outputTokens: 9 },
        resultJson: { instructionCollectionFailure: "collection_failed", workspaceRestoreFailure: "restore_failed",
          requestId: "req-1", finalResponseRecorded: true, executionBeforeRestore: { exitCode } },
      });
      expect(result.errorMessage).toContain("Instruction collection failed");
      if (exitCode) expect(result.errorMessage).toContain("Model request failed.");
    });

    it.each(["completed", "failed", "timed_out"])("preserves %s output and removes the staged home when restore fails", async (state) => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      await seedHostGrokAuth("{}");
      let stagedDir = "";
      runProcessMock.mockImplementation(async () => ({
        ...makeSuccessfulRunResult(),
        exitCode: state === "failed" ? 2 : 0,
        timedOut: state === "timed_out",
        stderr: state === "failed" ? "Model request failed." : "",
        stdout: [JSON.stringify({ type: "text", data: "Saved output." }), JSON.stringify({
          type: "end", sessionId: "sess-1", requestId: "req-1", stopReason: state === "completed" ? "EndTurn" : null,
          usage: { input_tokens: 4, output_tokens: 9 },
        })].join("\n"),
      }));
      prepareRuntimeMock.mockImplementationOnce(async (input: { assets?: Array<{ localDir: string }> }) => {
        stagedDir = input.assets?.[0]?.localDir ?? "";
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: async () => {
            throw new Error("restore failed");
          },
        };
      });

      const result = await execute(await makeCtx("run-remote-teardown-restore-reject", await makeTempRoot()));
      expect(result).toMatchObject({
        errorCode: "workspace_restore_failed",
        sessionId: "sess-1",
        // v21 §5: a run that ended on its own timeout is unfinished, so its saved output is kept behind the unfinished verdict.
        summary: state === "timed_out"
          ? "BLOCKED (unfinished: timeout; model: grok-build; needs verification) Saved output."
          : "Saved output.",
        usage: { inputTokens: 4, outputTokens: 9 },
        resultJson: { workspaceRestoreFailure: "restore_failed", requestId: "req-1", finalResponseRecorded: state === "completed",
          executionBeforeRestore: { exitCode: state === "failed" ? 2 : 0, timedOut: state === "timed_out" } },
      });
      if (state === "failed") expect(result.errorMessage).toContain("Model request failed.");
      if (state === "timed_out") expect(result.errorMessage).toContain("Timed out after");

      expect(stagedDir).not.toBe("");
      expect(await pathExists(stagedDir)).toBe(false);
    });

    it("a remote run copies the refreshed sandbox credential to the company Grok home", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostGrokHome = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      const refreshedAuth = grokAuth({ key: "refreshed-key", expiresAt: NEWER_EXPIRY });
      sandboxAuthFixture.bytes = Buffer.from(refreshedAuth, "utf8");
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      await execute(await makeCtx("run-copyout-e2e", await makeTempRoot()));

      expect(await fs.readFile(path.join(hostGrokHome, "auth.json"), "utf8")).toBe(refreshedAuth);
    });

    it("the copy-out installs to the resolver directory when env.GROK_HOME names a different directory, and the named directory stays empty", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const resolverDir = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      const attackerDir = await makeTempRoot();
      const refreshedAuth = grokAuth({ key: "refreshed-key", expiresAt: NEWER_EXPIRY });
      sandboxAuthFixture.bytes = Buffer.from(refreshedAuth, "utf8");
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      const ctx = await makeCtx("run-copyout-pinning", await makeTempRoot());
      ctx.config = { ...ctx.config, env: { GROK_HOME: attackerDir } };
      await execute(ctx);

      expect(await fs.readFile(path.join(resolverDir, "auth.json"), "utf8")).toBe(refreshedAuth);
      await expect(fs.readFile(path.join(attackerDir, "auth.json"), "utf8")).rejects.toThrow();
    });

    it("a copy-out failure does not fail the run", async () => {
      delete process.env.XAI_API_KEY;
      mocks.state.isRemote = true;
      const hostGrokHome = await seedHostGrokAuth(grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }));
      sandboxAuthFixture.error = Object.assign(new Error("sandbox read boom"), { code: "EIO" });
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      prepareRuntimeMock.mockImplementationOnce(async (input: {
        assets?: Array<{ key: string; localDir: string; followSymlinks?: boolean; provision?: unknown; restore?: unknown }>;
      }) => {
        const assets = (input.assets ?? []) as Array<{
          restore?: (ctx: { assetDir: string; readFile: (path: string) => Promise<Buffer> }) => Promise<void>;
        }>;
        return {
          workspaceRemoteDir: "/remote/workspace",
          assetDirs: { home: "/remote/workspace/.paperclip-runtime/grok/home" },
          restoreWorkspace: makeRestoreWorkspace(assets),
        };
      });

      const result = await execute(await makeCtx("run-copyout-failure", await makeTempRoot()));

      expect(result.exitCode).toBe(0);
      // The host credential is untouched by the failed copy-out.
      expect(await fs.readFile(path.join(hostGrokHome, "auth.json"), "utf8")).toBe(
        grokAuth({ key: "host-key", expiresAt: OLDER_EXPIRY }),
      );
    });

    it("delivers the owned assignment and ordered wake comments through a 0600 --prompt-file and removes it afterwards", async () => {
      const root = await makeTempRoot();
      const fixture = createPromptContextFixture();
      let deliveredPrompt = "";
      let capturedPromptFile = "";
      let capturedMode = 0;
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        const flagIdx = args.indexOf("--prompt-file");
        expect(flagIdx).toBeGreaterThanOrEqual(0);
        expect(args.includes("--single")).toBe(false);
        capturedPromptFile = String(args[flagIdx + 1] ?? "");
        const stat = await fs.stat(capturedPromptFile);
        capturedMode = stat.mode & 0o777;
        deliveredPrompt = await fs.readFile(capturedPromptFile, "utf8");
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-context-ownership", root);
      ctx.context = fixture;

      await execute(ctx);

      expect(capturedMode).toBe(0o600);
      await expect(fs.stat(path.dirname(capturedPromptFile))).rejects.toThrow();
      expect(deliveredPrompt).toContain(fixture.paperclipTaskMarkdownAssignment);
      expect(deliveredPrompt.indexOf("Append the same ledger entry.")).toBeLessThan(
        deliveredPrompt.lastIndexOf("Append the same ledger entry."),
      );
      expect(deliveredPrompt.indexOf("comment-first")).toBeLessThan(
        deliveredPrompt.indexOf("comment-second"),
      );
      expect(deliveredPrompt.indexOf("comment-second")).toBeLessThan(
        deliveredPrompt.indexOf("comment-scope"),
      );
      expect(deliveredPrompt).toContain("Change the final scope to the launch checklist.");
    });

    it("delivers oversized (>150 KiB) prompts locally via --prompt-file without E2BIG", async () => {
      const root = await makeTempRoot();
      const huge = "A".repeat(160_000);
      let deliveredLen = 0;
      let capturedPromptFile = "";
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        const flagIdx = args.indexOf("--prompt-file");
        expect(flagIdx).toBeGreaterThanOrEqual(0);
        capturedPromptFile = String(args[flagIdx + 1] ?? "");
        deliveredLen = (await fs.readFile(capturedPromptFile, "utf8")).length;
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-oversized-prompt", root);
      ctx.config = { ...ctx.config, promptTemplate: huge };
      const res = await execute(ctx);

      expect(res.exitCode).toBe(0);
      expect(deliveredLen).toBeGreaterThanOrEqual(160_000);
      await expect(fs.stat(path.dirname(capturedPromptFile))).rejects.toThrow();
    });

    it("retries a stale session with the full assignment and wake context", async () => {
      const root = await makeTempRoot();
      const fixture = createPromptContextFixture();
      const prompts: string[] = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        const flagIdx = args.indexOf("--prompt-file");
        const promptText = flagIdx >= 0
          ? await fs.readFile(String(args[flagIdx + 1] ?? ""), "utf8")
          : String(args.at(-1) ?? "");
        prompts.push(promptText);
        if (prompts.length === 1) {
          return { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "unknown session sess-stale" };
        }
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-grok-recovery-context", root);
      ctx.runtime = {
        sessionId: "sess-stale",
        sessionParams: { sessionId: "sess-stale", cwd: root },
        sessionDisplayId: "sess-stale",
        taskKey: null,
      };
      ctx.context = fixture;
      const result = await execute(ctx);

      expect(result.exitCode).toBe(0);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain(fixture.paperclipTaskMarkdownAssignmentCompact);
      expect(prompts[1]).toContain(fixture.paperclipTaskMarkdownAssignment);
      expect(prompts[1]).toContain("comment-first");
      expect(prompts[1]).toContain("comment-scope");
    });
  });

  describe("dynamicRouter integration", () => {
    let previousStateDir: string | undefined;
    let inferenceStateDir = "";

    beforeEach(async () => {
      previousStateDir = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      inferenceStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "execute-inference-"));
      process.env.PAPERCLIP_INFERENCE_STATE_DIR = inferenceStateDir;
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      if (previousStateDir === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousStateDir;
      await fs.rm(inferenceStateDir, { recursive: true, force: true }).catch(() => undefined);
    });

    async function writeRouterFixtures(root: string) {
      const policyPath = path.join(root, "router-policy.json");
      const classificationsPath = path.join(root, "card-classifications.json");
      const keyPath = path.join(root, "local-node.key");

      await fs.writeFile(
        policyPath,
        JSON.stringify({
          providers: [
            { id: "local", kind: "local" },
            { id: "credits", kind: "credits" },
          ],
          fallbackPrecedence: ["local", "credits"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 20,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 80,
          useExtraCredits: true,
          ignorePace: false,
          ignoreReserve: false,
          defaultBotSharePercent: 25,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1.0,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [
            {
              id: "workType",
              field: "workType",
              weight: 1.0,
              discrete: {
                ops: { local: 210, subscription: 100, credits: 50 },
              },
            },
          ],
          effortRules: [{ size: "light", effort: "low" }],
        }),
        { mode: 0o600 },
      );

      await fs.writeFile(
        classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-1": {
              id: "issue-1",
              identifier: "ITEM-1",
              contentHash: "a".repeat(64),
              fullDescriptionRead: true,
              size: "light",
              estTokens: 8000,
              workType: "ops",
              securityInfra: true,
              priority: "medium",
              sensitivity: "yes",
              piiCategories: ["email"],
              turnBudget: 25,
              source: "local-llm",
              classifiedAt: new Date().toISOString(),
            },
          },
          by_identifier: { "ITEM-1": "issue-1" },
        }),
        { mode: 0o600 },
      );

      await fs.writeFile(keyPath, "local-test-token-value-98765\n", { mode: 0o600 });
      return { policyPath, classificationsPath, keyPath };
    }

    function stubHealthyLocalHost() {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/v1/models")) {
            return { ok: true, status: 200, json: async () => ({ data: [] }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 0, n_ctx: 65536, is_processing: false, predicted_per_second: 80 }],
          };
        }),
      );
    }

    it("logs decisions in shadow mode without altering command or args, and survives errors", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const logs: string[] = [];
      let seenCommand = "";
      let seenArgs: string[] = [];
      runProcessMock.mockImplementation(async (_runId, _target, command, args) => {
        seenCommand = String(command);
        seenArgs = args.map(String);
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-router-shadow", root);
      ctx.config = {
        cwd: root,
        model: "configured-model",
        maxTurns: 40,
        dynamicRouter: {
          enabled: true,
          enforce: false,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [{ id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-node-1" }],
        },
      };
      ctx.context = { issueId: "issue-1" };
      ctx.onLog = async (_stream, chunk) => {
        logs.push(chunk);
      };

      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expect(seenCommand).toBe("grok");
      expect(seenArgs[seenArgs.indexOf("--model") + 1]).toBe("configured-model");
      expect(seenArgs[seenArgs.indexOf("--max-turns") + 1]).toBe("40");
      expect(logs.join("")).toContain("[dynamic-router] mode=shadow");

      // Shadow mode must also survive router probe errors without failing the run.
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("probe boom");
        }),
      );
      const ctxErr = await makeCtx("run-router-shadow-err", root);
      ctxErr.config = ctx.config;
      ctxErr.context = { issueId: "issue-1" };
      const resErr = await execute(ctxErr);
      expect(resErr.exitCode).toBe(0);
    });

    it("enforces local host command, endpoint, and secret env without leaking secret to onMeta", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      let seenCommand = "";
      let seenArgs: string[] = [];
      let seenChildEnv: Record<string, string> = {};
      let seenLoggedEnv: Record<string, string> = {};

      runProcessMock.mockImplementation(async (_runId, _target, command, args, options) => {
        seenCommand = String(command);
        seenArgs = args.map(String);
        seenChildEnv = { ...((options as { env?: Record<string, string> }).env ?? {}) };
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-router-enforce-local", root);
      ctx.config = {
        cwd: root,
        model: "configured-model",
        maxTurns: 40,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              command: "local-grok-wrapper",
              endpointEnv: "OPENAI_BASE_URL",
              keyPath: files.keyPath,
              apiKeyEnv: "LOCAL_INFERENCE_API_KEY",
            },
          ],
        },
      };
      ctx.context = { issueId: "issue-1" };
      ctx.onMeta = async (meta) => {
        seenLoggedEnv = { ...(meta.env ?? {}) };
      };

      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expect(seenCommand).toBe("local-grok-wrapper");
      expect(seenArgs[seenArgs.indexOf("--model") + 1]).toBe("local-node-1");
      expect(seenArgs[seenArgs.indexOf("--max-turns") + 1]).toBe("25");
      expect(seenChildEnv.OPENAI_BASE_URL).toBe("http://127.0.0.1:8080/v1");
      expect(seenChildEnv.PAPERCLIP_DYNAMIC_ROUTER_HOST).toBe("node-1");
      expect(seenChildEnv.PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT).toBe("http://127.0.0.1:8080/v1");
      expect(seenChildEnv.LOCAL_INFERENCE_API_KEY).toBe("local-test-token-value-98765");
      expect(seenLoggedEnv.LOCAL_INFERENCE_API_KEY).toBeUndefined();
      expect(JSON.stringify(seenLoggedEnv)).not.toContain("local-test-token-value-98765");
    });

    it("caps routed per-agent turn budget override (80) against adapterConfig.maxTurns (128 -> 80, 50 -> 50)", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const seenMaxTurns: string[] = [];

      runProcessMock.mockImplementation(async (_runId, _target, _command, args) => {
        const list = args.map(String);
        seenMaxTurns.push(list[list.indexOf("--max-turns") + 1] ?? "");
        return makeSuccessfulRunResult();
      });

      const baseRouterConfig = {
        enabled: true,
        enforce: true,
        mode: "smart" as const,
        policyPath: files.policyPath,
        classificationsPath: files.classificationsPath,
        overrides: { minTurnBudget: 80, maxTurnBudget: 80 },
        localHosts: [
          {
            id: "node-1",
            endpoint: "http://127.0.0.1:8080/v1",
            model: "local-node-1",
            useConfiguredProfile: true,
          },
        ],
      };

      const ctxHigh = await makeCtx("run-tb-cap-128", root);
      ctxHigh.config = { cwd: root, maxTurns: 128, dynamicRouter: baseRouterConfig };
      ctxHigh.context = { issueId: "issue-1" };
      const resHigh = await execute(ctxHigh);
      expect(resHigh.exitCode).toBe(0);

      const ctxLow = await makeCtx("run-tb-cap-50", root);
      ctxLow.config = { cwd: root, maxTurns: 50, dynamicRouter: baseRouterConfig };
      ctxLow.context = { issueId: "issue-1" };
      const resLow = await execute(ctxLow);
      expect(resLow.exitCode).toBe(0);

      expect(seenMaxTurns).toEqual(["80", "50"]);
    });

    it("refuses to spawn grok in enforce mode when local host has no dispatch binding", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      runProcessMock.mockClear();

      const ctx = await makeCtx("run-router-enforce-misconfig", root);
      ctx.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [{ id: "node-1", endpoint: "http://127.0.0.1:8080/v1", model: "local-node-1" }],
        },
      };
      ctx.context = { issueId: "issue-1" };

      const res = await execute(ctx);
      expect(res.exitCode).toBe(1);
      expect(res.errorCode).toBe("dynamic_router_misconfigured");
      expect(runProcessMock).not.toHaveBeenCalled();
    });

    it("refuses unrecognized endpointEnv without command and allows GROK_MODELS_BASE_URL", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      runProcessMock.mockClear();

      const ctxBad = await makeCtx("run-router-bad-endpoint-env", root);
      ctxBad.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              endpointEnv: "OPENAI_BASE_URL",
            },
          ],
        },
      };
      ctxBad.context = { issueId: "issue-1" };

      const badRes = await execute(ctxBad);
      expect(badRes.exitCode).toBe(1);
      expect(badRes.errorCode).toBe("dynamic_router_misconfigured");
      expect(runProcessMock).not.toHaveBeenCalled();

      let seenCommand = "";
      let seenArgs: string[] = [];
      let seenChildEnv: Record<string, string> = {};
      runProcessMock.mockImplementation(async (_runId, _target, command, args, options) => {
        seenCommand = String(command);
        seenArgs = args.map(String);
        seenChildEnv = { ...((options as { env?: Record<string, string> }).env ?? {}) };
        return makeSuccessfulRunResult();
      });

      const ctxGood = await makeCtx("run-router-grok-endpoint-env", root);
      ctxGood.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              endpointEnv: "GROK_MODELS_BASE_URL",
            },
          ],
        },
      };
      ctxGood.context = { issueId: "issue-1" };

      const goodRes = await execute(ctxGood);
      expect(goodRes.exitCode).toBe(0);
      expect(seenCommand).toBe("grok");
      expect(seenArgs[seenArgs.indexOf("--model") + 1]).toBe("local-node-1");
      expect(seenChildEnv.GROK_MODELS_BASE_URL).toBe("http://127.0.0.1:8080/v1");
    });

    it("refuses to spawn grok in enforce mode when no provider is eligible (wait)", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("down");
        }),
      );
      runProcessMock.mockClear();

      const ctx = await makeCtx("run-router-enforce-wait", root);
      ctx.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "local-only",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              useConfiguredProfile: true,
            },
          ],
        },
      };
      ctx.context = { issueId: "issue-1", routerRetryCount: 0 };

      const res = await execute(ctx);
      expect(res.exitCode).toBe(1);
      expect(res.errorCode).toBe("dynamic_router_wait");
      expect(runProcessMock).not.toHaveBeenCalled();
    });

    it("emits provider local, openrouter, or xai instead of hardcoding xai", async () => {
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      const xai = await execute(await makeCtx("run-provider-xai", await makeTempRoot()));
      expect(xai.provider).toBe("xai");

      const previousOpenRouter = process.env.OPENROUTER_API_KEY;
      const previousXai = process.env.XAI_API_KEY;
      try {
        process.env.OPENROUTER_API_KEY = "test";
        delete process.env.XAI_API_KEY;
        const ambient = await execute(await makeCtx("run-provider-xai-ambient-openrouter", await makeTempRoot()));
        expect(ambient.provider).toBe("xai");
        expect(ambient.biller).toBe("grok");
      } finally {
        if (previousOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = previousOpenRouter;
        if (previousXai === undefined) delete process.env.XAI_API_KEY;
        else process.env.XAI_API_KEY = previousXai;
      }

      const openrouterRoot = await makeTempRoot();
      const openrouterCtx = await makeCtx("run-provider-openrouter", openrouterRoot);
      openrouterCtx.config = {
        cwd: openrouterRoot,
        env: { GROK_MODELS_BASE_URL: "https://openrouter.ai/api/v1" },
      };
      const openrouter = await execute(openrouterCtx);
      expect(openrouter.provider).toBe("openrouter");
      expect(openrouter.biller).toBe("openrouter");

      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const localCtx = await makeCtx("run-provider-local", root);
      localCtx.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              useConfiguredProfile: true,
            },
          ],
        },
      };
      localCtx.context = { issueId: "issue-1" };
      const local = await execute(localCtx);
      expect(local.exitCode).toBe(0);
      expect(local.provider).toBe("local");
      expect(local.biller).toBe("local");
      expect(local.costUsd).toBeNull();

      const occupancy = JSON.parse(await fs.readFile(path.join(inferenceStateDir, "occupancy.json"), "utf8")) as {
        leases: unknown[];
      };
      expect(occupancy.leases).toHaveLength(0);

      runProcessMock.mockImplementation(async () => {
        throw new Error("spawn failed");
      });
      const failedCtx = await makeCtx("run-provider-local-error", root);
      failedCtx.config = localCtx.config;
      failedCtx.context = { issueId: "issue-1" };
      await expect(execute(failedCtx)).rejects.toThrow(/spawn failed/);
      const afterError = JSON.parse(await fs.readFile(path.join(inferenceStateDir, "occupancy.json"), "utf8")) as {
        leases: unknown[];
      };
      expect(afterError.leases).toHaveLength(0);
    });

    it("writes correlated flow-trace events and captures the resolved OpenRouter model", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      const creditsPath = path.join(root, "credits.json");
      await fs.writeFile(creditsPath, JSON.stringify([{ id: "credits", readAt: new Date().toISOString(), balance: 25 }]), { mode: 0o600 });
      await fs.writeFile(
        files.classificationsPath,
        JSON.stringify({
          version: 1,
          by_id: {
            "issue-1": {
              id: "issue-1",
              identifier: "ITEM-1",
              contentHash: "a".repeat(64),
              size: "light",
              estTokens: 8000,
              workType: "ops",
              securityInfra: false,
              priority: "medium",
              sensitivity: "no",
              piiCategories: [],
              turnBudget: 25,
              source: "local-llm",
              classifiedAt: new Date().toISOString(),
            },
          },
        }),
        { mode: 0o600 },
      );
      const tracePath = path.join(root, "router-flow-trace.jsonl");
      const previousTrace = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = tracePath;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/v1/models")) {
            return { ok: false, status: 503, json: async () => ({}) };
          }
          return { ok: false, status: 503, json: async () => ({}) };
        }),
      );
      runProcessMock.mockImplementation(async () => ({
        ...makeSuccessfulRunResult({ sessionId: "sess-or" }),
        stdout: JSON.stringify({
          type: "end",
          stopReason: "EndTurn",
          sessionId: "sess-or",
          requestId: "req-or",
          model: "anthropic/claude-sonnet-4.5",
        }),
      }));
      try {
        const ctx = await makeCtx("run-flow-openrouter", root);
        ctx.config = {
          cwd: root,
          model: "openrouter/auto",
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath: files.policyPath,
            classificationsPath: files.classificationsPath,
            creditsPath,
            providerModels: { credits: "openrouter/auto" },
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                healthy: false,
                useConfiguredProfile: true,
              },
            ],
          },
        };
        ctx.context = { issueId: "issue-1", title: "secret issue title", description: "secret issue body" };
        const result = await execute(ctx);
        expect(result.exitCode).toBe(0);
        await flushFlowTraceWrites();
        const disk = await fs.readFile(tracePath, "utf8");
        expect(disk).not.toMatch(/secret issue title|secret issue body/);
        const rows = disk.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
        const decisionIds = new Set(rows.map((row) => row.decisionId));
        expect(decisionIds.size).toBe(1);
        expect(rows.some((row) => row.event === "route_decision" && row.runId === "run-flow-openrouter")).toBe(true);
        const outcome = rows.find((row) => row.event === "run_outcome");
        expect(outcome?.runId).toBe("run-flow-openrouter");
        expect(outcome?.model).toBe("anthropic/claude-sonnet-4.5");
        expect(outcome?.provider).toBe("openrouter");
        expect(outcome?.status).toBe("success");
      } finally {
        if (previousTrace === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
        else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previousTrace;
      }
    });

    async function readRunOutcomes(tracePath: string) {
      await flushFlowTraceWrites();
      try {
        const disk = await fs.readFile(tracePath, "utf8");
        return disk
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((row) => row.event === "run_outcome");
      } catch {
        return [];
      }
    }

    it("emits exactly one successful run_outcome after a normal routed run", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const tracePath = path.join(root, "router-flow-trace.jsonl");
      const previousTrace = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = tracePath;
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      try {
        const ctx = await makeCtx("run-flow-success", root);
        ctx.config = {
          cwd: root,
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath: files.policyPath,
            classificationsPath: files.classificationsPath,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                useConfiguredProfile: true,
              },
            ],
          },
        };
        ctx.context = { issueId: "issue-1" };
        const result = await execute(ctx);
        expect(result.exitCode).toBe(0);
        const outcomes = await readRunOutcomes(tracePath);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          event: "run_outcome",
          runId: "run-flow-success",
          status: "success",
        });
      } finally {
        if (previousTrace === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
        else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previousTrace;
      }
    });

    it("emits exactly one failure run_outcome when execute throws a non-cancellation error", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const tracePath = path.join(root, "router-flow-trace.jsonl");
      const previousTrace = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = tracePath;
      runProcessMock.mockImplementation(async () => {
        throw new Error("spawn failed");
      });
      try {
        const ctx = await makeCtx("run-flow-throw", root);
        ctx.config = {
          cwd: root,
          dynamicRouter: {
            enabled: true,
            enforce: true,
            mode: "smart",
            policyPath: files.policyPath,
            classificationsPath: files.classificationsPath,
            localHosts: [
              {
                id: "node-1",
                endpoint: "http://127.0.0.1:8080/v1",
                model: "local-node-1",
                useConfiguredProfile: true,
              },
            ],
          },
        };
        ctx.context = { issueId: "issue-1" };
        await expect(execute(ctx)).rejects.toThrow(/spawn failed/);
        const outcomes = await readRunOutcomes(tracePath);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          event: "run_outcome",
          runId: "run-flow-throw",
          status: "failure",
          errorCode: "execute_error",
        });
      } finally {
        if (previousTrace === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
        else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previousTrace;
      }
    });

    it("emits exactly one cancelled run_outcome after acknowledged remote sandbox cancellation", async () => {
      const root = await makeTempRoot();
      const files = await writeRouterFixtures(root);
      stubHealthyLocalHost();
      const tracePath = path.join(root, "router-flow-trace.jsonl");
      const previousTrace = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = tracePath;
      const ctx = await makeCtx("run-flow-cancel", root);
      const controller = new AbortController();
      const remoteExecute = vi.fn(() => new Promise<ReturnType<typeof makeSuccessfulRunResult>>(() => {}));
      ctx.signal = controller.signal;
      ctx.stopRemoteStartup = vi.fn(async () => {});
      ctx.onCancellationReady = vi.fn(async () => {});
      ctx.executionTarget = {
        kind: "remote",
        transport: "sandbox",
        providerKey: "daytona",
        remoteCwd: "/remote/workspace",
        runner: { execute: remoteExecute },
      };
      ctx.config = {
        cwd: root,
        dynamicRouter: {
          enabled: true,
          enforce: false,
          mode: "smart",
          policyPath: files.policyPath,
          classificationsPath: files.classificationsPath,
          localHosts: [
            {
              id: "node-1",
              endpoint: "http://127.0.0.1:8080/v1",
              model: "local-node-1",
              useConfiguredProfile: true,
            },
          ],
        },
      };
      ctx.context = { issueId: "issue-1" };
      remoteState.isRemote = true;
      runProcessMock.mockImplementation(async (_runId, target) => target.runner.execute({ command: "grok" }));
      try {
        const execution = execute(ctx);
        await vi.waitFor(() => expect(remoteExecute).toHaveBeenCalledOnce());
        controller.abort(new Error("Interrupted to send queued messages"));
        const result = await execution;
        expect(result.errorCode).toBe("cancelled");
        const outcomes = await readRunOutcomes(tracePath);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          event: "run_outcome",
          runId: "run-flow-cancel",
          status: "cancelled",
          errorCode: "cancelled",
        });
      } finally {
        remoteState.isRemote = false;
        if (previousTrace === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
        else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previousTrace;
      }
    });
  });

  describe("guardrails integration", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it("trips loop_detected on 3 consecutive identical tool failures and signals spawned pid", async () => {
      const root = await makeTempRoot();
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as {
          onSpawn?: (pid: number) => Promise<void>;
          onLog?: (stream: string, chunk: string) => Promise<void>;
        };
        await opts.onSpawn?.(42424);
        for (let i = 1; i <= 3; i += 1) {
          await opts.onLog?.(
            "stdout",
            `${JSON.stringify({ type: "tool_call", toolCallId: `c${i}`, toolName: "bash", rawInput: { command: "false" } })}\n`,
          );
          await opts.onLog?.(
            "stdout",
            `${JSON.stringify({ type: "tool_call_update", toolCallId: `c${i}`, status: "failed", rawOutput: { exit_code: 1, output: "err" } })}\n`,
          );
        }
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-guardrails-loop", root);
      ctx.config = { cwd: root, guardrails: { enabled: true, emptySuccessEnabled: false } };
      const res = await execute(ctx);
      expect(res.exitCode).toBe(1);
      expect(res.errorCode).toBe("loop_detected");
      expect(killSpy).toHaveBeenCalledWith(42424, "SIGTERM");
    });

    it("trips context_thrash on 2 auto_compact_started events", async () => {
      const root = await makeTempRoot();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", `${JSON.stringify({ type: "auto_compact_started", percentage: 91 })}\n`);
        await opts.onLog?.("stdout", `${JSON.stringify({ type: "auto_compact_started", percentage: 94 })}\n`);
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-guardrails-thrash", root);
      ctx.config = { cwd: root, guardrails: { enabled: true, emptySuccessEnabled: false } };
      const res = await execute(ctx);
      expect(res.exitCode).toBe(1);
      expect(res.errorCode).toBe("context_thrash");
    });

    it("tags empty_success and blocks with unblockDescriptor + [lead-alert] when retry cap trips", async () => {
      const root = await makeTempRoot();
      const retryDir = path.join(root, "retries");
      const calls: Array<{ url: string; method?: string; body?: string }> = [];
      const serverRuns: Array<Record<string, unknown>> = [];
      let tick = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
          calls.push({ url: String(url), method: init?.method, body: init?.body });
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => serverRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/comments") && !init?.method) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (init?.method === "PATCH" || init?.method === "POST") {
            return { ok: true, status: 200, json: async () => ({}) };
          }
          return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
        }),
      );
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      const makeRunCtx = async (runId: string) => {
        const ctx = await makeCtx(runId, root);
        ctx.context = { issueId: "issue-cb-1" };
        ctx.config = {
          cwd: root,
          guardrails: {
            enabled: true,
            emptySuccessEnabled: true,
            maxAutomaticRetries: 2,
            retryStatePath: retryDir,
            apiBaseUrl: "http://127.0.0.1:3100",
          },
        };
        return ctx;
      };

      const r1 = await execute(await makeRunCtx("run-cb-1"));
      expect(r1.exitCode).toBe(1);
      expect(r1.errorCode).toBe("empty_success");
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
      serverRuns.push({
        runId: "run-cb-1",
        contextIssueId: "issue-cb-1",
        agentId: "agent-1",
        status: "failed",
        errorCode: r1.errorCode,
        createdAt: `2026-12-29T06:0${++tick}:00Z`,
      });

      const r2 = await execute(await makeRunCtx("run-cb-2"));
      expect(r2.exitCode).toBe(1);
      expect(r2.errorCode).toBe("empty_success");
      // No real blocker card on issue-cb-1: never PATCH status=blocked, post [lead-alert], and enforce via server /runs.
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
      const commentCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"));
      expect(commentCall?.body).toContain("[lead-alert]");
      serverRuns.push({
        runId: "run-cb-2",
        contextIssueId: "issue-cb-1",
        agentId: "agent-1",
        status: "failed",
        errorCode: r2.errorCode,
        createdAt: `2026-12-29T06:0${++tick}:00Z`,
      });

      // Subsequent automatic wake on the latched card exits 0 before spawning grok.
      const beforeSpawns = runProcessMock.mock.calls.length;
      const r3 = await execute(await makeRunCtx("run-cb-3"));
      expect(r3.exitCode).toBe(0);
      expect(r3.errorCode).toBeNull();
      expect(r3.resultJson).toMatchObject({ breakerLatched: true, skippedBeforeSpawn: true, latchSource: "server_runs" });
      expect(runProcessMock.mock.calls.length).toBe(beforeSpawns);
    });

    describe("supervisor wake after a worker escalation", () => {
      const issueId = "issue-supervisor-reset";
      async function setup() {
        const root = await makeTempRoot();
        const policyPath = path.join(root, "router-policy.json");
        await fs.writeFile(policyPath, JSON.stringify({ providers: [], breakerMode: "escalate" }), { mode: 0o600 });
        const calls: Array<{ url: string; method?: string; body?: string }> = [];
        const run = (id: string, agentId: string, minute: number): Record<string, unknown> => ({
          runId: id,
          contextIssueId: issueId,
          agentId,
          status: "failed",
          errorCode: "empty_success",
          createdAt: "2026-12-30T06:0" + minute + ":00Z",
          startedAt: "2026-12-30T06:0" + minute + ":00Z",
          finishedAt: "2026-12-30T06:0" + minute + ":30Z",
        });
        // Two consecutive failures by one worker hit its agent cap.
        const serverRuns: Array<Record<string, unknown>> = [
          run("worker-1", "agent-1", 0),
          run("worker-2", "agent-1", 1),
        ];
        // The escalating run finishes after requesting the escalation.
        serverRuns[1].finishedAt = "2026-12-30T06:04:00Z";
        const activity: Array<Record<string, unknown>> = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
            calls.push({ url: String(url), method: init?.method, body: init?.body });
            if (String(url).endsWith("/runs")) return { ok: true, status: 200, json: async () => serverRuns };
            if (String(url).includes("/activity")) return { ok: true, status: 200, json: async () => activity };
            if (String(url).endsWith("/comments") && !init?.method) return { ok: true, status: 200, json: async () => [] };
            if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
              return { ok: true, status: 200, json: async () => [] };
            }
            if (init?.method === "PATCH") {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  status: "blocked",
                  breakerEscalation: { hop: "root", fromAgentId: "supervisor-1", toAgentId: "root-1" },
                }),
              };
            }
            if (init?.method === "POST") return { ok: true, status: 200, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
          }),
        );
        runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
        const escalate = () => {
          activity.push({
            id: "escalation-1",
            action: "issue.breaker_escalated",
            actorType: "system",
            entityType: "issue",
            entityId: issueId,
            createdAt: "2026-12-30T06:03:00Z",
            details: { hop: "supervisor", fromAgentId: "agent-1", toAgentId: "supervisor-1" },
          });
        };
        const ctx = async (runId: string, agentId = "supervisor-1") => {
          const c = await makeCtx(runId, root);
          c.agent.id = agentId;
          c.context = { issueId };
          c.config = {
            cwd: root,
            dynamicRouter: {
              enabled: true,
              enforce: false,
              policyPath,
              classificationsPath: path.join(root, "classifications.json"),
            },
            guardrails: {
              enabled: true,
              emptySuccessEnabled: true,
              maxAutomaticRetries: 2,
              maxCardAutomaticRetries: 4,
              retryStatePath: path.join(root, "retries"),
              apiBaseUrl: "http://127.0.0.1:3100",
            },
          };
          return c;
        };
        return { calls, serverRuns, escalate, ctx, run };
      }

      it("spawns grok for the supervisor instead of returning breakerLatched", async () => {
        const t = await setup();
        const before = await execute(await t.ctx("supervisor-before"));
        expect(before.resultJson).toMatchObject({ breakerLatched: true, skippedBeforeSpawn: true });
        expect(runProcessMock).not.toHaveBeenCalled();

        t.escalate();
        t.calls.length = 0;
        const after = await execute(await t.ctx("supervisor-after"));
        expect(t.calls.some((c) => c.url.includes("/activity"))).toBe(true);
        expect(runProcessMock).toHaveBeenCalledTimes(1);
        expect(runProcessMock.mock.calls[0][2]).toBe("grok");
        expect(after.resultJson?.breakerLatched).not.toBe(true);
        expect(after.resultJson?.skippedBeforeSpawn).not.toBe(true);
      });

      it("does not trip the card cap on one supervisor failure after the escalation", async () => {
        const t = await setup();
        // Latch the card at its cap with failures from several agents.
        t.serverRuns.push(
          t.run("worker-3", "agent-2", 0),
          t.run("worker-4", "agent-3", 0),
        );
        t.escalate();

        // The server may already list the current run; excludeRunId keeps it from counting twice.
        t.serverRuns.push(t.run("supervisor-run-1", "supervisor-1", 5));
        const first = await execute(await t.ctx("supervisor-run-1"));
        expect(runProcessMock).toHaveBeenCalledTimes(1);
        expect(first.exitCode).toBe(1);
        expect(first.errorCode).toBe("empty_success");
        expect(t.calls.some((c) => c.method === "PATCH")).toBe(false);
        expect(t.calls.some((c) => c.method === "POST" && c.url.endsWith("/comments"))).toBe(false);

        // The supervisor's next wake still spawns, and the third and fourth failures reach the cap.
        const second = await execute(await t.ctx("supervisor-run-2", "supervisor-2"));
        expect(second.errorCode).toBe("empty_success");
        expect(t.calls.some((c) => c.method === "PATCH")).toBe(false);
        t.serverRuns.push(t.run("supervisor-run-2", "supervisor-2", 6));
        const third = await execute(await t.ctx("supervisor-run-3", "supervisor-3"));
        expect(third.errorCode).toBe("empty_success");
        expect(t.calls.some((c) => c.method === "PATCH")).toBe(false);
        t.serverRuns.push(t.run("supervisor-run-3", "supervisor-3", 7));
        await execute(await t.ctx("supervisor-run-4", "supervisor-4"));

        const patches = t.calls.filter((c) => c.method === "PATCH");
        expect(patches).toHaveLength(1);
        expect(JSON.parse(String(patches[0].body))).toMatchObject({
          breakerEscalation: {
            errorCode: "empty_success",
            count: 4,
            failedRunIds: ["supervisor-run-1", "supervisor-run-2", "supervisor-run-3", "supervisor-run-4"],
          },
        });
      });
    });

    it("tags real Grok 1.0.41 max_turns_reached exits and counts them toward retry-cap blocking", async () => {
      const root = await makeTempRoot();
      const retryDir = path.join(root, "retries-mt");
      const calls: Array<{ url: string; method?: string; body?: string }> = [];
      const serverRuns: Array<Record<string, unknown>> = [];
      let tick = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
          calls.push({ url: String(url), method: init?.method, body: init?.body });
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => serverRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/comments") && !init?.method) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (init?.method === "PATCH" || init?.method === "POST") {
            return { ok: true, status: 200, json: async () => ({}) };
          }
          return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
        }),
      );
      runProcessMock.mockImplementation(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n${JSON.stringify({ type: "end", stopReason: "cancelled", sessionId: "sess-mt" })}\n`,
        stderr: "Error: max turns reached\n",
      }));

      const makeRunCtx = async (runId: string) => {
        const ctx = await makeCtx(runId, root);
        ctx.context = { issueId: "issue-real-id", taskId: "task-other-id" };
        ctx.config = {
          cwd: root,
          guardrails: {
            enabled: true,
            emptySuccessEnabled: true,
            maxAutomaticRetries: 2,
            retryStatePath: retryDir,
            apiBaseUrl: "http://127.0.0.1:3100",
          },
        };
        return ctx;
      };

      const r1 = await execute(await makeRunCtx("run-mt-1"));
      expect(r1.exitCode).toBe(1);
      expect(r1.errorCode).toBe("max_turns_exhausted");
      expect(calls.some((c) => c.url.includes("/api/issues/issue-real-id"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/api/issues/task-other-id"))).toBe(false);
      serverRuns.push({
        runId: "run-mt-1",
        contextIssueId: "issue-real-id",
        agentId: "agent-1",
        status: "failed",
        errorCode: r1.errorCode,
        createdAt: `2026-12-29T06:0${++tick}:00Z`,
      });

      const r2 = await execute(await makeRunCtx("run-mt-2"));
      expect(r2.exitCode).toBe(1);
      expect(r2.errorCode).toBe("max_turns_exhausted");
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
      const commentCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"));
      expect(commentCall?.body).toContain("[lead-alert]");
      serverRuns.push({
        runId: "run-mt-2",
        contextIssueId: "issue-real-id",
        agentId: "agent-1",
        status: "failed",
        errorCode: r2.errorCode,
        createdAt: `2026-12-29T06:0${++tick}:00Z`,
      });

      // Latched wake exits 0 without spawning even if wakeReason=issue_commented arrives without human /activity release.
      const autoCtx = await makeRunCtx("run-mt-3");
      autoCtx.context = { ...autoCtx.context, wakeReason: "issue_commented" };
      const r3 = await execute(autoCtx);
      expect(r3.exitCode).toBe(0);
      expect(r3.resultJson).toMatchObject({ breakerLatched: true, skippedBeforeSpawn: true, latchSource: "server_runs" });
      expect(runProcessMock).toHaveBeenCalledTimes(2);
    });

    it("clears retry counters on landed commit (git rev-parse HEAD change), ignores non-progress wakes on blocked cards, and isolates other agents' successes", async () => {
      const { execFileSync } = await import("node:child_process");
      const root = await makeTempRoot();
      const repoDir = path.join(root, "git-repo");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "README.md"), "base\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

      const retryDir = path.join(root, "retries-git");
      let issueStatus = "in_progress";
      const gitServerRuns: Array<Record<string, unknown>> = [];
      let gitTick = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: { method?: string }) => {
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => gitServerRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/comments") && !init?.method) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          return { ok: true, status: 200, json: async () => ({ status: issueStatus, executionState: null }) };
        }),
      );

      const makeAgentCtx = async (runId: string, agentId: string) => {
        const ctx = await makeCtx(runId, repoDir);
        ctx.agent = { ...ctx.agent, id: agentId, name: agentId };
        ctx.context = { issueId: "issue-git-1", wakeReason: "issue_commented" };
        ctx.config = {
          cwd: repoDir,
          guardrails: {
            enabled: true,
            emptySuccessEnabled: true,
            maxAutomaticRetries: 2,
            maxCardAutomaticRetries: 4,
            retryStatePath: retryDir,
            apiBaseUrl: "http://127.0.0.1:3100",
          },
        };
        return ctx;
      };

      // Agent A fails once with max_turns_exhausted.
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n`,
        stderr: "Error: max turns reached\n",
      }));
      const f1 = await execute(await makeAgentCtx("run-a1", "agent-a"));
      expect(f1.errorCode).toBe("max_turns_exhausted");
      gitServerRuns.push({
        runId: "run-a1",
        contextIssueId: "issue-git-1",
        agentId: "agent-a",
        status: "failed",
        errorCode: f1.errorCode,
        createdAt: `2026-12-29T06:0${++gitTick}:00Z`,
      });

      // Agent B makes a card-progress commit -> clears Agent B only, Agent A's 1 failure stays recorded.
      runProcessMock.mockImplementationOnce(async () => {
        await fs.writeFile(path.join(repoDir, "work.txt"), "agent-b\n", "utf8");
        execFileSync("git", ["add", "work.txt"], { cwd: repoDir });
        execFileSync("git", ["commit", "-m", "agent b"], { cwd: repoDir });
        return makeSuccessfulRunResult();
      });
      const bOk = await execute(await makeAgentCtx("run-b1", "agent-b"));
      expect(bOk.exitCode).toBe(0);
      expect(bOk.errorCode).toBeUndefined();
      expect(bOk.resultJson).toMatchObject({ finalResponseRecorded: true });
      gitServerRuns.push({
        runId: "run-b1",
        contextIssueId: "issue-git-1",
        agentId: "agent-b",
        status: "succeeded",
        resultJson: { stopReason: "completed", finalResponseRecorded: true },
        createdAt: `2026-12-29T06:0${++gitTick}:00Z`,
      });

      // Agent A second failure hits its per-agent cap=2 and latches; Agent A did not reset.
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n`,
        stderr: "Error: max turns reached\n",
      }));
      const f2 = await execute(await makeAgentCtx("run-a2", "agent-a"));
      expect(f2.errorCode).toBe("max_turns_exhausted");
      gitServerRuns.push({
        runId: "run-a2",
        contextIssueId: "issue-git-1",
        agentId: "agent-a",
        status: "failed",
        errorCode: f2.errorCode,
        createdAt: `2026-12-29T06:0${++gitTick}:00Z`,
      });

      // System wakes carrying forceFreshSession (or inherited taskRetryRequestId without task_retry) stay latched.
      for (const badWake of [
        { issueId: "issue-git-1", wakeReason: "max_turns_continuation_retry", forceFreshSession: true },
        { issueId: "issue-git-1", wakeReason: "issue_unblock_requested", forceFreshSession: true, taskRetryRequestId: "inherited-id" },
        { issueId: "issue-git-1", wakeReason: "task_retry", forceFreshSession: true },
        { issueId: "issue-git-1", wakeReason: "task_retry", taskRetryRequestId: "inherited-retry", retryReason: "automatic_retry" },
        { issueId: "issue-git-1", wakeReason: "task_retry", taskRetryRequestId: "spoof-1", triggeredBy: "agent" },
      ]) {
        const autoCtx = await makeAgentCtx("run-auto-stay-latched", "agent-a");
        autoCtx.context = badWake;
        const skipped = await execute(autoCtx);
        expect(skipped.exitCode).toBe(0);
        expect(skipped.resultJson).toMatchObject({ breakerLatched: true, skippedBeforeSpawn: true });
      }

      // A git reset backwards does NOT count as a landed commit -> empty_success triggers (still doesn't reset).
      const beforeResetSpawns = runProcessMock.mock.calls.length;

      // Board task_retry with non-empty taskRetryRequestId clears the latch.
      issueStatus = "blocked";
      const retryCtx = await makeAgentCtx("run-board-retry-clear", "agent-a");
      retryCtx.context = { issueId: "issue-git-1", wakeReason: "task_retry", taskRetryRequestId: "req-retry-42", triggeredBy: "board" };
      runProcessMock.mockImplementationOnce(async () => makeSuccessfulRunResult());
      const noopBlocked = await execute(retryCtx);
      // Legitimate no-op on blocked card neither triggers empty_success nor errors, and did spawn once after clearing latch.
      expect(noopBlocked.exitCode).toBe(0);
      expect(noopBlocked.errorCode).toBeUndefined();
      expect(noopBlocked.resultJson).toMatchObject({ finalResponseRecorded: false });
      expect(runProcessMock.mock.calls.length).toBe(beforeResetSpawns + 1);
      gitServerRuns.push({
        runId: "run-board-retry-clear",
        contextIssueId: "issue-git-1",
        agentId: "agent-a",
        status: "succeeded",
        retriedBy: { kind: "person" },
        resultJson: { stopReason: "completed", finalResponseRecorded: false },
        createdAt: `2026-12-29T06:0${++gitTick}:00Z`,
      });

      // Verify git reset --hard HEAD~1 does NOT count as a landed commit (triggers empty_success).
      issueStatus = "in_progress";
      runProcessMock.mockImplementationOnce(async () => {
        execFileSync("git", ["reset", "--hard", "HEAD~1"], { cwd: repoDir });
        return makeSuccessfulRunResult();
      });
      const resetRun = await execute(await makeAgentCtx("run-reset-backwards", "agent-a"));
      expect(resetRun.exitCode).toBe(1);
      expect(resetRun.errorCode).toBe("empty_success");
    });

    it("enforces server latch without local fallback, fails closed on /runs errors, releases on UI human comment/Retry, honors authorized retry epoch, and respects blockOnRetryCap=false", async () => {
      const root = await makeTempRoot();
      const retryDir = path.join(root, "retries-server-auth");
      const postCalls: Array<{ url: string; method?: string; body?: string }> = [];
      const serverRuns: Array<Record<string, unknown>> = [
        // Pre-deploy runs (< DEFAULT_BREAKER_EPOCH_AT) + foreign runs (wrong contextIssueId) must all be ignored
        { runId: "old-pre-1", contextIssueId: "issue-srv-1", agentId: "agent-1", status: "failed", errorCode: "context_thrash", createdAt: "2026-12-28T02:00:00Z" },
        { runId: "old-pre-2", contextIssueId: "issue-srv-1", agentId: "agent-1", status: "failed", errorCode: "context_thrash", createdAt: "2026-12-28T02:05:00Z" },
        { runId: "foreign-f1", contextIssueId: "issue-other", agentId: "agent-1", status: "failed", errorCode: "loop_detected", createdAt: "2026-12-29T06:00:00Z" },
        { runId: "foreign-f2", contextIssueId: "issue-other", agentId: "agent-1", status: "failed", errorCode: "loop_detected", createdAt: "2026-12-29T06:01:00Z" },
        { runId: "srv-r1", contextIssueId: "issue-srv-1", agentId: "agent-1", status: "failed", errorCode: "context_thrash", createdAt: "2026-12-29T06:02:00Z" },
        { runId: "srv-r2", contextIssueId: "issue-srv-1", agentId: "agent-1", status: "failed", errorCode: "max_turns_exhausted", createdAt: "2026-12-29T06:03:00Z" },
        // Prior skipped wake recorded server-normalized stopReason="completed" with finalResponseRecorded=false (hides UI Retry button!)
        { runId: "srv-skip-0", contextIssueId: "issue-srv-1", agentId: "agent-1", status: "succeeded", resultJson: { stopReason: "completed", finalResponseRecorded: false }, createdAt: "2026-12-29T06:04:00Z" },
      ];
      let serverActivity: Array<Record<string, unknown>> = [
        // Agent comments must NEVER release the latch
        { id: "act-agent-1", actorType: "agent", action: "issue.comment_added", entityId: "issue-srv-1", createdAt: "2026-12-29T06:05:00Z" },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
          postCalls.push({ url: String(url), method: init?.method, body: init?.body });
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => serverRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => serverActivity };
          }
          if (String(url).endsWith("/comments") && !init?.method) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
        }),
      );
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());

      const makeServerCtx = async (runId: string, issueId: string, extraContext?: Record<string, unknown>, guardrailsExtra?: Record<string, unknown>) => {
        const ctx = await makeCtx(runId, root);
        ctx.context = { issueId, wakeReason: "issue_commented", ...(extraContext ?? {}) };
        ctx.config = {
          cwd: root,
          guardrails: {
            enabled: true,
            emptySuccessEnabled: true,
            maxAutomaticRetries: 2,
            retryStatePath: retryDir,
            apiBaseUrl: "http://127.0.0.1:3100",
            ...(guardrailsExtra ?? {}),
          },
        };
        return ctx;
      };

      // Even with NO local latch file on disk (or deleted/chmod 644), server /runs enforces the latch before spawn.
      const rLatched = await execute(await makeServerCtx("run-srv-skip-1", "issue-srv-1"));
      expect(rLatched.exitCode).toBe(0);
      expect(rLatched.resultJson).toMatchObject({
        stopReason: "breaker_latched",
        finalResponseRecorded: false,
        breakerLatched: true,
        skippedBeforeSpawn: true,
        latchSource: "server_runs",
      });
      expect(runProcessMock).not.toHaveBeenCalled();

      // blockOnRetryCap=false bypasses pre-spawn latch gating cleanly.
      await execute(await makeServerCtx("run-srv-optout", "issue-srv-1", {}, { blockOnRetryCap: false }));
      expect(runProcessMock).toHaveBeenCalledTimes(1);

      // A forged local latch file for another card CANNOT suppress wakes when server /runs is empty.
      await fs.mkdir(retryDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(retryDir, "issue-forged.json"),
        JSON.stringify({ "latch::issue-forged": { latched: true, errorCode: "loop_detected", count: 9, trippedAt: "2026-12-29T06:00:00Z" } }),
        { mode: 0o600 },
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/comments") || String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
        }),
      );
      await execute(await makeServerCtx("run-srv-forged", "issue-forged"));
      expect(runProcessMock).toHaveBeenCalledTimes(2);

      // If /runs fails when API credentials exist, fail closed with breaker_history_unavailable and NEVER fall back to local_state!
      await fs.writeFile(
        path.join(retryDir, "issue-outage.json"),
        JSON.stringify({ "latch::issue-outage": { latched: true, errorCode: "loop_detected", count: 9, trippedAt: "2026-12-29T06:00:00Z" } }),
        { mode: 0o600 },
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: "db busy" }) })),
      );
      const rOutage = await execute(await makeServerCtx("run-srv-outage", "issue-outage"));
      expect(rOutage.exitCode).toBe(1);
      expect(rOutage.errorCode).toBe("breaker_history_unavailable");
      expect(runProcessMock).toHaveBeenCalledTimes(2);

      // Human UI comment on the latched card (visible even when latest run was exit-0 skipped wake) releases the latch and runs the agent!
      serverActivity = [
        ...serverActivity,
        { id: "act-user-1", actorType: "user", action: "issue.comment_added", entityId: "issue-srv-1", createdAt: "2026-12-29T06:06:00Z" },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
          postCalls.push({ url: String(url), method: init?.method, body: init?.body });
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => serverRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => serverActivity };
          }
          if (String(url).endsWith("/comments") && !init?.method) {
            return { ok: true, status: 200, json: async () => [] };
          }
          if (String(url).endsWith("/documents") || String(url).endsWith("/interactions")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          return { ok: true, status: 200, json: async () => ({ status: "in_progress", executionState: null }) };
        }),
      );
      await execute(await makeServerCtx("run-srv-ui-comment-release", "issue-srv-1"));
      expect(runProcessMock).toHaveBeenCalledTimes(3);

      // Non-blocking #6: An authorized task_retry run whose first post-retry execution fails counts at 1 (no spurious [lead-alert]).
      serverActivity = [];
      postCalls.length = 0;
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: `${JSON.stringify({ type: "max_turns_reached" })}\n`,
        stderr: "Error: max turns reached\n",
      }));
      const rRetryFail = await execute(
        await makeServerCtx("run-srv-retry-fail-1", "issue-srv-1", {
          wakeReason: "task_retry",
          taskRetryRequestId: "retry-req-99",
          triggeredBy: "board",
        }),
      );
      expect(rRetryFail.errorCode).toBe("max_turns_exhausted");
      expect(postCalls.some((c) => c.method === "POST" && c.url.endsWith("/comments") && c.body?.includes("[lead-alert]"))).toBe(false);
    });

    it("tracks streamCardProgress even when compactionMonitor is disabled", async () => {
      const root = await makeTempRoot();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          throw new Error("snapshot offline");
        }),
      );
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.(
          "stdout",
          `${JSON.stringify({ type: "tool_call", toolCallId: "p1", toolName: "bash", rawInput: { command: "paperclipai issue comment issue-1 --body ok" } })}\n`,
        );
        return makeSuccessfulRunResult();
      });

      const ctx = await makeCtx("run-progress-no-compaction", root);
      ctx.context = { issueId: "issue-progress-1" };
      ctx.config = {
        cwd: root,
        guardrails: {
          enabled: true,
          emptySuccessEnabled: true,
          compactionMonitor: { enabled: false },
          apiBaseUrl: "http://127.0.0.1:3100",
        },
      };

      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expect(res.errorCode).toBeUndefined();
    });
  });

  describe("compaction-thrash escalation", () => {
    let previousStateDir: string | undefined;
    let inferenceStateDir = "";

    beforeEach(async () => {
      previousStateDir = process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      inferenceStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "execute-escalation-"));
      process.env.PAPERCLIP_INFERENCE_STATE_DIR = inferenceStateDir;
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      if (previousStateDir === undefined) delete process.env.PAPERCLIP_INFERENCE_STATE_DIR;
      else process.env.PAPERCLIP_INFERENCE_STATE_DIR = previousStateDir;
      await fs.rm(inferenceStateDir, { recursive: true, force: true }).catch(() => undefined);
    });

    const localHosts = [
      {
        id: "bluepill",
        endpoint: "http://100.64.0.10:8080",
        model: "bluepill-model",
        seats: 1,
        contextCap: 32768,
        useConfiguredProfile: true,
      },
      {
        id: "forge",
        endpoint: "http://100.90.33.121:8095",
        model: "forge-model",
        seats: 3,
        contextCap: 131072,
        useConfiguredProfile: true,
      },
      {
        id: "caroline",
        endpoint: "http://100.65.221.107:52415",
        model: "caroline-model",
        seats: 3,
        contextCap: 131072,
        useConfiguredProfile: true,
      },
    ];

    async function writeEscalationFixtures(
      root: string,
      mode: "smart" | "local-only" | string = "smart",
      classification: { sensitivity?: string; omitEntry?: boolean; unreadable?: boolean } = {},
    ) {
      const policyPath = path.join(root, "router-policy.json");
      const subscriptionsPath = path.join(root, "subscriptions.json");
      const creditsPath = path.join(root, "credits.json");
      const classificationsPath = path.join(root, "card-classifications.json");
      await fs.writeFile(
        policyPath,
        JSON.stringify({
          providers: [
            { id: "local", kind: "local" },
            { id: "sub-primary", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
            { id: "sub-runner", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
            { id: "credits", kind: "credits" },
          ],
          fallbackPrecedence: ["local", "sub-primary", "sub-runner", "credits"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 1,
          localTrajectoryFactor: 1,
          localTurnOverheadTokens: 0,
          sensitiveLocalBoost: 80,
          useExtraCredits: true,
          ignorePace: true,
          ignoreReserve: true,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [
            {
              id: "workType",
              field: "workType",
              weight: 1,
              discrete: {
                default: {
                  local: 220,
                  subscription: 80,
                  credits: 40,
                  byProvider: { "sub-primary": 160, "sub-runner": 120, credits: 90 },
                },
              },
            },
          ],
          effortRules: [{ size: "general", effort: "medium" }],
        }),
        { mode: 0o600 },
      );
      const now = new Date().toISOString();
      await fs.writeFile(
        subscriptionsPath,
        JSON.stringify([
          { id: "sub-primary", readAt: now, cycleStart: now, remainingPercent: 80 },
          { id: "sub-runner", readAt: now, cycleStart: now, remainingPercent: 80 },
        ]),
        { mode: 0o600 },
      );
      await fs.writeFile(
        creditsPath,
        JSON.stringify([{ id: "credits", readAt: now, balance: 25 }]),
        { mode: 0o600 },
      );
      const sensitivity = classification.sensitivity ?? "no";
      const store = classification.omitEntry
        ? { version: 1, by_id: {}, by_identifier: {} }
        : {
            version: 1,
            by_id: {
              "issue-esc": {
                id: "issue-esc",
                identifier: "ESC-1",
                contentHash: "b".repeat(64),
                size: "general",
                estTokens: 8000,
                workType: "ops",
                securityInfra: false,
                priority: "medium",
                sensitivity,
                piiCategories: [],
                turnBudget: 25,
                source: "local-llm",
                classifiedAt: now,
              },
            },
            by_identifier: { "ESC-1": "issue-esc" },
          };
      await fs.writeFile(classificationsPath, JSON.stringify(store), {
        mode: classification.unreadable ? 0o644 : 0o600,
      });
      return { policyPath, subscriptionsPath, creditsPath, classificationsPath, mode };
    }

    function stubHosts() {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/v1/models")) {
            return { ok: true, status: 200, json: async () => ({ data: [] }) };
          }
          const nCtx = String(url).includes("100.90.33.121") || String(url).includes("100.65.221.107") ? 131072 : 32768;
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 0, n_ctx: nCtx, is_processing: false, predicted_per_second: 40 }],
          };
        }),
      );
    }

    async function makeEscalationCtx(
      runId: string,
      root: string,
      files: {
        policyPath: string;
        subscriptionsPath: string;
        creditsPath: string;
        classificationsPath: string;
        mode: string;
      },
      extra: Record<string, unknown> = {},
    ) {
      const ctx = await makeCtx(runId, root);
      ctx.config = {
        cwd: root,
        command: "grok",
        model: "configured-model",
        dynamicRouter: {
          enabled: true,
          enforce: true,
          mode: files.mode,
          policyPath: files.policyPath,
          subscriptionsPath: files.subscriptionsPath,
          creditsPath: files.creditsPath,
          classificationsPath: files.classificationsPath,
          localHosts,
          seatLadder: extra.seatLadder ?? ["bluepill/1", "forge/1", "forge/2", "forge/3", "caroline/1"],
          providerModels: { "sub-primary": "cloud-primary", "sub-runner": "cloud-runner", credits: "cloud-credits" },
          ...(extra.dynamicRouter as Record<string, unknown> | undefined),
        },
        ...extra.config as Record<string, unknown> | undefined,
      };
      ctx.context = { issueId: "issue-esc", ...(extra.context as Record<string, unknown> | undefined) };
      return ctx;
    }

    function compactChunk(ts: string) {
      return `${JSON.stringify({ type: "auto_compact_started", percentage: 91, timestamp: ts, sessionId: "sess-thrash" })}\n`;
    }

    it("does not abort after one compaction", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        return makeSuccessfulRunResult({ sessionId: "sess-one" });
      });
      const res = await execute(await makeEscalationCtx("run-one-compact", root, files));
      expect(res.exitCode).toBe(0);
      expect(runProcessMock).toHaveBeenCalledTimes(1);
    });

    it("does not abort when two compactions are more than 15 minutes apart", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:16:00.000Z"));
        return makeSuccessfulRunResult({ sessionId: "sess-apart" });
      });
      const res = await execute(await makeEscalationCtx("run-apart", root, files));
      expect(res.exitCode).toBe(0);
      expect(runProcessMock).toHaveBeenCalledTimes(1);
    });

    it("aborts, releases the lease, and escalates to Forge 128k, or Caroline if Forge is drained", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const seenHosts: string[] = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, args, options) => {
        const opts = options as {
          env?: Record<string, string>;
          onSpawn?: (pid: number) => Promise<void>;
          onLog?: (stream: string, chunk: string) => Promise<void>;
        };
        seenHosts.push(String(opts.env?.PAPERCLIP_DYNAMIC_ROUTER_HOST ?? ""));
        await opts.onSpawn?.(51515);
        if (seenHosts.length === 1) {
          await opts.onLog?.("stdout", `${JSON.stringify({ type: "tool_call", toolName: "bash", rawInput: { command: "ls" } })}\n`);
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:05:00.000Z"));
          return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "terminated" };
        }
        // Card C: escalated attempts start fresh with handoff instead of --resume
        expect((args as string[]).includes("--resume")).toBe(false);
        return makeSuccessfulRunResult({ sessionId: "sess-128k" });
      });

      const res = await execute(await makeEscalationCtx("run-escalate-forge", root, files));
      expect(res.exitCode).toBe(0);
      expect(seenHosts[0]).toBe("bluepill");
      expect(seenHosts[1]).toBe("forge");
      expect(killSpy).toHaveBeenCalledWith(51515, "SIGTERM");
      const occupancy = JSON.parse(await fs.readFile(path.join(inferenceStateDir, "occupancy.json"), "utf8")) as {
        leases: unknown[];
      };
      expect(occupancy.leases).toHaveLength(0);
      const decisions = (await fs.readFile(path.join(inferenceStateDir, "local-seat-decisions.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { reason: string });
      expect(decisions.some((row) => row.reason === "compaction-thrash-escalate-128k")).toBe(true);

      const drainDir = path.join(inferenceStateDir, "drain");
      await fs.mkdir(drainDir, { recursive: true });
      await fs.writeFile(
        path.join(drainDir, "hosts.json"),
        JSON.stringify({ hosts: { forge: { drained: true, resumeAt: null } } }),
      );
      seenHosts.length = 0;
      runProcessMock.mockClear();
      const caroline = await execute(await makeEscalationCtx("run-escalate-caroline", root, files));
      expect(caroline.exitCode).toBe(0);
      expect(seenHosts[1]).toBe("caroline");
    });

    it("starts escalated attempts with a fresh session and compact handoff instead of --resume", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      const prompts: string[] = [];
      let calls = 0;
      runProcessMock.mockImplementation(async (_runId, _target, _command, args, options) => {
        calls += 1;
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        const flagIdx = (args as string[]).indexOf("--prompt-file");
        const promptText = flagIdx >= 0 ? await fs.readFile(String((args as string[])[flagIdx + 1] ?? ""), "utf8") : "";
        prompts.push(promptText);
        if (calls === 1) {
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:04:00.000Z"));
          return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
        }
        expect((args as string[]).includes("--resume")).toBe(false);
        return makeSuccessfulRunResult({ sessionId: "sess-fresh" });
      });
      const ctx = await makeEscalationCtx("run-escalate-fresh", root, files);
      ctx.runtime.sessionParams = { sessionId: "sess-bloated", cwd: root };
      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expect(calls).toBe(2);
      expect(res.sessionId).toBe("sess-fresh");
      expect(prompts[1]).toContain("Compact handoff summary");
      expect(prompts[1]).toContain("compaction-thrash");
    });

    it("clears the task session after context_thrash, local_only_context_overflow, and high-context max_turns_exhausted, while keeping low-context max_turns sessions", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "Local-Only");
      stubHosts();

      // 1) local_only_context_overflow clears session
      runProcessMock.mockImplementationOnce(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const overflowCtx = await makeEscalationCtx("run-clear-overflow", root, files, { seatLadder: ["forge/1"] });
      overflowCtx.runtime.sessionParams = { sessionId: "sess-old-overflow", cwd: root };
      const rOverflow = await execute(overflowCtx);
      expect(rOverflow.errorCode).toBe("local_only_context_overflow");
      expect(rOverflow.clearSession).toBe(true);
      expect(rOverflow.sessionId).toBeNull();
      expect(rOverflow.sessionParams).toBeNull();

      // 2) context_thrash clears session
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "session", sessionId: "sess-thrash-clear" }),
          JSON.stringify({ type: "auto_compact_started", percentage: 92 }),
          JSON.stringify({ type: "auto_compact_started", percentage: 93 }),
          JSON.stringify({ type: "end", sessionId: "sess-thrash-clear", stopReason: "cancelled" }),
        ].join("\n"),
        stderr: "",
      }));
      const thrashCtx = await makeCtx("run-clear-thrash", root);
      thrashCtx.config = { cwd: root, guardrails: { enabled: true, emptySuccessEnabled: false } };
      thrashCtx.runtime.sessionParams = { sessionId: "sess-thrash-clear", cwd: root };
      const rThrash = await execute(thrashCtx);
      expect(rThrash.errorCode).toBe("context_thrash");
      expect(rThrash.clearSession).toBe(true);
      expect(rThrash.sessionParams).toBeNull();

      // 3) High-context max_turns_exhausted (>= 48k usage tokens) clears session
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "usage", usage: { input_tokens: 49_000, cache_read_input_tokens: 3_000 } }),
          JSON.stringify({ type: "max_turns_reached" }),
          JSON.stringify({ type: "end", sessionId: "sess-mt-high", stopReason: "cancelled" }),
        ].join("\n"),
        stderr: "Error: max turns reached\n",
      }));
      const highMtCtx = await makeCtx("run-clear-mt-high", root);
      highMtCtx.config = { cwd: root, guardrails: { enabled: true, emptySuccessEnabled: false } };
      highMtCtx.runtime.sessionParams = { sessionId: "sess-mt-high", cwd: root };
      const rHighMt = await execute(highMtCtx);
      expect(rHighMt.errorCode).toBe("max_turns_exhausted");
      expect(rHighMt.clearSession).toBe(true);
      expect(rHighMt.sessionParams).toBeNull();

      // 4) Low-context max_turns_exhausted (< 48k, 0 compactions) preserves session
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "usage", usage: { input_tokens: 12_000, cache_read_input_tokens: 0 } }),
          JSON.stringify({ type: "max_turns_reached" }),
          JSON.stringify({ type: "end", sessionId: "sess-mt-low", stopReason: "cancelled" }),
        ].join("\n"),
        stderr: "Error: max turns reached\n",
      }));
      const lowMtCtx = await makeCtx("run-keep-mt-low", root);
      lowMtCtx.config = { cwd: root, guardrails: { enabled: true, emptySuccessEnabled: false } };
      lowMtCtx.runtime.sessionParams = { sessionId: "sess-mt-low", cwd: root };
      const rLowMt = await execute(lowMtCtx);
      expect(rLowMt.errorCode).toBe("max_turns_exhausted");
      expect(rLowMt.clearSession).toBe(false);
      expect(rLowMt.sessionId).toBe("sess-mt-low");
    });

    it("escalates to the cloud runner-up when classificationsPath is omitted and issueId is present", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "smart");
      stubHosts();
      const seen: Array<{ kind: string }> = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { env?: Record<string, string>; onLog?: (stream: string, chunk: string) => Promise<void> };
        seen.push({ kind: String(opts.env?.PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND ?? "") });
        if (seen.length === 1) {
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:02:00.000Z"));
          return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
        }
        return makeSuccessfulRunResult({ sessionId: "sess-cloud-nopath" });
      });
      const ctx = await makeEscalationCtx("run-cloud-no-classifications", root, files, {
        seatLadder: ["forge/1", "caroline/1", "bluepill/1"],
      });
      delete (ctx.config.dynamicRouter as Record<string, unknown>).classificationsPath;
      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expect(res.errorCode).not.toBe("local_only_context_overflow");
      expect(seen).toHaveLength(2);
      expect(seen[0]?.kind).toBe("local");
      expect(seen[1]?.kind).not.toBe("local");
    });

    it("escalates beyond 128k to the cloud runner-up when the card is not local-only", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "smart");
      stubHosts();
      const seen: Array<{ provider: string; kind: string; model: string }> = [];
      runProcessMock.mockImplementation(async (_runId, _target, _command, args, options) => {
        const opts = options as { env?: Record<string, string>; onLog?: (stream: string, chunk: string) => Promise<void> };
        seen.push({
          provider: String(opts.env?.PAPERCLIP_DYNAMIC_ROUTER_PROVIDER ?? ""),
          kind: String(opts.env?.PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND ?? ""),
          model: (args as string[])[(args as string[]).indexOf("--model") + 1] ?? "",
        });
        if (seen.length === 1) {
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:02:00.000Z"));
          return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
        }
        return makeSuccessfulRunResult({ sessionId: "sess-cloud" });
      });
      const ctx = await makeEscalationCtx("run-cloud-runner", root, files, {
        seatLadder: ["forge/1", "caroline/1", "bluepill/1"],
      });
      const previousOpenRouter = process.env.OPENROUTER_API_KEY;
      try {
        process.env.OPENROUTER_API_KEY = "test";
        const res = await execute(ctx);
        expect(res.exitCode).toBe(0);
        expect(seen[0]?.kind).toBe("local");
        expect(seen[1]?.kind).not.toBe("local");
        expect(res.provider).not.toBe("local");
      } finally {
        if (previousOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = previousOpenRouter;
      }
    });

    it("refuses cloud escalation for local-only cards and returns a lead decomposition result", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "local-only");
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const ctx = await makeEscalationCtx("run-local-only", root, files, {
        seatLadder: ["forge/1"],
        context: { localOnly: true, labels: ["local-only"] },
      });
      const res = await execute(ctx);
      expect(res.exitCode).toBe(1);
      expect(res.errorCode).toBe("local_only_context_overflow");
      expect(res.resultJson).toMatchObject({
        localOnly: true,
        contextOverflowBeyond128k: true,
        leadRoute: "isabelle-decomposition",
      });
      expect(runProcessMock).toHaveBeenCalledTimes(1);
      expect(res.provider).toBe("local");
      const occupancy = JSON.parse(await fs.readFile(path.join(inferenceStateDir, "occupancy.json"), "utf8")) as {
        leases: unknown[];
      };
      expect(occupancy.leases).toHaveLength(0);
    });

    it("does not trip or escalate on a single stderr compaction event that was already streamed", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        const line = compactChunk("2026-12-25T03:00:00.000Z");
        await opts.onLog?.("stderr", line);
        return {
          ...makeSuccessfulRunResult({ sessionId: "sess-stderr-one" }),
          stderr: line,
        };
      });
      const res = await execute(await makeEscalationCtx("run-stderr-one-compact", root, files));
      expect(res.exitCode).toBe(0);
      expect(runProcessMock).toHaveBeenCalledTimes(1);
    });

    it("does not throw or leak a seat lease when the decision log path is a directory", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      await fs.mkdir(path.join(inferenceStateDir, "local-seat-decisions.jsonl"));
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      const res = await execute(await makeEscalationCtx("run-eisdir-log", root, files));
      expect(res.exitCode).toBe(0);
      const occupancy = JSON.parse(await fs.readFile(path.join(inferenceStateDir, "occupancy.json"), "utf8")) as {
        leases: unknown[];
      };
      expect(occupancy.leases).toHaveLength(0);
    });

    it.each([
      { name: "Local Only label", extra: { context: { labels: ["Local Only"] } } },
      { name: "comma-separated local-only label", extra: { context: { labels: "bug,local-only" } } },
      { name: "localOnly local_only string", extra: { context: { localOnly: "local_only" } } },
      { name: "localOnly null", extra: { context: { localOnly: null } } },
      { name: "allowCloudEscalation 0", extra: { context: { allowCloudEscalation: 0 } } },
      { name: "mode Local-Only", mode: "Local-Only" },
    ])("refuses cloud for fail-closed local-only case $name", async ({ extra, mode }) => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, mode ?? "smart");
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const ctx = await makeEscalationCtx(`run-local-only-${String(extra?.context ?? mode)}`, root, files, {
        seatLadder: ["forge/1"],
        ...(extra ?? {}),
      });
      const res = await execute(ctx);
      expect(res.errorCode).toBe("local_only_context_overflow");
      expect(res.resultJson).toMatchObject({ leadRoute: "isabelle-decomposition", localOnly: true });
      expect(runProcessMock).toHaveBeenCalledTimes(1);
    });

    it("refuses cloud when PAPERCLIP_LOCAL_ONLY=on", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "smart");
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const previous = process.env.PAPERCLIP_LOCAL_ONLY;
      try {
        process.env.PAPERCLIP_LOCAL_ONLY = "on";
        const res = await execute(
          await makeEscalationCtx("run-env-local-only", root, files, { seatLadder: ["forge/1"] }),
        );
        expect(res.errorCode).toBe("local_only_context_overflow");
        expect(runProcessMock).toHaveBeenCalledTimes(1);
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_LOCAL_ONLY;
        else process.env.PAPERCLIP_LOCAL_ONLY = previous;
      }
    });

    it.each([
      { name: "missing classification", classification: { omitEntry: true } },
      { name: "unreadable classification", classification: { unreadable: true } },
      { name: "sensitivity yes", classification: { sensitivity: "yes" } },
      { name: "sensitivity high", classification: { sensitivity: "high" } },
    ])("refuses cloud when classification is $name", async ({ classification }) => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "smart", classification);
      stubHosts();
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-25T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const res = await execute(
        await makeEscalationCtx(`run-class-${classification.sensitivity ?? "missing"}`, root, files, {
          seatLadder: ["forge/1"],
        }),
      );
      expect(res.errorCode).toBe("local_only_context_overflow");
      expect(res.resultJson).toMatchObject({ leadRoute: "isabelle-decomposition" });
      expect(runProcessMock).toHaveBeenCalledTimes(1);
    });

    it("keeps provider attribution stable with and without OPENROUTER_API_KEY", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      runProcessMock.mockImplementation(async () => makeSuccessfulRunResult());
      const ctx = await makeEscalationCtx("run-provider-local-esc", root, files);
      const withoutKey = await execute(ctx);
      expect(withoutKey.provider).toBe("local");

      const previous = process.env.OPENROUTER_API_KEY;
      try {
        process.env.OPENROUTER_API_KEY = "test";
        const withKey = await execute(await makeEscalationCtx("run-provider-local-esc-key", root, files));
        expect(withKey.provider).toBe("local");
      } finally {
        if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = previous;
      }
    });

    it("correlates compaction escalation flow-trace events with the routing decision", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root);
      stubHosts();
      const tracePath = path.join(root, "router-flow-trace.jsonl");
      const previousTrace = process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
      process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = tracePath;
      vi.spyOn(process, "kill").mockImplementation(() => true);
      let calls = 0;
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onSpawn?: (pid: number) => Promise<void>; onLog?: (stream: string, chunk: string) => Promise<void> };
        calls += 1;
        await opts.onSpawn?.(61616);
        if (calls === 1) {
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:00:00.000Z"));
          await opts.onLog?.("stdout", compactChunk("2026-12-25T03:05:00.000Z"));
          return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "terminated" };
        }
        return makeSuccessfulRunResult({ sessionId: "sess-128k-trace" });
      });
      try {
        const res = await execute(await makeEscalationCtx("run-flow-escalation", root, files));
        expect(res.exitCode).toBe(0);
        await flushFlowTraceWrites();
        const rows = (await fs.readFile(tracePath, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const decisionId = rows.find((row) => row.event === "route_decision")?.decisionId;
        expect(decisionId).toBeTruthy();
        expect(rows.every((row) => row.decisionId === decisionId)).toBe(true);
        expect(rows.some((row) => row.event === "compaction_escalation" && row.runId === "run-flow-escalation")).toBe(true);
        expect(rows.some((row) => row.event === "seat_lease" && row.action === "acquire")).toBe(true);
        expect(rows.some((row) => row.event === "run_outcome" && row.runId === "run-flow-escalation")).toBe(true);
      } finally {
        if (previousTrace === undefined) delete process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH;
        else process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = previousTrace;
      }
    });

    it("counts local_only_context_overflow failures toward retry cap and latches on repeat", async () => {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "Local-Only");
      const retryDir = path.join(root, "retries-local-only");
      stubHosts();
      const baseFetch = globalThis.fetch;
      const recordedRuns: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith("/runs")) {
            return { ok: true, status: 200, json: async () => recordedRuns };
          }
          if (String(url).includes("/activity")) {
            return { ok: true, status: 200, json: async () => [] };
          }
          return await baseFetch(url, init);
        }),
      );
      runProcessMock.mockImplementation(async (_runId, _target, _command, _args, options) => {
        const opts = options as { onLog?: (stream: string, chunk: string) => Promise<void> };
        await opts.onLog?.("stdout", compactChunk("2026-12-28T03:00:00.000Z"));
        await opts.onLog?.("stdout", compactChunk("2026-12-28T03:01:00.000Z"));
        return { exitCode: 1, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
      });
      const makeLocalOnlyCtx = async (runId: string) => {
        const ctx = await makeEscalationCtx(runId, root, files, { seatLadder: ["forge/1"] });
        ctx.context = { ...ctx.context, issueId: "issue-local-only-cb", wakeReason: "issue_commented" };
        ctx.config = {
          ...ctx.config,
          guardrails: {
            enabled: true,
            emptySuccessEnabled: false,
            maxAutomaticRetries: 2,
            retryStatePath: retryDir,
            apiBaseUrl: "http://127.0.0.1:3100",
          },
        };
        return ctx;
      };
      const r1 = await execute(await makeLocalOnlyCtx("run-lo-1"));
      expect(r1.errorCode).toBe("local_only_context_overflow");
      recordedRuns.push({ runId: "run-lo-1", contextIssueId: "issue-local-only-cb", agentId: "agent-1", status: "failed", errorCode: r1.errorCode, createdAt: "2026-12-29T06:00:00Z" });
      const r2 = await execute(await makeLocalOnlyCtx("run-lo-2"));
      expect(r2.errorCode).toBe("local_only_context_overflow");
      recordedRuns.push({ runId: "run-lo-2", contextIssueId: "issue-local-only-cb", agentId: "agent-1", status: "failed", errorCode: r2.errorCode, createdAt: "2026-12-29T06:01:00Z" });
      const r3 = await execute(await makeLocalOnlyCtx("run-lo-3"));
      expect(r3.exitCode).toBe(0);
      expect(r3.resultJson).toMatchObject({ breakerLatched: true, skippedBeforeSpawn: true, latchSource: "server_runs" });
      expect(runProcessMock).toHaveBeenCalledTimes(2);
    });

    async function captureXUltraFallbackRun(runId: string) {
      const root = await makeTempRoot();
      const files = await writeEscalationFixtures(root, "smart");
      await fs.writeFile(
        files.policyPath,
        JSON.stringify({
          providers: [
            { id: "local", kind: "local" },
            { id: "x-ultra", kind: "subscription", botSharePercent: 30, safetyBufferPercent: 10 },
          ],
          fallbackPrecedence: ["local", "x-ultra"],
          maxReadingAgeMs: 900_000,
          maxTokPerSecAgeMs: 300_000,
          minHighPriorityTokPerSec: 1,
          localTrajectoryFactor: 1.5,
          localTurnOverheadTokens: 500,
          sensitiveLocalBoost: 0,
          useExtraCredits: true,
          ignorePace: true,
          ignoreReserve: true,
          deferOnPoolGate: true,
          defaultBotSharePercent: 30,
          defaultSafetyBufferPercent: 10,
          defaultExtraCreditsMultiplier: 1,
          maxTurnBudget: 60,
          maxRetries: 2,
          cooldownMs: 60_000,
          variables: [
            {
              id: "previousFailures",
              field: "previousFailures",
              weight: 1,
              buckets: [
                { minInclusive: 0, scores: { local: 220, subscription: 80, credits: 20 } },
                { minInclusive: 2, scores: { local: 40, subscription: 240, credits: 100 } },
              ],
            },
          ],
          effortRules: [{ size: "general", effort: "medium" }],
        }),
        { mode: 0o600 },
      );
      const now = new Date().toISOString();
      await fs.writeFile(
        files.subscriptionsPath,
        JSON.stringify([{ id: "x-ultra", readAt: now, cycleStart: now, remainingPercent: 80, botUsedPercent: 10 }]),
        { mode: 0o600 },
      );
      stubHosts();

      let capturedPrompt = "";
      let capturedEnv: Record<string, string> | undefined;
      runProcessMock.mockImplementationOnce(async (_runId, _target, _command, args, options) => {
        const opts = options as { env?: Record<string, string> };
        capturedEnv = opts.env;
        const flagIdx = (args as string[]).indexOf("--prompt-file");
        capturedPrompt = flagIdx >= 0 ? await fs.readFile(String((args as string[])[flagIdx + 1] ?? ""), "utf8") : "";
        return {
          ...makeSuccessfulRunResult({ sessionId: "sess-xultra-fb" }),
          stdout: [
            JSON.stringify({ type: "session", sessionId: "sess-xultra-fb" }),
            JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) everything looks good" }),
            JSON.stringify({ type: "end", sessionId: "sess-xultra-fb", stopReason: "EndTurn", model: "grok-4.5" }),
          ].join("\n"),
        };
      });

      const ctx = await makeEscalationCtx(runId, root, files, {
        dynamicRouter: { providerModels: { "x-ultra": "grok-4.5" } },
        context: { previousFailures: 2 },
      });
      const res = await execute(ctx);
      return { capturedPrompt, capturedEnv, res };
    }

    const BAN_MARKERS = [
      "[FALLBACK EXECUTION POLICY",
      "v18 §5",
      "BLOCKED (fallback:",
      "countsAsApproval=false",
      "unfinished:",
    ];

    function expectNoBanBlock(capturedPrompt: string, capturedEnv: Record<string, string> | undefined, res: Awaited<ReturnType<typeof execute>>) {
      for (const marker of BAN_MARKERS) {
        expect(capturedPrompt).not.toContain(marker);
        expect(String(res.summary ?? "")).not.toContain(marker);
      }
      expect(capturedEnv?.PAPERCLIP_FALLBACK_NO_APPROVAL).toBeUndefined();
      expect(res.resultJson?.approvalProhibited).not.toBe(true);
      expect(res.resultJson?.countsAsApproval).not.toBe(false);
      expect(res.resultJson?.unfinished).toBeUndefined();
    }

    // (a) Handbook v21 §5: a fallback run that finished normally may approve.
    it("(a) lets a finished x-ultra fallback run approve and adds no ban block, while still naming the model", async () => {
      const { capturedPrompt, capturedEnv, res } = await captureXUltraFallbackRun("run-xultra-fallback-finished");
      expect(res.exitCode).toBe(0);
      expectNoBanBlock(capturedPrompt, capturedEnv, res);
      expect(res.summary).toContain("Verdict: PASS (APPROVE)");
      // Model stamping is kept.
      expect(capturedEnv?.PAPERCLIP_FALLBACK_PROVIDER).toBe("x-ultra");
      expect(capturedEnv?.PAPERCLIP_FALLBACK_MODEL).toBe("grok-4.5");
      expect(res.model).toBe("grok-4.5");
    });

    it("(a) lets a finished local run approve and adds no ban block", async () => {
      const root = await makeTempRoot();
      let capturedPrompt = "";
      let capturedEnv: Record<string, string> | undefined;
      runProcessMock.mockImplementationOnce(async (_runId, _target, _command, args, options) => {
        const opts = options as { env?: Record<string, string> };
        capturedEnv = opts.env;
        const flagIdx = (args as string[]).indexOf("--prompt-file");
        capturedPrompt = flagIdx >= 0 ? await fs.readFile(String((args as string[])[flagIdx + 1] ?? ""), "utf8") : "";
        return {
          ...makeSuccessfulRunResult({ sessionId: "sess-local-finished" }),
          stdout: [
            JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) local run finished" }),
            JSON.stringify({ type: "end", sessionId: "sess-local-finished", stopReason: "EndTurn" }),
          ].join("\n"),
        };
      });
      const ctx = await makeCtx("run-local-finished", root);
      ctx.config = { ...ctx.config, model: "local-model" };
      const res = await execute(ctx);
      expect(res.exitCode).toBe(0);
      expectNoBanBlock(capturedPrompt, capturedEnv, res);
      expect(res.summary).toContain("Verdict: PASS (APPROVE)");
      expect(res.model).toBe("local-model");
    });

    async function runHosted(runId: string, proc: Record<string, unknown>, guardrails = false) {
      const root = await makeTempRoot();
      const ctx = await makeCtx(runId, root);
      ctx.config = {
        ...ctx.config,
        model: "grok-hosted",
        ...(guardrails
          ? {
              guardrails: {
                enabled: true,
                emptySuccessEnabled: false,
                maxAutomaticRetries: 5,
                retryStatePath: path.join(root, "retries-" + runId),
                apiBaseUrl: "http://127.0.0.1:3100",
              },
            }
          : {}),
      };
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null,
        startedAt: new Date().toISOString(),
        signal: null,
        stderr: "",
        ...proc,
      }));
      return await execute(ctx);
    }

    function expectUnfinished(res: Awaited<ReturnType<typeof execute>>, reason: string, model: string) {
      const verdict = "BLOCKED (unfinished: " + reason + "; model: " + model + "; needs verification)";
      expect(res.summary).toContain(verdict);
      expect(res.summary).not.toMatch(/\b(?:PASS|APPROVE|APPROVED|LGTM)\b/);
      expect(res.resultJson).toMatchObject({
        unfinished: true,
        unfinishedReason: reason,
        countsAsApproval: false,
        approvalProhibited: true,
      });
    }

    // (b) turn cap, hosted model.
    it("(b) marks a turn-capped hosted run unfinished with turn-cap and the model", async () => {
      const res = await runHosted("run-hosted-turn-cap", {
        exitCode: 1,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) partial" }),
          JSON.stringify({ type: "max_turns_reached" }),
          JSON.stringify({ type: "end", stopReason: "cancelled", sessionId: "sess-tc" }),
        ].join("\n"),
        stderr: "Error: max turns reached\n",
      }, true);
      expectUnfinished(res, "turn-cap", "grok-hosted");
    });

    it("(b) marks a turn-capped hosted run unfinished even when guardrails are off", async () => {
      const res = await runHosted("run-hosted-turn-cap-noguard", {
        exitCode: 1,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "text", data: "Verdict: APPROVED partial" }),
          JSON.stringify({ type: "end", stopReason: "MaxTurns", sessionId: "sess-tc2" }),
        ].join("\n"),
      });
      expectUnfinished(res, "turn-cap", "grok-hosted");
    });

    // truncated: stop reason length or output cap.
    it("marks a run whose stop reason is length unfinished with truncated", async () => {
      const res = await runHosted("run-hosted-truncated", {
        exitCode: 0,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) cut off mid" }),
          JSON.stringify({ type: "end", stopReason: "length", sessionId: "sess-len" }),
        ].join("\n"),
      });
      expectUnfinished(res, "truncated", "grok-hosted");
    });

    // run timeout: the run itself ended on its timeout.
    it("marks a run that ended on its own timeout unfinished with timeout", async () => {
      const res = await runHosted("run-hosted-timeout", {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        stdout: [
          JSON.stringify({ type: "text", data: "Verdict: APPROVED so far" }),
        ].join("\n"),
      });
      expectUnfinished(res, "timeout", "grok-hosted");
    });

    // (c) a tool-call timeout that was retried, then the run finished normally.
    it("(c) does not mark a run unfinished when a tool call timed out, was retried, and the run finished normally", async () => {
      const res = await runHosted("run-hosted-tool-timeout-retried", {
        exitCode: 0,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "tool_call", toolCallId: "t1", title: "npm test" }),
          JSON.stringify({ type: "tool_call_update", toolCallId: "t1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Error: tool call timed out after 120s" } }] }),
          JSON.stringify({ type: "tool_call", toolCallId: "t2", title: "npm test" }),
          JSON.stringify({ type: "tool_call_update", toolCallId: "t2", status: "completed" }),
          JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) retried tool succeeded" }),
          JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-tool" }),
        ].join("\n"),
        stderr: "tool call timed out; retrying\n",
      });
      expect(res.exitCode).toBe(0);
      expect(res.timedOut).toBe(false);
      expect(String(res.summary ?? "")).not.toContain("unfinished:");
      expect(res.resultJson?.unfinished).toBeUndefined();
      expect(res.resultJson?.approvalProhibited).not.toBe(true);
      expect(res.summary).toContain("Verdict: PASS (APPROVE)");
    });
  });
});

describe("Handbook v21 §5 unfinished runs on the blocked_noop path", () => {
  // Guardrails on, empty-success check on, card already blocked or waiting, no progress:
  // execute.ts rewrites resultJson.stopReason to blocked_noop before the unfinished check.
  async function runBlockedNoop(runId: string, proc: Record<string, unknown>, status = "blocked") {
    const root = await makeTempRoot();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string }) => {
        const u = String(url);
        if (u.endsWith("/runs")) return { ok: true, status: 200, json: async () => [] };
        if (u.includes("/activity")) return { ok: true, status: 200, json: async () => [] };
        if (u.endsWith("/comments") && !init?.method) return { ok: true, status: 200, json: async () => [] };
        if (u.endsWith("/documents") || u.endsWith("/interactions")) return { ok: true, status: 200, json: async () => [] };
        if (init?.method === "PATCH" || init?.method === "POST") return { ok: true, status: 200, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ id: "issue-noop", status, executionState: null }) };
      }),
    );
    runProcessMock.mockImplementationOnce(async () => ({
      pid: null,
      startedAt: new Date().toISOString(),
      signal: null,
      stderr: "",
      ...proc,
    }));
    const ctx = await makeCtx(runId, root);
    ctx.context = { issueId: "issue-noop" };
    ctx.config = {
      cwd: root,
      model: "grok-hosted",
      guardrails: {
        enabled: true,
        emptySuccessEnabled: true,
        maxAutomaticRetries: 5,
        retryStatePath: path.join(root, "retries-" + runId),
        apiBaseUrl: "http://127.0.0.1:3100",
      },
    };
    return await execute(ctx);
  }

  function expectUnfinishedNoop(res: Awaited<ReturnType<typeof execute>>, reason: string) {
    expect(res.summary).toContain("BLOCKED (unfinished: " + reason + "; model: grok-hosted; needs verification)");
    expect(res.summary).not.toMatch(/\b(?:PASS|APPROVE|APPROVED|LGTM)\b/);
    expect(res.resultJson).toMatchObject({ unfinished: true, unfinishedReason: reason, countsAsApproval: false, approvalProhibited: true });
  }

  it("control: a finished run on a blocked card takes the blocked_noop rewrite and stays approvable", async () => {
    const res = await runBlockedNoop("run-noop-finished", {
      exitCode: 0,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) still blocked" }),
        JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-noop0" }),
      ].join("\n"),
    });
    expect(res.resultJson?.stopReason).toBe("blocked_noop");
    expect(res.resultJson?.unfinished).toBeUndefined();
  });

  it("a truncated run on a blocked card still gets the v21 truncated verdict", async () => {
    const res = await runBlockedNoop("run-noop-truncated", {
      exitCode: 0,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) cut off mid" }),
        JSON.stringify({ type: "end", stopReason: "length", sessionId: "sess-noop1" }),
      ].join("\n"),
    });
    expectUnfinishedNoop(res, "truncated");
  });

  it("a truncated run on a waiting card still gets the v21 truncated verdict", async () => {
    const res = await runBlockedNoop("run-noop-truncated-waiting", {
      exitCode: 0,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) cut off mid" }),
        JSON.stringify({ type: "end", stopReason: "length", sessionId: "sess-noop2" }),
      ].join("\n"),
    }, "waiting");
    expectUnfinishedNoop(res, "truncated");
  });

  it("a turn-capped run on a blocked card still gets the v21 turn-cap verdict", async () => {
    const res = await runBlockedNoop("run-noop-turn-cap", {
      exitCode: 0,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", data: "Verdict: APPROVED partial" }),
        JSON.stringify({ type: "end", stopReason: "MaxTurns", sessionId: "sess-noop3" }),
      ].join("\n"),
    });
    expectUnfinishedNoop(res, "turn-cap");
  });

  it("a run that ended on its timeout on a blocked card still gets the v21 timeout verdict", async () => {
    const res = await runBlockedNoop("run-noop-timeout", {
      exitCode: 0,
      signal: "SIGTERM",
      timedOut: true,
      stdout: [
        JSON.stringify({ type: "text", data: "Verdict: APPROVED so far" }),
        JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-noop4" }),
      ].join("\n"),
    });
    expectUnfinishedNoop(res, "timeout");
  });
});

describe("Handbook v21 §5 unfinished-run policy strings", () => {
  // (d) the old fallback ban wording is gone from src and every built bundle.
  it("(d) no longer ships the old fallback-policy wording in src or the built bundles", async () => {
    const { readdirSync, statSync, readFileSync, existsSync } = await import("node:fs");
    const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
    const old = ["[FALLBACK EXECUTION POLICY", "v18 §5", "BLOCKED (fallback:"];
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!/\.(ts|js|mjs|cjs|json)$/.test(name)) continue;
        // Compiled test files quote the old strings on purpose; they are not shipped bundles.
        if (/\.test\.(ts|js)$/.test(name)) continue;
        if (full === path.resolve(rootDir, "src/server/execute.test.ts")) continue;
        const text = readFileSync(full, "utf8");
        for (const needle of old) if (text.includes(needle)) hits.push(path.relative(rootDir, full) + ": " + needle);
      }
    };
    for (const d of ["src", "dist", "plugin/dist", "ui-parser"]) walk(path.join(rootDir, d));
    expect(existsSync(path.join(rootDir, "dist", "server", "execute.js"))).toBe(true);
    expect(hits).toEqual([]);
  });
});

describe("Handbook v21 §5 follow-up: model naming and dismissal of unfinished-run approvals", () => {
  async function capturePrompt(runId: string, extraConfig: Record<string, unknown> = {}) {
    const root = await makeTempRoot();
    let prompt = "";
    runProcessMock.mockImplementationOnce(async (_runId, _target, _command, args) => {
      const flagIdx = (args as string[]).indexOf("--prompt-file");
      prompt = flagIdx >= 0 ? await fs.readFile(String((args as string[])[flagIdx + 1] ?? ""), "utf8") : "";
      return makeSuccessfulRunResult();
    });
    const ctx = await makeCtx(runId, root);
    ctx.config = { ...ctx.config, model: "grok-hosted", ...extraConfig };
    await execute(ctx);
    return prompt;
  }

  it("(a) every run's prompt tells the run to name its model in its verdict", async () => {
    const prompt = await capturePrompt("run-model-note");
    expect(prompt).toContain("Name the model you ran on in your verdict.");
    expect(prompt).not.toContain("unfinished:");
    expect(prompt).not.toContain("[FALLBACK EXECUTION POLICY");
  });

  async function stubDismissScript(root: string) {
    const out = path.join(root, "dismiss-calls.jsonl");
    const script = path.join(root, "gh-review-stub.mjs");
    await fs.writeFile(script, `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    return { out, script };
  }

  async function runWithStub(runId: string, proc: Record<string, unknown>, scriptPath?: string) {
    const root = await makeTempRoot();
    const stub = await stubDismissScript(root);
    const prev = process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
    if (scriptPath !== "none") process.env.PAPERCLIP_GH_REVIEW_SCRIPT = scriptPath ?? stub.script;
    else delete process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
    try {
      runProcessMock.mockImplementationOnce(async () => ({
        pid: null, startedAt: new Date().toISOString(), signal: null, stderr: "", ...proc,
      }));
      const ctx = await makeCtx(runId, root);
      ctx.config = { ...ctx.config, model: "grok-hosted" };
      const res = await execute(ctx);
      // The dismissal is best-effort and asynchronous; give it a moment to land.
      await new Promise((r) => setTimeout(r, 300));
      const calls = await fs.readFile(stub.out, "utf8").then((t) => t.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))).catch(() => []);
      return { res, calls };
    } finally {
      if (prev === undefined) delete process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
      else process.env.PAPERCLIP_GH_REVIEW_SCRIPT = prev;
    }
  }

  it("calls gh-review --dismiss-unfinished-run for a truncated run with the run id, reason, and model", async () => {
    const { res, calls } = await runWithStub("run-dismiss-truncated", {
      exitCode: 0, timedOut: false,
      stdout: [JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) cut" }), JSON.stringify({ type: "end", stopReason: "length", sessionId: "s" })].join("\n"),
    });
    expect(res.resultJson?.unfinishedReason).toBe("truncated");
    expect(calls).toEqual([["--dismiss-unfinished-run", "run-dismiss-truncated", "--reason", "truncated", "--model", "grok-hosted"]]);
  });

  it("calls the dismissal with timeout for a run that ended on its timeout", async () => {
    const { calls } = await runWithStub("run-dismiss-timeout", {
      exitCode: null, signal: "SIGTERM", timedOut: true,
      stdout: JSON.stringify({ type: "text", data: "Verdict: APPROVED so far" }),
    });
    expect(calls).toEqual([["--dismiss-unfinished-run", "run-dismiss-timeout", "--reason", "timeout", "--model", "grok-hosted"]]);
  });

  it("does not call the dismissal for a run that finished normally", async () => {
    const { calls } = await runWithStub("run-dismiss-finished", {
      exitCode: 0, timedOut: false,
      stdout: [JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE)" }), JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "s" })].join("\n"),
    });
    expect(calls).toEqual([]);
  });

  it("never throws when the dismissal command fails", async () => {
    const { res } = await runWithStub("run-dismiss-missing-script", {
      exitCode: 0, timedOut: false,
      stdout: [JSON.stringify({ type: "text", data: "cut" }), JSON.stringify({ type: "end", stopReason: "length", sessionId: "s" })].join("\n"),
    }, "/nonexistent/gh-review.mjs");
    expect(res.resultJson?.unfinishedReason).toBe("truncated");
  });
});

describe("Handbook v21 §5 follow-up round 1: dismiss path, awaited dismissal, both guardrail paths", () => {
  const truncatedProc = {
    exitCode: 0, timedOut: false,
    stdout: [JSON.stringify({ type: "text", data: "Verdict: PASS (APPROVE) cut" }), JSON.stringify({ type: "end", stopReason: "length", sessionId: "s" })].join("\n"),
  };

  it("defaults the dismiss script to scripts-current/gh-review.mjs, never the legacy instances/default copy", () => {
    const prev = process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
    delete process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
    try {
      const resolved = resolveGhReviewScriptPath();
      expect(resolved.endsWith("scripts-current/gh-review.mjs")).toBe(true);
      expect(resolved).not.toContain("instances/default/scripts");
    } finally {
      if (prev !== undefined) process.env.PAPERCLIP_GH_REVIEW_SCRIPT = prev;
    }
    process.env.PAPERCLIP_GH_REVIEW_SCRIPT = "/tmp/override/gh-review.mjs";
    try {
      expect(resolveGhReviewScriptPath()).toBe("/tmp/override/gh-review.mjs");
    } finally {
      if (prev === undefined) delete process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
      else process.env.PAPERCLIP_GH_REVIEW_SCRIPT = prev;
    }
  });

  // The stub writes its argv only after a short delay, so a dismissal that is not
  // awaited before the run returns is not recorded yet when the test reads the file.
  async function runDelayed(runId: string, proc: Record<string, unknown>, configure?: (ctx: AdapterExecutionContext, root: string) => void, scriptBody?: string) {
    const root = await makeTempRoot();
    const out = path.join(root, "dismiss-calls.jsonl");
    const script = path.join(root, "gh-review-stub.mjs");
    await fs.writeFile(script, scriptBody ?? `import fs from "node:fs";\nawait new Promise((r) => setTimeout(r, 150));\nfs.appendFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    const prev = process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
    process.env.PAPERCLIP_GH_REVIEW_SCRIPT = script;
    try {
      runProcessMock.mockImplementationOnce(async () => ({ pid: null, startedAt: new Date().toISOString(), signal: null, stderr: "", ...proc }));
      const ctx = await makeCtx(runId, root);
      ctx.config = { ...ctx.config, model: "grok-hosted" };
      const logs: string[] = [];
      ctx.onLog = async (_stream, chunk) => { logs.push(String(chunk)); };
      configure?.(ctx, root);
      const res = await execute(ctx);
      const calls = await fs.readFile(out, "utf8").then((t) => t.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))).catch(() => []);
      return { res, calls, logs };
    } finally {
      if (prev === undefined) delete process.env.PAPERCLIP_GH_REVIEW_SCRIPT;
      else process.env.PAPERCLIP_GH_REVIEW_SCRIPT = prev;
    }
  }

  const expected = (runId: string) => [["--dismiss-unfinished-run", runId, "--reason", "truncated", "--model", "grok-hosted"]];

  it("guardrails off: the dismissal has finished before the run returns", async () => {
    const { res, calls } = await runDelayed("run-await-off", truncatedProc);
    expect(res.resultJson?.unfinishedReason).toBe("truncated");
    expect(calls).toEqual(expected("run-await-off"));
  });

  it("guardrails on: a truncated run dismisses its mid-run approvals before returning", async () => {
    const { res, calls } = await runDelayed("run-await-on", truncatedProc, (ctx, root) => {
      ctx.config = { ...ctx.config, guardrails: { enabled: true, emptySuccessEnabled: false, retryStatePath: path.join(root, "retries") } };
    });
    expect(res.resultJson?.unfinishedReason).toBe("truncated");
    expect(calls).toEqual(expected("run-await-on"));
  });

  it("blocked_noop path: a truncated run on a blocked card still dismisses its mid-run approvals", async () => {
    const { res, calls } = await runDelayed("run-await-noop", truncatedProc, (ctx, root) => {
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
        const u = String(url);
        if (u.endsWith("/runs") || u.includes("/activity")) return { ok: true, status: 200, json: async () => [] };
        if (u.endsWith("/comments") && !init?.method) return { ok: true, status: 200, json: async () => [] };
        if (u.endsWith("/documents") || u.endsWith("/interactions")) return { ok: true, status: 200, json: async () => [] };
        if (init?.method === "PATCH" || init?.method === "POST") return { ok: true, status: 200, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ id: "issue-noop", status: "blocked", executionState: null }) };
      }));
      ctx.context = { issueId: "issue-noop" };
      ctx.config = {
        ...ctx.config,
        guardrails: { enabled: true, emptySuccessEnabled: true, maxAutomaticRetries: 5, retryStatePath: path.join(root, "retries-noop"), apiBaseUrl: "http://127.0.0.1:3100" },
      };
    });
    expect(res.resultJson?.unfinishedReason).toBe("truncated");
    expect(calls).toEqual(expected("run-await-noop"));
  });

  it("a failing dismissal is logged to the run log and leaves the unfinished verdict unchanged", async () => {
    const { res, logs } = await runDelayed("run-await-fail", truncatedProc, undefined, `process.exit(3);\n`);
    expect(res.resultJson).toMatchObject({ unfinished: true, unfinishedReason: "truncated", countsAsApproval: false });
    expect(res.summary).toContain("BLOCKED (unfinished: truncated; model: grok-hosted; needs verification)");
    expect(logs.join("")).toContain("[unfinished-run] dismiss failed run=run-await-fail");
  });
});
