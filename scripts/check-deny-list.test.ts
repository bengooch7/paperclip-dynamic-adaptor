import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findCommitViolations,
  findFileViolations,
  main,
} from "./check-deny-list.mjs";

const DOT = ".";
const ip = (a: number, b: number, c: number, d: number) =>
  [a, b, c, d].join(DOT);

function host(labels: string[]): string {
  return labels.join(DOT);
}

describe("findFileViolations", () => {
  it("accepts clean text", () => {
    expect(findFileViolations("hello public example.com 8.8.8.8")).toEqual([]);
  });

  it("flags each private and CGNAT address class", () => {
    const samples = [
      ip(10, 1, 2, 3),
      ip(172, 16, 0, 1),
      ip(172, 31, 255, 255),
      ip(192, 168, 1, 1),
      ip(100, 64, 0, 1),
      ip(100, 127, 255, 254),
    ];
    for (const sample of samples) {
      const hits = findFileViolations(`addr=${sample}`);
      expect(hits.some((h) => h.kind === "private-ip" && h.match === sample), sample).toBe(
        true,
      );
    }
  });

  it("does not flag adjacent public addresses outside the ranges", () => {
    const samples = [
      ip(11, 0, 0, 1),
      ip(172, 15, 0, 1),
      ip(172, 32, 0, 1),
      ip(192, 167, 0, 1),
      ip(100, 63, 255, 255),
      ip(100, 128, 0, 1),
    ];
    for (const sample of samples) {
      expect(findFileViolations(sample), sample).toEqual([]);
    }
  });

  it("flags each denied hostname class", () => {
    const samples = [
      host(["box", "ts", "net"]),
      host(["svc", "foo", "ts", "net"]),
      host(["printer", "local"]),
      host(["nas", "lan"]),
    ];
    for (const sample of samples) {
      const hits = findFileViolations(`host ${sample} ok`);
      expect(
        hits.some((h) => h.kind === "denied-host" && h.match.toLowerCase() === sample),
        sample,
      ).toBe(true);
    }
  });

  it("does not treat localDir property names as hosts", () => {
    expect(findFileViolations("const localDir = input.assets[0].localDir")).toEqual(
      [],
    );
  });

  it("does not treat gitignore *.local.json paths as hosts", () => {
    const gitignore = ["config/patterns", DOT, "local", DOT, "json"].join("");
    const glob = ["*", DOT, "local", DOT, "json"].join("");
    expect(findFileViolations(`${gitignore}\n${glob}`)).toEqual([]);
  });
});

describe("findCommitViolations", () => {
  it("accepts a clean message", () => {
    expect(findCommitViolations("Add hygiene gates.\n\nSigned-off-by: Dev")).toEqual(
      [],
    );
  });

  it("flags a card id built from fragments", () => {
    const id = ["G", "O", "O", "-", "2", "4", "9", "9"].join("");
    const hits = findCommitViolations(`Work on ${id}`);
    expect(hits.some((h) => h.kind === "card-id")).toBe(true);
  });

  it("flags a denied hostname in a commit message", () => {
    const name = host(["dev", "ts", "net"]);
    const hits = findCommitViolations(`Deployed to ${name}`);
    expect(hits.some((h) => h.kind === "denied-host")).toBe(true);
  });

  it("flags a URL built from fragments", () => {
    const url = ["h", "t", "t", "p", "s", ":", "/", "/", "example", DOT, "com"].join(
      "",
    );
    const hits = findCommitViolations(`See ${url}`);
    expect(hits.some((h) => h.kind === "url")).toBe(true);
  });

  it("flags a markdown link", () => {
    const hits = findCommitViolations("See [docs](../README.md)");
    expect(hits.some((h) => h.kind === "link")).toBe(true);
  });
});

describe("main file mode", () => {
  it("exits 0 on the current clean tree", () => {
    const chunks: string[] = [];
    const code = main([], {
      cwd: process.cwd(),
      stdout: { write: (s: string) => (chunks.push(s), true) } as NodeJS.WritableStream,
      stderr: { write: () => true } as NodeJS.WritableStream,
    });
    expect(code).toBe(0);
    expect(chunks.join("")).toContain("tracked files clean");
  });
});

describe("main --commits mode", () => {
  it("exits 0 for a clean commit and 1 for a card-id commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "deny-list-"));
    try {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
      spawnSync("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
      spawnSync("git", ["config", "user.name", "Dev"], { cwd: dir });
      writeFileSync(join(dir, "README.md"), "ok\n");
      spawnSync("git", ["add", "README.md"], { cwd: dir });
      spawnSync("git", ["commit", "-m", "Initial clean commit"], {
        cwd: dir,
        encoding: "utf8",
      });
      const clean = main(["--commits", "HEAD"], {
        cwd: dir,
        stdout: { write: () => true } as NodeJS.WritableStream,
        stderr: { write: () => true } as NodeJS.WritableStream,
      });
      expect(clean).toBe(0);

      const badId = ["G", "O", "O", "-", "1"].join("");
      writeFileSync(join(dir, "README.md"), "ok2\n");
      spawnSync("git", ["add", "README.md"], { cwd: dir });
      spawnSync("git", ["commit", "-m", `Touch for ${badId}`], {
        cwd: dir,
        encoding: "utf8",
      });
      const dirty = main(["--commits", "HEAD"], {
        cwd: dir,
        stdout: { write: () => true } as NodeJS.WritableStream,
        stderr: { write: () => true } as NodeJS.WritableStream,
      });
      expect(dirty).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli smoke", () => {
  it("runs the script on this tree with exit 0", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/check-deny-list.mjs"],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("tracked files clean");
  });
});
