/**
 * Optional seat-lease issue metadata for MDR's occupancy ladder.
 * Context fields are preferred (zero extra I/O). When they are absent and an
 * issue id is present, a single fail-open Paperclip lookup runs with a hard
 * 500ms timeout. Lookup failures never block or fail a seat lease.
 */

export const ISSUE_TITLE_MAX_CHARS = 140;
export const ISSUE_METADATA_LOOKUP_TIMEOUT_MS = 500;

const ASCII_CONTROLS = /[\x00-\x1f\x7f]/g;

export interface SeatLeaseIssueMetadata {
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
}

export type IssueMetadataFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export function stripAsciiControlChars(value: string): string {
  return value.replace(ASCII_CONTROLS, "");
}

function sanitizeLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripAsciiControlChars(raw).trim();
  return cleaned ? cleaned : null;
}

export function sanitizeIssueTitle(raw: unknown): string | null {
  const cleaned = sanitizeLabel(raw);
  if (!cleaned) return null;
  return cleaned.length > ISSUE_TITLE_MAX_CHARS ? cleaned.slice(0, ISSUE_TITLE_MAX_CHARS) : cleaned;
}

function readNested(obj: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = obj[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    const cleaned = sanitizeLabel(value);
    if (cleaned) return cleaned;
  }
  return null;
}

function firstTitle(...values: unknown[]): string | null {
  for (const value of values) {
    const cleaned = sanitizeIssueTitle(value);
    if (cleaned) return cleaned;
  }
  return null;
}

export function extractIssueMetadataFromContext(context: unknown): SeatLeaseIssueMetadata {
  if (!context || typeof context !== "object" || Array.isArray(context)) return {};
  const ctx = context as Record<string, unknown>;
  const issue = readNested(ctx, "issue");
  const project = readNested(ctx, "project") ?? (issue ? readNested(issue, "project") : null);

  const issueIdentifier = firstString(
    ctx.issueIdentifier,
    ctx.identifier,
    issue?.identifier,
    issue?.issueIdentifier,
  );
  const issueTitle = firstTitle(ctx.issueTitle, ctx.title, issue?.title, issue?.issueTitle);
  const projectName = firstString(
    ctx.projectName,
    project?.name,
    project?.projectName,
    issue?.projectName,
  );

  const metadata: SeatLeaseIssueMetadata = {};
  if (issueIdentifier) metadata.issueIdentifier = issueIdentifier;
  if (issueTitle) metadata.issueTitle = issueTitle;
  if (projectName) metadata.projectName = projectName;
  return metadata;
}

export function mergeIssueMetadata(
  preferred: SeatLeaseIssueMetadata,
  fallback: SeatLeaseIssueMetadata,
): SeatLeaseIssueMetadata {
  const merged: SeatLeaseIssueMetadata = {};
  const identifier = preferred.issueIdentifier ?? fallback.issueIdentifier;
  const title = preferred.issueTitle ?? fallback.issueTitle;
  const project = preferred.projectName ?? fallback.projectName;
  if (identifier) merged.issueIdentifier = identifier;
  if (title) merged.issueTitle = title;
  if (project) merged.projectName = project;
  return merged;
}

export function issueMetadataIsComplete(metadata: SeatLeaseIssueMetadata): boolean {
  return Boolean(metadata.issueIdentifier && metadata.issueTitle && metadata.projectName);
}

function parseLookupPayload(raw: unknown): SeatLeaseIssueMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const issue = readNested(obj, "issue") ?? obj;
  const project = readNested(obj, "project") ?? readNested(issue, "project");
  return extractIssueMetadataFromContext({
    issueIdentifier: issue.identifier ?? issue.issueIdentifier ?? obj.identifier,
    issueTitle: issue.title ?? issue.issueTitle ?? obj.title,
    projectName: obj.projectName ?? issue.projectName ?? project?.name,
    project,
    issue,
  });
}

function resolveApiBaseUrl(explicit?: string): string {
  const fromArg = typeof explicit === "string" ? explicit.trim() : "";
  if (fromArg) return fromArg.replace(/\/+$/, "");
  const fromEnv = typeof process.env.PAPERCLIP_API_URL === "string" ? process.env.PAPERCLIP_API_URL.trim() : "";
  return fromEnv.replace(/\/+$/, "");
}

