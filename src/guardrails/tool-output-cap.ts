/**
 * Hard tool-output cap with spill-to-file under a run-scoped mode-0700 directory.
 *
 * Writes full output with O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW at mode 0600,
 * returning a UTF-8-safe head + tail summary guaranteed to be <= maxBytes with
 * total size, line count, spill path, and a slice hint.
 *
 * Fail-open: capToolOutput never throws and returns original text if spilling fails.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 8192;
export const DEFAULT_TOOL_OUTPUT_HEAD_BYTES = 3072;
export const DEFAULT_TOOL_OUTPUT_TAIL_BYTES = 1024;
export const DEFAULT_TOOL_OUTPUT_SPILL_ROOT = path.join(os.tmpdir(), "dynamic-adaptor-tool-spill");

export interface ToolOutputCapConfig {
  maxBytes: number;
  headBytes: number;
  tailBytes: number;
  spillRoot: string;
}

export interface SpillFileResult {
  spillPath: string;
  runDir: string;
  sha256: string;
}

export type CappedOutputResult =
  | {
      capped: false;
      text: string;
      originalBytes: number;
    }
  | {
      capped: true;
      text: string;
      spillPath: string;
      originalBytes: number;
      cappedBytes: number;
      totalLines: number;
      sha256: string;
    };

function parsePositiveInt(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string" && raw.trim()) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

export function resolveToolOutputCapConfig(raw?: Partial<ToolOutputCapConfig>): ToolOutputCapConfig {
  return {
    maxBytes: parsePositiveInt(raw?.maxBytes, DEFAULT_TOOL_OUTPUT_MAX_BYTES),
    headBytes: parsePositiveInt(raw?.headBytes, DEFAULT_TOOL_OUTPUT_HEAD_BYTES),
    tailBytes: parsePositiveInt(raw?.tailBytes, DEFAULT_TOOL_OUTPUT_TAIL_BYTES),
    spillRoot:
      typeof raw?.spillRoot === "string" && raw.spillRoot.trim()
        ? raw.spillRoot.trim()
        : DEFAULT_TOOL_OUTPUT_SPILL_ROOT,
  };
}

export function countLines(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? count : count + 1;
}

/** Longest prefix of str whose UTF-8 byte length is <= maxBytes without splitting code points. */
export function sliceUtf8Head(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let bytes = 0;
  let end = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return str.slice(0, end);
}

/** Longest suffix of str whose UTF-8 byte length is <= maxBytes without splitting code points. */
export function sliceUtf8Tail(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const chars = Array.from(str);
  let bytes = 0;
  let startIdx = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chBytes = Buffer.byteLength(chars[i], "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    startIdx = i;
  }
  return chars.slice(startIdx).join("");
}

export function sanitizeSegment(value: string | undefined, fallback = "unknown"): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const cleaned = value.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 64) || fallback;
}

/** Write full tool output to a mode-0600 spill file inside a mode-0700 run-scoped directory. */
export function writeSpillFile(
  fullText: string,
  options: { spillRoot?: string; runId?: string; toolName?: string; toolUseId?: string } = {},
): SpillFileResult {
  const root = options.spillRoot || DEFAULT_TOOL_OUTPUT_SPILL_ROOT;
  const runDir = path.join(root, sanitizeSegment(options.runId, "run"));
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(runDir, 0o700);
  } catch {
    // best-effort permission hardening
  }
  const stamp = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const fileName = `${stamp}-${sanitizeSegment(options.toolName, "tool")}-${sanitizeSegment(options.toolUseId, "call")}.txt`;
  const spillPath = path.join(runDir, fileName);
  const fd = openSync(
    spillPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, fullText, "utf8");
  } finally {
    closeSync(fd);
  }
  const sha256 = createHash("sha256").update(fullText, "utf8").digest("hex");
  return { spillPath, runDir, sha256 };
}

/**
 * Format capped output guaranteed to be <= maxBytes UTF-8 bytes.
 */
export function formatCappedOutput(
  fullText: string,
  options: {
    maxBytes?: number;
    headBytes?: number;
    tailBytes?: number;
    spillPath: string;
    originalBytes?: number;
    totalLines?: number;
  },
): string {
  const maxBytes = parsePositiveInt(options.maxBytes, DEFAULT_TOOL_OUTPUT_MAX_BYTES);
  const headBytes = parsePositiveInt(options.headBytes, DEFAULT_TOOL_OUTPUT_HEAD_BYTES);
  const tailBytes = parsePositiveInt(options.tailBytes, DEFAULT_TOOL_OUTPUT_TAIL_BYTES);
  const originalBytes = options.originalBytes ?? Buffer.byteLength(fullText, "utf8");
  const totalLines = options.totalLines ?? countLines(fullText);
  const spillPath = options.spillPath;

  const header = `[tool-output-cap: ${originalBytes} bytes, ${totalLines} lines > ${maxBytes} byte cap; full output saved to ${spillPath}]`;
  const hint = `Slice hint: rg -n <pattern> ${spillPath} | sed -n '1,120p' ${spillPath}`;

  const makePayload = (hBudget: number, tBudget: number): string => {
    const head = sliceUtf8Head(fullText, hBudget);
    const tail = sliceUtf8Tail(fullText, tBudget);
    const omittedBytes = Math.max(
      0,
      originalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"),
    );
    const middle = `\n... [${omittedBytes} bytes omitted; read ${spillPath}] ...\n`;
    return `${header}\n${hint}\n---\n${head}${middle}${tail}`;
  };

  let candidate = makePayload(headBytes, tailBytes);
  if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;

  const minimalEnvelope = makePayload(0, 0);
  const envBytes = Buffer.byteLength(minimalEnvelope, "utf8");
  if (envBytes >= maxBytes) {
    return sliceUtf8Head(`${header}\n${hint}`, maxBytes);
  }

  const avail = maxBytes - envBytes;
  const hBudget = Math.floor(avail * 0.75);
  const tBudget = Math.max(0, avail - hBudget);
  candidate = makePayload(hBudget, tBudget);
  if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  return sliceUtf8Head(candidate, maxBytes);
}

/**
 * Cap tool output when it exceeds maxBytes. Fail-open if spilling fails.
 */
export function capToolOutput(
  fullText: string,
  options: Partial<ToolOutputCapConfig> & {
    runId?: string;
    toolName?: string;
    toolUseId?: string;
  } = {},
): CappedOutputResult {
  const cfg = resolveToolOutputCapConfig(options);
  const originalBytes = Buffer.byteLength(fullText, "utf8");
  if (originalBytes <= cfg.maxBytes) {
    return { capped: false, text: fullText, originalBytes };
  }
  const totalLines = countLines(fullText);
  try {
    const spilled = writeSpillFile(fullText, {
      spillRoot: cfg.spillRoot,
      runId: options.runId,
      toolName: options.toolName,
      toolUseId: options.toolUseId,
    });
    const text = formatCappedOutput(fullText, {
      maxBytes: cfg.maxBytes,
      headBytes: cfg.headBytes,
      tailBytes: cfg.tailBytes,
      spillPath: spilled.spillPath,
      originalBytes,
      totalLines,
    });
    return {
      capped: true,
      text,
      spillPath: spilled.spillPath,
      originalBytes,
      cappedBytes: Buffer.byteLength(text, "utf8"),
      totalLines,
      sha256: spilled.sha256,
    };
  } catch {
    return { capped: false, text: fullText, originalBytes };
  }
}
