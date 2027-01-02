import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import {
  applyRedactedSpans,
  findRedactedSpans,
  isSensitiveKey,
  SENSITIVE_NAME,
} from "../shared/secret-redaction.js";
import { applyTurnBoundary, createTurnBoundaryState, type TurnBoundaryState } from "../shared/turn-boundary.js";

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function extractErrorText(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (!record) return "";
  return asString(record.message) || asString(record.detail) || asString(record.code);
}

const REDACTED = "[REDACTED]";

// Patterns follow the adaptor's existing diagnostic redaction in
// src/server/execute.ts (Bearer, key/token/secret/password/authorization
// assignments), extended with sk- keys, GitHub tokens, AWS keys, JWTs, PEM
// blocks, and best-effort base64.
export function redactSecrets(text: string): string {
  return applyRedactedSpans(text, findRedactedSpans(text, { unterminatedPem: true }));
}

function redactSensitive(value: unknown): unknown {
  if (typeof value === "string") return REDACTED;
  if (Array.isArray(value)) return value.map(redactSensitive);
  const record = asRecord(value);
  if (!record) return value === null || value === undefined ? value : REDACTED;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) out[key] = redactSensitive(item);
  return out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    out[key] = isSensitiveKey(key) ? redactSensitive(item) : redactValue(item);
  }
  return out;
}

function redactEntry(entry: TranscriptEntry): TranscriptEntry {
  const out: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  for (const key of ["text", "content", "input"]) {
    if (key in out) out[key] = redactValue(out[key]);
  }
  return out as TranscriptEntry;
}

function toolResultContent(parsed: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(parsed.content)) {
    for (const item of parsed.content) {
      const inner = asRecord(asRecord(item)?.content);
      const text = inner ? asString(inner.text) : "";
      if (text) parts.push(text);
    }
  }
  if (parts.length > 0) return parts.join("");
  const rawValue = parsed.rawOutput;
  if (typeof rawValue === "string") return rawValue;
  const raw = asRecord(rawValue);
  if (!raw) return extractErrorText(parsed.error);
  const prompt = asString(raw.output_for_prompt);
  if (prompt) return prompt;
  if (Array.isArray(raw.output) && raw.output.every((n) => typeof n === "number")) {
    try {
      return new TextDecoder().decode(Uint8Array.from(raw.output as number[]));
    } catch {
      return "";
    }
  }
  const error = extractErrorText(raw.error) || extractErrorText(raw.message);
  if (error) return error;
  return extractErrorText(parsed.error);
}

function parseLineInternal(
  line: string,
  ts: string,
  thoughtBoundary: TurnBoundaryState,
): TranscriptEntry[] {
  const parsed = asRecord(safeJsonParse(line));
  if (!parsed) {
    return [{ kind: "stdout", ts, text: line }];
  }

  const type = asString(parsed.type).trim();

  if (type === "thought") {
    const text = asString(parsed.data);
    if (!text) return [];
    return [{ kind: "thinking", ts, text: applyTurnBoundary(thoughtBoundary, text), delta: true }];
  }

  if (type === "text") {
    const text = asString(parsed.data);
    if (!text) return [];
    thoughtBoundary.lastChunk = "";
    thoughtBoundary.backtickParity = 0;
    return [{ kind: "assistant", ts, text, delta: true }];
  }

  if (type === "error") {
    const text = asString(parsed.data) || asString(parsed.message) || extractErrorText(parsed.error);
    return text ? [{ kind: "stderr", ts, text }] : [{ kind: "stderr", ts, text: "Grok error" }];
  }

  if (type === "end") {
    const stopReason = asString(parsed.stopReason).trim();
    const sessionId = asString(parsed.sessionId).trim();
    const parts = [
      stopReason ? "stop_reason=" + stopReason : "",
      sessionId ? "session=" + sessionId : "",
    ].filter(Boolean);
    return [{ kind: "system", ts, text: parts.join(" ") || "run completed" }];
  }

  if (type === "tool_call") {
    return [{
      kind: "tool_call",
      ts,
      toolUseId: asString(parsed.toolCallId),
      name: redactSecrets(asString(parsed.toolName) || asString(parsed.title) || "tool"),
      input: parsed.rawInput ?? {},
    }];
  }

  if (type === "tool_call_update") {
    const status = asString(parsed.status);
    // Intermediate updates (null / in_progress) carry no final output; dropping
    // them avoids duplicate results. They must never render as "event:" lines.
    if (status !== "completed" && status !== "failed") return [];
    const raw = asRecord(parsed.rawOutput);
    const exitCode = raw && typeof raw.exit_code === "number" ? raw.exit_code : 0;
    return [{
      kind: "tool_result",
      ts,
      toolUseId: asString(parsed.toolCallId),
      content: toolResultContent(parsed),
      isError: status === "failed" || exitCode !== 0,
    }];
  }

  return [{ kind: "system", ts, text: "event: " + (type || "unknown") }];
}

