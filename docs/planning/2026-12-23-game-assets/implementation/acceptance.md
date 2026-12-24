# Verification and release criteria

Use this matrix with the [delivery plan](plan.md). These are proposed acceptance requirements. The [research note](../research/findings.md) records what has actually run. The probe is not a production exporter.

## Fixtures and assertions

| Fixture | Coverage and observable result | Failure to introduce |
| --- | --- | --- |
| Static prop | Existing chair still imports with 7 meshes, 7 surfaces, 84 triangles and expected solid colors. Existing staging v1 is unchanged. | Remove a named part or change its expected material. Static comparison fails. |
| Shared car | Models A and B retain 3 and 4 meshes respectively before optimization. One Drive/DoorOpen library works on both. At 0.5 s body Y is 0.1, wheel Z is 180°, and Drive door Y is −22.5°. DoorOpen ends at −60° at 1 s. | Change a captured binding in an independently authored variant, then try an identical path with a shifted rest pivot. Both mismatches must be localized even if other tracks play. |
| Two-joint arm | At zero, weighted vertices match rest. At +90° the unit tip moves to (−1,1,0). Compare the intermediate 50/50 vertex, an elbow cuff, a part offset, a nonzero pivot and a moving root. | Swap joint order without remapping inverse binds, inject NaN, a zero sum or an unresolved vertex, then remove the skin declaration from a library. The corresponding operation fails or is ineligible before delivery. |
| Procedural fish or hose | Eight controls, a tapered continuous loft and a rigid end piece. Mesh vertices on a station share consistent longitudinal influences. Animate a wave, save/reopen, inspect bounds, then play it in Godot. | Fold the chain near itself. A far station must not leak weight to the adjacent fold. Change the ring count and require a reviewed remap or explicit refusal. |
| Interchangeable assembly | Two different bodies with the same rest contract, two rigid covers, two weighted sleeves and two interchangeable tools. Equip at rest and mid-motion while preserving the host keys, attachments and playhead. | Use an oversized cover, wrong-side anchor, stale family revision, incompatible parent, missing source and unrelated sibling using the same resource. Never remove the old item on failure. |
| Dense rigid asset | 100 safe co-moving opaque details in one slot, plus an independently moving panel, transparent part, socket, second slot, protected named node and a skinned section. | Deliberately reuse a material across slot boundaries. Eligible pieces consolidate. Protected surfaces and control paths remain distinct. |
| Motion and playback | A gripper reaches a moving object. A foot plants. An explicitly translating dodge ends away from its starting point. A turning wheel has quarter-turn keys. Test at 24, 30, 60 and 120 Hz. | Sample an obstacle between two keyed poses, truncate the contact search and inject an open in-place loop. No false all-clear. |

Run the same mixed assembly tests for a mechanical mount as well as a character. A weightless static prop must never require a skeleton. The current artist's scene is not a dependency.

### Example mixed-asset run

Use one verified family revision. Base models A and B use different mesh IDs and vertex counts. Label choices as body A/B, cover small/large, sleeve thin/thick, tool short/long. Exhaustive scope is 2 × 2 × 2 × 2 = **16 configurations** per clip. With four clips there are **64 configuration/clip pairs** before temporal sampling. Use rest plus Reach, Bend, Overhead and Cycle. Build a known three-part conflict only in the large cover, thick sleeve and long tool combination. Include a rig-mismatched sleeve in a separate rejection test.

For each run record selections, included and excluded cases, time interval, sampling frequency, exact tested frames, stopped searches and per-case status. Compare every relevant pair in the chosen scope at keys and requested subdivisions. Never report exhaustive temporal coverage from discrete samples. Show a replay link or deterministic case ID. Changing one module invalidates only cases referencing that revision. Recalculate the denominator if the catalog changes.

## Proposed tolerances

