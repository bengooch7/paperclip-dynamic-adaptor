// Entry point for the committed ./ui-parser bundle (ui-parser/ui-parser.js).
// Paperclip's sandboxed worker evaluates the bundle as a function body with
// CommonJS shims and prefers parseStdoutLine over createStdoutParser. A
// stateless parseStdoutLine would lose the tail held back for redaction, so
// parseStdoutLine forwards to one stateful parser instance.
import { createGrokStdoutParser } from "./parse-stdout.js";

export function createStdoutParser() {
  return createGrokStdoutParser();
}

const shared = createGrokStdoutParser();

export function parseStdoutLine(line: string, ts: string) {
  return shared.parseLine(line, ts);
}
