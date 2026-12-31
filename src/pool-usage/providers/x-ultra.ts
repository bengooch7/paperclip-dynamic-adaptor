import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { parseXUltraBillingResponse } from "../parse-billing.js";
import type { PoolUsageFetchResult, PoolUsageLastGood, PoolUsageProvider } from "../types.js";

/** Public device-code client id from hermes auth constants. Not a secret. */
const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const BILLING_CREDITS_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const BILLING_ORIGIN = "https://cli-chat-proxy.grok.com";
const XAI_TOKEN_ORIGIN = "https://auth.x.ai";
const XAI_REFRESH_SKEW_SECONDS = 600;
const OAUTH_LABEL = "bengooch7-grok-oauth";

export interface XUltraAuthEntry {
  id?: string;
  label?: string;
  access_token?: string;
  refresh_token?: string;
}

export interface XUltraProviderOptions {
  authPath: string;
  billingUrl?: string;
  tokenUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  readLastGood: () => PoolUsageLastGood | null;
  log?: (message: string) => void;
  /** Test-only: allow loopback billing/token URLs. */
  allowTestUrls?: boolean;
}

function allowedUrl(url: string, origin: string, allowTestUrls: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (allowTestUrls) {
    return (
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
      parsed.port !== "" &&
      !parsed.username &&
      !parsed.password
    );
  }
  return parsed.origin === origin;
}

function tokenSecondsLeft(token: string, nowMs: number): number | null {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1] || "", "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp - nowMs / 1000 : null;
  } catch {
    return null;
  }
}

function authLockCommand(lockPath: string, timeoutSeconds: number): [string, string[]] {
  if (process.platform === "linux" && existsSync("/usr/bin/flock")) {
    return ["/usr/bin/flock", ["-x", "-w", String(timeoutSeconds), lockPath, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"]];
  }
  return ["/usr/bin/lockf", ["-k", "-s", "-t", String(timeoutSeconds), lockPath, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"]];
}

/** Hold hermes auth.lock until release(). Null when the lock cannot be had in time. */
export function holdAuthLock(authPath: string, timeoutSeconds = 25): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const lockPath = authPath.replace(/\.json$/, ".lock");
      const [command, args] = authLockCommand(lockPath, timeoutSeconds);
      child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    child.stdin?.on("error", () => {});
    let settled = false;
    const settle = (value: (() => void) | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout?.on("data", (chunk) => {
      if (String(chunk).includes("locked")) settle(() => child.stdin?.end());
    });
    child.on("error", () => settle(null));
    child.on("exit", () => settle(null));
  });
}

function readAuthStore(authPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
}

function oauthRows(store: Record<string, unknown>): XUltraAuthEntry[] {
  const pool = store.credential_pool;
  if (!pool || typeof pool !== "object") return [];
  const rows = (pool as { "xai-oauth"?: unknown })["xai-oauth"];
  return Array.isArray(rows) ? (rows as XUltraAuthEntry[]) : [];
}

function samePair(a: XUltraAuthEntry | undefined, b: XUltraAuthEntry | undefined): boolean {
  return Boolean(a && b) && a!.access_token === b!.access_token && a!.refresh_token === b!.refresh_token;
}

function pickEntry(rows: XUltraAuthEntry[]): XUltraAuthEntry | null {
  return rows.find((entry) => entry.label === OAUTH_LABEL && entry.access_token) ?? null;
}

async function refreshPoolLogin(
  started: XUltraAuthEntry,
  options: XUltraProviderOptions,
): Promise<{ entry: XUltraAuthEntry | null; outcome: string }> {
  const tokenUrl = options.tokenUrl ?? XAI_TOKEN_URL;
  const allowTest = options.allowTestUrls === true;
  if (!allowedUrl(tokenUrl, XAI_TOKEN_ORIGIN, allowTest)) return { entry: null, outcome: "bad-token-url" };
  const release = await holdAuthLock(options.authPath);
  if (!release) return { entry: null, outcome: "lock-timeout" };
  try {
    const before = oauthRows(readAuthStore(options.authPath)).find(
      (row) => row.id === started.id && row.label === started.label,
    );
    if (!before?.refresh_token) return { entry: null, outcome: "no-refresh-token" };
    if (!samePair(before, started)) return { entry: before, outcome: "adopted" };
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: XAI_OAUTH_CLIENT_ID,
        refresh_token: before.refresh_token,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return { entry: null, outcome: `http-${response.status}` };
    const body = (await response.json()) as { access_token?: unknown; refresh_token?: unknown };
    const accessToken = typeof body?.access_token === "string" ? body.access_token.trim() : "";
    if (!accessToken) return { entry: null, outcome: "missing-access-token" };
    const renewed = {
      access_token: accessToken,
      refresh_token: String(body.refresh_token || before.refresh_token).trim(),
      last_refresh: (options.now ?? (() => new Date()))().toISOString(),
    };
    const store = readAuthStore(options.authPath);
    const rows = oauthRows(store);
    const index = rows.findIndex((row) => row.id === before.id && row.label === before.label);
    if (index < 0 || !samePair(rows[index], before)) {
      return { entry: { ...before, ...renewed }, outcome: "ok-write-skipped" };
    }
    const next = { ...rows[index], ...renewed };
    rows[index] = next;
    const tmp = `${options.authPath}.pool-usage-${process.pid}.tmp`;
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify(store, null, 2));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, options.authPath);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      throw error;
    }
    return { entry: next, outcome: "ok" };
  } catch (error) {
    const err = error as { name?: string; code?: string };
    const outcome = err?.name === "TimeoutError" ? "timeout" : err?.code ? `error-${err.code}` : "error";
    return { entry: null, outcome };
  } finally {
    release();
  }
}

