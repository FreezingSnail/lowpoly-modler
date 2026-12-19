# Low-poly modeler design spec

## Product

A general-purpose web editor for making low-poly 3D models on a laptop. A person with no 3D modeling experience should be able to build a model from simple shapes, paint it, and reopen it to keep editing. One project holds one asset or scene, such as a radio or a storefront diorama made from several parts.

picoCAD provides the workflow and capability benchmark. The visual target comes from ComfyRV's faceted silhouettes, simple geometry, and crisp, painted surface details with a PS1/N64-era feel. The benchmark models are original designs that exercise the range of shapes and techniques in the picoCAD examples. [picoCAD research](research-picocad.md) · [picoCAD example viewer](https://picocad.net/viewer/)

| Benchmark | What it exercises |
| --- | --- |
| Handheld radio | Combining primitives, repeating buttons, and painting a display |
| Storefront diorama | Arranging and grouping parts, reshaping a box into a sloped awning, and painting a sign |
| Small submarine | Pulling out and tapering a face, mirroring fins, and painting a stripe across faces |
| Stylized beetle | Building a rounded silhouette from low-segment parts and repeating jointed shapes |

## First milestone · Web editor

Build the storefront from a blank project on a laptop trackpad. Place the building and sign, reshape the awning, paint on the model, touch up pixels on the 2D canvas, then save and reopen the project. The radio is a smaller first-run exercise. Use the submarine and beetle to check the general-purpose toolset as it develops.

### Workspace and modeling

- Give the 3D viewport most of the window. Keep a compact toolbar and a parts list visible. Show the 2D pixel canvas when painting or inspecting a texture.
- Use a click to select a whole part. Expose named **Move**, **Rotate**, and **Resize** tools with drag handles and a visible **Snap** toggle. Provide **Add** for a box, low-sided cylinder, low-resolution sphere, and plane. The new part is selected and ready to place.
- Let users name, select, group, duplicate, mirror, and delete parts from the editing controls. Grouping preserves placement. Duplicated and mirrored parts are independently editable.
- Use a visible **Shape** tool to reveal the selected part's corners and faces. Provide a trackpad-accessible way to select multiple corners and move them together. Selecting a face exposes a **Pull Face** handle that extends it along its normal, adds side faces, and leaves the end face selected for further shaping.
- Orbit by dragging empty viewport space and zoom with two-finger scrolling. Provide visible **Orbit**, **Fly** and **Pan** controls, orthographic **Front**, **Side**, and **Top** views, **Frame Selection** (focus), and a pickable orbit-pivot indicator. Fly mode free-looks around a fixed eye and moves locally with speed adjustment; saved cameras can be piloted as a draft, cancelled back to the exact working view, or applied as one undoable edit. A collapsible Output monitor shows a clean 384-pixel-capped output-camera preview with UI-only framing guides, keyed by output camera, gate, revision and playhead; selectable saved-camera frusta, aim lines and editable target handles live on a separate helper layer outside scene bounds, ordinary picks and clean capture, with locked/stale target edits rejected and one undoable save-camera edit per drag. These camera controls remain available in Shape and Paint, while keyboard fly/focus commands are gated on text focus, active tool, drags and modifiers. Held fly movement stops on focus loss, camera mode change, pilot Apply/Cancel and Escape, and camera pilot/pick-pivot Escape is suppressed under text focus, dialogs or active drags. Keyboard shortcuts supplement the visible controls.

### PS1 visual style and lighting

Give the workspace an original late-1990s modeler-workstation look: warm putty chrome, ink-navy title bars, amber signal accents, square pixel rules, and raised two-tone bevels. Use bitmap-style monospace for section labels and compact Verdana for controls. Set models against a deep indigo stage; keep grid, handles, and UV guides readable, preserve gold selected/blue hovered geometry, and keep labels and keyboard focus clear at a 1280 × 800 laptop viewport.

