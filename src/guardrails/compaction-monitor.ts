/**
 * Streaming compaction & card-progress monitor for Grok Build streaming-json stdout.
 *
 * Trips with errorCode="context_thrash" when:
 * - auto_compact_started count reaches maxCompactions (default 2), or
 * - post-compaction usage frees less than minCompactionFreeRatio (default 0.10)
 *   of pre-compaction prompt context tokens.
 *
 * Also tracks whether any tool_call event appears to mutate the issue
 * (comment, status, document, stage decision, or interaction write).
 */
export const CONTEXT_THRASH_ERROR_CODE = "context_thrash";

export interface CompactionMonitorConfig {
  enabled: boolean;
  maxCompactions: number;
  minCompactionFreeRatio: number;
}

export const DEFAULT_COMPACTION_MONITOR_CONFIG: Readonly<CompactionMonitorConfig> = Object.freeze({
  enabled: true,
  maxCompactions: 2,
  minCompactionFreeRatio: 0.1,
});

export interface CompactionTripInfo {
  errorCode: typeof CONTEXT_THRASH_ERROR_CODE;
  reason: "max_compactions" | "low_compaction_yield";
  compactionCount: number;
  percentage?: number | null;
  preTokens: number | null;
  postTokens?: number;
  freedRatio?: number;
}

export interface CompactionMonitorState {
  compactionCount: number;
  lastUsageTokens: number | null;
  tripped: CompactionTripInfo | null;
  streamCardProgress: boolean;
}

export interface CompactionMonitor {
  feed: (chunk: string) => CompactionTripInfo | null;
  flush: () => CompactionTripInfo | null;
  getState: () => CompactionMonitorState;
}

export function resolveCompactionMonitorConfig(raw: unknown): CompactionMonitorConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_COMPACTION_MONITOR_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const maxCompactions =
    typeof obj.maxCompactions === "number" && Number.isFinite(obj.maxCompactions) && obj.maxCompactions >= 1
      ? Math.floor(obj.maxCompactions)
      : DEFAULT_COMPACTION_MONITOR_CONFIG.maxCompactions;
  const minCompactionFreeRatio =
    typeof obj.minCompactionFreeRatio === "number" &&
    Number.isFinite(obj.minCompactionFreeRatio) &&
    obj.minCompactionFreeRatio >= 0 &&
    obj.minCompactionFreeRatio < 1
      ? obj.minCompactionFreeRatio
      : DEFAULT_COMPACTION_MONITOR_CONFIG.minCompactionFreeRatio;
  return {
    enabled: obj.enabled !== false,
    maxCompactions,
    minCompactionFreeRatio,
  };
}

/** Extract prompt context token count from a streaming-json usage event. */
export function promptTokensFromUsageEvent(ev: Record<string, unknown> | null | undefined): number | null {
  const u = ev?.usage;
  if (!u || typeof u !== "object") return null;
  const rec = u as Record<string, unknown>;
  const input = typeof rec.input_tokens === "number" ? rec.input_tokens : 0;
  const cacheRead = typeof rec.cache_read_input_tokens === "number" ? rec.cache_read_input_tokens : 0;
  const cacheCreate = typeof rec.cache_creation_input_tokens === "number" ? rec.cache_creation_input_tokens : 0;
  const total = input + cacheRead + cacheCreate;
  return total > 0 ? total : null;
}

