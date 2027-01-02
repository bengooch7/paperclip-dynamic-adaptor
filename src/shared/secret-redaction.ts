// Shared secret redaction.
//
// The diagnostic patterns are the ones execute.ts used for router error
// messages (Bearer, key/token/secret/password/authorization assignments, URL
// credentials). They live here so the UI parser and execute.ts share one set.
// findRedactedSpans / redactSecretsForDisplay add the shapes the chat
// transcript can show.

export const REDACTED = "[REDACTED]";

export function redactDiagnosticSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
}

// One name list for display redaction, held-tail detection, and tool-input keys.
// A prefix is allowed, so AWS_SECRET_ACCESS_KEY, STRIPE_KEY and DB_PASSWORD match.
// The keyword must end the name, so max_tokens does not.
export const SENSITIVE_NAME =
  "(?<![A-Za-z0-9_-])[A-Za-z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|KEY|AUTHORIZATION|CREDENTIALS?)";

export function isSensitiveKey(key: string): boolean {
  return new RegExp("^" + SENSITIVE_NAME + "$", "i").test(key);
}

const PEM_CLOSED_RE = /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_OPEN_RE = /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----[\s\S]*$/g;
const SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const XAI_RE = /\bxai-[A-Za-z0-9_-]{8,}/g;
const GH_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;
const AWS_RE = /\b(?:AKIA|ASIA)[A-Z0-9]{16,}/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+\.\s*[A-Za-z0-9_-]+/g;
const BEARER_RE = /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]+/gi;
const URL_CRED_RE = /:\/\/(?:[^/\s@]+:\s*)?[^/\s@]+@/g;
const BASE64_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;
const LABELLED_SECRET_RE = new RegExp(
  '(["\']?)' +
    SENSITIVE_NAME +
    '\\1\\s*[:=]\\s*(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|(?:(?:bearer|basic|token)\\s+)?[^\\s\'"]+)',
  "gi",
);

export type RedactedSpan = [number, number];

function collectWholeMatches(re: RegExp, text: string, out: RedactedSpan[]): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push([m.index, m.index + m[0].length]);
  }
}

function mergeSpans(spans: RedactedSpan[]): RedactedSpan[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: RedactedSpan[] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = spans[i]!;
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function findPlainSpans(text: string, unterminatedPem: boolean): RedactedSpan[] {
  const spans: RedactedSpan[] = [];
  collectWholeMatches(PEM_CLOSED_RE, text, spans);
  if (unterminatedPem) collectWholeMatches(PEM_OPEN_RE, text, spans);
  collectWholeMatches(SK_RE, text, spans);
  collectWholeMatches(XAI_RE, text, spans);
  collectWholeMatches(GH_RE, text, spans);
  collectWholeMatches(AWS_RE, text, spans);
  collectWholeMatches(JWT_RE, text, spans);

  BEARER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BEARER_RE.exec(text)) !== null) {
    const valStart = m.index + m[1]!.length + m[2]!.length;
    spans.push([valStart, m.index + m[0].length]);
  }

  LABELLED_SECRET_RE.lastIndex = 0;
  while ((m = LABELLED_SECRET_RE.exec(text)) !== null) {
    const match = m[0];
    const sep = match.search(/[:=]/);
    const rest = match.slice(sep + 1);
    const quote = rest.match(/^\s*(["'])/);
    if (quote) {
      const valStart = m.index + sep + 1 + rest.indexOf(quote[1]!) + 1;
      const valEnd = m.index + match.length - 1;
      if (valEnd > valStart) spans.push([valStart, valEnd]);
      continue;
    }
    const scheme = rest.match(/^(\s*(?:bearer|basic|token)\s+)/i);
    if (scheme) {
      spans.push([m.index + sep + 1 + scheme[1]!.length, m.index + match.length]);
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

export function findRedactedSpans(text: string, opts?: { unterminatedPem?: boolean }): RedactedSpan[] {
  const spans = findPlainSpans(text, opts?.unterminatedPem === true);

  // Best-effort base64: a contiguous standard-base64 run of at least 16 chars
  // (divisible by 4) whose decoded UTF-8 contains a recognized secret shape is
  // replaced whole. Limits: base64url, line-broken base64, nested encodings,
  // and secrets with no recognizable inner shape are not detected.
  BASE64_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BASE64_RE.exec(text)) !== null) {
    const run = m[0];
    if (run.length % 4 !== 0) continue;
    const start = m.index;
    const end = start + run.length;
    if (spans.some(([s, e]) => start >= s && end <= e)) continue;
    try {
      const binary = atob(run);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const decoded = new TextDecoder().decode(bytes);
      if (!decoded || decoded.includes("\uFFFD")) continue;
      if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded)) continue;
      if (findPlainSpans(decoded, false).length > 0) {
        spans.push([start, end]);
      }
    } catch {
      // Not valid base64; ignore.
    }
  }

  return mergeSpans(spans);
}

export function applyRedactedSpans(text: string, spans: RedactedSpan[]): string {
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

export function redactSecretsForDisplay(text: string): string {
  return applyRedactedSpans(text, findRedactedSpans(text));
}