Use crisp pixel textures and flat faces. A fixed, neutral light direction and an ambient floor give faces a few distinct brightness levels. Use a small repeating ordered dither to alternate between adjacent levels and retain the painted color at the brightest level. Apply the effect to both textured and solid faces. Anchor textured dither cells to the bound image's texel grid, using the same UVs and real width and height as nearest-neighbor sampling, including the image origin, edge clamping, atlas overflow pages, and older project dimensions. The pattern reads as part of the painted surface and moves with the model through orbit, zoom, and pan. Solid faces use a stable face-space fallback instead of screen coordinates. [picoCAD 2 manual](https://picocad.net/manual/#palette-and-shading)

Enable **Dithered lighting** by default and let users switch it off to inspect exact paint colors in any editor mode. Shading is a viewport effect. Because cells index texture pixels rather than screen pixels, the pattern is independent of display density and stays coherent in perspective and orthographic views. The flat 256 × 265 RGBA atlas and UV mapping remain the source of truth, and the editable project and GLB carry the authored asset. Camera-dependent texture warping and vertex jitter are outside this pass. A game can apply its own lighting to the exported asset.

### Painting and UVs

Paint directly on the model by default. A user can add a part, choose a color, and start painting using the editor's automatic UV mapping. The 2D canvas gives them a zoomable pixel view of the same texture and identifies the region used by the selected face. Both views update as the user paints.

The texture is a flat image. UVs are coordinates stored per face corner that tell the face which pixels to display. For a 3D brush stroke, sample the rendered surface along the pointer path and use the hit face's UVs to find each mark in the image. When a stroke goes around a corner, each side receives marks in its own mapped region. This also works when the two regions are separate on the image. [Three.js raycasting](https://threejs.org/docs/pages/Raycaster.html)

| Edit | Expected paint behavior |
| --- | --- |
| Move a corner or resize a part | Keep existing UV coordinates. The paint follows the reshaped surface and can stretch. |
| Change face UV coordinates | Change which pixels appear on the face. The flat image retains its pixels. |
| Pull out a face | Keep the end face's mapping and assign paintable regions to the new sides. Existing painted regions retain their placement. |
| Paint in either view | Change the pixels in the shared image and refresh both views. |

Use flat shading and nearest-neighbor texture sampling for the working view. Start with a color picker, pixel brush, and eraser. Use 256 × 265 pixel RGBA images as the starting texture size. Allocate separate regions for new faces and allow additional images when needed, so adding geometry preserves existing maps. Use the benchmark builds to decide whether different texture sizes, brush tools, or manual UV controls are needed.

### Manual undo

Expose **Undo** in the editor and bind it to Cmd/Ctrl+Z. A completed drag or brush stroke is one undo step. A discrete action such as adding a part or pulling out a face is also one step. Undo restores the affected geometry, mappings, and pixels together. For example, undoing a face pull restores the previous face layout and its texture mappings. Editing history belongs to the open session.

## Editor architecture

