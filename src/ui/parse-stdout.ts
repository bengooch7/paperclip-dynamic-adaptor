import type { TranscriptEntry } from "@paperclipai/adapter-utils";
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
// assignments), extended with sk- keys and GitHub tokens.
export function redactSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, REDACTED)
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + REDACTED)
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|KEY))\s*=\s*("[^"]*"|'[^']*'|[^\s'"]+)/gi, "$1=" + REDACTED)
    .replace(/\b(authorization)\s*:\s*(?:bearer\s+)?[^\s'"]+/gi, "$1: " + REDACTED)
    .replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) out[key] = redactValue(item);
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
  const raw = asRecord(parsed.rawOutput);
  if (!raw) return "";
  const prompt = asString(raw.output_for_prompt);
  if (prompt) return prompt;
  if (Array.isArray(raw.output) && raw.output.every((n) => typeof n === "number")) {
    try {
      return new TextDecoder().decode(Uint8Array.from(raw.output as number[]));
    } catch {
      return "";
    }
  }
  return "";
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
      name: asString(parsed.toolName) || asString(parsed.title) || "tool",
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

const SECRET_STARTERS = ["sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "bearer", "authorization"];

/**
 * Index from which the tail of buf must be held back because it could be the
 * start of a secret that continues in a later chunk. Returns buf.length when
 * the whole buffer is safe to emit.
 */
export function heldTailStart(buf: string): number {
  let hold = buf.length;

  // Trailing non-whitespace run. Hold it only when it could still grow into a
  // secret: a prefix of a secret starter, a started sk-/gh token, or an
  // assignment whose value has begun. Ordinary words are emitted immediately.
  let start = buf.length;
  while (start > 0 && !/\s/.test(buf[start - 1]!)) start--;
  const word = buf.slice(start);
  if (word) {
    const lower = word.toLowerCase();
    const prefixOfStarter = SECRET_STARTERS.some((starter) => starter.startsWith(lower));
    const startedToken = /^(?:sk-|gh[pousr]_|github_pat_)/i.test(word);
    const assignment = /^[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|KEY)=/i.test(word)
      || word.startsWith("=");
    if (prefixOfStarter || startedToken || assignment) hold = start;
  }

  // "Bearer <token>" spans whitespace. Hold from the keyword while the value
  // may still be growing, including when only "Bearer" or "Bearer " is present.
  const bearer = /(?:^|[^A-Za-z0-9_])(bearer(?:\s+[^\s]*)?)$/i.exec(buf);
  if (bearer) {
    const kwStart = buf.length - bearer[1]!.length;
    hold = Math.min(hold, kwStart);
  }
  const auth = /(?:^|[^A-Za-z0-9_])(authorization\s*:?\s*(?:bearer)?(?:\s*[^\s]*)?)$/i.exec(buf);
  if (auth) {
    const kwStart = buf.length - auth[1]!.length;
    hold = Math.min(hold, kwStart);
  }
  return hold;
}

export function createGrokStdoutParser() {
  let thoughtBoundary = createTurnBoundaryState();
  let pending = "";
  let pendingKind: StreamKind | null = null;
  let pendingTs = "";
  // Recently emitted text, so a value whose NAME= was already emitted
  // (for example "FOO_TOKEN" then "=secret") is still recognized.
  let emittedTail = "";

  function redactPiece(text: string): string {
    // Compare the redacted form of the recent original text before and after
    // this piece, and emit only the newly redacted suffix. This avoids
    // repeating "[REDACTED]" when a later chunk extends an already-redacted value.
    const before = redactSecrets(emittedTail);
    const combined = emittedTail + text;
    const after = redactSecrets(combined);
    let same = 0;
    while (same < before.length && same < after.length && before[same] === after[same]) same++;
    const out = after.slice(same);
    emittedTail = combined.slice(-80);
    return out;
  }

  function emitHeld(upto: number): TranscriptEntry[] {
    if (!pendingKind || upto <= 0) return [];
    const text = redactPiece(pending.slice(0, upto));
    pending = pending.slice(upto);
    const entry = { kind: pendingKind, ts: pendingTs, text, delta: true } as TranscriptEntry;
    if (!pending) pendingKind = null;
    return text ? [entry] : [];
  }

  function flushPending(): TranscriptEntry[] {
    return emitHeld(pending.length);
  }

  return {
    parseLine(line: string, ts: string): TranscriptEntry[] {
      const entries = parseLineInternal(line, ts, thoughtBoundary);
      const out: TranscriptEntry[] = [];
      for (const entry of entries) {
        if (entry.kind === "thinking" || entry.kind === "assistant") {
          if (pendingKind && pendingKind !== entry.kind) out.push(...flushPending());
          if (pendingKind && pendingKind !== entry.kind) emittedTail = "";
          pendingKind = entry.kind;
          pendingTs = ts;
          pending += entry.text;
          out.push(...emitHeld(heldTailStart(pending)));
        } else {
          out.push(...flushPending());
          emittedTail = "";
          out.push(redactEntry(entry));
        }
      }
      return out;
    },
    flush(): TranscriptEntry[] {
      return flushPending();
    },
    reset() {
      thoughtBoundary = createTurnBoundaryState();
      pending = "";
      pendingKind = null;
      pendingTs = "";
      emittedTail = "";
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
