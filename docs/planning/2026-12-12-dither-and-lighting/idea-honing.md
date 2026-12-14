# Scope and decisions

**What needs to change?** The artist wants legible dither on large faces, consistent scale across adjacent pieces, and direct control of light placement.

**How should planning proceed?** The requester directed us to research the existing implementation and file the implementation plan directly into Beads. Scope comes from the preceding discussion. Keep implementation separate.

**What are the design assumptions?** Treat the proposed 2 px / 65% / 4 bands as a starting preset. Preserve old project appearance. Include the five shading looks and five light rigs, world and camera relative direction, point placement, presentation storage, MCP and output parity. Values and tradeoffs are design proposals, not user measurements.

**How will we judge it?** Use a small reproducible fixture plus the recovered ship where available. Check stability during orbit, zoom, light movement and editing, including changes between painted and solid surfaces. Include undo, cancellation, invalid data, capture parity and old files in each relevant step.
