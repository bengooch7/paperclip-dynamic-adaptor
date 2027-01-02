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
  return closed.replace(/-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----[\s\S]*$/g, REDACTED);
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

const SECRET_STARTERS = [
  "sk-", "xai-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
  "akia", "asia", "eyj", "bearer", "basic", "authorization", "-----begin",
];
const URL_PREFIXES = ["h", "ht", "htt", "http", "https", "http:", "https:", "http:/", "https:/"];
const ALL_TRIGGER_PREFIXES = [...SECRET_STARTERS, "http://", "https://"];
const AUTH_SCHEMES = ["bearer", "basic", "token"];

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

  const b64 = /(?:^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{16,}={0,2})$/.exec(buf);
  if (b64 && /[0-9+/=]/.test(b64[1]!)) consider(buf.length - b64[1]!.length);

  const urlOpen = /(?:^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/(?:[^/\s@]+:\s*)?[^/\s@]*)$/i.exec(buf);
  if (urlOpen) consider(buf.length - urlOpen[1]!.length);

  return hold;
}

// Longest fixed prefix is "authorization" / "github_pat_"; 512 leaves slack
// for a long credential value while bounding rescans of the held tail.
const HOLD_CAP = 512;

type Continuation =
  | { kind: "pem"; tail: string }
  | { kind: "trigger-prefix"; prefix: string }
  | { kind: "url" }
  | { kind: "label-expect" }
  | { kind: "value-expect"; schemeSeen: boolean }
  | { kind: "scheme-prefix"; prefix: string }
  | { kind: "quoted"; quote: '"' | "'"; escaped: boolean }
  | { kind: "value-body" }
  | { kind: "jwt" }
  | { kind: "token" };

