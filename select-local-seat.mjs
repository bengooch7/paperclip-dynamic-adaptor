#!/usr/bin/env node
/**
 * CLI helper for ranked local seat selection, drain checks, and occupancy reads.
 * External scripts (for example pool-cap-gate.mjs) should invoke this entrypoint
 * so routing logic stays in one place.
 *
 * Requires `npm run build` so dist/cli/select-local-seat.js exists.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.join(here, "dist", "cli", "select-local-seat.js");

if (!existsSync(distEntry)) {
  process.stderr.write("select-local-seat: dist/cli/select-local-seat.js is missing; run npm run build\n");
  process.exit(2);
}

const mod = await import(pathToFileURL(distEntry).href);
await mod.main(process.argv.slice(2));