Ship a client-side TypeScript app built with Vite. React and CSS supply the toolbar, parts list, and paint controls. Use Three.js directly with `WebGLRenderer` for the viewport and Canvas 2D with Three.js `CanvasTexture` for the live painting surface. Distribute the Vite build as static files. Hosting is a release choice. [Vite static deployment](https://vite.dev/guide/static-deploy) · [Three.js CanvasTexture](https://threejs.org/docs/pages/CanvasTexture.html)

Keep a plain TypeScript project document at the center of the editor. Modeling and painting operations update that document. Build the Three.js scene and `BufferGeometry` from its parts, face loops, and textures. Triangulate the editable faces for rendering and retain the face identity for selection and painting. Picking and painting use the same triangles and UVs shown in the viewport. This gives the future exporter and assistant a shared model to work with. [Three.js BufferGeometry](https://threejs.org/docs/pages/BufferGeometry.html)

| Project data | Contents |
| --- | --- |
| Project | Stable ID, name, version, parts, groups, and texture records |
| Part or group | Stable ID, name, optional parent group, and local position, rotation, scale, and pivot |
| Mesh | Vertex positions and ordered face corners. Vertices and faces have stable IDs. Render triangles are derived from the face corners. |
| Face appearance | A solid color or a texture reference with UV coordinates per corner |
| Texture | Stable ID, dimensions, and a flat RGBA image |

Use a right-handed scene with +Y up and +Z forward and define one model unit as one metre. Use that convention for the labeled views and downstream export. [glTF coordinate system and units](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#coordinate-system-and-units)

## Editable project format

Use one `.lowpoly` file for a project. The extension is provisional. Package a UTF-8 JSON manifest and PNG textures in a ZIP using `fflate`. The manifest stores the editable project data, references images by in-package paths, and identifies the format with `format` set to `"lowpoly-project"` and `formatVersion` set to `1`. The package contains everything needed to move the project to another machine and continue editing. [fflate](https://github.com/101arrowz/fflate)

```text
project.json
textures/<texture-id>.png
```

Open projects through the browser's file picker and save a downloadable project file. On reopen, restore stable IDs, meshes, hierarchy, transforms, pivots, UVs, and painted pixels. Open a fresh edit history for the loaded document. Validate the manifest version, mesh and group references, and required images before replacing the open project. Show a clear error and retain the open project when a file is invalid or uses an unsupported version.

## Editor acceptance

1. Give a person with no 3D modeling experience a picture of the storefront to build using a laptop trackpad. Check that they can locate the camera controls, place and resize parts, and use Shape to lower the two front corners of the awning.
2. Paint on the storefront sign, then edit the same pixels on the 2D canvas. Paint a stripe around a box corner and check it from both sides. Reshape a painted face and verify that the paint stays attached and the flat image retains its pixels. Pull out a painted face and verify that the end retains its paint and the new sides are paintable.
3. Undo a completed geometry drag and a completed paint stroke. Each takes one Undo action and restores the affected project data.
4. Save the storefront, move the file, and open it in a fresh session. Check the part hierarchy, dimensions, geometry, face mapping, and pixels, then make another shape or paint edit on the reopened project.
5. Build an original radio, submarine, and beetle using the same tools to check the proposed range. Record gaps in the toolset against the models that expose them.

## Follow-on milestone · glTF export

Add export after the editor milestone. Use Three.js `GLTFExporter` to build a glTF 2.0 asset from the editable project. Default to a self-contained `.glb` containing the whole asset or scene and its textures. [Three.js GLTFExporter](https://threejs.org/docs/pages/GLTFExporter.html)

Import a freshly exported storefront into a clean Godot project. Verify dimensions against a known-size part, orientation against an identifiable front, the asset origin and arrangement of parts, and appearance across the awning and painted sign. Check that crisp pixel detail is achievable under the import and material settings, and document any Godot setup needed. Use the submarine as a second check for mirrored parts and paint crossing a corner. Camera-dependent retro effects can be considered separately as preview or engine presentation. [Godot glTF import support](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/available_formats.html)

## Follow-on milestone · Editable glTF import

Add **Import Model** alongside Open Project. The beginner chooses one self-contained `.glb`, or selects a `.gltf` and its companion `.bin` and image files together. If a file is missing, name it and let the user add it to the selection. Import the result as a named group in the current project, frame the new model, and keep its parts available for the usual Shape and Paint tools. One Undo removes the import. Save the project as a self-contained `.lowpoly` file.

The saved `.lowpoly` archive is the handoff for this milestone. Downstream consumers implement their own readers using the documented project format. The milestone ends at saving and validating the archive.

### First pass

The targets are static low-poly props and vehicles. In the 73 generated ComfyRV glTF files examined, all use a separate sibling binary file, and 22 also use sibling images. The first checkpoint uses `camp-chair` for material colors and editable parts, `roadliner` for a nested vehicle and a 1024 × 512 paint image, and `daytripper` for multiple textures and material primitives. Use a small self-contained static GLB as an additional input fixture.

Use Three.js `GLTFLoader` at the file boundary, then convert the selected scene into native groups, parts, triangle faces and RGBA textures. Resolve all external resources from user-selected sibling files. Also accept supported embedded resources. Validate the entire input and build the candidate document before committing it. Reject remote references and show actionable errors for missing or ambiguous files, unsupported required features, and assets beyond documented laptop limits. [Three.js GLTFLoader](https://threejs.org/docs/pages/GLTFLoader.html) · [Three.js LoadingManager](https://threejs.org/docs/pages/LoadingManager.html)

- Keep the source origin, metres, orientation, local transforms, hierarchy and part names through import and project save. Roadliner's authored nose points along +X. Keep each mesh instance independently editable, and keep per-face appearance when a node contains several material primitives. Use the default scene or the first scene when no default is named, and report any additional scenes left out. Preserve indexed connectivity. For non-indexed geometry, reconnect duplicated corners only at unambiguous shared edges within a primitive, retaining UVs per corner. Keep the source triangle layout. Users can join suitable triangles with the existing editing tools.
- Support opaque solid colors and base color images using clamp sampling and in-range UVs. Allow floating-point drift at the image edge such as the values just below zero in Daytripper. Convert linear material colors to the editor's sRGB representation, baking source tint into a separate editable image when required. Use the editor's flat shading and pixel sampling. Explain material features that are simplified, such as unlit shading and PBR maps. For the first pass, reject features that would otherwise lose essential geometry or coverage, including skins, morph targets, blended or cutout materials, unsupported compression, and repeating images. Animated rigid nodes can be imported in their rest pose with an explicit message that the clips are omitted. Game-specific metadata and behavior are outside the interchange contract. [glTF 2.0 specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)
- Store imported images at their original dimensions in the project, shared by the faces that reference them. Keep the original upper-left UVs and keep the images separate from the editor's fixed-slot paint atlas. The 2D texture view shows the source image and its UV outlines, with a fit view for large images. Painting in either view changes the same texture. When UV regions overlap, the corresponding surfaces share pixels and the UI should say so. Give solid imported faces an explicit way to allocate a paint region on the regular project atlas.

### Editor integration and checkpoint

Use an explicit imported image marker on texture records and persist it in the archive. Treat old records as existing slot textures. Keep imported UVs independent of slot bounds. Audit brush hit testing, eraser behavior, texture ownership after delete, face pull, and commands that assume fixed slots. Duplicate and mirror create an independent copy of each image the copied parts reference, preserving sharing within the copy. Preserve existing paint during shape edits. Use an actionable result when an atlas-specific operation cannot safely edit an imported mapping. Coordinate archive versioning with animation so either change can land first and older projects still open.

Document what a consumer needs to read the saved archive, including the manifest version, hierarchy and local transforms with pivots, face and vertex references, texture kinds, PNG paths, and upper-left per-corner UVs. The project data and texture payloads must be available inside the archive so a reader can reconstruct the edited model from that file alone.

Apply a successful import through a single EditorSession edit, with fresh IDs and texture IDs for each import. A failed, cancelled or superseded import leaves the project and history untouched. At the browser checkpoint, import the chair and RVs on a laptop-sized viewport, select and reshape parts, paint a body panel and edit the same image in 2D, undo, then save and reopen with the originals unavailable. Verify that the reopened project preserves hierarchy, placement, orientation, colors, UVs and painted pixels. Inspect the ZIP manifest and PNGs directly to confirm the documented archive is sufficient for a consumer. Use an original small fixture for automated checks and use ComfyRV assets locally for compatibility checks.

## Follow-on milestone · Basic animation

Start with rigid parts that move around pivots. A pivot marks where a door swings or where one limb connects to another. A part can use its own pivot for a simple motion. A group can act as a shared pivot for several parts or contain another pivot for a two-joint assembly. Use the existing part and group hierarchy so models made before this milestone can be animated.

### Rig and pose

Add an **Animate** mode with **Rig** and **Timeline** controls. In Rig, select a part or group, turn on **Set Pivot**, and move the pivot with the existing axis handles and snapping. Moving a pivot preserves the resting placement of the part and its children. Use **Attach to Pivot** to choose a parent group from the Parts panel. Attaching preserves world placement in the rest pose. If an edit would invalidate existing keys or require a transform with shear, show why the edit cannot be applied.

In Timeline, create a named clip, move to a frame, move, rotate or resize a part or group, and press **Set Key**. Show the selected target's key markers, the playhead, total clip length and current scale or scale-key state. Include playback, a loop preview toggle, and controls to scrub and move or delete a key. A new clip is one second long, with frames numbered from zero at 24 frames per second. The beginner can create a repeating motion by putting the same pose at the first and last frame. Keep the camera controls accessible on a laptop trackpad.

The Timeline also offers a **Camera Move** preview for the selected saved camera on the active clip. Choose **Dolly**, **Truck**, **Orbit**, **Crane** or **Drift**, the inclusive start/end frame range, distance or radius, axis, optional pivot (defaulting to the camera target), sweep, easing and loop intent; dolly/truck/crane translate the eye with fixed orientation and lens, while orbit/drift circle the pivot and keep the base camera's local roll. The preview lists the generated key frames, duration, pivot, sweep, closure, maximum rotation arc and gap, and the replacement range before applying. Multi-turn orbit/drift rotations are sampled into adjacent key arcs bounded by the short-arc limit (default 45°), orbit closure repeats the exact start pose at the end frame, and looping drift uses a periodic radial/axial path. Existing camera keys inside the range are reported as conflicts; applying them requires explicit replacement confirmation and preserves keys outside the range unchanged. **Apply Camera Move** commits fixed lens, shift and ordinary editable `CameraPoseKey` records in one atomic undo step, rejects locked cameras and too-short ranges before mutation, and repeated application of the same move is a no-op.

**Camera Follow** bakes a ride-and-aim follow move for the selected saved camera over a clip range: choose a ride node (attachment), an optional aim node (default the ride node center, or a preserved target when a node is picked with blank offsets), local or world ride/aim offsets, roll and easing. Omitted offsets derive the current camera eye/target at the start frame, matching the binding inspector. The preview lists generated frames, duration, resolved ride/aim node ids, offsets, target, distance, maximum rotation arc and gap, and the same replacement range/conflicts as Camera Move. Locked cameras, cameras with an existing binding, unknown nodes, singular node frames and zero aim directions reject before mutation; applying writes ordinary world-space keys in one undo step.

**Flythrough Path** edits a centripetal Catmull-Rom control-point spline directly: drag point handles on the viewport helper layer (the preview path polyline stays outside the document scene and clean capture), add/remove/reset points and inspect the selected point, choose open or closed paths, start/end duration, maximum frame gap, easing and an optional fixed aim target (otherwise the camera looks along the path tangent). Sampling follows approximate arc length so uneven control spacing still moves consistently, stabilizes camera up across samples with deterministic pole fallbacks for near-vertical motion, and enforces explicit limits: 2+ open or 3+ closed distinct control points (32 max), bounded frame step, adjacent key rotation (default 45°) and 64-key budget. Closed paths repeat the exact start pose at the end; applying reuses the same conflict preview, replacement confirmation and one-undo ordinary `CameraPoseKey` transaction, leaving model tracks and geometry untouched.

Moving a part in Timeline previews a pose. Resize scales the selected target about its pivot while a clip is active. **Set Key** saves the selected target's position, rotation and scale as one undoable edit. An omitted scale keeps the node's rest scale, matching older clips. Leaving the frame or clip discards an unkeyed pose. Leaving Animate restores the resting model. Scrubbing, playing, and staging a pose leave the committed project revision alone. Save and export use the committed project, so a pose on screen never replaces the rest pose implicitly.

### Clip data and export

Store clips in the editable project manifest. Each clip has an ID, display name, positive end frame, loop preference, and tracks keyed by existing part or group ID. Each track stores sorted, unique frame numbers and absolute local position and rotation poses. Existing files open with an empty clip list. The animation milestone introduces archive format version 2 for projects with clips and continues to read version 1. Renaming a node preserves its tracks. Deleting a node or group subtree removes its tracks in the same undo step. Shortening a clip past its last key requires removing or moving that key first.

An untouched track uses its rest pose. A track without a frame-zero key begins in its rest pose and interpolates toward its first key. After its final key it holds that pose through the end of the clip. Interpolate positions linearly and rotations along the shortest quaternion path. A full wheel turn uses intermediate pose keys to describe the intended direction.

A loop clip stores the same pose at frame zero and the end frame so playback and export meet without a hitch. The Timeline warns when loop is on and an open track differs in position, rotation or scale, names the affected nodes, and offers one Close Loop action that copies each resolved frame-zero pose (including a rest-derived start) to the end frame as one undo step. Loading and export never rewrite clips to close a seam. The clips inspection row reports the same closure state for agents. The GIF dialog separately previews the last-displayed, boundary and first output samples with source IDs and a pure advisory seam report (camera, lens, projected target, near-boundary velocity, deliberate cuts, ping-pong turns, occluded targets and missing coverage), keeping tolerances visible and never adding an output frame or repairing a seam.

Export a single core glTF 2.0 `.glb` with the rest model, embedded PNG textures, and each nonempty clip under a unique, readable export name. Export positions and rotations in parent space at times in seconds, with explicit samples at the clip boundaries. Preserve the existing axis and metre convention. Represent a pivot with an animated transform and a fixed child offset. Keep loop playback as a consumer setting. The editable project retains the loop preference. [glTF animation specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations)

### Compatibility and acceptance

Before implementing the animation interface, export a painted hinge fixture with a one-shot clip and a loop. Validate the GLB and play that same file in Godot's AnimationPlayer and Three.js's GLTFLoader and AnimationMixer. Compare clip names and lengths, rest and animated world transforms, off-center pivot behavior, and matching loop poses. Sample at least one frame between authored keys to check interpolation.

For the editor checkpoint, make a painted opening door and an original two-joint rigid assembly from ordinary parts. Set pivots, attach the parts, key and preview two clips, undo a key edit, and save and reopen the project. Confirm the exported animation matches the in-editor poses in both target engines. Check the static modeling, painting, and export workflow alongside it. A later milestone can use glTF skins for a continuous mesh that bends at a joint and run the same compatibility check on a skinned fixture.

### Code plan

**Export adapter.** In `src/export/exportGlb.ts`, add an animated scene path that takes resolved clips in seconds, with each track addressed by document node ID. The existing static builder stores a composed matrix on each object. The animated builder must populate Three.js position, quaternion, and scale for every node, including nodes without keys, because `GLTFExporter` writes TRS when clips are supplied. Write the node's `T(position) R S` on a carrier and put its mesh or group contents below the fixed `T(-pivot)` offset. This preserves nested pivots and static signed scale. Bind Three.js tracks to the carrier's UUID through a node ID lookup. Allocate readable, unique output names independently of those bindings. Keep the existing static export path for projects without exportable tracks. Use the animated path directly from the compatibility fixture with two in-memory clips before the archive or UI work.

**Document and archive.** Add `PoseKey`, `AnimationTrack`, and `AnimationClip` types in `src/editor/animationTypes.ts` and initialize `ProjectDocument.clips` to an empty list in `src/editor/document.ts`. A pose key has `frame`, `position`, and `rotation`; a track has `nodeId` and ordered `keys`; a clip has `id`, `name`, `endFrame`, `loop`, and `tracks`. In `src/storage/projectManifest.ts`, read the manifest as a version 1 or version 2 record. Version 1 supplies an empty clip list; version 2 requires clip data and validates it before accepting the reconstructed document. Write version 1 for a project without clips. Retain the ZIP and PNG layout in `src/storage/projectArchive.ts`.

**Key edits and pose sampling.** Put clip and key commands in `src/editor/animationEdits.ts` as `DocumentEdit` factories for use through `EditorSession.apply`. Remove orphaned tracks in `deleteNode` in `src/editor/partEdits.ts`, in the same edit as the deletion. Put `resolveClipTracks(document, clip)` and `sampleClipPose(tracks, frame)` in `src/editor/animationPose.ts`. The resolver supplies boundary poses; the sampler returns local pose overrides keyed by node ID and accepts a fractional frame. Normalize keys and handle equivalent quaternion signs consistently. The production exporter converts the resolved frames to seconds and passes them to the same adapter used by the fixture. Check that the resulting Float32 key times are strictly increasing before writing a track.

**Rig edits.** Add commands in `src/editor/rigEdits.ts` and reuse the matrix conversions in `src/viewport/partTransform.ts`. A pivot move adds `R S (newPivot − oldPivot)` to the node's parent-space position. For attachment, compute the node's current world transform, multiply it by the inverse of the new parent's world transform, and account for the node's pivot before decomposing it. Compare the recomposed matrix against the desired matrix to catch shear. Reject cycles, singular parents, and edits that change the basis of existing keys. Use the same edit path for attaching and detaching.

**Animate workspace.** Add the mode and route selection and tool events in `src/App.tsx` and `src/viewport/Viewport.tsx`. Reuse group selection from `lowpoly-modler-v5e.6`. Keep panel controls in `src/ui/AnimationRigPanel.tsx` and `src/ui/AnimationTimeline.tsx`, with a small workspace controller for the active clip, playhead, playback state, and staged pose. The viewport receives the committed document and a separate map of pose overrides. Evaluate both the selected node and its parents using that map when positioning the gizmo and converting a drag to local coordinates. During playback, update world matrices on existing objects in `src/viewport/sceneObjects.ts` and refresh the corresponding selection helpers in `Viewport.tsx`. Rebuild geometry and textures when the authored mesh or texture changes. Keep Save, Export GLB, and the live editing API on the committed document.

**Verification.** Extend the existing document, archive, transform, scene, and GLB test areas for these contracts. In the viewport, verify a child pose under a moving parent, stable mesh and material identities across scrubs, and cancellation of staged edits after a committed change. In the exporter, compare static and animated rest matrices for nested pivots and mirrored parts and check binding with colliding display names. Use the existing Godot import evidence harness as a template and compare one exact GLB in both engines before starting UI work and again after export is connected to the editor.

## Later work · Live assistant and desktop

Let OpenCode or Codex inspect and edit the running editor through a CLI or direct API. The DSL will describe operations such as resizing a part or filling a face and call through to the editor's Three.js-backed modeling operations. Live edits appear in the user's current project. Keep command syntax and transport open until the editor is working.

The web app remains a supported distribution target. Build the desktop app with Tauri 2, using the existing Vite bundle and leaving project, archive, export and editor code in TypeScript. Apple Silicon macOS is the first desktop verification target. A desktop build packages the same editor; the retained browser build and normal Vite development flow stay available. Use `npm run desktop:dev` for the Tauri development window and `npm run desktop:build` for the release `.app` at `src-tauri/target/release/bundle/macos/`. Packaged assets load from the app bundle with the Vite server stopped. [Tauri Vite integration](https://v2.tauri.app/start/frontend/vite/)
