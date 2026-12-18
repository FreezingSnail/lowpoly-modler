# Modeling quality for Modler agents

Draft design and delivery plan · 16 December 2026 · Epic `lowpoly-modler-2uz`

## Outcome

An agent should be able to show what changed and which requested features are visible. A successful edit confirms that Modler accepted the operation. A successful review identifies the views, measured changes and limits of the evidence. Artistic judgment stays with the user.

Start with a disposable inspection kiosk. Build a tapered enclosure with a painted front, a window, side vents and a moving indicator. Capture a front view and an oblique view. Add a cover that blocks the window. The default review must identify the affected window and view, even in a text-only host. Move the cover, repeat the measurement, confirm the paint and animation survived, and show the same two views. This is the first end-to-end demonstration.

## Evidence and scope

The [compact workflow](../desktop-mcp.md#compact-modeling-workflow) is the starting point. Review `lowpoly-modler-sj1` examined OpenCode session `ses_d7f865070ffeS7Reb71AA7KvMO` with DeepSeek V4.1 Flash. Of 229 MCP calls, 213 completed at the tool layer. Completed calls included status checks on failed bake jobs. The model used 52 successful edit batches for 615 commands, including 151 part creations. It never called the single-part or assembly wrappers. This is evidence for batching. One session cannot establish an improvement over another profile.

| Observation | Required behavior |
| --- | --- |
| Twelve surviving preset pieces measured 1 m across each axis. A handle obscured the window at revision 60. | Create details at their planned dimensions. Check visibility after adding them. |
| OpenCode retained 51,200 characters of a 71,046-byte review. The omitted tail included incomplete checks and suggested actions. | Put limits, findings and next steps in a standalone short text block. |
| The contact search stopped at 512 pairs. The earlier spatial review measured 32 of 87 parts. | Prioritize named features, identify untested scope and avoid unsupported isolation claims. |
| Front markings disappeared during the refit even as paintable face count rose. | Compare at fixed framing and distinguish mapped area from visible paint. |
| The agent removed and rebuilt a clip three times to rebake normals. | Permit a narrow, explicitly requested rigid-motion case. Preserve all animation data. |

All field names and new limits below are proposals. Existing projects open unchanged. No automatic resizing, welding, repair, clip removal or changes to the user's scene are part of this plan.

## Architecture

```mermaid
flowchart LR
  Host[OpenCode or ACP] --> Helper[Modler MCP helper]
  Helper --> Review[Compact review and ranking]
  Review --> Reads[Revision-pinned reads]
  Reads --> Native[Native geometry and renderer]
  Native --> Cache[Session comparison measurements]
  Cache --> Review
  Helper --> Batch[Compact compilers]
  Batch --> Planner[Native edit planner]
  Helper --> Worker[Weld preview or normal bake job]
  Worker --> Candidate[Discardable candidate]
  Planner --> Candidate
  Candidate -->|Authorized commit only| Editor[One editor Undo step]
```

Keep measurement in the native editor and compact presentation in the Rust helper. Bind every multi-read result to one project generation and revision. Discard mixed results. Read-only paths leave selection, playhead, dirty state, history and revision untouched. Apply the normal grant, lock, visibility, worker deadline and cancellation checks. On an unknown write outcome, inspect the affected state before deciding on any further edits.

### Correct procedural dimensions

[Seeded detail planning](../../src/editor/procedural/seededDetail.ts) puts size in primitive geometry for louvers, handles, machinery and conduit mounts. The materializer passes only the transform. Compose primitive geometry scale and transform scale componentwise exactly once. Preserve the separate panel-plate path and the transform already used to size conduit runs. Check parent-space conversion on rotated and uniformly scaled parents against independently calculated world lengths along the part axes.

For a vent at scale 0.55 under an identity parent, a slat must measure 0.341 × 0.0165 × 0.033 m. A cover handle at scale 0.45 must measure 0.063 × 0.036 × 0.063 m. Verify native preview, committed output and compact detail style agree. Existing scene repairs require a separately chosen edit because manually authored geometry may share the same dimensions.

### Make review usable in a text-only client

Extend [review_model](../../src-tauri/crates/modler-mcp/src/compact_review_model.rs). Keep existing arguments and structured fields. Replace the full JSON copy in text with a self-contained first text block capped at **4,096 UTF-8 bytes**. Send the optional image after text. Preserve structured evidence for existing clients and offer targeted reads for clients that discard it. Measure text, structured and combined host-visible size separately.

Proposed input for a quality check, independent of the existing preview sheet options

```json
{
  "baseRevision": 21,
  "focusIds": ["window", "cover"],
  "visibilityChecks": [
    {"cameraId": "front-camera", "targetIds": ["window"], "clipId": "idle", "frame": 0}
  ],
  "detailPairs": [{"detailId": "slat", "supportId": "vent-plate"}]
}
```

Example first text block using illustrative measurements

```json
{
  "revision": 21,
  "coverage": {"spatial": [32, 87], "contact": "partial", "reason": "pair-budget"},
  "findings": [{
    "code": "target-occluded",
    "evidence": "measured",
    "nodeId": "window",
    "cameraId": "front-camera",
    "frame": 0,
    "visiblePixels": 0,
    "silhouettePixels": 460,
    "next": {"tool": "inspect_object", "arguments": {"nodeId": "window", "baseRevision": 21}}
  }],
  "omittedFindings": 4
}
```

- Reserve space for identity, completeness, measurement caveats, omitted counts and one next call. Rank explicit target failures and measured losses first, then supported geometry concerns. Collapse repeated contacts by affected target. Drop whole low-ranked entries until serialized output fits. Never slice JSON or stable IDs.
- Read focused parts before general sampling. Label scoped bounds as partial. Treat broad-phase containment, small gaps and intersections as candidates. For a specified detail pair compare projected spans in the support plane. Report overhang as a measurement. Require overlapping projected faces with nearly parallel normals and a small plane distance for a possible coplanarity warning. Include tolerances. Intentional contact alone warrants no defect claim.
- Use the [native visibility pass](../../src/scripting/sceneRender.ts) with all occluders present. Allow up to three distinct cameras or preset views and 16 IDs per view. Sample each pose separately. Preserve sample size and alpha/subpixel caveats. Zero silhouette means unmeasurable in that framing. Zero visible pixels with a reliable positive silhouette means occluded in that view. Only recommend another view if measured. Never generalize to the entire model.

### Compare against an explicit baseline

Use `review_model` with `captureBaseline: true` before an edit. Return an opaque `baselineId`. Later pass `compareTo: "<baselineId>"` and the current `baseRevision`. These options are mutually exclusive. A revision number alone cannot recover historical geometry.

Store immutable measurements in memory under the editor session, grant and project generation. Retain at most four baselines for 30 minutes within 8 MiB per session, evicting oldest first. Store fixed camera matrices, viewport, pose, resolved scope, membership, counts, masks and optional small paired thumbnails. Keep no archive or filesystem paths. Expire on session loss, revocation or project replacement. Unknown or expired handles request a fresh capture. Keep ordinary review available when capture fails.

Reuse the baseline matrices without auto-fitting. Flag changed or missing cameras, deleted targets, altered membership and incompatible poses. Skip affected deltas where correspondence is uncertain. Report silhouette intersection over union from binary masks, visibility change per target, triangle counts and mapped world surface area divided by measured surface area. Empty denominators are unmeasured. Track normal-mapped area independently. A higher UV fraction cannot prove that markings survived. Include a fixed-view appearance comparison for color changes at constant coverage, reporting lighting changes as a confounder. Never infer a visual improvement from a numeric delta alone.

### Author multiple parts atomically

Add one compact-only tool, `build_assembly`. Keep `apply_edits` and individual wrappers available. Use one inspected revision, optional palette, explicit ordered steps and a preflight mode. Proposed minimal request

```json
{
  "baseRevision": 0,
  "preflight": true,
  "palette": {"case": "#556070"},
  "steps": [
    {"op": "group", "groupId": "kiosk", "name": "Kiosk"},
    {"op": "create_part", "partId": "base", "parentGroupId": "kiosk", "primitive": "box", "dimensions": {"x": 2, "y": 0.2, "z": 1}, "position": {"x": 0, "y": 0.1, "z": 0}, "colorRef": "case"},
    {"op": "create_part", "partId": "case", "parentGroupId": "kiosk", "primitive": "box", "dimensions": {"x": 1.8, "y": 1, "z": 0.8}, "placement": {"relativeTo": "base", "face": "top"}, "colorRef": "case"}
  ]
}
```

Reuse [compact adapter](../../src-tauri/crates/modler-mcp/src/compact_adapter.rs) validation and the create, assemble, repeat and style compilers. Use existing material IDs or earlier material steps. Resolve references in order. Reject ambiguous color overrides, duplicate IDs, forward references and nested batches. Map native indices back to step paths. Bound both input and expansion by the native 64-command ceiling. Never silently split a batch. Preflight through the real planner. Apply once with guards rechecked. Return revision, affected IDs and counts. Test equivalent DSL output and single Undo.

### Protect prior work

**Weld.** Introduce `inspect_scene` query kind `weld-preview` for one weld command pinned to an inspected revision. Share the asynchronous desktop worker candidate path. [Synchronous preflight](../../src/scripting/editPreflight.ts) currently excludes weld. Discard the candidate after measuring removed and retained IDs, geometry, material and UV changes, relief conflicts and affected animation. If blocked, return the native reason and omit unavailable predictions. Never clear relief or keys. Replan on a separate explicit apply. Keep unsupported transports honest about worker availability.

**Normal baking.** Add opt-in `posePolicy: "rigid-rest"` to bake start. Preserve [current strict validation](../../src/editor/normalBakeAction.ts) by default. Prove that sources and receivers share one rigid animated ancestor chain with static relative transforms. Reject independent keys below that chain, scale animation, uncertain rig dependencies, links and removal requests. Compare hierarchy and clip data before commit. Preserve clips and keys byte-for-byte through commit, Undo and Redo. On unsupported motion, explain the blocking nodes and suggest baking before keying in a new workflow. Never delete and reconstruct an existing clip as recovery.

### Improve discovery and modeling guidance

Extend [reference intent ranking](../../src-tauri/crates/modler-mcp/src/lib.rs) with typed, profile-aware tool, command, query and recipe matches. Preserve existing command fields and exact alias behavior. Prefer exact tool names and curated phrases before fuzzy matches. Route an incorrect command lookup for `bake_surface_normals` to tool guidance. Resolve the recorded phrase “normal map bake surface normals” to that tool first. Remain usable offline.

Add executable tapered enclosure, lofted shell and swept trim examples to the [recipe fixtures](../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json). Teach silhouette review before surface detail. Update ACP and compact instructions to identify important features, capture a baseline before major changes, inspect a small set of views, correct one supported issue and remeasure. Stop once targets are met or evidence runs out. Avoid mandatory extra calls for simple edits.

## Delivery sequence and acceptance

Beads owns status and dependencies. Suffixes below belong to `lowpoly-modler-2uz` except the two original bugs. Each increment starts with a failing fixture and ends with its public behavior, documentation and runnable demonstration. The first two fixes can ship separately. Independent work on assembly, weld preview, baking and discovery can start alongside them.

| Increment | Bead | Depends on | Demonstration and regression checks |
| --- | --- | --- | --- |
| Correct generated detail | `m9t` | Existing native path | Inspect all four presets under identity and transformed parents. Compare previews with Undo and Redo. |
| Deliver compact review | `48l` | Existing review | Run an 87-part dense scene through a 51,200-character host. The short text retains coverage and action with and without an image. Include long Unicode IDs. |
| Verify camera targets | `.1` | `48l` | Use the kiosk and an existing DSL batch. Detect and clear a blocked window. Exercise a stale read, transparent and off-screen targets. |
| Check geometry in context | `.2` | `48l` | Test a focused target beyond part 32 of 119, deliberate overlaps and a budget stop. No untested target is called disconnected. |
| Capture a baseline | `.3` | `.1` | Capture front and oblique views. Check scope, fixed framing, memory, expiry and project replacement without changing history. |
| Compare changes | `.4` | `.3` | Compare identical, occluded, repainted and corrected variants. Include lost UVs with a rising face count. |
| Build an assembly | `.5` | Existing compilers | Compare to equivalent DSL. Reject invalid references, locks and 65 expanded commands atomically. Undo the whole assembly once. |
| Inspect weld effects | `.6` | Existing worker | Compare preview and apply on copies. Cover unsupported relief, mixed paint, disjoint parts, keys and cancellation. |
| Bake under shared motion | `.7` | Existing bake jobs | Prove unchanged keys and poses after a bake. Reject motion between participants, stale commit and removal requests. |
| Improve lookup | `.8` | Existing catalog | Replay recorded intent and wrong-topic queries offline against both profiles. Preserve exact command aliases. |
| Teach shape development | `.9` | `.8` | Find and execute each recipe with two views, measured dimensions and Undo. |
| Integrate the workflow | `.10` | `m9t`, `.2`, `.4–.7`, `.9` | Run the full kiosk workflow over packaged stdio and ACP, including interrupted recovery. Preserve the short text budget. |
| Evaluate actual agents | `.11` | `.10` | Run matched DeepSeek sessions and report results independently of fixture tests. |

### Validation and release

Use [native workflow tests](../../src/scripting/compactWorkflow.test.ts), [stdio tests](../../src-tauri/crates/modler-mcp/tests/stdio.rs) and the [paired benchmark](../../scripts/benchmark/five-prompt-paired.mjs). For changed interfaces, update schema sources, fixtures, capability diagnostics and ACP exposure in the same increment. Preserve the existing 13 full tools. Adding one compact wrapper takes compact from 20 to 21. Update explicit tool lists and fingerprint expectations. Measure actual tools/list wire bytes against the previous 42,804-byte compact capture. Preserve the separate compact schema size guard.

Suggested checks for implementers, scoped to affected changes

```sh
npm test -- src/scripting/detailPreset.test.ts src/scripting/compactStyleParts.test.ts src/scripting/compactWorkflow.test.ts
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run desktop:test:weld
npm run desktop:test:normal-bake
npm run mcp:verify
```

For the matched evaluation use the same host, model variant, prompts, budget, review criteria and fresh starting scene. Record both helper and editor build identities. Score target visibility, paint retention, dimensions, clip integrity, interventions, retries, payload size and blinded appearance. Publish individual failures and sample counts. A missing model run remains unmeasured. The Terra full versus compact comparison stays in `lowpoly-modler-dtw.19`.

### Decisions to revisit with evidence

Check whether the 4 KiB text cap supports actionable guidance in a dense scene, whether the baseline cache fits observed session lengths, and whether compact batching reduces retries versus equivalent DSL. Tune on fixtures first. Defer persistent revision storage, automatic repairs and general animated mesh reprojection. Each adds state or risk beyond the observed problems.