type StreamKind = "thinking" | "assistant";

const SECRET_STARTERS = [
  "sk-", "xai-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
  "akia", "asia", "eyj", "bearer", "basic", "authorization", "-----begin",
];
const URL_PREFIXES = ["h", "ht", "htt", "http", "https", "http:", "https:", "http:/", "https:/"];

const WORD_ASSIGN_RE = new RegExp("^" + SENSITIVE_NAME + "\\s*[:=]", "i");
const BARE_SENSITIVE_RE = new RegExp("^" + SENSITIVE_NAME + "$", "i");
const ASSIGN_TAIL_RE = new RegExp(
  '(["\']?)' +
    SENSITIVE_NAME +
    '\\1(?:\\s*[:=]\\s*(?:(?:bearer|basic|token)(?:\\s+[^\\s"\']*)?|"(?:\\\\.|[^"\\\\])*|\'(?:\\\\.|[^\'\\\\])*|[^\\s"\']*)?|\\s+)?$',
  "i",
);

/**
 * Index from which the tail of buf must be held back because it could be the
 * start of a secret that continues in a later chunk. Returns buf.length when
 * the whole buffer is safe to emit.
 */
export function heldTailStart(buf: string): number {
  let hold = buf.length;
  const consider = (index: number) => {
    if (index >= 0 && index < hold) hold = index;
  };

  let start = buf.length;
  while (start > 0 && !/\s/.test(buf[start - 1]!)) start--;
  const word = buf.slice(start);
  if (word) {
    const lower = word.toLowerCase();
    const prefixOfStarter = SECRET_STARTERS.some((starter) => starter.startsWith(lower));
    const startedToken = /^(?:sk-|xai-|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]*|eyJ[A-Za-z0-9_.-]*|-----BEGIN)/i.test(word);
    const assignment = WORD_ASSIGN_RE.test(word) || word.startsWith("=");
    // A URL may still be collecting "user:password@" credentials.
    const url = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*$/i.test(word) || /:\/\/[^/\s@]*$/.test(word);
    const urlPrefix = URL_PREFIXES.includes(lower);
    if (prefixOfStarter || startedToken || assignment || url || urlPrefix) consider(start);
  }

  const bearer = /(?:^|[^A-Za-z0-9_-])((?:bearer|basic)(?:\s+[^\s]*)?)$/i.exec(buf);
  if (bearer) consider(buf.length - bearer[1]!.length);
  const auth = /(?:^|[^A-Za-z0-9_-])(authorization\s*[:=]?\s*(?:(?:bearer|basic|token)(?:\s+[^\s]*)?)?)$/i.exec(buf);
  if (auth) consider(buf.length - auth[1]!.length);

  // Sensitive name, optional spaces around "=" or ":", then a value that has
  // not ended (including quoted values with spaces and scheme-prefixed auth).
  const assign = ASSIGN_TAIL_RE.exec(buf);
  if (assign) {
    const frag = assign[0];
    const hasSep = frag.includes("=") || frag.includes(":");
    if (hasSep || BARE_SENSITIVE_RE.test(frag.trim().replace(/^["']|["']$/g, ""))) {
      consider(buf.length - frag.length);
    }
  }

  // A reasoning-turn newline can land between JWT parts after a dot.
  const jwtOpen = /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]+\.\s*(?:[A-Za-z0-9_-]+\.\s*)?[A-Za-z0-9_-]*)$/.exec(buf);
  if (jwtOpen) consider(buf.length - jwtOpen[1]!.length);

  const pem = /-----BEGIN[\s\S]*$/i.exec(buf);
  if (pem && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pem[0]!)) consider(pem.index);

  // Hold every trailing standard or url-safe base64 run, regardless of length,
  // until a delimiter completes it and it can be classified.
  let b64Start = buf.length;
  while (b64Start > 0) {
    const c = buf.charCodeAt(b64Start - 1);
    const isBase64 =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 || c === 47 || c === 61 || c === 45 || c === 95;
    if (!isBase64) break;
    b64Start--;
  }
  consider(b64Start);

  const urlOpen = /(?:^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/(?:[^/\s@]+:\s*)?[^/\s@]*)$/i.exec(buf);
  if (urlOpen) consider(buf.length - urlOpen[1]!.length);

  return hold;
}

