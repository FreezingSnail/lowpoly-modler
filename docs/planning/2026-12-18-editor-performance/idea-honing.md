# Scope and decisions

## Scope checkpoint

Use the review as the brief, prioritize editor responsiveness, then benchmark Rust/Wasm against optimized TypeScript and carry the work through research, design, planning and filing in one pass?

The user selected “Proceed in one pass with that scope”. The planning directory is `docs/planning/2026-12-18-editor-performance`. This pass covers implementation planning and issue filing. Product changes belong to the implementation issues.

## Working decisions

The review reports several different kinds of delay. Investigate pauses after editing, point editing at rest and in motion, camera motion on heavily painted meshes, transform dragging, baking, file transfer and export separately. Use measured CPU costs and deterministic work counts to select starting points. Validate frame gains on the actual renderer. Preserve editing, recovery, undo, visual fidelity, offline packaging and web support. Treat backend adoption and numerical thresholds as engineering proposals subject to the comparisons in the design.

The user did not identify a specific device, target frame rate or failing project. Use the archived Colony and checked-in Garden and Abyss examples plus small controls. Record host-specific results separately from regression gates. Reuse the existing viewport reporting and GIF work where they overlap.
