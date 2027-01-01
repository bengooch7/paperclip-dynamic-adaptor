# paperclip-dynamic-adaptor

While Paperclip AI already has a built-in Grok Build adaptor, I had some needs it wasn't quite meeting, so I decided to use their custom adaptor system to implement the changes myself. Hopefully someone else will find this custom adaptor useful as well. I have features planned that I will add over time, and I'll update this README as I go.

## Standalone Packaging & Verification

This package builds and tests standalone against published Paperclip `2026.1202.0` dependencies:

```bash
npm ci
npm run typecheck
npm run build
npm run build:plugin
npm test
```

## Pool usage refresh (`src/pool-usage`)

The adaptor can refresh the x-ultra billing ledger in `pool-cap-state.json`. Three readers use that file: pool-share, the pool snapshot export, and mdr. mdr.service sets `POOL_LEDGER_PATH=/home/agent/.paperclip/pool-state/pool-cap-state.json`, the same file as this module's default `statePath`. From `ledgers.x-ultra`, mdr reads `billingPercent`, `billingSource`, `billingFetchedAt`, `billingPeriodStart`, `billingPeriodEnd`, and `prepaidUsd`. Pace reads `~/.paperclip/router-subscriptions.json`, which the snapshot export writes from pool-share. Shadow mode is the default: the module writes `pool-cap-state.shadow.json` beside the live file and logs field diffs, including those mdr fields. Timestamp keys `at` and `billingFetchedAt` are left out of the shadow diff. In shadow mode the module reads the current OAuth token and does not refresh it; an expired token skips the tick. Set `POOL_USAGE_SHADOW=0` (or `"shadow": false` in `POOL_USAGE_CONFIG`) to write the live ledger. The refresh loop starts only from `createServerAdapter()` in the long-lived server process, every 300000ms, matching pool-cap-switch `poolPollIntervalMs`. A flock on `pool-cap-state.lock` beside the state file keeps a second loop from fetching or writing on the same tick. Credentials stay in `~/.hermes/auth.json`. This module never writes `~/.paperclip/router-subscriptions.json`.

Disabling `pool-cap-switch.timer` at cutover stops the day cap and the holds/wait re-wakes. Ben approved dropping both in the plan he approved at 5:08 PM CST on Dec 31, 2026 ("A: Approve the plan"). The day cap was already retired by Ben on Dec 29 (no day caps), and the re-wakes re-queued 0 cards in 23 ticks. The circuit breaker is a run-time library (grok-local-wrapper-circuit-breaker.mjs), not timer-driven; it is unaffected by the timer disable. Its pool-cap diversion (detectPoolCapLocalDiversion) reads frozen 12/23 files and is removed in Card B. Cutover remains gated on Ben's quoted yes.

## Dynamic Router Engine (`./router`)

`src/router/` implements a pure, zero-I/O, deterministic multi-provider routing engine (`route(job, snapshot, policy, now)`) generalized across any number of named providers of kind `"local"`, `"subscription"`, or `"credits"`:

- **Stage 1 — Mode & Hard Eligibility Masks**: Enforces `smart`, `sub-pool`, and `local-only` modes; checks local open seats, trajectory-adjusted context caps, and high/critical `tok/s` when a live reading or configured host baseline is present; idle hosts with no `tok/s` signal stay eligible; enforces subscription reserve/429 gates; fails closed on credits whenever sensitivity is `"yes"` or `"unknown"`.
- **Stage 2 — Subscription Pace Multiplier**: Computes 48-hour end-of-cycle decay, locked reserves, linear pace targets, `useExtraCredits`, and tri-state per-agent `ignorePace` / `ignoreReserve` overrides.
- **Stage 3 — Weighted Variable Scoring**: Supports discrete maps and sorted step buckets with per-provider score overrides.
- **Stage 4 — Selection**: Picks the highest-scoring eligible provider (tie-breaking by `fallbackPrecedence`) and selects the best eligible local host.
- **Stage 5 — Fallback & Retry Policy**: Walks `fallbackPrecedence` on all-zero scores, returning `wait` with `cooldownMs` until `maxRetries` is reached, then `hold`.
- **Background Classification Store Reader**: `readCardClassification()` safely loads mode-`0600` metadata-only classification caches (`O_NOFOLLOW`, owner check, no group/world access).

See [examples/router-policy.example.json](examples/router-policy.example.json) for a generic example configuration.

## Adapter Configuration (`dynamicRouter`)

