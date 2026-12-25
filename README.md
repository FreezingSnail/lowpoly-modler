# Lowpoly Modler

A client-side low-poly 3D modeler for the web, with an optional Tauri desktop shell. Build editable models from primitives, paint pixel textures directly on the mesh, add normal-map relief, keyframe rigid animation, and export self-contained `.lowpoly` projects or glTF binary (`.glb`) assets.

**Manual & examples:** <https://freezingsnail.github.io/lowpoly-modler/>  
**Open web app:** <https://freezingsnail.github.io/lowpoly-modler/app/>

## Desktop agent setup

**Compact is the default** for in-app sessions, external setup and helpers
launched without a profile. Its tool catalog is 83.51% smaller on the wire.
In **Agent access**, copy the OpenCode configuration or choose **Full** for
the expanded schemas.

For Codex, leave the profile unset for compact. Existing profile flags still
work. To opt into full, set `args = ["--profile", "full"]` in
`[mcp_servers.lowpoly_modler]` and reconnect. See the
[setup guide](docs/desktop-mcp.md#quick-start) for a first installation,
verification and [conditional reads](docs/desktop-mcp.md#conditional-scene-reads).

> Inspect the summary once. Reuse IDs and revisions from earlier results.
> Ask for scoped details only when needed. Skip renders unless a visual check matters.

![Lowpoly Modler space station scene with lighting](docs/images/station-retro-lighting.gif)

**First Contact • The Wreck** — animated scene exported as a GIF; open the editable project at [`example/firstcontact.lowpoly`](example/firstcontact.lowpoly):

![First Contact • The Wreck animated GIF](example/first-contact-the-wreck.gif)

## Features

- **Modeling** — Box, chamfered box, plane, cylinder, tube, sphere, wedge, pyramid and car-body primitives; editable corners and faces; inset, bevel, cut, join, weld and simplify operations; groups, pivots, duplication, mirroring and linked copies.
- **Procedural tools** — Radial arrays, sweeps, revolves, mirroring and seeded part scattering with deterministic IDs.
- **Painting and textures** — 3D and 2D pixel painting, brush/eraser/shape tools, automatic UV allocation, shared multi-page atlases, per-copy paint overrides, texture sheet packing and PS1-style ordered dithering.
- **Normal maps and relief** — Assign tangent-space normal PNGs or author editable grayscale height fields per texture page, seed height from paint, bake mesh detail to normals, and preview under a movable light with a temporary lit view.
- **Animation** — Rigid part/group animation at 24 fps with position, rotation and scale keys, loop flags, Shared Rigs for reusable clip libraries and animated GLB export.
- **Import/export** — Self-contained `.lowpoly` ZIP archives, glTF/GLB import, bundled/model-only/animation-library GLB export, animated GIF recording and turntable sprite sheets.
- **Desktop extras** — Native file dialogs and in-place saves, bundled stdio MCP helper with 14 full-profile tools (22 in compact), an in-app agent panel, and a live Aseprite texture link.

Examples live in [`example/`](example): [First Contact • The Wreck](example/first-contact-the-wreck.gif) (animated GIF plus editable [`firstcontact.lowpoly`](example/firstcontact.lowpoly)), [Dakar • Crescent Bowl 3](example/dakar-crescent-bowl-3.gif) (animated GIF), the [Meridian](example/meridian) station scene, [The Last Pulse](example/the-last-pulse), [Resolute-808](example/resolute-808) and the standalone [Heliograph](example/heliograph) viewer.

## Web vs desktop

The same Vite/React/Three.js bundle runs in a browser and inside the Tauri WebView. Host capabilities differ:

| | Web | Desktop |
| --- | --- | --- |
| Project open/save | File picker; saves download a new file | Native dialogs; save back to the active file |
| GLB / GIF / sprite export | Browser downloads | Native save dialogs |
| Aseprite live texture link | — | Supported |
| Agent access | Browser `window.lowpolyEditorApi`, plus optional localhost bridge | Bundled MCP helper (stdio), scene socket and in-app agent session |
| Offline use | Cached/static assets only | Installed app and local project files |

The browser API and MCP tool contracts share the versioned editing DSL; see [Edit DSL](docs/edit-dsl.md), [Live editor API](docs/live-editor-api.md) and [Desktop MCP workflow](docs/desktop-mcp.md).

## Getting started

Requirements: Node.js 22+ and npm. Desktop builds additionally require the Rust toolchain and [Tauri v2 platform prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
npm install
npm run dev          # Vite dev server
npm run build        # typecheck + production bundle in dist/
npm run desktop:dev  # run the Tauri desktop app
npm run desktop:build
```

### Useful scripts

| Command | Purpose |
| --- | --- |
| `npm test` | Run the Vitest suite |
| `npm run perf:test` | Check playback, paint and motion-review regressions with a synthetic scene |
| `npm run perf` | Measure CPU costs and compare runs with the [runway performance suite](scripts/benchmark/runway/README.md) |
| `npm run perf:web` / `npm run perf:desktop` | Measure playback in a fresh Chrome or WDIO desktop build |
| `npm run typecheck` | Strict TypeScript check |
| `npm run manual:build` | Build the static manual into `dist/` |
| `npm run manual:check` | Validate manual metadata, links, anchors, assets and alt text |
| `npm run manual:preview` | Serve `dist/` under the Pages-equivalent `/lowpoly-modler/` path |
| `npm run build:pages` | Typecheck, build the app to `dist/app/` and emit the manual at `dist/` root |
| `npm run test:manual-pages` | Headless Chrome smoke for the built manual and `/app/` editor |
| `npm run mcp:schema:check` | Verify generated edit-batch/MCP schemas are current |
| `npm run bridge` | Start the legacy loopback bridge for browser agent access |
| `npm run godot:roundtrip` | Run the glTF/Godot round-trip checker |
| `cd src-tauri && cargo test` | Run the Rust desktop/scene/MCP test suites |

Desktop flow, packaged-app and browser regression scripts are listed in `package.json` and [`test/desktop/README.md`](test/desktop/README.md). Generated test evidence is written under `evidence/`, which is ignored by git.

### Development disk usage

Use `npm run dev` for browser work, `npm run rust:check` for Rust diagnostics and
`npm run rust:test -- -p modler-mcp` for a single crate. The desktop and native
MCP helper share Cargo outputs. The desktop library builds as an rlib only.
Development and test builds keep line information for workspace crates, omit
dependency debug symbols and disable incremental compilation. Use
`CARGO_INCREMENTAL=1 npm run rust:test -- -p modler-mcp` to trade disk space
for faster rebuilds.

Storage commands use Python 3.9+ on macOS or Linux. Add `-- --dry-run` to
preview cleanup. Stop desktop sessions before manual cleanup. Busy Cargo
profiles are skipped.

| Command | Effect |
| --- | --- |
| `npm run disk:usage` | Report local build, evidence and frontend sizes. |
| `npm run clean:dev` | Remove incremental caches, old pre-300.5 snapshots, superseded native MCP outputs, obsolete desktop libraries and WebDriver intermediates. |
| `npm run clean:wdio` | Remove WebDriver intermediates while keeping the runnable app, fixture and helper. |
| `npm run clean:deep` | Clear known Cargo profiles including release bundles, WebDriver executables and generated Wasm assets. Rebuild before running packaged tests. |
| `npm run clean:auto` | Run the same daily budget check as desktop staging. |
| `npm run archive:evidence` | Replace inactive evidence directories named `lowpoly-modler-*` with verified ZIP files under `evidence/`. Extract there to restore the original paths. |

Desktop helper staging checks disk use at most once per day. Above
`MODLER_TARGET_GIB` (default 8 GiB), it removes old snapshots and build
intermediates from profiles idle for `MODLER_STALE_DAYS` (default 7 days).
This is a soft budget. Recent profiles and current app binaries can exceed it.
WebDriver also drops its build intermediates after local tests by default.
Set `MODLER_KEEP_WDIO=1` to keep them for repeated packaged builds or
`MODLER_TARGET_GIB=0` to disable both automatic hooks.

Evidence archiving is manual and separate from all cleanup commands.
`MODLER_EVIDENCE_DAYS` defaults to 30 days. Existing ZIP files are never
overwritten. Folders containing symlinks or sockets are skipped.
Run `python3 -B scripts/test_dev_storage.py` to exercise cleanup in temporary directories.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/editor/` | Plain TypeScript document model, `EditorSession`, project lifecycle, primitives and modeling/procedural actions |
| `src/viewport/` | Three.js scene, picking, camera and lighting |
| `src/ui/` | React panels, toolbar, timeline, paint UI and dialogs |
| `src/paint/` | Painter, UV atlas allocation, texture sheets, height/normal maps and native normal baking |
| `src/scripting/` | Edit DSL, live editor API, MCP scene transport and schemas |
| `src/import/`, `src/export/`, `src/storage/` | glTF/GLB pipelines, GIF/sprite rendering and `.lowpoly` archive codecs |
| `src/desktop/` | Adapters for native dialogs, file I/O and Aseprite |
| `src-tauri/` | Tauri shell, scene socket server, MCP stdio helper and IPC crates |
| `manual/` | Static user-manual source: page fragments, shared shell assets and section metadata |
| `test/`, `scripts/` | Desktop browser/WebDriver flows, permanent fixtures, manual/build tooling (`scripts/build-manual.mjs`, `scripts/build-pages.mjs`) and the Pages-equivalent smoke |

## Documentation

- [Design spec](docs/design-spec.md) — product scope, document model and editor conventions
- [Project archive](docs/project-archive.md) — `.lowpoly` manifest, versioning and ZIP layout
- [glTF import](docs/gltf-import.md) and [Godot animation workflows](docs/godot-animation.md)
- [Normal maps and relief](docs/normal-maps.md)
- [GIF export](docs/gif-export.md) — current view, saved camera or legacy Fit framing with landscape, portrait, square and custom output dimensions
- [Edit DSL](docs/edit-dsl.md) and [Live editor API](docs/live-editor-api.md)
- [Desktop MCP workflow](docs/desktop-mcp.md) and [local browser bridge](docs/local-bridge.md)
- [Aseprite live texture link](docs/aseprite-link.md)
- [Codebase map](docs/codebase-map.html)
