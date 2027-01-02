// Entry point for the committed ./ui-parser bundle (ui-parser/ui-parser.js).
// Paperclip's sandboxed worker evaluates the bundle as a function body with
// CommonJS shims and prefers parseStdoutLine over createStdoutParser. A
// stateless parseStdoutLine would lose the tail held back for redaction, so
// parseStdoutLine forwards to one stateful parser instance.
//
// That shared instance is also what Paperclip keeps: one sandboxed worker per
// adapter type, and the UI wrapper exposes only parseStdoutLine. Results are
// cached by timestamp + NUL + line, so an identical line with the same
// timestamp is returned from the cache and never reaches this parser.
// parseStdoutLine receives no run id, so two runs cannot be keyed apart.
// A run boundary is inferred instead: an end event, a timestamp that moves
// backwards, or a gap of at least five minutes. A later run that starts within
// five minutes of the previous line, with timestamps still increasing, is not
// distinguishable from a continuation, and a held tail can still carry over.
import { createGrokStdoutParser } from "./parse-stdout.js";

export function createStdoutParser() {
  return createGrokStdoutParser();
}

const shared = createGrokStdoutParser();
let lastTsMs: number | null = null;
const RUN_GAP_MS = 5 * 60 * 1000;

function isEndLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as { type?: unknown };
    return parsed?.type === "end";
  } catch {
    return false;
  }
}

export function parseStdoutLine(line: string, ts: string) {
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
