// Scrubbed sample from Isabelle's heartbeat run 8c54cdc7-f27d-4bd1-9a86-3623a464ae89
// (started 2027-01-01 17:54:12Z = 11:54 AM CST, Forge local model minicpm5-forge).
// Full run: 4,557 thought chunks, 63 tool_call, 247 tool_call_update, 18 text.
// Scrubbing: tailnet hostname, issue/run/session ids and long worktree paths replaced
// with placeholders; the ~7 KB completed shell output shortened. Event shapes and
// field names are unchanged. Each string is one stdout line as the parser receives it.

export const thoughtChunks = [
  "{\"type\":\"thought\",\"data\":\"Let\"}",
  "{\"type\":\"thought\",\"data\":\" me\"}",
  "{\"type\":\"thought\",\"data\":\" start\"}",
  "{\"type\":\"thought\",\"data\":\" by\"}",
  "{\"type\":\"thought\",\"data\":\" reading\"}",
  "{\"type\":\"thought\",\"data\":\" the\"}",
  "{\"type\":\"thought\",\"data\":\" compliance\"}",
  "{\"type\":\"thought\",\"data\":\" handbook\"}"
];

export const textChunks = [
  "{\"type\":\"text\",\"data\":\"Title\"}",
  "{\"type\":\"text\",\"data\":\" saved\"}",
  "{\"type\":\"text\",\"data\":\".\"}"
];

export const readFileToolCallId = "yqUXLNgA5PFSsIlkJQzrhwQGKluxPnUJ";
export const shellToolCallId = "1loiErKOxfb2lhlzhVzbuwWbIQKhChUy";
export const apiToolCallId = "AUP2ytXoLpRDYghCRsQyMmxKCfxAenwE";

export const systemLine =
  "[dynamic-router] mode=enforce kind=run provider=local host=forge seat=1 model=minicpm5-forge effort=medium turns=60 sens=unknown size=general reason=highest-score;seat=forge/1";

export const readFileToolCall =
  "{\"type\":\"tool_call\",\"toolCallId\":\"yqUXLNgA5PFSsIlkJQzrhwQGKluxPnUJ\",\"title\":\"read_file\",\"kind\":\"read\",\"status\":\"pending\",\"toolName\":\"read_file\",\"rawInput\":{\"target_file\":\"/home/agent/COMPLIANCE_HANDBOOK.md\"},\"content\":[],\"locations\":[]}";

export const readFileToolCallUpdatePending =
  "{\"type\":\"tool_call_update\",\"toolCallId\":\"yqUXLNgA5PFSsIlkJQzrhwQGKluxPnUJ\",\"status\":null,\"content\":[],\"rawOutput\":null,\"locations\":[{\"path\":\"/home/agent/COMPLIANCE_HANDBOOK.md\"}]}";

export const shellToolCall =
  "{\"type\":\"tool_call\",\"toolCallId\":\"1loiErKOxfb2lhlzhVzbuwWbIQKhChUy\",\"title\":\"run_terminal_command\",\"kind\":\"execute\",\"status\":\"pending\",\"toolName\":\"run_terminal_command\",\"rawInput\":{\"command\":\"paperclip-board mine 2>&1; echo \\\"EXIT:$?\\\"\",\"description\":\"Run paperclip-board mine to check current task state\"},\"content\":[],\"locations\":[]}";

export const shellToolCallUpdateInProgress =
  "{\"type\":\"tool_call_update\",\"toolCallId\":\"1loiErKOxfb2lhlzhVzbuwWbIQKhChUy\",\"status\":\"in_progress\",\"content\":[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":\"\"}}],\"rawOutput\":{\"type\":\"Bash\",\"output\":[],\"output_for_prompt\":\"\",\"exit_code\":0,\"command\":\"paperclip-board mine 2>&1; echo \\\"EXIT:$?\\\"\",\"truncated\":false,\"signal\":null,\"timed_out\":false,\"description\":null,\"current_dir\":\"/home/agent/worktrees/paperclip-dynamic-adaptor/GOO-EXAMPLE\",\"output_file\":\"\",\"total_bytes\":0},\"locations\":[]}";

