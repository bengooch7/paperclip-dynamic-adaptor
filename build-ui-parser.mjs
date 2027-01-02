// Builds the self-contained ./ui-parser bundle that Paperclip serves to the
// issue chat. Output is deterministic: pinned esbuild from the lockfile, no
// timestamps, no sourcemap, no minification.
//
// The bundle has no ESM export statement on purpose. Paperclip's worker
// evaluates it with new Function("exports", "module", ...), where "export" is a
// syntax error. It assigns module.exports / exports when those exist (worker,
// CommonJS) and is still valid ESM for import(), which sees no exports.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".");

await build({
  entryPoints: [path.join(root, "src/ui/ui-parser-entry.ts")],
  outfile: path.join(root, "ui-parser/ui-parser.js"),
  bundle: true,
  format: "iife",
  globalName: "__paperclipUiParser",
  platform: "browser",
  target: "es2022",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  charset: "utf8",
  footer: {
    js: [
      "{",
      "  var __api = { createStdoutParser: __paperclipUiParser.createStdoutParser, parseStdoutLine: __paperclipUiParser.parseStdoutLine };",
      "  if (typeof module === \"object\" && module && module.exports) { module.exports = __api; }",
      "  else if (typeof exports === \"object\" && exports) { exports.createStdoutParser = __api.createStdoutParser; exports.parseStdoutLine = __api.parseStdoutLine; }",
      "}",
    ].join("\n"),
  },
});
