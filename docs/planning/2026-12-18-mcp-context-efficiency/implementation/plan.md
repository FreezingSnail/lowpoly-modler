# Implementation plan

## Delivery checklist

Every row is a filed increment. Beads is authoritative for status and dependency changes. Use `bd ready --parent lowpoly-modler-xzvi` to see the current starting points. Follow the [design](../design/detailed-design.md) and attach evidence to the owning issue.

| Step | Bead | Priority | Requires | Outcome to verify |
| --- | --- | --- | --- | --- |
| C1 | `lowpoly-modler-xzvi.1` | P0 | Ready at filing | Replay Modler inspections and report canonical JSON context costs |
| C2 | `lowpoly-modler-xzvi.2` | P0 | Ready at filing | Verify which Modler results and catalog data reach each client’s model request |
| C3 | `lowpoly-modler-xzvi.3` | P1 | Ready at filing | Reduce repeated ACP guidance and direct agents to scoped reads |
| C4 | `lowpoly-modler-xzvi.4` | P1 | Ready at filing | Offer a verified compact catalog option for external MCP setup |
| C5 | `lowpoly-modler-xzvi.5` | P0 | C1 | Encode eligible inspection pages as reversible TOON with JSON fallback |
| C6 | `lowpoly-modler-xzvi.6` | P1 | C2, C5 | Pilot opt-in TOON on verified OpenCode model requests |
| C7 | `lowpoly-modler-xzvi.7` | P1 | C2, C5 | Score matched JSON and TOON modeling runs with missing telemetry preserved |
| C8 | `lowpoly-modler-xzvi.8` | P1 | C6, C7 | Measure real Terra and stronger-model task outcomes with TOON enabled and disabled |
| C9 | `lowpoly-modler-xzvi.9` | P1 | C8, lowpoly-modler-j0q | Publish the TOON support decision and verify rollback per host |
| C10 | `lowpoly-modler-xzvi.10` | P2 | C9, lowpoly-modler-4m0.1 | Qualify TOON for hierarchy pages and filtered animation keys |
| C11 | `lowpoly-modler-xzvi.11` | P2 | C9, lowpoly-modler-4m0.4 | Qualify TOON for repeated surface and material analysis rows |

```mermaid
flowchart LR
  C1 --> C5
  C2 --> C6
  C5 --> C6
  C2 --> C7
  C5 --> C7
  C6 --> C8
  C7 --> C8
  C8 --> C9
  J[Summary fixture repair j0q] --> C9
  C9 --> C10
  C9 --> C11
  G[Hierarchy and keys 4m0.1] --> C10
  S[Surface analysis 4m0.4] --> C11
  C3[Independent ACP guidance]
  C4[Independent catalog setup]
```

C1 and C2 establish which data can be reduced and observed. C3 and C4 can ship independently. Keep their configuration constant in each C8 pair. C5 is the only new encoder integration. C6 and C7 can proceed in parallel once C2 and C5 are available. C8 requires real authorized access and a supported client. If unavailable, keep the measurement issue open with the recorded gap. JSON remains active. C9 governs qualification and rollback. C10 and C11 require their separate upstream schemas and do not duplicate query development.

Test the current failure or baseline before each change. Keep real and simulated reports separate. Run the affected suites and a working demonstration in each step. Avoid touching user settings or real projects during fixture testing.

## C1. Replay Modler inspections and report canonical JSON context costs

Make the 60-page result baseline reproducible without a live editor or model. Start from the existing checkout.

**Test first.** Use Vitest and modler-mcp stdio fixtures for Garden, Colony, Abyss, a small control, stale cursors, changed hashes and missing prerequisites. Compare the two emitted JSON channels. Explain pre-helper number drift. Track the existing summary repair in lowpoly-modler-j0q.

**Implementation.** Build a versioned scripts/benchmark runner following research/replay.md with createLiveEditorApi, EditorSession and the real modler-mcp fixture transport. Verify source, binary, initialize and catalog identities. Record text, structured, envelope and tool-list bytes independently. Pin a supported offline tokenizer and its vocabulary digest. Print aggregate observations only.

**Acceptance.** Regenerate the 60 pages and 2,445 rows or report a versioned, explained drift. Show query totals, fixture provenance and unavailable fields. No raw scene payloads, production socket or provider usage claims.

**Demo.** Run the report offline, drill into a face projection, then change a fixture hash and show rejection.

## C2. Verify which Modler results and catalog data reach each client’s model request

Find a supported client boundary where one model-facing copy can be changed safely. Start from the existing checkout.

**Test first.** Test text, structured, both, neither, deferred discovery, unknown and opaque hosts. Cover duplicate names, truncated replies, mix of image and text, missing provenance and fake credentials. Verify a hook event alone cannot mark a provider request observed.

**Implementation.** Add a disposable host probe and controlled local model sink under scripts/benchmark. Use a diagnostic fixture with distinct text and structured markers. Correlate by trusted server and call identity. Count both channels, catalog visibility and history copies on first continuation, subsequent turns and compaction. Extend sanitized event handling with a versioned aggregate schema.

