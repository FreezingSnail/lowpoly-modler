# Native command feasibility

The prior [archive proposal](../../2026-12-21-procedural-component-handoff.md) proved that a remapped document can land in one history entry. The later review found that a degenerate face with three copies of one vertex ID survives document validation and archive round-trip. The new path needs [generated mesh checks](../../../../src/editor/generatedMesh.ts) on both sides. The [add-mesh declaration](../../../../src/scripting/editBatchDeclarations.ts) defines the supported geometry. Per-part replacement already guards painted or bound targets.

## Reproduction on 21 December

I read the standalone BIT archive through [load.mjs](../../../../scripts/headless/load.mjs) and tested in memory. Emit seven parent-first create-group commands, then 162 add-mesh commands with explicit IDs, names, local transforms, indexed vertices and loops with RGBA. Use three chunks of 64, 64 and 41 commands. Call [createLiveEditorApi](../../../../src/scripting/liveEditorApi.ts) against a blank EditorSession.

| Observation | Result |
| --- | --- |
| Geometry | 8,944 faces, 10,415 vertices, 19,521 parts + faces + vertices |
| Commands as a JSON array | 974,853 UTF-8 bytes, 75,063 after zlib |
| Full v1 transaction including chunks and revision zero | 974,941 UTF-8 bytes, 75,131 after zlib |
| Independent ordinary applies | Three revisions. Groups, part transforms, ordered positions, indexed loops and colors matched after normalizing mesh IDs. |
| Single transaction preflight and apply | Both rejected at `chunks[2].commands[39].faces` with `expansion-budget-exceeded` at 8,934 accumulated faces. Zero parts committed, revision zero. |

The [transaction engine](../../../../src/scripting/editBatchTransaction.test.ts) already supports four chunks of 64 with shared accounting. Compression addresses the [512 KiB frame limit](../../../../src-tauri/crates/modler-scene-ipc/src/lib.rs). It cannot change the [8,192 aggregate face limit](../../../../src/scripting/editBatchDeclarations.ts). Use a narrow generated-geometry profile and retain all ordinary limits. Count final envelope bytes and measure on the actual host. These figures do not establish agent token or latency savings.

```mermaid
flowchart LR
  G[Generator] --> C[169 native commands]
  C --> O[Three ordinary applies]
  O --> H[Three history entries]
  C --> T[One chunked transaction]
  T --> B[Current shared face budget rejects]
  T --> P[Proposed bounded geometry profile]
  P --> U[One history entry]
```

The local BIT archive is an observation, never a required test dependency. Build redistributable fixtures from deterministic code. The earlier procedural epic lowpoly-modler-d3m and headless task lowpoly-modler-y6fo.12 already shipped foundational pieces.