// Longest fixed prefix is "authorization" / "github_pat_"; 512 leaves slack
// for a long credential value while bounding rescans of the held tail.
const HOLD_CAP = 512;

type QueueItem =
  | { type: "text"; kind: StreamKind; ts: string; len: number }
  | { type: "event"; entry: TranscriptEntry };

type ShiftedSpan = { start: number; end: number; alreadyMarked: boolean };

function sliceSegment(raw: string, segStart: number, segEnd: number, spans: ShiftedSpan[]): string {
  let out = "";
  let pos = segStart;
  for (const sp of spans) {
    if (sp.end <= segStart) continue;
    if (sp.start >= segEnd) break;
    if (sp.start > pos) out += raw.slice(pos, sp.start);
    if (!sp.alreadyMarked && sp.start >= segStart && sp.start < segEnd) {
      out += REDACTED;
    }
    pos = Math.min(segEnd, sp.end);
  }
  if (pos < segEnd) out += raw.slice(pos, segEnd);
  return out;
}

// Single-stream redacting parser.
//
// The redactor sees one logical text stream per run (all thought and text
// chunks concatenated in arrival order). Tool calls, tool results, and
// thinking/text switches are invisible to it: they never flush, seal, or reset
// held text. Instead, text segments and non-text events share one FIFO queue,
// and each event is released only once all text preceding it has been
// committed by the redactor, preserving exact UI order.
export function createGrokStdoutParser() {
  let thoughtBoundary = createTurnBoundaryState();
  let pending = "";
  let emittedTail = "";
  let queue: QueueItem[] = [];
  // Fail-closed suppression when an unfinished secret exceeds HOLD_CAP (512).
  let oversized: "pem" | "token" | null = null;
  let pemTail = "";

  function drainLeadingEvents(out: TranscriptEntry[]): void {
    while (queue.length > 0 && queue[0]!.type === "event") {
      out.push((queue.shift() as { type: "event"; entry: TranscriptEntry }).entry);
    }
  }

  function commit(upto: number, out: TranscriptEntry[], opts?: { flush?: boolean }): void {
    if (upto <= 0) {
      drainLeadingEvents(out);
      return;
    }
    const base = emittedTail.length;
    const slice = pending.slice(0, upto);
    const combined = emittedTail + slice;
    const spans: ShiftedSpan[] = [];
    for (const [s, e] of findRedactedSpans(combined, { unterminatedPem: opts?.flush })) {
      const start = Math.max(0, s - base);
      const end = Math.min(upto, e - base);
      if (end > start) spans.push({ start, end, alreadyMarked: s < base });
    }

    let consumed = 0;
    while (consumed < upto && queue.length > 0) {
      const front = queue[0]!;
      if (front.type === "event") {
        out.push(front.entry);
        queue.shift();
        continue;
      }
      const take = Math.min(front.len, upto - consumed);
      const text = sliceSegment(slice, consumed, consumed + take, spans);
      if (text) {
        out.push({ kind: front.kind, ts: front.ts, text, delta: true } as TranscriptEntry);
      }
      consumed += take;
      front.len -= take;
      if (front.len === 0) queue.shift();
    }

    emittedTail = combined.slice(-80);
    pending = pending.slice(upto);
    drainLeadingEvents(out);
  }

  function appendText(kind: StreamKind, ts: string, text: string, out: TranscriptEntry[]): void {
    if (!text) return;
    const last = queue[queue.length - 1];
    if (last && last.type === "text" && last.kind === kind && last.ts === ts) {
      last.len += text.length;
    } else {
      queue.push({ type: "text", kind, ts, len: text.length });
    }
    pending += text;

    const combined = emittedTail + pending;
    let holdCombined = heldTailStart(combined);
    // A trailing base64 run can be the end of a larger secret (a closed PEM,
    // JWT or labelled value). Keep the whole secret together for classification.
    if (holdCombined > emittedTail.length && holdCombined < combined.length) {
      for (const [start, end] of findRedactedSpans(combined)) {
        if (start >= holdCombined) break;
        if (end > holdCombined) {
          holdCombined = start;
          break;
        }
      }
    }
    const holdPending = Math.max(0, Math.min(pending.length, holdCombined - emittedTail.length));

    if (pending.length - holdPending > HOLD_CAP) {
      commit(holdPending, out);
      const isPem =
        /-----BEGIN/i.test(pending) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending);
      let marked = false;
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (item.type === "event") {
          out.push(item.entry);
        } else if (!marked) {
          out.push({ kind: item.kind, ts: item.ts, text: REDACTED, delta: true } as TranscriptEntry);
          marked = true;
        }
      }
      oversized = isPem ? "pem" : "token";
      pemTail = isPem ? pending.slice(-64) : "";
      pending = "";
      emittedTail = "";
    } else {
      commit(holdPending, out);
    }
  }

  return {
    parseLine(line: string, ts: string): TranscriptEntry[] {
      const parsedLine = asRecord(safeJsonParse(line));
      const runEnded = asString(parsedLine?.type).trim() === "end";
      const entries = parseLineInternal(line, ts, thoughtBoundary);
      const out: TranscriptEntry[] = [];

      for (const entry of entries) {
        if (entry.kind === "thinking" || entry.kind === "assistant") {
          let text = entry.text;
          if (oversized === "pem") {
            const combined = pemTail + text;
            const marker = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(combined);
            if (!marker) {
              pemTail = combined.slice(-64);
              continue;
            }
            const endInText = Math.max(0, marker.index + marker[0].length - pemTail.length);
            oversized = null;
            pemTail = "";
            text = text.slice(endInText);
            if (!text) continue;
          } else if (oversized === "token") {
            const m = /[\s"'@]/.exec(text);
            if (!m) continue;
            oversized = null;
            text = text.slice(m.index);
            if (!text) continue;
          }
          appendText(entry.kind, ts, text, out);
        } else if (runEnded) {
          commit(pending.length, out, { flush: true });
          emittedTail = "";
          oversized = null;
          pemTail = "";
          out.push(redactEntry(entry));
        } else {
          const redacted = redactEntry(entry);
          if (queue.length === 0 && pending.length === 0) {
            out.push(redacted);
          } else {
            queue.push({ type: "event", entry: redacted });
          }
        }
      }
      return out;
    },
    flush(): TranscriptEntry[] {
      const out: TranscriptEntry[] = [];
      commit(pending.length, out, { flush: true });
      return out;
    },
    reset() {
      thoughtBoundary = createTurnBoundaryState();
      pending = "";
      emittedTail = "";
      queue = [];
      oversized = null;
      pemTail = "";
    },
  };
}

// Stateless fallback for callers that haven't migrated to the stateful factory.
// Without state, consecutive thought chunks at reasoning-turn boundaries can
// still appear merged, and a secret split across chunks cannot be detected;
// prefer createGrokStdoutParser for live transcripts.
export function parseGrokStdoutLine(line: string, ts: string): TranscriptEntry[] {
  return parseLineInternal(line, ts, createTurnBoundaryState()).map(redactEntry);
}
