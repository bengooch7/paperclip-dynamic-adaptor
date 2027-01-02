import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Regression tests for Dinesh review 6587251414 on #35.
// Canaries are assembled at runtime so no secret-shaped literal is committed.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };

const canary = ["canary", "review", "value", "86420"].join("");
const twoWord = ["two", "word", "canary", "86420"].join(" ");
const endLine = JSON.stringify({ type: "end", stopReason: "done" });

function chunk(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function run(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function joined(entries: Entry[], kind?: string): string {
  return entries
    .filter((e) => !kind || e.kind === kind)
    .map((e) => [e.text, e.content].filter((v): v is string => typeof v === "string").join(""))
    .join("");
}

describe("*_KEY= env-style values stay redacted", () => {
  const shapes: Array<{ label: string; text: string; secret: string }> = [
    { label: "AWS_SECRET_ACCESS_KEY", text: "AWS_SECRET_ACCESS_KEY=" + canary + " done", secret: canary },
    { label: "STRIPE_KEY", text: "STRIPE_KEY=" + canary + " done", secret: canary },
    { label: "ENCRYPTION_KEY quoted", text: "ENCRYPTION_KEY = " + '"' + twoWord + '"' + " done", secret: "word canary" },
  ];

  for (const [type, kind] of [["thought", "thinking"], ["text", "assistant"]] as const) {
    it.each(shapes)("scrubs $label in one " + type + " chunk", ({ text, secret }) => {
      const entries = run([JSON.stringify({ type, data: "Before " + text }), endLine]);
      const all = joined(entries);
      expect(all).not.toContain(secret);
      expect(all).not.toContain(canary);
      const rendered = joined(entries, kind);
      expect(rendered.startsWith("Before ")).toBe(true);
      expect(rendered).toContain("done");
    });

    for (const size of [1, 3]) {
      it.each(shapes)("scrubs $label split into " + size + "-character " + type + " chunks", ({ text, secret }) => {
        const lines = chunk("Before " + text, size).map((data) => JSON.stringify({ type, data }));
        lines.push(endLine);
        const entries = run(lines);
        const all = joined(entries);
        expect(all).not.toContain(secret);
        expect(all).not.toContain(canary);
        const rendered = joined(entries, kind);
        expect(rendered.startsWith("Before ")).toBe(true);
        expect(rendered).toContain("done");
      });
    }
  }
});

describe("prefixed and suffixed sensitive tool-input keys", () => {
  const keys = ["DB_PASSWORD", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "X-Api-Key", "credentials"];

  function call(rawInput: unknown): Entry | undefined {
    return run([JSON.stringify({
      type: "tool_call",
      toolCallId: "prefixed-1",
      toolName: "write",
      rawInput,
    })]).find((e) => e.kind === "tool_call");
  }

  it.each(keys)("redacts %s at the top level, nested under env/headers, and in a list", (key) => {
    const value = ["bare", "value", "for", key.toLowerCase(), "86420"].join("-");
    const entry = call({
      [key]: value,
      env: { [key]: value },
      headers: { [key]: value },
      list: [{ [key]: value }],
    });
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry)).not.toContain(value);
  });

  it("leaves max_tokens and path unchanged", () => {
    const entry = call({ max_tokens: 128, path: "/tmp/example.txt", env: { max_tokens: 64, path: "/tmp/other.txt" } });
    expect(entry?.input).toEqual({ max_tokens: 128, path: "/tmp/example.txt", env: { max_tokens: 64, path: "/tmp/other.txt" } });
  });
});