const MUTATING_ISSUE_API_RE =
  /(?:-X\s*(?:POST|PATCH|PUT)\b|--request\s+(?:POST|PATCH|PUT)\b|method['":\s]+['"]?(?:POST|PATCH|PUT)\b)[\s\S]*?\/api\/issues\/[^\s"'`]+(?:\/comments|\/documents|\/stages|\/interactions)?|\/api\/issues\/[^\s"'`]+(?:\/comments|\/documents|\/stages|\/interactions)[\s\S]*?(?:-X\s*(?:POST|PATCH|PUT)\b|--request\s+(?:POST|PATCH|PUT)\b|-d\s|--data)/i;
const MUTATING_PAPERCLIP_CLI_RE =
  /\bpaperclipai\s+(?:issue\s+(?:comment|update|close|document|approve|request-changes|stage-decision)|interaction\s+create|escalate)\b|--to\s+manager\b/i;

/** Return true if a tool_call event appears to write a comment, status, or document on an issue. */
export function isCardProgressToolCall(ev: Record<string, unknown> | null | undefined): boolean {
  if (!ev || ev.type !== "tool_call") return false;
  const rawInput = ev.rawInput;
  if (!rawInput || typeof rawInput !== "object") return false;
  const cmd = (rawInput as Record<string, unknown>).command;
  if (typeof cmd !== "string" || !cmd) return false;
  return MUTATING_PAPERCLIP_CLI_RE.test(cmd) || MUTATING_ISSUE_API_RE.test(cmd);
}

/**
 * Stateful line-buffered compaction monitor for streaming-json stdout.
 */
export function createCompactionMonitor(
  options: Partial<CompactionMonitorConfig> & { onTrip?: (info: CompactionTripInfo) => void } = {},
): CompactionMonitor {
  const cfg = resolveCompactionMonitorConfig(options);
  const onTrip = typeof options.onTrip === "function" ? options.onTrip : null;

  let buffer = "";
  let lastUsageTokens: number | null = null;
  let compactionCount = 0;
  let pendingCompactionPreTokens: number | null = null;
  let awaitingPostCompactionUsage = false;
  let tripped: CompactionTripInfo | null = null;
  let streamCardProgress = false;

  function trigger(info: CompactionTripInfo): void {
    if (tripped) return;
    tripped = info;
    if (onTrip) onTrip(info);
  }

  function processEvent(ev: unknown): void {
    if (!ev || typeof ev !== "object") return;
    const rec = ev as Record<string, unknown>;
    if (isCardProgressToolCall(rec)) {
      streamCardProgress = true;
    }

    if (rec.type === "usage") {
      const tokens = promptTokensFromUsageEvent(rec);
      if (tokens == null) return;
      if (
        awaitingPostCompactionUsage &&
        pendingCompactionPreTokens != null &&
        pendingCompactionPreTokens > 0
      ) {
        const preTokens = pendingCompactionPreTokens;
        const freedRatio = (preTokens - tokens) / preTokens;
        awaitingPostCompactionUsage = false;
        pendingCompactionPreTokens = null;
        lastUsageTokens = tokens;
        if (freedRatio < cfg.minCompactionFreeRatio) {
          trigger({
            errorCode: CONTEXT_THRASH_ERROR_CODE,
            reason: "low_compaction_yield",
            compactionCount,
            preTokens,
            postTokens: tokens,
            freedRatio,
          });
        }
        return;
      }
      lastUsageTokens = tokens;
      return;
    }

    if (rec.type === "auto_compact_started") {
      compactionCount += 1;
      pendingCompactionPreTokens = lastUsageTokens;
      awaitingPostCompactionUsage = false;
      if (compactionCount >= cfg.maxCompactions) {
        trigger({
          errorCode: CONTEXT_THRASH_ERROR_CODE,
          reason: "max_compactions",
          compactionCount,
          percentage: typeof rec.percentage === "number" ? rec.percentage : null,
          preTokens: lastUsageTokens,
        });
      }
      return;
    }

    if (rec.type === "auto_compact_completed") {
      if (pendingCompactionPreTokens != null) {
        awaitingPostCompactionUsage = true;
      }
    }
  }

  function processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let ev: unknown;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    processEvent(ev);
  }

  function feed(chunk: string): CompactionTripInfo | null {
    if (typeof chunk !== "string" || chunk.length === 0) return tripped;
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      processLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
    return tripped;
  }

  function flush(): CompactionTripInfo | null {
    if (buffer.length > 0) {
      const rem = buffer;
      buffer = "";
      processLine(rem);
    }
    return tripped;
  }

  return {
    feed,
    flush,
    getState: () => ({
      compactionCount,
      lastUsageTokens,
      tripped,
      streamCardProgress,
    }),
  };
}

export interface CardProgressTracker {
  feed: (chunk: string) => boolean;
  flush: () => boolean;
  hasProgress: () => boolean;
}

/**
 * Independent line-buffered tracker for mutating issue tool calls in streaming-json stdout.
 * Keeps `empty_success` fallback accurate even when compactionMonitor is disabled.
 */
export function createCardProgressTracker(): CardProgressTracker {
  let buffer = "";
  let progress = false;

  function processLine(line: string): void {
    if (progress) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      if (isCardProgressToolCall(ev)) progress = true;
    } catch {
      // ignore malformed lines
    }
  }

  return {
    feed(chunk: string): boolean {
      if (progress || typeof chunk !== "string" || chunk.length === 0) return progress;
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        processLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
      }
      return progress;
    },
    flush(): boolean {
      if (buffer.length > 0) {
        const rem = buffer;
        buffer = "";
        processLine(rem);
      }
      return progress;
    },
    hasProgress: () => progress,
  };
}