async function readPoolBilling(
  entry: XUltraAuthEntry,
  fetchedAt: string,
  options: XUltraProviderOptions,
): Promise<[PoolUsageFetchResult, string]> {
  const billingUrl = options.billingUrl ?? BILLING_CREDITS_URL;
  const allowTest = options.allowTestUrls === true;
  const fail = (status: number, reason: string): [PoolUsageFetchResult, string] => [
    {
      ok: false,
      reading: null,
      lastGood: null,
      status,
      reason,
      products: [],
      prepaidUsd: null,
      fetchedAt,
    },
    reason,
  ];
  if (!allowedUrl(billingUrl, BILLING_ORIGIN, allowTest)) return fail(0, "bad-billing-url");
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(billingUrl, {
      headers: {
        Authorization: `Bearer ${entry.access_token}`,
        Accept: "application/json",
        "x-grok-client-version": "1.0.41",
        "x-grok-client-surface": "grok-build",
        "x-xai-token-auth": "xai-grok-cli",
        "User-Agent": "xai-grok-cli",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return fail(response.status, "http-error");
    const parsed = parseXUltraBillingResponse(await response.json(), fetchedAt);
    if (!parsed) return fail(response.status, "no-percent");
    return [
      {
        ok: true,
        reading: parsed.reading,
        lastGood: { percent: parsed.reading.usedPercent, fetchedAt },
        status: response.status,
        reason: "ok",
        products: parsed.products,
        prepaidUsd: parsed.prepaidUsd,
        fetchedAt,
      },
      "ok",
    ];
  } catch (error) {
    const name = (error as { name?: string })?.name;
    return fail(0, name === "TimeoutError" ? "timeout" : "fetch-error");
  }
}

function rememberBilling(result: PoolUsageFetchResult, readLastGood: () => PoolUsageLastGood | null): PoolUsageFetchResult {
  if (result.ok && result.reading && Number.isFinite(result.reading.usedPercent)) {
    return { ...result, lastGood: { percent: result.reading.usedPercent, fetchedAt: result.fetchedAt } };
  }
  return { ...result, lastGood: readLastGood() };
}

export function createXUltraProvider(options: XUltraProviderOptions): PoolUsageProvider {
  const log = options.log ?? ((message: string) => console.error(message));
  return {
    id: "x-ultra",
    async fetch(): Promise<PoolUsageFetchResult> {
      const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
      let rows: XUltraAuthEntry[] = [];
      try {
        rows = oauthRows(readAuthStore(options.authPath));
      } catch {
        return rememberBilling(
          {
            ok: false,
            reading: null,
            lastGood: null,
            status: 0,
            reason: "auth-unreadable",
            products: [],
            prepaidUsd: null,
            fetchedAt,
          },
          options.readLastGood,
        );
      }
      let entry = pickEntry(rows);
      if (!entry) {
        return rememberBilling(
          {
            ok: false,
            reading: null,
            lastGood: null,
            status: 0,
            reason: "no-login",
            products: [],
            prepaidUsd: null,
            fetchedAt,
          },
          options.readLastGood,
        );
      }
      let refresh = "none";
      const left = tokenSecondsLeft(entry.access_token ?? "", (options.now ?? (() => new Date()))().getTime());
      if (left !== null && left < XAI_REFRESH_SKEW_SECONDS) {
        const renewed = await refreshPoolLogin(entry, options);
        refresh = `expiring:${renewed.outcome}`;
        if (renewed.entry) entry = renewed.entry;
      }
      let [result, reason] = await readPoolBilling(entry, fetchedAt, options);
      if (result.status === 401 && refresh === "none") {
        const renewed = await refreshPoolLogin(entry, options);
        refresh = `401:${renewed.outcome}`;
        if (renewed.entry) [result, reason] = await readPoolBilling(renewed.entry, fetchedAt, options);
      }
      if (!result.ok || refresh !== "none") {
        log(
          `${fetchedAt} pool billing ${entry.label ?? "x-ultra"}: status=${result.status} reason=${reason} refresh=${refresh === "none" ? "not-attempted" : refresh}`,
        );
      }
      return rememberBilling(result, options.readLastGood);
    },
  };
}
