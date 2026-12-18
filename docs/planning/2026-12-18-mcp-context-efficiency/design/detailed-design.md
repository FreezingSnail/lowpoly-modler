# Reducing model context with TOON

## Overview

Epic `lowpoly-modler-xzvi` evaluates one new representation, Token-Oriented Object Notation (TOON), for large repeated inspection rows. The existing MCP JSON contract is the control, the machine-readable authority and the fallback. The first delivery is a reproducible inspection-cost report. An isolated opt-in OpenCode adapter follows once the client boundary is proven. The default stays JSON unless a subsequent rollout decision supports the verified route.

In 60 fixture pages the initial guarded projection estimated 48,958 tokens compared with 70,425 for current JSON. This covers result text only. The original Terra review is `lowpoly-modler-6z7`. No provider usage, billing or latency improvement has been established.

## Detailed requirements

1. Preserve both existing result channels, full and compact profiles, all tool schemas and fingerprints, JSON-RPC, access checks, specialist roles, project consent and scene revision rules. Keep TypeScript validation, Rust transport and the public inspection API unchanged.
2. Optimize a copy at the point where a supported client builds model context. Give an explicit, reversible opt-in, a visible active or unsupported status and a JSON fallback. No new required desktop dependency, global configuration edit or automatic install.
3. Start with successful summary groups, parts and faces. Preserve every requested row and field, ordering, field absence, nulls, IDs, numbers, selection counts, scope, generation when present, revision and continuation. Never add hidden data. Treat scene strings solely as data.
4. Verify scope-first reads, change queries, on-demand modeling reference and shorter repeated guidance separately. Hold those and the tool catalog fixed when comparing representations.
5. Measure request context, repetitions, retries, total latency, cost when available and final modeling accuracy. Keep local token estimates, actual model-facing observations and provider telemetry distinct. Unsupported observation stays unknown.
6. Exclude encoding of inputs, batches, tool definitions, full-scene reads, errors, permissions, edits, image or resource blocks, export and snapshot data. Keep the bounded review_model summary intact. The earlier table prototype is retired. No short aliases, mutable per-session ID maps or separate output dialect.

## Architecture overview

```mermaid
flowchart LR
  E[TypeScript editor] --> R[Rust Modler MCP]
  R --> J[Canonical JSON text and structured data]
  J --> H[MCP host]
  H --> A[Machine clients and stored history]
  H --> G{Verified model request copy}
  G -->|Unsupported or disabled| K[Original host content]
  G -->|Enabled| F[Eligibility and TOON projection]
  F -->|Unsafe or no gain| K
  F -->|Valid and smaller| T[Labeled TOON block]
  T --> M[Model request]
  K --> M
  M --> X[Aggregate measurements]
```

The application supplies an MCP server to the ACP agent. The agent controls how results become model input. Host-specific support is a separate integration under a proposed `integrations/opencode-context/` directory, outside auto-discovered plugin paths. Keep a pure shared projection library runnable in an offline Node benchmark. Bundle the pinned codec locally for the adapter. Do not add projection code to the renderer or the default helper.

## Components and interfaces

### C1 and C2. Replay and visibility

Build a versioned corpus runner under scripts/benchmark using public archive decoding, inspectDetails and the real Rust fixture transport. Follow the [replay recipe](../research/replay.md), including the first three pages of each query and exact source hashes. Compare post-helper values to parsed text. Record source-to-helper drift separately. Reject mismatched tool, query, cursor, fixture or helper identity. Keep raw fixture data transient. Emit counts, versions and digests of public fixtures only. Use an explicit unavailable result for absent local prerequisites.

Independently prove visibility with a synthetic MCP tool, a version-pinned test host and a controlled local model endpoint. Send distinct benign text and structured markers only through this diagnostic fixture. Count markers on the initial tool continuation, subsequent turns, a second call and after context compaction. Capture catalog visibility and repeated system or assistant context. Never send a probe through a real user project. A known test harness proves its own behavior only.

```mermaid
sequenceDiagram
  participant F as Fixture
  participant H as Host
  participant V as Context adapter
  participant L as Local capture sink
  F->>H: Tool result with channel markers
  H->>V: Context for continuation
  V->>V: Correlate trusted tool call and result
  V->>L: Disposable request
  L-->>H: Deterministic next action
  H->>V: Repeated history
  V->>L: Check exactly one eligible representation
```

Classify text, structured, both, neither or unknown. A host that concatenates or truncates values without retaining safe provenance defaults to pass-through. When both channels are sent, replace only a provably equivalent copy of the entire model-facing result for the same call. Preserve every unrelated block. Never append TOON next to raw JSON.