Dynamic routing is opt-in via the `dynamicRouter` object on adapter `config`:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `false` | Enables router evaluation for each execution turn. |
| `enforce` | `boolean` | `false` | `false` runs in **shadow** mode (observe/log only; errors are logged and never fail runs). `true` runs in **enforce** mode (applies overrides or fails closed on `wait`/`hold`/misconfiguration/errors). |
| `mode` | `"smart" \| "sub-pool" \| "local-only"` | `"smart"` | Routing eligibility mode passed to the engine. |
| `policyPath` | `string` | *(required)* | Path to a mode-`0600` JSON router policy file (see `examples/router-policy.example.json`). |
| `classificationsPath` | `string` | optional | Path to a mode-`0600` card classification cache read via `readCardClassification()`. |
| `decisionLogPath` | `string` | optional | Path to a JSONL file where routing decisions are appended. |
| `subscriptionsPath` | `string` | optional | Path to a mode-`0600` subscription pool snapshot JSON file. |
| `creditsPath` | `string` | optional | Path to a mode-`0600` credits pool snapshot JSON file. |
| `localHosts` | `LocalHostTarget[]` | `[]` | Local OpenAI-compatible hosts to probe (`/v1/models` and `/slots`) and dispatch to. Optional per-host `seats`, `healthy`, and `contextCap` feed the ranked seat router. |
| `seatLadder` | `Array<string \| {host, seat}>` | default throughput ladder | Optional ranked `(host, seat)` order. When omitted, the adaptor uses `forge/1`, `bluepill/1`, `forge/2`, `forge/3`, `caroline/1`, `pbody/1`, `atlas/1`, `caroline/2`, `pbody/2`, `atlas/2`, `caroline/3`, `caroline/4`, `black-mesa/1`, filtered to configured hosts/seats, then appends any extra configured host seats. |
| `providerModels` | `Record<string, string>` | optional | Optional model override keyed by `providerId` when a `subscription` or `credits` provider wins in enforce mode. |
| `providerCommands` | `Record<string, string>` | optional | Optional launcher command override keyed by `providerId` when a `subscription` or `credits` provider wins in enforce mode. |
| `overrides` | `AgentRoutingOverrides` | optional | Per-agent tri-state pace/reserve overrides (`ignorePace`, `ignoreReserve`) and turn budget overrides (`defaultTurnBudget`, `minTurnBudget`, `maxTurnBudget`). |

### Local Host Dispatch Requirements (`enforce: true`)

Each entry in `localHosts` accepts `id`, `endpoint`, `model`, and optional `keyPath`, `timeoutMs`, `contextCap`, `tokPerSec`, `command`, `endpointEnv`, `apiKeyEnv`, `useConfiguredProfile`, and `env`.

In **enforce** mode, selecting a `local` host requires an explicit dispatch binding so raw local model IDs are never passed blindly to the default `grok` binary. Configure at least one of:

- `command`: launcher command/wrapper override for that host.
- `endpointEnv`: env var name populated with `target.endpoint`. Without a `command` override, only `endpointEnv: "GROK_MODELS_BASE_URL"` (the inference base URL variable read by Grok CLI) is accepted as a standalone binding; custom wrappers using `command` may specify any `endpointEnv` they read.
- `useConfiguredProfile: true`: explicit opt-in indicating `target.model` is a pre-configured CLI profile (e.g. in `config.toml`) that already binds the local endpoint and auth.

If none of these is set — or if `apiKeyEnv` is set without a readable mode-`0600` `keyPath` — enforce mode fails closed with `errorCode: "dynamic_router_misconfigured"` without spawning the process. Secret values read from `keyPath` for `apiKeyEnv` are injected directly into the child process environment and omitted from `onMeta` logged env. Note that `localHosts[].env` is merged into the logged `onMeta` environment, so secrets must always be passed via `apiKeyEnv` and a mode-`0600` `keyPath`, never via `env`.

When enforce mode selects a `local` host, `PAPERCLIP_DYNAMIC_ROUTER_PROVIDER`, `PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND`, `PAPERCLIP_DYNAMIC_ROUTER_HOST`, `PAPERCLIP_DYNAMIC_ROUTER_SEAT`, and `PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT` are also set in the child environment.

### Ranked local seats, occupancy, and drain

Local runs are assigned a ranked `(host, seat)` rather than a host alone. Shared state lives under `/var/lib/paperclip-inference-state/` (override with `PAPERCLIP_INFERENCE_STATE_DIR`):

