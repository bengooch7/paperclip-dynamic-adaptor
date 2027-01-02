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

  // src/shared/secret-redaction.ts
  var REDACTED = "[REDACTED]";
  var SENSITIVE_NAME = "(?<![A-Za-z0-9_-])[A-Za-z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|KEY|AUTHORIZATION|CREDENTIALS?)";
  function isSensitiveKey(key) {
    return new RegExp("^" + SENSITIVE_NAME + "$", "i").test(key);
  }
  function redactBase64Secrets(text) {
    return text.replace(/[A-Za-z0-9+/]{16,}={0,2}/g, (run) => {
      if (run.length % 4 !== 0) return run;
      try {
        const binary = atob(run);
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const decoded = new TextDecoder().decode(bytes);
        if (!decoded || decoded.includes("�")) return run;
        if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded)) return run;
        const inner = redactPlain(decoded);
        return inner !== decoded ? REDACTED : run;
      } catch {
        return run;
      }
    });
  }
  function redactPlain(text) {
    return text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED).replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED).replace(/\bxai-[A-Za-z0-9_-]{8,}/g, REDACTED).replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, REDACTED).replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16,}/g, REDACTED).replace(/\beyJ[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+/g, REDACTED).replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + REDACTED).replace(
      new RegExp(
        `(["']?)` + SENSITIVE_NAME + `\\1\\s*[:=]\\s*(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token)\\s+)?[^\\s'"]+)`,
        "gi"
      ),
      (match) => {
        const sep = match.search(/[:=]/);
        const label = match.slice(0, sep + 1);
        const rest = match.slice(sep + 1);
        const quote = rest.match(/^\s*([\"'])/);
        if (quote) return label + rest.slice(0, rest.indexOf(quote[1]) + 1) + REDACTED + quote[1];
        const scheme = rest.match(/^(\s*(?:bearer|basic|token)\s+)/i);
        if (scheme) return label + scheme[1] + REDACTED;
        const space = rest.match(/^\s*/)?.[0] ?? "";
        return label + space + REDACTED;
      }
    ).replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
  }
  function redactSecretsForDisplay(text) {
    return redactBase64Secrets(redactPlain(text));
  }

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
  var REDACTED2 = "[REDACTED]";
  function redactSecrets(text) {
    const closed = redactSecretsForDisplay(text);
    return closed.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g, REDACTED2);
  }
  function redactSensitive(value) {
    if (typeof value === "string") return REDACTED2;
    if (Array.isArray(value)) return value.map(redactSensitive);
    const record = asRecord(value);
    if (!record) return value === null || value === void 0 ? value : REDACTED2;
    const out = {};
    for (const [key, item] of Object.entries(record)) out[key] = redactSensitive(item);
    return out;
  }
  function redactValue(value) {
    if (typeof value === "string") return redactSecrets(value);
    if (Array.isArray(value)) return value.map(redactValue);
    const record = asRecord(value);
    if (!record) return value;
    const out = {};
    for (const [key, item] of Object.entries(record)) {
      out[key] = isSensitiveKey(key) ? redactSensitive(item) : redactValue(item);
    }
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
    const rawValue = parsed.rawOutput;
    if (typeof rawValue === "string") return rawValue;
    const raw = asRecord(rawValue);
    if (!raw) return extractErrorText(parsed.error);
    const prompt = asString(raw.output_for_prompt);
    if (prompt) return prompt;
    if (Array.isArray(raw.output) && raw.output.every((n) => typeof n === "number")) {
      try {
        return new TextDecoder().decode(Uint8Array.from(raw.output));
      } catch {
        return "";
      }
    }
    const error = extractErrorText(raw.error) || extractErrorText(raw.message);
    if (error) return error;
    return extractErrorText(parsed.error);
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
        name: redactSecrets(asString(parsed.toolName) || asString(parsed.title) || "tool"),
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
  var SECRET_STARTERS = ["sk-", "xai-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "akia", "asia", "eyj", "bearer", "authorization", "-----begin"];
  function heldTailStart(buf) {
    let hold = buf.length;
    const consider = (index) => {
      if (index >= 0 && index < hold) hold = index;
    };
    let start = buf.length;
    while (start > 0 && !/\s/.test(buf[start - 1])) start--;
    const word = buf.slice(start);
    if (word) {
      const lower = word.toLowerCase();
      const prefixOfStarter = SECRET_STARTERS.some((starter) => starter.startsWith(lower));
      const startedToken = /^(?:sk-|xai-|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]*|eyJ[A-Za-z0-9_.-]*|-----BEGIN)/i.test(word);
      const assignment = new RegExp("^" + SENSITIVE_NAME + "\\s*=", "i").test(word) || word.startsWith("=");
      const url = /^[a-z][a-z0-9+.-]*:\/\/[^\s@]*$/i.test(word) || /:\/\/[^\s@]*$/.test(word);
      const urlPrefix = ["h", "ht", "htt", "http", "https", "http:", "https:", "http:/", "https:/"].includes(lower);
      if (prefixOfStarter || startedToken || assignment || url || urlPrefix) consider(start);
    }
    const bearer = /(?:^|[^A-Za-z0-9_])(bearer(?:\s+[^\s]*)?)$/i.exec(buf);
    if (bearer) consider(buf.length - bearer[1].length);
    const auth = /(?:^|[^A-Za-z0-9_])(authorization\s*:?\s*(?:bearer)?(?:\s*[^\s]*)?)$/i.exec(buf);
    if (auth) consider(buf.length - auth[1].length);
    const assign = new RegExp("(?:^|[^A-Za-z0-9_])(" + SENSITIVE_NAME + `(?:\\s*=\\s*(?:"[^"]*|'[^']*|[^\\s"']*)?|\\s+))?$`, "i").exec(buf);
    if (assign && assign[1]) {
      const frag = assign[1];
      const nameOnly = !frag.includes("=");
      if (!nameOnly || new RegExp("^" + SENSITIVE_NAME + "$", "i").test(frag.trim())) {
        consider(buf.length - frag.length);
      }
    }
    const quotedKey = /(?:^|[^A-Za-z0-9_])(["']?)(x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization)\1\s*[:=]\s*(?:"[^"]*|'[^']*|[^\s"']*)?$/i.exec(buf);
    if (quotedKey) consider(buf.length - quotedKey[0].length + (quotedKey[0].match(/^[^A-Za-z0-9_"']/) ? 1 : 0));
    const jwtOpen = /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]+\.\s*(?:[A-Za-z0-9_-]+\.\s*)?[A-Za-z0-9_-]*)$/.exec(buf);
    if (jwtOpen) consider(buf.length - jwtOpen[1].length);
    const pem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/i.exec(buf);
    if (pem && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pem[0])) consider(pem.index);
    const b64 = /(?:^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{16,}={0,2})$/.exec(buf);
    if (b64 && /[0-9+/=]/.test(b64[1])) consider(buf.length - b64[1].length);
    const urlOpen = /(?:^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s@]*)$/i.exec(buf);
    if (urlOpen) consider(buf.length - urlOpen[1].length);
    return hold;
  }
  var HOLD_CAP = 512;
  function suppressionEnd(text) {
    const m = /[\s"'@]/.exec(text);
    return m ? m.index + 1 : -1;
  }
  function classifyContinuation(held) {
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(held) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(held)) return "pem";
    if (/(?:^|[^A-Za-z0-9_-])eyJ/i.test(held)) return "jwt";
    if (/:\/\/[^\s@]*$/.test(held)) return "url";
    const quoted = /[:=]\s*(["'])[^"']*$/.exec(held);
    if (quoted) return quoted[1] === "'" ? "quoted-single" : "quoted-double";
    if (/[:=]\s*[^\s"']*$/.test(held) || /(?:bearer|basic|token)\s+[^\s]*$/i.test(held)) return "value";
    return "token";
  }
  function continuationEnd(kind, text) {
    if (kind === "pem") {
      const marker = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(text);
      return marker ? marker.index + marker[0].length : -1;
    }
    if (kind === "quoted-double") {
      const at = text.indexOf('"');
      return at < 0 ? -1 : at + 1;
    }
    if (kind === "quoted-single") {
      const at = text.indexOf("'");
      return at < 0 ? -1 : at + 1;
    }
    if (kind === "url") {
      const m2 = /[@\s]/.exec(text);
      return m2 ? m2.index + (m2[0] === "@" ? 1 : 0) : -1;
    }
    if (kind === "value") {
      const m2 = /[\s"']/.exec(text);
      return m2 ? m2.index : -1;
    }
    if (kind === "jwt") {
      const m2 = /[^A-Za-z0-9_.=+\/\r\n-]/.exec(text);
      return m2 ? m2.index : -1;
    }
    const m = /[^A-Za-z0-9_=+\/.-]/.exec(text);
    return m ? m.index : -1;
  }
  function createGrokStdoutParser() {
    let thoughtBoundary = createTurnBoundaryState();
    let pending = "";
    let pendingKind = null;
    let pendingTs = "";
    let emittedTail = "";
    let lastStreamKind = null;
    let suppressing = false;
    let suppressingPem = false;
    let continuation = null;
    let continuationMarked = false;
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
        const parsedLine = asRecord(safeJsonParse(line));
        const runEnded = asString(parsedLine?.type).trim() === "end";
        const entries = parseLineInternal(line, ts, thoughtBoundary);
        const out = [];
        function sealHeld() {
          if (!pending) return [];
          const held = pending;
          const kind = pendingKind;
          const stamp = pendingTs;
          continuation = classifyContinuation(emittedTail + held);
          if (continuation === "pem") suppressingPem = true;
          pending = "";
          pendingKind = null;
          emittedTail = "";
          if (!kind) return [];
          return [{ kind, ts: stamp, text: REDACTED2, delta: true }];
        }
        function consumeContinuation(text, kind) {
          if (!continuation) return text;
          const endAt = continuationEnd(continuation, text);
          const suppressed = endAt < 0 ? text.length : endAt;
          if (suppressed > 0 && !continuationMarked) {
            out.push({ kind, ts, text: REDACTED2, delta: true });
            continuationMarked = true;
          }
          if (endAt < 0) return null;
          continuation = null;
          suppressing = false;
          suppressingPem = false;
          continuationMarked = false;
          return text.slice(endAt);
        }
        for (const entry of entries) {
          if (continuation && (entry.kind === "thinking" || entry.kind === "assistant")) {
            const rest = consumeContinuation(entry.text, entry.kind);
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
          if (suppressing && (entry.kind === "thinking" || entry.kind === "assistant")) {
            const text = entry.text;
            let endAt = -1;
            if (suppressingPem) {
              const marker = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(text);
              endAt = marker ? marker.index + marker[0].length : -1;
            } else {
              endAt = suppressionEnd(text);
            }
            if (endAt < 0) continue;
            suppressing = false;
            suppressingPem = false;
            const rest = text.slice(endAt);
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
              if (pending) out.push(...sealHeld());
              else {
                out.push(...flushPending());
                emittedTail = "";
              }
            }
            lastStreamKind = entry.kind;
            let incoming = entry.text;
            if (continuation) {
              const rest = consumeContinuation(incoming, entry.kind);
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
                out.push({ kind: pendingKind, ts: pendingTs, text: REDACTED2, delta: true });
              }
              continuation = classifyContinuation(pending);
              suppressing = true;
              suppressingPem = continuation === "pem";
              pending = "";
              pendingKind = null;
            } else {
              out.push(...emitHeld(holdPending));
            }
          } else if (runEnded) {
            if (pending) out.push(...sealHeld());
            continuation = null;
            continuationMarked = false;
            suppressing = false;
            suppressingPem = false;
            emittedTail = "";
            lastStreamKind = null;
            out.push(redactEntry(entry));
          } else {
            if (pending) out.push(...sealHeld());
            else if (suppressing || suppressingPem) {
              continuation = suppressingPem ? "pem" : continuation ?? "token";
            }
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
        lastStreamKind = null;
        suppressing = false;
        suppressingPem = false;
        continuation = null;
        continuationMarked = false;
      }
    };
  }

  // src/ui/ui-parser-entry.ts
  function createStdoutParser() {
    return createGrokStdoutParser();
  }
  var shared = createGrokStdoutParser();
  var lastTsMs = null;
  var RUN_GAP_MS = 5 * 60 * 1e3;
  function isEndLine(line) {
    try {
      const parsed = JSON.parse(line);
      return parsed?.type === "end";
    } catch {
      return false;
    }
  }
  function parseStdoutLine(line, ts) {
    const ms = Date.parse(ts);
    if (lastTsMs !== null && Number.isFinite(ms) && (ms < lastTsMs || ms - lastTsMs >= RUN_GAP_MS)) {
      shared.reset();
    }
    if (Number.isFinite(ms)) lastTsMs = ms;
    const entries = shared.parseLine(line, ts);
    if (isEndLine(line)) {
      shared.reset();
      lastTsMs = null;
    }
    return entries;
  }
  return __toCommonJS(ui_parser_entry_exports);
})();
{
  var __api = { createStdoutParser: __paperclipUiParser.createStdoutParser, parseStdoutLine: __paperclipUiParser.parseStdoutLine };
  if (typeof module === "object" && module && module.exports) { module.exports = __api; }
  else if (typeof exports === "object" && exports) { exports.createStdoutParser = __api.createStdoutParser; exports.parseStdoutLine = __api.parseStdoutLine; }
}
