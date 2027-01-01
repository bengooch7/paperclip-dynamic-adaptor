/** Matches pool-cap-switch LOCAL_PROBE_MS. A slow host cannot stall a run past this. */
export const SEAT_DRIFT_PROBE_TIMEOUT_MS = 3000;

export interface SeatFlagSnapshot {
  alwaysApprove?: unknown;
  disableWebSearch?: unknown;
}

export interface SeatFlagDrift {
  drifted: boolean;
  alwaysApprove: boolean;
  disableWebSearch: boolean;
  reasons: string[];
}

export interface SeatProbeResult {
  ok: boolean;
  timedOut: boolean;
  status: number | null;
  error: string | null;
  url: string;
}

export interface SeatDriftCheckResult {
  flags: SeatFlagDrift;
  probe: SeatProbeResult | null;
}

type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

/**
 * pool-cap-switch grokSeatFlagsOnly: flags drifted away from true.
 * A missing key is not drift here: execute() already defaults both flags to true.
 */
export function detectSeatFlagDrift(config: SeatFlagSnapshot | null | undefined): SeatFlagDrift {
  const alwaysApprove = config?.alwaysApprove !== false;
  const disableWebSearch = config?.disableWebSearch !== false;
  const reasons: string[] = [];
  if (config?.alwaysApprove === false) reasons.push("alwaysApprove");
  if (config?.disableWebSearch === false) reasons.push("disableWebSearch");
  return {
    drifted: reasons.length > 0,
    alwaysApprove,
    disableWebSearch,
    reasons,
  };
}

function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (!trimmed) return "";
  return /\/v1$/i.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
}

/**
 * Port of pool-cap-switch probeLocalModels: GET /v1/models with a bounded timeout.
 * Never throws. A timeout is reported and the caller continues the run.
 */
export async function probeLeasedSeat(
  baseUrl: string,
  options: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    key?: string;
  } = {},
): Promise<SeatProbeResult> {
  const url = modelsUrl(baseUrl);
  if (!url) return { ok: false, timedOut: false, status: null, error: "no-base-url", url: "" };
  const timeoutMs = options.timeoutMs ?? SEAT_DRIFT_PROBE_TIMEOUT_MS;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.key) headers.Authorization = `Bearer ${options.key}`;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
  try {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: response.ok === true,
      timedOut: false,
      status: response.status,
      error: response.ok ? null : `http-${response.status}`,
      url,
    };
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "error";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    return {
      ok: false,
      timedOut,
      status: null,
      error: timedOut ? "timeout" : "unreachable",
      url,
    };
  }
}

export async function checkSeatDrift(input: {
  config?: SeatFlagSnapshot | null;
  baseUrl?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  key?: string;
  log?: (message: string) => void;
}): Promise<SeatDriftCheckResult> {
  const log = input.log ?? ((message: string) => console.warn(message));
  const flags = detectSeatFlagDrift(input.config);
  if (flags.drifted) {
    log(`seat-drift flags=${flags.reasons.join(",")} alwaysApprove=${String(input.config?.alwaysApprove)} disableWebSearch=${String(input.config?.disableWebSearch)}`);
  }
  let probe: SeatProbeResult | null = null;
  if (input.baseUrl) {
    probe = await probeLeasedSeat(input.baseUrl, {
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
      key: input.key,
    });
    if (!probe.ok) {
      log(`seat-drift probe host=${probe.url} error=${probe.error} timedOut=${probe.timedOut}`);
    }
  }
  return { flags, probe };
}
