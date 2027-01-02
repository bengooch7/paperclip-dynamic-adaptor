// Shared secret redaction.
//
// The diagnostic patterns are the ones execute.ts used for router error
// messages (Bearer, key/token/secret/password/authorization assignments, URL
// credentials). They live here so the UI parser and execute.ts share one set.
// redactSecretsForDisplay adds the shapes the chat transcript can show.

export const REDACTED = "[REDACTED]";

export function redactDiagnosticSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
}

const SENSITIVE_LABEL =
  "(?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization|credentials?)";

function redactBase64Secrets(text: string): string {
  // Best effort only: a contiguous standard-base64 run of at least 16 chars
  // whose decoded UTF-8 contains a recognized secret shape is replaced whole.
  // Limits: base64url without the standard alphabet, wrapped/line-broken
  // base64, nested encodings, and secrets that are themselves only base64
  // with no recognizable inner shape are not detected.
  return text.replace(/[A-Za-z0-9+/]{16,}={0,2}/g, (run) => {
    if (run.length % 4 !== 0) return run;
    try {
      const binary = atob(run);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const decoded = new TextDecoder().decode(bytes);
      if (!decoded || decoded.includes("\uFFFD")) return run;
      if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded)) return run;
      const inner = redactPlain(decoded);
      return inner !== decoded ? REDACTED : run;
    } catch {
      return run;
    }
  });
}

function redactPlain(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/\bxai-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16,}/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED)
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + REDACTED)
    .replace(
      new RegExp(
        "([\"']?)" + SENSITIVE_LABEL + "\\1\\s*[:=]\\s*(?:\"[^\"]*\"|'[^']*'|(?:(?:bearer|basic|token)\\s+)?[^\\s'\"]+)",
        "gi",
      ),
      (match) => {
        const sep = match.search(/[:=]/);
        const label = match.slice(0, sep + 1);
        const rest = match.slice(sep + 1);
        const quote = rest.match(/^\s*([\"'])/);
        if (quote) return label + rest.slice(0, rest.indexOf(quote[1]!) + 1) + REDACTED + quote[1];
        const scheme = rest.match(/^(\s*(?:bearer|basic|token)\s+)/i);
        if (scheme) return label + scheme[1] + REDACTED;
        const space = rest.match(/^\s*/)?.[0] ?? "";
        return label + space + REDACTED;
      },
    )
    .replace(/:\/\/[^/\s@]+@/g, "://[REDACTED]@");
}

export function redactSecretsForDisplay(text: string): string {
  return redactBase64Secrets(redactPlain(text));
}