**Acceptance.** Emit version-specific capability and visibility results with exact observation layer or explicit unknown. Verify canonical machine data and history survive untouched. Never record prompts, payloads, private paths or secrets.

**Demo.** Run two simulated client shapes, then probe an isolated OpenCode host or document its exact unsupported capability. Show channel and repeat counts.

## C3. Reduce repeated ACP guidance and direct agents to scoped reads

Lower recurring context costs independently of result formatting. Start from the existing checkout.

**Test first.** Extend src-tauri/tests/acp_scene_ticket.rs and relevant ACP lifecycle/specialist suites. Test two turns, resumed or compacted history, no access, unavailable reference, stale revision, changed generation and undo. Use sceneChanges.test.ts and role-aware reference tests.

**Implementation.** Shorten src-tauri/src/acp/scene-instructions.md and use existing get_modeling_reference topics for infrequent details. Preserve worker.rs system prompt and assistant-only fallback branches. Retain consent, destructive safeguards, role boundaries, revision and uncertainty rules. Recommend field projections and changes with known generation plus resync recovery. Keep necessary rules on every required turn.

**Acceptance.** Report reduced instruction bytes and local token estimate against 10,981 bytes and about 2,316 tokens. Required guidance remains effective on both capability branches. No extra default full inspection, weaker safety rule or repeated uncertain edit.

**Demo.** Compare a two-turn find-and-paint task and a stale-project refresh with both ACP capabilities. Show which instructions and scoped calls were used by count only.

## C4. Offer a verified compact catalog option for external MCP setup

Let users select the existing compact catalog independently of any TOON integration. Start from the existing checkout.

**Test first.** Extend agentAccess.test.ts, Rust setup and stdio profile tests. Cover paths with spaces, escaping, no clipboard, missing helper, role configuration, reconnect and fingerprint mismatch. Verify catalog wire bytes separately from model exposure.

**Implementation.** Use src-tauri/src/mcp_setup.rs and src/ui/agentAccess.ts with AgentAccessPanel.tsx to offer explicit full or compact startup examples. Align manual fields, clipboard and diagnostic identity. Preserve external full and in-app compact defaults, specialist arguments and role enforcement. Coordinate setup layout with lowpoly-modler-4m0.6.

**Acceptance.** Displayed and copied commands agree, select the actual named catalog and preserve flags. No silent config writes, tool additions or TOON-dependent defaults. Describe unknown host catalog loading accurately.

**Demo.** Copy each example in a test harness, initialize the helper and compare tool names, fingerprint and measured catalog bytes.

## C5. Encode eligible inspection pages as reversible TOON with JSON fallback

Make TOON the only new result representation and quantify its performance against the original JSON text. Integrate with C1.

**Test first.** Run official relevant conformance cases and test numeric-looking IDs, control characters, delimiters, Unicode, nested transforms, null versus absent, color order, round-off, mixed rows, empty/singleton pages, oversized first row and corrupt input. Use a held-out project and compare all metadata, IDs, values, cursor and row order.

**Implementation.** Build a pure adapter and connect it to C1 replay. Pin a tested TOON release with 4.4 nested-field support. Allow only summary groups, selected part fields and selected face fields. Map valid RGBA arrays to ordered named components and back. Include the label, strict round-trip check and size guard. Pass original text through on any ambiguity, failure or insufficient reduction.

**Acceptance.** Every transformed result decodes and inverts exactly to the helper value. Unsupported inputs remain identical. Report per-family token estimates, worst regressions, conversion time and memory including label and guard. No additional format implementation or runtime tokenizer.

**Demo.** Replay summary, transforms, face colors and a singleton. Show exact reconstruction and reduction, then cause a decode failure and show unchanged JSON.

## C6. Pilot opt-in TOON on verified OpenCode model requests

Demonstrate one eligible model-facing representation with unchanged MCP and stored results. Integrate with C2 and C5.

**Test first.** Use the local sink to compare off and on across tool continuations, multiple servers, lookalike calls, repeated history, compaction and disable. Assert unchanged stdio, structuredContent, stored history, tool-call IDs, cancellation and machine paging. Test malformed and incompatible plugins.

**Implementation.** Package the C5 adapter separately under integrations/opencode-context outside automatic discovery. Use a verified V2 session context hook only on a disposable copy and only with C2-supported call attribution. Preserve other clients, roles, images, errors and writes. Make enable, status and removal explicit. Keep unsupported versions on pass-through.

**Acceptance.** On a verified client the outgoing request carries one labeled result and no duplicate JSON for each eligible call. Disabled, uncertain and unsupported paths stay unchanged. If no host qualifies, publish a reproducible unsupported report and keep production off.

**Demo.** Toggle in an isolated profile, inspect and page a painted part, then verify ordinary JSON with the adapter removed. Show sanitized request evidence or the specific host limitation.

## C7. Score matched JSON and TOON modeling runs with missing telemetry preserved

Produce comparable task reports without confusing replay estimates, provider usage and output quality. Integrate with C2 and C5.

