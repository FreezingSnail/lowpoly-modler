# Salt Widow session review

The user approved the full retrospective as the planning brief on 2026-12-21. Beads issue `lowpoly-modler-d1k3` owns planning status. The ideas below are inputs to SlugDD, pending scope and design review.

## Goal

Reduce the work needed to author, animate, inspect and revise a native Modler scene. Preserve editable geometry, stable identities, scoped revision-pinned edits, undo, native animation and numerical framing checks. Keep the scene open for live review. Render, snapshot or export only on explicit request.

## Session evidence

| Operation | Observation | Implication |
| --- | --- | --- |
| Extend Tempest from 5 to 20 seconds | 3,437 source transform keys on 129 tracks. One clip creation plus 13,219 set-key commands took 52 transactions from r90 to r142. The flight camera was separate. | The new clip varied volleys and lightning. Straight duplication would miss this requirement. Compare authoring, stored keys and playback costs separately. |
| Bounded animated ocean | 60 moving sections and 30 foam parts. The later scene had 155 parts. | Repeated authoring is evident. Part count alone cannot explain choppy playback. |
| Oak grain | 866 receiver faces, 7 temporary meshes, 17,320 source triangles, 83,270 of 83,403 mapped texels hit, 14 enabled pages. | Look for reusable surface recipes that preserve paint, seams and undo. |
| Canvas palette | 5,141 faces read, 4,360 recolored with 48 mappings, all checked again. | Scoped relative adjustments could preserve variation while avoiding face enumeration. |
| Optimization at r72 | Triangles fell from 49,863 to 42,235, vertices from 34,193 to 26,479. Multi-shell plinth union was blocked. | Distinguish vertex welding, joining, boolean union and simplification. No playback gain was measured. These are historical counts. |
| Output | Numerical checks covered 480 frames. User feedback exposed comfort, camera selection, dark sails and excessive fill issues. | Separate numerical checks, visual judgment and user approval. |

Cost rankings remain qualitative. No token bill, GPU counters, timings by stage or viewport trace were recorded. The early argument errors do not establish a transport failure. The original session used native authoring and specialist guidance without a full specialist handoff.

## Candidate improvements

- Reuse animation with selective variation, event timing, independent camera tracks, recoverable transactions and single-step undo.
- Measure editor performance, expose bounded diagnostics and benchmark repeatable native fixtures. Distinguish frame delivery from authored motion quality.
- Reuse local generation, receipts, geometry validation and safe regeneration. Explore persistent editable recipes, better tool discovery and compact results.
- Investigate double-sided surfaces, pinned wind deformation, fixed-boundary water, surface sampling, buoyancy, deterministic emissions and impact events.
- Simplify procedural materials, normals, relative palette edits, mesh joining, vertex welding, protected reduction and instance analysis.
- Investigate parented and animated lights, clip-specific lighting, exposure feedback, camera comfort and animated export-source visibility.
- Improve session setup, specialist handoffs, review evidence and capture of delivery intent.

## Reuse and corrections

| Area | Existing evidence | Scope implication |
| --- | --- | --- |
| Local authoring | `lowpoly-modler-yd8v` and [design](../2026-12-21-procedural-authoring/design/detailed-design.md). A1–A6 and A8–A9 closed. A7 and A10 blocked, A11–A12 open at review. | Follow the existing receipt and regeneration design. Check remaining live gates before filing additions. |
| Cloth | `lowpoly-modler-gv46` contains the original mesh. `lowpoly-modler-xmg.6.5` and `lowpoly-modler-55z.6` cover double-sided behavior. | Test explicit material options and defaults before proposing renderer changes. |
| Playback | `lowpoly-modler-l5j` measured another scene under SwiftShader. `lowpoly-modler-o8xz.1` covers deterministic animation fixtures. | Reuse the approach. Meridian figures cannot substitute for a Salt Widow baseline. |
| Existing work | `lowpoly-modler-o8xz`, `lowpoly-modler-y6fo`, `lowpoly-modler-dtw`, `lowpoly-modler-xzvi` | Check the existing tools and gates before opening new issues. `lowpoly-modler-o8xz.14` has a desktop-host blocker. |

The local repository root contained earlier snapshots through r34, predating the long flight. No dependency on a private final scene or unrequested export is assumed.
