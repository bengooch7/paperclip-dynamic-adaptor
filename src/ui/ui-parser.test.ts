import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createGrokStdoutParser } from "./parse-stdout.js";
import * as fx from "./__fixtures__/isabelle-forge-1154.js";

// Tests-first for the ./ui-parser fix. Red until the build PR lands:
//  - package.json has no "./ui-parser" export and no committed bundle
//  - parse-stdout maps tool_call / tool_call_update to kind "system"
//  - nothing scrubs secrets before rendering

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ts = "2027-01-01T17:54:27.184Z";

type Entry = Record<string, unknown> & { kind: string };

function parseAll(lines: string[]): Entry[] {
  const parser = createGrokStdoutParser();
  return lines.flatMap((line) => parser.parseLine(line, ts) as Entry[]);
}

function readPackageJson(): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
}

function uiParserTarget(): string | null {
  const exp = readPackageJson().exports?.["./ui-parser"];
  if (!exp) return null;
  return typeof exp === "string" ? exp : (exp.import ?? exp.default ?? null);
}

// Mirrors Paperclip's sandboxed worker init (server ui-dist issue-detail bundle,
// initSandboxedWorker): the source is evaluated as a function body with CJS
// shims, so a literal "export" statement is a syntax error there.
function loadLikePaperclipSandbox(source: string): Record<string, unknown> {
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj as unknown };
  const factory = new Function(
    "exports",
    "module",
    "self",
    "globalThis",
    '"use strict";\n{\n' + source + "\n}",
  );
  factory(exportsObj, moduleObj, undefined, undefined);
  const m = moduleObj.exports;
  return m && typeof m === "object" && Object.keys(m).length > 0
    ? (m as Record<string, unknown>)
    : exportsObj;
}

function sandboxParse(source: string): (line: string, ts: string) => Entry[] {
  const mod = loadLikePaperclipSandbox(source);
  if (typeof mod.parseStdoutLine === "function") {
    return mod.parseStdoutLine as (line: string, ts: string) => Entry[];
  }
  if (typeof mod.createStdoutParser === "function") {
    const p = (mod.createStdoutParser as () => { parseLine(l: string, t: string): Entry[] })();
    return (line, t) => p.parseLine(line, t);
  }
  throw new Error("ui-parser exports no parseStdoutLine or createStdoutParser");
}

describe("reasoning and text mapping (already works, guards against regression)", () => {
  it("maps thought chunks to thinking parts", () => {
    const out = parseAll(fx.thoughtChunks);
    expect(out.length).toBe(fx.thoughtChunks.length);
    for (const e of out) expect(e.kind).toBe("thinking");
    expect(out.map((e) => e.text).join("")).toBe("Let me start by reading the compliance handbook");
  });

  it("passes assistant text through as assistant parts", () => {
    const out = parseAll(fx.textChunks);
    expect(out.map((e) => e.kind)).toEqual(["assistant", "assistant", "assistant"]);
    expect(out.map((e) => e.text).join("")).toBe("Title saved.");
  });
});

describe("tool_call and tool_call_update mapping", () => {
  it("maps a real tool_call to a tool_call part with toolUseId, name and input", () => {
    const out = parseAll([fx.readFileToolCall]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: "tool_call",
      ts,
      toolUseId: fx.readFileToolCallId,
      name: "read_file",
      input: { target_file: "/home/agent/COMPLIANCE_HANDBOOK.md" },
    });
  });

  it("maps a real shell tool_call, keeping its rawInput as input", () => {
    const out = parseAll([fx.shellToolCall]);
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe("tool_call");
    expect(out[0].toolUseId).toBe(fx.shellToolCallId);
    expect(out[0].name).toBe("run_terminal_command");
    expect(out[0].input).toMatchObject({ command: 'paperclip-board mine 2>&1; echo "EXIT:$?"' });
  });

  it("maps a completed tool_call_update to a tool_result linked by toolUseId", () => {
    const out = parseAll([fx.shellToolCall, fx.shellToolCallUpdateCompleted]);
    const results = out.filter((e) => e.kind === "tool_result");
    expect(results).toHaveLength(1);
    expect(results[0].toolUseId).toBe(fx.shellToolCallId);
    expect(typeof results[0].content).toBe("string");
    expect(results[0].content).toContain("GOO-EXAMPLE");
    expect(results[0].isError).toBe(false);
  });

  it("maps a completed tool_call_update whose output is an API error body", () => {
    const out = parseAll([fx.apiToolCall, fx.apiToolCallUpdateCompleted]);
    const results = out.filter((e) => e.kind === "tool_result");
    expect(results).toHaveLength(1);
    expect(results[0].toolUseId).toBe(fx.apiToolCallId);
    expect(results[0].content).toContain("API route not found");
    expect(typeof results[0].isError).toBe("boolean");
  });

  it("never renders tool_call or tool_call_update as a system 'event:' line", () => {
    const out = parseAll([
      fx.readFileToolCall,
      fx.readFileToolCallUpdatePending,
      fx.shellToolCall,
      fx.shellToolCallUpdateInProgress,
      fx.shellToolCallUpdateCompleted,
    ]);
    const systemEvents = out.filter(
      (e) => e.kind === "system" && /^event: tool_call/.test(String(e.text)),
    );
    expect(systemEvents).toEqual([]);
  });

  it("keeps a plain non-JSON system line as stdout text", () => {
    const out = parseAll([fx.systemLine]);
    expect(out).toEqual([{ kind: "stdout", ts, text: fx.systemLine }]);
  });
});

