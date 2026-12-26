import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-flow-trace-"));
  process.env.PAPERCLIP_ROUTER_FLOW_TRACE_PATH = path.join(dir, "router-flow-trace.jsonl");
}
