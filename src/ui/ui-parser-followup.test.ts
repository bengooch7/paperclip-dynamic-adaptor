import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";
import { parseStdoutLine as sharedParseStdoutLine } from "./ui-parser-entry.js";

// Follow-up to #33, from Dinesh's post-merge review 6587187814.
// Canaries are assembled at runtime so no secret-shaped literal is committed.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };

const canary = ["canary", "followup", "value", "13579"].join("");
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

describe("split-chunk leaks beyond the original canaries", () => {
  const shapes: Array<{ label: string; text: string }> = [
    { label: "URL credentials", text: "clone https://user:" + canary + "@example.invalid/repo.git now" },
    { label: "double-quoted multiword password", text: "set PASSWORD=" + '"' + "first " + canary + " last" + '"' + " done" },
    { label: "single-quoted multiword password", text: "set PASSWORD=" + "'" + "first " + canary + " last" + "'" + " done" },
    { label: "assignment with spaces around =", text: "export API_KEY = " + '"' + canary + '"' + " done" },
    { label: "assignment with spaces around = unquoted", text: "export API_KEY = " + canary + " done" },
  ];

  for (const [type, kind] of [["thought", "thinking"], ["text", "assistant"]] as const) {
    for (const size of [1, 3]) {
      it.each(shapes)(
        "scrubs a $label split into " + size + "-character " + type + " chunks",
        ({ text }) => {
          const lines = chunk("Before " + text, size).map((data) => JSON.stringify({ type, data }));
          lines.push(endLine);
          const entries = run(lines);
          const all = joined(entries);
          expect(all).not.toContain(canary);
          const rendered = joined(entries, kind);
          expect(rendered.startsWith("Before ")).toBe(true);
          expect(rendered).toMatch(/done|now/);
        },
      );
    }
  }
});

describe("switching between thinking and assistant text", () => {
  it("fails closed when thinking switches directly to text after an unfinished value", () => {
    const entries = run([
      JSON.stringify({ type: "thought", data: "plan PASSWORD=" + canary }),
      JSON.stringify({ type: "text", data: "hello there" }),
      endLine,
    ]);
    expect(joined(entries, "thinking")).toContain("[REDACTED]");
    expect(joined(entries, "thinking")).not.toContain(canary);
    expect(joined(entries, "assistant")).toBe(" there");
  });

  it("fails closed when text switches directly to thinking after an unfinished value", () => {
    const entries = run([
      JSON.stringify({ type: "text", data: "saved PASSWORD=" + canary }),
      JSON.stringify({ type: "thought", data: "next step" }),
      endLine,
    ]);
    expect(joined(entries, "assistant")).not.toContain(canary);
    expect(joined(entries, "thinking")).toBe(" step");
  });

  it("keeps plain text across a switch with nothing held back", () => {
    const entries = run([
      JSON.stringify({ type: "thought", data: "thinking hard." }),
      JSON.stringify({ type: "text", data: "Answer one." }),
      JSON.stringify({ type: "thought", data: "more thinking." }),
      JSON.stringify({ type: "text", data: "Answer two." }),
      endLine,
    ]);
    expect(joined(entries, "assistant")).toBe("Answer one.Answer two.");
    expect(joined(entries, "thinking")).toBe("thinking hard.more thinking.");
  });
});

describe("tool input values under sensitive keys", () => {
  const keys = [
    "password", "passwd", "secret", "token", "api_key", "apikey",
    "access_token", "authorization", "private_key", "client_secret",
    "Password", "API_KEY", "Client_Secret",
  ];

  it.each(keys)("redacts the value of %s in rawInput", (key) => {
    const value = ["plain", "value", "for", key.toLowerCase(), "24680"].join("-");
    const entries = run([JSON.stringify({
      type: "tool_call",
      toolCallId: "sensitive-1",
      toolName: "write",
      title: "write",
      rawInput: { [key]: value, nested: { [key]: value }, list: [{ [key]: value }] },
    })]);
    const call = entries.find((e) => e.kind === "tool_call");
    expect(call).toBeTruthy();
    expect(JSON.stringify(call)).not.toContain(value);
  });

  it("leaves non-sensitive keys alone", () => {
    const entries = run([JSON.stringify({
      type: "tool_call",
      toolCallId: "plain-1",
      toolName: "read_file",
      rawInput: { target_file: "/home/agent/COMPLIANCE_HANDBOOK.md" },
    })]);
    expect(entries[0]?.input).toEqual({ target_file: "/home/agent/COMPLIANCE_HANDBOOK.md" });
  });
});

