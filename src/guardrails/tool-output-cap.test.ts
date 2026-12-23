import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { capToolOutput, countLines, sliceUtf8Head, sliceUtf8Tail } from "./tool-output-cap.js";

describe("tool-output-cap", () => {
  it("passes through output within maxBytes without spilling", () => {
    const res = capToolOutput("hello world\n", { maxBytes: 1024 });
    expect(res.capped).toBe(false);
    expect(res.text).toBe("hello world\n");
  });

  it("caps oversized output strictly <= maxBytes and writes a mode-0600 spill file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-cap-"));
    try {
      const full = Array.from({ length: 400 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join("\n");
      const res = capToolOutput(full, {
        maxBytes: 1024,
        headBytes: 400,
        tailBytes: 200,
        spillRoot: dir,
        runId: "run-1",
        toolName: "bash",
        toolUseId: "call-1",
      });
      expect(res.capped).toBe(true);
      if (res.capped) {
        expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(1024);
        expect(res.text).toContain(res.spillPath);
        expect(res.totalLines).toBe(countLines(full));
        expect(fs.readFileSync(res.spillPath, "utf8")).toBe(full);
        expect(fs.statSync(res.spillPath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(res.spillPath)).mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("slices UTF-8 strings without splitting multi-byte code points", () => {
    const text = "😀😀😀abc";
    expect(Buffer.byteLength(sliceUtf8Head(text, 6), "utf8")).toBe(4);
    expect(sliceUtf8Head(text, 6)).toBe("😀");
    expect(sliceUtf8Tail(text, 5)).toBe("abc");
  });
});
