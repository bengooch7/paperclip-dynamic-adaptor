import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRUB_ENV_EXACT = new Set([
  "PAPERCLIP_INFERENCE_STATE_DIR",
  "GROK_PACE_PATH",
  "PAPERCLIP_ROUTING_POLICY_PATH",
  "PAPERCLIP_CLASSIFICATION_STORE_PATH",
  "PAPERCLIP_ROUTER_DECISION_LOG_PATH",
  "PAPERCLIP_ROUTER_TRACE_PATH",
  "PAPERCLIP_LOCAL_HOST",
]);

for (const key of Object.keys(process.env)) {
  if (
    key.endsWith("_API_KEY") ||
    key.startsWith("OPENROUTER_") ||
    key.startsWith("PAPERCLIP_DYNAMIC_ROUTER_") ||
    SCRUB_ENV_EXACT.has(key)
  ) {
    delete process.env[key];
  }
}

// Normalize umask away from host shell (e.g. 077) so fixture mode tests (0644) remain deterministic
// while production state writers explicitly open files with mode 0600.
if (typeof process.umask === "function") {
  process.umask(0o022);
}

if (!process.env.PAPERCLIP_INFERENCE_STATE_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-inference-state-"));
  fs.writeFileSync(
    path.join(dir, "seat-config.json"),
    JSON.stringify({
      version: 1,
      revision: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      updatedBy: "test-setup",
      hosts: {
        forge: { seats: 3 },
        bluepill: { seats: 1 },
        caroline: { seats: 4 },
        pbody: { seats: 2 },
        atlas: { seats: 2 },
        "black-mesa": { seats: 1 },
      },
    }),
    { mode: 0o640 },
  );
  process.env.PAPERCLIP_INFERENCE_STATE_DIR = dir;
}

if (!process.env.GROK_PACE_PATH && process.env.PAPERCLIP_INFERENCE_STATE_DIR) {
  process.env.GROK_PACE_PATH = path.join(process.env.PAPERCLIP_INFERENCE_STATE_DIR, "grok-pace.json");
}

if (!process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-flow-trace-"));
  process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = path.join(dir, "router-flow-trace.jsonl");
}
