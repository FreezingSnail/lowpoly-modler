# Composing and exporting camera shots in Lowpoly Modler

## Overview

Let an artist frame a subject anywhere in the scene and see that same composition in playback, MCP review and a saved animation. In Hadal Garden the artist can leave the vessel on its existing path, place the dock in the upper right and travel behind foreground flora. The first release can ship a fixed camera without waiting for camera animation. This document proposes interfaces. Beads owns status.

## Detailed requirements

| Area | Outcome |
| --- | --- |
| P0 framing | Choose the actual viewport, a saved camera, or the old fixed fit. Preserve deliberate empty space and cropping. Compose in portrait, landscape, square or custom dimensions. Scrub output before encoding. |
| P0 editing | Browse camera objects, independently set the output and startup cameras, edit and lock a pose, navigate freely, orbit a picked pivot, pilot and cancel safely. |
| P1 monitoring | See a frustum and an independent output monitor, thirds and safe areas without burning helpers into frames. |
| P1 motion | Edit transform, roll, optics and easing. Target or ride an animated node. Generate editable moves, paths and seamless loops. Diagnose boundary jumps. |
| P1 GIF | Select range, rate, speed, direction, alpha, palette, dithering and reusable settings. Show a bounded estimate then exact encoded size. Preserve cancellation and long clips. |
| P1 automation | Allow revision-checked camera edits, preview, shot comparisons, seam and visibility evidence. Offer a restricted Cinematographer through trusted setup. |
| P2 delivery | Cut between cameras and queue separate views. Add APNG, animated WebP and a playable video option in independent increments. |

## Architecture overview

```mermaid
flowchart TB
  Editor[Free editor rig] -->|freeze| Source
  Browser[Camera browser and pilot] -->|commit| Project
  Project -->|camera and clip| Source[Shot source]
  Project --> Pose[Node pose evaluator]
  Pose --> Resolver[Resolve shot at source frame]
  Source --> Resolver
  Plan[Output dimensions and clock] --> Resolver
  Resolver --> Monitor[Viewport monitor and guides]
  Resolver --> Capture[Private clean capture]
  Capture --> Review[MCP evidence and sheets]
  Capture --> Scrub[Scrub preview]
  Capture --> Sink[Encoder and file preview]
```

A shot combines a source, clip, output rectangle and timing. Reuse existing fixed-camera math and the private capture lifecycle. Keep the legacy turntable fit and its pivot transform on its own branch. The explicit camera branch leaves the scene root in world space. Static operations have no dependency on advanced timeline features.

## Components and interfaces

### Camera and frame

Proposed TypeScript boundaries, with field names illustrative.

```ts
type ShotSource =
  | { kind: 'fit' }
  | { kind: 'viewport', pose: FrozenCamera }
  | { kind: 'camera', cameraId: string, animated: boolean }
  | { kind: 'sequence' }

type OutputGate = { width: number, height: number }
type Sample = { sourceFrame: number, startTicks: number, holdTicks: number }
type FramePlan = { source: ShotSource, gate: OutputGate, samples: Sample[],
                   ticksPerSecond: number, repeat: boolean }
type ResolvedShot = { cameraId?: string, frame: number, view: number[],
                      projection: number[], near: number, far: number,
                      mode: 'perspective' | 'orthographic' }
```

- Freeze project generation, revision, clip, visibility, shading and current camera together. The current view uses the actual rendered orientation, position, active lens, clipping and aspect, including exact axial views. Capture matrices for parity at matching aspect. The named path reads its own record with deterministic lens defaults shared with native fixed renders. Discard inactive lens fields. Use the explicit output selection when set, otherwise offer current view. Legacy calls without a source retain Fit. Unavailable choices explain why.
- The gate is the rectangle that will be encoded. At matching aspect preserve view and projection. On aspect change hold vertical FOV or ortho height, recompute horizontal extent and apply normalized offsets measured in full frame widths and heights. Positive X/Y move the subject right/up. Label cropping or revealed horizontal area. A viewport aspect shortcut rounds to supported integer dimensions and previews the actual result. First limit each side to 1–1024 pixels with total at most 1,048,576, subject to renderer capability. Offer 960×540, 540×960 and existing squares. Validate before allocation.
- For named views derive a normalized orthogonal basis from position, target and up, including rolled and overhead poses. Reject a zero forward vector or collinear up. Missing up uses the existing fixed-camera convention. Support automatic depth planes from posed bounds and manual finite 0 < near < far. Keep framing fixed during depth selection. Empty views during a camera move are valid with a warning and finite fallback planes. Keep the all-hidden project error.
- In the camera browser show output, startup and lock independently. Inspector edits, explicit pilot Apply and Capture/Replace use one undoable document transaction each. Free look rotates around the eye. Translation moves eye and target. Orbit rotates around the chosen point. Show the pivot and offer focus on selection. Entering pilot saves the entire editor state, changes a draft and previews it. Cancel restores the editor state without a project mutation. Check revision on Apply. Reject replacing, deleting or changing shot parameters of a locked camera until explicitly unlocked. A lock protects authored data while following a moving subject remains possible.
- Draw selectable frusta and target lines on a helper layer. Output monitor and scrub use the same resolver, with proportional lower-resolution rendering for interactive preview. Draw guides in UI coordinates above the output. Suspend hidden previews, coalesce pending requests, keep one active render and one latest request, release resources on close. Start with a 384-pixel monitor long side and 12 Hz cap. Validate performance before increasing either.

