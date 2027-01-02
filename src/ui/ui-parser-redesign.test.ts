import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Red tests for Dinesh's review 6588121388 on #35 (a41ba705) and the
// single-stream redesign. Canaries are assembled at runtime.

const ts = "2027-01-01T17:54:27.184Z";
type Entry = Record<string, unknown> & { kind: string };
const endLine = JSON.stringify({ type: "end", stopReason: "done" });
const toolCall = JSON.stringify({ type: "tool_call", toolCallId: "rd-call", toolName: "read", rawInput: {} });
const toolResult = JSON.stringify({
  type: "tool_call_update",
  toolCallId: "rd-call",
  status: "completed",
  rawOutput: { output_for_prompt: "ok" },
});

function run(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function joinedAll(entries: Entry[]): string {
  return entries
    .map((e) => [e.text, e.content, e.name].filter((v): v is string => typeof v === "string").join(""))
    .join("");
}

function joinedStream(entries: Entry[]): string {
  return entries
    .filter((e) => e.kind === "thinking" || e.kind === "assistant")
    .map((e) => (typeof e.text === "string" ? e.text : ""))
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

const canary = ["S3cret", "Qz9vLm2p", "Xr7sTn4w"].join("");
const pemLines = ["TUlJRXZRS0NBQXlRQ3o5dkxtMnBYcjdZ", "YkI2a0hqOGRGcTNXZVN0TjR3WWI2az09"];
const pemBlock = "-----BEGIN RSA PRIVATE KEY-----\n" + pemLines.join("\n") + "\n-----END RSA PRIVATE KEY-----";

type BoundaryKind = "tool_call" | "tool_result" | "thinking-to-text" | "text-to-thinking" | "text-tool_call";

function withBoundary(kind: BoundaryKind, left: string, right: string): string[] {
  if (kind === "tool_call") {
    return [JSON.stringify({ type: "thought", data: left }), toolCall, JSON.stringify({ type: "thought", data: right }), endLine];
  }
  if (kind === "text-tool_call") {
    return [JSON.stringify({ type: "text", data: left }), toolCall, JSON.stringify({ type: "text", data: right }), endLine];
  }
  if (kind === "tool_result") {
    return [JSON.stringify({ type: "thought", data: left }), toolResult, JSON.stringify({ type: "thought", data: right }), endLine];
  }
  if (kind === "thinking-to-text") {
    return [JSON.stringify({ type: "thought", data: left }), JSON.stringify({ type: "text", data: right }), endLine];
  }
  return [JSON.stringify({ type: "text", data: left }), JSON.stringify({ type: "thought", data: right }), endLine];
}

const boundaries: BoundaryKind[] = ["tool_call", "tool_result", "thinking-to-text", "text-to-thinking", "text-tool_call"];

describe("Dinesh review 6588121388 repros", () => {
  it.each(boundaries)("does not let benign one-char prefix 'a' swallow a following PEM across %s", (kind) => {
    const entries = run(withBoundary(kind, "a", " " + pemBlock + " b"));
    const all = joinedAll(entries);
    expect(leaks(all, pemLines.join(""))).toEqual([]);
    expect(joinedStream(entries)).toContain("a");
    expect(joinedStream(entries)).toContain(" b");
  });

  it.each(boundaries)("scrubs JSON key split right after its name across %s", (kind) => {
    const entries = run(withBoundary(kind, '{"api_key', '": "' + canary + '"} ok'));
    const all = joinedAll(entries);
    expect(leaks(all, canary)).toEqual([]);
    expect(joinedStream(entries)).toContain("ok");
  });

  it("scrubs three-way labelled splits without leaking", () => {
    const triples: Array<{ label: string; parts: [string, string, string]; secret: string }> = [
      { label: "password quoted", parts: ["x", " pas", 'sword: "two words ' + canary + '" y'], secret: canary },
      { label: "ENCRYPTION_KEY", parts: ["E", "N", 'CRYPTION_KEY = "two words ' + canary + '" y'], secret: canary },
      { label: "x-api-key", parts: ["x", "-api-key: ", canary + " y"], secret: canary },
      { label: "JSON api_key", parts: ['{"api', "_key", '": "' + canary + '"} ok'], secret: canary },
    ];
    for (const { label, parts, secret } of triples) {
      const entries = run([
        JSON.stringify({ type: "thought", data: parts[0] }),
        toolCall,
        JSON.stringify({ type: "thought", data: parts[1] }),
        toolResult,
        JSON.stringify({ type: "thought", data: parts[2] }),
        endLine,
      ]);
      const all = joinedAll(entries);
      expect(leaks(all, secret), label + ": " + JSON.stringify(all)).toEqual([]);
    }
  });

  it("scrubs JSON key constructs at every offset across every boundary kind", () => {
    const jsonCases = [
      { construct: '{"api_key": "' + canary + '"}', secret: canary },
      { construct: '"password": "' + canary + '"', secret: canary },
    ];
    for (const { construct, secret } of jsonCases) {
      const full = "Before " + construct + " ok";
      const start = 7;
      const end = start + construct.length;
      for (const kind of boundaries) {
        for (let at = start + 1; at < end; at++) {
          const entries = run(withBoundary(kind, full.slice(0, at), full.slice(at)));
          const all = joinedAll(entries);
          expect(leaks(all, secret), kind + " at " + (at - start) + ": " + JSON.stringify(all)).toEqual([]);
          expect(joinedStream(entries)).toContain("Before ");
        }
      }
    }
  });

  it("scrubs every secret construct preceded by a benign one-char chunk across boundaries", () => {
    const prefixes = ["a", "x", "s", "h", "E"];
    const constructs = [
      { construct: "xai-" + canary, secret: "xai-" + canary },
      { construct: "sk-" + canary, secret: "sk-" + canary },
      { construct: "AKIAQZ9VLM2PXR7STN4W", secret: "AKIAQZ9VLM2PXR7STN4W" },
      { construct: 'ENCRYPTION_KEY = "Two ' + canary + '"', secret: canary },
      { construct: "https://alice:" + canary + "@example.test/x", secret: canary },
      { construct: "Authorization: Basic " + canary, secret: canary },
      { construct: '{"api_key": "' + canary + '"}', secret: canary },
      { construct: pemBlock, secret: pemLines.join("") },
    ];
    for (const p of prefixes) {
      for (const { construct, secret } of constructs) {
        for (const kind of boundaries) {
          const entries = run(withBoundary(kind, p, " " + construct + " done"));
          const all = joinedAll(entries);
          expect(leaks(all, secret), p + " " + kind + ": " + JSON.stringify(all)).toEqual([]);
          expect(joinedStream(entries)).toContain("done");
        }
      }
    }
  });
});

describe("seeded fuzz modes (2,000+ iterations each)", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const upperAlpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const randStr = (rand: () => number, len: number, pool = alpha): string => {
    let s = "";
    for (let i = 0; i < len; i++) s += pool[Math.floor(rand() * pool.length)];
    return s;
  };

  function randomBoundary(rand: () => number, stream: "thought" | "text"): { event?: string; nextStream: "thought" | "text" } {
    const b = Math.floor(rand() * 3);
    if (b === 0) return { event: toolCall, nextStream: stream };
    if (b === 1) return { event: toolResult, nextStream: stream };
    return { nextStream: stream === "thought" ? "text" : "thought" };
  }

  function makeAnySecret(rand: () => number): { construct: string; secret: string } {
    const kind = Math.floor(rand() * 17);
    const val = "Z" + randStr(rand, 15);
    switch (kind) {
      case 0: return { construct: "xai-" + val, secret: "xai-" + val };
      case 1: return { construct: "sk-" + val, secret: "sk-" + val };
      case 2: { const k = "AKIA" + randStr(rand, 16, upperAlpha); return { construct: k, secret: k }; }
      case 3: { const k = "ASIA" + randStr(rand, 16, upperAlpha); return { construct: k, secret: k }; }
      case 4: { const j = "eyJ" + randStr(rand, 14) + ".eyJ" + randStr(rand, 14) + "." + val; return { construct: j, secret: j }; }
      case 5: return { construct: "ghp_" + val, secret: "ghp_" + val };
      case 6: return { construct: "gho_" + val, secret: "gho_" + val };
      case 7: return { construct: "github_pat_" + val, secret: "github_pat_" + val };
      case 8: return { construct: "MY_STRIPE_KEY=" + val, secret: val };
      case 9: return { construct: "password: " + val, secret: val };
      case 10: return { construct: 'DB_PASSWORD = "Word ' + val + '"', secret: val };
      case 11: return { construct: "client_secret='Word " + val + "'", secret: val };
      case 12: return { construct: "https://bob:" + val + "@example.test/p", secret: val };
      case 13: return { construct: "Authorization: Basic " + val + "==", secret: val };
      case 14: return { construct: "Authorization: Bearer " + val, secret: val };
      case 15: return { construct: '{"api_key": "' + val + '"}', secret: val };
      default: {
        const l1 = randStr(rand, 24);
        const l2 = randStr(rand, 24);
        return {
          construct: "-----BEGIN PRIVATE KEY-----\n" + l1 + "\n" + l2 + "\n-----END PRIVATE KEY-----",
          secret: l1 + l2,
        };
      }
    }
  }

  it("mode 1: boundaries injected inside JSON keys (2,000 iterations)", () => {
    const seed = 65881211;
    const rand = mulberry32(seed);
    const keys = ["api_key", "password", "client_secret", "DB_PASSWORD", "access_token", "x-api-key"];
    for (let iter = 0; iter < 2000; iter++) {
      const key = keys[Math.floor(rand() * keys.length)]!;
      const val = "Z" + randStr(rand, 15);
      const construct = '{"' + key + '": "' + val + '"}';
      const full = "Before " + construct + " done";
      const keyStart = 9;
      const keyEnd = keyStart + key.length + 3; // through '": '
      const cut1 = keyStart + 1 + Math.floor(rand() * Math.max(1, keyEnd - keyStart - 1));
      const cut2 = cut1 + 1 + Math.floor(rand() * Math.max(1, full.length - cut1 - 5));
      let stream: "thought" | "text" = rand() < 0.5 ? "thought" : "text";
      const lines: string[] = [JSON.stringify({ type: stream, data: full.slice(0, cut1) })];
      const b1 = randomBoundary(rand, stream);
      if (b1.event) lines.push(b1.event);
      stream = b1.nextStream;
      lines.push(JSON.stringify({ type: stream, data: full.slice(cut1, cut2) }));
      const b2 = randomBoundary(rand, stream);
      if (b2.event) lines.push(b2.event);
      stream = b2.nextStream;
      lines.push(JSON.stringify({ type: stream, data: full.slice(cut2) }));
      lines.push(endLine);
      const entries = run(lines);
      const all = joinedAll(entries);
      expect(leaks(all, val), "seed=" + seed + " iter=" + iter + " out=" + JSON.stringify(all)).toEqual([]);
      expect(joinedStream(entries), "seed=" + seed + " iter=" + iter).toContain("Before ");
      expect(joinedStream(entries), "seed=" + seed + " iter=" + iter).toContain("done");
    }
  });

  it("mode 2: benign one-char prefixes before secrets across boundaries (2,000 iterations)", () => {
    const seed = 65881212;
    const rand = mulberry32(seed);
    const benign = ["a", "x", "s", "h", "E", "b", "g", "p", "-"];
    for (let iter = 0; iter < 2000; iter++) {
      const prefix = benign[Math.floor(rand() * benign.length)]!;
      const { construct, secret } = makeAnySecret(rand);
      let stream: "thought" | "text" = rand() < 0.5 ? "thought" : "text";
      const lines: string[] = [JSON.stringify({ type: stream, data: prefix })];
      const b1 = randomBoundary(rand, stream);
      if (b1.event) lines.push(b1.event);
      stream = b1.nextStream;
      const body = " " + construct + " done";
      const cut = 1 + Math.floor(rand() * (body.length - 5));
      lines.push(JSON.stringify({ type: stream, data: body.slice(0, cut) }));
      if (rand() < 0.5) {
        const b2 = randomBoundary(rand, stream);
        if (b2.event) lines.push(b2.event);
        stream = b2.nextStream;
      }
      lines.push(JSON.stringify({ type: stream, data: body.slice(cut) }));
      lines.push(endLine);
      const entries = run(lines);
      const all = joinedAll(entries);
      expect(leaks(all, secret), "seed=" + seed + " iter=" + iter + " construct=" + JSON.stringify(construct) + " out=" + JSON.stringify(all)).toEqual([]);
      expect(joinedStream(entries), "seed=" + seed + " iter=" + iter).toContain("done");
    }
  });

  it("mode 3: multiple boundaries inside one construct (2,000 iterations)", () => {
    const seed = 65881213;
    const rand = mulberry32(seed);
    for (let iter = 0; iter < 2000; iter++) {
      const { construct, secret } = makeAnySecret(rand);
      const full = "Before " + construct + " done";
      const count = 2 + Math.floor(rand() * 3); // 2 to 4 boundaries
      const cuts: number[] = [];
      for (let i = 0; i < count; i++) {
        cuts.push(7 + 1 + Math.floor(rand() * (construct.length - 1)));
      }
      cuts.sort((a, b) => a - b);
      const uniqueCuts = [...new Set(cuts)];
      let stream: "thought" | "text" = rand() < 0.5 ? "thought" : "text";
      const lines: string[] = [];
      let prev = 0;
      for (const cut of uniqueCuts) {
        lines.push(JSON.stringify({ type: stream, data: full.slice(prev, cut) }));
        const b = randomBoundary(rand, stream);
        if (b.event) lines.push(b.event);
        stream = b.nextStream;
        prev = cut;
      }
      lines.push(JSON.stringify({ type: stream, data: full.slice(prev) }));
      lines.push(endLine);
      const entries = run(lines);
      const all = joinedAll(entries);
      expect(leaks(all, secret), "seed=" + seed + " iter=" + iter + " construct=" + JSON.stringify(construct) + " out=" + JSON.stringify(all)).toEqual([]);
      expect(joinedStream(entries).replace(/\n/g, ""), "seed=" + seed + " iter=" + iter).toContain("Before");
      expect(joinedStream(entries), "seed=" + seed + " iter=" + iter).toContain("done");
    }
  });
});