- `occupancy.json` — active seat leases (`host`, `seat`, `pid`, `agentId`, `agentName`, `jobId`, `issueId`, optional `issueIdentifier` / `issueTitle` / `projectName`, `model`, `startedAt`, `ttlSeconds`). Optional issue metadata is copied from dispatch context when present; otherwise a single fail-open Paperclip lookup (`<= 500ms`) may fill it when `issueId` is known. `issueTitle` strips ASCII control characters and is capped at 140 characters. Missing metadata never blocks a lease. Read-modify-write is guarded by one exclusive `O_EXCL` lockfile protocol on `occupancy.lock`. A stale lock from a dead holder is recovered by renaming the observed inode and unlinking that renamed file only if the inode and contents still match. Stale leases are pruned when the pid is dead (`ESRCH`; `EPERM` counts as alive) or the TTL (default 1800s) expires. Any invalid lease row makes the ledger `occupancy-malformed` and blocks new acquires. Writes use temp-file + rename and prefer mode `0640` on state files only.
- `grok-pace.json` — non-secret subscription pace snapshot (`version`, `paceMultiplier` clamped to `[0, 2]`, `reason`, `readAt`, `poolSnapshotReadAt`) written atomically by dispatch after `route()` returns. Dispatch prefers the `x-ultra` subscription evaluation when present, otherwise the first subscription pace entry, and skips the write when a per-agent `ignorePace: true` override is active. Default path `/var/lib/paperclip-inference-state/grok-pace.json`. Override with `GROK_PACE_PATH`; when that is unset the file is written under `PAPERCLIP_INFERENCE_STATE_DIR`. Writes coalesce unless `paceMultiplier` / `reason` / `poolSnapshotReadAt` change or more than 5000ms have elapsed. Missing or unwritable directories are ignored and never fail routing. The writer does not `chown` or `chgrp`; `mdr` read access relies on the directory default POSIX ACL.
- `local-seat-decisions.jsonl` — one compact decision line per selection or no-seat/drained skip.
- `drain/hosts.json` — read-only here (M.D.R. owns writes). Canonical shape: `{ "hosts": { "<hostId>": { "drained": boolean, "resumeAt": string | null, "reason"?: string } } }`. A direct host map is also accepted. A host is drained only while `drained === true` and (`resumeAt === null` or `resumeAt` is still in the future). Missing file means no hosts are drained. Malformed JSON or a malformed `resumeAt` logs a warning and fails closed: affected hosts are treated as drained so new seats are not opened.

`select-local-seat.mjs` (after `npm run build`) exposes the same picker for external scripts:

```bash
node select-local-seat.mjs --peek
node select-local-seat.mjs --acquire --pid <holder-pid> --job-id issue-1 --agent-name Wirt
node select-local-seat.mjs --occupancy
node select-local-seat.mjs --drain --host forge
node select-local-seat.mjs --release --job-id issue-1
node select-local-seat.mjs --release --host forge --seat 1
```

`--acquire` requires `--pid <holder-pid>` (alias `--owner-pid`) for the live process that will keep the lease. The CLI process itself must not be recorded as the holder, because it exits immediately and the next picker would prune the lease. Runtime code never `chmod`s the parent state directory, so provisioning can keep setgid bits and default ACLs.

`execute()` reports `provider` as `"local"`, `"openrouter"`, or `"xai"` from the selected route and endpoint, so Paperclip `cost_events` are not hardcoded to `xai`.

### Compaction-thrash escalation

When an enforce-mode local seat run emits 2 `auto_compact_started` events within 15 minutes (`dynamicRouter.compactionEscalation.windowMs` / `threshold`, or `PAPERCLIP_COMPACTION_WINDOW_MS` / `PAPERCLIP_COMPACTION_THRESHOLD`), the adaptor:

1. Aborts the child (`SIGTERM`, then `SIGKILL` after a short grace period) and immediately releases the current seat lease.
2. Retries once on a 128k seat, preferring Forge (`100.90.33.121:8095`) and then Caroline (`100.65.221.107:52415`), using `grok --resume <sessionId> --model <escalated-model>`. If the session id is missing or `--resume` fails with a session/resume/cross-endpoint error before work completes, it falls back once to a fresh session with a compact handoff summary.
3. If the run is already on 128k, no undrained 128k seat is free, or the 128k retry thrashes/overflows: non-local-only cards escalate once to the cloud runner-up; local-only cards never call cloud and return `errorCode: "local_only_context_overflow"` so a lead can route the card back to Isabelle for decomposition.