### Data flow

```mermaid
sequenceDiagram
  participant UI
  participant Plan
  participant Frame as Frame evaluator
  participant Render as Isolated renderer
  participant Codec
  UI->>Plan: Freeze shot and validate schedule
  loop Scrub or encode sample
    Plan->>Frame: Source frame and output gate
    Frame->>Frame: Pose nodes, resolve camera, update lighting
    Frame->>Render: Posed scene and matrices
    Render-->>UI: Draft preview on request
    Render-->>Codec: Clean top-left RGBA on encode
  end
  Codec-->>UI: Final bytes for preview and save
```

Capture sessions expose on-demand frame access and disposal. Evaluate each requested source frame from immutable input. Bind camera-relative lighting and grain with the effective camera and logical output height for each capture. Use the same evaluator in GIF palette sampling and encoding. Include all rendering and timing inputs in request identity. Abort, revoke URLs and discard late work on change, close or project replacement. The displayed encoded preview and saved bytes must match exactly. Retain the current separate browser and native save routes.

## Data models

### Native project

Keep named cameras outside the part/group namespace. Add optional outputCameraId separate from presentation.defaultCameraId. Extend camera records with optional locked, framing shift, manual depth interval and node bindings. Store orientation once through target/up. Derive inspector rotation and roll from that basis, and focal length from vertical FOV using a documented 24 mm reference height. Store the projection-specific lens alone. New fields require reader validation, gated minimum writer versions, deep cloning, archive round-trip and undo coverage. Reserve the next free format on landing. Preserve legacy documents with no new fields.

```mermaid
erDiagram
  PROJECT ||--o{ CAMERA : owns
  PROJECT ||--o{ CLIP : owns
  CLIP ||--o{ CAMERA_TRACK : contains
  CAMERA_TRACK }o--|| CAMERA : references
  CAMERA_TRACK ||--|{ CAMERA_KEY : samples
  CAMERA }o--o| NODE : rides
  CAMERA }o--o| NODE : targets
  CLIP ||--o{ CUT : orders
  CUT }o--|| CAMERA : selects
```

- Optional clip cameraTracks use one track per cameraId with sorted distinct integer frames in [0,endFrame]. Use full pose keys with eye, unit quaternion, focus distance, lens, framing shift and outgoing hold, linear or smooth easing. Convert local forward and up to target and up on evaluation. Hold outside the keyed range. Apply shortest-arc slerp and scalar/vector interpolation with the same eased parameter. Split multi-turn presets into intermediate keys. Keep projection fixed per camera and require explicit migration or rejection for incompatible keyed lens changes.
- Evaluate node poses and world matrices first, then camera keys, attachment, target aim and roll, then projection. Binding stores optional attachment node and optional aim node with separate local offsets. Use the attachment's transformed point and orthonormal rotation, keeping inherited scale out of the lens. Convert the existing pose and keys when binding to preserve world placement at the specified frames. Target mode aims toward the transformed target offset with authored twist about the viewing direction. Validate singular transforms and coincident aim. Give a deterministic reference-up fallback at poles. Sampling is independent of request order.
- Camera tracks are native authoring data. Keep them out of GLB node tracks and model geometry counts. Reject destructive edits with dangling references and show affected IDs. Allow explicit clear or remap in an atomic transaction. Cover clip duplicate, shorten, delete and undo. Preserve existing startup fallback for legacy files.
- Presets generate ordinary editable keys in a single transaction with collision preview. Include dolly, truck, orbit, crane, drift, follow and a control-point flythrough. Show duration, axis, distance, target and closure before apply. Loop presets match endpoint pose and tangents. A seam report compares first and boundary camera, lens and projected subject motion, flags velocity jumps and shows the actual last displayed sample. A cut or a missing sample has a distinct result.
- Sequence mode selects the last cut at or before the source frame. Require a first cut at zero and distinct sorted frames. Cuts switch instantly, preserving clip time. Reverse playback uses the same source-frame lookup. A fixed camera choice ignores cuts. Batch uses independent sources and one frozen clip snapshot.

### Output schedule and codecs