function resolveAuthToken(explicit?: string): string {
  const fromArg = typeof explicit === "string" ? explicit.trim() : "";
  if (fromArg) return fromArg;
  const fromEnv = typeof process.env.PAPERCLIP_API_KEY === "string" ? process.env.PAPERCLIP_API_KEY.trim() : "";
  return fromEnv;
}

function remainingMs(deadlineMs: number): number {
  return Math.max(0, deadlineMs - Date.now());
}

async function withDeadline<T>(promise: Promise<T>, deadlineMs: number, controller: AbortController): Promise<T> {
  const waitMs = remainingMs(deadlineMs);
  if (waitMs <= 0) {
    controller.abort();
    throw new Error("issue-metadata-timeout");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("issue-metadata-timeout"));
        }, waitMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Single fail-open GET /api/issues/:id. Never throws. Never logs secrets or
 * auth headers. Hard-capped at ISSUE_METADATA_LOOKUP_TIMEOUT_MS.
 */
export async function lookupIssueMetadata(input: {
  issueId: string;
  apiBaseUrl?: string;
  authToken?: string;
  fetchImpl?: IssueMetadataFetch;
  timeoutMs?: number;
}): Promise<SeatLeaseIssueMetadata> {
  const issueId = typeof input.issueId === "string" ? input.issueId.trim() : "";
  const apiBaseUrl = resolveApiBaseUrl(input.apiBaseUrl);
  const authToken = resolveAuthToken(input.authToken);
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as IssueMetadataFetch | undefined);
  const timeoutMs = Math.min(
    ISSUE_METADATA_LOOKUP_TIMEOUT_MS,
    Number.isFinite(Number(input.timeoutMs)) && Number(input.timeoutMs) > 0
      ? Math.floor(Number(input.timeoutMs))
      : ISSUE_METADATA_LOOKUP_TIMEOUT_MS,
  );

  if (!issueId || !apiBaseUrl || !authToken || typeof fetchImpl !== "function") return {};

  const controller = new AbortController();
  const deadlineMs = Date.now() + timeoutMs;
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await withDeadline(
      fetchImpl(`${apiBaseUrl}/api/issues/${encodeURIComponent(issueId)}`, {
        headers: { Authorization: `Bearer ${authToken}` },
        signal: controller.signal,
      }),
      deadlineMs,
      controller,
    );
    if (!response?.ok || typeof response.json !== "function") return {};
    const payload = await withDeadline(response.json(), deadlineMs, controller);
    return parseLookupPayload(payload);
  } catch {
    return {};
  } finally {
    clearTimeout(abortTimer);
  }
}

export async function resolveSeatLeaseIssueMetadata(input: {
  issueId?: string;
  context?: unknown;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  projectName?: string | null;
  apiBaseUrl?: string;
  authToken?: string;
  fetchImpl?: IssueMetadataFetch;
  timeoutMs?: number;
}): Promise<SeatLeaseIssueMetadata> {
  const fromContext = extractIssueMetadataFromContext(input.context);
  const explicit: SeatLeaseIssueMetadata = {};
  const identifier = sanitizeLabel(input.issueIdentifier);
  const title = sanitizeIssueTitle(input.issueTitle);
  const project = sanitizeLabel(input.projectName);
  if (identifier) explicit.issueIdentifier = identifier;
  if (title) explicit.issueTitle = title;
  if (project) explicit.projectName = project;

  const present = mergeIssueMetadata(explicit, fromContext);
  const issueId = typeof input.issueId === "string" ? input.issueId.trim() : "";
  if (!issueId || issueMetadataIsComplete(present)) return present;

  const lookedUp = await lookupIssueMetadata({
    issueId,
    apiBaseUrl: input.apiBaseUrl,
    authToken: input.authToken,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  });
  return mergeIssueMetadata(present, lookedUp);
}

export function applyIssueMetadataToLease<T extends SeatLeaseIssueMetadata>(
  lease: T,
  metadata: SeatLeaseIssueMetadata,
): T {
  const identifier = sanitizeLabel(metadata.issueIdentifier);
  const title = sanitizeIssueTitle(metadata.issueTitle);
  const project = sanitizeLabel(metadata.projectName);
  if (identifier) lease.issueIdentifier = identifier;
  if (title) lease.issueTitle = title;
  if (project) lease.projectName = project;
  return lease;
}
