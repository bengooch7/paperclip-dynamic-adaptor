/**
 * Grok wrapper instruction staging, ported from
 * /home/agent/.paperclip/scripts-current/grok-local-wrapper-instructions.mjs.
 *
 * The grok_local adapter stages a Paperclip-managed instructions bundle into
 * `$GROK_HOME/paperclip-wrapper-instructions/<agentId>/AGENTS.md`, points
 * `paths.extra_rule_dirs` at that directory, and refreshes the copy before
 * each run so Grok loads the current bytes. grok_dynamic must do the same for
 * every agent that runs through it.
 */
import * as fs from "node:fs";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { grokHomeHasUsableAuth, resolveManagedGrokHomeDir } from "./grok-home.js";

export const STAGED_ROOT_DIRNAME = "paperclip-wrapper-instructions";
export const STAGED_BUNDLE_FILENAME = "AGENTS.md";
export const STAGED_REFS_DIRNAME = "paperclip-wrapper-refs";
export const CONFIG_BACKUP_SUFFIX = ".paperclip-wrapper-orig";
export const LOCK_FILENAME = "config.toml.paperclip-wrapper.lock";

/**
 * Reference files outside `extra_rule_dirs` that hold long non-core sections of
 * the staged AGENTS.md. Only used by the grok_local wrapper config; the dynamic
 * adapter never enables externalization.
 */