const QUOTED_OPEN_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*[:=]\\s*(["\'])([\\s\\S]*)$', "i");
const SCHEME_DONE_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*[:=]\\s*(?:bearer|basic|token)\\s*$', "i");
const SCHEME_PART_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*[:=]\\s*([A-Za-z]+)$', "i");
const SEP_END_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*[:=]\\s*$', "i");
const VALUE_BODY_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*[:=]\\s*(?:(?:bearer|basic|token)\\s+)?[^\\s"\']+$', "i");
const BARE_LABEL_END_RE = new RegExp('(["\']?)' + SENSITIVE_NAME + '\\1\\s*$', "i");

function scanQuoted(text: string, quote: '"' | "'", escaped: boolean): { closedAt: number; escaped: boolean } {
  let esc = escaped;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === quote) return { closedAt: i + 1, escaped: false };
  }
  return { closedAt: -1, escaped: esc };
}

function classifyContinuation(held: string): Continuation {
  if (/-----BEGIN/i.test(held) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(held)) {
    return { kind: "pem", tail: held.slice(-64) };
  }

  let wStart = held.length;
  while (wStart > 0 && !/\s/.test(held[wStart - 1]!)) wStart--;
  const word = held.slice(wStart);
  const lower = word.toLowerCase();

  // Proper prefix of a multi-character trigger (e.g. "-----BEG", "https:", "Auth").
  if (word && ALL_TRIGGER_PREFIXES.some((t) => t !== lower && t.startsWith(lower))) {
    return { kind: "trigger-prefix", prefix: word };
  }
  if (/:\/\/(?:[^/\s@]+:\s*)?[^/\s@]*$/.test(held)) {
    return { kind: "url" };
  }

  const quoted = QUOTED_OPEN_RE.exec(held);
  if (quoted) {
    const q = quoted[2] as '"' | "'";
    const scan = scanQuoted(quoted[3]!, q, false);
    if (scan.closedAt < 0) return { kind: "quoted", quote: q, escaped: scan.escaped };
  }

  if (/(?:^|[^A-Za-z0-9_-])(?:bearer|basic)\s*$/i.test(held) || SCHEME_DONE_RE.test(held)) {
    return { kind: "value-expect", schemeSeen: true };
  }
  const schemePart = SCHEME_PART_RE.exec(held);
  if (schemePart) {
    const part = schemePart[2]!.toLowerCase();
    if (AUTH_SCHEMES.some((s) => s !== part && s.startsWith(part))) {
      return { kind: "scheme-prefix", prefix: part };
    }
  }
  if (SEP_END_RE.test(held)) {
    return { kind: "value-expect", schemeSeen: false };
  }
  if (VALUE_BODY_RE.test(held) || /(?:^|[^A-Za-z0-9_-])(?:bearer|basic)\s+[^\s"']+$/i.test(held)) {
    return { kind: "value-body" };
  }
  if (BARE_LABEL_END_RE.test(held)) {
    return { kind: "label-expect" };
  }
  if (/(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_.\s-]*$/i.test(held)) {
    return { kind: "jwt" };
  }
  return { kind: "token" };
}

function stepContinuation(
  initial: Continuation,
  input: string,
): { next: Continuation | null; rest: string; suppressed: boolean } {
  let state: Continuation = initial;
  let text = input;
  let suppressed = false;

  for (let guard = 0; guard < 12; guard++) {
    if (!text) return { next: state, rest: "", suppressed };

    if (state.kind === "pem") {
      const combined = state.tail + text;
      const marker = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(combined);
      suppressed = true;
      if (!marker) {
        state = { kind: "pem", tail: combined.slice(-64) };
        return { next: state, rest: "", suppressed };
      }
      const endInText = Math.max(0, marker.index + marker[0].length - state.tail.length);
      return { next: null, rest: text.slice(endInText), suppressed };
    }

    if (state.kind === "quoted") {
      const scan = scanQuoted(text, state.quote, state.escaped);
      suppressed = true;
      if (scan.closedAt < 0) {
        state = { kind: "quoted", quote: state.quote, escaped: scan.escaped };
        return { next: state, rest: "", suppressed };
      }
      return { next: null, rest: text.slice(scan.closedAt), suppressed };
    }

    if (state.kind === "url") {
      const ws = /^\s*/.exec(text)![0].length;
      const afterWs = text.slice(ws);
      if (!afterWs) return { next: state, rest: "", suppressed };
      const m = /[@/\s]/.exec(afterWs);
      if (!m) return { next: state, rest: "", suppressed: true };
      return { next: null, rest: afterWs.slice(m.index), suppressed: suppressed || m.index > 0 };
    }

    if (state.kind === "trigger-prefix") {
      const ws = /^\s*/.exec(text)![0].length;
      const trimmed = text.slice(ws);
      if (!trimmed) return { next: state, rest: "", suppressed };
      const combined = state.prefix + trimmed;
      const lower = combined.toLowerCase();
      if (/^-----begin/i.test(combined)) {
        state = { kind: "pem", tail: state.prefix };
        text = trimmed;
        suppressed = true;
        continue;
      }
      const urlMatch = /^https?:\/\//i.exec(combined);
      if (urlMatch) {
        const drop = Math.max(0, urlMatch[0].length - state.prefix.length);
        state = { kind: "url" };
        text = trimmed.slice(drop);
        suppressed = true;
        continue;
      }
      const authMatch = /^authorization(?=$|[^A-Za-z0-9_-])/i.exec(combined);
      if (authMatch) {
        const drop = Math.max(0, authMatch[0].length - state.prefix.length);
        state = { kind: "label-expect" };
        text = trimmed.slice(drop);
        suppressed = true;
        continue;
      }
      const schemeMatch = /^(?:bearer|basic)(?=$|[^A-Za-z0-9_-])/i.exec(combined);
      if (schemeMatch) {
        const drop = Math.max(0, schemeMatch[0].length - state.prefix.length);
        state = { kind: "value-expect", schemeSeen: true };
        text = trimmed.slice(drop);
        suppressed = true;
        continue;
      }
      if (/^eyj/i.test(combined)) {
        state = { kind: "jwt" };
        text = trimmed;
        continue;
      }
      if (/^(?:sk-|xai-|gh[pousr]_|github_pat_|akia|asia)/i.test(combined)) {
        state = { kind: "token" };
        text = trimmed;
        continue;
      }
      const sensMatch = new RegExp("^" + SENSITIVE_NAME + "(?=$|[\\s:=])", "i").exec(combined);
      if (sensMatch) {
        const drop = Math.max(0, sensMatch[0].length - state.prefix.length);
        state = { kind: "label-expect" };
        text = trimmed.slice(drop);
        suppressed = true;
        continue;
      }
            if (ALL_TRIGGER_PREFIXES.some((t) => t.startsWith(lower))) {
        state = { kind: "trigger-prefix", prefix: combined };
        return { next: state, rest: "", suppressed: true };
      }
      state = { kind: "token" };
      text = trimmed;
      continue;
    }

    if (state.kind === "label-expect") {
      const ws = /^\s*/.exec(text)![0].length;
      const trimmed = text.slice(ws);
      if (!trimmed) return { next: state, rest: "", suppressed };
      if (trimmed[0] === ":" || trimmed[0] === "=") {
        state = { kind: "value-expect", schemeSeen: false };
        text = trimmed.slice(1);
        suppressed = true;
        continue;
      }
      state = { kind: "value-body" };
      text = trimmed;
      continue;
    }

    if (state.kind === "scheme-prefix") {
      const ws = /^\s*/.exec(text)![0].length;
      const trimmed = text.slice(ws);
      if (!trimmed) return { next: state, rest: "", suppressed };
      const letters = /^[A-Za-z]+/.exec(trimmed);
      if (letters) {
        const combined = state.prefix + letters[0].toLowerCase();
        const afterLetters = trimmed.slice(letters[0].length);
        if (AUTH_SCHEMES.includes(combined) && (!afterLetters || /^\s/.test(afterLetters))) {
          state = { kind: "value-expect", schemeSeen: true };
          text = afterLetters;
          suppressed = true;
          continue;
        }
        if (!afterLetters && AUTH_SCHEMES.some((s) => s.startsWith(combined))) {
          state = { kind: "scheme-prefix", prefix: combined };
          return { next: state, rest: "", suppressed: true };
        }
      }
      state = { kind: "value-body" };
      text = trimmed;
      continue;
    }

    if (state.kind === "value-expect") {
      const ws = /^\s*/.exec(text)![0].length;
      const trimmed = text.slice(ws);
      if (!trimmed) return { next: state, rest: "", suppressed };
      if (trimmed[0] === '"' || trimmed[0] === "'") {
        state = { kind: "quoted", quote: trimmed[0] as '"' | "'", escaped: false };
        text = trimmed.slice(1);
        suppressed = true;
        continue;
      }
      if (!state.schemeSeen) {
        const scheme = /^(?:bearer|basic|token)(?=$|\s)/i.exec(trimmed);
        if (scheme) {
          state = { kind: "value-expect", schemeSeen: true };
          text = trimmed.slice(scheme[0].length);
          suppressed = true;
          continue;
        }
        if (/^[A-Za-z]+$/.test(trimmed) && AUTH_SCHEMES.some((s) => s.startsWith(trimmed.toLowerCase()))) {
          state = { kind: "scheme-prefix", prefix: trimmed.toLowerCase() };
          return { next: state, rest: "", suppressed: true };
        }
      }
      state = { kind: "value-body" };
      text = trimmed;
      continue;
    }

    if (state.kind === "value-body") {
      const m = /[\s"']/.exec(text);
      if (!m) return { next: state, rest: "", suppressed: true };
      return { next: null, rest: text.slice(m.index), suppressed: suppressed || m.index > 0 };
    }

    if (state.kind === "jwt") {
      const m = /[^A-Za-z0-9_.=+\/\r\n-]/.exec(text);
      if (!m) return { next: state, rest: "", suppressed: true };
      return { next: null, rest: text.slice(m.index), suppressed: suppressed || m.index > 0 };
    }

    // Bare token continuation.
    const m = /[^A-Za-z0-9_=+\/.-]/.exec(text);
    if (!m) return { next: state, rest: "", suppressed: true };
    return { next: null, rest: text.slice(m.index), suppressed: suppressed || m.index > 0 };
  }

  return { next: state, rest: "", suppressed };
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
  let continuation: Continuation | null = null;
  let continuationMarked = false;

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
      const parsedLine = asRecord(safeJsonParse(line));
      const runEnded = asString(parsedLine?.type).trim() === "end";
      const entries = parseLineInternal(line, ts, thoughtBoundary);
      const out: TranscriptEntry[] = [];

      function sealHeld(): TranscriptEntry[] {
        if (!pending) return [];
        const held = pending;
        const kind = pendingKind;
        const stamp = pendingTs;
        continuation = classifyContinuation(emittedTail + held);
        continuationMarked = false;
        pending = "";
        pendingKind = null;
        emittedTail = "";
        if (!kind) return [];
        return [{ kind, ts: stamp, text: REDACTED, delta: true } as TranscriptEntry];
      }

      function applyContinuation(text: string, kind: StreamKind): string | null {
        if (!continuation) return text;
        const step = stepContinuation(continuation, text);
        // Show that a suppressed continuation was removed, once per run.
        if (step.suppressed && !continuationMarked) {
          out.push({ kind, ts, text: REDACTED, delta: true } as TranscriptEntry);
          continuationMarked = true;
        }
        continuation = step.next;
        if (!continuation) continuationMarked = false;
        return continuation ? null : step.rest;
      }

      for (const entry of entries) {
        if (continuation && (entry.kind === "thinking" || entry.kind === "assistant")) {
          const rest = applyContinuation(entry.text, entry.kind);
          if (rest === null || !rest) continue;
          lastStreamKind = entry.kind;
          pendingKind = entry.kind;
          pendingTs = ts;
          pending += rest;
          const combined = emittedTail + pending;
          const holdPending = Math.max(0, Math.min(pending.length, heldTailStart(combined) - emittedTail.length));
          out.push(...emitHeld(holdPending));
          continue;
        }
        if (continuation && !runEnded) {
          out.push(redactEntry(entry));
          continue;
        }
        if (entry.kind === "thinking" || entry.kind === "assistant") {
          if (lastStreamKind && lastStreamKind !== entry.kind) {
            if (pending) out.push(...sealHeld());
            else out.push(...flushPending());
          }
          lastStreamKind = entry.kind;
          let incoming = entry.text;
          if (continuation) {
            const rest = applyContinuation(incoming, entry.kind);
            if (rest === null || !rest) continue;
            incoming = rest;
          }
          pendingKind = entry.kind;
          pendingTs = ts;
          pending += incoming;
          const combined = emittedTail + pending;
          const holdCombined = heldTailStart(combined);
          const holdPending = Math.max(0, Math.min(pending.length, holdCombined - emittedTail.length));
          if (pending.length - holdPending > HOLD_CAP) {
            out.push(...emitHeld(holdPending));
            if (pendingKind) {
              out.push({ kind: pendingKind, ts: pendingTs, text: REDACTED, delta: true } as TranscriptEntry);
            }
            continuation = classifyContinuation(emittedTail + pending);
            continuationMarked = true;
            pending = "";
            pendingKind = null;
            emittedTail = "";
          } else {
            out.push(...emitHeld(holdPending));
          }
        } else if (runEnded) {
          if (pending) out.push(...sealHeld());
          continuation = null;
          continuationMarked = false;
          emittedTail = "";
          lastStreamKind = null;
          out.push(redactEntry(entry));
        } else {
          if (pending) out.push(...sealHeld());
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
      continuation = null;
      continuationMarked = false;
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
