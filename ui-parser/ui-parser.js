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
  var PEM_CLOSED_RE = /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  var PEM_OPEN_RE = /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----[\s\S]*$/g;
  var SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
  var XAI_RE = /\bxai-[A-Za-z0-9_-]{8,}/g;
  var GH_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;
  var AWS_RE = /\b(?:AKIA|ASIA)[A-Z0-9]{16,}/g;
  var JWT_RE = /\beyJ[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+/g;
  var BEARER_RE = /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]+/gi;
  var URL_CRED_RE = /:\/\/(?:[^/\s@]+:\s*)?[^/\s@]+@/g;
  var BASE64_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;
  var BASE64_RUN_RE = /[A-Za-z0-9+/_=-]{16,}/g;
  var LABELLED_SECRET_RE = new RegExp(
    `(["']?)` + SENSITIVE_NAME + `\\1\\s*[:=]\\s*(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|(?:(?:bearer|basic|token)\\s+)?[^\\s'"]+)`,
    "gi"
  );
  function collectWholeMatches(re, text, out) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push([m.index, m.index + m[0].length]);
    }
  }
  function mergeSpans(spans) {
    if (spans.length <= 1) return spans;
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [spans[0]];
    for (let i = 1; i < spans.length; i++) {
      const prev = merged[merged.length - 1];
      const cur = spans[i];
      if (cur[0] <= prev[1]) {
        if (cur[1] > prev[1]) prev[1] = cur[1];
      } else {
        merged.push(cur);
      }
    }
    return merged;
  }
  function findPlainSpans(text, unterminatedPem) {
    const spans = [];
    collectWholeMatches(PEM_CLOSED_RE, text, spans);
    if (unterminatedPem) collectWholeMatches(PEM_OPEN_RE, text, spans);
    collectWholeMatches(SK_RE, text, spans);
    collectWholeMatches(XAI_RE, text, spans);
    collectWholeMatches(GH_RE, text, spans);
    collectWholeMatches(AWS_RE, text, spans);
    collectWholeMatches(JWT_RE, text, spans);
    BEARER_RE.lastIndex = 0;
    let m;
    while ((m = BEARER_RE.exec(text)) !== null) {
      const valStart = m.index + m[1].length + m[2].length;
      spans.push([valStart, m.index + m[0].length]);
    }
    LABELLED_SECRET_RE.lastIndex = 0;
    while ((m = LABELLED_SECRET_RE.exec(text)) !== null) {
      const match = m[0];
      const sep = match.search(/[:=]/);
      const rest = match.slice(sep + 1);
      const quote = rest.match(/^\s*(["'])/);
      if (quote) {
        const valStart = m.index + sep + 1 + rest.indexOf(quote[1]) + 1;
        const valEnd = m.index + match.length - 1;
        if (valEnd > valStart) spans.push([valStart, valEnd]);
        continue;
      }
      const scheme = rest.match(/^(\s*(?:bearer|basic|token)\s+)/i);
      if (scheme) {
        spans.push([m.index + sep + 1 + scheme[1].length, m.index + match.length]);
        continue;
      }
      const space = rest.match(/^\s*/)?.[0] ?? "";
      spans.push([m.index + sep + 1 + space.length, m.index + match.length]);
    }
    URL_CRED_RE.lastIndex = 0;
    while ((m = URL_CRED_RE.exec(text)) !== null) {
      spans.push([m.index + 3, m.index + m[0].length - 1]);
    }
    return mergeSpans(spans);
  }
  var BASE64_DECODER = new TextDecoder();
  function decodedBase64HasSecret(run) {
    let end = run.length;
    while (end > 0 && run.length - end < 2 && run.charCodeAt(end - 1) === 61) end--;
    const body = run.slice(0, end);
    if (body.length === 0 || body.length % 4 === 1) return false;
    if (end < run.length && run.length % 4 !== 0) return false;
    if (body.includes("=")) return false;
    try {
      const binary = atob(body.replace(/-/g, "+").replace(/_/g, "/"));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        const c = binary.charCodeAt(i);
        if (!(c >= 32 && c <= 126 || c === 9 || c === 10 || c === 13)) return false;
        bytes[i] = c;
      }
      const decoded = BASE64_DECODER.decode(bytes);
      return decoded.length > 0 && findPlainSpans(decoded, false).length > 0;
    } catch {
      return false;
    }
  }
  function findRedactedSpans(text, opts) {
    const spans = findPlainSpans(text, opts?.unterminatedPem === true);
    BASE64_RUN_RE.lastIndex = 0;
    let m;
    let spanIndex = 0;
    const covered = (start, end) => {
      while (spanIndex < spans.length && spans[spanIndex][1] < end) spanIndex++;
      const sp = spans[spanIndex];
      return sp !== void 0 && start >= sp[0] && end <= sp[1];
    };
    const encodedSpans = [];
    while ((m = BASE64_RUN_RE.exec(text)) !== null) {
      const run = m[0];
      const start = m.index;
      const end = start + run.length;
      if (covered(start, end)) continue;
      if (decodedBase64HasSecret(run)) {
        encodedSpans.push([start, end]);
        continue;
      }
      if (/[-_=]/.test(run)) {
        BASE64_RE.lastIndex = 0;
        let sub;
        while ((sub = BASE64_RE.exec(run)) !== null) {
          const part = sub[0];
          if (part === run) continue;
          if (decodedBase64HasSecret(part)) {
            encodedSpans.push([start + sub.index, start + sub.index + part.length]);
          }
        }
      }
    }
    for (const span of encodedSpans) spans.push(span);
    return mergeSpans(spans);
  }
  function applyRedactedSpans(text, spans) {
    if (spans.length === 0) return text;
    let out = "";
    let pos = 0;
    for (const [start, end] of spans) {
      if (start > pos) out += text.slice(pos, start);
      out += REDACTED;
      pos = end;
    }
    if (pos < text.length) out += text.slice(pos);
    return out;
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
    return applyRedactedSpans(text, findRedactedSpans(text, { unterminatedPem: true }));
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
  var SECRET_STARTERS = [
    "sk-",
    "xai-",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "akia",
    "asia",
    "eyj",
    "bearer",
    "basic",
    "authorization",
    "-----begin"
  ];
  var URL_PREFIXES = ["h", "ht", "htt", "http", "https", "http:", "https:", "http:/", "https:/"];
  var WORD_ASSIGN_RE = new RegExp("^" + SENSITIVE_NAME + "\\s*[:=]", "i");
  var BARE_SENSITIVE_RE = new RegExp("^" + SENSITIVE_NAME + "$", "i");
  var ASSIGN_TAIL_RE = new RegExp(
    `(["']?)` + SENSITIVE_NAME + `\\1(?:\\s*[:=]\\s*(?:(?:bearer|basic|token)(?:\\s+[^\\s"']*)?|"(?:\\\\.|[^"\\\\])*|'(?:\\\\.|[^'\\\\])*|[^\\s"']*)?|\\s+)?$`,
    "i"
  );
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
      const assignment = WORD_ASSIGN_RE.test(word) || word.startsWith("=");
      const url = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*$/i.test(word) || /:\/\/[^/\s@]*$/.test(word);
      const urlPrefix = URL_PREFIXES.includes(lower);
      if (prefixOfStarter || startedToken || assignment || url || urlPrefix) consider(start);
    }
    const bearer = /(?:^|[^A-Za-z0-9_-])((?:bearer|basic)(?:\s+[^\s]*)?)$/i.exec(buf);
    if (bearer) consider(buf.length - bearer[1].length);
    const auth = /(?:^|[^A-Za-z0-9_-])(authorization\s*[:=]?\s*(?:(?:bearer|basic|token)(?:\s+[^\s]*)?)?)$/i.exec(buf);
    if (auth) consider(buf.length - auth[1].length);
    const assign = ASSIGN_TAIL_RE.exec(buf);
    if (assign) {
      const frag = assign[0];
      const hasSep = frag.includes("=") || frag.includes(":");
      if (hasSep || BARE_SENSITIVE_RE.test(frag.trim().replace(/^["']|["']$/g, ""))) {
        consider(buf.length - frag.length);
      }
    }
    const jwtOpen = /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]+\.\s*(?:[A-Za-z0-9_-]+\.\s*)?[A-Za-z0-9_-]*)$/.exec(buf);
    if (jwtOpen) consider(buf.length - jwtOpen[1].length);
    const pem = /-----BEGIN[\s\S]*$/i.exec(buf);
    if (pem && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pem[0])) consider(pem.index);
    let b64Start = buf.length;
    while (b64Start > 0) {
      const c = buf.charCodeAt(b64Start - 1);
      const isBase64 = c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c === 43 || c === 47 || c === 61 || c === 45 || c === 95;
      if (!isBase64) break;
      b64Start--;
    }
    consider(b64Start);
    const urlOpen = /(?:^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/(?:[^/\s@]+:\s*)?[^/\s@]*)$/i.exec(buf);
    if (urlOpen) consider(buf.length - urlOpen[1].length);
    return hold;
  }
  var HOLD_CAP = 512;
  function sliceSegment(raw, segStart, segEnd, spans) {
    let out = "";
    let pos = segStart;
    for (const sp of spans) {
      if (sp.end <= segStart) continue;
      if (sp.start >= segEnd) break;
      if (sp.start > pos) out += raw.slice(pos, sp.start);
      if (!sp.alreadyMarked && sp.start >= segStart && sp.start < segEnd) {
        out += REDACTED2;
      }
      pos = Math.min(segEnd, sp.end);
    }
    if (pos < segEnd) out += raw.slice(pos, segEnd);
    return out;
  }
  function createGrokStdoutParser() {
    let thoughtBoundary = createTurnBoundaryState();
    let pending = "";
    let emittedTail = "";
    let queue = [];
    let oversized = null;
    let pemTail = "";
    function drainLeadingEvents(out) {
      while (queue.length > 0 && queue[0].type === "event") {
        out.push(queue.shift().entry);
      }
    }
    function commit(upto, out, opts) {
      if (upto <= 0) {
        drainLeadingEvents(out);
        return;
      }
      const base = emittedTail.length;
      const slice = pending.slice(0, upto);
      const combined = emittedTail + slice;
      const spans = [];
      for (const [s, e] of findRedactedSpans(combined, { unterminatedPem: opts?.flush })) {
        const start = Math.max(0, s - base);
        const end = Math.min(upto, e - base);
        if (end > start) spans.push({ start, end, alreadyMarked: s < base });
      }
      let consumed = 0;
      while (consumed < upto && queue.length > 0) {
        const front = queue[0];
        if (front.type === "event") {
          out.push(front.entry);
          queue.shift();
          continue;
        }
        const take = Math.min(front.len, upto - consumed);
        const text = sliceSegment(slice, consumed, consumed + take, spans);
        if (text) {
          out.push({ kind: front.kind, ts: front.ts, text, delta: true });
        }
        consumed += take;
        front.len -= take;
        if (front.len === 0) queue.shift();
      }
      emittedTail = combined.slice(-80);
      pending = pending.slice(upto);
      drainLeadingEvents(out);
    }
    function appendText(kind, ts, text, out) {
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
        const isPem = /-----BEGIN/i.test(pending) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(pending);
        let marked = false;
        while (queue.length > 0) {
          const item = queue.shift();
          if (item.type === "event") {
            out.push(item.entry);
          } else if (!marked) {
            out.push({ kind: item.kind, ts: item.ts, text: REDACTED2, delta: true });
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
      parseLine(line, ts) {
        const parsedLine = asRecord(safeJsonParse(line));
        const runEnded = asString(parsedLine?.type).trim() === "end";
        const entries = parseLineInternal(line, ts, thoughtBoundary);
        const out = [];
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
      flush() {
        const out = [];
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