* Follow the [existing Godot fixture tolerances](../../../../src/export/godotWorkflowFixture.ts#L45). Compare joint origins and deformed test points within 1 mm at meter scale, rotation within 0.1°, local scale within 0.001 per component, and clip and marker times within 1 ms. Use angle between rotations, treating q and −q as equal. Distinguish an analytically exact assertion from an importer tolerance.
* Validate normalized vertex weights within 1e-5 before export. Zero or more than four active entries, duplicate bindings, NaN, negative weights and missing joints fail v1 validation. Missing rows and invalid bind matrices must name the affected part. For influence pruning, show loss before normalization and require review above the selected threshold.
* Check planted contact drift in world space over the entire requested interval. Use 1 mm for the analytic fixture. Use a visible per-project tolerance for real assets. Express clearance in model meters. Distinguish a socket origin error, a surface intersection and an intentionally hidden underlayer.
* Compare rendered geometry at rest and sampled times with the authoritative CPU evaluator. Verify seam twins match, positions remain finite, normals remain normalized and flat surfaces stay visually consistent. Use a clean headless engine for transform and CPU checks. Record GPU appearance separately on a named supported host. A headless dummy renderer cannot verify final materials or culling.
* A 0–96 timeline contains 96 intervals. Its duration stays 4.000 s. At 60 Hz, compare 240 evenly spaced intervals and the terminal pose. Frame 12 stays at 0.500 s. Ensure no double hold at loop closure. For a moving root compare displacement and rotation separately from local cyclic joints.

## Verification layers

| Layer | What must be true |
| --- | --- |
| Pure functions | Canonical comparisons are stable under renaming display labels and ordering changes. Matrices agree on translated pivots. Influence assignment, pruning, mirroring and transfer are deterministic. Failures return affected stable IDs. |
| Editor and archive | Preview, cancel, commit, undo, redo, save, incremental save, reload and checkpoint restore preserve weights, ownership and tracks. Explicitly test changed rig, stale job, invalid archive, wrong family and an old unskinned document. |
| UI and MCP | The same proposals result in the same committed document and count. Inspect small summaries before paging. Test unavailable roles, preflight refusal, interrupted picker, stale generation, repeat request and no automatic retry after uncertain writes. |
| Serialized GLB | Parse the delivered bytes, validate accessors, normalized weights, ordered inverse binds, unique control names, rest transforms, material coverage, rigid offsets and animation targets. Require zero validator errors and no unexplained warnings. Keep informational notices in evidence. |
| Engine | Use a fresh project and an explicit import preset. Inspect actual track paths and rest transforms, seek clips and inspect deformed points. Swap mid-clip, save/reload the consuming scene and repeat after disposal. Confirm that two actors do not share mutable skin overrides. |
| Delivery | Build twice from the same saved inputs in separate empty directories. Compare bytes, paths, counts, stable names and manifests. Test cancellation, corrupt outputs, interrupted writes, unknown format, missing importer and a postprocessor that strips skin metadata. |

### Performance protocol

Measure static, rigid playback, one deforming mesh, mixed attachments and a batch review separately. Compare against the same project and build without the new path. Use the [Runway measurements](../../2026-12-23-runway-playback/implementation/plan.md) for host separation and sample accounting.

Start with 8, 32 and 64 joints at 1k, 10k and 30k logical vertices with one and four influences. Record emitted corner counts. Run a 5 s warmup and three 20 s windows on each selected reference host. Record p50/p95 CPU frame, palette evaluation, buffer uploads, pick latency, peak memory, export time, review throughput and dropped samples. Compare one actor with repeated instances. Measure GPU time only where available. A 60 Hz display has a 16.67 ms frame interval. Mark missed targets and show what dominated before proposing native or GPU work. Do not promise a fixed device budget from synthetic CPU numbers.

Require no monotonic growth in live geometry, materials, skeletons, worker jobs or subscriptions after 50 swap/undo cycles and disposal. Treat a repeatable >10% regression on the unchanged rigid baseline as a review trigger. Record hardware, build, project size, active overlays and per-run results. Select launch hardware and a final asset budget from real measurements.

## Commands and evidence

These commands exist today. Scope tests to the changed path during iteration. Run full integration gates on a release candidate.

```sh
npm run typecheck
npm test -- src/export src/editor/sharedRig.test.ts src/editor/poseLibrary.test.ts src/editor/twoBoneSolver.test.ts src/editor/animationTargetEdits.test.ts src/scripting/assetCheck.test.ts src/scripting/snapSockets.test.ts src/scripting/motionAnalysis.test.ts src/storage scripts/stage-model scripts/godot-roundtrip
npm run godot:roundtrip
npm run mcp:schema:check
npm run rust:test
npm test
npm run build
```

The stock round trip tests a static model. R2 adds pair verification. S0 adds the skeletal probe. M2 adds live module changes. Document their actual invocations in the CLI help and examples as each lands. Never substitute the chair result for those checks. Keep ephemeral packages and temporary Godot imports outside tracked source. Never modify the user's open project during a test run.

### Proposed release sign-off

| Release | Required evidence | If it fails |
| --- | --- | --- |
| A | Static and shared-car passes, deliberate binding and budget failures, successful keyed-host swap, exact undo and deterministic rigid package. | Preserve old export and display the failing scope or pair. |
| B | Editor and engine arm measurements with seam and pivot cases, archive rollback, weight repair demo and validated bundled file. | Keep the deformation experiment gated and allow data-preserving save. |
| C | Verified library and two models, rigid and weighted modules on two independent Godot instances, bad module rejected without loss. | Offer the verified bundle and withhold shared-library compatibility claims. |
| D | 16-configuration evidence, performance report, CLI/UI/MCP parity, package replay on a clean project and an independent author completing the documented path. | Mark exact exclusions. Revert optional optimization to the original projection. |

Use the originating Bead to record the failing example, changed functions, commands, measured results, excluded hosts and reviewer decision. Keep blocked and unverified work distinct from completed acceptance.
