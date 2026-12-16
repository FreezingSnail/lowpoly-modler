# Headless authoring for Modler agents

Proposed design, 16 December 2026. The commands and headless file results below describe the proposed interface. The feasibility checks used existing editor modules directly.

An agent should be able to start with a blank scene or a saved project, build and paint a model, key motion, inspect intermediate poses, save an editable project, and deliver an animated GLB. The entire run should work with the desktop app closed and no display, GPU, browser, Vite server, or scene socket. Opening the saved file in Modler should let a person pick up the work at the timeline.

## First release

Start with an opt-in stdio MCP server. An interactive agent can inspect its last change, correct it, and save progress across many calls. Each server owns one isolated project. A launcher chooses the input and output root once. A fresh invocation can resume from any saved archive. The desktop helper keeps its current default behavior.

An MCP client would launch one of these commands with the headless build installed.

```sh
modler-mcp --headless --out ./builds
modler-mcp --headless --input ./builds/run-a1/project-r2.lowpoly --out ./builds
```

The first command starts with the editor's blank template. The second loads an example prior output as a read-only source. Each launch creates a unique private directory under the chosen root, even when several agents start concurrently. The launcher can supply a different root for every asset. A project name or model-generated string never selects a path.

### Example agent session

| Call | What the agent learns or changes |
| --- | --- |
| `inspect_scene({"query":{"kind":"summary"}})` | Read the actual project identity, revision and counts. Establish a fresh session before editing. |
| `get_modeling_reference` | Fetch the existing [rotate-child-group example](../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json). Use its stable group, part and clip IDs. |
| `apply_edits` | Submit the first three commands with `dslVersion: 1` and the inspected `baseRevision`. Inspect the hierarchy, then save the static assembly. |
| `apply_edits` | At the current revision submit the remaining `create-clip` and `animate-rotation` commands. They key one turn over 48 frames. |
| `inspect_scene` | Query `clips`, then `keys` for `example-spin`. Query `{"kind":"spatial","nodeId":"example-forearm","clipId":"example-spin","frame":12}` and compare frames 0, 12, 24 and 48. Expect a quarter turn, half turn and return to the starting orientation. |
| `save_project({"baseRevision":2})` | If the two batches landed at revision 2, expect `outcome: "saved"`, `savedRevision: 2`, `dirty: false` and a receipt for `run-a1/project-r2.lowpoly`. |
| `export_scene({"baseRevision":2,"mode":"model-with-animations"})` | Write `run-a1/animated-r2.glb` from the same committed document. Confirm the artifact revision and byte count. |

The agent should save after useful milestones. An interrupted run loses edits since its last successful save. Reopen in a fresh process, inspect again, and resume from the stored IDs. Revisions, cursors and preview digests are session-local. A reopened archive can start at revision zero.

## Implementation boundaries

1. **Keep one editor implementation.** A Node entry point owns an [EditorSession](../../src/editor/session.ts), [ProjectLifecycle](../../src/editor/projectLifecycle.ts) and [createLiveEditorApi](../../src/scripting/liveEditorApi.ts). Start with [createTemplateDocument](../../src/editor/projectTemplates.ts) or [decodeProjectArchive](../../src/storage/projectArchive.ts). Use `inspect`, `inspectDetails` and `executeAsync` for the same validation, geometry budgets, transaction semantics, painting, animation, linking and diagnostics as the editor. The host supplies generation, saved baseline and save hooks. Keep React, Tauri invocation and browser bridge initialization outside the entry point.
2. **Reuse MCP discovery and validation.** Add an explicit headless profile to [modler-mcp](../../src-tauri/crates/modler-mcp/src/lib.rs) and a child-process implementation of `SceneTransport`. The [launcher](../../src-tauri/crates/modler-mcp/src/main.rs) starts one version-matched Node worker over private pipes. Reuse the [bounded framing](../../src-tauri/crates/modler-scene-ipc/src/lib.rs) and agree on protocol version and supported operations before serving requests. Keep MCP stdout clean and diagnostics on stderr. Ship built JavaScript and declare a tested Node version for the initial checkout release. Test from outside the repo. The desktop installation keeps its existing Node-free setup.
3. **Advertise only working operations.** Offer the five tools above. Share the generated DSL, inspection schema and offline reference. Filter unsupported commands such as worker-dependent `weld-parts` from headless discovery, examples and reference results. Reject unsupported calls and mixed batches before mutation, including commands inside chunks. Match the headless instructions, input schemas, dispatch checks and file result handling. Keep desktop picker, inline resource, oversized export and diagnostic contracts intact.
4. **Keep file delivery local.** The Node process writes bytes directly. MCP returns metadata only. Give the headless profile its own file result validation, since desktop export expects a blob or picker outcome. Start with `model-with-animations` and `model-only`. Leave shared-rig animation libraries for a follow-up with explicit rig and clip eligibility tests. All authored clips remain in the editable archive.