describe("redaction happens before mapping", () => {
  // Canaries are assembled at runtime so no secret-shaped literal is committed.
  const skKey = ["sk", "live", "canary", "0123456789abcdef", "NOTREAL"].join("-");
  const envToken = ["FOO", "TOKEN"].join("_") + "=" + ["canary", "env", "value", "98765"].join("");
  const bearer = ["Bearer", ["canary", "bearer", "token", "abcdef123456"].join("")].join(" ");
  const ghToken = ["ghp", "canarycanarycanarycanarycanary0123"].join("_");

  function rendered(lines: string[]): string {
    return JSON.stringify(parseAll(lines));
  }

  it("scrubs an sk- style key from thoughts and assistant text", () => {
    const out = rendered([
      JSON.stringify({ type: "thought", data: "the key is " + skKey }),
      JSON.stringify({ type: "text", data: "using " + skKey }),
    ]);
    expect(out).not.toContain(skKey);
  });

  it("scrubs token env assignments, bearer headers and gh tokens from tool input", () => {
    const line = JSON.stringify({
      type: "tool_call",
      toolCallId: "canary-call-1",
      title: "run_terminal_command",
      kind: "execute",
      status: "pending",
      toolName: "run_terminal_command",
      rawInput: {
        command: envToken + " curl -H 'Authorization: " + bearer + "' https://example.invalid ; echo " + ghToken,
      },
      content: [],
      locations: [],
    });
    const entries = parseAll([line]);
    // Guard: the secret must actually reach a rendered tool_call part, otherwise
    // "absent" would pass only because the event was dropped to a system line.
    expect(entries.map((e) => e.kind)).toContain("tool_call");
    const out = JSON.stringify(entries);
    expect(out).not.toContain(envToken.split("=")[1]);
    expect(out).not.toContain(bearer.split(" ")[1]);
    expect(out).not.toContain(ghToken);
  });

  it("scrubs secrets from tool output in a completed tool_call_update", () => {
    const line = JSON.stringify({
      type: "tool_call_update",
      toolCallId: "canary-call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: skKey + "\n" + envToken + "\nAuthorization: " + bearer } }],
      rawOutput: { type: "Bash", output_for_prompt: ghToken, exit_code: 0 },
      locations: [],
    });
    const entries = parseAll([JSON.stringify({
      type: "tool_call",
      toolCallId: "canary-call-1",
      toolName: "run_terminal_command",
      title: "run_terminal_command",
      rawInput: { command: "env" },
    }), line]);
    expect(entries.map((e) => e.kind)).toContain("tool_result");
    const out = JSON.stringify(entries);
    expect(out).not.toContain(skKey);
    expect(out).not.toContain(envToken.split("=")[1]);
    expect(out).not.toContain(bearer.split(" ")[1]);
    expect(out).not.toContain(ghToken);
  });
});

describe("./ui-parser export", () => {
  it("package.json exports ./ui-parser", () => {
    expect(uiParserTarget(), 'package.json exports["./ui-parser"] is missing').toBeTruthy();
  });

  it("the exported file exists inside the package", () => {
    const target = uiParserTarget();
    expect(target, 'package.json exports["./ui-parser"] is missing').toBeTruthy();
    const resolved = path.resolve(repoRoot, target!);
    expect(resolved.startsWith(repoRoot + path.sep)).toBe(true);
    expect(fs.existsSync(resolved), target + " does not exist").toBe(true);
  });

  it("is importable as ESM and has no external imports", async () => {
    const target = uiParserTarget();
    expect(target, 'package.json exports["./ui-parser"] is missing').toBeTruthy();
    const resolved = path.resolve(repoRoot, target!);
    expect(fs.existsSync(resolved), target + " does not exist").toBe(true);
    const source = fs.readFileSync(resolved, "utf8");
    const external = [
      ...source.matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm),
      ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
      ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1]);
    expect(external, "ui-parser bundle must be self-contained").toEqual([]);
    await expect(import(pathToFileURL(resolved).href)).resolves.toBeTruthy();
  });

  it("loads in Paperclip's sandboxed worker and parses thoughts and tool calls", () => {
    const target = uiParserTarget();
    expect(target, 'package.json exports["./ui-parser"] is missing').toBeTruthy();
    const resolved = path.resolve(repoRoot, target!);
    expect(fs.existsSync(resolved), target + " does not exist").toBe(true);
    const parse = sandboxParse(fs.readFileSync(resolved, "utf8"));
    expect(parse(fx.thoughtChunks[0], ts)[0]?.kind).toBe("thinking");
    const call = parse(fx.readFileToolCall, ts);
    expect(call[0]).toMatchObject({ kind: "tool_call", toolUseId: fx.readFileToolCallId, name: "read_file" });
    const result = parse(fx.shellToolCallUpdateCompleted, ts).filter((e) => e.kind === "tool_result");
    expect(result[0]?.toolUseId).toBe(fx.shellToolCallId);
  });
});

describe("ui-parser build is reproducible", () => {
  it("declares build:ui-parser and rebuilds the committed bundle byte-for-byte", () => {
    const pkg = readPackageJson();
    expect(pkg.scripts?.["build:ui-parser"], "package.json has no build:ui-parser script").toBeTruthy();
    const target = uiParserTarget();
    expect(target, 'package.json exports["./ui-parser"] is missing').toBeTruthy();
    const resolved = path.resolve(repoRoot, target!);
    expect(fs.existsSync(resolved), target + " is not committed").toBe(true);
    const before = fs.readFileSync(resolved);
    const run = spawnSync("npm", ["run", "build:ui-parser"], { cwd: repoRoot, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const after = fs.readFileSync(resolved);
    expect(after.equals(before), "rebuilt ui-parser bundle differs from the committed one").toBe(true);
  });
});

