import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-flow-trace-"));
  process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = path.join(dir, "router-flow-trace.jsonl");
}

if (!process.env.GROK_PACE_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-grok-pace-"));
  process.env.GROK_PACE_PATH = path.join(dir, "grok-pace.json");
}