export function externalizeLongSections(
  markdownText: string | Buffer,
  refsDir: string,
  options: { enabled?: boolean; maxInlineBytes?: number; minSectionChars?: number } = {},
): { text: string; bytes: Buffer; rawBytes: number; stagedBytes: number; refs: Array<{ filePath: string; content: string }>; externalizedBytes: number } | null {
  const text = typeof markdownText === "string" ? markdownText : String(markdownText ?? "");
  const rawBytes = Buffer.byteLength(text, "utf8");
  if (options.enabled !== true || rawBytes <= (typeof options.maxInlineBytes === "number" && options.maxInlineBytes > 0 ? options.maxInlineBytes : 6000)) {
    return { text, bytes: Buffer.from(text, "utf8"), rawBytes, stagedBytes: rawBytes, refs: [], externalizedBytes: 0 };
  }
  // Long-section externalization is opt-in and only used by the grok_local wrapper
  // config; the dynamic adapter never enables it, so return null here to avoid
  // touching the shared refs directory.
  return null;
}

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UNEXPANDED_RE = /[$`~]/;

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function agentLabel(agent: { name?: string; urlKey?: string; id?: string } = {}): string {
  const name = asString(agent.name) || asString(agent.urlKey) || "unnamed";
  const id = asString(agent.id) || "no-id";
  return `${name} (${id})`;
}

function refuse(label: string, message: string): Error {
  return new Error(`grok-local-wrapper: agent ${label}: ${message}`);
}

function inspectRefuse(label: string, message: string): Error {
  return refuse(label, `${message}. Grok wrapper override pause hint: Pause the override with PATCH /api/adapters/grok_local/override {"paused":true} to use the built-in for new runs.`);
}

/** Config env values are strings or `{ type: "plain", value }` bindings. */
function envValue(envConfig: unknown, key: string): string {
  const raw = envConfig && typeof envConfig === "object" ? (envConfig as Record<string, unknown>)[key] : undefined;
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const obj = raw as { type?: unknown; value?: unknown };
    if (obj.type === undefined || obj.type === "plain") {
      return asString(obj.value);
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// GROK_HOME resolution

function unquoteShellValue(raw: string): { ok: true; text: string; expand: boolean } | { ok: false } {
  const value = raw.trim();
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    if (end < 0) return { ok: false };
    return { ok: true, text: value.slice(1, end), expand: false };
  }
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    if (end < 0) return { ok: false };
    return { ok: true, text: value.slice(1, end), expand: true };
  }
  return { ok: true, text: value.replace(/\s+#.*$/, "").trim(), expand: true };
}

function expandShellVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
    const name = braced ?? bare;
    return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : match;
  });
}

/**
 * Read the GROK_HOME a command script exports, without running it.
 */
export function grokHomeFromCommandScript(command: string, label = "unknown"): string | null {
  const file = asString(command);
  if (!file || !path.isAbsolute(file)) return null;
  let text: string;
  try {
    if (!fs.statSync(file).isFile()) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const vars: Record<string, string> = {};
  let home: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^\s+(?:export\s+)?GROK_HOME\s*=/.test(line)) {
      throw refuse(label, `${file} assigns GROK_HOME inside a block; export one literal absolute path at top level`);
    }
    const plainAssign = /^(?:export\s+)?GROK_HOME\s*=/.test(line);
    const sneakyAssign =
      /(?:^|[\s;|&])(?:export\s+)?GROK_HOME\s*=/.test(line) ||
      /(?:^|[\s;|&])(?:env|exec\s+env)\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*GROK_HOME\s*=/.test(line);
    if (sneakyAssign && !plainAssign) {
      throw refuse(label, `${file} assigns GROK_HOME in a way that is not a plain top-level assignment; export one literal absolute path at top level`);
    }
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match?.[1] || match[2] === undefined) continue;
    const name = match[1];
    const raw = match[2];
    const parsed = unquoteShellValue(raw);
    let value = parsed.ok ? parsed.text : raw;
    if (parsed.ok && parsed.expand) value = expandShellVars(value, vars);
    if (!UNEXPANDED_RE.test(value)) vars[name] = value;
    if (name === "GROK_HOME") home = value;
  }
  if (home === null) return null;
  return assertLiteralHome(home, label, `${file} export`);
}

function assertLiteralHome(value: string, label: string, source: string): string {
  const home = asString(value);
  if (!home || UNEXPANDED_RE.test(home) || !path.isAbsolute(home)) {
    throw refuse(
      label,
      `GROK_HOME from ${source} is ${JSON.stringify(home)}, not a literal absolute path; set config.env.GROK_HOME or export a literal absolute path in the command script`,
    );
  }
  return path.resolve(home);
}

/**
 * Resolve the GROK_HOME Grok will run with, in the builtin's order: the command
 * script's own export wins (it runs last); otherwise a managed AI connection
 * uses config.env, a subscription run pins the company-scoped managed home when
 * it has usable auth, else config.env, else the server's GROK_HOME.
 */
export async function resolveEffectiveGrokHome(
  ctx: AdapterExecutionContext,
  { env = process.env, builtins = {} }: { env?: NodeJS.ProcessEnv; builtins?: Record<string, unknown> } = {},
): Promise<{ grokHome: string; source: string }> {
  const config = (ctx.config ?? {}) as Record<string, unknown>;
  const label = agentLabel(ctx.agent);
  const fromScript = grokHomeFromCommandScript(asString(config.command));
  if (fromScript) return { grokHome: fromScript, source: "command-script" };

  const envConfig = config.env && typeof config.env === "object" ? (config.env as Record<string, unknown>) : {};
  const configHome = envValue(envConfig, "GROK_HOME");
  if (config.managedAiConnection) {
    if (configHome) return { grokHome: assertLiteralHome(configHome, label, "config.env"), source: "config.env" };
  } else {
    const xaiKey = envValue(envConfig, "XAI_API_KEY") || asString((env as Record<string, string>).XAI_API_KEY);
    const companyId = asString(ctx.agent?.companyId);
    if (!xaiKey && companyId && typeof builtins.resolveManagedGrokHomeDir === "function") {
      const managed = builtins.resolveManagedGrokHomeDir(env, companyId);
      if (managed && typeof builtins.grokHomeHasUsableAuth === "function" && await builtins.grokHomeHasUsableAuth(managed)) {
        return { grokHome: assertLiteralHome(managed, label, "company-managed"), source: "company-managed" };
      }
    }
    if (configHome) return { grokHome: assertLiteralHome(configHome, label, "config.env"), source: "config.env" };
  }
  const serverHome = asString((env as Record<string, string>).GROK_HOME);
  if (serverHome) return { grokHome: assertLiteralHome(serverHome, label, "server-env"), source: "server-env" };
  throw refuse(label, "GROK_HOME could not be resolved; set config.env.GROK_HOME or export a literal absolute path in the command script");
}

// ---------------------------------------------------------------------------
// Bundle

/** True when `realPath` has path segments `.../agents/<agentId>/instructions/<file...>`. */
function isOwnedBundleSuffix(parts: string[], i: number, agentId: string): boolean {
  // .../agents/<agentId>/instructions/<file...>
  if (parts[i] === "agents" && parts[i + 1] === agentId && parts[i + 2] === "instructions" && parts[i + 3]) {
    return true;
  }
  // 1202 materializes the bundle at
  // .../agents/<agentId>/file-sync/runs/<runId>/live/<file...>
  if (
    parts[i] === "agents"
    && parts[i + 1] === agentId
    && parts[i + 2] === "file-sync"
    && parts[i + 3] === "runs"
    && parts[i + 4]
    && parts[i + 5] === "live"
    && parts[i + 6]
  ) {
    return true;
  }
  return false;
}

function bundleIsUnderAgentInstructions(realPath: string, agentId: string, companyId: string | null = null): boolean {
  const parts = realPath.split(path.sep);
  if (companyId) {
    for (let i = 0; i + 3 < parts.length; i += 1) {
      if (parts[i] === "companies" && parts[i + 1] === companyId && isOwnedBundleSuffix(parts, i + 2, agentId)) {
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i + 3 < parts.length; i += 1) {
    if (isOwnedBundleSuffix(parts, i, agentId)) return true;
  }
  return false;
}

/** The bundle must be a non-empty file under `agents/<agentId>/instructions/` (and, when known, `companies/<companyId>/...`), symlinks resolved. */
export function readOwnedBundle(bundlePath: string, agentId: string, label: string, companyId: string | null = null) {
  let realPath: string;
  try {
    realPath = fs.realpathSync(bundlePath);
  } catch {
    throw refuse(label, `instructions bundle is configured but missing: ${bundlePath}`);
  }
  if (!bundleIsUnderAgentInstructions(realPath, agentId, companyId)) {
    const owned = companyId
      ? `companies/${companyId}/agents/${agentId}/instructions/ (or file-sync/runs/<runId>/live/)`
      : `agents/${agentId}/instructions/ (or file-sync/runs/<runId>/live/)`;
    throw refuse(label, `instructions bundle ${bundlePath} resolves to ${realPath}, which is not under ${owned}`);
  }
  try {
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      throw refuse(label, `instructions bundle ${bundlePath} resolves to ${realPath}, which is not a file`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw refuse(label, `instructions bundle ${bundlePath} resolves to ${realPath}, which is not a file`);
    }
    throw error;
  }
  const bytes = fs.readFileSync(realPath);
  if (bytes.toString("utf8").trim().length === 0) {
    throw refuse(label, `instructions bundle ${bundlePath} is empty`);
  }
  return { realPath, dir: path.dirname(realPath), bytes };
}

// ---------------------------------------------------------------------------
// config.toml: find and append to paths.extra_rule_dirs

function skipBasicString(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === '"') return j + 1;
    else if (text[j] === "\n") break;
  }
  throw new Error("unterminated string");
}

function skipLiteralString(text: string, i: number): number {
  const end = text.indexOf("'", i + 1);
  if (end < 0 || text.slice(i + 1, end).includes("\n")) throw new Error("unterminated string");
  return end + 1;
}

function skipMultiline(text: string, i: number, quote: string): number {
  const end = text.indexOf(quote, i + 3);
  if (end < 0) throw new Error("unterminated multi-line string");
  let k = end + 3;
  while (text[k] === quote[0]) k += 1;
  return k;
}

/** Index just past the value that starts at `i` (skips nested arrays, inline tables and strings). */
function skipValue(text: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (text.startsWith('"""', j)) { j = skipMultiline(text, j, '"""',); continue; }
    if (text.startsWith("'''", j)) { j = skipMultiline(text, j, "'''"); continue; }
    if (c === '"') { j = skipBasicString(text, j); continue; }
    if (c === "'") { j = skipLiteralString(text, j); continue; }
    if (c === "#") { while (j < text.length && text[j] !== "\n") j += 1; continue; }
    if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") depth -= 1;
    else if (c === "\n" && depth === 0) return j;
    j += 1;
  }
  return j;
}

/** Parse a single-level array of strings starting at text[i] === "[". */
function parseStringArray(text: string, i: number): { items: string[]; open: number; close: number; lastItemEnd: number | null } {
  const items: string[] = [];
  let lastItemEnd: number | null = null;
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "]") return { items, open: i, close: j, lastItemEnd };
    if (/\s|,/.test(c)) { j += 1; continue; }
    if (c === "#") { while (j < text.length && text[j] !== "\n") j += 1; continue; }
    if (text.startsWith('"""', j) || text.startsWith("'''", j)) throw new Error("multi-line strings in extra_rule_dirs are not supported");
    if (c === '"') {
      const end = skipBasicString(text, j);
      items.push(JSON.parse(text.slice(j, end)));
      lastItemEnd = end;
      j = end;
      continue;
    }
    if (c === "'") {
      const end = skipLiteralString(text, j);
      items.push(text.slice(j + 1, end - 1));
      lastItemEnd = end;
      j = end;
      continue;
    }
    throw new Error("unterminated extra_rule_dirs array");
  }
  throw new Error("unterminated extra_rule_dirs array");
}

/**
 * Locate paths.extra_rule_dirs. Returns one of
 *   { kind: "array", items, open, close, lastItemEnd }
 *   { kind: "table", insertAt }      [paths] exists without the key
 *   { kind: "dotted-root", insertAt } root has `paths.<x>` keys, no [paths]
 *   { kind: "absent" }
 * Throws on layouts it cannot edit safely.
 */
export function locateExtraRuleDirs(tomlText: string): { kind: "array"; items: string[]; open: number; close: number; lastItemEnd: number | null } | { kind: "table"; insertAt: number } | { kind: "dotted-root"; insertAt: number } | { kind: "absent" } {
  const text = typeof tomlText === "string" ? tomlText : "";
  let table = "";
  let pathsHeaderEnd: number | null = null;
  let rootHasDottedPaths = false;
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
    const c = text[i];
    if (c === "\n" || c === "\r") { i += 1; continue; }
    if (c === "#") { while (i < text.length && text[i] !== "\n") i += 1; continue; }
    if (c === "[") {
      const eol = text.indexOf("\n", i);
      const line = text.slice(i, eol < 0 ? text.length : eol);
      const m = line.match(/^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?\r?$/);
      if (!m) throw new Error(`unsupported table header: ${line.trim()}`);
      table = m[1].replace(/\s*\.\s*/g, ".").replace(/^"(.*)"$/, "$1");
      if (table === "paths" && !line.startsWith("[[")) pathsHeaderEnd = eol < 0 ? text.length : eol;
      i = eol < 0 ? text.length : eol + 1;
      continue;
    }
    const eq = text.indexOf("=", i);
    if (eq < 0) throw new Error("unparseable line");
    const key = text.slice(i, eq).trim().replace(/\s*\.\s*/g, ".");
    let v = eq + 1;
    while (text[v] === " " || text[v] === "\t") v += 1;
    const fullKey = table ? `${table}.${key}` : key;
    if (fullKey === "paths.extra_rule_dirs") {
      if (text[v] !== "[") throw new Error("extra_rule_dirs must be an array of strings");
      return { kind: "array", ...parseStringArray(text, v) };
    }
    if (!table && key.startsWith("paths.")) rootHasDottedPaths = true;
    i = skipValue(text, v);
  }
  if (pathsHeaderEnd !== null) return { kind: "table", insertAt: pathsHeaderEnd };
  if (rootHasDottedPaths) return { kind: "dotted-root", insertAt: 0 };
  return { kind: "absent" };
}

export function readExtraRuleDirs(tomlText: string): string[] {
  const loc = locateExtraRuleDirs(tomlText);
  return loc.kind === "array" ? loc.items : [];
}

/** Append one directory to paths.extra_rule_dirs, keeping every other byte. No-op when present. */
export function appendExtraRuleDir(tomlText: string, dir: string): string {
  const text = typeof tomlText === "string" ? tomlText : "";
  if (/[\u0000-\u001f"\\]/.test(dir)) throw new Error(`unsupported characters in directory ${JSON.stringify(dir)}`);
  const quoted = JSON.stringify(dir);
  const loc = locateExtraRuleDirs(text);
  if (loc.kind === "array") {
    if (loc.items.includes(dir)) return text;
    if (loc.lastItemEnd === null) return `${text.slice(0, loc.open + 1)}${quoted}${text.slice(loc.open + 1)}`;
    return `${text.slice(0, loc.lastItemEnd)}, ${quoted}${text.slice(loc.lastItemEnd)}`;
  }
  if (loc.kind === "table") {
    return `${text.slice(0, loc.insertAt)}\nextra_rule_dirs = [${quoted}]${text.slice(loc.insertAt)}`;
  }
  if (loc.kind === "dotted-root") {
    return `${text}${text.length === 0 ? "" : text.endsWith("\n") ? "\n" : "\n\n"}[paths]\nextra_rule_dirs = [${quoted}]\n`;
  }
  const sep = text.length === 0 ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${sep}[paths]\nextra_rule_dirs = [${quoted}]\n`;
}

