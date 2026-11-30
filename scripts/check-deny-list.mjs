#!/usr/bin/env node
/**
 * Public-repo deny-list gate.
 *
 * Default mode: scan every tracked file. Exit 1 if any file contains a denied
 * private/CGNAT address or a denied hostname class.
 *
 * Commit-message mode (`--commits <range>`): exit 1 if any commit message in
 * the range contains a card id, a denied hostname class, or a URL/link.
 *
 * Denied patterns are assembled from fragments at runtime so this source file
 * stays scan-clean.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const DOT = ".";
const TS = "ts";
const NET = "net";
const LOCAL = "local";
const LAN = "lan";

/** @returns {RegExp} */
function buildPrivateIpRe() {
  // 10/8, 172.16/12, 192.168/16, 100.64/10 — octet-accurate, no literals in source.
  const oct = String.raw`(?:25[0-5]|2[0-4]\d|1?\d?\d)`;
  const parts = [
    String.raw`\b10(?:\.${oct}){3}\b`,
    String.raw`\b172\.(?:1[6-9]|2\d|3[0-1])(?:\.${oct}){2}\b`,
    String.raw`\b192\.168(?:\.${oct}){2}\b`,
    String.raw`\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.${oct}){2}\b`,
  ];
  return new RegExp(parts.join("|"));
}

/** @returns {RegExp} */
function buildDeniedHostRe() {
  const label = String.raw`[a-z0-9](?:[a-z0-9-]*[a-z0-9])?`;
  const hostBody = String.raw`(?:${label}\.)*${label}`;
  const tsNet = [DOT, TS, DOT, NET].join("").replace(/\./g, String.raw`\.`);
  const local = [DOT, LOCAL].join("").replace(/\./g, String.raw`\.`);
  const lan = [DOT, LAN].join("").replace(/\./g, String.raw`\.`);
  // Final suffix must end the hostname token. Reject `patterns.local.json`
  // style paths where another dotted label continues after `.local` / `.lan`
  // / `.ts.net`.
  return new RegExp(
    String.raw`\b${hostBody}(?:${tsNet}|${local}|${lan})(?![a-z0-9.-])`,
    "i",
  );
}

/** @returns {RegExp} */
function buildCardIdRe() {
  const prefix = ["G", "O", "O"].join("");
  return new RegExp(String.raw`\b${prefix}-\d+\b`, "i");
}

/** @returns {RegExp} */
function buildUrlRe() {
  const scheme = ["h", "t", "t", "p"].join("");
  return new RegExp(String.raw`\b${scheme}s?:\/\/[^\s)>\]]+`, "i");
}

const PRIVATE_IP_RE = buildPrivateIpRe();
const DENIED_HOST_RE = buildDeniedHostRe();
const CARD_ID_RE = buildCardIdRe();
const URL_RE = buildUrlRe();
const MD_LINK_RE = /\[[^\]]*]\([^)]+\)/;

/**
 * @param {string} content
 * @returns {{ kind: string, match: string }[]}
 */
export function findFileViolations(content) {
  /** @type {{ kind: string, match: string }[]} */
  const hits = [];
  for (const match of content.match(PRIVATE_IP_RE) ?? []) {
    hits.push({ kind: "private-ip", match });
  }
  for (const match of content.match(DENIED_HOST_RE) ?? []) {
    hits.push({ kind: "denied-host", match });
  }
  return hits;
}

/**
 * @param {string} message
 * @returns {{ kind: string, match: string }[]}
 */
export function findCommitViolations(message) {
  /** @type {{ kind: string, match: string }[]} */
  const hits = [];
  for (const match of message.match(CARD_ID_RE) ?? []) {
    hits.push({ kind: "card-id", match });
  }
  for (const match of message.match(DENIED_HOST_RE) ?? []) {
    hits.push({ kind: "denied-host", match });
  }
  for (const match of message.match(URL_RE) ?? []) {
    hits.push({ kind: "url", match });
  }
  for (const match of message.match(MD_LINK_RE) ?? []) {
    hits.push({ kind: "link", match });
  }
  return hits;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/**
 * @param {string} cwd
 * @returns {{ file: string, kind: string, match: string }[]}
 */
export function scanTrackedFiles(cwd = process.cwd()) {
  const listed = git(cwd, ["ls-files", "-z"]);
  const files = listed.split("\0").filter(Boolean);
  /** @type {{ file: string, kind: string, match: string }[]} */
  const findings = [];
  for (const file of files) {
    let content;
    try {
      content = readFileSync(resolve(cwd, file), "utf8");
    } catch {
      // Skip binary / unreadable; git ls-files can name symlinks etc.
      continue;
    }
    // Skip obvious binary by rejecting NUL.
    if (content.includes("\0")) continue;
    for (const hit of findFileViolations(content)) {
      findings.push({ file, ...hit });
    }
  }
  return findings;
}

/**
 * @param {string} cwd
 * @param {string} range
 * @returns {{ sha: string, kind: string, match: string }[]}
 */
export function scanCommits(cwd, range) {
  const raw = git(cwd, ["log", "--format=%H%x00%B%x00%x00", range]);
  /** @type {{ sha: string, kind: string, match: string }[]} */
  const findings = [];
  const records = raw.split("\0\0").map((s) => s.replace(/^\n/, "")).filter(Boolean);
  for (const record of records) {
    const sep = record.indexOf("\0");
    if (sep < 0) continue;
    const sha = record.slice(0, sep);
    const message = record.slice(sep + 1);
    for (const hit of findCommitViolations(message)) {
      findings.push({ sha, ...hit });
    }
  }
  return findings;
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [opts]
 * @returns {number}
 */
export function main(argv, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const out = opts.stdout ?? process.stdout;
  const err = opts.stderr ?? process.stderr;

  const commitsIdx = argv.indexOf("--commits");
  if (commitsIdx !== -1) {
    const range = argv[commitsIdx + 1];
    if (!range) {
      err.write("usage: check-deny-list.mjs --commits <range>\n");
      return 2;
    }
    const findings = scanCommits(cwd, range);
    for (const f of findings) {
      err.write(`deny-list commit ${f.sha.slice(0, 12)}: ${f.kind} ${f.match}\n`);
    }
    if (findings.length > 0) {
      err.write(`deny-list: ${findings.length} commit-message finding(s)\n`);
      return 1;
    }
    out.write("deny-list: commit messages clean\n");
    return 0;
  }

  if (argv.length > 0) {
    err.write("usage: check-deny-list.mjs [--commits <range>]\n");
    return 2;
  }

  const findings = scanTrackedFiles(cwd);
  for (const f of findings) {
    err.write(`deny-list ${f.file}: ${f.kind} ${f.match}\n`);
  }
  if (findings.length > 0) {
    err.write(`deny-list: ${findings.length} file finding(s)\n`);
    return 1;
  }
  out.write("deny-list: tracked files clean\n");
  return 0;
}

const invoked =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (invoked) {
  process.exitCode = main(process.argv.slice(2));
}
