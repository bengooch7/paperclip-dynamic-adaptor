# Router flow trace schema (`schemaVersion: 1`)

Metadata-only JSONL consumed by GULP (`paperclip-scripts`) for `/api/router-flow` and the 5-column decision-flow heat map.

The writer lives in `src/router/flow-trace.ts`. Every line is produced by `sanitizeFlowTraceEvent()`, which copies only the allowlisted fields below.

## File path and rotation

| Item | Contract |
| --- | --- |
| Default path | `path.join(os.homedir(), ".paperclip", "router-flow-trace.jsonl")` — beside `router-decisions.jsonl` |
| Override | `PAPERCLIP_ROUTER_FLOW_TRACE_PATH`, or the writer `path` option (tests) |
| Permissions | Active file and archives `.1` `.2` `.3` are mode `0600` |
| Rotate before append | If the active file size is `>= maxBytes`, rotate `.2 → .3`, `.1 → .2`, active → `.1`, then create a fresh active file |
| Defaults | `maxBytes = 10 * 1024 * 1024` (10 MiB), `maxArchives = 3` (40 MiB ceiling) |
| I/O | Best-effort and non-blocking. Trace failures never throw, reject, or change routing/execution |

GULP should read the active file plus `.1` `.2` `.3` when reconstructing a window.

## Common fields

Every event includes:

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | `1` | Always `1` for this contract |
| `ts` | ISO-8601 UTC string | Example `2026-12-26T01:23:00.000Z` |
| `event` | enum | `route_decision` \| `seat_lease` \| `run_outcome` \| `compaction_escalation` |
| `decisionId` | string | UUID generated per routing decision; join key. Required on `route_decision`, `run_outcome`, and `compaction_escalation`. Optional on `seat_lease` so occupancy prune can emit a foreign expired lease without attaching the current call's `decisionId` |
| `runId` | string, optional | Paperclip run id |
| `jobId` | string, optional | Usually the issue id |
| `issueId` | string, optional | Card/issue id |
| `agentId` | string, optional | Agent id |

Unknown keys are dropped. Prompt text, issue titles/bodies, comments, raw error strings, stack traces, response payloads, and secrets/tokens are never written.

String ids match `^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,127}$`. Reason/error codes match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. Numbers must be finite.

## `route_decision`

Emitted once per active `resolveDynamicRoute()` evaluation, including per-step gate/ladder records in `steps`.

| Field | Type | Notes |
| --- | --- | --- |
| `mode` | `"enforce"` \| `"shadow"` \| `"smart"` \| `"sub-pool"` \| `"local-only"` | Adaptor writes `enforce` or `shadow` |
| `outcome` | `"routed"` \| `"wait"` \| `"fallback"` \| `"rejected"` | `fallback` is an all-zero fallback run; `rejected` covers `hold` and enforce misconfiguration |
| `provider` | string | Typically `local` \| `openrouter` \| `xai` \| `claude` |
| `endpoint` | string | Host/endpoint id such as `forge`, `caroline`, `black-mesa`, `openrouter`, `xai` |
| `tier` | string, optional | `128k` or `standard` for local hosts |
| `model` | string, optional | Selected/configured model at decision time |
| `reason` | short code | First segment of the router reason (`highest-score`, `no-local-seat`, …) |
| `priority` | string, optional | `low` \| `medium` \| `high` \| `critical` |
| `workType` | string, optional | Classification work type (`ops`, `build`, `research`, …) |
| `size` | string, optional | Classification size (`light`, `general`, `deep`, `extreme`) |
| `sensitivity` | string, optional | Classification sensitivity (`no`, `unknown`, `yes`) |
| `requiredContextTokens` | finite number, optional | Classification/profile token estimate |
| `selectedScore` | finite number, optional | Winning provider `finalScore` |
| `steps` | array, optional | Ordered compact gate/ladder records, max 64 |

GULP Column 0 ("Inputs / Classification") reads the optional top-level `workType`, `size`, and `sensitivity` strings on `route_decision`. These fields are metadata-only and are omitted when the resolved profile value fails the short-code allowlist.

### `steps[]` (heat-map columns)

| Field | Type | Notes |
| --- | --- | --- |
| `gate` | short code | `mode`, `provider-mask`, `seat-ladder`, `occupancy` |
| `target` | id | Provider id, `host/seat`, or router mode |
| `result` | short code | `pass`, `fail`, `skip`, `selected` |
| `reason` | short code | Mask/skip reason (`eligible`, `occupied`, `drained`, …) |
| `score` | finite number, optional | Provider `finalScore` |
| `freeSeats` | finite number, optional | Open seats at evaluation |
| `tokPerSec` | finite number, optional | Live or baseline tok/s when known |

GULP can render the 5-column heat map from `gate`, `target`, `result`, `reason`, and `score` (with `freeSeats` / `tokPerSec` as seat context).

## `seat_lease`

| Field | Type | Notes |
| --- | --- | --- |
| `action` | `"acquire"` \| `"release"` \| `"denied"` \| `"expired"` | |
| `host` | string, optional | Local host id |
| `seatId` | string, optional | `host/seat` |
| `tier` | string, optional | `128k` or `standard` |
| `reason` | short code, optional | `ranked-ladder`, `no-seat`, `ttl-or-dead-pid`, `run-complete`, … |

Expired rows are emitted when occupancy pruning drops a stale lease during routing. Those prune rows keep the expired lease's own `jobId` / `issueId` / `agentId` and omit the current routing call's `decisionId` and `runId`.

## `run_outcome`

Emitted once after a routed execution settles, including enforce-mode wait/hold blocks. Remote sandbox runs emit only after `cancellation.stopAcknowledged()` settles, so an acknowledged abort logs `status: "cancelled"` and `errorCode: "cancelled"`.

| Field | Type | Notes |
| --- | --- | --- |
| `status` | `"success"` \| `"failure"` \| `"cancelled"` \| `"timeout"` | |
| `provider` | string, optional | Same provider vocabulary as `route_decision` |
| `endpoint` | string, optional | Host id or cloud endpoint id |
| `model` | string, optional | Resolved model. For OpenRouter this is the model returned by the run when the JSONL stream includes `model` / `modelId` / `resolvedModel`; otherwise the dispatched model |
| `modelFamily` | string, optional | Normalized family (`grok`, `claude`, `gpt`, `gemini`, …) |
| `exitCode` | finite number \| `null` | |
| `errorCode` | short code, optional | Enum only (`dynamic_router_wait`, `loop_detected`, …). Never raw error text |
| `durationMs` | finite number \| `null` | Wall time from execute start |

## `compaction_escalation`

Emitted when compaction-thrash escalation hooks run.

| Field | Type | Notes |
| --- | --- | --- |
| `compactionCount` | finite number, optional | Compactions observed in the window |
| `windowMs` | finite number, optional | Escalation window |
| `fromHost` | string, optional | Host that thrashed |
| `fromTier` | string, optional | `128k` or `standard` |
| `toHost` | string, optional | Destination host or cloud provider id |
| `toTier` | string, optional | Destination tier |
| `reason` | short code | `compaction-thrash-escalate-128k`, `compaction-thrash-escalate-cloud`, `compaction-thrash-local-only-overflow`, … |

## Correlation

Join `route_decision`, `seat_lease`, `run_outcome`, and `compaction_escalation` on `decisionId`. Use `runId` to attach Paperclip run records. Foreign `seat_lease` `expired` rows omit `decisionId`/`runId` and should be joined by the expired lease's `jobId`/`issueId` instead. `router-decisions.jsonl` is unchanged and remains a separate log.