Escalation depth is bounded to one 128k retry and one beyond-128k retry.

### Subscription & Credits Behavior (`enforce: true`)

When a `subscription` or `credits` provider wins in enforce mode, `providerCommands[providerId]` and `providerModels[providerId]` are applied if configured. When unset, the adapter preserves the agent's configured `command` and `model` (while still applying `turnBudget` and `reasoningEffort` overrides and setting `PAPERCLIP_DYNAMIC_ROUTER_PROVIDER` and `PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND`).

## Native Runtime Guardrails (`./guardrails` / `config.guardrails`)

Runtime guardrails are opt-in via `config.guardrails` (`enabled: true`). When omitted or disabled, `execute()` behaves identically to default.

- **Stuck / loop detector** (`stuckDetector`): Watches streaming-json `tool_call` / `tool_call_update` events and terminates the run with `errorCode: "loop_detected"` on 4 identical repeats, 3 consecutive identical failures, parameterized counter repeats, or 2-step alternating cycles repeated 3 times.
- **Compaction monitor** (`compactionMonitor`): Trips `errorCode: "context_thrash"` on 2 `auto_compact_started` events or when compaction frees less than 10% of prompt context tokens.
- **Circuit breaker** (`emptySuccessEnabled`, `maxAutomaticRetries`, `retryStatePath`, `blockOnRetryCap`): Tags `empty_success` (exit 0 without issue progress) and `max_turns_exhausted`, tracks per-`(issueId, errorCode)` failures in mode-`0600` `O_NOFOLLOW` state files, and after reaching the retry cap blocks non-`in_review`, non-pending-stage issues with a valid `unblockDescriptor` before posting a `[lead-alert]` comment.
- **Tool-output cap** (`./guardrails`): Exported `capToolOutput()` / `writeSpillFile()` library helpers enforce UTF-8-safe byte caps and spill full outputs to mode-`0600` files under a mode-`0700` run-scoped directory using `O_CREAT | O_EXCL | O_NOFOLLOW`. The adapter does not install a Grok CLI `PostToolUse` hook automatically at runtime; wire these helpers into your host `PostToolUse` hook if you want automatic tool-output capping.

## External Adapter Plugin (`createServerAdapter`)

This package exports `createServerAdapter()` from its Node root entry (`./dist/server/plugin.js`, keeping `./dist/index.js` and `./dist/ui/index.js` browser-safe):

- By default it registers under adapter type **`grok_dynamic`** so it can load alongside the built-in `grok_local` adapter during canary rollouts.
- Override the type with `createServerAdapter({ type })` or `PAPERCLIP_DYNAMIC_ADAPTER_TYPE`.
- Build with `npm ci && npm run build`, then register the package directory with Paperclip via `POST /api/adapters/install` (`{ "packageName": "/abs/path/to/paperclip-dynamic-adaptor", "isLocalPath": true }`).

## Seat Count Settings Plugin (`plugin/` / `goochmakes.seat-ladder`)

- Shared store helpers in `src/router/seat-config.ts` and `src/router/inference-state.ts` manage `seat-config.json` (`version: 1`, `revision`, `updatedAt`, `updatedBy`, `hosts: { "<hostId>": { "seats": 1..16 } }`) with `O_EXCL` locking, `O_NOFOLLOW` symlink checks, atomic temp-file + rename writes (mode `0640`), and `FALLBACK_SEATS = 1` (`seat-config-fallback`).
- All runtime routing, 128k escalation, and `select-local-seat` decisions read host seat counts directly from `seat-config.json` (ignoring legacy per-agent `localHosts[].seats` and CLI `--hosts` `seats` with a one-time warning) and log the resolved store path at startup (`seat-config-store path=...`).
- Build the Paperclip UI/worker plugin bundle with `npm run build:plugin`, emitting `plugin/dist/{manifest.js,worker.js,ui/index.js}`.
- `e2e/throwaway-paperclip.mjs` and `e2e/plugin-smoke.mjs` verify plugin installation, editor allowlist authorization (`editorUserIds`), optimistic concurrency (`409`), query/body `DELETE`, Playwright viewport/tap-target checks, and UI CRUD on an isolated throwaway Paperclip instance (`PAPERCLIP_DEPLOYMENT_MODE=authenticated`).
