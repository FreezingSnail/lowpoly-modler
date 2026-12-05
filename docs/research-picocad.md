# picoCAD — Research Notes

Research for a tiny 3D modeler project. picoCAD is the closest successful example of the genre: small, constrained, opinionated, and commercially viable.

- **Author:** Johan Peitz ([johanpeitz.com](https://johanpeitz.com)), published by Apskeppet AB (Sweden).
- **v1:** Built inside PICO-8 (128×128, 16-color, no GPU — software rasterizer). Distributed via itch.io, tens of thousands of downloads.
- **v2:** Rewritten in LÖVE. Windows/macOS on Steam and itch.io. Added texturing workflow, animation, GLTF export, project organization, UI themes.
- **Site:** https://picocad.net — **Manual:** https://picocad.net/manual (last updated 2026-03-29)

## Positioning

> "A tiny modeller for tiny models."

picoCAD explicitly targets the gap between pixel-art tools and full 3D packages. It markets the limitations. From the v2 manual:

> "Rich with limitations and restrictions, it lets you work without getting lost in a myriad of complex interactions."

From the v1 postmortem (manual Last Words): the original was expected to be "a curiosity that a handful of people would be interested in"; it became a community with jams and a recognizable aesthetic.

## Design DNA — The Constraint Stack

The whole tool is downstream of a few hard caps:

| Constraint | Value | Consequence |
|---|---|---|
| Display / texture | 128×128, 16 colors | Pixel-art texture editor; indexed palette; retro look |
| Lighting | None in v1 | "Shading" comes from per-color dithered light-map ramps |
| Topology | Vertex soup + faces | No edge loops, bevels, half-edge ops — only move/extrude/merge |
| Primitives | Cube, sphere, cylinder, pyramid, plane | Everything built by transforming primitives |
| Camera | 4 viewports | Three ortho views + one free 3D view; SPACE fullscreen |
| UV mapping | Per-face affine | PS1-style texture warp; fix by subdividing faces |
| Files | Plain readable text | Hackable, diffable, external tooling ecosystem |

Rule of thumb: **each feature must fall out of the constraints**, not fight them. 16 indexed colors gives you palette editor + shader + texture format in one small system. Flat colors + a dither ramp gives the "aesthetic" for free.

## Feature Set (v2)

### Modeling
- Four viewports: top / front / side orthographic + free 3D. Mouse or arrow keys orbit; wheel zooms; SPACE fullscreens a viewport.
- Add primitives via `[+]` button or right-click empty space. If added by right-click, mesh faces the camera of that viewport.
- Vertex editing: click or rectangle-select, drag; SHIFT adds to selection; arrow keys/WASD nudge; CTRL+arrows = finer nudge.
- Vertex ops: merge selected, snap to world grid, delete.
- Mesh ops: move (drag mesh), rotate (hold R + drag), scale (hold T + drag), move pivot (drag then hold SHIFT), mirror, clone, delete, copy/paste.
- Face ops: extrude along normal (E), delete face (X), per-face properties (F), per-mesh properties (G).
- Face properties: `color`, `double sided`, `shaded`, `textured`, `draw behind`.
- Project overview (`O`): hide, lock, folders, rename, merge folders into one mesh, duplicate.
- Undo/redo CMD/CTRL+Z/Y. Snap toggled by holding CTRL while dragging.

### Texturing
- Texture capped at **128×128, 16 colors**; one color is transparent. Import PNG (auto color-reduced) or drag-drop.
- UV mode: select faces (SHIFT for multiple), move/rotate (`R`)/flip (`H`)/scale (`T`) UVs, copy/paste UV maps, snap with CTRL.
- Pixel editor built in: pen, eyedropper, fill, line, rectangle, circle, marquee. Grid, zoom presets 1–4, pan.
- Palette (`P`): edit colors; define background and transparent slots; swap colors; generate gradients between two colors; auto-shade via "robot" button.
- **Light-map shading:** each palette color maps to a shading ramp; the ramp is a 32px-wide light-map, 2px per color, rows = shading levels, the pixel pair controls dithering. This is the key trick replacing real lighting.

### Animation
- One timeline. Each mesh has four tracks; clips dragged from a library onto tracks.
- Clip types: movement, rotation, scale, visibility (hide), oscillation (sine, with frequency).
- Clip properties: amount, easing curve, ping-pong, frequency (oscillation only).
- All animation relative to the mesh's current transform; rotation around mesh center point.
- Clips copy/paste across meshes; timeline length editable; CTRL disables snapping while scrubbing/moving.

### Export
- **GIF:** turntable render with camera start angle, duration or animation length, scanline color, FOV, text tag, dimensions.
- **Sprite sheet:** full rotation; controls for distance, tilt, height (look target), orthographic toggle, frame count, frame size.
- **GLTF:** `model.gltf` + `model.bin` + `model.png`.
- **OBJ/MTL:** `model.obj` + `model.mtl` + `model.png`.
- **Texture PNG** export.

### Settings / UX
- Snap to grid default on/off; texture grid size; RMB action in texture mode (pan / secondary color / pick); auto-backup interval; increment GIF filenames; pixel cursor vs OS cursor; invert zoom; UI theme.
- Reset settings by holding R during boot.

## Interaction Language

Consistent and worth copying:

- **Left click = act. Right click = context/advanced. Hover = target.** Most actions apply to whatever is under the cursor; no mode-switching toolbars in model mode.
- **Modifier-while-dragging** instead of persistent tools: CTRL snap, SHIFT pivot/add-select, R rotate, T scale.
- Keyboard-first for repeat actions: E extrude, X delete, F face props, G mesh props, O overview, M render mode, L shading.
- Arrow keys/WASD as fine adjustment parallel to mouse drags.

## File Format (v1/v2 text format)

Plain text, human-readable, one list per concern. Approximate v1 shape (per ecosystem parsers):

```
picoCAD model
v -0.5 -0.5 0.5
...
f 0 1 2 3 0 0 1 1 5 1 0 ...
```

Structure by section:
- vertex positions (`v x y z`)
- faces: vertex indices, UV coordinates per corner, color index, property flags
- mesh blocks (name, transform/pivot, list of vertices and faces)
- palette (16 entries)
- texture (128×128 indexed pixels, historically PICO-8 `0x` hex nibbles)

v2 adds JSON-ish metadata per mesh/object (`"visible": true`, `"locked": false`, folders), seen in OBJ→picoCAD2 import templates.

Implication for a new tool: a text format is cheap to write, easy to debug, and enables the third-party tool ecosystem that picoCAD got for free.

## Ecosystem / Prior Art to Mine

- **lucatronica/picocad-web-viewer** — JS/WebGL parser + renderer for picoCAD files. Contains the light-map spec (32px wide; 2px per palette color; rows light→dark; pixel pair = dither pair; columns ordered by PICO-8 palette index). Usable as a library.
- **danneu/picocadet** — TypeScript CLI + library. Parses models, renames meshes, flips, rounds vertices, merges overlapping verts, deletes unused verts, merges meshes, imports meshes between files, copies face UVs, exports OBJ with doubled-face normals. Good reference for the object model and tool operations.
- **Max-Kawula/obj-picoCAD2-import** — C OBJ→picoCAD2 converter; documents v2 file templates.
- **Huntrox/ObjToPicoCAD-GUI** — C# GUI port of an OBJ→picoCAD converter.
- **speakthesky custom shape pack** — community primitive packs; shows primitive presets are a cheap content channel.
- picoCAD 1 manual PDF (Steam app 2800590) documents v1 behavior and file quirks.

## Lessons for a Tiny Modeler Project

1. **Choose hard budgets first** (resolution, color count, vert/face cap, save size). Budgets eliminate whole feature categories and become the identity.
2. **Simple data model wins:** `Mesh { verts[], faces[] }`, face = `{ indices[], uv[], color, flags }`. Flat arrays; undo = snapshot of the model. No half-edge, no scene graph beyond transform + parent.
3. **Vertex extrude covers most low-poly forms.** Skipping topology operations (bevel, loop cut, boolean) removes the largest source of complexity.
4. **Interaction over tools:** hover-target + click + right-click menu + modifier-drag. This keeps the UI sparse (picoCAD's explicit goal) and is easier to implement than a modal tool system.
5. **Text save + OBJ export early.** These decouple the editor from asset pipeline needs and let external scripts fill gaps.
6. **Texture and shading are one system.** Indexed 16-color texture + dithered light ramps gives retro shading without a real lighting model.
7. **Animation as clips, not keyframes,** is enough for the "spinning asset" use case and much simpler: tracks are just arrays of `{type, start, duration, amount, easing}`.
8. **Build order that matches the dependency graph:**
   - primitives + vertex/face selection + extrude
   - software/flat rasterizer with ortho + free camera
   - palette + dither shading
   - texture editor + per-face affine UV
   - text save/load
   - OBJ + texture export
   - animation clips
   - GIF / sprite sheet export
9. **Don't over-generalize.** picoCAD succeeds as a curated artifact. v2 only added organization and animation after v1 had an audience; it did not compete on general modeling features.
10. **Name trivially:** it is a CAD-ish program, it is tiny, it is built on PICO-8 → picoCAD. The name communicates the whole product.

## Sources

- https://picocad.net/ — official site, highlights, screenshots
- https://picocad.net/manual — picoCAD 2 manual, last updated 2026-03-29
- https://johanpeitz.itch.io/picocad — v1 store page (PICO-8 version)
- https://johanpeitz.itch.io/picocad2 — v2 store page
- https://store.steampowered.com/app/3675940 — picoCAD 2 on Steam
- https://picocad.net/presskit — screenshots/press info
- https://github.com/lucatronica/picocad-web-viewer — parser/renderer, light-map spec
- https://github.com/danneu/picocadet — parser/toolkit reference
- https://github.com/Max-Kawula/obj-picoCAD2-import — v2 format templates
- https://github.com/Huntrox/ObjToPicoCAD-GUI — converter UI
- https://cdn.akamai.steamstatic.com/steam/apps/2800590/manuals/MANUAL-picocad.pdf — v1 manual
- https://itp.nyu.edu/camp/2026/session/36 — picoCAD-2 intro course session
- https://news.ycombinator.com/item?id=34101251 — author comments on naming/positioning