// ---------------------------------------------------------------------------
// Filesystem helpers

function writeFileAtomic(target: string, data: string | Buffer, mode: number): void {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, data, { mode, flag: "wx" });
  try {
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Create `config.toml.paperclip-wrapper-orig` once, completely. Write a temp
 * file, fsync, then `linkSync` into place so a crash cannot leave a truncated
 * sidecar at the final path. If a sidecar already exists, keep it only when it
 * is a non-empty regular file; otherwise refuse (a truncated leftover is not a
 * byte-exact fallback).
 */
export function ensureConfigSidecar(configPath: string, originalText: string): string {
  const dest = `${configPath}${CONFIG_BACKUP_SUFFIX}`;
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing) {
    if (!existing.isFile() || existing.size === 0) {
      throw new Error(
        `grok-local-wrapper: sidecar ${dest} exists but is not a complete regular file; refusing to change config.toml`,
      );
    }
    return dest;
  }
  const data = Buffer.isBuffer(originalText) ? originalText : Buffer.from(String(originalText ?? ""), "utf8");
  const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  try {
    fs.linkSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const st = fs.lstatSync(dest);
      if (!st.isFile() || st.size === 0) {
        throw new Error(
          `grok-local-wrapper: sidecar ${dest} exists but is not a complete regular file; refusing to change config.toml`,
        );
      }
      return dest;
    }
    throw err;
  }
  fs.rmSync(tmp, { force: true });
  return dest;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** O_EXCL lock file with a stale-pid / age check. */
