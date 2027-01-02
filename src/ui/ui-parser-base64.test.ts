import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";

// Gilfoyle review 6588238941 on #35 (30e803d1). Canaries are assembled at runtime.
const ts = "2027-01-01T23:13:00.000Z";
type Entry = Record<string, unknown> & { kind: string };
type Stream = "thought" | "text";
const endLine = JSON.stringify({ type: "end", stopReason: "done" });
const toolCall = JSON.stringify({ type: "tool_call", toolCallId: "b64-call", toolName: "read", rawInput: {} });
const toolResult = JSON.stringify({
  type: "tool_call_update",
  toolCallId: "b64-call",
  status: "completed",
  rawOutput: { output_for_prompt: "ok" },
});

const boundaries = [
  "same-stream",
  "tool_call",
  "tool_result",
  "thinking-to-text",
  "text-to-thinking",
  "text-tool_call",
  "text-tool_result",
] as const;
type Boundary = (typeof boundaries)[number];

function encode(value: string | Buffer, urlSafe = false, padded = true): string {
  const buf = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  let out = buf.toString("base64");
  if (urlSafe) out = out.replace(/\+/g, "-").replace(/\//g, "_");
  return padded ? out : out.replace(/=+$/, "");
}

function linesFor(chunks: string[], boundary: Boundary): string[] {
  let stream: Stream =
    boundary === "text-to-thinking" || boundary === "text-tool_call" || boundary === "text-tool_result"
      ? "text"
      : "thought";
  const lines: string[] = [];
  chunks.filter((c) => c.length > 0).forEach((data, i) => {
    if (i > 0) {
      if (boundary === "tool_call" || boundary === "text-tool_call") lines.push(toolCall);
      if (boundary === "tool_result" || boundary === "text-tool_result") lines.push(toolResult);
      if (boundary === "thinking-to-text" || boundary === "text-to-thinking") {
        stream = stream === "thought" ? "text" : "thought";
      }
    }
    lines.push(JSON.stringify({ type: stream, data }));
  });
  return lines;
}

function chunk(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function streamText(entries: Entry[]): string {
  return entries
    .filter((e) => e.kind === "thinking" || e.kind === "assistant")
    .map((e) => (typeof e.text === "string" ? e.text : ""))
    .join("");
}

function eventText(entries: Entry[]): string {
  return entries
    .filter((e) => e.kind !== "thinking" && e.kind !== "assistant")
    .map((e) => [e.text, e.content, e.name].filter((v): v is string => typeof v === "string").join("\n"))
    .join("\n");
}

// Every six-character substring of the encodings of the secret at byte offsets
// 0, 1 and 2. Several filler bytes cover the characters shared at either edge.
function forbiddenFragments(secret: string): Set<string> {
  const out = new Set<string>();
  const add = (encoded: string) => {
    for (let i = 0; i + 6 <= encoded.length; i++) {
      const part = encoded.slice(i, i + 6);
      if (!part.includes("=")) out.add(part);
    }
  };
  for (let offset = 0; offset < 3; offset++) {
    for (const filler of [0x00, 0x20, 0xff]) {
      const prefix = Buffer.alloc(offset, filler);
      for (const suffix of [Buffer.alloc(0), Buffer.from([filler]), Buffer.from([filler, filler])]) {
        const buf = Buffer.concat([prefix, Buffer.from(secret, "utf8"), suffix]);
        add(encode(buf, false, false));
        add(encode(buf, true, false));
      }
    }
  }
  return out;
}

function fragmentOf(output: string, forbidden: Set<string>): string | null {
  for (let i = 0; i + 6 <= output.length; i++) {
    const part = output.slice(i, i + 6);
    if (forbidden.has(part)) return part;
  }
  return null;
}

function drive(lines: string[], forbidden: Set<string>, label: string): string {
  const parser = createGrokStdoutParser();
  const entries: Entry[] = [];
  let checked = 0;
  const check = () => {
    const text = streamText(entries);
    // Recheck the last few characters because a fragment can span emissions.
    const fresh = text.slice(Math.max(0, checked - 5));
    const leaked = fragmentOf(fresh, forbidden) ?? fragmentOf(eventText(entries), forbidden);
    if (leaked !== null) {
      throw new Error(label + ": leaked encoded fragment " + JSON.stringify(leaked) + " in " + JSON.stringify(text));
    }
    checked = text.length;
  };
  for (const line of [...lines, endLine]) {
    entries.push(...(parser.parseLine(line, ts) as Entry[]));
    check();
  }
  return streamText(entries);
}

const body = ["Qz9vLm2p", "Xr7sTn4w"].join("");
const pemBody = ["TUlJRXZRS0NBQXlR", "Qz9vLm2pXr7sTn4w"].join("");
const pem = ["-----BEGIN PRIVATE KEY-----", pemBody, "-----END PRIVATE KEY-----"].join("\n");

type SecretCase = { label: string; secret: string; payload: string };
const secrets: SecretCase[] = [
  { label: "xai-", secret: "xai-" + body, payload: "xai-" + body },
  { label: "sk-", secret: "sk-" + body, payload: "sk-" + body },
  { label: "AKIA", secret: "AKIA" + "QZ9VLM2PXR7STN4W", payload: "AKIA" + "QZ9VLM2PXR7STN4W" },
  {
    label: "JWT",
    secret: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJjYW5hcnkifQ", body].join("."),
    payload: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJjYW5hcnkifQ", body].join("."),
  },
  { label: "ghp_", secret: "ghp_" + body, payload: "ghp_" + body },
  { label: "labelled NAME=value", secret: body, payload: "STRIPE_KEY=" + body },
  { label: "PEM body line", secret: pemBody, payload: pem },
];

// Add decoded context so each payload has actual padding when requested and,
// for url-safe cases, contains characters that differ between the alphabets.
function variant(payload: string, urlSafe: boolean, padded: boolean): string {
  let value = urlSafe ? "~~~???> " + payload : payload;
  while (padded && Buffer.byteLength(value) % 3 === 0) value += ".";
  return encode(value, urlSafe, padded);
}

describe("Gilfoyle review 6588238941 base64 repro", () => {
  const secret = ["sk-", "Vv7kQm2pLx9w"].join("");
  const encoded = encode(secret);
  const full = "Before blob " + encoded + " done";
  const forbidden = forbiddenFragments(secret);

  it("uses the reported encoding", () => {
    expect(secret).toBe(["sk-", "Vv7kQm2pLx9w"].join(""));
    expect(encoded.startsWith("c2stVnY3a1FtMnB")).toBe(true);
  });

  for (const boundary of boundaries) {
    it.each([1, 3])("holds the repro in %i-character chunks across " + boundary, (size) => {
      const out = drive(linesFor(chunk(full, size), boundary), forbidden, boundary + " size=" + size);
      expect(out).toBe("Before blob [REDACTED] done");
    });

    it("holds the repro at every two-way split across " + boundary, () => {
      for (let at = 1; at < full.length; at++) {
        const out = drive(
          linesFor([full.slice(0, at), full.slice(at)], boundary),
          forbidden,
          boundary + " split=" + at,
        );
        expect(out).toBe("Before blob [REDACTED] done");
      }
    });
  }
});

type MatrixCase = SecretCase & { urlSafe: boolean; padded: boolean };
const matrix: MatrixCase[] = secrets.flatMap((s) =>
  [false, true].flatMap((urlSafe) => [false, true].map((padded) => ({ ...s, urlSafe, padded }))),
);

describe("base64-wrapped secret types", () => {
  for (const c of matrix) {
    const name = c.label + " " + (c.urlSafe ? "url-safe" : "standard") + (c.padded ? " padded" : " unpadded");
    it("redacts " + name, () => {
      const forbidden = forbiddenFragments(c.secret);
      for (const boundary of boundaries) {
        const encoded = variant(c.payload, c.urlSafe, c.padded);
        expect(encoded.endsWith("=")).toBe(c.padded);
        if (c.urlSafe) {
          expect(encoded).toMatch(/[-_]/);
          expect(encoded).not.toMatch(/[+/]/);
        }
        const full = "Before blob " + encoded + " done";
        const plans = [chunk(full, 1), chunk(full, 3), [full]];
        // Also flush an unterminated final blob at the end of the run.
        for (const plan of plans) {
          expect(drive(linesFor(plan, boundary), forbidden, name + " " + boundary)).toBe(
            "Before blob [REDACTED] done",
          );
        }
        expect(
          drive(linesFor(chunk("Before blob " + encoded, 3), boundary), forbidden, name + " final flush"),
        ).toBe("Before blob [REDACTED]");
      }

      // The secret starts at each of the three byte alignments inside the payload.
      for (let offset = 0; offset < 3; offset++) {
        const value = " ".repeat(offset) + c.payload;
        const encoded = encode(value, c.urlSafe, c.padded);
        expect(
          drive(
            linesFor(chunk("Before blob " + encoded + ", done", 3), "tool_call"),
            forbidden,
            name + " alignment=" + offset,
          ),
        ).toBe("Before blob [REDACTED], done");
      }
    });
  }
});

describe("plain prose and completed base64 runs", () => {
  it.each([
    "hello world",
    "The quick brown fox jumps over the lazy dog.",
    "ordinary-hyphenated and snake_case words",
    "path /usr/local/share and a+b=c",
    "encoded " + encode("hello world, this is ordinary text") + " passes",
    "url " + encode("hello world ???>>> ordinary text", true, false) + " passes",
  ])("passes through %s once complete", (text) => {
    const parser = createGrokStdoutParser();
    const entries: Entry[] = [];
    for (const data of chunk(text, 1)) {
      entries.push(...(parser.parseLine(JSON.stringify({ type: "text", data }), ts) as Entry[]));
    }
    const last = text.lastIndexOf(" ");
    // A completed word is released when its following space arrives.
    expect(streamText(entries).startsWith(text.slice(0, last + 1))).toBe(true);
    entries.push(...(parser.parseLine(endLine, ts) as Entry[]));
    expect(streamText(entries)).toBe(text);
  });

  it("releases hello world without waiting for the end once a space follows", () => {
    const parser = createGrokStdoutParser();
    const entries: Entry[] = [];
    for (const data of ["h", "el", "lo ", "wor", "ld ", ""]) {
      entries.push(...(parser.parseLine(JSON.stringify({ type: "text", data }), ts) as Entry[]));
    }
    expect(streamText(entries)).toBe("hello world ");
  });

  it("redacts an oversized encoded run until its delimiter", () => {
    const secret = "sk-" + body;
    const encoded = encode(secret + " " + "z".repeat(600), true, false);
    const forbidden = forbiddenFragments(secret);
    const out = drive(
      linesFor(["Before blob ", ...chunk(encoded, 3), ", done"], "tool_call"),
      forbidden,
      "oversized",
    );
    expect(out.startsWith("Before blob [REDACTED]")).toBe(true);
    expect(out.endsWith("done")).toBe(true);
  });

  it("classifies a completed run longer than the cap that arrives in one chunk", () => {
    const secret = "sk-" + body;
    const encoded = encode(secret + " " + "z".repeat(600));
    const out = drive(
      linesFor(["Before blob " + encoded + " done"], "same-stream"),
      forbiddenFragments(secret),
      "single chunk",
    );
    expect(out).toBe("Before blob [REDACTED] done");
  });
});

describe("seeded base64 fuzzing", () => {
  it("redacts base64-wrapped secrets across 2,000 randomized streams", () => {
    const seed = 65882389;
    let state = seed >>> 0;
    const rand = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const random = (len: number, pool = alpha) =>
      Array.from({ length: len }, () => pick([...pool])).join("");

    for (let iter = 0; iter < 2000; iter++) {
      const v = "Z9" + random(12 + Math.floor(rand() * 8));
      const type = iter % 7;
      let payload: string;
      let secret: string;
      switch (type) {
        case 0: secret = payload = "xai-" + v; break;
        case 1: secret = payload = "sk-" + v; break;
        case 2: secret = payload = "AKIA" + random(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"); break;
        case 3:
          secret = payload = ["eyJ" + random(12), "eyJ" + random(12), v].join(".");
          break;
        case 4: secret = payload = "ghp_" + v; break;
        case 5: secret = v; payload = "STRIPE_KEY=" + v; break;
        default:
          secret = random(24);
          payload = ["-----BEGIN PRIVATE KEY-----", secret, "-----END PRIVATE KEY-----"].join("\n");
      }
      const offset = Math.floor(rand() * 3);
      const prefix = ["", " ", "  "][offset]!;
      const suffix = pick(["", " ", " ~~~", " ???>>", " ~?>~", "."]);
      const urlSafe = rand() < 0.5;
      const padded = rand() < 0.5;
      const encoded = encode(prefix + payload + suffix, urlSafe, padded);
      const before = pick(["Before blob ", "Before blob (", "Before blob: "]);
      const after = pick([" done", ", done", ") done", "\ndone", ""]);
      const full = before + encoded + after;
      const cuts = new Set<number>();
      const count = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < count; i++) cuts.add(1 + Math.floor(rand() * (full.length - 1)));
      const points = [0, ...[...cuts].sort((a, b) => a - b), full.length];
      const chunks: string[] = [];
      for (let i = 0; i + 1 < points.length; i++) chunks.push(full.slice(points[i], points[i + 1]));
      const boundary = pick(boundaries);
      const label = "seed=" + seed + " iteration=" + iter;
      try {
        const out = drive(linesFor(chunks, boundary), forbiddenFragments(secret), label);
        const expected = before + "[REDACTED]" + after;
        if (out !== expected) throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(out));
      } catch (error) {
        console.error("base64 fuzz failure seed=" + seed + " iteration=" + iter);
        throw error;
      }
    }
  }, 120_000);
});
