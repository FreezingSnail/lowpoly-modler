# Agreed scope and working decisions

## Scope checkpoint

Use the camera and GIF proposal, phase advanced formats later, and proceed from Terra research through design and Beads in one pass under docs/planning/2026-12-18-camera-and-gif?

The user approved that scope and process and requested Terra research workers. Three workers examined camera controls and storage, GIF capture and encoding, and animation and MCP integration. The design below resolves remaining details as proposals.

## Requirements from the conversation

- Reproduce a composed viewport or saved camera, including off-center framing, projection and zoom. Retain automatic fit. Offer aspect control and preview before encoding.
- Make camera selection, placement, piloting, targeting, locking and visualization accessible independently from object editing. Preserve the working view when inspecting the output.
- Key camera motion and optics on the clip, follow a moving assembly, generate editable paths and check the loop. Allow later hard cuts and multiple outputs.
- Control the clip range, speed, sample rate, direction, GIF quality, alpha, size estimate and reusable settings. Preserve existing quick export.
- Offer native MCP shot authoring, bounded comparison and optional Cinematographer specialization. Reuse earlier visibility work. Phase APNG, animated WebP and video after GIF.

## Proposed defaults to validate during implementation

Keep automatic fit for legacy calls. Offer the selected output camera first when explicitly set, otherwise the current view in the new dialog. Lock vertical framing across aspect changes, show the resulting gate, and expose deliberate framing shifts. Use a named camera collection with optional clip tracks, an explicit output choice distinct from project startup, opt-in piloting and a separate animation lane. Prefer reversible, baked preset keys. Treat thresholds, codec selections and preview budgets as testable engineering choices. GLB camera export, sound, video editing and automatic scene rescaling are outside the brief.