Use ascending presentation time even when source frames reverse. Keep source fps at 24. Express FPS presets as supported divisors of 24 with equivalent frame steps and show effective output cadence after speed scaling. Offer positive rational speed presets from 0.25× through 2×. Keep existing full-clip defaults. Validate 0 ≤ start < end ≤ clip end. For forward repeat sample [start,end), for once append end even for uneven steps and hold it for one source tick. Reverse reverses ordered samples with their holds. Ping-pong walks to the inclusive far endpoint then back without adjacent duplicate turns, omitting the duplicate return start on repeat. Derive each leg's holds from traveled source intervals. For 0–4 step 1, a repeating bounce is 0,1,2,3,4,3,2,1 with eight ticks. Quantize cumulative elapsed boundaries after speed scaling. Reject unrepresentable delays explicitly. Keep duration independent of step.

Preserve deterministic global GIF palette and binary transparency by default. Offer a palette budget and optional image-space ordered dithering separately from authored lighting grain. Bound palette and size-estimation work. Label estimates approximate, report exact bytes after encoding. Keep reusable presets versioned in local preferences with portable settings, validate references separately, and exclude document data, output paths and credentials. A sequential batch previews filenames, disambiguates collisions, reports per-item outcomes and stops pending jobs on cancellation. Reuse the same frame stream for other formats. Keep format timing, alpha, loop metadata, container and runtime support explicit in each adapter. See [format research](../research/export.md).

### Automation

Extend native saved-camera commands and scoped inspection, with separate camera key operations. Expose a read-only shot plan and sampled preview through full and compact tools. Pin source, revision, clip, gate, output clock, per-frame matrices and evidence completeness. Match current sheet, view and payload caps. Never infer visibility for unsampled frames or compare shifted matrices against a fixed baseline. Reuse lowpoly-modler-4m0.16 for per-frame static evidence. Report clipping, occlusion, transparency and missing evidence separately. Return proposed export settings to the editor for review. No file write or external process is implicit.

The optional Cinematographer gets scoped camera and shot editing, read-only subject pose data, planning and previews. Enforce trusted role capability checks on every operation. Retain single-writer handoff, revision checks, independent review and the existing catalog when disabled. Geometry, materials, model keys, scene lighting, arbitrary file access and approval changes are outside the role.

## Error handling

Reject incompatible source combinations, invalid lens or units, stale camera IDs, out-of-range frames, degenerate bindings, invalid output sizes and unsupported codecs before allocating large buffers. Return field paths with camera, clip and frame when applicable. Never silently refit. Preserve recoverable settings and the last valid project. A dropped preview cannot re-enable Save. On errors or cancellation release GPU targets, encoder queues, URLs and pending jobs. Report completed files separately from failed or canceled items.

## Testing strategy

Start each increment with a failing focused test. Use asymmetric off-origin scenes and a landmark for image-space checks. Require matching normalized projected coordinates to within half an output pixel at equal aspect, comparable matrices within numeric tolerance and identical clean framing across UI, scrub, MCP and pre-quantization capture. Evaluate palette error separately. Cover top, roll, near-plane cuts, perspective, orthographic, portrait, extreme scene scales, staged poses and hidden objects. Exercise rapid requests, failed saves, stale generation and large clips. Decode bytes independently and verify dimensions, timing, alpha, loop and file identity.

Run relevant Vitest suites and npm run typecheck. Use npm run desktop:test:camera-gestures and desktop:test:toolbar-layout for navigation, and the packaged desktop:test:gif flow for file delivery in a disposable test environment. For protocol changes regenerate schemas, run npm run mcp:schema:check and cargo test --manifest-path src-tauri/Cargo.toml -p modler-mcp plus relevant ACP tests. Update user documentation alongside each surface.

Use a disposable copy of [Hadal Garden Titanium](../../../../example/hadal-garden/Hadal-Garden-Titanium.lowpoly). Compare garden-view with a 960×540 perspective escort and a portrait dock reveal. Sample abyss-drift at 0, 48, 96, 144, 191 and boundary 192. At 1× step 1 forward repeat expect 192 displayed frames and 800 centiseconds. Check static saved view while navigating elsewhere, intentional crop, foreground parallax, canards, dock visibility, moving light response and loop closure. Verify model, model tracks, textures and original file are unchanged. These are future acceptance cases.

## Appendices

### Technology choices

Use TypeScript, the existing Three.js scene, a pure shot resolver, native archive gates and the current GIF encoder. Maintain separate editor overlays and a private export renderer. Reuse the existing Rust host and generated schemas for agent access.

### Research findings

[Camera controls and storage](../research/camera.md), [GIF and format pipeline](../research/export.md) and [motion and MCP](../research/animation-and-mcp.md) document current limits, source links, test coverage and prior work.

### Alternative approaches

Capturing the visible canvas would couple dimensions and helpers to the workspace. Rotating the scene for explicit poses changes the relation to lights. Treating cameras as ordinary model nodes risks contaminating rigs and exports. Separate tracks and a shared camera evaluator isolate those concerns. A full nonlinear editor, audio and automatic geometry edits remain outside this scope.
