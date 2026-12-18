# Implementation plan for lowpoly-modler-4m0

## Delivery checklist

Each row maps to one step and one child issue. This is the planned sequence at filing. Use Beads for live status and blockers.

- [ ] 1. lowpoly-modler-4m0.1 · P0 · Page the group hierarchy and filter clip keys by node
- [ ] 2. lowpoly-modler-4m0.2 · P0 · Measure sampled motion bounds in a chosen reference frame
- [ ] 3. lowpoly-modler-4m0.3 · P0 · Report worst sampled clearance and contacts for named moving pairs
- [ ] 4. lowpoly-modler-4m0.4 · P0 · Summarize scoped paint, materials and normal-map coverage
- [ ] 5. lowpoly-modler-4m0.5 · P0 · Compare native texture and normal fingerprints across revisions
- [ ] 6. lowpoly-modler-4m0.6 · P0 · Show and activate supported MCP specialist modes from setup
- [ ] 7. lowpoly-modler-4m0.7 · P1 · Preview exact deletion, replacement and hierarchy batches
- [ ] 8. lowpoly-modler-4m0.8 · P1 · Render simplification and bulk edit candidates before committing
- [ ] 9. lowpoly-modler-4m0.9 · P1 · Render cancellable weld candidates with verified commit parity
- [ ] 10. lowpoly-modler-4m0.10 · P1 · Share an explicit palette across specialist handoffs
- [ ] 11. lowpoly-modler-4m0.11 · P1 · Propose and apply bounded solid-color consolidation
- [ ] 12. lowpoly-modler-4m0.12 · P1 · Report actual viewport submissions with frame provenance
- [ ] 13. lowpoly-modler-4m0.13 · P1 · Persist and safely regenerate editable longitudinal lofts
- [ ] 14. lowpoly-modler-4m0.14 · P1 · Bind paired control surfaces to editable hull stations
- [ ] 15. lowpoly-modler-4m0.15 · P1 · Compare silhouette alternatives and repeat review after redesign
- [ ] 16. lowpoly-modler-4m0.16 · P2 · Measure subject framing and contrast through the delivery loop
- [ ] 17. lowpoly-modler-4m0.17 · P1 · Add the Hadal Garden refinement to the matched specialist recorder
- [ ] 18. lowpoly-modler-4m0.18 · P1 · Run the native refinement workflow and compare three live modes

## Delivery approach

Start with steps 1 and 2 to demonstrate native hierarchy and motion evidence. Surface inspection, setup, preview, renderer, recipe and benchmark work can begin independently. Coordinate changes to the shared TypeScript query union, generated schemas and Rust reference index. Dependencies below represent necessary capabilities. Sequence edits to shared files at integration time.

