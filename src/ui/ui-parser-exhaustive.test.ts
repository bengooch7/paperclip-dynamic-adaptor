import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Exhaustive boundary & continuation tests for Gilfoyle's review 6588062101 on #35.
// Canaries are assembled at runtime so no secret-shaped literal is committed.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };
const endLine = JSON.stringify({ type: "end", stopReason: "done" });
const toolCall = JSON.stringify({ type: "tool_call", toolCallId: "ex-call", toolName: "read", rawInput: {} });
const toolResult = JSON.stringify({
  type: "tool_call_update",
  toolCallId: "ex-call",
  status: "completed",
  rawOutput: { output_for_prompt: "ok" },
});

function run(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function joinedStream(entries: Entry[]): string {
  return entries
    .filter((e) => e.kind === "thinking" || e.kind === "assistant")
    .map((e) => (typeof e.text === "string" ? e.text : ""))
    .join("");
}

function joined(entries: Entry[]): string {
  return entries
    .map((e) => [e.text, e.content, e.name].filter((v): v is string => typeof v === "string").join(""))
    .join("");
}

function leaks(output: string, secret: string): string[] {
  const found = new Set<string>();
  for (let i = 0; i + 4 <= secret.length; i++) {
    const part = secret.slice(i, i + 4);
    if (part.trim().length < 4) continue;
    if (output.includes(part)) found.add(part);
  }
  return [...found];
}

const tok = ["S3cret", "Qz9vLm2p", "Xr7sTn4w"].join("");
const basicCred = ["UzNjcmV0", "QmFzaWM5", "OVRvaz0="].join("");
const jwtParts = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJRejl2TG0ycCJ9", "S3cretQz9vLm2pXr7s"];
const pemLines = ["TUlJRXZRS0NBQXlRQ3o5dkxtMnBYcjdZ", "YkI2a0hqOGRGcTNXZVN0TjR3WWI2az09"];

interface SecretCase {
  label: string;
  construct: string;
  secret: string;
  /** Offsets inside construct where inserting extra whitespace after a boundary is realistic (e.g. after :, =, scheme, quote). */
  wsOffsets?: number[];
}

const cases: SecretCase[] = [
  { label: "xai- key", construct: "xai-" + tok, secret: "xai-" + tok },
  { label: "sk- key", construct: "sk-" + tok, secret: "sk-" + tok },
  { label: "AWS AKIA key", construct: "AKIA" + "QZ9VLM2PXR7STN4W", secret: "AKIAQZ9VLM2PXR7STN4W" },
  { label: "AWS ASIA key", construct: "ASIA" + "QZ9VLM2PXR7STN4W", secret: "ASIAQZ9VLM2PXR7STN4W" },
  { label: "JWT", construct: jwtParts.join("."), secret: jwtParts.join(".") },
  { label: "ghp_ token", construct: "ghp_" + tok, secret: "ghp_" + tok },
  { label: "gho_ token", construct: "gho_" + tok, secret: "gho_" + tok },
  { label: "github_pat_ token", construct: "github_pat_" + tok, secret: "github_pat_" + tok },
  { label: "NAME=", construct: "STRIPE_KEY=" + tok, secret: tok, wsOffsets: [11] },
  { label: "NAME:", construct: "password: " + tok, secret: tok, wsOffsets: [9, 10] },
  {
    label: 'NAME="quoted value with spaces"',
    construct: 'ENCRYPTION_KEY = "Two words ' + tok + '"',
    secret: tok,
    wsOffsets: [16, 17, 18],
  },
  {
    label: "NAME='single'",
    construct: "password='" + "Single words " + tok + "'",
    secret: tok,
    wsOffsets: [9, 10],
  },
  {
    label: "URL userinfo",
    construct: "https://alice:" + tok + "@example.test/x",
    secret: tok,
    wsOffsets: [14],
  },
  {
    label: "Authorization: Basic",
    construct: "Authorization: Basic " + basicCred,
    secret: basicCred,
    wsOffsets: [14, 15, 20, 21],
  },
  {
    label: "Authorization: Bearer",
    construct: "Authorization: Bearer " + tok,
    secret: tok,
    wsOffsets: [14, 15, 21, 22],
  },
  {
    label: "PEM private key",
    construct: "-----BEGIN PRIVATE KEY-----\n" + pemLines.join("\n") + "\n-----END PRIVATE KEY-----",
    secret: pemLines.join(""),
    wsOffsets: [10, 27],
  },
];

type BoundaryKind =
  | "plain-thought"
  | "plain-text"
  | "tool_call"
  | "tool_result"
  | "thinking-to-text"
  | "text-to-thinking";

const boundaryKinds: BoundaryKind[] = [
  "plain-thought",
  "plain-text",
  "tool_call",
  "tool_result",
  "thinking-to-text",
  "text-to-thinking",
];

function buildLines(kind: BoundaryKind, left: string, right: string): string[] {
  if (kind === "plain-thought") {
    return [JSON.stringify({ type: "thought", data: left }), JSON.stringify({ type: "thought", data: right }), endLine];
  }
  if (kind === "plain-text") {
    return [JSON.stringify({ type: "text", data: left }), JSON.stringify({ type: "text", data: right }), endLine];
  }
  if (kind === "tool_call") {
    return [JSON.stringify({ type: "thought", data: left }), toolCall, JSON.stringify({ type: "thought", data: right }), endLine];
  }
  if (kind === "tool_result") {
    return [JSON.stringify({ type: "thought", data: left }), toolResult, JSON.stringify({ type: "thought", data: right }), endLine];
  }
  if (kind === "thinking-to-text") {
    return [JSON.stringify({ type: "thought", data: left }), JSON.stringify({ type: "text", data: right }), endLine];
  }
  return [JSON.stringify({ type: "text", data: left }), JSON.stringify({ type: "thought", data: right }), endLine];
}

describe("Gilfoyle round 3 explicit repros", () => {
  it("scrubs URL userinfo split before uppercase in thinking without a tool call", () => {
    const pass = ["S3cret", "Pass99", "Zeta"].join("");
    const entries = run([
      JSON.stringify({ type: "thought", data: "Before https://alice:" }),
      JSON.stringify({ type: "thought", data: pass + "@example.test/x done" }),
      endLine,
    ]);
    const out = joined(entries);
    expect(leaks(out, pass)).toEqual([]);
    expect(out).toContain("Before ");
    expect(out).toContain("done");
  });

  it("scrubs URL userinfo split before uppercase with a tool call", () => {
    const pass = ["S3cret", "Pass99", "Zeta"].join("");
    const entries = run([
      JSON.stringify({ type: "thought", data: "Before https://alice:" }),
      toolCall,
      JSON.stringify({ type: "thought", data: pass + "@example.test/x done" }),
      endLine,
    ]);
    const out = joined(entries);
    expect(leaks(out, pass)).toEqual([]);
    expect(out).toContain("Before ");
    expect(out).toContain("done");
  });

  it("scrubs quoted value split after password: or ENCRYPTION_KEY = across boundaries", () => {
    const secret = ["TwoWords", "Zz99", "Alpha"].join(" ");
    for (const prefix of ["Before password:", "Before password: ", "Before ENCRYPTION_KEY =", "Before ENCRYPTION_KEY = "]) {
      for (const quote of ['"', "'"]) {
        for (const kind of ["tool_call", "thinking-to-text", "text-to-thinking"] as const) {
          const right = quote + secret + quote + " done";
          const out = joined(run(buildLines(kind, prefix, right)));
          expect(leaks(out, "TwoWords"), prefix + " " + quote + " " + kind + ": " + out).toEqual([]);
          expect(leaks(out, "Zz99Alpha"), prefix + " " + quote + " " + kind + ": " + out).toEqual([]);
          expect(out).toContain("Before ");
        }
      }
    }
  });

  it("scrubs Authorization: Basic split after Basic across a tool call", () => {
    const entries = run([
      JSON.stringify({ type: "thought", data: "Before Authorization: Basic" }),
      toolCall,
      JSON.stringify({ type: "thought", data: " " + basicCred + " done" }),
      endLine,
    ]);
    const out = joined(entries);
    expect(leaks(out, basicCred)).toEqual([]);
    expect(out).toContain("Before ");
    expect(out).toContain("done");
  });

  it("scrubs PEM split inside -----BEGIN across a tool call and stream switch", () => {
    const full = "-----BEGIN PRIVATE KEY-----\n" + pemLines.join("\n") + "\n-----END PRIVATE KEY-----\ndone";
    for (let at = 1; at <= 15; at++) {
      for (const kind of ["tool_call", "thinking-to-text", "text-to-thinking"] as const) {
        const out = joined(run(buildLines(kind, "Before " + full.slice(0, at), full.slice(at))));
        expect(leaks(out, pemLines.join("")), kind + " at " + at + ": " + out).toEqual([]);
        expect(out).toContain("Before ");
      }
    }
  });
});

describe("exhaustive splits across the whole construct (trigger included)", () => {
  for (const kind of boundaryKinds) {
    it.each(cases)("scrubs $label at every offset across " + kind, ({ construct, secret, wsOffsets }) => {
      const prefix = "Before ";
      const suffix = " done";
      const full = prefix + construct + suffix;
      const start = prefix.length;
      const end = prefix.length + construct.length;
      for (let at = start + 1; at < end; at++) {
        const left = full.slice(0, at);
        const right = full.slice(at);
        const out = joined(run(buildLines(kind, left, right)));
        expect(leaks(out, secret), kind + " at " + (at - start) + ": " + JSON.stringify(out)).toEqual([]);
        expect(out, kind + " at " + (at - start)).toContain(prefix);
      }
      for (const rel of wsOffsets ?? []) {
        const at = start + rel;
        for (const ws of [" ", "\n"]) {
          const left = full.slice(0, at);
          const right = ws + full.slice(at);
          const out = joined(run(buildLines(kind, left, right)));
          expect(leaks(out, secret), kind + " ws at " + rel + ": " + JSON.stringify(out)).toEqual([]);
          expect(out, kind + " ws at " + rel).toContain(prefix);
        }
      }
    });
  }
});

describe("seeded randomized fuzzing across 2,000 streams", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const seed = 20270101;
  const rand = mulberry32(seed);
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const upperAlpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const randStr = (len: number, pool = alpha): string => {
    let s = "";
    for (let i = 0; i < len; i++) s += pool[Math.floor(rand() * pool.length)];
    return s;
  };

  function makeRandomSecret(): { construct: string; secret: string } {
    const kind = Math.floor(rand() * 16);
    const val = "Z" + randStr(15);
    switch (kind) {
      case 0: return { construct: "xai-" + val, secret: "xai-" + val };
      case 1: return { construct: "sk-" + val, secret: "sk-" + val };
      case 2: { const k = "AKIA" + randStr(16, upperAlpha); return { construct: k, secret: k }; }
      case 3: { const k = "ASIA" + randStr(16, upperAlpha); return { construct: k, secret: k }; }
      case 4: { const j = "eyJ" + randStr(14) + ".eyJ" + randStr(14) + "." + val; return { construct: j, secret: j }; }
      case 5: return { construct: "ghp_" + val, secret: "ghp_" + val };
      case 6: return { construct: "gho_" + val, secret: "gho_" + val };
      case 7: return { construct: "github_pat_" + val, secret: "github_pat_" + val };
      case 8: return { construct: "MY_STRIPE_KEY=" + val, secret: val };
      case 9: return { construct: "password: " + val, secret: val };
      case 10: return { construct: 'DB_PASSWORD = "Word ' + val + '"', secret: val };
      case 11: return { construct: "client_secret='" + "Word " + val + "'", secret: val };
      case 12: return { construct: "https://bob:" + val + "@example.test/p", secret: val };
      case 13: return { construct: "Authorization: Basic " + val + "==", secret: val };
      case 14: return { construct: "Authorization: Bearer " + val, secret: val };
      default: {
        const l1 = randStr(24);
        const l2 = randStr(24);
        return {
          construct: "-----BEGIN PRIVATE KEY-----\n" + l1 + "\n" + l2 + "\n-----END PRIVATE KEY-----",
          secret: l1 + l2,
        };
      }
    }
  }

  it("leaks no 4-character fragment across 2,000 randomized chunked streams with boundaries", () => {
    const proseBefore = ["Start note: ", "Checking config, ", "Saw item: ", "Line one. "];
    const proseAfter = [" end note.", " ok.", "\nFinished.", " all good."];
    for (let iter = 0; iter < 2000; iter++) {
      const before = pick(proseBefore);
      const after = pick(proseAfter);
      const { construct, secret } = makeRandomSecret();
      const full = construct + after;
      let stream: "thought" | "text" = rand() < 0.5 ? "thought" : "text";
      const lines: string[] = [JSON.stringify({ type: stream, data: before })];
      let pos = 0;
      while (pos < full.length) {
        const step = 1 + Math.floor(rand() * 12);
        const piece = full.slice(pos, pos + step);
        pos += step;
        lines.push(JSON.stringify({ type: stream, data: piece }));
        if (pos < full.length && rand() < 0.25) {
          const b = Math.floor(rand() * 3);
          if (b === 0) lines.push(toolCall);
          else if (b === 1) lines.push(toolResult);
          else stream = stream === "thought" ? "text" : "thought";
        }
      }
      lines.push(endLine);
      const entries = run(lines);
      const out = joined(entries);
      const found = leaks(out, secret);
      expect(found, "seed=" + seed + " iter=" + iter + " construct=" + JSON.stringify(construct) + " out=" + JSON.stringify(out)).toEqual([]);
      expect(joinedStream(entries).replace(/\n/g, ""), "seed=" + seed + " iter=" + iter + " missing before").toContain(before.trim());
    }
  });
});
