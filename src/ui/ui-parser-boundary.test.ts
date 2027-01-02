import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Gilfoyle security gate review 6588001614 on #35.
// A boundary inside a secret must not flush the held prefix raw, and the
// continuation must not print the rest. Canaries are assembled at runtime.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };
const endLine = JSON.stringify({ type: "end", stopReason: "done" });
const toolCall = JSON.stringify({ type: "tool_call", toolCallId: "boundary-call", toolName: "read", rawInput: {} });
const toolResult = JSON.stringify({
  type: "tool_call_update",
  toolCallId: "boundary-call",
  status: "completed",
  rawOutput: { output_for_prompt: "tool finished" },
});

function run(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function joined(entries: Entry[]): string {
  return entries
    .map((e) => [e.text, e.content, e.name].filter((v): v is string => typeof v === "string").join(" "))
    .join("\n");
}

function leaks(output: string, secret: string): string[] {
  const found = new Set<string>();
  for (let i = 0; i + 4 <= secret.length; i++) {
    const part = secret.slice(i, i + 4);
    if (output.includes(part)) found.add(part);
  }
  return [...found];
}

const body = "Qz9vLm2pXr7sTn4wYb6k";
const pemBody = ["TUlJRXZRS0NBQXlRQ3o5dkxtMnBYcjdZ", "YkI2a0hqOGRGcTNXZVN0TjR3WWI2az09"].join("\n");

const shapes: Array<{ label: string; secret: string; text: string }> = [
  { label: "xai- key", secret: "xai-" + body, text: "key xai-" + body + " done" },
  { label: "sk- key", secret: "sk-" + body, text: "key sk-" + body + " done" },
  { label: "AWS AKIA key", secret: "AKIA" + "QZ9VLM2PXR7STN4W", text: "aws AKIAQZ9VLM2PXR7STN4W done" },
  { label: "AWS ASIA key", secret: "ASIA" + "QZ9VLM2PXR7STN4W", text: "aws ASIAQZ9VLM2PXR7STN4W done" },
  { label: "JWT", secret: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJRejl2TG0ycCJ9", body + "Hj"].join("."), text: "jwt " + ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJRejl2TG0ycCJ9", body + "Hj"].join(".") + " done" },
  { label: "ghp_ token", secret: "ghp_" + body + "Hj8d", text: "gh ghp_" + body + "Hj8d done" },
  { label: "gho_ token", secret: "gho_" + body + "Hj8d", text: "gh gho_" + body + "Hj8d done" },
  { label: "github_pat_ token", secret: "github_pat_" + body + "Hj8d", text: "gh github_pat_" + body + "Hj8d done" },
  { label: "labelled NAME=", secret: body, text: "set STRIPE_KEY=" + body + " done" },
  { label: "labelled NAME:", secret: body, text: "set password: " + body + " done" },
  { label: "PEM private key", secret: pemBody.replace("\n", ""), text: "pem\n-----BEGIN PRIVATE KEY-----\n" + pemBody + "\n-----END PRIVATE KEY-----\ndone" },
];

type Boundary = "tool_call" | "tool_result" | "thinking-to-text" | "text-to-thinking";

function streams(boundary: Boundary): { before: "thought" | "text"; after: "thought" | "text"; event?: string } {
  if (boundary === "tool_call") return { before: "thought", after: "thought", event: toolCall };
  if (boundary === "tool_result") return { before: "thought", after: "thought", event: toolResult };
  if (boundary === "thinking-to-text") return { before: "thought", after: "text" };
  return { before: "text", after: "thought" };
}

function assertSafe(entries: Entry[], secret: string, label: string): void {
  const output = joined(entries);
  expect(leaks(output, secret), label + ": " + JSON.stringify(output)).toEqual([]);
  expect(output, label).toContain("Before ");
  expect(output, label).toContain("done");
}

describe("a boundary inside a secret leaks no fragment", () => {
  const boundaries: Boundary[] = ["tool_call", "tool_result", "thinking-to-text", "text-to-thinking"];
  for (const boundary of boundaries) {
    it.each(shapes)("scrubs a $label split by " + boundary + " at every offset", ({ text, secret }) => {
      const full = "Before " + text;
      const plan = streams(boundary);
      const start = full.indexOf(secret.slice(0, 4));
      const secretStart = start >= 0 ? start : 1;
      for (let at = Math.max(1, secretStart); at < full.length - 1; at++) {
        const lines = [JSON.stringify({ type: plan.before, data: full.slice(0, at) })];
        if (plan.event) lines.push(plan.event);
        lines.push(JSON.stringify({ type: plan.event ? plan.before : plan.after, data: full.slice(at) }));
        lines.push(endLine);
        assertSafe(run(lines), secret, boundary + " at " + at);
      }
    });
  }
});

describe("two boundaries inside one secret", () => {
  it.each(shapes)("scrubs a $label broken by two tool calls", ({ text, secret }) => {
    const full = "Before " + text;
    const a = Math.max(1, Math.floor(full.length / 3));
    const b = Math.max(a + 1, Math.floor((2 * full.length) / 3));
    const entries = run([
      JSON.stringify({ type: "thought", data: full.slice(0, a) }),
      toolCall,
      JSON.stringify({ type: "thought", data: full.slice(a, b) }),
      toolResult,
      JSON.stringify({ type: "thought", data: full.slice(b) }),
      endLine,
    ]);
    assertSafe(entries, secret, "two boundaries");
  });
});

describe("PEM broken by three tool calls", () => {
  it("prints no key body line", () => {
    const lines = pemBody.split("\n");
    const entries = run([
      JSON.stringify({ type: "thought", data: "Before pem\n-----BEGIN PRIVATE KEY-----\n" }),
      toolCall,
      JSON.stringify({ type: "thought", data: lines[0]!.slice(0, 8) }),
      toolCall,
      JSON.stringify({ type: "text", data: lines[0]!.slice(8) + "\n" + lines[1]!.slice(0, 6) }),
      toolCall,
      JSON.stringify({ type: "thought", data: lines[1]!.slice(6) + "\n-----END PRIVATE KEY-----\ndone" }),
      endLine,
    ]);
    assertSafe(entries, pemBody.replace("\n", ""), "three tool calls");
    const output = joined(entries);
    for (const line of lines) expect(output).not.toContain(line);
  });
});

describe("run end is the structured end event", () => {
  it("does not treat an unknown event mentioning end as the run end", () => {
    const lines = pemBody.split("\n");
    const entries = run([
      JSON.stringify({ type: "thought", data: "Before pem\n-----BEGIN PRIVATE KEY-----\n" + lines[0] + "\n" }),
      JSON.stringify({ type: "note end of file" }),
      JSON.stringify({ type: "thought", data: lines[1] + "\n-----END PRIVATE KEY-----\ndone" }),
      endLine,
    ]);
    assertSafe(entries, pemBody.replace("\n", ""), "unknown end event");
  });
});
