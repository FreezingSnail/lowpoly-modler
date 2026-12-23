# Salt Widow requirements discussion

The full retrospective and project name were confirmed on 2026-12-21. The workspace blocked creation of .agents/planning, so supporting notes use the repository's docs/planning directory. Beads is the task tracker.

## Delegated decisions

At the initial SlugDD process choice, the user said “make the choices on your own based on the early self feedback”. The following are planning decisions made by the agent under that direction. They are not separate user approvals or implementation results.

**Which outcome matters first?** Reduce work for a four-cycle animation with selective changes and a separate flight camera. Use the observed 13,220-command sequence as a reference. Start with editable copies to avoid introducing dependency graphs in saved files. Measure retained keys explicitly.

**What belongs in the same release?** Passive playback diagnostics and exact palette remapping are independently valuable. Each addresses a verified gap without relying on new simulation systems. Leave the existing procedural epic responsible for its current delivery and deployment gates.

**How should exceptions and scope work?** Select named nodes to reuse, keep event tracks independent and omit camera, cuts, markers and textures from a transform-only copy. Show omissions before commit. Reject open seams and conflicting targets. Treat a failed batch as no change. Preserve normal maps, protected appearances and alpha by default.

**How should people use it?** The Animate timeline and MCP should share one planner. The palette UI should preview from original swatches, show exclusions and undo once. A stats read should never start playback or force a render. Current live scene settings are out of scope.

**What makes this a success?** Compare exact poses and user-facing results before comparing speed. Demonstrate single-undo extension, a valid timing summary with missing-data semantics and an 11-part palette change without client-side face reads. Keep GPU and subjective results explicitly unverified until measured.

**What did research change?** Existing viewport-stats covers only the last completed submission. A monotonic history is the missing diagnostic. Double-sided materials exist. Check the recorded defect separately. Existing chunk capacity is enough for the proposed grouped replay. There is no case yet for relaxing safety limits.

**Is the current scope sufficient for design and planning?** Yes under delegated judgment. Proceed with a bounded native design and executable acceptance criteria. Keep persistent layers, simulation, lighting/comfort, recipes and topology options in separate studies. The implementation team should revisit these decisions if the fixture, budget or host gates disprove an assumption.