describe("Gilfoyle security gate shapes", () => {
  const xai = ["xai", canary].join("-");
  const jwt = ["eyJ" + ["hbGciOiJIUzI1NiJ9"].join(""), ["eyJzdWIiOiJjYW5hcnkifQ"].join(""), canary].join(".");
  const aws = "AKIA" + ["CANARY", "FOLLOWUP", "1357"].join("");
  const pem = [
    "-----BEGIN PRIVATE KEY-----",
    "MIIB" + canary,
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const wrapped = Buffer.from("password=" + canary, "utf8").toString("base64");

  const shapes: Array<{ label: string; text: string; secret: string }> = [
    { label: "bare xai- key", text: "key " + xai + " done", secret: canary },
    { label: "JWT", text: "jwt " + jwt + " done", secret: canary },
    { label: "AWS AKIA key", text: "aws " + aws + " done", secret: aws },
    { label: "PEM private key", text: "pem\n" + pem + "\ndone", secret: canary },
    { label: "password colon form", text: "password: " + canary + " done", secret: canary },
    { label: "token colon form", text: "token: " + canary + " done", secret: canary },
    { label: "x-api-key colon form", text: "x-api-key: " + canary + " done", secret: canary },
    { label: "JSON api_key", text: "json {\"api_key\": \"" + canary + "\"} done", secret: canary },
    { label: "Authorization Basic", text: "Authorization: Basic " + canary + " done", secret: canary },
    { label: "Authorization token", text: "Authorization: token " + canary + " done", secret: canary },
    { label: "base64-wrapped password", text: "blob " + wrapped + " done", secret: wrapped },
  ];

  for (const [type, kind] of [["thought", "thinking"], ["text", "assistant"]] as const) {
    it.each(shapes)("scrubs a $label in one " + type + " chunk", ({ text, secret }) => {
      const entries = run([
        JSON.stringify({ type, data: "Before " + text }),
        endLine,
      ]);
      const all = joined(entries);
      expect(all).not.toContain(secret);
      expect(all).not.toContain(canary);
      const rendered = joined(entries, kind);
      expect(rendered.startsWith("Before ")).toBe(true);
      expect(rendered).toContain("done");
    });

    for (const size of [1, 3]) {
      it.each(shapes)(
        "scrubs a $label split into " + size + "-character " + type + " chunks",
        ({ text, secret }) => {
          const lines = chunk("Before " + text, size).map((data) => JSON.stringify({ type, data }));
          lines.push(endLine);
          const entries = run(lines);
          const all = joined(entries);
          expect(all).not.toContain(secret);
          expect(all).not.toContain(canary);
          const rendered = joined(entries, kind);
          expect(rendered.startsWith("Before ")).toBe(true);
          expect(rendered).toContain("done");
        },
      );
    }
  }
});

describe("held-back buffer cap", () => {
  it("emits a redacted marker before the end when a secret tail grows past the cap", () => {
    const parser = createGrokStdoutParser();
    const lines = [JSON.stringify({ type: "thought", data: "sk-" })];
    for (let i = 0; i < 40; i++) lines.push(JSON.stringify({ type: "thought", data: "a".repeat(100) }));
    const beforeEnd = lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
    expect(joined(beforeEnd)).toContain("[REDACTED]");
    expect(joined(beforeEnd)).not.toContain("a".repeat(100));
    const end = parser.parseLine(endLine, ts) as Entry[];
    expect(joined(end)).not.toContain("a".repeat(20));
  });
});

describe("failed tool results and tool names", () => {
  it("renders rawOutput.error when a failed result has no content", () => {
    const entries = run([JSON.stringify({
      type: "tool_call_update",
      toolCallId: "fail-1",
      status: "failed",
      rawOutput: { error: "permission denied for " + canary },
    })]);
    const result = entries.find((e) => e.kind === "tool_result");
    expect(result).toBeTruthy();
    expect(String(result?.content ?? "")).toContain("permission denied");
  });

  it("renders a plain string rawOutput", () => {
    const entries = run([JSON.stringify({
      type: "tool_call_update",
      toolCallId: "str-1",
      status: "completed",
      rawOutput: "plain output text",
    })]);
    const result = entries.find((e) => e.kind === "tool_result");
    expect(result?.content).toBe("plain output text");
  });

  it("redacts a secret in the tool name", () => {
    const entries = run([JSON.stringify({
      type: "tool_call",
      toolCallId: "name-1",
      toolName: "run sk-" + canary + "abcdef",
      rawInput: {},
    })]);
    const call = entries.find((e) => e.kind === "tool_call");
    expect(call).toBeTruthy();
    expect(JSON.stringify(call)).not.toContain(canary);
  });
});

describe("shared parseStdoutLine run boundaries", () => {
  it("does not carry a held tail or redaction context into the next run", () => {
    const t1 = "2027-01-01T17:00:00.000Z";
    const t2 = "2027-01-01T18:00:00.000Z";
    sharedParseStdoutLine(JSON.stringify({ type: "thought", data: "earlier PASSWORD=" + canary }), t1);
    // The first run stops without an end event.
    const next = [
      ...sharedParseStdoutLine(JSON.stringify({ type: "text", data: "hello there" }), t2),
      ...sharedParseStdoutLine(endLine, t2),
    ] as Entry[];
    expect(joined(next, "assistant")).toBe("hello there");
    expect(JSON.stringify(next)).not.toContain(canary);
    expect(JSON.stringify(next)).not.toContain("[REDACTED]");
  });
});