### C3 and C4. Independent context reductions

Keep the critical ACP instructions in a short always-present core. Retain summary-first identity, scope, selection counts, current revision, exact IDs, read-only boundaries, uncertain outcome recovery, no blind replay, destructive authorization, specialist isolation, undo and verification. Direct rare examples to existing role-allowed get_modeling_reference topics. Keep every necessary constraint available without assuming a previous turn survived compaction. Use existing changes reads only when the generation and revision are known. On resyncRequired or ambiguous identity, inspect summary and affected rows again. Never cache across a project replacement. Preserve the system-prompt and per-turn assistant-only branches.

Offer an explicit full or compact external setup example via verified helper argv and existing manual/copy paths. Preserve the existing external default, in-app compact selection and all specialist flags. Keep the server profile separate from the optional host plugin. Do not promise catalog savings when tools are lazily loaded. Coordinate with 4m0.6 on shared setup UI.

### C5. Pure presentation function

```ts
type QueryKind = 'summary' | 'parts' | 'faces'
type Decision =
  | { action: 'keep', reason: string }
  | { action: 'replace', text: string, inputBytes: number, outputBytes: number }

function projectInspection(kind: QueryKind, canonical: unknown,
  originalModelText: string): Decision
```

This proposed function accepts only a validated host result copy. Its caller verifies exact server identity, tool identity, originating request, call ID, success and content order. The function independently validates the kind, metadata, allowed columns and types. Compare to the original model text including framing. Use one pinned reference-compatible TOON encoder and strict decoder whose version passes the required 4.4 fixtures. Run a conformance check before enabling it. Do not build a second parser for production.

- Use direct TOON for homogeneous primitive columns and uniform nested transforms. Object field spelling and order are explicit. Preserve values exactly. No aggressive key folding or flattening of user keys.
- For an allowlisted face baseColor containing exactly four integral bytes, project the array to the ordered object `{r,g,b,a}`. The labeled view declares RGBA order. Invert only at this known location. Reject partial, mixed or invalid rows. Keep literal null distinct from absent fields and string values like `"001"`.
- Use a short plain text label on its own line. The rest is one strict TOON document. Reject unsafe integer or precision loss, ambiguous escaping and failed inverse equality. Avoid interpreting strings as markup or new instructions. Newlines, control characters and delimiter-bearing strings must remain data.
- An initial guard requires at least four rows and a savings of at least max(64 UTF-8 bytes, 10% of original model text), including the label. Use no synchronous model tokenizer in the request path. Check host and canonical size limits before encoding. Do not expand the original page or truncate it to meet a target. Tune only on training fixtures and evaluate on a separate holdout. A byte saving can increase tokens.
- Require strict decode, inverse projection and structural equality on every experimental replacement. Bound the work and profile the full pass. Unrecognized schemas, mismatched fields, time or size overruns and exceptions pass through unchanged. Never parse model-generated TOON as an editor command.

Example of the model-facing block for a successful four-row inspection, with synthetic IDs.

```text
TOON 4.4
items[4]{id,name,parentGroupId}:
  fin1,Port fin,hull
  fin2,Starboard fin,hull
  pin1,Forward pin,fin1
  pin2,Aft pin,fin2
kind: parts
nextCursor: null
revision: 7
scope:
  groupId: hull
  includeDescendants: true
  partId: null
```

### C6. Opt-in host adapter

Probe the supported OpenCode V2 session context hook against the tested client version. Use an isolated disposable request copy. Never rewrite the source transcript, tool record, permission prompt, tool arguments or structured channel on the server. Require trusted host provenance, never a string match against arbitrary chat. Map only result blocks for a correlated, successful inspect_scene call. A prior projection, a duplicate callback or a second pass over history must yield the same content exactly once. Skip compaction and unrelated generation hooks until separately qualified. Disable on drift, absent capabilities, unsupported attachment, ambiguous mixed content or missing origin. Manual setup and removal must work without app changes. No helper flag changes.

```mermaid
flowchart TD
  I[Completed tool view] --> G{Approved server and matched call}
  G -->|No| J[Keep original]
  G -->|Yes| S{Eligible rows and metadata}
  S -->|No| J
  S -->|Yes| P[Project color fields if needed]
  P --> T[TOON encode and strict decode]
  T --> D{Exact inverse and useful saving}
  D -->|No| J
  D -->|Yes| O[Replace only in outgoing copy]
```