## Saving, failure and recovery

- Serialize requests against one committed document. Require a fresh summary or full inspection after startup. Check every write's supplied revision at execution time. Preserve ordinary stale and invalid batch results. Never silently retry an edit or attach to a running desktop instance. Bound requests, queue depth, inspection pages and execution time. On worker failure end the session and report that any in-flight write needs verification.
- Use `saveActiveProject` to pass the pinned document and revision to `ProjectLifecycle.saveProject`. Encode with `encodeProjectArchive`. Advance the saved baseline only after successful publication. A GLB export uses [parseSceneExportRequest and buildSceneGlb](../../src/scripting/sceneExport.ts) after checking the pin. Export leaves dirty state unchanged. A failed GLB leaves the native save usable.
- Accept only a launcher-selected regular native input file. Bound input bytes, expanded ZIP contents and decoded texture dimensions before large allocations. The current archive decoder calls `unzipSync`, so an on-disk byte limit alone is insufficient. Reject invalid input before readiness and keep the original untouched.
- Use generated filenames inside the private run directory. Write a unique sibling temporary file, flush, close and publish atomically without replacing unrelated files. Reject symlink substitution and existing unexpected destinations. Return `artifact` with `relativePath`, `revision`, `byteLength` and `sha256`. Repeated delivery for the same revision and mode verifies the prior file against its receipt and returns that receipt. A missing or changed artifact reports a conflict. Never return absolute paths or raw filesystem exceptions.
- A save succeeds only on `outcome: "saved"`. Preserve useful failures for stale revision, unsupported operation, malformed input, output conflict, size limits and write failure. Failed writes leave prior files and saved baseline intact. On EOF release the child and clean up temporary files. Keep published files and avoid an implicit final save.

## Evidence and remaining risk

Direct Node probes exercised production TypeScript using the checkout's `tsx` loader.

- The rotating arm succeeded as one batch at revision 1. Replaying the stale batch failed. Encoding and decoding preserved two groups, one part and five keys. The reopened frame-12 Y quaternion represented 90 degrees.
- The two-batch workflow above also ran through the save hook. Separate files reopened with the same parts, zero clips at revision 1 and one clip at revision 2. The four sampled orientations matched the expected turn. Both saves cleared dirty state.
- The [painted flame fixture](../../src/scripting/flameFixture.ts) saved to a temporary file through the lifecycle hook at revision 5. Reopening preserved all four animation tracks and the texture by deep equality. The reopened document had seven parts. The temporary project was removed after the check.

Plain Node GLB export failed on missing `FileReader` for the arm and missing `document` for the flame. With the existing [Godot round-trip test adapters](../../scripts/godot-roundtrip/pipeline.ts), both animated GLBs passed `gltf-validator` with zero errors and warnings. Those adapters include a fixed-size image placeholder and empty drawing methods. Build a production adapter for the exporter's actual binary reads and PNG operations, isolated to the worker. Verify channel values, orientation and dimensions against desktop exports. Structural validation alone cannot establish that painted images look right.

## Delivery and acceptance

| Increment | Exit test |
| --- | --- |
| 1. Headless document and save | Run the arm and flame without DOM globals. Save static and animated revisions, restart from the files and compare hierarchy, pivots, textures, clips, loop settings, keys and sampled world transforms. A failing final command in a batch leaves revision and document unchanged. |
| 2. Agent access | Through real stdio with no desktop socket, discover the supported tools, fetch the example, edit, inspect and save. Run two agents in parallel with identical project IDs and separate results. Verify stale requests, malformed input, worker exit, disk failures and retry behavior. Confirm the default desktop catalog and picker tests still pass. |
| 3. Animated GLB delivery | Export both fixtures, a static model and a painted project above the inline threshold. Validate GLB structure, embedded PNGs and animation samples including keyed scale. Compare with native playback, and open and edit a headless archive in desktop Modler. Deliver a tested client launch configuration and a short agent recipe. |

Run the focused Node and Rust suites plus `npm run typecheck`, `npm run mcp:schema:check`, `npm test` and `npm run build` during implementation. Add a clean, display-free launch test for the distributed worker.

Later, a one-shot CLI can feed batches to the same session host. A separate optional renderer can provide PNG views and frame sheets through [renderScenePng](../../src/scripting/sceneRender.ts). V1 uses numeric pose, bounds and intersection checks. Those checks cannot judge silhouette, lighting or visual appeal.