export async function withHomeLock<T>(grokHome: string, fn: () => Promise<T>, { timeoutMs = 10000, staleMs = 60000 }: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  const lockPath = path.join(grokHome, LOCK_FILENAME);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder: { pid: number; token: string; at: number } | null = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch {
        holder = null;
      }
      const stale = !holder || !pidAlive(holder.pid) || Date.now() - Number(holder.at || 0) > staleMs;
      if (stale) {
        const victim = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
        try {
          fs.renameSync(lockPath, victim);
        } catch (renameErr) {
          if ((renameErr as NodeJS.ErrnoException).code !== "ENOENT") throw renameErr;
          continue;
        }
        try {
          fs.unlinkSync(victim);
        } catch {
          // leftover stale file is harmless
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath} (held by pid ${holder?.pid})`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (holder.token === token) fs.rmSync(lockPath, { force: true });
    } catch {
      // lock already gone
    }
  }
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Agent id that owns a path, if it sits under `agents/<id>/instructions/`, the 1202 file-sync live suffix, or the staging root. */
function ownerOfPath(p: string, stagedRoot: string): string | null {
  const resolved = realpathOr(p);
  const parts = resolved.split(path.sep);
  for (let i = 0; i + 2 < parts.length; i += 1) {
    if (parts[i] === "agents" && parts[i + 1] && parts[i + 2] === "instructions") {
      return parts[i + 1];
    }
    if (
      i + 5 < parts.length
      && parts[i] === "agents"
      && parts[i + 1]
      && parts[i + 2] === "file-sync"
      && parts[i + 3] === "runs"
      && parts[i + 4]
      && parts[i + 5] === "live"
    ) {
      return parts[i + 1];
    }
  }
  const rel = path.relative(stagedRoot, resolved);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep)[0];
  return null;
}

/** True when `dir` is this agent's canonical `.../agents/<id>/instructions` directory (not a file-sync live copy). */
function isCanonicalAgentInstructionsDir(dir: string, agentId: string, companyId: string | null = null): boolean {
  const parts = realpathOr(dir).split(path.sep).filter(Boolean);
  for (let i = 0; i + 2 < parts.length; i += 1) {
    if (parts[i] !== "agents" || parts[i + 1] !== agentId || parts[i + 2] !== "instructions") continue;
    if (i + 3 !== parts.length) continue; // must be the instructions dir itself, not a file under it
    if (companyId && i >= 2 && parts[i - 2] === "companies" && parts[i - 1] !== companyId) return false;
    return true;
  }
  return false;
}

/** True when `dir` holds exactly one top-level entry named AGENTS.md (seam (a) native gate). */
function dirContainsOnlyAgentsMd(dir: string): boolean {
  try {
    const names = fs.readdirSync(dir);
    return names.length === 1 && names[0] === STAGED_BUNDLE_FILENAME;
  } catch {
    return false;
  }
}

/** Drop the given absolute paths from paths.extra_rule_dirs, keeping every other byte. */
function removeExtraRuleDirs(tomlText: string, dirsToRemove: string[]): string {
  if (!dirsToRemove.length) return tomlText;
  const loc = locateExtraRuleDirs(tomlText);
  if (loc.kind !== "array") return tomlText;
  const drop = new Set(dirsToRemove);
  const keep = loc.items.filter((d) => !drop.has(d));
  if (keep.length === loc.items.length) return tomlText;
  return `${tomlText.slice(0, loc.open)}[${keep.map((d) => JSON.stringify(d)).join(", ")}]${tomlText.slice(loc.close + 1)}`;
}

// ---------------------------------------------------------------------------
// Plan and apply

export interface StagingPlan {
  mode: "staged" | "native";
  destDir: string | null;
  stagedPath: string | null;
  expectedPath: string;
  writeConfig: boolean;
  removeDirs: string[];
  rawAgentsMdBytes: number;
  stagedAgentsMdBytes: number;
  externalizedRefs: number;
  externalizedBytes: number;
  refsDir: string | null;
  externalized: { bytes: Buffer; stagedBytes: number; refs: unknown[]; externalizedBytes: number } | null;
}

/**
 * Decide what a run needs without writing anything. Throws a refusal for a
 * shared home or foreign rules. Shared by the run path and the dry run.
 */
export function planStaging({
  agentId,
  label,
  bundle,
  grokHome,
  managedHome = null,
  configText = null,
  companyId = null,
  externalizeConfig = null,
}: {
  agentId: string;
  label: string;
  bundle: { realPath: string; dir: string; bytes: Buffer };
  grokHome: string;
  managedHome?: string | null;
  configText?: string | null;
  companyId?: string | null;
  externalizeConfig?: { enabled?: boolean } | null;
}): {
  mode: "staged" | "native";
  destDir: string | null;
  stagedPath: string | null;
  expectedPath: string;
  writeConfig: boolean;
  removeDirs: string[];
  rawAgentsMdBytes: number;
  stagedAgentsMdBytes: number;
  externalizedRefs: number;
  externalizedBytes: number;
  refsDir: string | null;
  externalized: { bytes: Buffer; stagedBytes: number; refs: unknown[]; externalizedBytes: number } | null;
} {
  if (!AGENT_ID_RE.test(agentId)) throw refuse(label, `agent id ${JSON.stringify(agentId)} is not usable as a directory name`);
  if (managedHome && realpathOr(managedHome) === realpathOr(grokHome)) {
    throw refuse(
      label,
      `GROK_HOME ${grokHome} is the company-scoped managed home; extra_rule_dirs there would load this agent's rules for every agent that uses it. Give this agent its own GROK_HOME`,
    );
  }
  const stagedRoot = path.join(grokHome, STAGED_ROOT_DIRNAME);
  const destDir = path.join(stagedRoot, agentId);
  if (path.relative(stagedRoot, destDir) !== agentId) throw refuse(label, "staging dir escapes the staging root");

  let claimed: string[] = [];
  try {
    claimed = fs.readdirSync(stagedRoot).filter((name) => !name.startsWith("."));
  } catch {
    // home has no staged dir yet; nothing claimed
  }
  const others = claimed.filter((name) => name !== agentId);
  if (others.length > 0) {
    throw refuse(label, `GROK_HOME ${grokHome} already stages instructions for ${others.join(", ")}; a GROK_HOME must serve one agent`);
  }

  const text = configText ?? "";
  let dirs: string[];
  try {
    dirs = readExtraRuleDirs(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw refuse(label, `cannot edit ${path.join(grokHome, "config.toml")}: ${message}`);
  }
  const foreign = dirs.filter((d) => {
    const owner = ownerOfPath(d, stagedRoot);
    return owner && owner !== agentId;
  });
  if (foreign.length > 0) {
    throw refuse(label, `${path.join(grokHome, "config.toml")} extra_rule_dirs lists another agent's instructions: ${foreign.join(", ")}`);
  }

  const refsDir = path.join(grokHome, STAGED_REFS_DIRNAME, agentId);
  const externalized = externalizeConfig?.enabled === true
    ? externalizeLongSections(bundle.bytes.toString("utf8"), refsDir, externalizeConfig)
    : null;
  const forceStagedForRefs = Boolean(externalized && (externalized.refs.length > 0 || externalized.externalizedBytes > 0));
  const removeDirs: string[] = [];
  const nativeDir = dirs.find((d) => isCanonicalAgentInstructionsDir(d, agentId, companyId));
  if (nativeDir) {
    const sourceFile = path.join(realpathOr(nativeDir), path.basename(bundle.realPath) || STAGED_BUNDLE_FILENAME);
    let sourceBytes: Buffer;
    try {
      sourceBytes = fs.readFileSync(sourceFile);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw refuse(label, `extra_rule_dirs lists ${nativeDir}, but ${sourceFile} is missing (${message})`);
    }
    if (!sourceBytes.equals(bundle.bytes)) {
      throw refuse(
        label,
        `extra_rule_dirs lists ${nativeDir}, but ${sourceFile} is not content-equivalent to this run's live bundle ${bundle.realPath}; refusing to treat as native and will not rewrite config.toml`,
      );
    }
    if (!forceStagedForRefs && dirContainsOnlyAgentsMd(realpathOr(nativeDir))) {
      return { mode: "native", destDir: null, stagedPath: null, expectedPath: sourceFile, writeConfig: false, removeDirs: [], rawAgentsMdBytes: bundle.bytes.length, stagedAgentsMdBytes: bundle.bytes.length, externalizedRefs: 0, externalizedBytes: 0, refsDir: null, externalized: null };
    }
    removeDirs.push(nativeDir);
  } else {
    const listedBundleDir = dirs.find((d) => realpathOr(d) === bundle.dir);
    if (listedBundleDir) {
      if (!forceStagedForRefs && dirContainsOnlyAgentsMd(bundle.dir)) {
        return { mode: "native", destDir: null, stagedPath: null, expectedPath: bundle.realPath, writeConfig: false, removeDirs: [], rawAgentsMdBytes: bundle.bytes.length, stagedAgentsMdBytes: bundle.bytes.length, externalizedRefs: 0, externalizedBytes: 0, refsDir: null, externalized: null };
      }
      removeDirs.push(listedBundleDir);
    }
  }
  const stagedPath = path.join(destDir, STAGED_BUNDLE_FILENAME);
  const writeConfig = !dirs.includes(destDir) || removeDirs.length > 0;
  return { mode: "staged", destDir, stagedPath, expectedPath: stagedPath, writeConfig, removeDirs, rawAgentsMdBytes: bundle.bytes.length, stagedAgentsMdBytes: externalized ? externalized.stagedBytes : bundle.bytes.length, externalizedRefs: externalized ? externalized.refs.length : 0, externalizedBytes: externalized ? externalized.externalizedBytes : 0, refsDir: forceStagedForRefs ? refsDir : null, externalized };
}

