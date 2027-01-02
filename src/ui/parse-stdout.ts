import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import { isSensitiveKey, redactSecretsForDisplay, SENSITIVE_NAME } from "../shared/secret-redaction.js";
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
  const closed = redactSecretsForDisplay(text);
  // An unterminated PEM block is still a secret when the stream ends.
  return closed.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g, REDACTED);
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

const SECRET_STARTERS = ["sk-", "xai-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "akia", "asia", "eyj", "bearer", "authorization", "-----begin"];

/**
 * Index from which the tail of buf must be held back because it could be the
 * start of a secret that continues in a later chunk. Returns buf.length when
 * the whole buffer is safe to emit.
 */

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
    const assignment = new RegExp("^" + SENSITIVE_NAME + "\\s*=", "i").test(word) || word.startsWith("=");
    // A URL may still be collecting "user:password@" credentials.
    const url = /^[a-z][a-z0-9+.-]*:\/\/[^\s@]*$/i.test(word) || /:\/\/[^\s@]*$/.test(word);
    const urlPrefix = ["h", "ht", "htt", "http", "https", "http:", "https:", "http:/", "https:/"].includes(lower);
    if (prefixOfStarter || startedToken || assignment || url || urlPrefix) consider(start);
  }

  const bearer = /(?:^|[^A-Za-z0-9_])(bearer(?:\s+[^\s]*)?)$/i.exec(buf);
  if (bearer) consider(buf.length - bearer[1]!.length);
  const auth = /(?:^|[^A-Za-z0-9_])(authorization\s*:?\s*(?:bearer)?(?:\s*[^\s]*)?)$/i.exec(buf);
  if (auth) consider(buf.length - auth[1]!.length);

  // Sensitive name, optional spaces around "=", then a value that has not ended.
  // A quoted value may contain spaces, so it ends only at the closing quote.
  const assign = new RegExp("(?:^|[^A-Za-z0-9_])(" + SENSITIVE_NAME + "(?:\\s*=\\s*(?:\"[^\"]*|\'[^\']*|[^\\s\"\']*)?|\\s+))?$", "i").exec(buf);
  if (assign && assign[1]) {
    const frag = assign[1];
    const nameOnly = !frag.includes("=");
    // A bare name is only held when it is a sensitive name, not any word.
    if (!nameOnly || new RegExp("^" + SENSITIVE_NAME + "$", "i").test(frag.trim())) {
      consider(buf.length - frag.length);
    }
  }

  // Unfinished URL credentials: scheme://... without "@" yet, possibly split
  // before the scheme is complete.
  const quotedKey = /(?:^|[^A-Za-z0-9_])(["']?)(x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization)\1\s*[:=]\s*(?:"[^"]*|'[^']*|[^\s"']*)?$/i.exec(buf);
  if (quotedKey) consider(buf.length - quotedKey[0]!.length + (quotedKey[0]!.match(/^[^A-Za-z0-9_"']/) ? 1 : 0));

  // A reasoning-turn newline can land between JWT parts after a dot.
  const jwtOpen = /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]+\.\s*(?:[A-Za-z0-9_-]+\.\s*)?[A-Za-z0-9_-]*)$/.exec(buf);
  if (jwtOpen) consider(buf.length - jwtOpen[1]!.length);

  const pem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/i.exec(buf);
  if (pem && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pem[0]!)) consider(pem.index);

  const b64 = /(?:^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{16,}={0,2})$/.exec(buf);
  if (b64 && /[0-9+/=]/.test(b64[1]!)) consider(buf.length - b64[1]!.length);

  const urlOpen = /(?:^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s@]*)$/i.exec(buf);
  if (urlOpen) consider(buf.length - urlOpen[1]!.length);

  return hold;
}

// Longest fixed prefix is "authorization" / "github_pat_"; 512 leaves slack
// for a long credential value while bounding rescans of the held tail.
const HOLD_CAP = 512;

function suppressionEnd(text: string): number {
  const m = /[\s"'@]/.exec(text);
  return m ? m.index + 1 : -1;
}

export function createGrokStdoutParser() {
  let thoughtBoundary = createTurnBoundaryState();
  let pending = "";
  let pendingKind: StreamKind | null = null;
  let pendingTs = "";
  // Recently emitted text, so a value whose NAME= was already emitted
  // (for example "FOO_TOKEN" then "=secret") is still recognized.
  let emittedTail = "";
  // Last stream kind that produced text, kept separately from pendingKind
  // because flushing clears pendingKind.
  let lastStreamKind: StreamKind | null = null;
  let suppressing = false;
  let suppressingPem = false;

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
        if (suppressing && (entry.kind === "thinking" || entry.kind === "assistant")) {
          // Still inside an oversized secret: drop text until a delimiter.
          const text = entry.text;
          let end = -1;
          if (suppressingPem) {
            const marker = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(text);
            end = marker ? marker.index + marker[0].length : -1;
          } else {
            end = suppressionEnd(text);
          }
          if (end < 0) continue;
          suppressing = false;
          suppressingPem = false;
          const rest = text.slice(end);
          if (!rest) continue;
          pendingKind = entry.kind;
          pendingTs = ts;
          pending = rest;
          const combined = emittedTail + pending;
          const holdPending = Math.max(0, Math.min(pending.length, heldTailStart(combined) - emittedTail.length));
          out.push(...emitHeld(holdPending));
          continue;
        }
        if (entry.kind === "thinking" || entry.kind === "assistant") {
          if (lastStreamKind && lastStreamKind !== entry.kind) {
            const unfinishedPem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending)
              && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending);
            out.push(...flushPending());
            emittedTail = "";
            if (unfinishedPem) {
              suppressing = true;
              suppressingPem = true;
            }
          }
          lastStreamKind = entry.kind;
          pendingKind = entry.kind;
          pendingTs = ts;
          pending += entry.text;
          const combined = emittedTail + pending;
          const holdCombined = heldTailStart(combined);
          let holdPending = Math.max(0, Math.min(pending.length, holdCombined - emittedTail.length));
          // Bound the held tail. Past the cap, fail closed: emit one redaction
          // marker and drop the rest of the unfinished secret until it ends.
          if (pending.length - holdPending > HOLD_CAP) {
            out.push(...emitHeld(holdPending));
            if (pendingKind) {
              out.push({ kind: pendingKind, ts: pendingTs, text: REDACTED, delta: true } as TranscriptEntry);
            }
            suppressing = true;
            suppressingPem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending);
            pending = "";
            pendingKind = null;
          } else {
            out.push(...emitHeld(holdPending));
          }
        } else {
          const unfinishedPem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending)
            && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending);
          const runEnded = entry.kind === "system" && /\bend\b|stop_reason=|run completed/.test(String((entry as { text?: string }).text ?? ""));
          out.push(...flushPending());
          emittedTail = "";
          if (runEnded) {
            suppressing = false;
            suppressingPem = false;
            lastStreamKind = null;
          } else if (unfinishedPem) {
            suppressing = true;
            suppressingPem = true;
          }
          // A tool call or other non-text entry does not end an unfinished
          // PEM block or an oversized secret. Keep suppressing until the END
          // marker, a delimiter, or the run end.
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
      lastStreamKind = null;
      suppressing = false;
      suppressingPem = false;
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