**Test first.** Exercise labeled synthetic and unavailable pairs, zero versus missing fields, incomplete step_finish data, counter overlap, changed model, host, helper and scene identity, unequal budgets, leaked event fields and extra calls. Run existing benchmark Vitest suites.

**Implementation.** Add a format-specific runner beside scripts/benchmark/five-prompt-paired.mjs and reuse event-recorder and specialist scoring practices. Fix the compact profile, guidance and scenario per pair. Track actual exposure, input/output/cache fields separately, repeated history, task errors, retries, timing and blinded model quality. Keep existing full/compact and role fixtures readable.

**Acceptance.** A simulated report distinguishes observed, estimated, partial and unavailable metrics. Invalid pairs cannot produce winners. Reports include success, wrong IDs, protected state, matched views and cost per success. No provider calls in fixture tests.

**Demo.** Score a matched example and an apparent token win containing an incorrect edit. Show the latter rejected and missing token data displayed as unknown.

## C8. Measure real Terra and stronger-model task outcomes with TOON enabled and disabled

Determine whether context savings survive complete modeling sessions and preserve accuracy. Integrate with C6 and C7.

**Test first.** Check actual outgoing representation, exact targets, transform, paint, stale recovery, revisions, protected properties, undo, final render digests and blinded quality. Validate counter coverage and report dispersion, p50/p95 latency, input, cache, retries, errors, cost and failure classes.

**Implementation.** Use the C6 verified opt-in path and C7 scoring on authorized disposable projects. Run the same five tasks for Terra and a named stronger model with at least three matched repetitions each, alternating arm order. Freeze host, helper, catalog, instructions, tools, budgets, seed and camera. Keep lowpoly-modler-dtw.19 as the separate catalog comparison.

**Acceptance.** Deliver at least 30 matched pairs across both models with sanitized evidence, clear exclusions and per-task deltas. Missing access or an unsupported host must be reported as blocked with actual attempts and no claimed winner. Synthetic data cannot close this work.

**Demo.** Show a completed pair from inspection through final verification and the measured comparison across tasks with regressions visible.

## C9. Publish the TOON support decision and verify rollback per host

Ship only verified opt-in paths and keep JSON on unqualified combinations. Integrate with C8 and lowpoly-modler-j0q.

**Test first.** Run default, opt-in, disabled and unsupported stdio and host scenarios. Verify full/compact fingerprints, normal paging, role restrictions, no plugin dependency in the desktop bundle, repaired summary baselines, rollback after upgrades and malformed result fallback.

**Implementation.** Apply the design thresholds independently per model and client version. Publish the support matrix, evidence, opt-in and removal instructions in docs/desktop-mcp.md and adapter docs. Preserve ordinary helper setup and external defaults. Remove rejected runtime wiring or isolate it to the benchmark.

**Acceptance.** Provide an explicit adopt or hold decision with measured quality, input-token and latency evidence. Never promote when parity, sample coverage or threshold checks fail. Normal JSON workflows remain usable without plugin installation.

**Demo.** Show the support report, reproduce one qualified or held decision and return a disposable client to canonical behavior.

## C10. Qualify TOON for hierarchy pages and filtered animation keys

Evaluate additional uniform read types once hierarchy and key filtering have stable contracts. Integrate with C9 and lowpoly-modler-4m0.1.

**Test first.** Compare nested groups, mixed authored scale, sparse key sets, duplicate frame values on different targets, multipage data, stale cursor and absent IDs. Run exact key retrieval on a held-out clip and the matched client path.

**Implementation.** Use the upstream group and key readers unchanged. Extend corpus, scope validation and reversible TOON eligibility only for shapes supported by the qualified adapter. Keep authored versus resolved scale, pivots, parents, node filters, generation when present, clip identity and cursor order.

**Acceptance.** Enable only proven families with exact decoded values, unchanged tool behavior, useful measured savings and correct target retrieval. If C9 held adoption, keep JSON and record that disposition with replay results.

**Demo.** Locate one nested animated target and its exact keys across pages and compare the selected frame values and total context.

## C11. Qualify TOON for repeated surface and material analysis rows

Reduce eligible surface inspection costs while retaining denominators and omitted evidence. Integrate with C9 and lowpoly-modler-4m0.4.

**Test first.** Compare shared sheets, unmapped solids, overrides, missing normals, degenerate faces, emissive materials and paged results. Verify full inverse equality and task answers on a fresh scene.

**Implementation.** Consume the existing surface-analysis contract after lowpoly-modler-4m0.4. Evaluate stable row families with the C5 codec. Keep material IDs, shared sheets, base RGBA, mapped area, coverage flags, top colors, omitted rows and completeness intact. Skip heterogeneous unproven shapes and all binary data.

**Acceptance.** Report per-shape cost and correct material and coverage decisions. Only qualified shapes may transform. Preserve JSON and document a hold for unqualified clients or negative comparisons.

**Demo.** Find an unprotected surface and its coverage denominator. Show the same answer and omitted counts under ordinary and eligible views.