function readConfig(configPath: string): { text: string; mode: number; exists: boolean } {
  try {
    return { text: fs.readFileSync(configPath, "utf8"), mode: fs.statSync(configPath).mode & 0o777, exists: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { text: "", mode: 0o600, exists: false };
    throw err;
  }
}

/** Under the home lock: plan, then write the staged file and config.toml only where they differ. */
export async function applyStaging({
  agentId,
  label,
  bundle,
  grokHome,
  managedHome = null,
  companyId = null,
  externalizeConfig = null,
  lockOptions,
}: {
  agentId: string;
  label: string;
  bundle: { realPath: string; dir: string; bytes: Buffer };
  grokHome: string;
  managedHome?: string | null;
  companyId?: string | null;
  externalizeConfig?: { enabled?: boolean } | null;
  lockOptions?: { timeoutMs?: number; staleMs?: number };
}): Promise<StagingPlan & { configChanged: boolean; fileChanged: boolean }> {
  if (!fs.existsSync(grokHome) || !fs.statSync(grokHome).isDirectory()) {
    throw refuse(label, `GROK_HOME ${grokHome} does not exist`);
  }
  const configPath = path.join(grokHome, "config.toml");
  const peek = planStaging({ agentId, label, bundle, grokHome, managedHome, configText: readConfig(configPath).text, companyId, externalizeConfig });
  // Reviewer / native homes: no writes, so skip the lock (N10). Re-plan under
  // the lock if a write is needed, in case the file changed while we peeked.
  if (peek.mode === "native") return { ...peek, configChanged: false, fileChanged: false };

  return withHomeLock(grokHome, async () => {
    const config = readConfig(configPath);
    const plan = planStaging({ agentId, label, bundle, grokHome, managedHome, configText: config.text, companyId, externalizeConfig });
    if (plan.mode === "native" || !plan.destDir || !plan.stagedPath) {
      return { ...plan, configChanged: false, fileChanged: false };
    }

    const destDir = plan.destDir;
    const stagedPath = plan.stagedPath;
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(destDir), 0o700);
    fs.chmodSync(destDir, 0o700);
    let fileChanged = false;
    let current: Buffer | null = null;
    try {
      current = fs.readFileSync(stagedPath);
    } catch {
      current = null;
    }
    const stagedBytes = plan.externalized ? plan.externalized.bytes : bundle.bytes;
    if (!current || !current.equals(stagedBytes)) {
      writeFileAtomic(stagedPath, stagedBytes, 0o600);
      fileChanged = true;
    }
    // Staged dir must hold only AGENTS.md; drop leftovers (e.g. .bak-*.md).
    for (const name of fs.readdirSync(destDir)) {
      if (name === STAGED_BUNDLE_FILENAME) continue;
      fs.rmSync(path.join(destDir, name), { recursive: true, force: true });
      fileChanged = true;
    }

    let configChanged = false;
    if (plan.writeConfig) {
      if (config.exists) {
        ensureConfigSidecar(configPath, config.text);
      }
      let next = removeExtraRuleDirs(config.text, plan.removeDirs || []);
      next = appendExtraRuleDir(next, destDir);
      writeFileAtomic(configPath, next, config.mode);
      configChanged = true;
    }
    return { ...plan, configChanged, fileChanged };
  }, lockOptions);
}

