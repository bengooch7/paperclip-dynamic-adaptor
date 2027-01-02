"use strict";
var __paperclipUiParser = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/ui/ui-parser-entry.ts
  var ui_parser_entry_exports = {};
  __export(ui_parser_entry_exports, {
    createStdoutParser: () => createStdoutParser,
    parseStdoutLine: () => parseStdoutLine
  });

  // src/shared/turn-boundary.ts
  function createTurnBoundaryState() {
    return { lastChunk: "", backtickParity: 0 };
  }
  function countBackticks(text) {
    let count = 0;
    for (const ch of text) if (ch === "`") count += 1;
    return count;
  }
  function endsWithSentenceClose(ch) {
    return ch === "." || ch === "?" || ch === "!" || ch === ":" || ch === ";";
  }
  function applyTurnBoundary(state, incoming) {
    if (!incoming) return incoming;
    let output = incoming;
    const prev = state.lastChunk;
    if (prev && !/\s$/.test(prev) && !/^\s/.test(incoming) && /^[A-Z]/.test(incoming) && incoming.length >= 2) {
      const lastChar = prev[prev.length - 1];
      const closingLoneBacktick = prev === "`" && state.backtickParity === 0;
      const looksLikeNewTurn = endsWithSentenceClose(lastChar) || closingLoneBacktick;
      if (looksLikeNewTurn) {
        output = `
${incoming}`;
      }
    }
    state.lastChunk = incoming;
    state.backtickParity = (state.backtickParity + countBackticks(incoming)) % 2;
    return output;
  }

  // src/ui/parse-stdout.ts
  function safeJsonParse(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  function asRecord(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value;
  }
  function asString(value, fallback = "") {
    return typeof value === "string" ? value : fallback;
  }
  function extractErrorText(value) {
    if (typeof value === "string") return value;
    const record = asRecord(value);
    if (!record) return "";
    return asString(record.message) || asString(record.detail) || asString(record.code);
  }
  var REDACTED = "[REDACTED]";
  function redactSecrets(text) {
    return text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED).replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, REDACTED).replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + REDACTED).replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|KEY))\s*=\s*("[^"]*"|'[^']*'|[^\s'"]+)/gi, "$1=" + REDACTED).replace(/\b(authorization)\s*:\s*(?:bearer\s+)?[^\s'"]+/gi, "$1: " + REDACTED).replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
  }
  function redactValue(value) {
    if (typeof value === "string") return redactSecrets(value);
    if (Array.isArray(value)) return value.map(redactValue);
    const record = asRecord(value);
    if (!record) return value;
    const out = {};
    for (const [key, item] of Object.entries(record)) out[key] = redactValue(item);
    return out;
  }
  function redactEntry(entry) {
    const out = { ...entry };
    for (const key of ["text", "content", "input"]) {
      if (key in out) out[key] = redactValue(out[key]);
    }
    return out;
  }
  function toolResultContent(parsed) {
    const parts = [];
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
        return new TextDecoder().decode(Uint8Array.from(raw.output));
      } catch {
        return "";
      }
    }
    return "";
  }
  function parseLineInternal(line, ts, thoughtBoundary) {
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
        sessionId ? "session=" + sessionId : ""
      ].filter(Boolean);
      return [{ kind: "system", ts, text: parts.join(" ") || "run completed" }];
    }
    if (type === "tool_call") {
      return [{
        kind: "tool_call",
        ts,
        toolUseId: asString(parsed.toolCallId),
        name: asString(parsed.toolName) || asString(parsed.title) || "tool",
        input: parsed.rawInput ?? {}
      }];
    }
    if (type === "tool_call_update") {
      const status = asString(parsed.status);
      if (status !== "completed" && status !== "failed") return [];
      const raw = asRecord(parsed.rawOutput);
      const exitCode = raw && typeof raw.exit_code === "number" ? raw.exit_code : 0;
      return [{
        kind: "tool_result",
        ts,
        toolUseId: asString(parsed.toolCallId),
        content: toolResultContent(parsed),
        isError: status === "failed" || exitCode !== 0
      }];
    }
    return [{ kind: "system", ts, text: "event: " + (type || "unknown") }];
  }
  var SECRET_STARTERS = ["sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "bearer", "authorization"];
  function heldTailStart(buf) {
    let hold = buf.length;
    let start = buf.length;
    while (start > 0 && !/\s/.test(buf[start - 1])) start--;
    const word = buf.slice(start);
    if (word) {
      const lower = word.toLowerCase();
      const prefixOfStarter = SECRET_STARTERS.some((starter) => starter.startsWith(lower));
      const startedToken = /^(?:sk-|gh[pousr]_|github_pat_)/i.test(word);
      const assignment = /^[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|KEY)=/i.test(word) || word.startsWith("=");
      if (prefixOfStarter || startedToken || assignment) hold = start;
    }
    const bearer = /(?:^|[^A-Za-z0-9_])(bearer(?:\s+[^\s]*)?)$/i.exec(buf);
    if (bearer) {
      const kwStart = buf.length - bearer[1].length;
      hold = Math.min(hold, kwStart);
    }
    const auth = /(?:^|[^A-Za-z0-9_])(authorization\s*:?\s*(?:bearer)?(?:\s*[^\s]*)?)$/i.exec(buf);
    if (auth) {
      const kwStart = buf.length - auth[1].length;
      hold = Math.min(hold, kwStart);
    }
    return hold;
  }
  function createGrokStdoutParser() {
    let thoughtBoundary = createTurnBoundaryState();
    let pending = "";
    let pendingKind = null;
    let pendingTs = "";
    let emittedTail = "";
    function redactPiece(text) {
      const before = redactSecrets(emittedTail);
      const combined = emittedTail + text;
      const after = redactSecrets(combined);
      let same = 0;
      while (same < before.length && same < after.length && before[same] === after[same]) same++;
      const out = after.slice(same);
      emittedTail = combined.slice(-80);
      return out;
    }
    function emitHeld(upto) {
      if (!pendingKind || upto <= 0) return [];
      const text = redactPiece(pending.slice(0, upto));
      pending = pending.slice(upto);
      const entry = { kind: pendingKind, ts: pendingTs, text, delta: true };
      if (!pending) pendingKind = null;
      return text ? [entry] : [];
    }
    function flushPending() {
      return emitHeld(pending.length);
    }
    return {
      parseLine(line, ts) {
        const entries = parseLineInternal(line, ts, thoughtBoundary);
        const out = [];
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
      flush() {
        return flushPending();
      },
      reset() {
        thoughtBoundary = createTurnBoundaryState();
        pending = "";
        pendingKind = null;
        pendingTs = "";
        emittedTail = "";
      }
    };
  }

  // src/ui/ui-parser-entry.ts
  function createStdoutParser() {
    return createGrokStdoutParser();
  }
  var shared = createGrokStdoutParser();
  function parseStdoutLine(line, ts) {
    return shared.parseLine(line, ts);
  }
  return __toCommonJS(ui_parser_entry_exports);
})();
{
  var __api = { createStdoutParser: __paperclipUiParser.createStdoutParser, parseStdoutLine: __paperclipUiParser.parseStdoutLine };
  if (typeof module === "object" && module && module.exports) { module.exports = __api; }
  else if (typeof exports === "object" && exports) { exports.createStdoutParser = __api.createStdoutParser; exports.parseStdoutLine = __api.parseStdoutLine; }
}