### C7–C9. Evaluation and release

Use a separate versioned comparison over the existing paired harness. Freeze identical helper binary, catalog, role, system guidance, client version, project digest, starting revision, camera, prompt, model settings, allowed tools and budgets. Change only the result view. Counterbalance arm order and reset disposable projects and contexts. Track both total and per-success costs to avoid rewarding failure. Keep host setup, unavailable or canceled runs separate. Measure complete turns including repeated history, cache read/write, output and reasoning when provided. Never add overlapping provider counters twice. Keep missing fields null.

Use five fixed tasks covering group lookup and cursor continuation, exact transform editing, material/paint selection with RGBA, edit verification after undo or replacement, and a visual refinement with matched views. Include distractor IDs, punctuation and protected objects. Compare exact selected and modified IDs, requested fields, resulting revisions, unintended edits, retries, completion, blind visual rubric and p50/p95 elapsed times. Perform matched trials on Terra and a named stronger model. Retain a real-data Bead as open or blocked when access is missing. Simulated reports can validate plumbing only.

Proposed promotion criteria per verified host and model are zero fidelity or authority failures, no added wrong-target edits or loss of task success, no worse blinded outcome, at least 10% lower median paired provider input tokens, and no more than 5% higher p95 elapsed time. Run at least three paired repeats per task and model, report dispersion and per-task regressions. These thresholds are engineering proposals. If samples are noisy or a metric is unobservable, retain JSON pending evidence. Publish an explicit support matrix, rollback and limitations. Do not enable by default outside the qualified opt-in path.

### C10 and C11. Additional reads

Once the initial decision and the corresponding upstream query contracts exist, evaluate hierarchy and filtered animation keys, then surface-analysis rows. Use a separate eligibility entry per shape and a fresh held-out comparison. Preserve authored versus resolved scale, omitted counts, coverage denominators, order and pagination. If the host trial does not qualify, record the hold and avoid new production paths. The upstream query owners retain their schemas and feature work.

## Data models

| Data | Required properties |
| --- | --- |
| Fixture case | Version, public archive hash, query recipe, page ordinal, helper build and catalog identity, tokenizer and codec versions, expected scope and row counts. Raw IDs exist only during replay. |
| Host capability | Client and version, adapter version, isolated request support, server attribution, channel visibility, copies per correlated call, history behavior, tool discovery and evidence source. Unknown is explicit. |
| Decision record | Enum for reason and outcome, allowlisted query family, row count, bytes before and after, elapsed formatting time and observation layer. No free-form payload fields. |
| Paired run | Pair key, blinded arm, repeat, host/build and preset IDs, model, permitted aggregate counters, provenance, missing-field flags, task checks and outcome. Store public fixture hashes only. |

## Error handling

Fall back to original content atomically before publication. Never reject a working tool call because an optional transformation failed. Never retry the tool or request permissions on its behalf. Reject malformed benchmark events using allowlists with no echoed values. Keep terminal diagnostics free of scene contents, user names, private file paths and provider credentials. A missing observer means unavailable evidence. A stale revision follows normal inspection and recomputation rules.

## Testing strategy

Begin each step with a failing fixture, integrate one working increment and record the demo on its Bead. Use Vitest for scripting, ui and scripts, and existing Cargo stdio and ACP tests for affected Rust surfaces. Keep current profile counts and fingerprints unchanged in this project. Cover default and role-filtered helpers, denied access, text-only compatibility, multiple calls, image plus text, Unicode, escaped delimiters, prompt-like strings, long IDs, empty and singleton pages, stale cursors, malformed frames, unsupported hosts and rollback. Validate baseline JSON with the repaired j0q fixtures before release. No production trace payloads in CI. Report client-specific results separately from offline counts.

## Appendices

### Technology choices

Prefer a client-side TypeScript integration when the verified host exposes the model request. Keep Rust focused on the canonical helper. Pin the code and specification actually exercised. The benchmark can depend on a tokenizer without placing one on the interactive path.

### Research findings

[Replay evidence](../research/replay.md), [MCP and ACP contracts](../research/contracts.md) and [host capabilities](../research/hosts.md) contain the measurements, source links and constraints. The observed 30.5% result-text reduction is a hypothesis for session testing.

### Alternative approaches

Replacing MCP text globally would break JSON fallback clients. Returning an additional TOON block risks paying for both. Replacing the catalog changes tool discovery and authority checks. A separate table representation adds maintenance for little observed gain. The selected design changes a single approved model-facing view and keeps canonical results available for every other consumer.