export const shellToolCallUpdateCompleted =
  "{\"type\":\"tool_call_update\",\"toolCallId\":\"1loiErKOxfb2lhlzhVzbuwWbIQKhChUy\",\"status\":\"completed\",\"content\":[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":\"[{\\\"identifier\\\": \\\"GOO-EXAMPLE\\\", \\\"status\\\": \\\"in_progress\\\"}]EXIT:0\\n\"}}],\"rawOutput\":{\"type\":\"Bash\",\"output\":[],\"output_for_prompt\":\"exit: 0\\n[{\\\"identifier\\\": \\\"GOO-EXAMPLE\\\", \\\"status\\\": \\\"in_progress\\\"}]EXIT:0\\n\",\"exit_code\":0,\"command\":\"paperclip-board mine 2>&1; echo \\\"EXIT:$?\\\"\",\"truncated\":false,\"signal\":null,\"timed_out\":false,\"description\":null,\"current_dir\":\"/home/agent/worktrees/paperclip-dynamic-adaptor/GOO-EXAMPLE\",\"output_file\":\"\",\"total_bytes\":64},\"locations\":[]}";

export const apiToolCall =
  "{\"type\":\"tool_call\",\"toolCallId\":\"AUP2ytXoLpRDYghCRsQyMmxKCfxAenwE\",\"title\":\"run_terminal_command\",\"kind\":\"execute\",\"status\":\"pending\",\"toolName\":\"run_terminal_command\",\"rawInput\":{\"command\":\"curl -s \\\"https://paperclip.example.invalid/api/companies/00000000-0000-0000-0000-000000000000/issues/11111111-1111-1111-1111-111111111111\\\" -H \\\"X-Paperclip-Run-Id: 22222222-2222-2222-2222-222222222222\\\" 2>&1 | head -60; echo \\\"EXIT:$?\\\"\",\"description\":\"GET issue via company-scoped API path\"},\"content\":[],\"locations\":[]}";

export const apiToolCallUpdateCompleted =
  "{\"type\":\"tool_call_update\",\"toolCallId\":\"AUP2ytXoLpRDYghCRsQyMmxKCfxAenwE\",\"status\":\"completed\",\"content\":[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":\"{\\\"error\\\":\\\"API route not found\\\"}EXIT:0\\n\"}}],\"rawOutput\":{\"type\":\"Bash\",\"output\":[123,34,101,114,114,111,114,34,58,34,65,80,73,32,114,111,117,116,101,32,110,111,116,32,102,111,117,110,100,34,125,69,88,73,84,58,48,10],\"output_for_prompt\":\"exit: 0\\n{\\\"error\\\":\\\"API route not found\\\"}EXIT:0\\n\",\"exit_code\":0,\"command\":\"curl -s \\\"https://paperclip.example.invalid/api/companies/00000000-0000-0000-0000-000000000000/issues/11111111-1111-1111-1111-111111111111\\\" -H \\\"X-Paperclip-Run-Id: 22222222-2222-2222-2222-222222222222\\\" 2>&1 | head -60; echo \\\"EXIT:$?\\\"\",\"truncated\":false,\"signal\":null,\"timed_out\":false,\"description\":\"GET issue via company-scoped API path\",\"current_dir\":\"/home/agent/worktrees/paperclip-dynamic-adaptor/GOO-EXAMPLE\",\"output_file\":\"\",\"total_bytes\":38},\"locations\":[]}";

export const endLine =
  "{\"type\":\"end\",\"stopReason\":\"cancelled\",\"sessionId\":\"00000000-0000-7000-8000-000000000000\"}";

export const maxTurnsLine =
  "{\"type\":\"max_turns_reached\"}";