For each increment first reproduce its failure in a focused test. Ship the shortest working path through the real host, update affected references and run the [shared quality checks](../design/detailed-design.md#testing-strategy). Preserve default permissions, existing fixtures and undo semantics. A partial measurement must say what remains unmeasured.

## 1. Page the group hierarchy and filter clip keys by node

**lowpoly-modler-4m0.1** · P0 · Independent entry point

Let an artist find the animated vessel and its exact keys without downloading an archive or unrelated tracks.

Extend SceneInspectionQuery in src/scripting/editDsl.ts and the readers in liveEditorApi.ts. Add groups by parent with optional descendants, parent-local transforms and pivot. Filter keys by nodeId or subtree before counting and paging. Expose authored scale presence alongside resolved scale on filtered results only. Update helper query metadata in src-tauri/crates/modler-mcp/src/lib.rs.

**Test first** — Extend scenePagedInspection.test.ts and modelingReferenceQuery.test.ts with nested groups, inherited scale, multi-page clips, missing IDs and a stale cursor. Compare legacy responses unchanged.

**Demo** — Read the 13 nereid keys and its child groups in the Garden fixture without retrieving plume tracks. No snapshot or UI state changes.

## 2. Measure sampled motion bounds in a chosen reference frame

**lowpoly-modler-4m0.2** · P0 · Independent entry point

Replace external Three.js reconstruction with one bounded native range inspection.

Add motion-analysis to editDsl.ts and liveEditorApi.ts. Share spatialPoseOverrides and src/editor/animationPose.ts evaluation. Compose parent and pivot transforms, then convert to the requested reference per sample. Return per-target sampled union, axis extrema with frames, units, endpoint closure and work counts. Bound poses, vertices and result size across the request.

**Test first** — Start with a nested rotated and scaled rig, nonzero pivots, moving reference, interpolated keys and a final short step. Compare against single-frame spatial reads. Reject invalid ranges and report unmeasured frames on cap or cancellation.

**Demo** — Sample foreplanes relative to nereid over 0–192 inclusive. Report travel and closure with 193 evaluated poses on the target fixture and unchanged playhead.

## 3. Report worst sampled clearance and contacts for named moving pairs

**lowpoly-modler-4m0.3** · P0 · Requires lowpoly-modler-4m0.2

Identify the frame and pair responsible for a rail or propulsion clearance issue.

Extend motion-analysis with explicit pairs and tolerances. Factor exact surface-distance work from src/editor/contactGraph.ts and use src/scripting/sceneIntersections.ts for hits. Prune with conservative bounds, reuse pose transforms and accumulate a request-wide work budget. Separate designed contact from configurable clearance violations. Never infer a distance from absence in a contact graph.

**Test first** — Add known gap, grazing, intersecting, overlapping bounds with separated geometry, off-key collision, containment caveat, budget truncation and stale-generation cases. Cross-check exhaustive small fixtures.

**Demo** — Show minimum sampled world gap, frame and affected IDs on a moving foil rig, then identify an intentionally misplaced sleeve. Partial and finite-sampling limits are visible.

## 4. Summarize scoped paint, materials and normal-map coverage

**lowpoly-modler-4m0.4** · P0 · Independent entry point

Find costly color variation and unprotected surfaces without extracting texture files.

Implement surface-analysis in src/scripting/editDsl.ts and liveEditorApi.ts. Factor existing world-area accounting from sceneRender.ts. Separate base RGBA, material identity, appearance flags, mapped coverage and enabled normal coverage. Deduplicate sheets by ID and return stable top colors, counts, omitted rows and mapped area denominators. Keep geometry surfaceEvidence.ts semantics separate.

**Test first** — Exercise shared sheets, material overrides, emissive glass, nonuniform scaling, unmapped solids, degenerate faces and paged scopes. Check totals against existing review measurements.

**Demo** — Inspect nereid and the grotto separately. Identify color-heavy parts and all 22 enabled normal maps with no PNG payload.

## 5. Compare native texture and normal fingerprints across revisions

**lowpoly-modler-4m0.5** · P0 · Requires lowpoly-modler-4m0.4

Verify whether a hull repaint altered protected normal data without Python or image extraction.

Add optional paged sheet evidence to surface-analysis. Hash canonical dimensions and decoded bytes separately for color and normals, report enablement and stored texel statistics. Bound pixel work and cache only against immutable content plus generation. Clear stale entries after edits, undo, replacement and grant loss. Keep visible coverage distinct from sheet contents.

**Test first** — Use uniform and partially filled UV fixtures, duplicate consumers, equal decoded images with different encodings, a one-pixel change and a normal-only change. Cover byte caps, cancellation and undo.

**Demo** — Repaint a mapped hatch. Show its color digest changes while all protected normal digests stay equal, then detect an intentional normal edit.

## 6. Show and activate supported MCP specialist modes from setup

**lowpoly-modler-4m0.6** · P0 · Independent entry point

Make the active helper capabilities and enforced roles obvious before workers edit.

Extend src/ui/AgentAccessPanel.tsx, AgentSessionPanel.tsx and src-tauri/src/mcp_setup.rs. Use existing diagnose.rs, specialist.rs and ACP trust checks to surface current profile, configured mode, enforcement, review availability and writer ownership. Offer explicit startup instructions or launch for supported modes. Distinguish guided ACP from an isolated orchestrating host. Keep unconfigured defaults, role restrictions and project consent intact.

**Test first** — Extend UI, helper and src-tauri/tests/acp_specialist.rs cases for full, compact, guided, isolated-capable, restricted role, missing orchestrator, invalid config and denied consent. Check no credentials or config paths leak.

**Demo** — Start from a 13-tool session, identify the absent roles, configure a supported opt-in launch, verify the advertised tools and show a safe unsupported-host explanation.

## 7. Preview exact deletion, replacement and hierarchy batches

**lowpoly-modler-4m0.7** · P1 · Independent entry point

Let an agent evaluate replacement geometry without hiding the original somewhere else.

Extend the disposable preview planner and previewDigestFor in src/scripting/liveEditorApi.ts. Use the same delete-part, delete-group, reparent and additive command planning as commit, including key and texture ownership. Validate the entire batch before rendering. Preserve permitted role checks and reject unsupported mixtures at the indexed command.

**Test first** — Add previewBatch.test.ts coverage for same-ID delete and add, moved hierarchy, keyed removal, shared texture ownership, locked target, late failure, stale preview and digest mismatch. Compare fixed-camera preview with commit.

**Demo** — Replace a static rock in one transaction. Show the real candidate and untouched scene before acceptance, then verify identical committed view and one-step undo.

## 8. Render simplification and bulk edit candidates before committing

**lowpoly-modler-4m0.8** · P1 · Requires lowpoly-modler-4m0.7

Make cleanup effects reviewable at the same camera before surfaces or silhouettes change.

Reuse the existing simplify-preview and bulk-edit-preview impact planners and new disposable batch path. Render the exact candidate, preserve previewRevision checks and return impact counts with the digest. Route skipped parts and material conflicts through the same rejection rules as apply. Keep preview and apply permissions aligned.

**Test first** — Extend simplifyPreview.test.ts and bulkEdit.test.ts for protected assignments, clean seams, no-op scope, UV and shading preservation, stale impact, changed filters and late failure.

**Demo** — Preview a station cleanup and a filtered bulk edit. Confirm counts and pixels match the committed results with undo restoring prior geometry.

## 9. Render cancellable weld candidates with verified commit parity

**lowpoly-modler-4m0.9** · P1 · Requires lowpoly-modler-4m0.7

Let users see the worker-built weld exterior and transferred paint before consuming siblings.

Connect the async weld preview in liveEditorApi.ts to sceneRender.ts using a disposable worker result. Keep existing standalone weld restrictions. Pin generation, base revision, commands and result fingerprint. Verify reconstructed mesh, winding and paint before commit. Release temporary resources on abort, timeout, session end and project replacement.

**Test first** — Extend weldPreview.test.ts and liveEditorApiWeld.test.ts with compatible and mixed paint, disconnected solids, worker failure, cancellation, stale revision, result drift and a successful one-undo weld.

**Demo** — Inspect and render the outpost frame in a disposable project. A canceled job leaves five pieces. The accepted preview yields one matching exterior and intact paint.

## 10. Share an explicit palette across specialist handoffs

**lowpoly-modler-4m0.10** · P1 · Requires lowpoly-modler-4m0.6

Keep geometry and surface workers consistent without silently creating more materials.

Use existing named material operations, compact_style_parts.rs and the trusted specialist brief to reference allowed IDs and intended finish roles. Resolve IDs at each handoff, detect stale or incompatible bindings and ask the owning surface stage to propose additions. Preserve unconfigured workflows, protected glass, normal maps and role permissions. Document a project palette example.

**Test first** — Cover missing and renamed IDs, incompatible emissions, locked faces, shared updates, read-only roles and existing brief compatibility in namedMaterials.test.ts and specialist tests.

**Demo** — Apply the same titanium and graphite finishes across two assemblies through separate handoffs. Show stable bindings and the unchanged bridge emission.

## 11. Propose and apply bounded solid-color consolidation

**lowpoly-modler-4m0.11** · P1 · Requires lowpoly-modler-4m0.4

Reduce accidental material variation while protecting authored surfaces.

Use surface-analysis to rank unbound opaque solid colors. Define deterministic count-first representative selection, fixed RGBA tie breaks, an explicit maximum sRGB channel delta and no transitive drift. Exclude locked, mapped, transparent, named and emissive faces. Preview affected scope, shift, exclusions and modeled cost with existing recolor-faces and preflight. Require exact batch acceptance or reject oversized plans atomically.

**Test first** — Add repeatability, threshold boundary, equal-distance tie, shared UV, alpha, material, shading, stale proposal, selector overflow, undo and redo cases to bulkRecolor.test.ts and exportBudget.test.ts.

**Demo** — Consolidate near-identical cave colors. Show the before and after model-only primitive counts, unchanged protected faces and a reversible transaction.

## 12. Report actual viewport submissions with frame provenance

**lowpoly-modler-4m0.12** · P1 · Independent entry point

Distinguish live draw submissions from the export-budget estimate.

Capture a bounded immutable receipt at the completed render in src/viewport/Viewport.tsx. Thread it through the editor host to a viewport-stats inspection. Include frame, camera, viewport dimensions, generation, revision, render pass coverage, calls, triangles, lines and points. Handle stale, transient, WebGL loss and headless states. Do not rely on the test global or force a redraw.

**Test first** — Extend test/desktop/dom/viewport-performance-flow.mjs with a known scene and compare counters for the same completed frame. Cover changed camera, unrendered revision, unavailable renderer and multi-pass behavior.

**Demo** — Read the Garden viewport and export-budget side by side at a recorded view, with observations clearly scoped and unavailable data explicit.

## 13. Persist and safely regenerate editable longitudinal lofts

**lowpoly-modler-4m0.13** · P1 · Independent entry point

Allow a hull profile to evolve without replacing the whole detailed vessel.

Extend src/editor/document.ts recipe records, archive validation and src/editor/procedural/parametricLoft.ts using annularRecipe.ts ownership and signature guards. Add opt-in create, parameter update and detach operations through editBatchDeclarations.ts. Support matching topology and stable IDs first. Reject artist drift, incompatible mappings and unsupported topology changes with a corrective action.

**Test first** — Add parametricLoft.test.ts and storage coverage for old archives, round-trip, duplicate ownership, invalid station order, manual edits, painted and keyed parts, detach, atomic undo and redo. Check generated schemas.

**Demo** — Change a lofted bow width, reopen it with editable parameters, verify paint and animation bindings, then detach and keep the resolved mesh.

## 14. Bind paired control surfaces to editable hull stations

**lowpoly-modler-4m0.14** · P1 · Requires lowpoly-modler-4m0.13

Keep paired appendages aligned while changing the hull profile.

Extend the assembly ownership pattern in src/editor/procedural/radialAssemblyRecipe.ts to paired control surfaces using controlSurface.ts. Define normalized station, mirrored offset, local mounting basis and owned static attachment groups. Recompute only owned transforms during a hull update. Keep sliding and twisting tracks below those groups. Refuse unsafe keyed mounts, drift or cyclic ownership. Preserve resolved parts on detach.

**Test first** — Test mirrored placement, scale, changing taper, asymmetric artist edits, incompatible keys, missing children, loop preservation, safe rejection and archive round-trip.

**Demo** — Adjust the hull beam and show both foil mount points follow it while the original local slide and pitch tracks survive. Undo restores both sides together.

## 15. Compare silhouette alternatives and repeat review after redesign

**lowpoly-modler-4m0.15** · P1 · Requires lowpoly-modler-4m0.6

Build a shared visual decision point before detail work and after major design changes.

Extend compact_render_preview.rs, compact_review_model.rs and the documented director brief. Compare two or three additive neutral candidates against identical lighting and fixed framing using existing previewBatch and baseline support. Carry protected IDs, accepted view, finish intent and review limits into handoff. Trigger scoped reviews of affected neighbors after structural change and route findings back to the owning stage within existing budgets.

**Test first** — Extend reviewBaselineCapture.test.ts, reviewBaselineCompare.test.ts and specialistModeC.test.ts with changing auto-fit, mismatched lighting, expired baseline, removed IDs, incomplete evidence, writer handoff and reviewer restrictions.

**Demo** — Compare two bow alternatives from the square and side cameras. Commit only the chosen candidate and route a deliberately obscured bridge back for a same-view recheck.

## 16. Measure subject framing and contrast through the delivery loop

**lowpoly-modler-4m0.16** · P2 · Requires lowpoly-modler-4m0.15

Show where a moving subject loses separation from the cave without imposing a universal artistic score.

Extend sceneRender.ts ID-mask evidence and compact_review_model.rs. Report occupied bounds, normalized edge margins, visible fraction and a documented local luminance contrast measure at silhouette edges. Compare matched frames and list worst sampled frames. Respect existing visibility limits by paging across calls, keeping revision and framing fixed. Flag occlusion, clipping, transparency, lighting changes and tiny masks separately.

**Test first** — Extend reviewVisibility.test.ts for deliberate occlusion, cropped bow, dark stern, subpixel mask, moving light, changed camera and unknown background. Verify bounded text and no false claims on unsampled poses.

**Demo** — Compare the original and adjusted drift at 512 square. Show the weakest measured margin and edge contrast with frame IDs, and let the reviewer explain the tradeoff.

## 17. Add the Hadal Garden refinement to the matched specialist recorder

**lowpoly-modler-4m0.17** · P1 · Independent entry point

Make the original session reproducible as an offline-scored refinement scenario.

Extend scripts/benchmark/specialist-benchmark.mjs, event-recorder.mjs and docs/specialist-benchmark.md with a versioned scenario, input digest, reset policy, approved poses, protected properties and blinded scoring rubric. Retain existing A/B/C fixture compatibility. Separate harness setup from agent calls. Record missing telemetry, per-role tokens, retries, time, failures, external scripting events and manual intervention. Provide an input provisioning check if the archive is absent.

**Test first** — Exercise normal, simulated, unavailable, altered source, incomplete event log, unequal budgets, model mismatch and side-channel cases with synthetic events. Run prior fixture scoring unchanged.

**Demo** — Generate a clearly marked simulated matched report. A fixture containing an agent archive unpack cannot be scored native-only and incomplete telemetry stays unknown.

## 18. Run the native refinement workflow and compare three live modes

**lowpoly-modler-4m0.18** · P1 · Requires lowpoly-modler-4m0.1, lowpoly-modler-4m0.3, lowpoly-modler-4m0.5, lowpoly-modler-4m0.6, lowpoly-modler-4m0.11, lowpoly-modler-4m0.12, lowpoly-modler-4m0.15, lowpoly-modler-4m0.17

Deliver a repeatable native refinement command and a measured comparison of coordination strategies.

Extend scripts/benchmark/specialist-benchmark-live.mjs with reset to a disposable project, capability checks and matched A ordinary compact, B guided and C isolated sessions. Follow the design benchmark brief and use native receipts to verify pose limits, 90 cm length, window glow, 22 protected normals, loop closure and final camera. Collect identical-view anonymized review evidence, native-only audit and per-arm measures. Require authorized configured access for live calls and keep unavailable arms open.

**Test first** — First test reset, interrupted grant, failed arm, truncated logs and source immutability with a local fake host. Then run matched live arms, publish sanitized evidence with build/model provenance, limitations and no unsupported speed claims.

**Demo** — Demonstrate a completed matched report with three genuine runs, a working native-only refinement path and blinded assessment. Record genuine failures honestly. A simulated or unavailable arm cannot close the live comparison.
