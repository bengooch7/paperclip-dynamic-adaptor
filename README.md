# paperclip-dynamic-adaptor

While Paperclip AI already has a built-in Grok Build adaptor, I had some needs it wasn't quite meeting, so I decided to use their custom adaptor system to implement the changes myself. Hopefully someone else will find this custom adaptor useful as well. I have features planned that I will add over time, and I'll update this README as I go.

## Standalone Packaging & Verification

This package builds and tests standalone against published Paperclip `2026.1202.0` dependencies:

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## Dynamic Router Engine (`./router`)

`src/router/` implements a pure, zero-I/O, deterministic multi-provider routing engine (`route(job, snapshot, policy, now)`) generalized across any number of named providers of kind `"local"`, `"subscription"`, or `"credits"`:

- **Stage 1 — Mode & Hard Eligibility Masks**: Enforces `smart`, `sub-pool`, and `local-only` modes; checks local open seats, trajectory-adjusted context caps, and live non-stale `tok/s` for high/critical priority; enforces subscription reserve/429 gates; fails closed on credits whenever sensitivity is `"yes"` or `"unknown"`.
- **Stage 2 — Subscription Pace Multiplier**: Computes 48-hour end-of-cycle decay, locked reserves, linear pace targets, `useExtraCredits`, and tri-state per-agent `ignorePace` / `ignoreReserve` overrides.
- **Stage 3 — Weighted Variable Scoring**: Supports discrete maps and sorted step buckets with per-provider score overrides.
- **Stage 4 — Selection**: Picks the highest-scoring eligible provider (tie-breaking by `fallbackPrecedence`) and selects the best eligible local host.
- **Stage 5 — Fallback & Retry Policy**: Walks `fallbackPrecedence` on all-zero scores, returning `wait` with `cooldownMs` until `maxRetries` is reached, then `hold`.
- **Background Classification Store Reader**: `readCardClassification()` safely loads mode-`0600` metadata-only classification caches (`O_NOFOLLOW`, owner check, no group/world access).

See [examples/router-policy.example.json](examples/router-policy.example.json) for a generic example configuration.
