# Procedural authoring comparison

`procedural-cases.json` defines the comparison matrix: crate, miner and articulated vehicle; compact tools, legal native batches, local generation and live handoff; first build and revision; one cold and five warm observations per cell.

The manifest is not measurement evidence. `procedural-report.mjs` audits a captured JSON report and fails when any required observation or metric is missing. Unavailable cells should be represented with `status: "unavailable"` and a concrete `reason`; they remain open gates. Never fill unsupported token, latency, memory, UI-stall or undo values with zero.

Each observed run should include `runId`, `caseId`, `arm`, `phase`, `temperature`, `status: "observed"`, `provenance`, `geometryDigest`, `reviewDigest` and a `metrics` object with all metric names in the manifest. Digests identify the canonical output and matched review setup. Record host/helper identity and version in the same run document when a real host is used. Keep provider-reported token usage separate from estimates.

```sh
node scripts/benchmark/procedural-report.mjs path/to/captured-report.json
npx vitest run scripts/benchmark/procedural-report.test.mjs
```

`compareNormalizedScenes` checks stable logical part keys, parent, transform, color, vertices and faces across normalized captures. It is intended to reject review mismatches before a performance comparison is interpreted. Camera/view matching and quality review digests still need to be supplied by the capture path.

`node scripts/benchmark/procedural-offline.mjs [output-directory]` compiles the deterministic crate, miner and articulated vehicle packages six times each (one labeled cold, five labeled warm), checks their package digests for repeatability, and sends first-build plus deterministic revision packages through native generated preflight. It records compact JSON package bytes, one zlib stream size, base64 payload size, and ordinary direct native-batch request bytes. These are payload estimates for the intended artifact encoding, not full MCP frame measurements. `compareProceduralPackages` directly compares generated SDK package output and is used by the parity mutation test.

`node --import tsx scripts/benchmark/procedural-editor-iterations.mjs [report.json]` runs actual local EditorSession create, ordinary native paint, A10 preflight/apply, save/reopen, undo/redo, no-op and divergent conflict for one cold plus five warm iterations per fixture. The vehicle case authors an ordinary native animation clip before regeneration and verifies it through regeneration and save/reopen. It never attaches to a desktop host. The captured run is [`procedural-local-editor-sample-2026-12-22.json`](./procedural-local-editor-sample-2026-12-22.json), with all 18 local iteration flows passing. It records no provider token or wall-clock telemetry.

## Measured rollout guidance

Current local cold payload measurements compare generated package encoding against a direct ordinary native batch request:

| Fixture | Commands | Raw package | zlib | Base64 | Native batch JSON |
| --- | ---: | ---: | ---: | ---: | ---: |
| Crate | 2 | 1,053 B | 377 B | 504 B | 881 B |
| Miner | 30 | 117,572 B | 12,589 B | 16,788 B | 115,990 B |
| Articulated vehicle | 11 | 7,428 B | 888 B | 1,184 B | 6,628 B |

These payload sizes show a large local transfer reduction for miner-scale geometry after zlib/base64 encoding. They do not measure how many prompt tokens an agent would spend authoring each path or how render quality compares. Keep the feature opt-in until matched compact-tool, native-batch, generated and configured desktop-host runs provide those measures. The local EditorSession report verifies transaction behavior and preserves an authored vehicle animation clip, not visual parity or Codex/OpenCode host availability.

## Current evidence status

The deterministic fixtures and local editor iteration path run. Real provider token usage, compact-agent versus native-batch authoring, matched visual reviews, UI stalls, memory, configured helper identity, and Codex debug/OpenCode release host evidence remain unavailable. The report auditor keeps those cells missing or unavailable; no live gate is marked as passing.