/** Remove only this wrapper's entries from extra_rule_dirs (rollback repair). Returns the new text. */
export function removeStagedRuleDirs(tomlText: string, grokHome: string): string {
  const loc = locateExtraRuleDirs(tomlText);
  if (loc.kind !== "array") return tomlText;
  const stagedRoot = path.join(grokHome, STAGED_ROOT_DIRNAME) + path.sep;
  const keep = loc.items.filter((d) => !d.startsWith(stagedRoot));
  if (keep.length === loc.items.length) return tomlText;
  return `${tomlText.slice(0, loc.open)}[${keep.map((d) => JSON.stringify(d)).join(", ")}]${tomlText.slice(loc.close + 1)}`;
}

// ---------------------------------------------------------------------------
// Entry point

/**
 * Make the configured bundle load for this run, or throw. Returns null when
 * staging is disabled or the agent has no bundle (the caller logs that).
 */
export async function ensureManagedInstructionsLoaded(ctx: AdapterExecutionContext, wrapperConfig: { instructionStaging?: { enabled?: boolean; externalizeLongSections?: { enabled?: boolean } | null } | null }, options: { env?: NodeJS.ProcessEnv; homeResolvers?: Record<string, unknown>; inspectFn?: ((a: { grokHome: string; cwd: string; expectedPath: string }) => { projectInstructions: Array<{ path: string; scope: string }> }) | undefined; lockOptions?: { timeoutMs?: number; staleMs?: number } }) {
  const staging = wrapperConfig.instructionStaging && typeof wrapperConfig.instructionStaging === "object" ? wrapperConfig.instructionStaging : {};
  if (staging.enabled === false) return { mode: "disabled" };
  const label = agentLabel(ctx.agent);
  const bundlePath = asString((ctx.config ?? {}).instructionsFilePath);
  if (!bundlePath) return { mode: "no-bundle" };

  if (ctx?.executionTarget && ctx.executionTarget.kind && ctx.executionTarget.kind !== "local") {
    throw refuse(label, `instruction staging supports local runs only (execution target ${ctx.executionTarget.kind})`);
  }
  const agentId = asString(ctx.agent?.id);
  if (!AGENT_ID_RE.test(agentId)) throw refuse(label, "agent id is missing or not usable as a directory name");

  const env = options.env ?? process.env;
  const builtins = options.homeResolvers ?? {};
  const companyId = asString(ctx.agent?.companyId);
  const bundle = readOwnedBundle(bundlePath, agentId, label, companyId);
  const { grokHome, source } = await resolveEffectiveGrokHome(ctx, { env, builtins });
  const managedHome = companyId && typeof builtins.resolveManagedGrokHomeDir === "function" ? builtins.resolveManagedGrokHomeDir(env, companyId) : null;

  const externalizeConfig = staging.externalizeLongSections && typeof staging.externalizeLongSections === "object" ? staging.externalizeLongSections : null;
  const applied = await applyStaging({ agentId, label, bundle, grokHome, managedHome, companyId, externalizeConfig, lockOptions: options.lockOptions });

  return { ...applied, grokHome, source, loadedPath: applied.expectedPath, grokVersion: "unknown" };
}

