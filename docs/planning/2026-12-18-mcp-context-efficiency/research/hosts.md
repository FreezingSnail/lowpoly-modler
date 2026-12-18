# Host access and experiment design

Modler launches a scene helper and an external ACP agent. Its [worker](../../../../src-tauri/src/acp/worker.rs#L618) owns session setup and user prompt dispatch. It does not own the external provider request. A helper-only optimization cannot establish which result representation the host consumes. The desktop runtime must remain usable without a Node installation.

[OpenCode V2 server hooks](https://opencode.ai/docs/build/plugins/server) document a session context hook during the agent loop. [The migration guide](https://opencode.ai/docs/build/plugins/migrate-v1/) distinguishes V2 context editing from older message transforms. V1 declarations were available locally. The repository [documents a V2 test host](../../../desktop-mcp.md#supported-test-host). Neither fact proves that the current host exposes a verifiable MCP origin, both channels or a mutable isolated request copy. Verify a versioned adapter on a synthetic fixture before enabling it. Keep plugin files outside auto-discovered directories. A hosted client with opaque requests stays on canonical JSON. No user config changes during detection.

```mermaid
flowchart LR
  C[Canonical fixture] --> H[Host request probe]
  H --> D{Verified isolated tool view}
  D -->|Yes| P[Format a copy]
  D -->|No| J[Pass through JSON]
  P --> S[Local capture sink]
  J --> S
  S --> R[Sanitized counters]
  L[Matched model sessions] --> U[Provider usage and task results]
  R --> B[Comparison]
  U --> B
```

Use synthetic channel-specific sentinels only in a test tool at the host boundary. Confirm text only, structured only, both, neither or unknown at the outgoing model request, including continuation and repeated history. A hook firing alone proves only hook visibility. Preserve opaque hosts as unknown. Restrict stored observations to [sanitized fields](../../../../scripts/benchmark/event-recorder.mjs#L180), counts and fixture identity. Never store prompts, model messages, tool data, credentials, paths or scene names from live work.

[Existing capture](../../../../scripts/benchmark/specialist-benchmark-live.mjs#L788) can sum absent individual token fields as zero when a step has a tokens object. The new comparison must retain missing per-field observations, partial coverage and actual measured zero separately. [Paired scoring](../../../../scripts/benchmark/five-prompt-paired.mjs) already separates missing, simulated and observed runs. Extend via a versioned format comparison that holds profile constant. A full/compact comparison answers a different question.

Evaluate the host-side [TOON reference implementation](https://github.com/toon-format/toon) against the [working draft and conformance fixtures](https://github.com/toon-format/spec). Verify the exact pinned release supports nested field groups. The [Rust implementation](https://github.com/toon-format/toon-rust) is relevant for a future Rust-owned consumer. Adding it to the standard helper now would put formatting upstream of the only point at which client behavior can be verified.

## Local check

Vitest passed 80 benchmark tests across event-recorder, five-prompt-paired and specialist-benchmark. The summary, paged inspection, changes and schema suites passed 88 of 92 tests. Four existing failures in [sceneSummary.test.ts](../../../../src/scripting/sceneSummary.test.ts#L210) cover missing project identity in the expected object and stale byte totals, tracked in lowpoly-modler-j0q. No real provider measurements were taken.
