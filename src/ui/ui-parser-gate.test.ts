import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Gilfoyle security gate review 6587947334 on #35.
// Canaries are assembled at runtime so no secret-shaped literal is committed.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };
const endLine = JSON.stringify({ type: "end", stopReason: "done" });

function run(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function joined(entries: Entry[]): string {
  return entries
    .map((e) => [e.text, e.content, e.name].filter((v): v is string => typeof v === "string").join(""))
    .join("");
}

function leaks(output: string, secret: string): string[] {
  const found: string[] = [];
  for (let i = 0; i + 4 <= secret.length; i++) {
    const part = secret.slice(i, i + 4);
    if (output.includes(part)) found.push(part);
  }
  return found;
}

const xaiBody = ["xai", "Qz9vLm2pXr7sTn4wYb6k"].join("-");
const skBody = ["sk", "Qz9vLm2pXr7sTn4wYb6k"].join("-");
const akia = "AKIA" + "QZ9VLM2PXR7STN4W";
const asia = "ASIA" + "QZ9VLM2PXR7STN4W";
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJRejl2TG0ycCJ9", "Qz9vLm2pXr7sTn4wYb6kHj"].join(".");
const ghp = "ghp_" + "Qz9vLm2pXr7sTn4wYb6kHj8d";
const gho = "gho_" + "Qz9vLm2pXr7sTn4wYb6kHj8d";
const pat = "github_pat_" + "Qz9vLm2pXr7sTn4wYb6kHj8d";
const labelledValue = "Qz9vLm2pXr7sTn4wYb6k";
const pemBody = ["TUlJRXZRS0NBQXlRQ3o5dkxtMnBYcjdZ", "YkI2a0hqOGRGcTNXZVN0TjR3WWI2az09"].join("\n");
const pem = ["-----BEGIN PRIVATE KEY-----", pemBody, "-----END PRIVATE KEY-----"].join("\n");

const shapes: Array<{ label: string; secret: string; text: string }> = [
  { label: "xai- key", secret: xaiBody, text: "key " + xaiBody + " done" },
  { label: "sk- key", secret: skBody, text: "key " + skBody + " done" },
  { label: "AWS AKIA key", secret: akia, text: "aws " + akia + " done" },
  { label: "AWS ASIA key", secret: asia, text: "aws " + asia + " done" },
  { label: "JWT", secret: jwt, text: "jwt " + jwt + " done" },
  { label: "ghp_ token", secret: ghp, text: "gh " + ghp + " done" },
  { label: "gho_ token", secret: gho, text: "gh " + gho + " done" },
  { label: "github_pat_ token", secret: pat, text: "gh " + pat + " done" },
  { label: "labelled NAME= value", secret: labelledValue, text: "set STRIPE_KEY=" + labelledValue + " done" },
  { label: "labelled NAME: value", secret: labelledValue, text: "set password: " + labelledValue + " done" },
  { label: "PEM private key", secret: pemBody, text: "pem\n" + pem + "\ndone" },
];

function check(entries: Entry[], secret: string): void {
  const output = joined(entries);
  expect(leaks(output, secret)).toEqual([]);
  expect(output).toContain("done");
}

describe("split secrets leak no fragment of length 4 or more", () => {
  for (const [type] of [["thought"], ["text"]] as const) {
    it.each(shapes)("scrubs every fragment of a $label in 1-character " + type + " chunks", ({ text, secret }) => {
      const lines = [...("Before " + text)].map((data) => JSON.stringify({ type, data }));
      lines.push(endLine);
      const entries = run(lines);
      check(entries, secret);
      expect(joined(entries)).toContain("Before ");
    });

    it.each(shapes)("scrubs every fragment of a $label at every 2-way " + type + " split", ({ text, secret }) => {
      const full = "Before " + text;
      for (let at = 1; at < full.length; at++) {
        const entries = run([
          JSON.stringify({ type, data: full.slice(0, at) }),
          JSON.stringify({ type, data: full.slice(at) }),
          endLine,
        ]);
        const output = joined(entries);
        expect(leaks(output, secret), "split at " + at + ": " + JSON.stringify(output)).toEqual([]);
        expect(output).toContain("Before ");
        expect(output).toContain("done");
      }
    });
  }
});

describe("PEM body interrupted by a tool call", () => {
  it("does not print key body lines after a tool call lands mid-key", () => {
    const bodyLines = pemBody.split("\n");
    const entries = run([
      JSON.stringify({ type: "thought", data: "pem\n-----BEGIN PRIVATE KEY-----\n" + bodyLines[0] + "\n" }),
      JSON.stringify({ type: "tool_call", toolCallId: "mid-pem", toolName: "read", rawInput: {} }),
      JSON.stringify({ type: "thought", data: bodyLines[1] + "\n-----END PRIVATE KEY-----\nafter pem" }),
      endLine,
    ]);
    const output = joined(entries);
    for (const line of bodyLines) expect(output).not.toContain(line);
    expect(leaks(output, pemBody.replace("\n", ""))).toEqual([]);
    expect(output).toContain("after pem");
  });

  it("does not print the rest of an oversized secret after a tool call", () => {
    const tail = "Qz9vLm2pXr7sTn4wYb6k".repeat(40);
    const entries = run([
      JSON.stringify({ type: "thought", data: "key sk-" + tail.slice(0, 700) }),
      JSON.stringify({ type: "tool_call", toolCallId: "mid-sk", toolName: "read", rawInput: {} }),
      JSON.stringify({ type: "thought", data: tail.slice(700) + " done" }),
      endLine,
    ]);
    const output = joined(entries);
    expect(leaks(output, tail)).toEqual([]);
    expect(output).toContain("done");
  });
});