/**
 * Refresh the staged wrapper instructions copy for one run. Returns null when
 * staging is disabled or the agent has no bundle; otherwise returns the staged
 * path so callers can log it.
 */
export interface RefreshedStagedInstructions {
  stagedPath: string | null;
  agentId: string;
  grokHome: string;
  source: string;
  mode: "staged" | "native" | "disabled" | "no-bundle";
  configChanged: boolean;
  fileChanged: boolean;
}

export async function refreshStagedWrapperInstructions(
  ctx: AdapterExecutionContext,
  config: { instructionStaging?: { enabled?: boolean } | null},
  env: NodeJS.ProcessEnv,
): Promise<RefreshedStagedInstructions | null> {
  const staging = (config.instructionStaging ?? null) as { enabled?: boolean } | null;
  if (staging?.enabled === false) return null;

  const label = agentLabel(ctx.agent);
  const bundlePath = asString((ctx.config ?? {}).instructionsFilePath);
  if (!bundlePath) return null;

  if (ctx?.executionTarget && ctx.executionTarget.kind && ctx.executionTarget.kind !== "local") {
    throw refuse(label, `instruction staging supports local runs only (execution target ${ctx.executionTarget.kind})`);
  }

  const agentId = asString(ctx.agent?.id);
  if (!AGENT_ID_RE.test(agentId)) throw refuse(label, "agent id is missing or not usable as a directory name");

  let bundle: { realPath: string; dir: string; bytes: Buffer };
  try {
    bundle = readOwnedBundle(bundlePath, agentId, label, asString(ctx.agent?.companyId) || null);
  } catch (err) {
    // Workspace-local instructions (cwd/Agents.md) are not a managed bundle.
    // Leave those on the existing project-asset path instead of refusing the run.
    if (err instanceof Error && err.message.includes("which is not under")) return null;
    throw err;
  }
  let grokHome: string;
  let source: string;
  try {
    const resolved = await resolveEffectiveGrokHome(ctx, { env, builtins: { resolveManagedGrokHomeDir, grokHomeHasUsableAuth } });
    grokHome = resolved.grokHome;
    source = resolved.source;
  } catch (err) {
    if (err instanceof Error && err.message.includes("GROK_HOME could not be resolved")) return null;
    throw err;
  }

  const managedHome = asString(ctx.agent?.companyId) && typeof resolveManagedGrokHomeDir === "function"
    ? resolveManagedGrokHomeDir(env, ctx.agent.companyId)
    : null;

  const applied = await applyStaging({
    agentId,
    label,
    bundle,
    grokHome,
    managedHome,
    companyId: asString(ctx.agent?.companyId),
    externalizeConfig: null,
    lockOptions: undefined,
  });

  return {
    stagedPath: applied.stagedPath,
    agentId,
    grokHome,
    source,
    mode: applied.mode,
    configChanged: Boolean(applied.configChanged),
    fileChanged: Boolean(applied.fileChanged),
  };
}
