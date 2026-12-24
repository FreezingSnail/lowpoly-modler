# Desktop MCP workflow

This is the user-facing workflow for the packaged Modler app and its bundled
stdio MCP helper.

## Quick start

**Compact is the default for modeling sessions.** Its tool definitions take 68,566
bytes versus 415,691 for full, an 83.51% reduction on the wire. Model token
cost depends on how the host presents those definitions.

Open a project in Modler and choose **one** connection.

- **In-app agent** — Open **Agent session**, select the local agent, allow
  access to this project and click **Start session**. Compact is automatic.
- **OpenCode** — In **Agent access**, copy the
  [configuration](#open-a-project-and-copy-the-setup) with **Compact** selected.
  Replace an existing entry for the same server.
- **Codex** — Edit `~/.codex/config.toml`. For a first installation, use
  the absolute path to the helper inside your copy of the app.

```toml
[mcp_servers.lowpoly_modler]
command = "/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
```

With no flag or environment override, the helper serves compact. Existing
`--profile compact` settings still work. To keep the expanded schemas, set
`args = ["--profile", "full"]` in that section, preserving any other arguments.
For a single Codex session with an otherwise argument-free configuration, run

```sh
codex -c 'mcp_servers.lowpoly_modler.args=["--profile","full"]'
```

After updating Modler, save your work and reopen the app with its matching
helper. Restart or reconnect the external host so it loads the new catalog.
Allow the connection in Modler when prompted. Test with a read-only request.

> Read the scene summary once and describe it. Skip renders and edits.

### Keep the session small

1. Start with `inspect_scene` and `{"query":{"kind":"summary"}}`. Reuse IDs
   and the revision from successful edit receipts. Avoid listing clips or
   cameras just to get a revision.
2. Request only the nodes and channels you need. For example, use one
   `keys` query with `nodeIds` and `channels:["rotation"]` for a moving assembly.
3. If you still have the rows and need to check freshness, use a
   [conditional read](#conditional-scene-reads). It still makes one call.
4. For contact or clearance, use `motion-analysis` first. Inspect the
   relevant frames with `thumbnail:true` and `targetPartIds`. Reserve
   full resolution for detail checks and final review.

From a source checkout, optionally verify the OpenCode configuration with
`npm run mcp:verify -- --config opencode.json`. To check a compact helper
directly, substitute its absolute path in this command.

```sh
npm run mcp:verify -- --helper "/absolute/path/to/modler-mcp"
```

## Tool catalog

Full exposes fourteen scene tools. The default compact
profile adds eight modeling workflow wrappers (22 total; see
[Catalog profiles](#catalog-profiles-full-and-compact)):

- `inspect_scene` — read-only full scene inspection, or one detail query.
- `apply_edits` — one revision-checked batch from the versioned edit DSL,
  including animation and paint commands.
- `render_scene` — one read-only PNG of the committed rest pose or a sampled
  clip frame, pinned to an inspected revision.
- `export_scene` — [animated GIFs and comparison grids](#export-animated-gifs) or one read-only GLB of the committed model, pinned to an
  inspected revision, in bundled, model-only or animation-library mode; assets
  above the inline cap are delivered locally through the native save picker.
- `save_project` — write the pinned committed document to the active
  project's authorized destination (no dialog, no path returned), with a
  cleared outcome and dirty-baseline report.
- `snapshot_project` — one standalone native `.lowpoly` archive blob of the
  pinned committed document, without writing a file or moving the dirty
  baseline.
- `new_project` — guarded replacement of the open project with a built-in
  `blank` or `prop-starter` template (dirty work requires local
  confirmation; no force flag, no path).
- `open_project` — open a native project chosen in Modler's file picker,
  as a pending/poll request (never a caller-supplied path).
- `import_model` — append a locally chosen glTF/GLB model (plus
  companions) as one undoable edit, on the same shared picker slot
  (never a caller-supplied path).
- `insert_component` — insert a saved native component archive with every
  identity remapped, under a fresh wrapper group or existing parent group;
  animation can be included explicitly (never a caller-supplied path).
- `camera_view` — transiently recall a saved camera in the desktop viewport,
  then restore the view saved before recall; it never edits the project.
- `bake_surface_normals` — preview and commit geometry-to-normal bakes
  through one cancellable job path shared with the desktop Bake panel
  (`start`/`status`/`cancel`/`commit`); comparison renders ride
  `render_scene` candidate fields.
- `assign_normal_map` — assign a user-picked tangent-space normal PNG
  to one named paint page through the same shared picker slot, with
  revision/generation pinning, exact page-dimension and 8-bit
  RGB/RGBA validation, and one undo step; optional companion to
  geometry baking (never a caller-supplied path or image bytes).
- Compact profile additions (22 tools total): `create_part`, `repeat`,
  `assemble`, `style_parts`, `build_assembly`, `render_preview`,
  `inspect_object` and `review_model`; see
  [Catalog profiles](#catalog-profiles-full-and-compact)
  and [Compact modeling workflow](#compact-modeling-workflow).
- `get_modeling_reference` — offline reference served from the embedded
  schema without opening the editor: `topic=index` (paged command
  index), `topic=command` (one command's constraints/defaults, including
  curated aliases such as `add-box`, `move-part`, `rotate-part` and
  `paint-face` with face-mapping prerequisites), `topic=primitives`
  (geometry/transform conventions), `topic=query` (bounded paged
  discovery of every advertised inspection query kind, or one kind's
  complete recipe with required/optional fields, projection allowlist,
  result fields, units/scope/continuation rules and a validated example;
  `edit-batch-preflight` is a read-only query distinct from the
  `apply_edits` write envelope),
  `topic=examples` (validated example batches, fetched by name), and
  `topic=intent` (bounded plain-language/modeling-intent search returning
  typed, deterministic profile-aware matches across advertised tools,
  canonical commands, inspection query kinds and validated recipes:
  `kind`/`type` is `tool`, `command`, `query` or `recipe`, each with
  when-to-use guidance and an actionable `nextCall`; exact tool names,
  curated tool/command aliases and query/recipe names rank above fuzzy
  keyword matches, command matches keep their curated fields and exact
  aliases, compact-only wrappers never appear in the full profile, and
  profile filtering stays exact; unknown and ambiguous input
  returns bounded static fallbacks without echoing request text). Wrong-topic
  lookups (`topic=command` with `bake_surface_normals`, a query kind or a
  recipe name, and likewise `topic=query` or `topic=examples`) keep the
  legacy nearest-name `suggestion` and add `kindSuggestion`,
  `suggestedKind`, `suggestedTopic`, `suggestedTool` and `nextCall` pointing
  at the correct kind/topic or direct tool call; the recorded phrase
  “normal map bake surface normals” ranks `bake_surface_normals` first.

### Opt-in modeling session replay and reduced context

Clients that make repeated reads can wrap their host `callTool(tool, args)`
function with `createModelingSession` from `scripts/modeling-session.mjs`.
The wrapper is opt-in and local to a client session. Start with
`session.refreshSummary()`; it pins the current revision and generation.
Cacheable scene reads require `{ pinned: true }` and are limited to the
documented stable kinds (including clips, cameras and keys). Identical reads
reuse the result only while generation, client, role and revision match.
Selection and other volatile reads remain fresh. Call `session.reset(...)`
after reconnecting as another client or changing role. A successful edit
receipt carrying `compact.revision` advances the pin and invalidates old
reads without a follow-up summary. Use `session.reference(id, loader)` or
`get_modeling_reference` through the wrapper to coalesce repeated reference
fetches. Keep writes explicit and revision-pinned; the wrapper never retries
an edit.

For animation inspection, read clips, cameras and keys once at the pinned
revision, use native `motion-analysis` for targeted contact/clearance triage,
and request only its suggested `render_scene` thumbnails. The thumbnail
request reduces a 512 × 512 image (262,144 pixels) to 320 × 320 (102,400
pixels), a 60.94% pixel reduction; this is image area only, not a token or
latency estimate. See `node scripts/benchmark/modeling-session-replay.mjs`
for a deterministic simulated replay using TOON-encoded summary data. It
measures fixture calls, cache reuse, receipt revision reuse and pixel math;
it does not contact a live editor or measure model tokens.

For keys, use `inspect_scene` with `{"query":{"kind":"keys","clipId":"clip-id","nodeIds":["part-id"],"channels":["rotation"]}}`.
`clipId` scopes the committed clip; `nodeIds` takes 1–32 distinct exact node
ids and cannot be combined with `nodeId` or `includeDescendants`; `channels`
is a nonempty unique subset of `position`, `rotation`, and `scale` (omit it
for all channels). A `set-key` command uses `clipId`, `nodeId`, a nonnegative
`frame`, and authored transform values such as a position vector and XYZW
rotation quaternion.

With `includeCompactResult:true`, a successful `apply_edits` reply includes
the exact revision, added/removed counts and totals, plus bounded created,
removed and journal-derived `modifiedPartIds`, `modifiedGroupIds`, and
`modifiedClipIds`. `journalAvailable:false` means those modified-id lists
cannot be trusted as a complete account; use `inspect_scene` with
`{"query":{"kind":"changes","sinceRevision":N,"generation":"generation-token"}}`
to resync, using the generation returned by a prior changes result. Id lists are
capped at 64 per list and share a 4,000-byte budget; `truncated` signals a
cap, while counts stay exact. Only successful replies have this block.

For portable, caller-owned context, use `createModelingCheckpoint` and
`restoreModelingCheckpoint` from `scripts/modeling-checkpoint.mjs`. Create a
checkpoint with `{projectName,revision,generation,client,role,ids}` from the
current summary and caller-selected IDs. Store the returned object and IDs
yourself. Restore with `{checkpoint,refreshSummary:session.refreshSummary,
client,role}`; it refreshes the summary and returns matching project identity,
revision, generation and IDs, or `null` when stale, malformed or out of scope.
It does not restore or mutate the editor, and a valid result does not replace
revision pinning on later edits.

The reusable helpers are `analyzeMotion` and `renderMotionPreviews` from
`scripts/modeling-motion.mjs`. `analyzeMotion(session,{clipId,targetIds,
frameRange,pairs,thumbnail:true})` requires a clip, frame range, and target
ids or pairs (up to 16 distinct targets). It returns native triage plus up to
four suggested worst-frame previews. `thumbnail:true` only marks those
suggested preview requests; it does not render inline. Pass the result to
`renderMotionPreviews(session,triage)` to issue targeted `render_scene` calls
with `thumbnail:true`, the triage revision and its clip id. These helpers are
client-side opt-in utilities, not separate MCP tools. For `render_scene`,
`thumbnail:true` rejects `views` and `frames` contact sheets. It caps the
larger output dimension at 320 while preserving aspect ratio, then rejects
either resulting dimension below 16 pixels.

The Manta audit observed 599 inspections, 177 identical repeats, 340 renders,
74 edits and 87 reference calls. Treat 177 as an upper bound on repeat reads
that might be reusable, not as 177 proven cache hits: scope, revision and
generation determine eligibility. Audit totals are observed workload counts;
they do not imply token savings. The current tool catalogs contain 14 full
tools / 415,691 bytes and 22 compact tools / 68,566 bytes. Catalog byte and
tool counts are measured artifact sizes, not prompt-token counts.

The server instructions are a short creation guide rather than a
repetition of every tool description: workflow stages are blockout →
silhouette → paint → motion → delivery; start with the compact
`inspect_scene` summary `{query:{kind:"summary"}}`, then use only scoped
`parts`/`faces` reads for named targets instead of a blanket full
`inspect_scene({})` (the summary's `selection` carries counts only, so
resolve selected IDs with a full read only when a request relies on
selection). Scale the guidance to the request and the tools actually
available, and keep inspection/advice read-only. Pin every
edit/render/export to an inspected revision (`apply_edits` never infers
revision, coerces input, or retries an edit), use +Y up / +Z front /
parent-local placement / XYZW quaternions, derive scale and palette from
the request, render early in two views to check the silhouette before surface
detail, add repetition and detail, make final contact and appearance checks,
and preserve unsaved
projects (save returns no path). Paint a known unmapped face in one
undoable batch (`make-face-paintable`, then `fill-face`). Detail that used
to be repeated inline — command constraints, primitive axes/dimensions,
inspection recipes, and example batches such as `rotate-child-group` for
spinning a child group on a named clip — is fetched offline via
`get_modeling_reference` instead. After a project replacement, use a fresh
summary or a query-free full `inspect_scene({})`. Verify the new identity and
revision before editing. On `stale-revision` or an uncertain write,
reinspect and recompute rather than automatically replaying. Never replay an
interrupted write or reuse prior ids. The compact profile serves a compact
variant of this guide that names the advertised wrappers (`create_part`,
`assemble`, `repeat`, `style_parts`, `build_assembly`, `render_preview`,
`inspect_object`, `review_model`), the text-only review default (`includePreview:true` adds an
optional same-revision sheet), and `apply_edits` as the advanced fallback.
It also teaches the targeted review/correction loop: identify important
features, capture a fixed-framing baseline before major changes, inspect a
small set of views, correct one supported issue, remeasure with `compareTo` to
check paint and animation survived, and stop once targets are met or evidence
runs out. Simple edits do not require extra review calls. Destructive work is
previewed first with `inspect_scene` `weld-preview` and needs separate explicit
authorization before applying; a preview grants no authority. The in-app ACP
scene prompt carries the same compact workflow and targeted-loop guidance.

The installed app does not need Node, npm, Vite or the legacy browser bridge.
The helper is a native sibling executable inside the app bundle and talks to
the open project over a user-private local socket.

For the bundle/build internals see
[desktop-mcp-bundle.md](./desktop-mcp-bundle.md). For the old browser and Vite
development path see [local-bridge.md](./local-bridge.md).

## Character workflow

Start with a scene summary and use the actual IDs and revision from the editor. For role-specific checks see [the specialist workflow](specialist-workflow.md#character-workflow), which includes a filled synthetic multi-view outfit handoff and stale-revision recovery case. For an ordinary session, pass that record in the worker instructions; no specialist tools or fields are required. In either helper profile, request `get_modeling_reference` with `{"topic":"intent","intent":"character silhouette attachment proportions"}`. Check the query index for the installed version before using the examples below.

| Pass | Check before proceeding |
| --- | --- |
| Reference | Pick the clearest evidence for each view. Measure shoulder, waist, hip, knee and ankle levels from crown to sole, excluding props and ornaments. Record footwear, perspective and inferred depth. Ask for a missing view only when it affects a decision. |
| Blockout | Compare neutral front, profile and rear silhouettes at consistent scale. Verify each attachment's parent and point of contact. Keep moving or projecting parts separate. |
| Surfaces | Model the head contour and paint facial features. Check asymmetric markings on the intended side and inspect translucent layers from both sides. Review each change up close and in context. |
| Motion | Check rest, compression, release, apex, landing and recovery. Inspect support points, grips and prop tips before secondary motion. |
| Delivery | Keep scenery outside the animated root. Check the saved shot at the requested aspect, including the actual last and first displayed samples. Report any missing coverage. Respect requests for in-editor review without exports. |

On a revision conflict inspect the intervening edits and rebuild only the affected commands. Preserve unrelated IDs, tracks, rest transforms and the save destination.

### Align an editor reference

Open **Reference** in the viewport and choose front, side or rear. Choose a local PNG, JPEG or WebP, then **Align**. Click two distinct landmarks on the image and the corresponding two model points in the same order. Adjust opacity, position or scale, then lock the result. Each view has its own alignment. Hide helpers for an unobstructed view. Images remain local to the session and disappear on project replacement. They are excluded from the project file, clean renders and exports.

### Preview a plant or saved gesture

The following `inspect_scene` arguments use the synthetic figure in `src/editor/characterFixture.ts`. Each request is independent at revision zero.

```json
{"query":{"kind":"target-preview","baseRevision":0,"clipId":"hop","rootId":"hip","jointId":"knee","tipId":"foot","startFrame":0,"endFrame":6,"target":null,"pole":{"x":3,"y":0,"z":0},"offset":{"x":0,"y":0,"z":0}}}
```

A null target holds the initial point. Set a world-space target to reach a fixed location. The pole selects the bend direction. Offset is local to the tip. Optional `aim` pairs a local `axis` with a world `direction`. Use a direct three-node chain and at most 121 inclusive frames. Inspect affected nodes, replacements and worst point and angle errors before applying.

```json
{"query":{"kind":"saved-poses","baseRevision":0}}
```

```json
{"query":{"kind":"pose-preview","baseRevision":0,"clipId":"hop","poseId":"peace","frame":12}}
```

Capture reusable poses in the editor on a shared rig. Only compatible controls can be keyed. To mirror, provide explicit symmetric binding pairs in `counterparts`. Unpaired controls are excluded. A rigid hand requires articulated controls before it can change gesture.

Both previews return ordinary `set-key` commands. When authorized, submit the reviewed commands in one `apply_edits` transaction with the same revision, at most four chunks and 64 commands per chunk. Discard stale previews. A failed solve or over-budget request returns no partial edits.

### Check scheduled frames

```json
{"query":{"kind":"shot-plan","baseRevision":0,"clipId":"hop","views":[{"cameraId":"front","frame":0}],"width":256,"height":256,"repeat":true,"fps":24,"clearance":{"subjectIds":["figure"],"safeInset":0.05}}}
```

Use one saved camera, a saved camera with `animated:true`, or a sequence cell with `source:{"kind":"sequence"}` and a frame. The cell anchors the comparison sheet. The clearance scan covers the displayed schedule independently. Include detached props in `subjectIds` and exclude the set. Check `clearance.complete` before interpreting the worst signed pixel margin per edge. Use the reported source frames for a follow-up contact sheet. The sample above detects a cropped prop at frame 11. A camera height of 8 restores 22.4 px on the right. See [GIF export](gif-export.md) for the dialog and limits.

## Supported test host

Verified for this ticket on:

- macOS 27.2.1 (build 26B131), Apple Silicon `arm64`
- Tauri 2.13.0, `Lowpoly Modler.app` built locally with
  `npm run desktop:build`
- OpenCode `v2.3.2`
- The installed app and helper were copied outside the checkout and launched
  with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`; `node` and `npm` were absent.
- No Vite server or legacy bridge listener (`127.0.0.1:1420` / `8787`) was
  running.

Windows and Linux are not verified by this ticket. The local bundle is
ad-hoc-signed for local validation only; it is not a Developer ID-signed or
notarized public release.

## Install

Build or obtain `Lowpoly Modler.app` and copy it outside the source checkout:

```sh
cp -R "src-tauri/target/release/bundle/macos/Lowpoly Modler.app" \
  "$HOME/Applications/Lowpoly Modler.app"
open "$HOME/Applications/Lowpoly Modler.app"
```

The app and helper are separate Mach-O executables inside the bundle:

```text
Lowpoly Modler.app/
  Contents/MacOS/lowpoly-modler   # app
  Contents/MacOS/modler-mcp       # stdio MCP helper
```

Moving the app is supported. The helper path is recomputed from the running
app executable, but any configuration you already pasted into an MCP host still
contains the old absolute path and must be pasted again.

## Open a project and copy the setup

1. Open **Lowpoly Modler**.
2. Open or create a project. The **Agent access** panel is in the editor.
3. The panel reads the bundled helper and shows a copyable OpenCode v2.3.2
   configuration. If the helper is missing or not executable, it shows an
   unavailable message instead of inventing a path.

The panel produces this shape:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "lowpoly_modler": {
        "type": "local",
        "command": [
          "/Users/you/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp",
          "--profile",
          "compact"
        ],
        "codemode": false
      }
    }
  }
}
```

Keep the executable path as one array element, including any spaces.
The **Startup catalog example** selector sets the profile independently
of any host plugin.

- **Compact** defaults to 22 tools with concise schemas and passes `--profile compact`.
- **Full** exposes 14 tools with expanded schemas and passes `--profile full`.

Selecting a profile updates the displayed configuration JSON, manual setup
fields, clipboard copy and diagnostic identity together so they agree exactly.
The selected example keeps any existing specialist flags (for example
`--specialist-config <path>`) and role configuration/enforcement;
`--profile` is replaced rather than duplicated. Selecting an example never
writes a host configuration file silently. The panel shows the selected
catalog's expected `catalogProfile`/`catalogFingerprint` identity and the
matching `npm run mcp:verify -- --config opencode.json --catalog-profile
<full|compact>` check. A reported `catalog-profile` or `catalog-fingerprint`
mismatch means the running helper is stale or was launched with the other
catalog profile: rebuild or restage the matching helper, reload the host and
reconnect. Hosts that lazily or defer tool loading may expose a different tool
subset after connecting; that host behavior is separate from the selected
catalog, and catalog byte savings are not promised under lazy loading.

The panel also shows the current helper capability summary (compact 22-tool
standard default, no specialist roles or review tools) with the capability
matrix, absent roles, writer ownership and startup guidance for supported
guided/role-filtered opt-in configs; configured role information shows the
role and enforcement without displaying config paths or credentials, and the
copied example preserves existing specialist flags. Isolated specialists are
explained as requiring host orchestration rather than a single session launch.
See
[specialist-workflow.md](specialist-workflow.md#setup-capability-summary-and-launch-guidance).

### Catalog profiles (full and compact)

The helper selects its advertised catalog explicitly:

- `--profile full|compact` on the helper argv (also `--profile=compact`), or
- environment variable `MODLER_MCP_PROFILE=full|compact`.

The CLI flag overrides the environment. With neither set, the helper serves
`compact`. Invalid values exit with code 2 and an explanation on stderr before
any MCP frame is written. For the full schemas, choose **Full** in Agent
access or replace `"compact"` with `"full"` in the command array above.

The compact catalog advertises the same fourteen full-profile tool names and
annotations plus explicit compact-only adapters (22 tools total: `create_part`,
`repeat`, `assemble`, `style_parts`, `build_assembly`, `render_preview`,
`inspect_object` and `review_model`)
with concise inline `inputSchema` objects and one minimal request in each
tool's `inputSchema.examples` array. It uses no nested `$ref`, `oneOf`, `anyOf` or
`$defs`: a host that drops nested schema combinators can still see the required
edit fields (`dslVersion`, `baseRevision`, `commands`), the inline `type`
command enum (all 121 generated command types), and a valid sample batch. It
keeps
`inspect_scene` summary and scoped/preflight queries, `get_modeling_reference`
lookup, the revision-pinned `apply_edits` envelope, rendering and delivery
reachable; long command variants, field constraints and recipes live behind
`get_modeling_reference` (`topic=index`, `topic=command`, `topic=query`,
`topic=examples`, `topic=intent`). The compact-only `create_part` tool accepts
an inspected `baseRevision`, stable `partId`, primitive, actual local
`dimensions` in meters, optional parent/position, explicit Euler
`rotationDegrees`/`rotationOrder`, `name`, hex or RGBA `color` and an optional
`placement` record; it compiles to one atomic native batch forwarded through
the same transport and planner. The compact-only `assemble` tool moves an
existing part with the same `placement` record (legacy default) or selects an
explicit `mode`:

- `placement`: the existing `placement` record (`relativeTo` plus `face` or
  `side`, or plus `align` world axes; optional `gap`/`axis`). Compiles to
  native `place-on-face` plus `align-parts`. Ambiguous combinations reject
  before forwarding.
- `attach`: `nodeId` (existing part/group) under `parentGroupId`. With no
  `offset` and `preserveWorld` true (default) it emits placement-preserving
  native `reparent-node`, so the node keeps its world placement without a jump.
  An explicit parent-local `offset` or `preserveWorld: false` emits native
  `attach-to-node`; direct self-cycles reject before forwarding and native
  hierarchy/cycle/key/shear checks stay authoritative.
- `fit`: `partId` of a centered primitive plus world-space `from`/`to`
  endpoints and canonical part-local `axis` (`x`, `y`, `z`, `-x`, `-y`, `-z`)
  emits native `fit-between`; coincident spans and non-canonical axes reject
  before forwarding.
- `connect`: a stable `partId`, `primitive` (`box`/`cylinder`), world-space
  `from`/`to` endpoints, positive `size`, optional cylinder `segments`
  (`8`/`16`/`32`), `parentGroupId`, `name` and `color` emits native
  `connect-points`; degenerate spans, invalid sizes and box `segments` reject
  before forwarding. The compact result returns the created part id and counts.
- `mirror`: exactly one of `partId`/`groupId`, parent-local plane `axis`
  (`x`/`y`/`z` through the parent origin), stable `idPrefix` and optional
  `name` emits native `mirror-group` or mirrored `duplicate-part` (correct
  reversed winding); generated ids are `${idPrefix}-${sourceId}`, the prefix
  is never created, and collisions/limits stay native. The compact result
  returns created ids and counts.

All modes commit as one undoable batch with native locks, keys, references,
issue paths and tolerances authoritative. The compact-only `style_parts` tool applies solid colour (`set-part`/
`recolor-faces`), named-material reuse/create/update, mapped gradient/stripes/
pattern/panels (planning `make-face-paintable` plus paint in one atomic batch)
or seeded detail presets to explicit part ids, a scoped group, faces or named
face refs, with a reusable palette, bounded affected counts and native locks/
atlas-limit/Undo semantics. The compact-only `repeat`
tool wraps one native `linear-array`, `radial-array`, `radial-group-array`,
`mirror-group` or mirrored `duplicate-part` command (linear row, radial ring or
axis-plane mirror with explicit source inclusion, count, spacing, axis, pivot,
degrees, rotation alignment and stable generated ids; seam-free ±360° sweeps)
and returns bounded compact counts and ids from one atomic Undo step. The
compact-only `build_assembly` tool compiles one inspected `baseRevision`, an
optional shared `palette` of named colours and 1–64 ordered explicit `steps`
into one canonical batch of at most 64 native commands: `group` (`create-group`),
`create_part`, `assemble` (placement/attach/fit/connect/mirror), `repeat`
(row/ring/mirror) and `style` (color/material/mapped paint/detail). Steps may
use `colorRef` palette aliases (never together with literal `color`), existing
material ids or earlier material-create steps, and explicit ids defined by
earlier steps. Duplicate ids, forward references, nested batches, malformed or
unknown ops and expansions past 64 commands reject with step-indexed fixed
guidance before forwarding; `preflight:true` plans the expanded batch through
the real read-only `edit-batch-preflight` query without applying, and apply
commits once with native revision/lock/atomicity/Undo authority, mapping native
`commands[i]...` issue paths back to `steps[j]...` and returning
revision/affected ids/counts with a bounded assembly summary.
`render_preview` composes front, side and three-quarter preset views (or
selected presets/columns) into one labeled PNG contact sheet through the native
render path with compact cell/framing metadata; optional targets, padding, zoom
and physical isolation focus the sheet without changing authored camera,
lighting, selection, document or Undo state. For comparing shots (FL8.16),
pass `cells` instead of `views` with explicit `{view | cameraId, frame,
optional clipId, optional animated}` entries (1–9 cells within the 1024 px
sheet cap) and optional `clipId` plus output-clock fields (`repeat`,
`frameStep`, `fps`, `startFrame`, `endFrame`, `speed`, `direction`,
`background`, `paletteBudget`, `dither`, `alphaPolicy`). The result adds the
same plan metadata as `render_scene`/`shot-plan`: `revision`, `clipId`,
effective cell `gate`, `sheet`, per-cell `sourceFrames` and
`viewMatrix`/`projectionMatrix`, `timing` from the shared GIF output clock,
honest `coverage` of scheduled frames by the sheet, and normalized dialog
`settings`. Static `views` calls and their compact metadata stay unchanged
(no matrices or plan fields unless a plan is requested); cells without a
`clipId` still sample their explicit frames read-only. `inspect_object` projects one
revision-pinned native spatial plus contact-graph read for a part or group
(world/local frames, mesh vs world bounds, centre/size/extents, +Y top/bottom,
touching ids, gaps/isolation and truncation) without mesh rows; `selection:true`
resolves selected part/group/face ids only through one internal inspection
and rejects a changed revision instead of mixing rows. `review_model` combines
bounded revision-pinned summary, intersections, contact-graph, geometry,
materials, parts and per-part spatial reads with optional same-revision
`visibilityChecks`, optional fixed-framing baseline capture (`captureBaseline:true`,
returning an opaque `baselineId` and scope receipt from a generation-scoped
in-memory cache) and an optional same-revision `render_preview` contact
sheet; it reports measured facts, explicit target pass/partial/fail
tolerances, heuristic gap/isolation flags, incomplete checks, affected ids and
suggested next actions, and never edits or repairs the scene. Each
`visibilityChecks` entry names exactly one saved `cameraId` or preset `view`,
1–16 distinct `targetIds` (parts or groups) and optional `clipId`/`frame`
(`clipId` requires `frame`; a bare `frame` samples every clip; neither samples
the rest pose). Optional `animated: true` requires a saved `cameraId` plus
`clipId` and `frame` and resolves that camera's clip lane through the shared
shot resolver (the native render returns the same resolved matrices and
`animatedCamera` metadata as `render_scene.animated`). Optional
`deliberateCrop: true` declares edge clipping in that check intentional;
matching clipped targets gain a separate `deliberate-crop` flag alongside
`clipped`, distinct from `occluded`. Validation bounds requests to 1–16
checks, at most 3 distinct cameras/preset views and 16 distinct target ids per
view; unknown/ambiguous ids, unknown saved cameras, missing clips, out-of-range
frames and invalid animated combinations reject before a review is returned,
and every underlying visibility render is pinned to `baseRevision` (a
mid-call revision change aborts with `stale-revision`). The native ID
visibility pass runs once per distinct view/pose/animated-camera key with every
occluder present and each target is reported with `visiblePixels`,
`silhouettePixels`, `visibilityRatio`, `approximate`, `status`/`reason`,
sample dimensions and caveats; check rows also carry resolved camera matrices
when available and `maskEvidence` (`present`/`missing`). Zero silhouette means
unmeasurable in framing, not occlusion; zero visible pixels with a reliable
positive silhouette means occluded in that view; alpha/masked materials and
subpixel targets (1–3 silhouette pixels) are marked approximate; results never
generalize beyond measured targets, views and poses. Visibility measurements
cause no image block.
When the native render supplies `visiblePixels.composition` (the helper
requests `visiblePixelMasks:true` with each visibility render), each target
also carries normalized occupied silhouette bounds (0..1 frame edges, origin
top-left), normalized edge margins (`left`/`right`/`top`/`bottom`/`min`),
visible fraction (`visiblePixels/silhouettePixels`), occupied frame fraction,
FNV-1a 64-bit silhouette/visible mask digests and a documented local
silhouette-edge luminance contrast (`mean |L(inside)-L(outside)|` with
`L=(0.2126R+0.7152G+0.0722B)/255` over 4-neighbour visible-silhouette to
non-silhouette frame pixel pairs, with min/max and edge sample counts).
Occlusion, clipping at a frame edge, declared `deliberate-crop` clipping,
transparency (alpha/masked), `transparent-foreground` occluders (alpha/masked
non-target parts covering silhouette pixels, with
`transparentForegroundPixels`), tiny/subpixel masks (1–3 silhouette pixels),
unknown/transparent background, missing masks/composition and lighting changes
are reported as separate flags/caveats rather than a single score.
`facts.visibility.frameEvidence` lists worst sampled frames separately by
weakest measured margin and weakest measured contrast (local separation) with
stable sample ids (`camera:<id>` or `camera:<id>:animated`, or `view:<id>`,
plus clip/frame/target), mask digests and separate boolean flag fields; the
structured `categories` block records exact clipped/occluded/deliberate-crop/
transparent-foreground/missing-masks/missing-composition sample ids (bounded 16
per category with `omittedCount`) and worst-list omission counts. Moving-camera
checks include resolved clip-shot `seamEvidence` from the shared seam report
(seam kind, boundary/last/first sample ids, issues and advisory caveat) and
`coverage`: scheduled output-clock sample frames are compared with the listed
check frames, incomplete/unavailable schedules are flagged and coverage is
never claimed complete beyond the sampled checks. These are descriptive
measurements over sampled frames only, never a universal artistic score, and
unsampled poses/frames are never inferred. Existing limits remain
(16 checks, 3 distinct views, 16 targets per view, 256-longest-side sample);
to sample more frames/views, page across calls by repeating `review_model` with
the next `visibilityChecks` slice at the same `baseRevision` and fixed framing
selectors.
Pass `captureBaseline:true` with 1–3 fixed `visibilityChecks` views (each 1–16
stored target ids; distinct camera/view plus clip/frame poses count as views)
to store an immutable baseline in a generation-scoped in-memory cache under the
editor session, grant and project generation: at most 4 baselines, 30-minute
TTL, 8 MiB total, oldest evicted first, and expired on helper restart,
revocation or project replacement. Each view captures the native fixed camera
matrices, viewport, pose, resolved target membership, measured geometry counts,
mapped and normal-mapped world surface fractions (empty denominators report
`unmeasuredReason` instead of a zero), bit-packed silhouette masks, per-target
visibility and composition evidence (bounds, margins, visible fraction, local
edge contrast, flags and mask digests) and an optional small thumbnail; no
archive or filesystem path is stored. The response returns an opaque `baselineId` plus a bounded scope receipt
(cache limits and stored bytes) and keeps masks/thumbnails in the cache for a
later `compareTo`. Capture is read-only (never changes selection, playhead,
dirty state, history or revision); stale revisions, invalid scopes and oversized
snapshots reject with fresh-capture guidance, while unsupported native
measurements degrade to `captured:false` so ordinary review stays available.
Later pass `compareTo:"<baselineId>"` with the current `baseRevision` (mutually
exclusive with `captureBaseline`) to compare against that stored snapshot. The
comparison re-renders each stored view through its stored fixed camera
matrices and pivot without auto-fitting, so changed geometry cannot move the
frame. Matched matrices are required for every compared view (animated saved
cameras store their resolved per-frame matrices and reuse them without
re-checking the static camera record); a render that returns different matrices
is skipped as `camera-matrices-mismatch`. Missing or changed saved cameras,
incompatible clip/frame poses, missing masks, deleted targets and altered group
membership are flagged and their affected deltas are skipped rather than
reported as zero. Reported measurements include
silhouette intersection over union from the stored and current binary masks,
per-target visibility changes, geometry/triangle counts, mapped world surface
area divided by measured surface area and independently tracked normal-mapped
area (empty denominators stay unmeasured), plus fixed-view mean color changes
at constant visible coverage; lighting changes are reported as confounders and
a higher UV fraction cannot prove markings survived. Matched sampled-frame
composition evidence compares occupied bounds, edge margins, visible fraction
and local edge contrast/separation only when camera matrices, resolution and
pose match; occlusion, clipping, deliberate crops, transparency, transparent
foreground, missing masks/composition, subpixel masks, unknown background and
lighting/matrix changes are flagged separately, and `worstSampledFrames` lists
weakest measured margins and contrasts (with ids, digests and view/pose)
without ranking unsampled poses or imposing an artistic score. Numeric deltas never
prove visual improvement. Unknown, stale, expired, evicted, replaced or revoked
handles reject with fresh-capture guidance, and comparison is read-only (no
selection, playhead, dirty, history or revision changes). The bounded text
summary carries a compact `comparison` block with coverage, deltas, flags and
next calls while full per-view/target drill-down remains in
`structuredContent.baselineComparison`.
Optional `focusIds` (1–16 distinct stored part ids) are read before general
sampling: focused nodes are measured first and the general sample fills only
the remaining 32-part budget, so a focus beyond part 32 still receives spatial
coverage or an explicit contact/intersection/geometry reason (for example
`contact-search-truncated:pair-budget` or `surface-search-truncated`) instead
of being called isolated or defect-free; focused bounds are labeled partial and
`structuredContent` carries per-node coverage and sampling scope.
Optional `detailPairs` (`[{detailId, supportId}]`, 1–16 distinct stored part
ids) use native rest-pose world-space face evidence to compare projected
detail/support spans in the selected support face plane and report overhang
and support-plane gap as measurements with the tolerance (default 0.001 m) and
face/plane distances. Possible near-coplanar pairs are reported only when
projected faces overlap, normals are nearly parallel within the angle
tolerance (default 5°) and the plane distance is within tolerance; each row
carries `candidate: true`, `defectClaim: false` and its tolerances. Bounds
alone never prove a defect and intentional contact or overlap alone warrants
no defect claim. Focused geometry candidates (including AABB enclosure/buried
suggestions) are warnings with confidence and caveats, not removal proof.
Surface face-pair (50,000) and per-part face (512) budgets stop explicitly in
`search.truncated`/`incompleteReason` and are surfaced as incomplete checks;
focused geometry query coverage is also reported in `coverage.focus` and
per-focus rows.
`review_model` is text-only by default (no image block); its first text block
is a bounded, self-contained JSON summary capped at 4,096 UTF-8 bytes with
revision, coverage and incomplete checks/budgets/reasons, limitations, ranked
findings with whole stable affected ids, bounded focus/visibility rows, omitted
counts and concrete next calls. Full drill-down evidence stays in
`structuredContent`; whole low-ranked findings, focus rows and visibility rows
are omitted (never sliced) when the text budget is tight, and isolation is
reported as heuristic or unverified when coverage is partial.
Composition/handoff fields (lowpoly-modler-4m0.15): optional `protectedIds`
(1–16 distinct stored ids), `acceptedViews` (1–9 distinct view/camera ids),
`finishIntent` (bounded text ≤512 bytes), `reviewLimits` (`maxReviewRounds`
1–8, `maxRetriesPerFinding` 0–4, `maxFindings` 1–16; defaults 3/2/16; may
only narrow existing mode C bounds) and `affectedIds` (1–12 distinct stored
ids changed by a structural edit) are echoed in the bounded `handoff`
summary (`structuredContent.handoff` and the bounded text `handoff` block).
The summary is explicitly non-submittable (`kind: "review-handoff-summary"`,
`submittable: false`, `specialistHandoffCompatible: false`) and lists the
required `specialist_handoff` fields (`version`, `fromRole`, `nextRole`,
`baseline`, `changes`, `outstandingFindings`); `specialist_handoff` rejects
the summary as-is, so carry its protected IDs, accepted views, finish intent
and review limits as inputs when authoring a strict handoff. Protected ids
are declared brief intent, not independently verified. `candidates` accepts
the same 2–3 additive neutral `{id, previewBatch}` entries as `render_preview`
(pinned to `baseRevision`, additive geometry/group commands only, no paint,
material, key, animation or destructive commands; with a configured trusted
role the candidate batch is also checked against that role's command matrix
before parsing or rendering, so a cinematographer may preview camera-only
candidates but not geometry) and renders them through
provisional `render_scene.previewBatch` under shared framing/lighting
controls, returning unlabeled image content blocks in `candidates[]` order
(MCP image blocks carry no label field) plus `candidateComparison`/summary
`candidates` metadata: per-candidate `previewDigest`, framing/lighting inputs
and `lightingSource`, `status` (`compared`, `framing-changed`,
`lighting-mismatch`, `lighting-unmeasured`), `framingMatched`,
`cellFramingMatched`, `lightingConsistent`, `lightingMeasured`,
`lightingStatus` and `chosenCandidateId: null`. Because native contact-sheet
responses omit `appearance.lighting` and reject `visiblePixelMasks` with
`views`, each candidate sheet without lighting is followed by a real
single-view `visiblePixelMasks: true` probe of the same candidate
`previewBatch`; measured probe lighting is compared, mismatches are reported
as confounders, and unavailable lighting stays `lighting-unmeasured`. No
candidate is preferred; commit only the chosen candidate's exact batch and
`previewDigest`. Framing drift, lighting mismatches, missing evidence and
stored-matrix/candidate incompatibility are explicit caveats; `storedCamera`
(baseline comparison) is incompatible with `previewBatch` and remains the
post-edit fixed-matrix path. When `affectedIds`
is supplied or structural comparison findings are present, `scopedReview`
lists affected ids, direct contact-graph `neighborIds` (≤16, truncation
flagged), accepted views and findings routed to owning roles (`geometry`,
`surface` or `animation`) with `sameViewRecheck: true` within the carried
review limits; the tool never edits, repairs or changes approvals.
Pass `includePreview:true` (and optional `views`) to add one same-revision
`render_preview` contact sheet after the text block. `apply_edits` remains the advanced fallback
for every canonical command or finer control the wrappers do not cover.
The full profile stays at
fourteen tools. The compact schemas are host hints only: the sidecar forwards
batches unchanged and native editor validation remains authoritative, so
unknown fields, unsafe batches, duplicate ids and stale revisions are rejected
exactly as in the full profile.

Measured `tools/list` wire bytes (UTF-8 bytes of the complete JSON-RPC response
line without the trailing newline, measured over stdio):

| Profile | `tools/list` wire bytes | Compared with full |
| --- | ---: | --- |
| full | 415,691 | baseline |
| compact | 68,566 | −347,125 bytes (−83.51%) |

These measurements cover the JSON-RPC response. Token usage also depends on the host framing and tokenizer. Regression tests pin both measured wire sizes.
The compact profile includes eight extra workflow tools while sending an
83.51% smaller catalog response; this measures schema bytes, not model tokens.

In-app ACP sessions launch the same bundled helper explicitly with
`--profile compact` (see [In-app agent sessions](#in-app-agent-sessions-acp));
the external setup panel also defaults to compact. The server catalog profile selection is
independent of any optional model-context/TOON host plugin.

#### Conditional scene reads

By default, `inspect_scene` returns the requested rows. To reuse them, send
`remember:true` alongside a `clips`, `cameras`, `keys`, `camera-keys`, `parts`
or `groups` query. The full TOON response includes a `cacheToken`.

```json
{"remember":true,"query":{"kind":"groups"}}
```

Keep the rows and token together. When you need a freshness check, repeat
the exact query, including filters and cursor, replacing `remember` with
`ifUnchanged`. Substitute the token from the first response for the example.

```json
{"ifUnchanged":"m123-0000000000000000","query":{"kind":"groups"}}
```

If the editor confirms the same authorized project and revision, reuse the
rows when you see a receipt like this.

```text
# TOON 4.4
cacheToken: m123-0000000000000000
kind: groups
revision: 7
unchanged: true
```

A valid but unknown, mismatched or evicted token usually returns fresh rows
and a new token. Stale cursors and revoked access still produce errors.
After context compaction, a role change or project replacement, discard
the token, refresh the summary and request needed rows again. Omit both
options to force a full response for that query.

The native helper manages these checks without a plugin. The optional
`createModelingSession` JavaScript wrapper can also skip requests entirely
when a client explicitly pins and reuses a known snapshot.

Successful `inspect_scene` calls in both MCP profiles return one `# TOON 4.4`
text document. They do not include `structuredContent` or a JSON fallback.
Decode the text with `scripts/inspection-result.mjs`. JSON-RPC framing,
other tools and error results are unchanged. The historical OpenCode adapter
remains disabled; see the [adapter status](../integrations/opencode-context/README.md).

Run `node scripts/benchmark/toon-read-replay.mjs` to reproduce this offline
comparison on Hadal Garden Titanium. The counts include the entire response
on each page, including cursors and the TOON label.

| Editor query | Rows | JSON bytes | TOON bytes | Pages passing the size guard |
| --- | ---: | ---: | ---: | ---: |
| Groups | 20 | 4,395 | 1,926 | 1 of 2 |
| Nereid and descendant keys | 167 | 33,222 | 14,910 | 3 of 3 |
| Nereid keys alone | 13 | 3,370 | 2,002 | 1 of 1 |
| Surface analysis | 22 sheets | 21,204 | 19,670 | 0 of 2 |

Each decoded page restored the original values. The replay also confirmed
that the current adapter passes the JSON text through unchanged. The final
group page has one row. Both surface pages save about 7.2%, below the 10%
minimum. The 13 Nereid keys are a subset of the 167 subtree keys, so the
two queries measure alternative scopes.

In a separate offline check, two fresh GPT-6 Luna readers each answered
five questions about the group hierarchy, frame 64, a material, coverage
and omitted colors. The JSON reader returned five exact values. The TOON
reader returned four, quoting the position array as a string. The numbers
matched. This single pair tests answer types and cannot establish a general
accuracy difference.

### Compact modeling workflow

A compact-profile agent can build, check and deliver a named model using one
revision-pinned step per call. Every compact wrapper compiles to a canonical
`apply_edits` command batch, so native locks, keys, references, budgets, issue
paths and single-step Undo remain authoritative. Use the `revision` returned
by each call as the next `baseRevision`; on `stale-revision`, inspect again and
recompute instead of replaying.

1. `inspect_scene({query:{kind:"summary"}})` — current revision, identity and
   counts.
2. `create_part({baseRevision, partId, primitive, dimensions, position,
   parentGroupId?, color?, name?, placement?})` — one sized primitive; pass
   `placement:{relativeTo, face|side, align?, gap?}` to place it on a named
   face or anchor in the same atomic batch. For a named grouped multi-part
   assembly, use `build_assembly` to compile ordered `group`, `create_part`,
   `assemble`, `repeat` and `style` steps (with optional shared `palette`
   `colorRef` aliases, material creation/reuse and read-only `preflight:true`)
   into one atomic batch; groups inside an assembly use the `group` step, and
   other commands without a wrapper use the advanced `apply_edits` fallback.
3. `assemble` — `placement` (face/side/align/gap), `attach` (`nodeId` under
   `parentGroupId`, placement-preserving by default or explicit parent-local
   `offset`), `fit` (`partId` between world `from`/`to` on a canonical
   `axis`), `connect` (new `box`/`cylinder` strut between world endpoints with
   positive `size`) or `mirror` (`partId|groupId` across a parent-local axis
   with `idPrefix`).
4. `repeat` — linear row (`partId`, `offset`, `count`, `idPrefix`), radial ring
   (`axis`, `pivot`, `sweepDegrees`, `phaseDegrees`, `alignRotation`) or mirror
   for a part or group; `includeSource` defaults true and generated ids are
   documented in the schema.
5. `style_parts` — solid `color`, named `material` reuse/create/update, mapped
   `gradient`/`stripes`/`pattern`/`panels` (one atomic `make-face-paintable`
   plus paint plan) or seeded `detail` presets, targeting `partIds`, a
   `groupId` or `faceIds`/`faceRefs` with a reusable palette.
6. `build_assembly({baseRevision, preflight?, palette?, steps})` — one
   revision-pinned ordered step list compiled into one native batch (at most
   64 expanded commands) for grouped assemblies, relative placement, shared
   styling/materials and mirrored detail; `preflight:true` stays read-only and
   all steps commit as one Undo. Native issue paths map back to `steps[j]...`.
7. `render_preview({baseRevision, views?, targets?, padding?, zoom?,
   isolateNodeIds?})` — one labeled front/side/three-quarter contact sheet
   with compact cells/framing metadata, read-only.
8. `inspect_object({nodeId|selection:true, baseRevision?})` — targeted
   spatial plus contact-graph bounds, +Y top/bottom, touching ids and gap/
   isolation evidence without mesh rows.
9. `review_model({baseRevision, target?, gapTolerance?, nearGap?, visibilityChecks?, focusIds?, detailPairs?, captureBaseline?, compareTo?})` —
   revision-pinned text-only bounded summary (at most 4,096 UTF-8 bytes: revision, coverage, incomplete checks/budgets, limitations, ranked findings with affected ids, bounded focus/visibility/comparison measurements, omitted counts and concrete next calls; no image block). `visibilityChecks:[{cameraId|view, targetIds:[...], clipId?, frame?, animated?, deliberateCrop?}]` measures target visible/silhouette pixels and ratios through the native ID pass (up to 3 distinct views, 16 ids per view, one pass per distinct view/pose, all occluders present, optional clip/frame pose, optional animated saved-camera lane resolution with resolved matrices and shared seam evidence), distinguishing zero silhouette (unmeasurable in framing), zero visible with positive silhouette (occluded in that view), and alpha/subpixel approximations; with native mask composition evidence it also reports normalized occupied bounds, edge margins, visible fraction, documented local silhouette-edge luminance contrast/separation, separate occlusion/clipping/deliberate-crop/transparency/transparent-foreground/missing-masks/missing-composition/unknown-background flags, mask digests, exact category ids with omitted counts, incomplete/unavailable coverage flags and worst sampled frames (ids/digests by weakest margin and contrast separately; paging across calls keeps revision and framing fixed; unsampled poses/frames are never inferred, coverage is never claimed complete beyond sampled checks, and no universal artistic score is imposed). `captureBaseline:true` with 1–3 fixed `visibilityChecks` views stores an immutable fixed-framing baseline in a generation-scoped in-memory cache (max 4, 30-minute TTL, 8 MiB, oldest eviction; expires on restart, revocation or project replacement) and returns an opaque `baselineId` plus a small scope receipt; it records camera matrices, viewport, pose, resolved membership, counts, mapped/normal-mapped world surface fractions, silhouette masks, per-target visibility and composition evidence, fixed-view appearance and optional thumbnails without changing selection, playhead, dirty state, history or revision. `compareTo:"<baselineId>"` (mutually exclusive with capture) re-renders stored views without auto-fitting and reports scene/target silhouette IoU from masks, per-target visibility loss/gain, geometry/triangle counts, mapped and normal-mapped world surface area fractions with unmeasured empty denominators, fixed-view mean color changes at constant coverage with lighting changes reported as confounders, matched sampled-frame composition deltas and worst sampled frames with separate flags, and skipped deltas when cameras are missing/changed, matrices differ, masks are missing, poses incompatible, targets deleted or membership altered; stale/unknown/expired/evicted/replaced/revoked handles reject with fresh-capture guidance and numeric deltas never prove visual improvement. `focusIds` prioritize up to 16 stored part ids before general sampling with coverage or explicit incomplete reasons (a truncated search never labels unchecked or candidate parts isolated or defect-free; relevant focus beyond part 32 is still measured or reasoned). `detailPairs:[{detailId,supportId}]` measure projected spans and overhang in the support face plane with tolerance (overhang/gap are measurements, near-coplanar pairs are candidate warnings requiring overlapping projected faces, nearly parallel normals and small plane distance; bounds alone never prove a defect and intentional contact/overlap alone warrants no defect claim). Full measured facts, pass/partial/fail target comparisons, heuristic flags, focus coverage, surface evidence, baseline receipt, baselineComparison drill-down, incomplete checks and suggested actions remain in `structuredContent`. Pass `includePreview:true` and optional `views` to receive that text summary first, then one same-revision preview image plus the same structured review. It never edits or repairs.
10. Correct findings with `assemble` (for example re-`placement` with the right
    `gap`/face) or `apply_edits` for any command outside the wrappers, then
    verify with the targeted `inspect_object`/`review_model` checks and a fresh
    render.
11. Deliver with `snapshot_project`, `save_project` or `export_scene`, all
    pinned to the verified revision and path-free.

For a targeted review and correction loop, identify the important features
first, capture a fixed-framing baseline with `review_model({baseRevision,
captureBaseline:true, visibilityChecks:[...]})` before a major change, build
with the batched wrappers, inspect a small set of views with `review_model`
(`visibilityChecks`, `focusIds`, `detailPairs`, optional `includePreview:true`)
or `render_preview`, correct one supported issue, then remeasure with
`compareTo:"<baselineId>"` to check paint and animation survived and show the
same views again. When the opt-in specialist tools are enabled, an independent
reviewer can start a fresh read-only context with `specialist_review` from the
host brief, approved views/references and current bounded evidence (never the
author's self-assessment or handoff transcript), submit a bounded verdict with
measured/subjective basis, affected ids, camera/pose/frame, suggested owner
role and verification criterion, route repairs to `geometry` or `surface`, and
recheck the same views; missing images or incomplete coverage are reported
incomplete and never success. Stop once targets are met or evidence runs out;
simple edits do not require extra review calls. Never claim visual verification
from numeric deltas alone or when checks or images are incomplete or missing:
the bounded
text keeps coverage, incomplete checks, limitations and next calls, and
`structuredContent` keeps the full evidence. Interrupted attempts (`stale-revision`,
`edit-outcome-unknown`, cancellation or a lost reply) recover by inspecting
affected state and recomputing, never by replaying a write or reusing prior
ids. For destructive work, preview consequences with
`inspect_scene({query:{kind:"weld-preview",...}})` first; a preview grants no
authority, so apply only with separate explicit authorization and a separate
`apply_edits` batch.

The kiosk demonstration is checked in as native fixtures
(`src-tauri/crates/modler-mcp/fixtures/transport-kiosk-review-loop.json`,
`transport-kiosk-interrupted.json`,
`transport-kiosk-review-incomplete.json` and the `fixtures/kiosk/` rows) and
exercised over packaged stdio by
`src-tauri/crates/modler-mcp/tests/stdio.rs`: summary → batched creation →
baseline capture → blocking cover → `review_model` with visibility, focus,
detail-pair and preview evidence → `weld-preview` consequence preview →
explicit authorized `assemble` correction → `compareTo` remeasurement
confirming paint/animation retention → two-view `render_preview` and path-free
delivery, under an OpenCode-like 51,200-character host retention cap. Separate
tests prove interrupted recovery without replay, no unsupported visual claim
with incomplete checks/missing images, and full/compact profile compatibility.

`get_modeling_reference` still serves the offline command catalog during the
compact workflow: `topic=primitives` lists axes, dimensions, face names and the
available `compactTools` with `apply_edits` as `advancedFallback`;
`topic=examples` returns validated batches with the same compact-wrapper
guidance; `topic=query`, `topic=command` and `topic=intent` back the scoped
reads, advanced fallback fields and typed profile-aware lookup (compact
matches include `create_part`, `repeat`, `assemble`, `style_parts`,
`build_assembly`, `render_preview`, `inspect_object` and `review_model`
routes and next calls; full-profile lookup never advertises those wrappers).
The compact
`tools/list` responses in `inputSchema.examples` provide one minimal request
per tool for discovery.

### Opt-in specialist brief and handoff

An unconfigured helper keeps the exact full and compact catalogs, fingerprints
and instructions above. A trusted host can opt in with
`--specialist-config <path>` or `MODLER_SPECIALIST_CONFIG=<path>` to append
four bounded tools: `specialist_brief` (the immutable host-owned versioned
modeling brief with user intent, units, palette, stage, objective, protected
landmarks, stable ids, approved checkpoints, view references and project
baseline, plus a bounded role `prompt` payload capped at 4,096 UTF-8 bytes),
`specialist_handoff` (strict version 1 handoff/result with changes,
outstanding findings and next role), `specialist_resume` (fresh summary plus
scoped reads before trusting cached ids) and `specialist_review` (independent
read-only visual review). Palette entries may optionally add `materialId` and
`finishRole` (`opaque`/`metal`/`glass`/`emissive`): when present, each
accepted handoff resolves the allowed project material ids against a fresh
read-only `materials` read, reports `resolved`/`stale`/`incompatible` bindings
(missing or renamed ids, colour mismatch, incompatible emission or protected
glass) and routes missing/incompatible additions to the owning `surface` role
with `ownerRole: "surface"` and `writesPerformed: false`. Legacy `{id,color}`
palette entries and unconfigured helpers keep their exact previous prompts,
response shapes and tool catalogs; the full example and limitations are in
[specialist-workflow.md](./specialist-workflow.md#explicit-project-palette-across-handoffs).
The prompt payload gives the
`director` a staged plan with named landmarks, proportional targets, approved
views, revision routing and approval rules, gives `blockout` only neutral
primitives, grouping, placement, repeats and render guidance with
scale/silhouette/negative-space finding codes, and gives `geometry` bounded
form-development guidance for loft, sweep, taper, bevel, smoothing, assembly
and procedural detail: preserve approved silhouette/attachment constraints,
reuse executable form recipes, check topology-edit impact with `weld-preview`
first and report unsupported/blocked previews honestly without stripping
relief/UV mapping or committing unsafe edits, and hand off surface damage or
required paint explicitly to `surface`; gives `surface` bounded palette,
material, selective-mapping, panel-paint, relief and normal-bake guidance
while preserving silhouette, transforms, keys and clips; gives `animation`
pivot-inspection, clip/keying, loop-closure and sampled-pose review guidance
(start/intermediate/end poses with `clipId`+`frame`, obstruction flags) while
preserving geometry, paint and unrelated clips and requesting structural
clearance/mount changes through `geometry`; its role, allowed tools/commands
and approvals come only from trusted host configuration and brief/handoff
text is data-only. A guided brief without a role keeps the ordinary catalog
and adds an `animation` stage only when the brief requests motion; static
briefs keep their existing stage sequence and guidance. Approvals and checkpoints come only from the trusted host
configuration; handoffs with approval, checkpoint, transcript, credential or
token fields are rejected. Stale revisions, replaced projects and
unverifiable cached ids fail closed with bounded errors that do not echo
caller text. `specialist_review` starts a fresh read-only reviewer context
(`action: "start"`) from the host brief, approved views/references and bounded
current evidence (for example text-only `review_model` visibility/compare
evidence), explicitly excludes author self-assessment/handoff transcripts and
rejects them as static errors, then accepts one bounded verdict
(`action: "verdict"`) and emits findings with severity, measured vs subjective
basis, affected ids, camera/pose/frame, suggested owner role and a concrete
verification criterion plus structured routing (`revise` to `geometry` or
`surface`, `request-evidence`, `complete`). Missing images, incomplete
coverage and coverage reasons are reported incomplete and never imply success;
rechecks must reuse the same approved views/poses after repair; the reviewer
never writes, saves, exports or changes approvals/roles and works in text-only
clients with one text content block. A deterministic native kiosk blockout
fixture demonstration, the deterministic geometry form-development and
weld-guard demonstration and the deterministic animation loop/sampled-frame
demonstration are recorded in
[specialist-workflow.md](specialist-workflow.md#deterministic-kiosk-blockout-demonstration),
[specialist-workflow.md](specialist-workflow.md#deterministic-kiosk-geometry-form-development-demonstration)
and
[specialist-workflow.md](specialist-workflow.md#deterministic-kiosk-animation-loop-and-sampled-frame-demonstration).

For stage guidance with ordinary tool access, omit the top-level `"role"`.
That opts into the guided single-context staged workflow (benchmark arm B):
one context keeps the ordinary full or compact catalog (21 base + 4
specialist tools, unchanged `tools/list`, fingerprint and instructions) across
blockout, geometry, surface, reviewer and corrective passes. Guided
`specialist_brief` and `specialist_handoff` responses add
`workflow: "staged-single-context"`, `guidanceOnly: true`,
`permissionsRestricted: false`, `toolAccessUnchanged: true`, `stageSequence`,
`stageIndex`, `nextStage` and `stageGuidance`; stage-recommended tools/commands
are guidance only, never a permission filter. Handoffs advance only the active
guidance stage, the next `specialist_brief` returns the next stage prompt, and
corrective reviewer/surface handoffs back to geometry are supported without
losing tool access. No stage, handoff, brief or prompt text can change role
permissions or approvals. The brief stage and handoffs never impose
permissions, and unconfigured ordinary sessions have no specialist tools,
stage guidance or handoffs. No model requires specialist configuration. To opt
into strict checks on either profile,
the host can explicitly select a specialist `"role"` (`director`,
`blockout`, `geometry`, `surface`, `animation`, `cinematographer` or
`reviewer`). With the compact
profile, the role filters `tools/list` to its capability matrix (base compact
tools in release order plus the four specialist tools), filters the
`apply_edits` command enum/examples for designated artists, and adds bounded
role guidance to initialize instructions, `_meta["modler/specialist"]`,
capability metadata and `get_modeling_reference` results. All roles can
inspect/render/review; `reviewer` is read-only; only `director` advertises
`export_scene` with trusted-host authorization; only designated artists receive
`apply_edits` and their relevant compact wrappers. The optional
`cinematographer` role is camera-only: it edits saved cameras, bindings and
camera key lanes on existing clips (`save-camera`, `bind-camera`,
`detach-camera`, `set-camera-key`, `replace-camera-keys`, `move-camera-key`,
`delete-camera-key`), reads subject poses and shot plans, and previews
compositions, while geometry, materials, model keys, clip lifecycle, lighting,
files, save and export stay denied. Reviewer findings can route back to it via
`suggestedOwnerRole`/`ownerRole: "cinematographer"`. The full profile keeps its
13 base tools, legacy configs without `"role"` stay byte-compatible, and unknown
or malformed roles fail closed at startup. Diagnostics understand the role
metadata and expected role catalogs while keeping the four specialist tools in
`extraTools`. Dispatch now enforces the same role matrix on every native tool
path and on expanded/compound batches (including `apply_edits` commands and
chunks, compact wrapper expansions, `build_assembly` steps and embedded
preview/preflight batches) before forwarding, with bounded indexed
`role-not-allowed` errors; reviewer remains strictly read-only, only director
exports, and surface bake commits cannot remove geometry. Existing scene grant
revocation/`access-denied` and `project-replaced` authority is unchanged;
unconfigured catalogs remain byte-identical. Explicitly role-configured
helpers additionally coordinate delegated write ownership across processes at
the native scene boundary: one authoring owner lease per run/specialist/project
generation/grant, parallel pinned readers, atomic `write-ownership-conflict`
for races, `write-ownership-lost` after release/timeout/cancel/failure or
replacement, stale-plan rejection after a user edit or other writer advances
the revision (reinspect and recompute, never replay), stale review-result
discarding, recovery-inspection enforcement after `edit-outcome-unknown`, and
ownership rechecks at asynchronous commit. Unconfigured and guided (no
explicit `"role"`) full/compact sessions keep ordinary single-grant behavior
and remain available to any model without stages. User editor actions are never
blocked by delegated ownership. See
[specialist-workflow.md](./specialist-workflow.md#delegated-write-ownership-and-interrupted-handoff-recovery)
for the full protocol, schemas, capability matrix, measured role
catalog/reference bytes, lifecycle and verification commands.

## Paste the configuration

Put the configuration in your OpenCode project config or global config. From a
project root, `opencode.json` is sufficient:

```sh
$EDITOR opencode.json
```

After editing the file, reload the configuration and check the server from the
project directory:

```sh
opencode reload
opencode mcp list
```

A healthy entry looks like:

```text
✓ lowpoly_modler  connected
```

### Choose ordinary, guided single-context or role-filtered

- **Ordinary (default):** do not pass `--specialist-config`; a normal full or
  compact session completes work directly with no specialist tools or
  handoffs.
- **Guided single-context (mode B):** pass a trusted brief configuration with
  no top-level `"role"`. The helper keeps all ordinary tools and dispatches
  across stages in one context; stage prompts and handoffs only guide.
- **Explicit role-filtered:** add an explicit top-level `"role"` to the same
  trusted configuration to opt into the role capability matrix, compact catalog
  filtering and dispatch enforcement (`director`, `blockout`, `geometry`,
  `surface`, `animation`, `cinematographer` or `reviewer`). Only this explicit
  role changes permissions. The optional camera-only `cinematographer` edits
  scoped camera data and camera keys, reads subjects and previews shots, and
  never receives model, material, lighting, file, save, export or approval
  grants; remove the config/role (or use an unconfigured helper) to restore the
  legacy catalog. Browser-only hosts without the packaged helper or native
  scene transport cannot activate it, and mode C isolated configs still
  require an orchestrating host.
- **Isolated specialists (mode C):** a host can coordinate explicit
  role-configured helpers with fresh contexts, a fresh independent read-only
  reviewer, finding routing to the owner role, same-view rechecks, bounded
  review/retry rounds and aggregate budgets through the host-side deterministic
  orchestration contract in `modler_mcp::orchestrator`
  (`lowpoly-modler-ej2.11`). Mode C is opt-in host orchestration over the same
  helper tools and role configurations; it adds no default catalog tool, keeps
  ordinary full/compact and guided single-context behavior unchanged, and only
  explicit role helpers delegate at the scene boundary. Unsupported delegation
  reports an explicit `staged-single-context` fallback (or blocks when none is
  configured), never silently degrades. The deterministic fixture/report
  demonstration and measured evidence are in
  [specialist-workflow.md](./specialist-workflow.md#isolated-specialist-orchestration-and-bounded-review-loops-mode-c)
  and
  [specialist-benchmark.md](./specialist-benchmark.md#mode-c-isolated-specialist-report);
  run `node scripts/benchmark/specialist-benchmark.mjs --example-mode-c` or
  `--check-fixtures` to inspect the simulated mode C report (no live model run
  or winner is claimed).

### Environment-specific configuration

`opencode.json` is ignored by this repository because its `command[0]` is an
absolute path on one machine. Never commit a developer path. Copy the starter
JSON from the **Agent access** panel in the app, or point at a helper path with
placeholders in examples:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "lowpoly_modler": {
        "type": "local",
        "command": [
          "/path/to/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
        ],
        "codemode": false
      }
    }
  }
}
```

After building or moving the app, verify the executable that the configuration
actually launches before starting a session:

```sh
npm run mcp:verify -- --config opencode.json
npm run mcp:verify -- --helper "/path/to/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
npm run mcp:verify -- --config opencode.json \
  --host-tools inspect_scene,apply_edits,render_scene,export_scene,save_project,snapshot_project,new_project,open_project,import_model,insert_component,bake_surface_normals,assign_normal_map,camera_view,get_modeling_reference
# Compact configs additionally report the eight compact-only tools:
# create_part,repeat,assemble,style_parts,build_assembly,render_preview,inspect_object,review_model
```

The script reads `mcp.servers.lowpoly_modler.command[0]` and runs
`modler-mcp-diagnose --expected-schema-dir src-tauri/crates/modler-mcp/schema`
(override the server key with `--server`, pass `--catalog-profile full|compact`
explicitly, or let it infer the profile from the configured argv; pass
`--diagnose <path>` to use an already built diagnostic binary). Exit code `0`
means the configured helper matches this checkout; exit code `1` means the
helper is stale and prints the matching `npm run desktop:build` (bundled app)
or `npm run desktop:stage-mcp` (development sidecar) rebuild command plus the
host reload instruction; exit code `2` means the diagnostic could not run.
When the helper matches but the host-reported tool list is short, the script
reports a cached host catalog instead of a stale helper: reload OpenCode and
start a fresh session rather than rebuilding. Rebuild and reload sequence for
configs that point at a copied app bundle:

```sh
npm run desktop:build
cp -R "src-tauri/target/release/bundle/macos/Lowpoly Modler.app" "$HOME/Applications/"
open "$HOME/Applications/Lowpoly Modler.app"
opencode reload
opencode mcp list
```

OpenCode v2.3.2 loads a project location and its MCP catalog lazily. The first
`opencode mcp list` for a fresh location, and the first one immediately after
`opencode reload` or a service restart, can print `No MCP servers configured`
or `○ lowpoly_modler  pending` even when the configuration and helper are
correct. Re-run `opencode mcp list` after a few seconds and wait for
`✓ lowpoly_modler  connected` before starting the agent session. Do not change
the configuration just because the first probe says no servers.

### When the tools do not appear

Use these checks in order to separate the four boundaries. The commands assume
`opencode.json` in the current project root and OpenCode v2.3.2.

| Symptom | Boundary | Check |
| --- | --- | --- |
| `opencode debug config` does not list your `opencode.json` | config discovery | Run from the project directory. OpenCode also merges configs from ancestor directories, so an inherited `opencode.json` can add extra servers. |
| Config lists the entry but `opencode mcp list` says `failed: ... NotFound: ChildProcess.spawn` | stale helper path | `test -x "<command[0]>"`. Moving the app changes the path; paste the new panel configuration. |
| Entry is `failed` with a startup or transport error | helper startup | Run the helper directly (see below). It must answer `initialize` and `tools/list` with fourteen tool names without an app project. |
| Entry is `connected` but the session has no scene tools | session catalog | Confirm the session was created after the server reached `connected`. A session created while the server was `failed` has no catalog; reload, wait for `connected`, then start a new session. |

Direct helper probe (no app socket required):

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
| "<command[0]>"
```

Both helpers report the same package version (`0.1.0`), so the `initialize`
result also carries additive build identity metadata under
`result._meta["modler/buildIdentity"]`:
`{ "buildId": "<16 hex>", "profile": "debug|release", "catalogFingerprint": "<16 hex>", "catalogProfile": "full|compact" }`.
`catalogFingerprint` is the canonical FNV-1a fingerprint of the selected
advertised tool catalog and changes on any schema change, including
constraint-only edits; `buildId` combines that fingerprint with the build
profile and crate version; `catalogProfile` names the selected catalog
(`compact` by default or `full`). None of these fields contains a filesystem path
or ticket id. Hosts that ignore `_meta` keep working unchanged, and older
helpers that omit `catalogProfile` are treated as `full` by diagnostics.

The response names all fourteen tools: `inspect_scene`, `apply_edits`,
`render_scene`, `export_scene`, `save_project`, `snapshot_project`,
`new_project`, `open_project`, `import_model`, `insert_component`,
`bake_surface_normals`, `assign_normal_map`, `camera_view` and
`get_modeling_reference`;
diagnostics go to stderr. With `codemode: false` the session exposes them as
`lowpoly_modler_inspect_scene`, `lowpoly_modler_apply_edits`,
`lowpoly_modler_render_scene`, `lowpoly_modler_export_scene`,
`lowpoly_modler_save_project`, `lowpoly_modler_snapshot_project`,
`lowpoly_modler_new_project`, `lowpoly_modler_open_project`,
`lowpoly_modler_import_model`, `lowpoly_modler_insert_component`,
`lowpoly_modler_bake_surface_normals`, `lowpoly_modler_assign_normal_map`,
`lowpoly_modler_camera_view` and
`lowpoly_modler_get_modeling_reference`. With no app
project, a scene call returns the structured `app-unavailable` error; that is a
transport result, not a missing tool.

#### Diagnose helper/host capability drift

If the session shows fewer tools than the fourteen names above, do not assume a
helper defect: the host's own catalog can lag a rebuilt helper until it
reconnects. The local `modler-mcp-diagnose` binary (not an MCP tool; it adds
no `tools/list` entry and never reads or modifies host configuration) checks
one helper directly over stdio:

```sh
modler-mcp-diagnose --helper "<command[0]>" \
  --expected-schema-dir src-tauri/crates/modler-mcp/schema \
  --host-tools inspect_scene,apply_edits,render_scene,export_scene,save_project,snapshot_project,new_project,open_project,import_model,insert_component,bake_surface_normals,assign_normal_map,camera_view,get_modeling_reference
```

`npm run mcp:verify -- --config opencode.json` wraps this check for the
configured executable; see [Environment-specific configuration](#environment-specific-configuration).

It runs `initialize` + paginated `tools/list` with bounded stdout (1 MiB /
512 records), an eight-page cursor cap and a 10s overall deadline, reaps the
child on every path, and reports the helper's `serverInfo`, its published
build identity (`helperBuildIdentity`, `expectedCatalogFingerprint`,
`expectedCatalogProfile`, `identityStatus` and `identityDiagnostic`). The
reported values let you distinguish a stale helper from a helper launched with
the wrong catalog profile: both `catalog-profile` and `catalog-fingerprint`
mismatches are reported explicitly. The advertised tool count and names are read
from the helper's paginated `tools/list` response rather than inferred from model
exposure; `tools/list` wire bytes are measured separately by the stdio profile
fixture tests, not by `modler-mcp-diagnose`.
It also reports advertised tool names, any expected tools missing from the helper, the number
of catalog pages read, and an `apply_edits` schema fingerprint (FNV-1a 64 over
canonical JSON of the advertised `inputSchema`). The human output surfaces the
build id, active build profile, selected catalog profile and catalog
fingerprint; JSON adds the same fields. A helper with the same package version
but a changed catalog is reported as `identityStatus: "drift"` with a
`catalog-fingerprint` mismatch; a profile mismatch adds a `catalog-profile`
mismatch. Older helpers that omit the initialize metadata stay readable and
are reported as `identityStatus: "missing"` with a clear restage diagnostic
instead of being treated as a handshake failure.

Capabilities are compared by schema shape, never by a command count. Each
`apply_edits` command type is read from `properties.commands.items`, its
fields from the resolved `$defs` entry for the full profile (or the inline
`type` enum for the compact profile), and `create-shape`'s `shape` enum values
are compared individually. The report lists precise mismatches such as
`missing-command`, `missing-field` (for example the optional `partId` on
`loft-profile`, `lathe-profile`, `sweep-profile` or `extrude-profile`) and
`missing-shape-value` (for example `annular-sector`). A helper that advertises
the same number of commands as the checkout still fails when one command or
field is stale; a constraint-only change falls back to the first differing
JSON path. Command and field lists are bounded, with
`capabilityMismatchesTruncated` set when the cap is reached.

`--expected-schema-dir` compares against the `scene-tools.schema.json` and
`apply-edits.generated.json` files in a checkout for the full profile, or
`compact-tools.schema.json` for the compact profile. Select the compact
expected contract with `--catalog-profile compact` (usually paired with
`--helper-arg --profile --helper-arg compact`). Omit `--expected-schema-dir`
to use the artifacts embedded at build time. Pass `--json` for the
machine-readable report. Exit
codes: `0` helper matches the intended build artifact, `1` drift detected in
the helper, `2` diagnostic failure (spawn, handshake, timeout, oversized
output, unreadable checkout schema). On helper drift the report adds
`remediation.restageCommand` and `remediation.restartInstruction`, matching
the helper path (for a staged sidecar, `npm run desktop:stage-mcp -- --profile
debug`, or `--profile release` for a packaged app; for a helper inside
`Lowpoly Modler.app/Contents/MacOS/` or `bundle/macos/`, `npm run
desktop:build`, followed by replacing any copied app bundle). The human
report labels these as `rebuild/restage helper:` and `reload/restart host:`.

`--host-tools` takes a comma-separated list of tool names the host reported
(copy them from the host yourself). That comparison is reported in a separate
section and never changes the helper verdict. With a stale four-name list such
as `inspect_scene,apply_edits,render_scene,export_scene` against a current
helper, the report keeps the helper section clean and lists the other nine
tools — `save_project`, `snapshot_project`, `new_project`, `open_project`,
`import_model`, `insert_component`, `bake_surface_normals`, `assign_normal_map`
and `get_modeling_reference` — as missing **from the host list only**: reload
the host and start a fresh session rather than rebuilding the helper.

The desktop staging command runs the same comparison after copying the helper,
including its build identity, and fails with the precise mismatch plus
restage/restart steps:

```sh
npm run desktop:stage-mcp                 # build, stage, verify
npm run desktop:stage-mcp -- --check      # verify the existing staged helper
```


### Recover a failed connection

OpenCode v2.3.2 does not automatically restart an MCP child that exited or
failed to spawn. After replacing or rebuilding the helper, or after an app move,
wait for the build to finish and run from the project directory:

```sh
opencode reload
opencode mcp list
```

`opencode reload` rebuilds the location and retries the server; `opencode
service restart` does the same for the whole background service. Restart any
session that was created while the server was failed. The shared log
at `~/.local/share/opencode/log/opencode.log` shows `mcp connected`,
`mcp connect failed` and `mcp transport error` lines for the same boundary.

Confirmed recovery: a killed helper child reports `failed` until `opencode
reload`, then reconnects with all fourteen tools. An absent helper path stays
`failed` until the file exists and a reload runs.

### Recover after a project replacement

Replacing the open project invalidates the old grant and closes its socket, but
the standalone helper process and its stdio MCP session stay alive. Modler
sends a machine-readable `project-replaced` end reason before the close, so the
same helper can tell a replacement from a deliberate Disconnect or an opaque
failure.

1. Call `inspect_scene({query:{kind:"summary"}})` with no cursor through the
   original MCP session. It opens a fresh grant and reports the new project's
   `projectName`, `generation`, and `revision`. A query-free
   `inspect_scene({})` also works if the full result fits the inspection limit.
2. Verify identity and reacquire any node ids through the new grant. Pin each
   edit, render or export to the newly inspected revision. Before recovery,
   detail queries, cursor continuations and writes fail with `project-replaced`.
3. An interrupted edit is never replayed. If it returned
   `edit-outcome-unknown`, complete a recovery inspection and check the
   relevant nodes and changes before deciding what to do next.

The same recovery applies after a `changes` query reports
`resyncRequired` with reason `project-replaced`: discard cached ids and use
the recovery inspection above before editing.

When the editor window closes or registers a new session, Modler ends the
standalone grant with `scene-reset`. Once a project window is active, the
next summary or full inspection through the same MCP session establishes a
fresh grant. If an edit lost its result during the transition, inspect and
verify its outcome before making another edit.

An explicit **Disconnect** reports `access-denied` and stays terminal. An
unexplained EOF or broken pipe reports `session-ended` and requires restarting
the helper/MCP session. The old grant never reaches the next project.

### Other MCP hosts

The helper is a plain stdio server. Any host that accepts a local command and
argv should use:

| Field | Value |
| --- | --- |
| Transport | `stdio` |
| Command | absolute path to `Lowpoly Modler.app/Contents/MacOS/modler-mcp` |
| Args | `[]` (compact default) or `["--profile", "full"]` |
| Env | none required (`MODLER_MCP_PROFILE=full` is an alternative to the flag) |

Start the host from the project directory only if your host needs a project
context. The helper itself does not read the current directory.

## In-app agent sessions (ACP)

The **Agent session** panel can host a local ACP harness (OpenCode) inside the
app. It passes the same bundled `modler-mcp` executable to the harness through
the standard ACP `session/new` `mcpServers` field with `--profile compact`, so
the embedded session exposes the compact 22-tool catalog (`inspect_scene`,
`apply_edits`, `render_scene`, `export_scene`, `save_project`,
`snapshot_project`, `new_project`, `open_project`, `import_model`,
`insert_component`, `bake_surface_normals`, `assign_normal_map`, `camera_view`,
`get_modeling_reference`, `create_part`, `repeat`, `assemble`, `style_parts`,
`build_assembly`, `render_preview`, `inspect_object` and `review_model`) with the compact scene
prompt and the same canonical editor validation. The standalone full-profile
setup above retains the fourteen released tools.

1. Open or create a project. The panel shows the selected harness executable.
2. Tick **Allow OpenCode to inspect and edit <project>** for the exact open
   project, then press **Start session**. Consent is required once per project
   generation and is cleared when the project or harness changes.
3. The app reserves a one-use attachment ticket before `session/new`, marks it
   live only after session creation succeeds, and supplies it only through the
   MCP child environment
   (`MODLER_MCP_ATTACH_TICKET`). It is not written to arguments, events,
   configuration files or diagnostics.
4. The MCP helper presents the ticket in its native hello. The in-app ACP
   session launches the helper with `--profile compact` explicitly, so its
   agent-visible tool catalog uses the compact inline schemas while the same
   canonical editor validation still applies. If the harness calls a scene
   tool while the ACP session is still starting, the call returns the
   actionable `agent-starting` error immediately; it is never queued. A retry
   after the session is ready claims the ticket atomically. Harnesses that start
   MCP lazily can keep the ticket unclaimed until the first tool call.
5. No separate **Allow** click is needed for this live project. Replayed,
   expired, wrong-project or invalid tickets fail closed with `access-denied`;
   the helper returns the ticket error to the in-app agent.

Use **Stop session** to end the in-app agent. The app closes the scene grant
before stopping the child. **Disconnect** or **Stop session** is also required
when the standalone host already holds a grant, or when an in-app session is
already active; starting another session reports the conflict instead of
silently sharing the project. Tickets and grants are cleared on failed startup,
stop, revoke, project replacement, window close, and abnormal child exit.

If the ACP host restarts the MCP subprocess after it stopped, start a fresh
in-app agent session. The old ticket cannot be reused. A project replacement
also stops the in-app session and consumes its ticket, so a helper relaunched
with that environment is denied instead of silently falling back to standalone
access.

### Verification for ACP sessions

- `cargo test --manifest-path src-tauri/Cargo.toml --test acp_scene_ticket`
  drives the independent ACP fixture through lazy claim, too-early
  `agent-starting`, replay rejection, failed `session/new` cleanup and project
  replacement. It asserts the exact standard MCP entry and that the fixture log
  contains `[redacted]` instead of the ticket.
- `cargo test --manifest-path src-tauri/Cargo.toml --test acp_specialist`
  drives the independent ACP fixture in opt-in specialist mode through guided
  and role-configured status, motion fixture apply, routed finding, denied
  permission, cancellation and resume, and asserts exact helper argv/ticket
  forwarding with no credentials, transcripts or unrestricted host tools
  forwarded. It is deterministic fixture evidence, not a live model run.
- `npm run desktop:test:build` and `npm run desktop:test:acp` drive the visible
  consent, start, permission and stop lifecycle in the packaged WKWebView
  against the independent ACP fixture.
- The standalone path remains covered by
  [`test/desktop/specs/independent-client.e2e.mjs`](../test/desktop/specs/independent-client.e2e.mjs)
  and the real OpenCode flow in
  [`test/desktop/specs/opencode-flow.e2e.mjs`](../test/desktop/specs/opencode-flow.e2e.mjs).

### Opt-in specialist workflows in Modler ACP

The Modler ACP host can load one trusted local specialist config from the app
config directory's `specialist-config.json` or the local host environment
variable `MODLER_ACP_SPECIALIST_CONFIG=<path>`. When present, the host appends
`--specialist-config <path>` to the bundled helper's existing compact argv in
`session/new`; the executable profile selection, per-project consent, one-use
ticket env, grant/lease lifecycle and single-agent default remain unchanged.
When absent, the helper argv stays exactly `--profile compact` and no
specialist status is exposed.

A config with a `brief` and no top-level `role` is guided single-context
(`mode: "staged-single-context"`, `roleConfigured: false`); an explicit
top-level `role` opts into `mode: "role-filtered"` with the fixed role
(including the optional camera-only `cinematographer`). A
mode C `workflow: "isolated-specialists"` config is recognized as host
orchestration and refused for a single ACP session with bounded
`specialist_orchestration_required`; it never forwards credentials,
transcripts, self-assessment or unrestricted host tools/executables.
For the `cinematographer` role the profiles view advertises its camera-only
tool subset, seven allowed camera commands and delegated writer ownership
while keeping export/save/model-key grants absent; see
[specialist-workflow.md](specialist-workflow.md#optional-cinematographer-role-camera-only-editing)
for activation, unsupported hosts, security boundaries and deterministic
fixture evidence.

ACP profiles views, subscribe snapshots, session info, ordered status and
`specialist` events and the React Agent session panel surface bounded
`mode`, configured `role`/`roleConfigured`, `activeRole`, `stage`, current
`revision`, structured `findings` (`code`, `severity`, `ownerRole`,
`affectedIds`) and `cancelled`/`resumeAvailable` state. The profiles view also
carries the bounded setup capability summary (in-app compact profile, mode,
configuration state, enforcement, review availability, writer ownership,
advertised/absent roles and the capability matrix); the Agent session panel
shows it with launch guidance, blocks single-session launch for isolated
host-orchestrated or invalid configs, and explains the unsupported host path
safely without exposing config paths or secrets. Metadata via
`_meta["modler/specialist"]` can update display fields only; unknown fields,
free text, paths and secrets are excluded and metadata can never grant a role
or change permissions. Cancelling marks the turn cancelled and resumable; the
next prompt clears the flags and resumes from a fresh summary, while stop or
restart releases the old ticket/grant and launches a fresh child. See
[specialist-workflow.md](specialist-workflow.md#opt-in-specialist-workflows-through-modler-acp)
for setup, recovery and deterministic fixture evidence.

The ticket mechanism is scoped to one window registration plus project
generation. It does not add a second tool vocabulary, request format or
authorization path: an in-app attachment uses the same header, request ids,
grant checks, result mapping and one-step Undo behavior as the standalone MCP
workflow above.

## Connect and edit

Open one Modler project window, then call `inspect_scene` from the local MCP
host. The first scene call connects automatically over the same-user Unix
socket. **Project access** shows the active client and offers **Disconnect**.

A standalone connection needs exactly one project window and can use it while
no other client or in-app agent holds it. Read the returned `revision` before
sending the first edit.

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Resize the sign",
  "commands": [
    { "type": "resize-part", "partId": "part-sign", "axis": "y", "factor": 1.25 }
  ]
}
```

Pass that object to `apply_edits`. `dslVersion` must be the JSON number `1`, not
the string `"1"`. A successful batch is one undo step, returns the new revision
and stable affected ids, and can be undone with one **Undo** in the app.

For the next edit without another full read, add
`"includeCompactResult": true` to the batch envelope. The successful result
then also carries a `compact` block: the new `revision` (usable directly as
the next batch's `baseRevision`), bounded `createdPartIds` /
`createdGroupIds` / `createdClipIds` and `removedPartIds` /
`removedGroupIds` / `removedClipIds` references, exact `added`/`removed`
part, group, face and clip counts computed from the applied before/after
diff, the signed `faceDelta`, and the new scene `totals`. The counts
reconcile exactly with a `summary` inspection; each id list is capped at 64
entries within a shared 4,000-byte id budget, with `truncated: true` when a
bound cuts a list (counts stay exact). Omit the field or set it to `false`
for the byte-identical legacy result, and rejected batches never carry
compact counts — they return the detailed `issues` with the document
unchanged. See [edit-dsl.md](./edit-dsl.md#result-and-inspection-types) for the full shape.

### Build a nested rig

`create-group`, `reparent-node` and `transform-group` expose the node hierarchy.
`set-pivot` moves a part's saved hinge while preserving its resting world
placement. Commands run in order, so a later command can reference a group
created earlier in the same batch. Reparenting preserves world placement, and
`"parentGroupId": null` detaches to the scene root.

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Assemble a head",
  "commands": [
    { "type": "create-group", "groupId": "group-body", "name": "Body" },
    {
      "type": "create-group",
      "groupId": "group-head",
      "name": "Head",
      "parentGroupId": "group-body",
      "position": { "x": 0, "y": 1, "z": 0 }
    },
    {
      "type": "reparent-node",
      "nodeId": "part-sign",
      "parentGroupId": "group-head"
    },
    {
      "type": "transform-group",
      "groupId": "group-body",
      "position": { "x": 4, "y": 0, "z": 0 }
    }
  ]
}
```

A successful apply reports `groupIds` for created or edited groups and for old
and new parents whose child links changed. Cycles, colliding ids, unknown or
part parents, keyed subtrees, singular parents and shear are rejected with
indexed issues and leave the scene untouched. `"preserveMotion": true` on
`reparent-node` moves a keyed assembly across a static positive-uniform frame
change instead of rejecting it (see [edit-dsl.md](./edit-dsl.md)). Export
retains the authored hierarchy.

### Rig a leg or antenna pivot

Move a part's saved hinge with `set-pivot` before you key its motion. The
command compensates the parent-local position so the resting pose and vertices
stay fixed while later rotation and keys use the new hinge.

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Hinge the antenna",
  "commands": [
    {
      "type": "set-pivot",
      "partId": "part-antenna",
      "pivot": { "x": 0, "y": 0.15, "z": -0.05 }
    },
    { "type": "create-clip", "clipId": "clip-idle", "name": "Idle" },
    {
      "type": "set-key",
      "clipId": "clip-idle",
      "nodeId": "part-antenna",
      "frame": 0,
      "position": { "x": 0.4, "y": 1.2, "z": 0 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }
    }
  ]
}
```

Send every `set-pivot` for a node before its first `set-key`. A part with
authored keys rejects a pivot change with `keyed-target` on `partId`; an
identical pivot is a no-op. `pivot-not-representable` reports a compensation
that would become non-finite.

`animate-rotation` bakes a signed spin into ordinary keys in one command —
for example three counter-rotating arcs over 288 frames:

```json
{
  "type": "animate-rotation",
  "clipId": "clip-spin",
  "nodeId": "part-arc-a",
  "axis": "y",
  "turns": 1,
  "startFrame": 0,
  "endFrame": 288
}
```

The rest pose is the node's current local pose in the working document;
samples are taken at most every 90 degrees so shortest-arc interpolation
preserves signed full turns (negative `turns` spins the other way), the
rest position is stored verbatim on every key, and no key carries a scale.
Ranges too short for the sampling cap reject with
`animate-rotation-range-too-short`, bakes over 2048 keys with
`animate-rotation-key-cap`, and existing keys inside the range reject by
default with `animate-rotation-conflict` (`onConflict: "overwrite"`
replaces only the in-range keys). Integer turns close the loop as
rotations; fractional turns end elsewhere. Like `set-key`, it bypasses the
part lock policy. The baked keys are ordinary keys: the timeline, `keys`
queries, the changes journal and GLB export all read them back unchanged.

`animate-orbit`, `animate-oscillate` and `animate-pulse` bake related motion
across up to 64 nodes in one command, each from its own parent-local rest
pose, with per-target phase stagger (`phaseCycles + i*staggerCycles`,
target `i` in `nodeIds` order). Three commands can author a ten-track,
12-second (288-frame) looping clip:

```json
{
  "type": "animate-orbit",
  "clipId": "clip-motion",
  "nodeIds": ["orbiter-a", "orbiter-b", "orbiter-c"],
  "axis": "y",
  "pivot": { "x": 0, "y": 0, "z": 0 },
  "cycles": 1,
  "staggerCycles": 0.25,
  "startFrame": 0,
  "endFrame": 288
}
```

`animate-orbit` positions each target at
`pivot + R_axis(360*(cycles*p+phase))*(restPosition-pivot)` and, unless
`alignRotation` is `false`, premultiplies the same rotation onto the rest
rotation; `animate-oscillate` offsets positions along a normalized
`direction` by `amplitude*sin(2*pi*(cycles*p+phase))` (rest rotation
verbatim); `animate-pulse` writes scale
`restScale*(1+amplitude*sin(2*pi*(cycles*p+phase)))` on every key with
`amplitude` in `[0, 1)` (`invalid-pulse-amplitude` at or above 1). Sampling
reuses the rotation baker (orbit: 90-degree steps; oscillate/pulse: 16
samples per cycle), always includes exact endpoints, rejects ranges too
short for the steps (`animate-*-range-too-short`), over 2048 keys per
target (`animate-*-key-cap`) or over 8192 keys across all targets
(`animate-total-key-cap`). Existing in-range keys on any target reject the
whole batch by default (`animate-*-conflict`); `onConflict: "overwrite"`
replaces only the in-range keys per target. Integer cycles close the loop
for any phase. Pulse keys carry `scale`; playback and GLB export resolve a
key without scale to the rest scale and interpolate scale linearly, and the
exporter emits a scale channel only for tracks with at least one
scale-bearing key. `set-key` is unchanged and writes bare keys. Like
`set-key`, all three bypass the part lock policy, commit as one undo step,
and journal one `keyChanges` entry per changed target.

### Discrete modeling edits

`set-edge-length`, `set-face-shading`, `cut-face` and `bevel-edge` expose the
editor's Shape-mode operations over MCP, `move-vertices` translates 1-256
distinct vertices of one part by one shared part-local delta through the
editor's corner-drag kernel, `pull-face` extrudes one face along its
outward normal while preserving the cap's paint (new sides arrive with
allocated paint regions), `inset-face` shrinks a face at the fixed
editor scale while preserving its centre paint (centre id first in
`affected.faceIds`, ready for a follow-up pull), and `align-parts`
matches 2-64 parts' world-bounds centres on one axis to an explicit
anchor part without touching the anchor or lateral coordinates, and
`set-dimensions` sets exact part-local lengths (local mesh extent ×
absolute local scale, before ancestors) on requested axes, and
`loft-profile` lofts tapered bodies through corresponding CCW profile
rings at increasing z (equal point counts, no resampling; cross-station
self-intersection is not detected). Discover the exact part, vertex and
face ids first with a `part-topology` detail query, then send one batch: the
commands run in order on one candidate document and commit as one undo step.
Locked parts reject with `part-locked` and hidden parts with `part-hidden`,
as in the editor. Generated face and vertex ids from a cut or bevel are
returned in `affected.faceIds` and the optional `affected.vertexIds` — read
them from the result instead of guessing spellings, then confirm with a new
topology query at the committed revision. See
[edit-dsl.md](./edit-dsl.md) for the exact fields and issue codes.

```json
{
  "type": "bevel-edge",
  "partId": "part-box",
  "vertexIds": ["vertex-box-top-front-left", "vertex-box-top-front-right"],
  "width": 0.1,
  "segments": 2
}
```

### Shared transforms and grouping

`transform-parts` moves, rotates or resizes explicit part ids through MCP
about their combined world-bounds centre — the same centre as the shared
viewport gizmo — including parts under different parents. Locked members
reject with `part-locked` and hidden members with `part-hidden`; a singular
or shear-producing result for any member rejects the whole batch with
`transform-not-representable` and publishes nothing. `group-parts` groups
sibling parts under a caller-supplied group id with an identity group
matrix, so world placement, pivots and animation tracks are preserved. The
result reports the changed parts, the new group and the previous parent.
See [edit-dsl.md](./edit-dsl.md) for the exact fields and issue codes.

```json
{
  "type": "transform-parts",
  "partIds": ["part-seat-base", "part-seat-back"],
  "translation": { "x": 0.5, "y": 0, "z": -1 },
  "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 },
  "scale": { "x": 1.5, "y": 1, "z": 1 }
}
```

### Worker-backed Weld Parts

`weld-parts` fuses closed sibling solids into an explicit destination through
MCP `apply_edits`. The destination keeps its id, transform, pivot and parent;
the rebuilt exterior is flat and single-sided, with compatible paint
transferred and mixed paint baked. Locked or hidden inputs, directly keyed
parts, unsupported solids, disconnected exteriors (`ineligible-weld`) and
paint allocation failures publish nothing. The batch may mix Weld with other
commands — they plan in order on one candidate and commit as one undo step,
and later commands may reference the destination id. The Manifold solid union
runs in the bundled union worker; after it resolves, exterior reconstruction,
surface paint mapping and bake-sheet rasterization run in a second bundled
worker job with the same cancellation scope. That job receives minimal owned
copies (only used source provenance and textured corner positions, copied
pixels for referenced textures, filtered deterministic reserved ids), returns
the candidate mesh, new bake sheet and counts, and keeps final validation and
publication in the editor. Overflow (`maxAxis`/`maxPixels`), staged
exterior/mapping/bake errors and worker crashes/timeouts are reported as typed
issues; cancelled or stale jobs terminate the worker without leaking it.
Because the work runs in cancellable workers, a Weld batch is bound to the
request grant, project generation, revision and deadline: both workers are
aborted on revocation, expiry or project replacement, and the binding plus
lock and visibility state are rechecked immediately before the single commit.
A lost response after a commit uses the usual unknown-outcome recovery — run a
full `inspect_scene` before editing again, never blindly retry. Weld is
desktop MCP only; the synchronous browser bridge rejects it with
`weld-async-required`. See [edit-dsl.md](./edit-dsl.md) for the exact fields
and issue codes.

```json
{
  "type": "weld-parts",
  "partIds": ["part-seat-base", "part-seat-back"],
  "destinationId": "part-seat-base"
}
```

Before applying a Weld, preview its consequences with the read-only
`weld-preview` inspection query pinned to the inspected revision:

```json
{
  "query": {
    "kind": "weld-preview",
    "baseRevision": 7,
    "command": {
      "type": "weld-parts",
      "partIds": ["part-seat-base", "part-seat-back"],
      "destinationId": "part-seat-base"
    }
  }
}
```

The preview runs the same asynchronous desktop worker candidate path as apply
— the bundled Manifold union worker followed by the cancellable post-union
worker for exterior reconstruction, surface mapping and bake rasterization —
including the same selection, lock, visibility, sibling, directly-keyed,
closed-solid, exterior and paint-bake checks, then discards the candidate.
It never mutates the document, revision, selection, caches, undo history or
dirty state, and it never clears relief or keys. A ready result (`status:
"ready"`) reports bounded `impact`: removed and retained part ids, added,
retained and removed source texture ids, before/after geometry counts
(parts, faces, triangles, vertices), paint mapping counts (`solidFaceCount`,
`textureFaceCount`, `bakedFaceCount`), face material assignment changes and
material record counts, relief conflicts/preserved normal-map textures, and
affected animation/keys plus preserved clip/track/key totals. A blocked result
(`status: "blocked"`, `code: "stale-revision"` or `"invalid-batch"`) carries
`blockers` with the exact native planner or worker issues (for example
`keyed-target`, `part-locked`, `ineligible-weld`, `paint-allocation-failed`
for unsupported normal-mapped bake surfaces, `weld-cancelled` or
`weld-timeout`) and omits unavailable `impact` predictions. A stale
`baseRevision` rejects before any worker work; cancellation, request
revocation, expiry, project replacement and stale document/generation/lock
changes during the worker await discard the candidate and publish no
predictions. The preview works only on the asynchronous desktop worker path:
the synchronous browser bridge rejects it with `worker-unavailable`, and a
transport without the async inspection path reports the same code honestly.
Applying still requires a separate explicit `apply_edits` request with full
validation — a preview grants no authority. To see the actual worker-built
exterior and transferred paint before consuming siblings, additionally supply
`previewBatch` with the same pinned `weld-parts` command to `render_scene`:
it runs the same cancellable candidate pipeline, verifies mesh/winding/paint,
renders the disposable candidate at the requested camera and returns a
`previewDigest` binding generation, base revision, commands and the verified
worker-result fingerprint. Committing that exact batch with `weld-parts`
through `apply_edits` recomputes and verifies the worker result and rejects
`digest-mismatch` on drift; cancellation, timeout, session/project replacement
and lock/visibility drift release workers and publish nothing. This render
preview requires the asynchronous desktop path; the standalone synchronous
`weld-preview` restriction and sync `execute` `weld-async-required` rejection
are unchanged. Limitations: preview results are never cached or reused across
commits and are not saved project state.

### Linear arrays

`linear-array` replaces a run of repetitive `duplicate-part` commands with
one declarative command in the same `apply_edits` batch. Step `k` sits at
the source position plus `k * offset` (parent-local). `count` is the total
number of steps: by default step 0 is the existing source and steps
`1..count-1` are new copies, so `count: 80` builds a row of 80 tiles (the
source plus 79 copies) at ids `tile-row-1` … `tile-row-79`. Set
`includeSource: false` to create steps `1..count` instead. Copies are
independent editable parts with fresh ids, fresh paint regions and no
animation tracks, parented exactly like the source, and the whole row
commits — and undoes — as one step. Generation is preflighted against
shared budgets (at most 256 steps and 4,096 generated faces per command;
512 generated parts, 8,192 faces and 32,768 parts+faces+vertices work per
batch, ordinary commands included): over-budget input fails with
`expansion-budget-exceeded` before anything changes. Prefer
`includeCompactResult: true` for large rows so the reply carries exact
counts with bounded id lists instead of every generated face id.

```json
{
  "type": "linear-array",
  "partId": "part-tile",
  "offset": { "x": 1.5, "y": 0, "z": 0 },
  "count": 80,
  "idPrefix": "tile-row"
}
```

### Radial arrays

`radial-array` arranges one part around a parent-local axis through an
explicit pivot in a single command: step `k` sits at
`pivot + axisRotation(phaseDegrees + k * stepAngle) * (source - pivot)`.
`count`/`includeSource` follow `linear-array` (default: step 0 is the
existing source, never moved; `count: 16` with `sweepDegrees: 360` builds
a seamless 16-panel ring — the sweep divides by the total step count, so
the last copy stops one step short of the seam and nothing overlaps).
Partial arcs (`|sweepDegrees| < 360`) divide by total steps minus one, so
both endpoints are inclusive. `phaseDegrees` offsets every copy angle;
`alignRotation` (default `true`) rotates each copy with its step
(`axisRotation * sourceRotation`) so panels face along the circle, while
`false` keeps the source rotation verbatim. Copies are independent
editable parts with fresh ids, fresh paint regions and no animation
tracks, and the ring commits — and undoes — as one step under the same
shared generation budgets as `linear-array` (over-budget input fails with
`expansion-budget-exceeded` before anything changes).

```json
{
  "type": "radial-array",
  "partId": "part-panel",
  "axis": "y",
  "pivot": { "x": 0, "y": 0, "z": 0 },
  "sweepDegrees": 360,
  "count": 16,
  "idPrefix": "panel-ring"
}
```

### Mirrored groups

`mirror-group` duplicates a whole group subtree as an editable mirrored
hierarchy in one command. The mirror plane is the axis plane through the
origin of the source root group's parent space (the same parent-origin
convention as `duplicate-part` with `mirrorAxis`), and the mirrored root is
parented under that same parent. Descendant ids remap deterministically as
`${idPrefix}-${sourceId}`; the mirrored root takes the optional `name`
(default `${source name} mirror`) and every other mirrored node is named
`${source name} mirror`. Every copied part keeps mirror-part semantics —
fresh ids, fresh paint regions, reversed face loops with UVs paired to their
corners — so the mirrored side edits and paints independently, and every
descendant origin and vertex lands on the reflection of its source point in
the root parent space at any nesting depth. Locked nodes in (or above) the
subtree reject with `part-locked`, authored keys anywhere in the subtree
reject with `keyed-subtree`, and Shared Rig controls in the subtree reject
with `mirror-group-rig-member` — keys and rig membership are never silently
dropped. Generation is preflighted against the shared expansion budgets
before anything changes, an empty group mirrors to one empty group, and the
mirror commits — and undoes — as one step.

```json
{
  "type": "mirror-group",
  "groupId": "group-wing",
  "axis": "x",
  "idPrefix": "mir"
}
```

### Scattered parts

`scatter-parts` scatters independent editable copies of one part inside
parent-local bounds from a deterministic seed in a single command —
star and debris fields without authoring each placement. It is
copies-only: `count` (1–256) is the number of *new* copies at ids
`${idPrefix}-1` … `${idPrefix}-${count}`, the source is untouched, and
copies are parented exactly like the source with fresh ids, fresh
paint regions and no animation tracks. Placement is a pure function of
the seed: a mulberry32 PRNG (integer ops only, never `Math.random`)
draws position components first per attempt, resampling origins that
land inside an exclusion box (boundary inclusive) after exactly those
draws, then a random rotation axis, angle and uniform scale scalar on
accepted attempts. `rotationDegrees` (default the full 0–360 turn)
samples the angle premultiplied onto the source rotation
(`axisRotation * sourceRotation`); `scaleRange` (default 1) samples
the scalar multiplied onto the source scale. Attempts are bounded
(100 per copy, 4,096 per command) and all placements are computed
before any copy exists, so an impossible request (e.g. an exclusion
covering the whole bounds) fails with `scatter-placement-failed` and
changes nothing; generation is also preflighted against the shared
expansion budgets (`expansion-budget-exceeded`). The whole field
commits — and undoes — as one step, and the same seed recreates it
identically.

```json
{
  "type": "scatter-parts",
  "partId": "part-shard",
  "idPrefix": "debris-field",
  "seed": 7,
  "bounds": {
    "min": { "x": -20, "y": -20, "z": -20 },
    "max": { "x": 20, "y": 20, "z": 20 }
  },
  "count": 80,
  "rotationDegrees": { "min": 0, "max": 360 },
  "scaleRange": { "min": 0.5, "max": 1.5 },
  "exclusions": [
    { "min": { "x": -5, "y": -5, "z": -5 }, "max": { "x": 5, "y": 5, "z": 5 } }
  ]
}
```

### Tubular arcs

`create-arc` creates one editable open tubular arc in a single
command — a circular tube swept along an arc in the XZ plane about
+Y — instead of a chain of overlapping primitives. Placement follows
`add-part` (`position` required; `rotation`/`scale`/`name`/
`baseColor`/`parentGroupId` optional; deterministic
`part-arc-r{baseRevision}-{index}` part id). Angle 0 is +X increasing
toward +Z; `spanDegrees` is signed and non-zero within ±360 (negative
sweeps the other way; ±360 is a complete seam-welded loop with no
caps). `radius` must be positive and finite, `tubeRadius` positive,
finite and strictly less than `radius` (otherwise the tube hole
closes), `arcSegments` 1–256 and `tubeSegments` 3–64. `caps` (default
true) adds centre-vertex fan caps at partial ends; `smoothShading`
(default flat) smooths the side quads only, caps flat. Counts are
exact: `arcSegments * tubeSegments` side faces, plus
`2 * tubeSegments` cap triangles and 2 cap centres for a capped
partial arc. Generation is preflighted against the shared expansion
budgets (`expansion-budget-exceeded` on `arcSegments`, nothing
published), face ids are stable and deterministic
(`${partId}-face-side-{i}-{j}`, cap fans `-face-cap-start|end-{j}`),
and the arc commits — and undoes — as one step, ready to paint and
export like any primitive.

```json
{
  "type": "create-arc",
  "position": { "x": 0, "y": 0, "z": 0 },
  "radius": 2,
  "tubeRadius": 0.5,
  "spanDegrees": 270,
  "arcSegments": 6,
  "tubeSegments": 8,
  "caps": true
}
```

### Lathed profiles

`lathe-profile` revolves one `(radius, height)` profile polyline
(2–64 points) about local +Y into a single editable lathed part —
stepped housings and hollow cups in one command. Placement follows
`add-part` (`position` required; deterministic
`part-lathe-r{baseRevision}-{index}` part id). Ring vertex `j` at
angle 0 = +X toward +Z is
`(r·cos(2πj/segments), height, r·sin(2πj/segments))` with
`segments` 3–256 and a welded seam. `radius == 0` is allowed only as
the first/last point, collapsing to one pole vertex with a triangle
fan; `closed` (default false) fan-caps open ends at radius > 0 to
`(0, height, 0)` and is ignored at poles. Winding follows the profile
direction (upward outer walls face outward, downward inner walls face
the cavity; reversing the profile reverses facing). Duplicate
consecutive points, interior radius-0 points, negative radii and
self-intersecting profiles reject with dedicated codes
(`degenerate-lathe-segment`, `invalid-lathe-pole`,
`invalid-lathe-radius`, `self-intersecting-lathe-profile`, …).
Counts are exact: one `segments`-sized band per profile segment plus
one cap fan per closed open end. Generation is preflighted against
the shared expansion budgets (`expansion-budget-exceeded` on
`segments`, nothing published), ids are stable (`-face-band-{band}-{j}`),
and the lathe commits — and undoes — as one step, ready to paint and
export like any primitive.

```json
{
  "type": "lathe-profile",
  "position": { "x": 0, "y": 0, "z": 0 },
  "profile": [
    { "radius": 0, "height": -1 },
    { "radius": 2, "height": -1 },
    { "radius": 2, "height": 0 },
    { "radius": 1, "height": 0 },
    { "radius": 1, "height": 1 },
    { "radius": 0, "height": 1 }
  ],
  "segments": 8
}
```

### Swept profiles

`sweep-profile` sweeps one 2D cross-section polygon (3–32 `{x, y}`
points) along a bounded 3D polyline path (2–64 `{x, y, z}` points,
3–64 closed) into a single editable part — curved trim and irregular
tubing from a reusable rectangular/profile section. Placement follows
`add-part` (`position` required; deterministic
`part-sweep-r{baseRevision}-{index}` part id); path and section
coordinates are part-local. Frames are deterministic parallel
transport (no Frenet): ring tangent = end segment direction or the
interior bisector, initial normal from the least-aligned world axis,
`binormal = normal × tangent`, shortest-arc transport
re-orthonormalized per ring, and closed loops distribute the closure
twist linearly so the welded wrap band connects continuously. One
ring per path point is shared between adjacent bands. A
counter-clockwise section (positive signed area) faces outward with
positive capped volume; clockwise flips facing. Open ends get one
coplanar ngon cap each when `caps` is true (default; start normal
−tangent, end +tangent for CCW); `closed: true` wraps the band
last → first and ignores caps. Duplicate path points, closed paths
repeating their first point, 175°+ direction reversals and
self-intersecting/degenerate sections reject with dedicated codes
(`degenerate-sweep-path`, `reversed-sweep-path`,
`degenerate-sweep-section`, `self-intersecting-sweep-section`, …).
Counts are exact: vertices = path points × section points; faces =
one quad per (path segment, section edge) plus 2 cap ngons when open
and capped. Generation is preflighted against the shared expansion
budgets (`expansion-budget-exceeded` on `path`, nothing published),
ids are stable (`-vertex-ring-{i}-{j}`, `-face-band-{seg}-{j}`,
`-face-cap-start|end`), and the sweep commits — and undoes — as one
step, ready to paint (one band face at a time) and export like any
primitive.

```json
{
  "type": "sweep-profile",
  "position": { "x": 0, "y": 0, "z": 0 },
  "path": [
    { "x": 0, "y": 0, "z": 0 },
    { "x": 2, "y": 0, "z": 0 },
    { "x": 2, "y": 0, "z": 2 }
  ],
  "section": [
    { "x": -0.5, "y": -0.5 },
    { "x": 0.5, "y": -0.5 },
    { "x": 0.5, "y": 0.5 },
    { "x": -0.5, "y": 0.5 }
  ]
}
```

### Custom paint sheets

`create-paint-sheet` allocates a fresh arbitrary-UV sheet (imported-image
semantics, capped at 4096 per dimension / 8,388,608 pixels, checked
before allocation) filled with a background colour and maps one solid
face onto it with aspect-preserved, centred, pixel-centre fitted UVs —
the continuous-layout alternative to `make-face-paintable`'s shared
atlas slot. Existing slot pages are untouched; the named sheet exports
to GLB under its name with nearest sampling, and later `fill-face`
painting writes the fitted polygon across the whole sheet.
`project-uv` then reprojects up to 256 solid or same-sheet faces into
one continuous rectangle on a sheet (shared projected AABB on an
XY/XZ/ZY plane, positive second axis up, optional flips), so paint
flows across shared edges without seams; texture pixels themselves
are never modified by projection. `transform-uv` finally moves those
islands numerically — pivot scale, clockwise quarter turns, then
integer offset in pixel-centre coordinates — rejecting results that
leave the sheet (`uv-out-of-bounds`, offenders named) while allowing
islands to overlap.

```json
{
  "type": "create-paint-sheet",
  "textureId": "sheet-cabinet",
  "name": "Cabinet Sheet",
  "partId": "part-wall",
  "faceId": "face-wall-front",
  "width": 1024,
  "height": 512,
  "background": [32, 64, 128, 255]
}
```

### Bulk face recoloring

`recolor-faces` applies one palette to many faces in a single atomic
command through a reusable bounded `FaceSelector` — explicit `faceIds`
XOR a scope (`groupId`/`partId`, with `includeDescendants` for group
scopes) AND-intersected with an optional per-part `faceIndexRange` and
a local-orientation criterion (`{axis, sign}` over the dominant axis
of each face's part-local Newell normal; degenerate faces never match
orientation). Per-face semantics are exactly the existing commands:
solid faces take the colour as `baseColor` (the `set-part` rule, still
unmapped) and mapped faces are filled exactly like `fill-face`
(slot-clipped UV-polygon texels, `baseColor` untouched, never an
allocation — run `make-face-paintable` first for solid faces that need
slots). Matches are capped at 4,096 faces
(`face-selector-too-large`); unknown explicit faces/scopes
(`unknown-face`/`unknown-group`/`unknown-part` on `selector…`) and any
locked matched part (`part-locked` on `selector`) reject the whole
batch untouched, while an empty match is a successful no-op. The
recolor is one undo step, and the compact result plus changes journal
reconcile from the committed diff as usual (paint changes include the
recolored solid faces by base colour and mapped faces by texture).

```json
{
  "type": "recolor-faces",
  "selector": {
    "groupId": "g-band",
    "includeDescendants": true,
    "orientation": { "axis": "y", "sign": "positive" }
  },
  "color": [200, 100, 50, 255]
}
```

### Bulk gradients and stripes

`paint-gradient` and `paint-stripes` paint every face matched by the
same bounded `FaceSelector` with a per-face colour computed from a
part-local parameter `u`: each face's centroid (mean of its corner
positions in part-local mesh space) is projected onto the normalized
`direction` and normalized **per part** (`u = (proj − min)/(max − min)`
over that part's matched faces; zero extent, including a single face,
gives `u = 0.5`) — so parts seam at their boundaries, by definition.
Gradient colour is piecewise-linear between 2–32 strictly increasing
`{offset, color}` stops in straight RGBA channels (`Math.round` per
channel), clamped outside the end offsets; reversing `direction` maps
`u → 1 − u`. Stripes cycle a 2–32 colour palette by
`floor((u + phase) / period) mod colors.length` (`period` in `(0, 1]`,
`phase` in `[0, 1)` default 0; exact period multiples take the higher
stripe; period 1/phase 0 is one band, `colors[0]` everywhere). Both
apply exact `recolor-faces` per-face semantics (solid `baseColor` with
no allocation; mapped faces filled flat — one colour per face, never a
per-texel in-slot ramp — clipped to the slot, base colour untouched),
preflight everything (cap, locks, mapped textures, centroids) before
painting so any failure rejects with no partial paint, and commit as
one undo step with the usual compact/journal reconciliation.

```json
{
  "type": "paint-gradient",
  "selector": { "partId": "part-planet" },
  "direction": { "x": 0, "y": 1, "z": 0 },
  "stops": [
    { "offset": 0, "color": [10, 10, 40, 255] },
    { "offset": 1, "color": [255, 200, 80, 255] }
  ]
}
```

### Named materials

`create-material` defines one reusable palette entry at a caller-stable
`materialId`; `assign-material` sets it on every face matched by the
same bounded `FaceSelector` (solid or mapped) and `detach-material`
clears assignments again. `update-material` (≥1 of `name`/`color`)
recolours every assigned solid face at once; `delete-material` rejects
with `material-in-use` while any face references it and
`unknown-material` for unknown ids (`duplicate-material` on create).
Appearance precedence is one shared resolver: mapped texture highest
(assignments are invisible there), then the assigned material colour on
solid faces, then the face `baseColor` (a dangling assignment resolves
as unassigned). Painting a solid assigned face
(`recolor-faces`/`paint-gradient`/`paint-stripes`) detaches it;
painting a mapped assigned face keeps the assignment. `set-part`
`baseColor` never clears assignments. Copies (`duplicate-part`,
arrays, `mirror-group`) share the material by reference while textures
stay independent. Materials persist in native archives (format v6;
older documents load with none assigned), appear as `materialId` on
face inspection rows and `materialCount` in summary totals, and
resolve in GLB exports. Assign/detach share the selector caps, locks
and atomicity rules of `recolor-faces`.

```json
{ "type": "create-material", "materialId": "mat-crimson", "name": "Crimson", "color": [190, 20, 80, 255] }
{ "type": "assign-material", "selector": { "partId": "part-sign" }, "materialId": "mat-crimson" }
{ "type": "update-material", "materialId": "mat-crimson", "color": [210, 40, 90, 255] }
{ "type": "detach-material", "selector": { "partId": "part-sign" } }
```

### Full and detail reads

Start with the compact summary to connect and plan work without loading face
records. One call returns the current `revision`, selection counts,
part/group/face/paintable/clip totals and one bounded page of direct-child
group counts with a cursor, counted directly from the document:

```json
{ "query": { "kind": "summary" } }
```

```json
{
  "kind": "summary",
  "revision": 3,
  "projectName": "Building",
  "generation": "project#1.0.1.0",
  "selection": { "partCount": 1, "groupCount": 0, "faceCount": 1 },
  "totals": {
    "partCount": 2,
    "groupCount": 1,
    "faceCount": 2,
    "paintableFaceCount": 1,
    "clipCount": 0
  },
  "groups": [
    {
      "groupId": "group-building",
      "parentGroupId": null,
      "partCount": 2,
      "groupCount": 0,
      "faceCount": 2,
      "paintableFaceCount": 1
    }
  ],
  "nextCursor": null
}
```

Group counts are direct-child only: a group's `partCount`, `faceCount` and
`paintableFaceCount` cover parts parented to that group, and `groupCount`
counts immediate subgroups; loose root parts appear in no row. Totals are
global on every page. The summary includes the project name and an opaque
generation token and carries no face rows. It holds at most 64 group rows
and 4,000 UTF-8 bytes of serialized group rows. Reuse `nextCursor` with the
same query for later group pages. A cursor from another revision is
`stale-revision`. The inspection response limit is 128 KiB. An inspection
over that limit returns `scene-too-large` and leaves the session usable.

Scoped `parts` and `faces` queries then read only the projected rows needed
for the next edit, in document order. The `groups` query pages the stored
group hierarchy with parent-local transforms and pivot, optionally scoped to
one parent and its descendant subgroups:

```json
{ "query": { "kind": "groups", "parentGroupId": "group-building", "includeDescendants": true } }
```

`groups` returns `{ kind, revision, scope, items, nextCursor }` where `scope`
is `{ parentGroupId, includeDescendants }` and each row carries `id`, `name`,
`parentGroupId` and parent-local `position`, `rotation`, `scale` and `pivot`.
Omit `parentGroupId` for every group, or set it for direct-child groups;
`includeDescendants` is valid only with `parentGroupId` and folds in all
descendant subgroups (the parent itself is never a row). Unknown parent ids are
`unknown-group`, and pages hold at most 64 rows and 4,000 UTF-8 bytes of
serialized rows with revision-pinned cursors.

```json
{ "query": { "kind": "parts", "groupId": "group-building", "fields": ["name", "position", "rotation", "scale", "pivot"] } }
```

```json
{ "query": { "kind": "faces", "partId": "part-wall", "fields": ["baseColor"] } }
```

Both return `{ kind, revision, scope, items, nextCursor }`, where `scope` is
the normalized `{ groupId, partId, includeDescendants }` echo. Scope rules
are explicit: omit both ids for the whole scene, set `partId` for one part,
or set `groupId` for that group's direct-child parts. Add
`"includeDescendants": true` (group scope only; the default is `false`) to
fold in descendant subgroups. Setting both `groupId` and `partId`, or
`includeDescendants` without a group, is `invalid-arguments`. `fields`
selects from an allowlist: parts allow `id`, `name`, `parentGroupId`,
`position`, `rotation`, `scale`, `pivot` and `bounds`; faces allow `id`,
`partId`, `baseColor`, `textureId` and `paintable`. Omit `fields` for every
field, or send `[]` for ids only. Ids are always returned (`id` for parts,
`id` plus owning `partId` for faces) even for narrow projections; an unknown
or duplicate field is `invalid-arguments`, never silently ignored. Projected
values equal the same fields from full inspection, and no unrelated nodes,
vertices, UVs or texture bytes appear — `bounds` is the only part field that
inspects a mesh, and only when requested. A valid scope with no rows returns
an empty page; an unknown group is `unknown-group` and an unknown part is
`unknown-part`. Faces are ordered by document part order, then mesh order.
Reuse the same scope and fields with each `nextCursor`; a page holds at most
64 rows and at most 4,000 UTF-8 bytes of items (always at least one row).
Use the `face-paint` and `part-topology` queries below for texture mapping
and mesh topology detail.

After the scoped `parts`/`faces` reads, a `geometry` query reports where
the triangle budget actually sits and flags likely waste, without loading
face or vertex rows:

```json
{ "query": { "kind": "geometry", "rankBy": "triangles" } }
```

It uses the same scope rules as `parts`/`faces` (whole scene, `partId`,
or `groupId` with optional `"includeDescendants": true`) and returns
`{ kind: 'geometry', revision, scope, rankBy, totals, parts, groups, candidates, totalCandidateCount, candidatesTruncated, pairChecksPerformed, searchTruncated, nextCursor }`.
`totals` count the scoped parts on every page: `partCount`,
`groupCount` (groups in scope: all groups whole-scene, the scoped group
plus descendant groups with descendants, just the scoped group for a
direct group scope, or a part-scoped part's parent group), `polygonCount`
(face count), `triangleCount` (per-face `max(0, vertexCount - 2)`, the
fan-equivalent rendered triangle count), `vertexCount`, `uniqueEdgeCount`
(per-part unique undirected face-loop edges, deduped within a part only)
and `hiddenPartCount`. Part rows rank descending by `rankBy`
(`triangles` default, `polygons` or `vertices`; ties keep document
order) and carry only aggregates — `partId`, `name`, `parentGroupId`,
`hidden`, `polygonCount`, `triangleCount`, `vertexCount` and
`uniqueEdgeCount`. Group rows rank by triangles with subtree-inclusive
rollups over the scoped parts (unlike the summary's direct-child counts).
`hidden` is the host session view state, not a document field: hidden
parts still count in totals and rows and are reported as candidates.
One cursor offset pages the ranked parts and groups lists in parallel
(at most 64 rows and 4,000 UTF-8 bytes per list per page, always at
least one row), so following `nextCursor` never skips or repeats a row.

`candidates` (at most 64 rows, exact `totalCandidateCount`, same list on
every page; kinds never merge) reports redundancy with evidence and
uncertainty, and never deletes or simplifies anything: **duplicate-mesh**
sets share an identical local mesh signature — exact vertex positions in
mesh order plus face loops as vertex-index sequences and authored
smooth-shading/two-sided flags, excluding base colour, texture mapping,
material, ids, names and transforms, so repainted copies still group
(only a short signature hash is returned, with
`potentialSavingsTriangles` for keeping one copy); **hidden-part** rows
name each hidden scoped part; **enclosed-part** rows name a part whose
rest-pose world AABB (parent chain composed, animation keys ignored)
fits inside another scoped part's AABB — the container is the
smallest-volume containing part — with `containment` (`sphere-in-aabb`
when the part's bounding sphere also fits, the stronger claim, else
plain `aabb`), the two AABBs, `intersectingPartIds`, `volumeRatio`,
`potentialSavingsTriangles` (the part's triangle count),
`underAnimatedAncestor` and a `confidence`: `likely` only for
sphere-in-aabb with no intersecting visible neighbour, otherwise
`possible` with `possiblyVisibleRisk: true`. A part at partial overlap
only is not enclosed at all. The enclosure search performs at most
100,000 document-order AABB pair comparisons; `pairChecksPerformed`
counts them and `searchTruncated` flags an exhausted budget, in which
case candidates found earlier are still returned but their
intersecting-part evidence may be partial. The whole query is
read-only: document, revision, selection and undo history are unchanged.

After `geometry`, an `export-budget` query reports what the committed
model-only GLB would cost, counted from the document without encoding
anything — no image PNGs, no GLB serialization:

```json
{ "query": { "kind": "export-budget" } }
```

It accepts exactly `{ kind: 'export-budget' }` (any other field is
`invalid-arguments`) and returns
`{ kind: 'export-budget', revision, mode: 'model-only', meshes, primitives, triangles, materials, textures, textureBytes }`.
Every count equals the corresponding decoded model-only GLB:
`meshes` counts emitted meshes (a vertex-less part emits none),
`primitives` sums the per-mesh batched surfaces, `triangles` sums their
triangles, `materials` counts unique compatible materials across the
whole export (distinct named-material bindings with equal colours stay
distinct), and `textures`/`textureBytes` cover only textures actually
referenced by exported materials (`textureBytes` sums unencoded
`width*height*4` per used texture; unreferenced pages are excluded).
Host-hidden parts still export and count, exactly as in the GLB.
Primitives are a surface/cost proxy, not measured draw calls. The
query is read-only: document, revision, selection and undo history are
unchanged, and the result carries no face rows.

To inspect what the open viewport actually submitted on its last
completed live frame, use `{ "query": { "kind": "viewport-stats" } }`.
It returns
`{ kind: 'viewport-stats', revision, generation, status, reason, receipt, stale, context, scope }`
— distinct from `export-budget`, which counts the decoded model-only GLB
without live viewport submissions. `status` is `observed`, `stale`
(receipt revision or generation behind the current session/lifecycle),
`transient` (nothing completed yet), `context-lost` (WebGL loss) or
`unavailable` (no renderer or host hook omitted); non-observed states
never invent counters. `receipt` carries frame, timestamp, viewport
CSS/pixel dimensions, camera identity and pose, animation clip/frame
sample or null, pass scope/coverage, and `calls`/`triangles`/`lines`/
`points` from the completed render. The query is read-only and never
forces a redraw (no FPS estimate); blocked/missing observations are
explicit.

When the geometry budgets show waste worth removing, forecast the seam
merge before applying it with a read-only `simplify-preview` query, then
apply it in a second call pinned to the preview revision:

```json
{ "query": { "kind": "simplify-preview", "groupId": "group-building", "includeDescendants": true } }
```

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "simplify-parts", "groupId": "group-building", "includeDescendants": true, "previewRevision": 7 }] }
```

The preview uses the same scope rules as `geometry` (at most 512 scoped
parts by default, else the typed `simplify-scope-too-large` error) and
returns `{ kind: 'simplify-preview', revision, scope, rows, totals,
nextCursor }`: one row per scoped part in document order with `status`
(`simplifiable` / `skipped` / `unchanged`), a `skipReason` for skipped
parts (`locked`, `hidden`, `nonuniform-material`, `nonuniform-appearance`,
`unsupported`), before/after `{ polygons, triangles, vertices,
uniqueEdges }` counts (`after` absent for skipped parts) and
`savedTriangles`, plus full-scope `totals` (triangle sums over the
non-skipped parts; `skipReasonCounts` separates skipped geometry from
predicted savings when any part skips) on every 64-row / 4,000-byte
page. Add `"batched": true` to traverse any scope in deterministic
bounded pages: each call classifies at most 64 parts starting at the
cursor offset, returns page-local `totals` and exact `scopePartCount`,
and continues with a cursor `{ revision, offset, token }` whose token
pins query and project identity (stale or mismatched continuations
reject). Aggregate page totals and `skipReasonCounts` across pages, and
narrow to scopes of at most 512 parts for `simplify-parts` (the apply
cap is unchanged). It runs the editor Simplify Model coplanar
seam merge on copies of the scoped parts only — document, revision,
selection and undo history are unchanged, and nothing is deleted:
enclosed-part candidates above are separate hints that simplification
never acts on. The `simplify-parts` apply re-derives the classification
deterministically and is strict: if any scoped part is skipped, the
whole batch rejects untouched (`simplify-part-skipped`, naming the
first skipped part and reason) until the scope is narrowed and
re-previewed; unchanged parts are left alone and an all-unchanged or
empty scope is a no-op. `previewRevision` must equal `baseRevision` —
an older preview rejects with `stale-preview` (distinct from a stale
envelope, which is `stale-revision`), a preview ahead of
`baseRevision` with `invalid-preview-revision`. Part ids, transforms,
pivots, paint and uniform material assignments survive the merge, and
the apply is one undo step: one Undo restores the original meshes.

When the waste is tessellation rather than redundant seams, forecast
a resolution change the same way with a read-only
`primitive-segments-preview` query (`segments` is required: 8, 16 or
32), then apply it pinned to the preview revision:

```json
{ "query": { "kind": "primitive-segments-preview", "groupId": "group-building", "includeDescendants": true, "segments": 8 } }
```

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "set-primitive-segments", "groupId": "group-round", "segments": 8, "previewRevision": 7 }] }
```

The route is geometry → export-budget → simplify-preview →
primitive-segments-preview → apply. The preview uses the same scope rules (at most 512 scoped
parts by default, else the typed `primitive-segments-scope-too-large`
error) and returns `{ kind: 'primitive-segments-preview', revision,
scope, rows, totals, nextCursor }`: one row per scoped part in document
order with `status` (`eligible` / `skipped` / `unchanged`), a
`skipReason` for skipped parts (`hidden`, `locked`, `mapped-paint`,
`nonuniform-material`, `painted-mesh`, `nonuniform-appearance`,
`unsupported-kind`, `edited-mesh`, `segments-out-of-range`), the
recognized `primitiveKind`/`currentSegments`, before/after
`{ polygons, triangles, vertices }` counts (`after` absent for
skipped parts) and `savedTriangles` (negative when increasing
resolution), plus full-scope `totals` (`beforeTriangles`,
`afterTriangles`, `savedTriangles`, `eligibleCount`, `skippedCount`,
`unchangedCount`, and `skipReasonCounts` when any part skips) on every
64-row / 4,000-byte page. `"batched": true` traverses any scope,
including 1,592-part scenes, in the same bounded pages with page-local
totals, exact `scopePartCount` and a continuation token pinned to
revision, query and project identity; aggregate total fields and
`skipReasonCounts` across pages and narrow to scopes of at most 512
parts to apply (`set-primitive-segments` keeps its apply cap). Parts store no
primitive descriptor, so eligibility is rebuild-recognition: only
meshes deep-equal to builder output for their current parameters
(cylinder, tube or sphere at 8/16/32 segments), with uniform solid
paint and one uniform material assignment, are eligible; edited
meshes, painted or mapped faces, and non-round primitives (a box
reports `unsupported-kind`) skip with their reason. The preview runs
on copies only — document, revision, selection and undo history are
unchanged. The `set-primitive-segments` apply re-derives the
classification and is strict: if any scoped part is skipped, the
whole batch rejects untouched (`primitive-segments-part-skipped`,
naming the first skipped part and reason) until the scope is narrowed
to the eligible subgroup and re-previewed; parts already at the
target count are untouched no-ops. `previewRevision` must equal
`baseRevision` (`stale-preview` / `invalid-preview-revision`, exactly
as `simplify-parts`). Part ids, names, parents, transforms, pivots,
shading, animation keys and shared-rig membership survive the
rebuild (same node id); face/vertex ids are regenerated from the
part id. Reducing a set of 32-segment cylinders to eight segments is
one batch and one undo step, and the geometry totals and exported
GLB triangle counts after the apply match the preview's `after`
counts.

Semantic extras on a single part or group are read with a
`node-metadata` query and replaced wholesale with `set-metadata`
(`extras: null` clears; bounded records only — depth ≤ 8, ≤ 16 KiB,
unsafe keys rejected, top-level `_` keys reserved):

```json
{ "query": { "kind": "node-metadata", "nodeId": "wheel-0" } }
```

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "set-metadata", "nodeId": "wheel-0", "extras": { "steering": true } }] }
```

Named materials are listed with a paged `materials` query (sorted by
id, effective appearance flags + face/part usage counts):

```json
{ "query": { "kind": "materials" } }
```

Paint-page relief is summarized with a paged `relief-pages` query
(source kind, enabled/strength, referenced counts, authored vs runtime
normal bytes; no PNG payloads). Author it with the revision-pinned
commands `generate-height-from-paint`, `draw-height-shape`,
`set-relief-strength`, `set-relief-enabled` and `remove-relief` (each
bounded to 1,048,576 texels per command; oversized requests reject with
`relief-edit-too-large` and the session stays usable):

```json
{ "query": { "kind": "relief-pages" } }
```

Patch render properties with `update-material` appearance fields
(`unlit`, `emissive`, `mapTint`, `alphaMode`, `alphaCutoff` — omitted
preserves, explicit `null` resets); `create-material` accepts the same
fields. Unsupported combinations (unlit+emissive, cutoff without MASK)
reject with `invalid-material-appearance`.

#### Material recipes (M01)

Three validated, fetchable recipes show the shipped appearance
features end to end — fetch one with
`{ "topic": "examples", "name": "emissive-engine" }` (likewise
`unlit-bolts`, `translucent-glass`), execute its returned batch, and
the factors below survive a GLB export unchanged:

- `emissive-engine` creates a cylinder, the named material
  `example-engine-glow` (`color [255, 140, 40, 255]`,
  `emissive [1, 0.45, 0.1]`), and assigns it with a `partId` selector.
  `emissive` is a **linear** RGB triple in `[0,1]` — already linear,
  never sRGB bytes — stored and exported verbatim as `emissiveFactor`.
- `unlit-bolts` assigns `example-bolt-metal` with `unlit: true`
  (bright flat colour, no lighting); GLB export emits
  `KHR_materials_unlit` and no `emissiveFactor`.
- `translucent-glass` assigns `example-glass` with
  `color [120, 200, 255, 128]` and `alphaMode: "BLEND"`; GLB export
  carries `alphaMode: "BLEND"` with base-colour alpha `128/255`.

Colour spaces: the material `color` quadruple is sRGB bytes
(`0..255` per channel); GLB export converts RGB sRGB→linear exactly
once for `baseColorFactor`, while alpha stays linear (`byte/255`).
Alpha modes: `BLEND` is translucent (the colour alpha above),
`MASK` discards below `alphaCutoff` (default `0.5`), `OPAQUE` forces
opaque; an unspecified mode keeps the legacy `alpha < 1` behaviour.

Assignment and precedence: `create-material` mints one reusable
record at a caller-stable id; `assign-material` binds it through the
same bounded `FaceSelector` as paint recolouring. Resolution is one
shared order — mapped texture alpha/colour highest, then the assigned
material on solid faces, then the face `baseColor` (a dangling
assignment resolves as unassigned). `update-material` recolours every
assigned solid face at once without touching texture pixels;
`detach-material` clears the binding again.

Unlit conflicts: the *resulting* combination is validated on both
create and update. `unlit: true` plus any nonblack `emissive` rejects
with `invalid-material-appearance` naming the `emissive` field, and
an `alphaCutoff` without resulting `alphaMode: "MASK"` rejects the
same way. A black emissive `[0, 0, 0]` is not a conflict: it stores
as absent, so an unlit material may carry it harmlessly. Where an
older archive recorded both anyway, unlit wins at resolution and the
emissive is retained but ignored.

A top-level asset root group can also declare its spatial contract with
`set-asset-profile`, stored as `extras.assetProfile` (read back with the
same `node-metadata` query, published unchanged on the GLB root node):
a document-wide unique stable `assetId`, `family`, `units: 'meters'`,
`up: '+Y'`, distinct orthogonal signed horizontal `forward`/`right`
axes, and a local-space `origin {position, label}`. It never rotates or
moves geometry:

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "set-asset-profile", "rootGroupId": "g-vehicle", "assetId": "vehicle.camper", "family": "vehicle", "units": "meters", "up": "+Y", "forward": "+X", "right": "+Z", "origin": { "position": [0, 0, 0], "label": "ground-center" } }] }
```

Attachment sockets and placement markers are empty unit-scale groups
created with `create-socket` (roles `mount`, `ground-contact`, `hitch`,
`placement`; optional `spanM`), carrying validated `extras.socket`.
They draw editor-only axes/name guides (clickable to select the group;
never exported or rendered) and publish as transform-only GLB nodes
with their socket extras intact:

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "create-socket", "parentGroupId": "g-axle", "groupId": "g-socket-wheel-fl", "name": "wheel-fl", "role": "ground-contact", "position": { "x": 1, "y": 0, "z": 0.2 }, "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }, "spanM": 1.2 }] }
```

To refresh a cached scene after other edits (including Undo and Redo in
the app) without a full read, send a `changes` query with the revision
your cache is at, echoing the `generation` token returned by your last
changes result:

```json
{ "query": { "kind": "changes", "sinceRevision": 3, "generation": "project#p1.0.session.0" } }
```

It returns the bounded net delta to the current revision — created,
modified and removed ids for parts, groups, clips, faces and textures,
`paintChanges` for faces whose paint changed, `keyChanges` with the frames
touched per clip target, exact `totals` on every page, and a
revision-pinned `nextCursor` (at most 64 rows and 4,000 UTF-8 bytes per
page). Refresh the named parts and faces through the scoped `parts` /
`faces` reads above. Identity is `(generation, revision)`: after the
project is replaced — even if the new project reuses the same revision
number — or when the journal history your cache needs was evicted (128
entries / 256 KiB retained) or your `sinceRevision` is ahead of the open
project, the result is `resyncRequired: true` with a `reason`
(`project-replaced`, `evicted-history` or `unknown-revision`), empty lists
and the current `revision`/`generation` to resync from; it never returns
ids from a previous project. At the current revision for the same
generation the delta is empty. See
[edit-dsl.md](./edit-dsl.md#read-queries) for the full semantics.

`inspect_scene({})` returns the complete `SceneInspection`, retained as the
recovery path. To read committed animation or paint state without the full
payload, pass exactly one other `query` object:

```json
{ "query": { "kind": "clips" } }
```

```json
{ "query": { "kind": "keys", "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e" } }
```

A `motion-analysis` query samples one committed clip over an inclusive integer
`frameRange` (`start`, `end`, `step` with positive integer `step`, bounds
inside the clip and the endpoint included exactly once including a final short
step) for 1–16 target part/group nodes, optionally relative to a moving
`relativeTo` node, and optionally measures 1–16 explicit stored-part clearance
pairs:

```json
{ "query": { "kind": "motion-analysis", "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e", "targetIds": ["foreplanes"], "relativeTo": "nereid", "frameRange": { "start": 0, "end": 192, "step": 1 }, "tolerance": 0.01, "clearance": 0.05, "pairs": [{ "partIds": ["part-a", "part-b"], "clearance": 0.08 }] } }
```

Transforms are resolved once per sampled pose from the shared animation
evaluator and parent/pivot math and reused across targets and pairs; target
mesh vertices are converted per sample with `inverse(referenceWorld) *
targetWorld`. Each target row reports sampled union bounds, per-axis min/max
extrema with attaining frames, and first/last endpoint closure bounds and
positions; bounds and closure coordinates are in the requested reference frame
(world when `relativeTo` is omitted) while `travelM`, `positionDeltaM` and
`maxCornerDeltaM` distances are world metres. Optional `pairs` (independent
1–16 cap; each `{ partIds: [a, b], tolerance?, clearance? }` with distinct
existing stored part ids) measures exact world surface gaps at every sampled
frame with conservative bounds pruning and reports `minGapM`, `worstFrame`,
separate `surfaceIntersection`, `designedContact`, `clearanceViolation`,
`penetration` (AABB-overlap candidate only) and `containmentCaveat` findings,
plus measured/unmeasured frame counts. Nonnegative finite request-level
`tolerance`/`clearance` defaults may be overridden per pair; unknown ids,
groups, self/duplicate pairs and invalid values reject. The query is bounded at
16 targets, 16 pairs, 256 poses, 250000 vertex samples, 250000 shared
triangle-pair surface checks and 12288 result-row bytes: `status: "partial"`,
`measured: false`, `truncation.reason` (`pose-budget`, `vertex-budget`,
`work-budget`, `result-budget`, `no-surface` or `cancelled`),
`unmeasuredFrames` and/or `unmeasuredTargetIds`/`unmeasuredPairIds` report
exactly what was not measured, so a partial measurement never implies the
remainder passed. `sampling` makes the finite integer-frame, no-between-sample
and no-volume-containment limits explicit; a nested solid can show a positive
surface gap and still be contained. Stale revision/generation or project
replacement during sampling rejects `stale-revision`. Finite sampled evidence
never proves between-sample motion or continuous collision absence, and a
collision at an off-key frame is only seen when that frame is sampled. Invalid
ranges, unknown ids and singular references reject; reads are committed and
read-only, leaving revision, selection, playhead, history and dirty state
unchanged. See [live-editor-api.md](./live-editor-api.md#motion-analysis).

A `surface-analysis` query summarizes scoped rest-pose paint, material
bindings and normal-map coverage without returning texture files:

```json
{ "query": { "kind": "surface-analysis", "groupId": "nereid", "includeDescendants": true } }
```

Its scope follows `parts`/`faces` (whole scene, one `partId`, or one `groupId`
with optional `includeDescendants`). It returns deterministic top stored base
RGBA and resolved solid colors (at most 32 rows each plus exact omitted
counts), named/dangling material bindings, resolved appearance flags (`unlit`,
`emissive`, transparency, `alphaMode` counts, two-sided), mapped and
enabled-normal-map world areas/fractions with explicit measured-area
denominators, unmapped solid/missing-texture/unmapped-paintable splits,
degenerate/unmeasured face counts, and one bounded page of unique referenced
sheet rows sorted by `textureId` (shared sheets count once; at most 64 rows /
4000 UTF-8 bytes with a revision-pinned cursor). `sheetCount` and all
aggregates cover the full scope on every page.

Setting `"includeSheetEvidence": true` opts into bounded per-sheet evidence:
each paged row adds separate color and normal SHA-256 digests over canonical
dimensions plus decoded bytes (normal PNG canonicalizes RGB/RGBA to opaque
RGBA; height hashes decoded grayscale), stored vs effective normal
enablement, and stored full-sheet texel counts/ranges/means; a top-level
`sheetEvidence` reports caps/work/status/partial reason. Decoded work is
capped at 4194304 bytes per request (partial results list per-row reasons),
the immutable-content+generation cache is cleared after edits, undo,
replacement and grant loss, and stale revision/generation or cancellation is
explicit. Omitting the flag (or false) keeps the legacy response unchanged.
No pixel arrays, PNG payloads or base64 are returned. Reads are committed and
read-only, leaving revision, selection, history and dirty state unchanged.
See [live-editor-api.md](./live-editor-api.md#surface-analysis).

A `color-consolidation-proposal` query proposes bounded solid-color merges
without changing the scene:

```json
{ "query": { "kind": "color-consolidation-proposal", "maxChannelDelta": 2, "groupId": "grotto", "includeDescendants": true } }
```

It scopes like `surface-analysis` and ranks opaque, unmapped, unbound,
non-emissive solid colors by face count descending then RGBA ascending.
Representatives are chosen count-first with fixed distance/RGBA tie breaks
and no transitive drift; each eligible color resolves against original
representatives within the inclusive `maxChannelDelta` max RGB channel
delta. Locked, mapped/shared-UV, transparent/alpha or explicit-alphaMode,
material-bound and emissive faces are excluded and counted by reason, and
their records and flat/smooth shading flags stay untouched. A ready result
returns mappings, shifts, exclusions, prospective preflight/model-only budget
counts and an atomic `recolor-faces` batch with `previewDigest`/
`proposalDigest`; apply that exact batch through `apply_edits` so a stale
revision or changed proposal rejects (`stale-revision`/`digest-mismatch`), and
oversized selector/batch plans are blocked with no batch. One successful
apply is one undo step. See
[live-editor-api.md](./live-editor-api.md#color-consolidation-proposal).

```json
{ "query": { "kind": "keys", "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e", "nodeId": "nereid" } }
```

```json
{ "query": { "kind": "keys", "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e", "nodeId": "nereid", "includeDescendants": true } }
```

```json
{ "query": { "kind": "face-paint", "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front" } }
```

```json
{ "query": { "kind": "sheet-layout", "textureId": "sheet-cabinet" } }
```

```json
{ "query": { "kind": "uv-layout", "textureId": "sheet-cabinet" } }
```

```json
{ "query": { "kind": "asset-check", "rootGroupId": "root-splitter", "limits": { "maxSpanM": 1.8 } } }
```

```json
{ "query": { "kind": "skin-authoring", "profile": "full" } }
```

A skin-authoring result (A3) reports the caller profile, totals
(parts, skinned parts, shared-rig presence, clips), the 12-row
operation catalog (`rig-create`, `rig-adopt`, `scoped-weights`,
`envelope-bind`, `chain-bind`, `weight-transfer`, `rigid-swap`,
`weighted-swap`, `module-exchange`, `clip-sample`, `coverage`,
`delivery-check`) with per-operation availability against the
document state and profile — `legacy` (old host) exposes only
discovery/clip sampling and `limited` adds diagnostics, coverage and
delivery-check; mutations require `full` — plus one bounded page
(at most 64) of per-part skin summaries carrying row counts and joint
names only, never per-vertex weights, and an optional clip sample of
track/key counts. Page with the returned revision-pinned `nextCursor`;
stale cursors reject `stale-revision`, and a cancelled read surfaces
the distinct `cancelled` code. The query is read-only and has
no path fields (unknown fields such as `path` reject); authoring rides
real revision-pinned `apply_edits` commands — `bind-skin`,
`set-skin-weights`, `bind-procedural-chain`, `transfer-weights`,
`replace-component`, `exchange-weighted-module` — each landing exactly
one committed revision, preflightable via `edit-batch-preflight`, with
duplicate applies rejected rather than repeated. A viewState-locked
target (or a locked slot occupant / locked source root, and the locked
`transfer-weights` target) rejects `part-locked`; unknown ids emit
their exact codes (`unknown-part`, `unknown-group` for an absent
`sourceRootId`, `stale-source` for mismatched source pins,
`unknown-slot`), and every other planner refusal surfaces under the
command's `invalid-*` code. In specialist (role-configured) catalogs
these six commands route to the Animation role only — the compact
`apply_edits` enum, capability matrix and batch validation deny them
to every other role — so a role without them never advertises the
skin mutations the catalog would otherwise report available. The catalog `via`
fields name these commands (coverage/delivery ride the
`motion-analysis`/`asset-check` inspection queries). Compact hosts
advertise the same six command types in their inline `apply_edits`
enum; hosts that do not advertise a command or query kind reject it.

```json
{ "query": { "kind": "socket-fit", "movingRootId": "group-shuttle", "movingSocketId": "socket-shuttle-hitch", "targetSocketId": "socket-dock-mount", "rollDegrees": 90, "offset": { "x": 0, "y": 0.05, "z": 0 } } }
```

A socket-fit result resolves two validated socket groups and an explicit
moving assembly and reports the current `distanceM` and `angleDegrees`
correction, the authored `span` values (with a null difference when either
`spanM` is missing), the solved parent-local `plan` (authored scale
preserved) and the verified post-fit `residual`; failures carry a typed
code such as `role-mismatch`, `target-in-moving-subtree`,
`animated-target` or `part-locked`. Mating convention: socket local +Y is
the mating axis, the frames mate anti-parallel, `rollDegrees` turns about
that normal (0 aligns +X) and `offset` clears in target-socket axes. Echo
the returned revision as `fitRevision` on `snap-sockets`.

An asset-check result reports `pass` (true unless any check fails),
the root profile's `assetId` (or null), `coverage`
(full/partial for the selected root vs the delivered document) and a
`measurement` block (state measured/skipped/unavailable, scope,
mesh/surface counts, delivered counts when partial, and
`exceededFields` naming any over-limit field), bounded `checks`
(`ground-contacts`, `named-descendants`, `unique-sockets`,
`span-range`, `footprint`, `export-limits`, each with status
pass/fail/skipped/incomplete/unavailable, a message, capped
offending `nodeIds` and a `totalCount`) and bounded `diagnostics`
(including `partial-coverage` and `partial-shared-rig`).
Export geometry is measured on a read-only view, so a Shared Rig
root measures its model-only delivery while static subgroup export
of a rig scope stays rejected. Ground contacts must sit
within 1mm of the horizontal world plane through the root profile's
origin; without a valid profile that check is `skipped` with an
`absent-metadata` diagnostic, not a failure. Span/mesh/surface
checks are skipped unless the matching limit is supplied. The
query never edits the document; the GLB export dialog shows the
same report for a selected root.

A uv-layout page returns the sheet's dimensions, layout/digest, totals
(out-of-range, degenerate, overlap pairs found/checked, truncated),
one bounded first page of face rows (out-of-range and degenerate
flags plus texels-per-world-unit), and the first overlapping pairs.
Overlap search examines at most 200,000 face pairs in document order;
`truncated: true` means the budget ran out (`overlapPairCount` is then
a lower bound), while the 64-entry list cap alone never sets it.
Shared-edge-only contact is not an overlap; mirrored faces with
positive-area intersection are. No pixel data is ever returned.

A sheet-layout page returns the texture's named regions + lock flag
(or null) and its layout digest — a fingerprint over dimensions,
referencing faces/UVs and regions that excludes pixels and the lock
flag, so repaints never drift it while geometry edits do.

```json
{ "query": { "kind": "intersections", "nodeIds": ["part-wheel"] } }
```

```json
{ "query": { "kind": "shared-rig" } }
```

```json
{ "query": { "kind": "part-topology", "partId": "part-wall", "element": "edges" } }
```

A clips page returns:

```json
{
  "kind": "clips",
  "revision": 3,
  "fps": 24,
  "items": [
    {
      "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e",
      "name": "ArmWave",
      "endFrame": 24,
      "loop": true,
      "markers": [
        { "id": "marker-contact", "name": "Contact", "frame": 12 }
      ],
      "trackCount": 1,
      "loopClosed": false,
      "loopMismatches": [
        {
          "nodeId": "part-a",
          "nodeName": "Arm",
          "position": true,
          "rotation": false,
          "scale": false
        }
      ]
    }
  ],
  "nextCursor": null
}
```

`loopClosed` is `null` for a non-loop clip; `loopMismatches` names each open
track and which pose channels differ. Add `"includeLibraryEligibility": true`
to a clips query to carry a per-clip `libraryEligibility` field
(`{ eligible: true }` or `{ eligible: false, reason, nodeId? }`, with reasons
`empty-clip`, `shared-rig-required`, `shared-rig-changed` and
`unregistered-target` in that precedence) computed with the same checks as
animation-library export; omit it (or set it `false`) to keep the legacy clip
row shape. `markers` is present only when nonempty; each marker has an exact
`id`, `name` and integer `frame`. Markers are annotations only: playback,
rendering and exports do not trigger actions from them. A shared-rig page
returns `{ kind, revision, rig, items,
nextCursor }`: `rig` is `null` with no items when the project declares no
Shared Rig, otherwise `{ rootGroupId, exportNamespace, controlCount, status }`
with `status` `compatible` or `changed`, and each item carries the stored
`groupId`, `parentGroupId`, `bindingName`, the canonical GLB carrier `path`,
the recorded rest transform and pivot, and rest-layout `diagnostics` for a
missing control, changed parent or changed rest field. A keys page returns
authored rows in stored track order, then ascending frame.
Each row carries the effective absolute pose `position`, `rotation` and
`scale`; an omitted authored scale reports the node's rest scale. Optional
`nodeId` filters to one stored part or group before counting and paging, and
`includeDescendants: true` (with `nodeId`) folds a group subtree into the
filter; unknown filter nodes are `unknown-node`. Filtered rows add
`authoredScale` (`true` when the key authored scale, `false` when inherited
from the rest scale), while omitting `nodeId` preserves the legacy unfiltered
response and row shape with no `authoredScale`. There is no name, frame-range
or channel filter, and keys pages are row-capped at 64 without a byte budget.
A face-paint
page returns the face's owning part and either `texture: null` or
`{ textureId, width, height, kind, slot }`, plus a `paintBounds` rectangle or
`null`. Texture bytes and UV arrays stay out of the response. An intersections
page returns unique `partIds` pairs in document order with `status`
(`intersecting` or `aabb-only`), `triangleIntersections`, a representative
world `point` or `null`, and a least-penetration `{ axis, depth }` candidate.
Narrow-phase triangle bounds pruning is internal and per query; paged rows,
counts, witness points, penetration and cursors match exhaustive enumeration.
A part-topology page returns `{ kind, revision, partId, element, items,
nextCursor }` for one exact stored part: `vertices` rows carry
`{ vertexId, position }` in mesh order (part-local positions), `edges` rows
carry the canonical lexicographically sorted `vertexIds` pair, incident
`faceIds` in adjacency occurrence order and the part-local `length`, and
`faces` rows carry the ordered `vertexIds` loop with `smoothShading`,
`twoSided` and `effectivelyTwoSided` flags. Reuse the same `partId` and
`element` with each cursor; an unknown part id is `unknown-part`.

### Render a view

`render_scene` returns one PNG of the committed model in its rest pose. It is
read-only: selection, viewport, temporary previews, revision, playhead and Undo
history are unchanged, and the app does not need to be focused.

```json
{
  "baseRevision": 3,
  "width": 512,
  "height": 512,
  "yawDegrees": 45,
  "tiltDegrees": -20
}
```

`baseRevision` is required and must equal the revision from `inspect_scene`.
`width` and `height` default to `512`; each accepts an integer from `16` through
`1024`. `yawDegrees` defaults to `0` (front); use `90` or `-90` for a side and
`45` for a three-quarter view. `tiltDegrees` defaults to `-20`, looking slightly
down from above. Both angles must be finite.

To inspect an animated frame, add `clipId` and `frame` together and use the
exact clip id from an `inspect_scene` clips page:

```json
{
  "baseRevision": 3,
  "width": 512,
  "height": 512,
  "yawDegrees": 45,
  "tiltDegrees": -20,
  "clipId": "clip-37079ab1-9cf0-4b48-addf-753982a0b16e",
  "frame": 12
}
```

The frame must be an integer from `0` through the clip's `endFrame`. Sampling
applies the committed position, rotation and keyed scale, exactly as export
does, without reading the live playhead or staging a pose. Omit both fields to
keep the current rest-pose behavior; supplying `clipId` without `frame` is
invalid.

Supplying `frame` alone (no `clipId`) samples **every** committed clip at that
frame and merges the poses. Each clip clamps through the pure sampler: a frame
past a clip's end holds its final pose instead of failing. Bounds for framing
are resolved at the sampled frame, so an animated target is framed where it
actually is at that frame.

For a bounded camera comparison sheet (FL8.16, extended FL8.19), supply
`views` with explicit cells `{ view | cameraId | source, frame?, clipId?,
animated? }` (1–9 cells, fixed
`width`/`height` cell gate, composite sides ≤1024) plus optional top-level
`clipId` and output-clock fields (`repeat`, `frameStep`, `fps`, `startFrame`,
`endFrame`, `speed`, `direction`, `background`, `paletteBudget`, `dither`,
`alphaPolicy`). A saved camera cell with `animated: true` follows its clip
camera lane at the cell frame while a static/view cell stays fixed, so a
static view and moving escort can be compared at matching source frames in one
sheet. A `source: { "kind": "sequence" }` cell selects the clip `cameraCuts`
last cut at or before the cell frame (validating the cut lane and saved camera
ids before allocation); explicit `cameraId`/`animated` cells ignore cuts and
single-frame `render_scene` also accepts top-level `source` with `clipId` and
`frame`. Sequence cells return a `source` descriptor with the selected camera. The response keeps `cells` plus additive `clipId`, `gate`, `sheet`,
`sourceFrames`, `timing`, `coverage` and normalized `settings` (matching the
`shot-plan` query and compact `render_preview` `cells` path). Coverage compares
both frame numbers and clip identity, so a cell sampled from a different clip
is reported in `mismatchedClipCellIndices` and `unmatchedCellIndices` instead
of covering the top-level plan clip. Every cell's frame is validated before
rendering; stale revisions, unknown cameras/clips, out-of-range frames, invalid
settings and oversized sheets reject before allocation, and nothing writes
files or changes history/selection/playhead.

#### Previewing an uncommitted batch: `previewBatch`

Supply `previewBatch` — a normal edit envelope pinned to `baseRevision` —
to render a discarded working copy instead of the committed scene. The
same canonical planner as commit previews transform-part/transform-group,
additive (add-part/create-group/add-mesh/create-arc/create-shape), the
audited pure deformation commands (taper-part, bend-part, twist-part,
subdivide-part), paint, clip-key, and deletion/replacement/hierarchy
commands (delete-part, delete-group, reparent-node), simplification
(simplify-parts), filtered bulk property edits (bulk-edit-parts), and
worker-backed `weld-parts` (compatible/mixed-paint exterior and transferred
paint through the shared cancellable worker pipeline).
Deletion hits keyed tracks and texture ownership exactly like apply:
`delete-part` removes tracks targeting the part and re-owns a shared
texture to the first surviving referencing part (or drops an unreferenced
owned texture); `delete-group` keeps its empty-only default and
preview-pinned subtree guard; `reparent-node` keeps world placement and
the ordinary cycle, keyed-subtree, singular-parent and shear refusals. A
same-id delete then add plans sequentially on the working copy, replacing
the part in one batch. `simplify-parts` re-derives the simplify-preview
classification through the same strict planner as apply: any skipped
scoped part (locked, hidden, conflicting `materialId` or authored
appearance settings, unsupported mesh) rejects the whole preview with the
same indexed `simplify-part-skipped` message apply produces, while clean
seams merge with UV paint, shading flags and uniform material assignments
preserved. `bulk-edit-parts` resolves its bounded explicit/group/name
filter scope through the same planner as apply, keeping its
`previewRevision` pin, unknown-material/scope, lock, hidden-transform and
linked-instance rules aligned; property-only edits on hidden members and
material-only overrides on linked copies remain allowed exactly as in
apply. Previewed commands run through the same role matrix as apply, so
a role that may not apply a command cannot preview it either. The whole
batch is schema-validated and planned before rendering;
unsupported commands (such as `delete-clip`) and planner failures reject at
the indexed `commands[i]` path with `invalid-arguments` and nothing is drawn
or committed; unsupported mixtures containing `weld-parts` reject before any
worker dispatch. A stale envelope `baseRevision` rejects
`stale-revision`, stale/future `previewRevision` pins reject like apply
(`stale-preview` / `invalid-preview-revision` at the command path), and a
preview cannot run while the editor is busy with an active transaction.
On success the result carries `previewDigest`, bound to the session
generation, base revision and exact ordered command content; pass it
unchanged to `apply_edits` with the identical batch to commit exactly what
was drawn. Batches containing `weld-parts` also bind a deterministic
worker-result fingerprint (verified reconstructed mesh, closed outward
winding, transferred UV paint counts and baked texture pixel bytes) into the
digest; the candidate is rendered once from the disposable worker result and
discarded, never cached. Commit recomputes the worker result from the
immutable snapshot and rejects result drift with `digest-mismatch` without
publishing; cancellation, timeout, session change/end, project replacement
and lock/visibility drift abort and release workers/listeners and render
nothing. An intervening edit, stale revision, changed command, changed
scope/filter or project replacement invalidates the digest
(`stale-revision` or `digest-mismatch`) without touching the document.
When the batch includes at least one `simplify-parts` or `bulk-edit-parts`
command, the successful result also carries `previewImpacts`: one entry
per such command in batch order, measured on the same discarded working
copy before that command applies (so earlier commands in the batch are
reflected) with the existing simplify-preview and bulk-edit-preview
impact helpers. A `simplify-parts` entry carries the simplify-preview
totals (`beforeTriangles`, `afterTriangles`, `savedTriangles`,
`simplifiableCount`, `skippedCount`, `unchangedCount`, plus
`skipReasonCounts` when present); a `bulk-edit-parts` entry carries the
bulk-edit-preview counts (`partCount`, `faceCount`, `mappedFaceCount`,
`hiddenPartCount`, `lockedPartCount`). Counts are predictions from the
same planner that renders the candidate, never authority; a later failing
command discards the whole batch and returns no impacts, and an all-unchanged
or empty scope is a valid zero-impact candidate whose pixels match the
committed scene. The committed document, revision, history, selection,
dirty state and change journal are untouched on success and failure, and
candidate geometry from a failing batch never leaks. Limitations:
`previewImpacts` reports counts only (no rows or id lists; use
`simplify-preview`/`bulk-edit-preview` for detail), previewed `weld-parts`
results are disposable and never cached (a fresh preview is required after
any edit or worker result drift), and the preview is one revision-pinned
render of the exact candidate, not a saved project state.

`add-mesh` (G05) previews through the same copy-on-write planner as
apply: material/texture references resolve on the working document and
nothing is allocated. Fetch the validated offline example with
`{ "topic": "examples", "name": "indexed-shell-panel" }` (baseRevision 0
in the returned batch — replace it with the inspected revision; the
generated part id derives from that revision, e.g. `part-mesh-r0-0`
when previewed/applied at revision 0, and `apply_edits` reports the
affected id), preview it, apply it with the returned digest, then read
back its editable loops:

```json
{ "query": { "kind": "part-topology", "partId": "part-mesh-r0-0", "element": "faces" } }
```

`faces` rows carry each stored face's ordered `vertexIds` loop; `edges`
rows list incident `faceIds`, so the shell's one shared edge appears
once naming both faces. Reuse each page's `nextCursor` verbatim as
`cursor` with the same `partId` and `element` until `nextCursor` is
`null` (cursors are pinned to the revision they were minted at). The
commit is a single undo step.

`bend-part` (S06) previews through the same copy-on-write planner as
apply — its current radius / strictly-positive inner-radius and
zero-span checks, lock gate and collapse guards all run on the working
copy, so a preview can never leak bent positions into the session.
Fetch the validated segmented curved-rail recipe with
`{ "topic": "examples", "name": "subdivide-bend-rail" }`: one batch
creates a stable-id box scaled into a long rail (`add-part`
`example-rail`), slices it at 8 shared axial planes
(`subdivide-part`), then bends the segmented part 60 degrees
(`bend-part`) so the intermediate rings follow the same circular arc
that apply commits. Preview it with `render_scene` `previewBatch`,
apply the identical batch with the returned `previewDigest`, and undo
once to remove the whole construction. Bending without the
intermediate sections only moves the two end rings; the subdivided
rail carries nine analytic rings.

`native-hull-conduit` (S07) previews through the same copy-on-write
planner as apply — all three command types (`loft-profile`,
`sweep-profile`, `twist-part`) are audited previewable paths, so the
paired forms draw exactly what the digest commits. Fetch the
validated compact workflow with
`{ "topic": "examples", "name": "native-hull-conduit" }`: one minified
batch (1,185 bytes) creates a parametric superellipse hull
(stable id `hull`: five authored stations, 12 subdivisions per gap,
49 sampled rings × 24 segments = 1,176 vertices, at most 2,306 faces)
and a spline-swept conduit (stable id `conduit`: 24 arc-spaced steps ×
a six-point section = 150 vertices, 146 faces), then twists the
conduit 8 degrees by its stable id in the same batch — no expanded
mesh arrays are transferred. Replace the returned `baseRevision` with
the inspected revision, preview it with `render_scene` `previewBatch`
in front, side and three-quarter views, change a station, re-preview
for a fresh `previewDigest` (the old digest rejects the changed batch
with `digest-mismatch`), and commit the revised batch once. Read back
elements with paged `part-topology` queries (reuse each `nextCursor`
verbatim), undo once to remove both parts, and export GLB. The
equal-sampling comparison control (the original 25×16 legacy-loft ring
data, 400 vertices from a 19,813-byte expanded batch) is reported as
input cost only, separately from this fixture's visual fidelity.

The native primitive gallery (D09) publishes through the same offline
registry — no new tool. List `{ "topic": "examples" }` to discover eleven
`gallery-*` entries (one per `create-shape` variant —
`superellipsoid`, `capsule`, `dome`, `ogive`, `frustum`, `rounded-box`,
`corner-wedge`, `airfoil`, `helix`, `annular-sector` — plus
`gallery-torus`, a complete torus through the existing `create-arc`), or
fetch one batch by name, e.g.
`{ "topic": "examples", "name": "gallery-helix" }`. Each named page and
the list page stay under the 16 KiB reference bound. The
`get_modeling_reference` `command` page for `create-shape` exposes the
nested `shape` enum, the per-field numeric ranges and conventions
(all dimensions finite and positive unless signed, all angles in
degrees) and the expansion-budget guidance; strict per-variant field
rejection then happens in the planner (the schema is the flat field
union — see `docs/edit-dsl.md`). Replace the fetched `baseRevision` with
the inspected revision, preview with `render_scene` `previewBatch`
(`create-shape` and `create-arc` are audited copy-on-write paths), and
apply the identical batch with the returned `previewDigest`. Concatenating
the eleven fetched commands in registry order forms one gallery batch:
eleven named parts (`gallery-superellipsoid` … `gallery-torus`) commit
in one revision, later commands may target any of them by stable
`partId` in the same batch, elements are discoverable with paged
`part-topology` queries, and one undo removes the whole gallery.

#### Form-development recipes and silhouette review

The offline recipe registry also publishes executable form-development
batches ordered from primary silhouette through secondary forms to selective
detailing. List `{ "topic": "examples" }` or find one by name or plain
language with `{ "topic": "intent", "intent": "tapered enclosure" }` (likewise
`lofted shell`, `swept trim`, `blocked view` and `corrected view`):

- `tapered-enclosure` — box body and profile `taper-part` narrowing the
  enclosure toward its top, then plinth, cap, face-placed front display and a
  repeated foot row, finished with an assigned trim material and a mapped
  window-grid display face.
- `lofted-shell` — outline-mode `loft-profile` through rounded-rectangle
  stations with a round start cap, then skid, hatch turret, display panel and
  a rivet row, finished with trim material and mapped window-grid paint.
- `swept-trim` — rounded-box body and plinth, then a spline-swept crown trim
  from `sweep-profile` and a front display, finished with trim material,
  rivets and mapped window-grid paint.
- `swept-trim-blocked-view` and `swept-trim-corrected-view` — the same kiosk
  body, mapped window and trim guard; the blocked example sweeps the guard
  across the window front (+Z occluder) while the corrected example moves it
  down to the lower frame so the window's front projection stays clear.

Review the silhouette in a small set of views before adding surface detail,
then confirm mapped/painted faces and material appearance. Each recipe is one
validated revision-pinned batch (well under the 64-command ceiling) that
applies and undoes as a single step; replace the fetched `baseRevision` with
the inspected revision and fetch its named page for the complete commands.

#### Framing a close-up: targets, padding, zoom and named views

Optional framing fields (all additive; omitting every one keeps the legacy
whole-scene rest-pose render byte-for-byte):

| Field | Meaning |
| --- | --- |
| `targetPartIds` | Part ids whose posed union bounds frame the image. Unknown id -> `unknown-part`. |
| `targetGroupIds` | Groups whose descendant parts join the union. Unknown id -> `unknown-group`. |
| `padding` | `0` to `10` (default `0`): fraction of the bounds size added per side; the fit radius scales by exactly `1 + padding`. |
| `zoom` | `> 0` to `1000` (default `1`): distance divisor; `2` halves the fit distance. |
| `view` | `front`, `back`, `left`, `right`, `three-quarter` or `top` camera preset. Explicit `yawDegrees`/`tiltDegrees` override the preset per axis. |
| `projection` | `perspective` (default) or `orthographic`: selects the structured framing fit reported in the result (see recipes below). |
| `fovDegrees` | Perspective only: explicit vertical field of view, finite and `> 0` and `< 180` (default `45`). Combining it with `projection: 'orthographic'` is `invalid-arguments`. |

Precedence per angle is **explicit field > preset > legacy default**
(`yawDegrees 0`, `tiltDegrees -20`). Presets use editor-camera yaw/tilt
(`front` 0/0, `back` 180/0, `left` 90/0, `right` -90/0, `three-quarter` 45/-20,
`top` 0/-90); the render heading sent to the renderer is the negated camera
yaw. `top` renders directly overhead: the renderer rotates the camera by an
explicit Euler pitch rather than `lookAt`, so the -90 degree pitch has no
up-vector singularity. Supplying a target list that is present but names no
target (both lists empty) is `invalid-arguments`; targets that resolve but
contain no geometry (empty group, vertex-less part) are `empty-scene`. When
no targets are supplied the whole scene is framed, exactly as before.

The result carries an MCP `image/png` content block and structured metadata,
including the additive `framing` block actually used (bounding-sphere fit of
the framing bounds in both frustum axes at the sampled pose; `yawDegrees`
here is editor-camera yaw, i.e. the negated render heading):

```json
{
  "ok": true, "revision": 3, "width": 512, "height": 512,
  "framing": {
    "center": [0, 0.5, 0], "position": [0, 3.4, 8.1],
    "distance": 8.7, "near": 0.17, "far": 30.2, "radius": 5.1
  }
}
```

The base64 PNG is only in the image block, so a host that understands MCP image
content can display or save it directly. A stale revision, an empty scene, an
unknown clip or target, an out-of-range or non-integer frame, a mixed
rest/frame request, an out-of-range size, a non-finite angle, an out-of-range
`padding`/`zoom`, an unknown `view` and a renderer failure return stable
structured errors. If the encoded response would exceed the scene IPC bound,
the call fails with `scene-too-large` instead of truncating the PNG. Renders
are read-only: revision, selection, viewport, playhead and Undo history are
unchanged (framed and frame-sampled renders included).

#### Explicit and saved fixed cameras

`render_scene.camera` supplies an explicit fixed pose that never refits across
sampled frames:

| Field | Meaning |
| --- | --- |
| `position`, `target` | Required absolute world-space vectors; they must differ. |
| `up` | Optional non-zero up vector, default `+Y`; must not be parallel to the view direction. |
| `projection` | `perspective` (default) or `orthographic` (implied by `orthoHeight`). |
| `fovDegrees` | Perspective only: finite vertical field of view, `0 < fov < 180` (default `45`). |
| `orthoHeight` | Orthographic only: finite world-unit frustum height, `> 0`; required for orthographic. |
| `shift` | Optional normalized framing shift `{x, y}` in full frame widths/heights; positive `x` moves the subject right and positive `y` moves it up. |
| `near`, `far` | Optional paired manual clip planes: finite `0 < near < far`, both supplied or both omitted; omitted planes derive from rest-pose scene depth. |

`cameraId` selects a saved named camera and renders it through the same optics
as an explicit fixed camera, honoring the record's stored normalized `shift`
and manual `near`/`far` depth planes. Singular poses, zero or parallel `up`,
mixed lenses, invalid `shift` and unpaired or reversed depth planes reject
`invalid-arguments` naming the field. Explicit `camera` is incompatible with
`cameraMode`, `view`, explicit `yawDegrees`/`tiltDegrees`, fit targets,
`padding`/`zoom` and top-level `projection`/`fovDegrees`; legacy static calls
that omit every fixed-camera field remain unchanged.

The result carries additive `fixedCamera` metadata (`mode`, `projection`,
`position`, `target`, `up`, `aspect`, `distance`, `near`, `far`,
`fovDegrees`/`orthoHeight`, applied `shift` with zero when unshifted, and
`manualDepth: true` only when authored manual planes were used). The
`inspect_scene` `screen-layout` query resolves saved cameras and explicit poses
through the same shared shot optics so projected rectangles match
`render_scene` and GIF output; `kind: "cameras"` rows report `isDefault`,
`isOutput`, `locked`, `shift`, `near` and `far`, and accept an optional
`cameraId` scope (unknown ids reject `unknown-camera`).

Camera key and binding authoring is revision-checked through `apply_edits`
(FL8.15): typed `set-camera-key` (single upsert), `replace-camera-keys`
(explicit 1–256 key batch replacing an inclusive frame range, independent of
presets), `move-camera-key`, `delete-camera-key`, `bind-camera` and
`detach-camera`. They share the editor camera operations, locks, lens
validation and one-step undo; `cameraId`, `clipId`, `keySelection` and
`coordinateSpace` (`world` default or `binding`) are echoed in
`affected.cameraEdits` and in successful `edit-batch-preflight` replies.
`coordinateSpace: "world"` keys convert into the camera's stored binding space;
`binding` stores them directly. Locked cameras reject `camera-locked`, missing
nodes `unknown-node`, invalid projection lenses `invalid-lens`, and failed
mixed batches roll back completely. `inspect_scene` `{kind:"camera-keys",
cameraId, clipId?, frame?, cursor?}` is the scoped read of one camera's binding
(cloned attachment/aim offsets and spaces), paged key rows (each naming
cameraId, clipId, frame and coordinateSpace) and optional resolved world
`sampled` pose; `frame` requires `clipId`. Legacy save-camera/cameras behavior
and static render calls remain unchanged.

`render_scene` contact-sheet `views` entries (and the compact `render_preview`
`cells`) also accept per-cell `frame`, per-cell `clipId`, per-cell
`source: { "kind": "sequence" }` (hard-cut sequence resolving `cameraCuts` at
the cell source frame; explicit `cameraId` overrides ignore cuts), and `animated: true`
with a saved `cameraId` to resolve that camera's clip camera lane at the cell
frame and model frame. With a top-level `clipId`, output-clock fields
(`repeat`, `frameStep`, `fps`, `startFrame`, `endFrame`, `speed`, `direction`,
`background`, `paletteBudget`, `dither`, `alphaPolicy`) are validated by the
shared GIF planner, and the result adds `clipId`, `gate`, `sheet`,
`sourceFrames`, `timing`, `coverage` and normalized `settings` alongside the
existing per-cell matrices/framing. Legacy static calls are unchanged. The
read-only `inspect_scene` query `{kind:"shot-plan", clipId, views, ...}`
returns the same validated plan, per-cell matrices and normalized dialog
settings without allocating WebGL or PNG pixels; `baseRevision` pins the
revision and stale/invalid requests reject before any work. For example a
static saved view and a moving escort can be compared at matching source
frames in one bounded sheet:

```json
{
  "query": {
    "kind": "shot-plan",
    "clipId": "clip-escort",
    "views": [
      { "cameraId": "garden-view", "frame": 0 },
      { "cameraId": "escort-cam", "frame": 0, "animated": true },
      { "cameraId": "garden-view", "frame": 12 },
      { "cameraId": "escort-cam", "frame": 12, "animated": true }
    ],
    "width": 96,
    "height": 96,
    "columns": 2,
    "fps": 12,
    "repeat": true
  }
}
```

The returned `settings` can be passed to the dialog model helpers
(`gifDialogSettingsInputFromShotPlan`, `gifDialogReuseFromShotPlan`) or as the
`GifExportDialog` `shotPlan` prop, which applies the normalized settings,
replans locally and shows the equivalent composition and duration text; no
file, media, history, selection or playhead state changes. `coverage` compares
frame and clip identity, marks mismatched-clip cells unmatched in
`mismatchedClipCellIndices`, and never claims anything about unsampled frames.

#### Reproducible projection recipes

`projection` selects the structured framing fit. The result `framing`
always carries its `projection`: perspective results add `fovDegrees`
(the explicit value or the default `45`); orthographic results add
`frustumWidth`, `frustumHeight`, `orthoScale` and `pixelsPerUnit`
(same value) plus the projected extents they contain. The PNG raster
itself is produced by the existing turntable orthographic pipeline in
all cases (legacy behavior); an orthographic request's structured
framing is that pipeline's exact fit, while a perspective request's
framing is the perspective-helper fit (bounding-sphere distance for
the requested FOV). Game shaders, lighting and final composition stay
in the game; these recipes only pin reproducible review framing.

Camera placement follows the editor orbit
`center + distance·(cos(tilt)·sin(yaw), −sin(tilt), cos(tilt)·cos(yaw))`
with editor yaw (`view` presets already use it; raw `yawDegrees` is the
negated render heading, so `yawDegrees: -90` is the same placement as
`view: 'left'`):

| Recipe | Fields (plus `baseRevision`) | Camera sits at |
| --- | --- | --- |
| +Z front | `view: 'front'` (editor yaw 0, tilt 0) | +Z of the target, seeing its +Z face |
| +X front | `view: 'left'` (editor yaw 90, tilt 0), i.e. raw `yawDegrees: -90, tiltDegrees: 0` | +X of the target, seeing its +X face |
| −X side | `view: 'right'` (editor yaw −90, tilt 0), i.e. raw `yawDegrees: 90, tiltDegrees: 0` | −X of the target, seeing its −X face |
| Top | `view: 'top'` (tilt −90) | Directly overhead, looking down −Y |
| Scale reference | `projection: 'orthographic'`, `padding: 0`, `zoom: 1`, explicit `width`/`height`, optional `targetPartIds` | Orthographic: `framing.pixelsPerUnit` is exact — 1 world unit = `pixelsPerUnit` output pixels at the chosen size, depth-independent |

Orthographic framing composes with targets/padding/zoom/view/frame
exactly like the perspective fit (padding inflates the fitted extents,
zoom scales `pixelsPerUnit` by `zoom`), and matched views of the same
target share the same `framing.center`. Reopening the same project
reproduces framing (and, for the same renderer, PNG bytes) exactly.

### Export animated GIFs

Call `inspect_scene` for the current revision, clips and saved cameras. Pass
their exact IDs to `export_scene` in the desired row and column order. For a
single view, use one ID per list. This example requests eight GIFs and one
labeled grid from the same captures.

```json
{
  "baseRevision": 92,
  "format": "gif",
  "clipIds": ["manta-fire", "manta-reload", "manta-inspect", "manta-jam"],
  "cameraIds": ["fps", "side"],
  "output": "both",
  "width": 512,
  "height": 288,
  "repeat": true,
  "frameStep": 1,
  "background": [239, 243, 243]
}
```

Output defaults to `individual`. Choose `grid` for just the combined GIF.
Each grid row adds a 24-pixel label band. All clips start together and
shorter clips hold their last sample until the longest ends. The native
GIF planner samples at 24 fps with step 1 by default. Steps 2, 3, 4, 6, 8,
12 and 24 preserve duration. Default cells are 512 × 288, repeating, with
`"transparent"` background. RGB bytes select an opaque background. Capture
uses the committed scene and saved camera tracks independently of the viewport.

Keep the starting revision for all calls. Poll `export_scene` with
`{"format":"gif","baseRevision":92,"requestId":"<returned id>"}`.
A pending job reports `completed` and `total` frame counts. When ready,
`artifacts` lists filenames and byte counts in clip-major order, grid last.
Add `"artifactIndex":0` to fetch the first artifact. A whole GIF arrives
as an embedded image/gif resource. For larger results concatenate the
decoded 4 MiB chunks in order, setting `offset` to each returned
`nextOffset` until null. Add `"cancel":true` to a plain poll to stop
or release the job. One job runs at a time. Another start returns `busy`
while running and replaces completed results. A changed revision invalidates
the job. Inspect again before starting a new one.

Select up to 16 pairs with distinct IDs per list. Cell dimensions are
1–1024 pixels, with a minimum grid cell width of 96. Limits include
4096 frame intervals per clip after sampling, 8192 source samples,
100 million source pixels across all samples, 4,194,304 pixels per grid
frame, 200 million grid pixels over time and 128 MiB of encoded artifacts.

### Export a GLB

`export_scene` returns one self-contained binary glTF asset of the committed
project. It is read-only: selection, viewport, temporary previews, revision and
Undo history are unchanged. Static projects export their authored hierarchy,
vertex geometry, base colours and atlas textures. A project with committed
nonempty clips also embeds rigid animation clips.

`baseRevision` is required and must equal the revision from `inspect_scene`.
There is no filename, path or destination argument. The suggested name is
derived from the committed project name for the selected mode. The optional
`mode` field selects one of three shapes, using the same exporter, validation
and filenames as the editor export dialog:

| Mode | Contents | Suggested filename |
| --- | --- | --- |
| omitted or `model-with-animations` | The bundled rest model and all nonempty committed clips (the legacy request). | `<project>.glb` |
| `model-only` | The rest model and its shared binding paths when a Shared Rig is declared. | `<project>-model.glb` |
| `animation-library` | The declared Shared Rig pivot hierarchy and the requested clips; no meshes or images. | `<project>-animations.glb` |

```json
{ "baseRevision": 3 }
```

```json
{ "baseRevision": 3, "mode": "model-only" }
```

To export one static group without unrelated references, add
`rootGroupId` (explicit `mode: "model-only"` is required — an omitted
mode means the legacy bundled export and is incompatible):

```json
{ "baseRevision": 3, "mode": "model-only", "rootGroupId": "g-splitter" }
```

The scoped export includes the group's descendant meshes plus its
ancestor groups as transform-only nodes (their transforms preserve the
subtree's exact world placement), keeps only materials and textures
referenced by the included faces (a shared atlas page is kept when an
included face references it, even if its owner part is excluded), and
preserves node/asset extras. Everything else — sibling subtrees, unused
materials/textures, clips — is absent, and a Shared Rig declared on the
document neither participates nor leaks in: if the rig's root or any
recorded control group falls inside the scope or its ancestor chain the
export is rejected with `incompatible-shared-rig` (a wholly disjoint rig
does not block the scoped export). Unknown group ids return
`unknown-group`, a part id passed as `rootGroupId` returns
`invalid-root-group`, and a scope with no descendant geometry returns
`empty-scene`. Omitting `rootGroupId` keeps whole-scene exports
byte-identical to before.

For a library, supply the exact stored clip ids from a clips inspection page
(`clipIds` is accepted only in this mode, and a nonempty array of distinct
ids is required; missing clips are never inferred or silently omitted):

```json
{
  "baseRevision": 3,
  "mode": "animation-library",
  "clipIds": ["clip-drive", "clip-open-door"]
}
```

Request shape is validated first, then the pinned revision, then the clip
selection against the committed snapshot. A malformed mode or selection (or
`clipIds` in a model mode) returns `invalid-arguments`; an unstored id returns
`unknown-clip`; an empty or partly unregistered clip returns
`incompatible-clip`; and a missing or stale Shared Rig returns
`shared-rig-required` or `shared-rig-changed`. The first invalid id in request
order is the one reported. Model exports still report `empty-scene` when the
project has no visible geometry, but a library with a valid rig and clips may
be exported from a project with no mesh parts at all.

The result carries one MCP embedded blob resource with media type
`model/gltf-binary` and structured metadata:

```json
{
  "ok": true,
  "revision": 3,
  "filename": "Example project.glb",
  "mediaType": "model/gltf-binary",
  "byteLength": 18432
}
```

The base64 GLB is only in the resource block, so a host can save it directly
without duplicating a large payload in structured content. The inline asset is
bounded to 8,388,608 bytes (8 MiB) before base64 encoding. A payload exactly at
the limit still uses this legacy inline shape.

#### Native delivery above the limit

On the desktop app, a larger GLB is delivered through the editor-owned native
save picker instead of failing or crossing the protocol. The bytes stay local:
export still runs against the pinned committed snapshot, then the start call
returns a bounded pending outcome and the picker writes the file atomically.
Poll with **exactly** `{baseRevision, requestId}` (any `baseRevision`; the pin
guards only the start) until a terminal outcome is delivered; each token
delivers exactly once and a duplicate or unknown token returns
`invalid-arguments`.

```json
{ "baseRevision": 3 }
```

```json
{
  "ok": true,
  "outcome": "pending",
  "revision": 3,
  "generation": "doc#1.2.4.0",
  "filename": "Colony.glb",
  "mediaType": "model/gltf-binary",
  "byteLength": 8638260,
  "requestId": "export-1"
}
```

```json
{ "baseRevision": 3, "requestId": "export-1" }
```

```json
{
  "ok": true,
  "outcome": "delivered",
  "revision": 3,
  "generation": "doc#1.2.4.0",
  "filename": "Colony final.glb",
  "mediaType": "model/gltf-binary",
  "byteLength": 8638260,
  "requestId": "export-1"
}
```

Terminal outcomes are `delivered` (saved display name), `canceled`, `failed`
(fixed path-free `error`), and `stale` (the project was replaced while the
picker was open; the new project is untouched). A start while another native
picker (open, import, component or export) holds the single slot returns
`{ok:true,outcome:"busy",requestId,kind}` and opens no second dialog. No
filesystem path is accepted or returned; only a display filename may appear.
A canceled or failed write leaves no partial destination, and the active
project save destination and saved baseline are never changed. Without a
desktop host, an oversized GLB keeps the legacy `scene-too-large` error.

A stale revision, empty scene or exporter failure also returns a stable
structured error.

### Save the active project

`save_project` writes the committed document pinned by `baseRevision` to the
active project's authorized destination — the file it was opened from or last
saved to through the native save dialog — atomically, with no dialog. There
is no path, filename or destination argument, and **no path (not even a
basename) is ever returned**: the destination lives only in the desktop app,
and a failed write reports a fixed path-free message. A project that has
never been opened from or saved to such a destination reports `unsaved`;
save it once through the editor (which shows the dialog and authorizes the
destination). Subsequent desktop Save clicks reuse that file. Opening a
project links Save to the opened file once the editor accepts it.
Starting a New project forgets the old destination, so an MCP
save can never overwrite the previously opened file.

```json
{ "baseRevision": 3 }
```

The call pins generation, revision and the committed document at entry, then
reports one cleared outcome in structured content:

| Outcome | Meaning | Baseline afterwards |
| --- | --- | --- |
| `saved` | The pinned snapshot was written atomically. | Advances only to the pinned revision: clean when nothing changed during the write, still dirty (`savedRevision` < `revision`) when a newer edit committed meanwhile. |
| `unsaved` | No active authorized destination exists. | Untouched. |
| `canceled` | The host save was canceled before writing (never inferred from an error). | Untouched. |
| `busy` | A save is already in flight on this editor; returned immediately, never queued. | Untouched by this call. |
| `stale` | The project was replaced while the write was pending; the pinned bytes were discarded. | The replacement project's own baseline is untouched. |
| `failed` | The write failed (path-free `error` message). Retry with a fresh revision. | Untouched. |
| `unsupported-host` | This editor host exposes no in-place save hook (browser host). | Untouched. |

A successful outcome returns
`{ok:true,outcome,revision,generation,dirty,savedRevision?,error?}` where
`revision` is the *current* revision when the outcome was decided — read it
again for the next edit instead of assuming the pinned one. Invalid
arguments or a stale `baseRevision` return the stable
`{ok:false,code,message}` errors (`invalid-arguments`, `stale-revision`) as
tool errors before anything is written.

### Snapshot the project as a native archive

`snapshot_project` serializes the pinned committed document as a standalone
native `.lowpoly` archive (the same bytes the editor opens: project manifest
plus texture PNGs, with painted geometry, hierarchy, clips, keys and
materials intact) and returns it as one MCP embedded blob resource with media
type `application/zip` — never a file write. It is pure and read-only: it
does not change the revision, dirty baseline, selection or Undo history, works
on never-saved projects, and may run while a save is in flight (each call
reads only its own pinned document).

```json
{ "baseRevision": 3 }
```

```json
{
  "ok": true,
  "revision": 3,
  "generation": "…",
  "filename": "Example project.lowpoly",
  "mediaType": "application/zip",
  "byteLength": 18432
}
```

The suggested filename is derived from the committed project name with the
same sanitization as the editor save dialog. A stale revision, invalid
arguments or an encoding failure return `{ok:false,code,message}`
(`stale-revision`, `invalid-arguments`, `snapshot-failed`) as a tool error.

Recovery demo: save an opened project, edit, take a snapshot, edit again —
the snapshot reopens to the snapshot-time document, the live document keeps
the newer edit and stays dirty at the earlier `savedRevision`, and a second
`save_project` at the current revision returns it to clean.

### Create a blank or template project

`new_project` replaces the project currently open in Modler with a built-in
template through the exact replacement path the editor's New command uses
(`ProjectLifecycle`): the template document is built in memory, validated,
gated, and committed with a generation advance, fresh Undo/Redo history and
selection, and the prior save destination forgotten. `template` is `blank`
(the empty default document) or `prop-starter` (a deterministic four-legged
stool: seat plus four legs under one `Prop starter` group, one named
`Starter wood` material, stable part ids). No filesystem path or `force`
flag is accepted — there is intentionally no way for an MCP caller to
discard unsaved work or choose an arbitrary file.

```json
{ "baseRevision": 3, "template": "prop-starter" }
```

Guard order is fixed and every rejection leaves the document, history,
selection and save destination untouched:

| Outcome | Meaning |
| --- | --- |
| `invalid-arguments` (`ok:false`) | Anything but exactly `{baseRevision, template}` with a safe-integer revision and a built-in template name. Rejected by the sidecar and the editor before any transport call. |
| `stale-revision` (`ok:false`) | `baseRevision` is not the current revision. Re-inspect and retry. |
| `busy` | An edit gesture is active, paint stroke is running, or a save is pending. Finish it and retry. |
| `confirmation-required` | The project has unsaved changes. Nothing was replaced; resolve locally in the editor (the UI New/Open confirmation), then call again on the resulting clean project. |
| `unsupported-host` | This editor host exposes no replacement hook (browser host). |
| `created` | The template replaced the open project. Returns `{ok:true,outcome:'created',revision,generation,template,dirty:false,savedRevision}` with the **new** revision and generation token. |

After `created`, cursors from before the replacement are stale
(`stale-revision`) and changes queries carrying the old generation token
return `resyncRequired` with reason `project-replaced` instead of leaking
old part ids. Demo: create the `prop-starter` project, edit any part, then
call `new_project` again — it returns `confirmation-required` and the
starter work (parts, revision, Undo history) is fully intact.

Pages contain at most 64 rows. A cursor is exactly
`{ "revision": n, "offset": m }` with safe integers and a positive offset.
Reuse the same selector, clip id (keys) or part id and element
(part-topology) that produced it. A cursor from another
revision is `stale-revision`. An offset outside the result set is
`invalid-arguments`. An empty page is valid and returns `nextCursor: null`.

Full and detail reads both use the committed snapshot at the returned
revision, even while the UI previews a drag or stroke. The default
`selection` field stays a live UI hint.

### Open a locally chosen project

`open_project` opens a native `.lowpoly` file the user picks in Modler's
native dialog. It never accepts a caller-supplied path, filename or
destination, and no path or filename ever appears in a result. Because a
native picker is interactive and unbounded, the request is two-phase with
exactly one live request at a time:

```text
start {baseRevision} ──► pending {requestId} ──► poll {baseRevision, requestId}
     │                        (picker open)            │
     ├─ busy / stale-revision /                       ├─ pending (keep polling)
     │  confirmation-required / unsupported-host       └─ terminal (delivered once):
     │  (immediate, no picker)                            opened | canceled | stale |
     └─ busy {requestId} while a request is live        failed | busy |
        or its outcome is undelivered                  confirmation-required
```

Start guards, in order: malformed arguments → `invalid-arguments`; a live
or undelivered request → `busy` with its `requestId` (no second dialog);
stale `baseRevision` → `stale-revision`; active edit gesture or pending
save → `busy`; no picker hook (browser host) → `unsupported-host`; dirty
project → `confirmation-required` immediately, with no picker and no
mutation. A clean start launches the picker and returns
`{outcome:'pending', requestId:'open-<n>', revision, generation}`.
Polling accepts any `baseRevision` (the pin guards only the start);
unknown or mismatched request ids are `invalid-arguments`. Terminal
outcomes are delivered exactly once, then the next start is fresh:

| Outcome | Meaning |
| --- | --- |
| `opened` | The picked project replaced the open one through the lifecycle open path: new generation and revision, fresh Undo/Redo history and selection, clean baseline at the new revision, and the picked file is the save destination (nothing is cleared). Returns the new `revision`/`generation` and `savedRevision`. |
| `canceled` | The user canceled the picker. Nothing changed. |
| `stale` | The project was replaced while the picker was open. Picked bytes discarded; previous destination restored. |
| `confirmation-required` | Edits landed while the picker was open, so the project is dirty at resolve time. Picked bytes discarded, document untouched, previous save destination restored. Resolve locally (save/discard in the editor), then start again. |
| `busy` | A gesture became active while the picker was open. Bytes discarded, destination restored. |
| `failed` | The picked bytes were corrupt or the picker failed. Destination restored; the message is fixed and path-free. |

The desktop app stages the selected path in Rust until the editor commits
the open. During validation and dirty confirmation, Save still belongs to
the current document. A canceled or rejected open leaves that destination
unchanged. Inserting a component never selects a save destination.
A fresh New project clears both the active and pending destinations. Open
a saved chair project, observe the new generation token, then submit an
edit batch pinned to the pre-open revision — it returns `stale-revision`
and the opened chair document is untouched.

### Append a locally chosen glTF model

`import_model` appends a model chosen in Modler's model picker (the same
dialog and companion-file selection as the manual importer: one
`.glb`/`.gltf` main file plus any `.bin`/image companions in a single
multi-select) to the currently open project as exactly one undoable edit.
It shares the single picker slot with `open_project`: starting either
tool while the other is pending or has an undelivered terminal outcome
returns `{outcome:'busy', requestId:<active>, kind:<active kind>}`, and a
poll by `requestId` via either tool delivers that request's outcome
(pending and terminal results carry their owning `kind`). Results never
contain a path or filename.

Unlike `open_project`/`new_project` there is **no dirty gate**: appending
preserves current work. Edits that land while the picker is open are kept,
and the import appends onto the latest document as exactly one revision
advance from the pre-append revision. Start guards: malformed →
`invalid-arguments`; stale `baseRevision` → `stale-revision`; active
gesture or pending save → `busy`; no picker hook → `unsupported-host`.

| Outcome | Meaning |
| --- | --- |
| `imported` | The model was appended as one edit. Returns `rootId`, exact fragment `counts` (`parts`, `groups`, `faces`, `textures`, `materials` — named glTF materials become editable material records), bounded sanitized `warnings` (at most 8 entries of at most 200 chars) with an exact `totalWarnings`, plus the new `revision`/`generation`. One Undo removes only the append. Imported ids are fresh per import; duplicate display names are allowed (no renaming or merging). |
| `canceled` | The user canceled the picker. The document is untouched. |
| `stale` | The project was replaced while picking. The fragment was discarded; the document is untouched. |
| `busy` | A gesture became active before the append. Nothing was appended. |
| `failed` | The model was corrupt or companions were missing. Missing companions are reported by basename only (`missingResources`); the message is fixed and path-free; nothing was appended (no partial state). |

The save destination and saved revision are never changed by an import
(a clean project simply becomes dirty by the normal revision mismatch).
Demo: with an accessory part in the document, import a vehicle glTF with
a root group, four axle-named parts and a named material — `inspect_scene`
shows the axle parts and the appended material beside the accessory, and
one Undo removes only the vehicle.

### Insert a saved component

`insert_component` starts with `{baseRevision, animated?, parentGroupId?}`
and then polls with only `{baseRevision, requestId}`. It opens Modler's native
project picker; raw bytes cross the hook, never a caller-supplied path. By
default the archive is static: clips and a declared Shared Rig are rejected
with `has-clips` and `has-shared-rig`. Set `animated: true` to include node
tracks, stepped texture variant keys, clip markers and remapped nested rig
bindings. Clips with camera tracks or camera cuts are unsupported. Texture
layouts locked for editing are unsupported in either mode (`locked-layout`).

Optional `parentGroupId` places the inserted wrapper under that exact existing
group id; omit it to insert at the project root. Successful insertion remaps
all group, part, vertex, face, texture, material and included clip ids, clones
pixel buffers while preserving sharing inside the component, and appends the
wrapper as one revision and one Undo step. Nested rig bindings are namespaced
per inserted component. Asset profiles on fragment roots are stripped under
the wrapper with bounded `asset-profile-stripped` warnings. The save
destination and saved baseline never change. Repeated inserts have independent
ids, textures and materials, including after save/reopen.

### Recall a saved viewport camera

`camera_view` accepts `{baseRevision, cameraId}`. Use the current revision and
an exact saved camera id from a cameras inspection page to recall its framing
and lens in the desktop viewport. The first successful recall saves the
previous viewport view. Send `{baseRevision, cameraId: null}` to restore it;
the restore slot is cleared after success. This action does not modify the
project, revision, selection, playhead or Undo history. Stale revisions,
unknown camera ids, an active edit, missing restore state and unsupported host
camera hooks return typed errors. A new project generation clears the saved
restore state.

### Bake surface normals

`bake_surface_normals` transfers shallow source geometry onto receiver
faces as tangent-space normal maps, in Modler, through the same worker
job the desktop Bake panel drives — desktop and MCP previews of one
selection commit identical normal pages.

- `start` accepts `baseRevision`, bounded `sourcePartIds`, bounded
  `receiverPartIds` and/or `receiverFaceIds`, a finite positive
  `projectionDistance`, and optional `normalStrength` (0–4, default 1),
  `replaceExistingNormalLayer`, `supersample`, `gutter` and `posePolicy`
  (`strict` default, or explicit `rigid-rest`). It pins the committed
  document and generation and returns an opaque `jobId`. Receivers must
  be lit and UV-mapped. A page shared with other faces is copied with
  only the selected bindings remapped, so sharer paint, material,
  roughness and relief are preserved byte-exactly; equivalent UV overlap
  (agreeing surface samples and resulting normals) is allowed, and
  incompatible overlap is isolated onto padded UV islands with 1:1
  colour reprojection and texel-density checks. Keyed, linked, hidden and
  locked selections and over-budget geometry reject typed before
  allocation. Default `strict` keeps rejecting any keyed source or
  receiver lineage. Explicit `posePolicy: "rigid-rest"` instead permits
  baking the committed rest pose only when every source and receiver
  shares one common rigid animated ancestor chain and their relative
  transforms stay static: all keyed nodes on the selected ancestry must
  lie on that single chain and carry translation/rotation animation only
  (no animated scale), with unambiguous ancestry and well-formed clip
  dependencies. Independent keys below the chain, scale animation,
  ambiguous ancestry, uncertain rig dependencies, links and locks reject
  typed (`relative-motion`, `scale-animation`, `ambiguous-ancestry`,
  `rig-dependency`, `linked`, `locked`) with bounded `blockers` naming
  the blocking nodes and a suggestion to bake before keying in a new
  workflow. Keyed sources remain protected from removal, every removal
  is disabled in this mode (the ready summary reports
  `removalSupported: false` and names `pose-policy` on every part), and
  hierarchy, clips, tracks and keys are compared and preserved
  byte-for-byte through start, status, preview, commit, Undo and Redo.
  Never delete, reconstruct or edit an existing clip as recovery.
- `status` (by `jobId` and/or `candidateId`) reports `running` with its
  stage, a typed `error`, or `ready` with a bounded summary: per-page
  hit/miss/conflict/gutter texels, projected source/receiver triangle
  counts, texture and GPU bytes, any replacement notice, `posePolicy`
  (with the common-ancestor/animated-node proof when `rigid-rest`), and
  the removal-eligibility summary, plus the `candidateId`.
- `cancel` aborts the worker and releases the job/candidate; the
  project, revision and undo history are untouched.
- `commit` accepts the ready `candidateId`, `baseRevision`, and
  optional explicit `removePartIds`. It rechecks generation, revision,
  candidate and write guards and publishes one undoable normal edit
  (verify with a `relief-pages` inspection; one Undo restores the
  pre-bake maps, textures and removed parts together). Under
  `rigid-rest` it also compares hierarchy and clip data against the
  prepared snapshot before applying; a changed snapshot or stale pin
  applies nothing. The ready summary reports per-part removal
  eligibility measured per connected source component (coverage,
  missing/ambiguous/sub-texel projection, out-of-range,
  silhouette-forming, substantial height, and
  locked/hidden/keyed/linked protection). Naming an eligible part
  removes it in the same commit; naming an ineligible part fails typed
  `ineligible-removal`, applies nothing, and retains the candidate —
  commit maps alone, or an eligible subset, instead. Under
  `rigid-rest` every non-empty `removePartIds` fails typed
  `ineligible-removal` with the candidate retained for a maps-only
  commit. Repeating a completed commit — for example after a lost
  response — returns the recorded outcome without re-applying it.

Compare before committing with `render_scene`: pass the ready
`bakeCandidateId` (same camera/light configuration as the before
render), optionally `removePartIds` for eligible proposed removals
(only eligible parts are hidden; any other id fails typed) or the
generic `hidePartIds`, and a world-space `lightDirection` override to
swap the light between captures. The candidate render never mutates
the committed document.
Any scene edit or project replacement invalidates running and ready
candidates; every failure leaves the project untouched. Under
`rigid-rest` the preview render echoes the unchanged hierarchy and
clips too, and `removePartIds` is rejected because all removals are
disabled.

### Assign a normal PNG

`assign_normal_map` is the optional companion to geometry baking: it
assigns an externally authored tangent-space normal PNG to one named
paint page through Modler's native PNG picker, on the same shared
picker slot and pending/poll protocol as `open_project`,
`import_model` and `insert_component` (kind `normal-map`). The
protocol carries no machine paths and no image bytes — the user picks
the file in Modler and the editor reads it itself. Start pinned to an
inspected revision, then poll the minted request id on any picker
tool until exactly one terminal outcome is delivered:

```json
{ "baseRevision": 42, "textureId": "page" }
{ "baseRevision": 42, "requestId": "normal-map-1" }
```

Optional start fields match the Paint assignment controls:
`directXInput` (invert the green channel exactly once for
DirectX-convention sources; default stores canonical OpenGL bytes
verbatim), `strength` (0–4, default 1) and `enabled` (default true).
The assignment runs the same validation as the manual Paint import —
8-bit RGB/RGBA (alpha ignored) and dimensions exactly matching the
page — and pins the target page, revision and generation at commit,
including the shared-page lock check: a page shared with a hidden or
locked part fails before the picker opens, and a part locking while
the picker is open fails the commit. `assigned` reports the applied
`textureId`, `width`/`height`, `directXInput`, `strength` and
`enabled` as exactly one undo step. Cancellation, stale drift,
corrupt or non-PNG picks, mismatched dimensions and lock changes
preserve the previous normal layer, the document and Undo history
untouched, and the picked file never becomes the project save
destination. See [normal-maps.md](./normal-maps.md#mcp-examples).

### Painted hinge example

The checked-in fixture `test/desktop/fixtures/example-project.lowpoly` exposes
the real hinge part `part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb`, its mapped
front face `part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front`, and the
`project-atlas` texture. Inspect, then substitute the returned `revision` for
`3`:

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Paint and animate the hinge",
  "commands": [
    {
      "type": "create-clip",
      "clipId": "clip-hinge-smoke",
      "name": "Hinge Smoke",
      "endFrame": 24,
      "loop": false
    },
    {
      "type": "set-key",
      "clipId": "clip-hinge-smoke",
      "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
      "frame": 0,
      "position": { "x": -1.8, "y": 0.5, "z": 0 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }
    },
    {
      "type": "set-key",
      "clipId": "clip-hinge-smoke",
      "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
      "frame": 12,
      "position": { "x": -1.05, "y": 0.5, "z": 0 },
      "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 }
    },
    {
      "type": "fill-face",
      "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
      "color": [18, 52, 86, 255]
    },
    {
      "type": "draw-face-shape",
      "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
      "kind": "line",
      "space": "face",
      "start": { "x": 0, "y": 0 },
      "end": { "x": 1, "y": 1 },
      "color": [231, 111, 81, 255]
    }
  ]
}
```

A successful apply returns the new revision, `clipIds` for the clip/key
changes, and `textureIds: ["project-atlas"]` for the paint. One **Undo** in the
app restores the clip list, mapping and exact texture bytes. `add-part` can
create a named, solid-colour primitive directly in an existing or same-batch
group with `name`, `baseColor` and `parentGroupId`; this allocates no texture.
For later paint on that primitive, inspect the generated part and face ids, then
send `make-face-paintable`, `fill-face`, and `draw-face-shape` based on the
current revision. See [edit-dsl.md](./edit-dsl.md) for every field, default and
issue code.

Replaying the exact example against its old `baseRevision` is `stale-revision`
because the first commit advanced the revision. Refreshing the revision and
replaying the same `clip-hinge-smoke` id is `duplicate-clip` because that clip
already exists. Use a fresh clip id or delete the earlier clip before
rerunning.

Common results:

| Result | Meaning | What to do |
| --- | --- | --- |
| `access-denied` | The attachment was revoked or the in-app ticket is invalid. | Reconnect the host or start a fresh in-app agent session. |
| `agent-starting` | An in-app ACP session reserved this ticket but is not live yet. | Retry the tool when the session panel shows **Ready**. |
| `session-ended` | The attachment ended without a recoverable lifecycle signal. | Replace or restart the MCP host/session. |
| `scene-reset` | The editor window or registration ended a standalone attachment. | Once a project window is active, run a summary or full inspection through the same MCP session. |
| `project-replaced` | The open project was replaced and needs a fresh grant. | Call `inspect_scene({query:{kind:"summary"}})` without a cursor, or a query-free full inspection, in the same session. |
| `app-unavailable` | The app or project is unavailable. | Launch Modler, open the project, then retry. |
| `stale-revision` | `baseRevision` no longer matches the scene, or a detail cursor came from another revision. | Call `inspect_scene`, then resend the batch or page with the new revision. |
| `invalid-batch` | The DSL was rejected; scene and undo history are unchanged. | Fix the reported issue paths. |
| `invalid-arguments` | A detail query or cursor offset is malformed, or a render or export field is invalid. | Send one of the supported query objects (starting with `summary`) with a positive safe offset, or use render defaults and a size from 16 to 1024. Supply `clipId` and `frame` together, with a frame from 0 through the clip end (or `frame` alone to sample every clip with per-clip clamping). For `export_scene`, send `baseRevision` plus optionally `mode` (`model-with-animations`, `model-only` or `animation-library`); `clipIds` (a nonempty array of distinct stored ids) is valid only with `animation-library`. To poll an oversized native delivery, send exactly `{baseRevision, requestId}` with no other fields; a duplicate or unknown token is invalid. |
| `empty-scene` | `render_scene` or a model `export_scene` found no visible geometry at the pinned revision. An animation-library export does not need visible geometry. | Add or show a part, inspect again, then retry. |
| `incompatible-clip` | An animation-library export selected an empty clip, or a clip targeting a node that is not a registered Shared Rig control. | Read the clips page with `includeLibraryEligibility` and select only eligible clips. |
| `shared-rig-required` | An animation-library export was requested but the project declares no Shared Rig. | Capture a Shared Rig for the pivot hierarchy, inspect again, then retry. |
| `shared-rig-changed` | The declared Shared Rig no longer matches the live hierarchy, so its stable export paths cannot be promised. | Recapture the rig under a new namespace, inspect again, then retry. |
| `render-failed` | The offscreen renderer could not produce a PNG. | Retry; if it persists, inspect and restart the host. |
| `export-failed` | The GLB exporter could not encode the committed document. | Retry; if it persists, inspect and restart the host. |
| `scene-too-large` | The request or response exceeds its size limit, or an oversized GLB has no desktop delivery host. An oversized edit request is rejected before it is sent. | Split a large edit, use summary or paged inspections, reduce a render size, or use the desktop GLB save picker. |
| `unknown-clip` | A detail keys query, or an animation-library `clipIds` entry, names no stored clip. | Read the clips page and use its exact `clipId`. |
| `unknown-face` | A detail face-paint query names no stored face. | Read full inspection and use an exact face id. |
| `unknown-node` | A detail intersections `nodeIds` entry or keys `nodeId` filter names no stored part/group. | Read full inspection and use an exact node id. |
| `unknown-group` | A scoped parts/faces query, a groups `parentGroupId`, or a `render_scene` `targetGroupIds` entry names a `groupId` that is not a stored group. | Read the summary, groups page or full inspection and use an exact group id. |
| `unknown-part` | A scoped parts/faces or detail part-topology query, or a `render_scene` `targetPartIds` entry, names a `partId` that is not a stored part. | Read full inspection and use an exact part id. |
| `missing-texture` | The face's mapping points at a missing texture record. | Treat the project as inconsistent. Do not invent a texture id. |
| `busy` | Another request or client is active, an in-app agent is starting, or more than one project window is open. | Wait for the request, disconnect the other client, stop the in-app agent, or leave one project window open. |
| `incompatible` | The app could not answer a detail or full scene request. | Confirm the app and helper are the matching build, then retry. |
| `timeout` | The app did not answer in time. | Inspect before editing again. |
| `edit-outcome-unknown` | An apply may have committed but its result was lost. | Read a first-page summary or full inspection successfully and check the relevant scene state before another apply. |

A failed or rejected batch leaves the revision, scene and undo history
unchanged.

### Reproducible mixed-scale lighting recipe

Read the lighting state before editing it, move one light by id, and prove
the result survives a reopen — without hardcoding a revision or light ids
from a real project. The runnable replay is
[`test/desktop/dom/lighting-recipe.mjs`](../test/desktop/dom/lighting-recipe.mjs)
(page: `lighting-recipe.tsx`), following the `lighting-comparison.mjs`
conventions. It rebuilds a disposable mixed-scale fixture locally (a large
hull, thin trim, a fin and a mast plus two seeded point lights), drives the
same handlers the MCP tools forward to, and writes evidence to
`evidence/lowpoly-modler-krs.4.3/` (`before.png`, `after.png`,
`reopened.png`, `editor-after.png`, `fixture.lowpoly`, `transcript.json`,
`measurements.json`):

```sh
node test/desktop/dom/lighting-recipe.mjs
```

Missing WebGL reports `skip` (exit 0), never a pass. The replay does not
open the packaged-app socket; that leg is recorded in the evidence as
`skip-live-socket`.

**Step 1 — discover, never guess.** `inspect_scene` with
`{ "query": { "kind": "lighting" } }` returns `{ kind, revision, authored,
effective }`. `authored` is present-only and verbatim (ids, positions,
grain, `directionSpace`); `effective` is the resolved look (see the
override rules below). Take `revision` for every pin and the point ids
from `authored.pointLights` — never from memory, a previous session, or a
fixture in this document.

**Step 2 — compare at a fixed camera.** `render_scene` pinned to the
inspected revision, with the same explicit `camera`
(position/target/`projection: "perspective"`/`fovDegrees`), size,
`antialias: false` and `background` for the before and after captures.
Helpers and gizmos are editor-view-only overlay objects: they are never in
the render, so the capture is guide-free. The replay additionally captures
a standalone editor `DocumentScene` at the same camera and requires the
object pixels to match the MCP PNG within 2 RGB bytes.

**Step 3 — no blind writes.** A batch pinned to a stale revision rejects
with `stale-revision`, and an invalid nested field (for example a grain
`strength` outside 0–1) rejects the whole batch at
`commands[0].grain.strength` with `invalid-presentation` — in both cases
the document and revision are unchanged, even if another command in the
batch was valid. On any rejection, re-inspect and rebuild the edit from
the fresh reply; never resend the same pin.

**Step 4 — one revision-pinned edit.** `pointLights` replaces the whole
array, so clone the authored array from step 1, change only the target
light's record (for example its `position`), and resend it with the
sibling verbatim. The same batch can set the whole shading/sun look:

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Balanced grain, camera sun, move second point",
  "commands": [
    {
      "type": "set-presentation",
      "ditheredLighting": true,
      "grain": { "cellPx": 2, "strength": 0.65, "bands": 4 },
      "directional": {
        "direction": { "x": 0, "y": 0.6, "z": 0.8 },
        "color": [255, 244, 230],
        "intensity": 0.9
      },
      "directionSpace": "camera",
      "pointLights": [ "<authored sibling verbatim>", "<authored target, position moved>" ]
    }
  ]
}
```

**Step 5 — verify across reopen.** Re-read `kind: "lighting"` (sibling
byte-identical, target moved, look updated), render again at the same
fixed camera, then `snapshot_project` at the new revision. Reopening the
archive (for example via `open_project` in a disposable copy) must return
the same authored lighting and the same fixed-camera framing; the replay
asserts both and that the reopened PNG pixels equal the after PNG.

**Shading looks** (the `grain` record plus the enabled flag;
`cellPx` 1–6 logical px, `strength` 0–1, integer `bands` 2–16):

| Shading | Enabled | cellPx | Strength | Bands |
| --- | --- | --- | --- | --- |
| Flat | false | preserve | preserve | preserve |
| Retro | true | 3 | 1 | 3 |
| Balanced | true | 2 | 0.65 | 4 |
| Fine | true | 1.25 | 0.4 | 6 |
| Cel | true | 2 | 0 | 4 |

New projects start at Balanced; untouched legacy projects keep their
legacy look (absent grain) and are not modified.

**Light rigs** (azimuth/elevation in degrees, `+Y` up, `+Z` front;
colours are sRGB bytes). A rig patch changes only the directional key,
the ambient record and the direction space — never point lights, grain,
glow, background or camera:

| Rig | Azimuth / elevation | Key RGB × intensity | Ambient RGB × intensity |
| --- | --- | --- | --- |
| Studio | 35° / 45° | FFF4E6 × 0.90 | DAE8FF × 0.24 |
| Deep space | −65° / 24° | E4EEFF × 1.15 | 779BCC × 0.08 |
| Rim light | 150° / 20° | BFE8FF × 1.25 | D8DFFF × 0.14 |
| Retro | 45° / 55° | FFE0B5 × 1.00 | 9386B2 × 0.16 |
| Overcast | 0° / 75° | E8F0FF × 0.55 | E8F0FF × 0.45 |

**Effective override rules** (what the lighting read reports, and what a
render applies):

- Enabled: an explicit `ditheredLighting` on the render request wins for
  that capture only; otherwise the saved value; absent means enabled.
  Explicit `true` respects the saved grain.
- Absent `grain` means the legacy path even when enabled; effective
  `grain` is then `null`. Clearing grain (`"grain": null`) never forces
  the enabled flag either way.
- Absent `directionSpace` means `world`; only `"camera"` is persisted.
  `effective.direction` is the normalized direction expressed in that
  space — inspection never converts between spaces. A patch asking for
  `camera` without a directional record in the candidate (existing or
  supplied in the same patch) rejects at `directionSpace`; clearing the
  directional also clears the space; a new directional inherits the
  current space; `"world"` canonicalizes to absent.
- Defaults when nothing is authored: direction normalized `(6,10,8)`,
  key white ×1, ambient white ×0 with an ambient floor of 0.24. An
  authored ambient record sets the floor to 0. Absent `pointLights` reads
  as `[]`; absent `glow` reads as `false`.
- Patch semantics: omitting a key preserves it, `null` clears it, a
  supplied `grain` replaces the whole record, and a supplied
  `pointLights` replaces the whole array (up to eight lights). All
  validation is against the candidate document, so a legal-looking patch
  can still reject atomically if the combined result is invalid.
- Grain, the directional rig and camera-relative space are native
  presentation: GLB export reports them as limitations and does not bake
  them into geometry, paint or materials.

## Disconnect and project changes

Use **Disconnect** in the panel to revoke the active session. The MCP client
gets `access-denied`.

A grant is also invalidated when:

- the app window closes,
- the MCP host exits,
- the project is replaced with **Open** (the project generation advances).

Opening a different project ends the previous attachment with the
machine-readable `project-replaced` reason. The same helper recovers when the
next request is a first-page summary or full `inspect_scene({})`; that call establishes a fresh grant
for the new project and returns its current revision. A normal window close
or registration reset signals `scene-reset` for a standalone client and
allows a fresh summary or full inspection when a project is active.
Explicit Disconnect and an unexplained socket close stay terminal.

## Recovery

### An apply result was lost

`edit-outcome-unknown` means the batch may have committed. Do not resend it
blindly. Read a first-page summary or full inspection successfully, then check
the revision and any nodes, clips or faces affected by the edit. Other detail
queries do not clear the unknown outcome by themselves.

### Delegated write ownership conflict or loss

Only role-configured specialist helpers can receive
`write-ownership-conflict` (another delegated session owns writes for this
project generation; nothing was forwarded) or `write-ownership-lost` (the
lease was released by cancellation, timeout, failure, replacement or another
owner claimed it). Inspect a fresh summary/reconcile before recomputing; never
replay the old batch. A timeout or lost edit result still requires the normal
`edit-outcome-unknown` recovery inspection. User edits in the editor are never
blocked. Unconfigured and guided full/compact helpers never receive these
delegated ownership errors.

### The app is not running

`inspect_scene` returns `app-unavailable`. Launch **Lowpoly Modler**, open the
project, then run the tool again. `initialize` and `tools/list` still work
without the app; only scene calls need the open project.

### The first tool call runs during startup

The native listener is created before the editor webview registers its Unsaved
`Untitled project`. A scene call in that short window returns
`app-unavailable` promptly; it does not wait for or time out against a renderer
that does not exist yet. The same MCP process can retry without restarting.
Once registration completes, the first inspection of the Unsaved project
returns an empty `revision: 0` snapshot (`parts`, `groups` and `faces` empty)
without opening a saved file.

A cold packaged launch has been measured repeatedly with one helper, an
isolated `MODLER_SCENE_SOCKET` and no previous grant: the listener appeared
within 0.2-0.4 s, pre-registration attempts returned `app-unavailable` in
3-64 ms, and the first empty inspection completed within 0.3-0.6 s of process
start. No `timeout` was observed. The probe and raw results were recorded under
`evidence/lowpoly-modler-fvo/` (historical artifacts are not tracked).

If a normal launch reports `timeout` while startup is still in progress, first
check that the call reached the intended app instance. Only one Modler process
can own the per-user endpoint; a second instance logs
`scene bridge unavailable` and the helper keeps talking to the existing
process. Use one foreground app or set an explicit isolated
`MODLER_SCENE_SOCKET` for diagnostics.

### The app bundle was moved

The helper still works inside the moved bundle, but the absolute path in the
MCP host configuration is stale. Open the moved app, copy the new setup JSON
from the Agent access panel, and replace the old configuration. If your host
reports a spawn or `NotFound` error, the configured helper path does not exist.

### The helper is missing

If `Contents/MacOS/modler-mcp` is absent or not executable, the app panel shows
an unavailable state with a recovery message. Reinstall the app bundle; do not
invent a path or run the editor without the helper.

### OpenCode still cannot see the server

1. Confirm `opencode --version` is v2.3.2.
2. Run `opencode mcp list` from the project directory.
3. Restart OpenCode or its background service after editing `opencode.json`.
4. Confirm the configured path ends in `Contents/MacOS/modler-mcp`.
5. Open a project in the app and call `inspect_scene`.

## Verification evidence

### Cold-start readiness

`src-tauri/src/scene/smoke_tests.rs` includes
`cold_listener_reports_app_unavailable_then_first_unsaved_inspection_is_revision_zero`.
It starts the real native listener with no registered renderer, drives the real
stdio helper to the prompt `app-unavailable` result, then registers an Unsaved
`Untitled project` and asserts the first inspection is an empty revision-0
snapshot. A packaged foreground probe recorded the same sequence, including
LaunchServices (`open`) and direct-executable launches, under
`evidence/lowpoly-modler-fvo/` (historical artifacts are not tracked).

### Painted-hinge and DSL smoke

`test/desktop/specs/independent-client.e2e.mjs` drives the real stdio helper as
a separate native process and checks automatic connection and the painted-hinge
workflow: an add-part setup batch, pre-batch clip/key
and face-paint detail reads, one mixed batch that creates a clip, keys a part at
three frames, allocates a solid face, fills it and draws a face-relative line,
revision plus affected-id checks, a late key-collision after paint that leaves
revision/clips/mapping/pixels unchanged, a revision re-read before a no-op
apply, and one UI Undo restoring the baseline. Exact archive and animated-GLB
paint bytes are asserted in `src/export/animatedExport.test.ts`.

`src/scripting/sceneExport.test.ts` exports a real static and animated document
through the live API, parses the GLB chunks, and checks names, group transforms,
position accessors, the embedded PNG and committed clip names while asserting
the revision, selection and Undo state stay unchanged. It also covers stale
revision, empty scene and the bounded oversize failure, plus all three
`export_scene` modes (legacy byte-identical bundled output, model-only, and a
selected animation library — including from a rig project with no mesh parts)
with their filenames and the unknown, incompatible, missing-rig and
changed-rig selection errors.

`test/desktop/specs/independent-weevil.e2e.mjs` is the packaged weevil workflow:
a fresh 32-face solid body from one `add-part` and one `set-part` recolour with
no new mapped faces, nested groups, mirrored limbs, a replaced snout, pivots,
a gait clip, atlas spots, stale/late-failure atomicity, one Undo, and
revision-pinned PNG views plus a parsed, sampled GLB. Its evidence lands in
`evidence/lowpoly-modler-43b.9/independent-weevil.json`. The separate
`src/scripting/weevilWorkflow.test.ts` drives the same workflow through the live
API with real world-vertex pivot checks and real GLB accessor decoding.
`src-tauri/crates/modler-mcp/tests/stdio.rs` drives the real stdio helper with a
checked-in GLB fixture and parses the returned embedded blob.

The native spec skips unless both independent-client variables are set. A
skipped native smoke means unverified, not passed. Use an owner-only temporary
directory for the socket and evidence:

```sh
TMP=$(mktemp -d)
mkdir -p -m 700 "$TMP/runtime"
MODLER_SCENE_SOCKET="$TMP/runtime/scene.sock" \
LOWPOLY_INDEPENDENT_HELPER="$PWD/src-tauri/target/wdio/release/modler-mcp" \
LOWPOLY_INDEPENDENT_EVIDENCE="$TMP/independent-client.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/independent-client.e2e.mjs
```

Use the matching test-only app build from `npm run desktop:test:build`, or
point `LOWPOLY_WDIO_APP` at an installed bundle whose app and helper are both
that build. The helper child receives the same `MODLER_SCENE_SOCKET` value as
the app. Without the variable both use the production default.

The historical ticket artifacts were recorded under
`evidence/lowpoly-modler-300.4/` (not tracked):

- `opencode-flow.json` / `opencode-flow.log` — real OpenCode v2.3.2
  `inspect_scene` → approval → one `apply_edits` → `inspect_scene`, revision
  delta `1`, stable part id, exactly one Undo restoring the scene.
- `independent-client.json` — separate stdio client: `initialize`, `tools/list`,
  pre-approval denial for both tools, approval, real edit, stale/invalid batches,
  one Undo, revoke, project replacement, host exit and a fresh grant.
- `app-exit.json` — app exit while a scene attachment exists, and
  `app-unavailable` when the app is absent.
- `wdio-installed-success.log` and `installed-wdio/` — packaged WKWebView draw,
  pick, shape pull, paint/undo, save/reopen and GLB export inside a copied app
  outside the checkout.
- `bundle-inspection.txt`, `rc-launch-check.txt`,
  `opencode-mcp-list.log`, `opencode-stale-config.log` — installed bundle
  hashes, architecture, linkage, minimal-PATH launch, `opencode mcp list`
  connection and stale-path failure.
- `npm-*.log`, `cargo-*.log`, `desktop-test-all.log` — frontend, Rust and
  packaged smoke gates.

The automated file smoke uses the test-only WebDriver build inside a copied app
bundle. It exercises the real bundled editor and native read/write helpers but
substitutes deterministic file paths for the macOS open/save panels. The native
panel selection itself remains a manual check; production dialog commands are
the default in `npm run desktop:build`.

### Meridian benchmark (public-client run spec and event recorder)

The Meridian battle benchmark is packaged under `scripts/benchmark/`:

- `meridian-run-spec.json` — the portable run specification. It carries
  the full original creation prompt verbatim plus the run boundary: the
  creating client receives released instructions, public tools and that
  prompt only, working in a disposable clean scene. Personal projects
  are never opened, mutated or saved over.
- `meridian-scoring-sheet.json` — the scoring sheet, kept separate from
  the run spec and never sent to the creating client. It scores station
  dominance, open reflectors, legible factions and singles, paint
  quality, background and effects as pass, partial or fail with
  evidence; requires front, three-quarter, end, isolated-craft and
  registered quarter-cycle reviews; and checks the three frigates,
  eight fighters, about sixteen rocks, one explosion, roughly 4:1 hull,
  station-only motion, closure and reopenable paint. Its historical
  baseline is 435 parts, 29 groups, 4,992 faces and one rotating track
  over 2,880 frames at 24 fps (comparison points, not quotas); historical
  latency and total calls are unknown and print as `unavailable`.
- `event-recorder.mjs` — the event recorder for the supported
  public-client boundary. It captures tool names, base/result revisions,
  request/response byte counts, sanitized error codes and elapsed/offset
  times. Payloads, prompts, raw error text, pairing codes and filesystem
  paths are rejected rather than recorded. Optional review-loop metadata stays
  additive and absent from legacy events: `coverage`
  (`complete`/`partial`/`unavailable`), `checks` (`name`/`status` rows),
  `missingChecks`, `missingImages`, host-visible `outputBytes` and
  `intervention` (`user-correction`, `explicit-authorization`,
  `user-intervention`, `cancel`). When present, the summary reports coverage
  and check counts, unique missing check/image names, summed output bytes (or
  `null` when any event omits them) and intervention counts without changing
  existing reports.

Record an example run and print comparable call, failure, first-render
and delivery metrics:

```sh
node scripts/benchmark/event-recorder.mjs --example --out scripts/benchmark/example-report.json
```

The example prints `calls: 8`, `failures: 1`, `first-render-ms: 1050`
and `delivery-ms: 2600`, writes the sanitized report to the `--out`
path, and exits 0. A recorded session can be replayed the same way with
`--events <events.json>` (an array of sanitized events in the recorder's
field allowlist). Any metric whose inputs were not recorded — including
historical latency and total calls — prints `unavailable` and is never
inferred from revision differences. The recorder tests live in
`scripts/benchmark/event-recorder.test.mjs`:

```sh
npx vitest run scripts/benchmark/event-recorder.test.mjs
```

### B02 end-to-end modeling recipe

One repeatable run drives a disposable blank project through the
published examples (`rotate-child-group`, `paint-cylinder-side`)
with stable ids: a rotating child group on the named clip
`example-spin`, a painted octagonal cylinder side (`faceRef`
`side-0` stripe), and a static marker part. It verifies the marker,
animation keys, paint mapping and depth ordering, captures two
physical-camera views (`cameraMode: "physical"` at yaw 0 and 45), a
native snapshot and an animated GLB, and records B01 cost metrics
(calls, failures, first-render and delivery times, byte counts — no
payloads) to `scripts/benchmark/meridian-recipe-report.json`:

```sh
node scripts/benchmark/meridian-recipe.mjs
```

The recipe refuses to run on a dirty or non-blank project (guard
tested in `src/scripting/meridianRecipe.test.ts`); it never replaces
a personal project. Committed physical-camera surfaces are used for
the two views (yaw 0 / yaw 45); no uncommitted fixed-camera API is
required.

### B03 battle review report

Running the recipe additionally collects measured review evidence
over the same disposable session — camera images (two physical
views, a V03 contact sheet and V04 frame-compare cells, hashed),
V02 silhouette/visibility counts per part, V01 screen-layout
rectangles, endpoint equality and signed clip targets from spatial
samples, and native-snapshot / GLB proof (byte counts, SHA-256,
GLB node/animation/material names) — and writes
`scripts/benchmark/battle-review-report.json`:

```sh
node scripts/benchmark/battle-report.mjs
```

Formation discrepancies are flagged in a dedicated `flags` list:
`missing` (zero visible pixels for a target), `obscured`
(visibility ratio below 1), `clipped` (screen-layout rect null or
partially outside the frustum) and `animated-group` (a clip target
that moves between sampled frames). Measured evidence and human
signoff stay separate: `reviewerScores` carries the scoring-sheet
criteria (station dominance, open reflectors, legible factions and
singles, paint quality, background, effects), required reviews and
formation checks with every verdict starting unrecorded (`null`)
for a human reviewer to fill in afterwards.

### B04 source-free Meridian walkthrough and comparison

A second operator reproduces the benchmark with no access to this
repository's source and no custom viewer — official MCP tools and the
released instructions only:

1. Start the desktop app from the released bundle and open a new,
   disposable blank project. Never open, mutate or save over a
   personal project; the B02 blank-session guard refuses dirty scenes.
2. Discover the surface from a fresh client (`get_modeling_reference`
   index, then topic detail). Give the creating client only the
   released instructions, the public tools and the original prompt in
   `scripts/benchmark/meridian-run-spec.json` (verbatim, hashed in the
   report as `run.prompt`). Keep the scoring sheet
   (`meridian-scoring-sheet.json`) out of the creating run.
3. Build the battle in the disposable scene with `apply_edits`
   batches pinned to the latest revision (stable part/group ids,
   parent-local placement, XYZW quaternions), painting faces via
   `faceRef`/`side-N` names, and put the station rotation on a single
   named clip track so the battle stays frozen.
4. Render early and often with `render_scene`, then capture every
   required review: front (`cameraMode: "physical"`, yaw 0),
   three-quarter (yaw 45), end (yaw -90, the committed right-preset
   orbit; there is no dedicated end preset), isolated craft
   (`isolateNodeIds` per craft), and the registered quarter-cycle
   (the rotating clip's quarter frame against frame 0 under one
   camera, via `frames`).
5. Deliver both artifacts: `snapshot_project` (native reload proof —
   reopen the saved project and confirm painted faces still map) and
   `export_scene` (GLB proof — the named station animation survives
   with its channels).
6. Compare the run to the historical baseline (435 parts, 29 groups,
   4,992 faces, 2,880 clip frames at 24 fps; historical latency and
   total calls stay `unavailable`, never inferred) and fill the
   reviewer verdicts in `reviewerScores` afterwards — measured
   evidence never fills them in.

The measured walkthrough report is produced by the harness runner
(artifact verification may use local code; creation may not):

```sh
node scripts/benchmark/meridian-walkthrough.mjs
```

It drives the B02 recipe and B03 battle-report machinery on the
disposable fixture session, writes
`scripts/benchmark/meridian-walkthrough-report.json` with the
baseline comparison, required-view hashes, native-reload and
GLB-motion verification, per-check measured statuses and the
remaining limitations, and exits 0 only when the pipeline verdict
passes. Battle-content counts (three frigates, eight fighters,
about sixteen rocks, one explosion, roughly 4:1 hull) are reported
as `not-applicable-fixture` for the deterministic fixture and remain
human reviewer checks (`verdict: null`) for a full battle recreation
made by following steps 1–6 above.

### Five-prompt MCP benchmark and full-profile baseline

`scripts/benchmark/` also carries a fixed five-prompt benchmark for comparing
models and MCP profiles without mixing deterministic fixture data with actual
model runs:

- `five-prompt-briefs.json` — the five fixed briefs (`chair`, `lighthouse`,
  `vehicle`, `mechanical-assembly`, `diorama`), each with its SHA-256 prompt
  hash, the fresh-disposable-project boundary and the 120-call run budget.
  Every run starts from a fresh blank Modler project, never a personal project,
  and uses only public MCP calls and released instructions.
- `five-prompt-scoring.json` — the separate scoring sheet. All five briefs share
  the same `pass`/`partial`/`fail` verdicts, five criteria
  (`brief-fidelity`, `silhouette-readability`, `composition-placement`,
  `surface-paint`, `structural-integrity`), three required review views
  (`front`, `three-quarter`, `side-or-top`), and ten spatial defect kinds
  (`floating`, `unsupported`, `interpenetration`, `clipping`, `off-base`,
  `disconnected`, `missing-part`, `occluded`, `scale-outlier`,
  `symmetry-defect`), plus per-brief measured checks.
- `five-prompt-fixture-run.json` — reproducible deterministic fixture input,
  explicitly marked `synthetic: true`, with recorded-shape events, synthetic
  check outcomes and unavailable token/vision telemetry. It is not a model run.
- `five-prompt-sample-report.json` — the redacted sample report produced from
  the fixture (`reportKind: "deterministic-fixture"`). It contains no prompts,
  payloads, developer paths, screenshots, binaries or secrets.
- `five-prompt-baseline-v1.json` — the versioned full-profile baseline. Its
  deterministic fixture results are pinned separately from actual model runs.
  The Terra and stronger-comparison model entries are explicitly
  `status: "unavailable"` with `attemptedRealCalls: 0` and no claimed result:
  no fresh verified model session or configured model id was available in the
  capturing environment, and no win is claimed. The verified full helper used
  for the baseline is release identity `6241ac59dd071ebf`, catalog fingerprint
  `e63dab7ead2f6a5b`, schema fingerprint `66b4e03533a5c658`, server `0.1.0`,
  protocol `2025-11-25`, 13 tools and 121 commands, checked with
  `verify-configured-mcp.mjs` on OpenCode `2.3.2` (Node `26.0.0`, macOS
  `27.2.1` / `26B131`).

`event-recorder.mjs` now also records an optional `retryOf` link and summarizes
`invalidCalls`, `retries`, `successfulRetries`, `retryFailures` and
`completed` alongside the existing call, failure, byte and timing metrics.
`five-prompt-benchmark.mjs` records model/host versions, capabilities, helper
fingerprint/build identity, prompt hash, vision availability, budget and
initial state per run. It collects invalid calls, retries, completion, measured
bytes, available token usage, time, spatial defects and consistent visual
scoring. Missing token usage, vision, defects, checks or visual reviews are
recorded explicitly as `unavailable`/`unrecorded`/`null`; they are never
inferred or filled from fixture data.

Run the deterministic example/report and pin it to the baseline:

```sh
node scripts/benchmark/five-prompt-benchmark.mjs --example \
  --out scripts/benchmark/five-prompt-sample-report.json \
  --baseline scripts/benchmark/five-prompt-baseline-v1.json
node scripts/benchmark/five-prompt-benchmark.mjs --check-fixtures
npx vitest run scripts/benchmark/event-recorder.test.mjs scripts/benchmark/five-prompt-benchmark.test.mjs
```

A real model run uses the same schema with `kind: "five-prompt-model-run"`
(never `synthetic: true`), real public MCP events captured through the recorder
and `--run <run.json>`; `--baseline` checks helper identity first and then
compares fixture runs against the pinned fixture baseline or available model
entries against their captured baseline. An unavailable model baseline reports
`baseline-unavailable` with `matches: null` rather than inventing a comparison.

#### Paired Terra vs stronger-model full/compact comparison

`five-prompt-paired.mjs` pairs each model (Terra and a stronger comparison
model) across the five fixed briefs with the full-profile control and the
integrated compact profile. Prompt hashes, model identity, budgets, fresh
starting state and host are checked per model+brief+profile pair; mismatched
helper profile, catalog profile, helper binary SHA-256, host or server/model
version drift are flagged (`identity-mismatch`, `version-drift`,
`input-mismatch`) and never attributed to the profile. Build/connection
failures (`timeout`, `gateway-unavailable`, `app-unavailable`, ...) are
attributed separately from model failures. Per-task deltas cover completion,
invalid calls, retries, request/response/payload bytes, duration, spatial
defects, visual scores and per-brief check passes; token cost is explicitly
`unavailable` with a reason instead of being estimated. Standardized render
evidence references the matched `front`, `three-quarter` and `side-or-top`
hashes at 512px and is `partial`/`unavailable` when any view is missing.

- `five-prompt-paired-fixture.json` and `five-prompt-paired-sample-report.json`
  are deterministic synthetic fixtures (`synthetic: true`, `evidenceStatus:
  "synthetic-fixture"`) containing both improvements and regressions, one
  build/connection failure and missing telemetry; they are never Terra or
  stronger-model runs and claim no win.
- `five-prompt-paired-unavailable.json` and `five-prompt-paired-report.json`
  are the published redacted paired report. All four Terra/stronger-model arms
  are explicitly `status: "unavailable"` with `attemptedRealCalls: 0` and
  `evidenceStatus: "unavailable"` because no verified model sessions were
  configured. On 2026-12-20, both probes used the same release binary
  (SHA-256 prefix `9250051e`). The compact catalog had 21 tools and 65,799
  wire bytes (build `d481a18341690ae2`, fingerprint `fbd74137e733888e`).
  The full catalog had 13 tools and 409,977 wire bytes (build
  `3ef13f6f49d4665f`, fingerprint `4a0df70abaaeaa5e`).
- Reproducible paired commands:

```sh
node scripts/benchmark/five-prompt-paired.mjs --example \
  --out scripts/benchmark/five-prompt-paired-sample-report.json
node scripts/benchmark/five-prompt-paired.mjs --check-fixtures
node scripts/benchmark/five-prompt-paired.mjs \
  --paired scripts/benchmark/five-prompt-paired-unavailable.json \
  --out scripts/benchmark/five-prompt-paired-report.json
node scripts/benchmark/five-prompt-paired.mjs --probe <helper> \
  --label release-bundle-compact --catalog-profile compact \
  --helper-arg --profile --helper-arg compact \
  --expected-catalog-fingerprint fbd74137e733888e
npx vitest run scripts/benchmark/event-recorder.test.mjs \
  scripts/benchmark/five-prompt-benchmark.test.mjs \
  scripts/benchmark/five-prompt-paired.test.mjs
```

The paired report lists `improvements` and `regressions` only from comparable
pairs, discloses sample size (`repeatedSamplesPerCell: 1`, no repeated
samples), and records explicit missing-data paths. Real paired runs require
fresh configured Terra and stronger-model sessions with matched full/compact
helper binaries and hosts; record their events in the same schema instead of
substituting deterministic fixtures. Follow-up `lowpoly-modler-dtw.19` tracks
capturing those blocked real model runs after the helper is rebuilt from the
same checkout for both catalog profiles.

#### Kiosk review/correction loop fixture and report

`kiosk-review-loop.mjs` records the targeted loop’s deterministic fixture
evidence separately from model runs. It replays
`kiosk-review-loop-fixture.json` through the extended `event-recorder.mjs`
contract and writes `kiosk-review-loop-sample-report.json` with:

- `reportKind: "deterministic-fixture"`, `synthetic: true`,
  `evidenceStatus: "synthetic-fixture"`, `evidence` provenance, and
  `realModelCalls: {status:"not-run", attemptedRealCalls:0, claimedResult:null}`;
  `modelRuns` stays explicitly `unavailable` with no runs or claimed win.
- per-run call counts by tool, request/response/output bytes, coverage
  counts, check status counts, unique `missingChecks`/`missingImages`, user
  correction/intervention counts and the 51,200-character OpenCode-like host
  retention cap with the 4,096-byte review text limit.
- explicit claims (`visualVerification`, `paintRetention`,
  `animationPreservation`) that become `unverified` with reasons whenever
  coverage is partial or checks/images are missing; the incomplete-evidence
  fixture makes no supported visual, paint or animation claim.
- profile compatibility read from the checked-in public catalogs: full
  13-tool and compact 21-tool counts, compact-only wrapper list and parity
  flags.

```sh
node scripts/benchmark/kiosk-review-loop.mjs --example \
  --out scripts/benchmark/kiosk-review-loop-sample-report.json
node scripts/benchmark/kiosk-review-loop.mjs --check-fixtures
npx vitest run scripts/benchmark/event-recorder.test.mjs \
  scripts/benchmark/kiosk-review-loop.test.mjs
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml kiosk
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml review_model_incomplete_checks
```

The deterministic report is fixture evidence, not a model run; the packaged
stdio proof is the native `stdio.rs` kiosk tests. A real agent evaluation
belongs to `lowpoly-modler-2uz.11` and must be recorded separately from these
fixture reports.

#### Matched DeepSeek compact-build evaluation

`scripts/benchmark/deepseek-compact-build-brief.json` records the focused
matched multi-turn evaluation for the prior 20-tool and updated 21-tool compact
helpers on DeepSeek V4.1 Flash. `deepseek-compact-capture.mjs` launches fresh
blank app projects, captures real OpenCode session JSONL public MCP calls
(inputs, outputs, errors, timings, retries and usage), runs a scripted
correction turn, collects fixed-view render hashes, visibility, paint, clip
and procedural-detail evidence, scores randomized unlabeled render copies with
the deterministic blinded rubric and writes the validated report
`deepseek-compact-build-report.json`. The checked-in fixture/sample report is
always synthetic; the published live report lists sample size, model access and
missing telemetry explicitly and claims no win. See
[deepseek-compact-benchmark.md](./deepseek-compact-benchmark.md) for the brief,
recorded fields, live sample results and commands
(`node scripts/benchmark/deepseek-compact-build.mjs --check-fixtures`).

The navigation, graphics, scene and MCP paths above are from the locally
built ad-hoc-signed bundle. They are not a claim of a published or notarized
release.

### Animated stress benchmark

Run `node --import tsx scripts/benchmark/agent-stress.mjs` from the checkout.
The generated scene has 49 parts, 27,068 triangles, nine clips and two cameras.
It includes a crossing at frame 11, touching pads, separate solid islands and
a painted seam. Each inspection runs twice. The adapter measurements use an
in-process structured-clone channel and exclude native socket and WebView IPC.
The script checks revision and undo state after every pair of reads.

One local run produced these observations. Times vary with host and runtime.

| Query | First ms | Repeat ms | Response bytes |
| --- | ---: | ---: | ---: |
| summary | 2.06 | 0.25 | 536 |
| simplify-preview, environment | 108.03 | 57.79 | 4,178 |
| motion-analysis, fold-0 | 2.93 | 0.32 | 1,975 |

### Background simplification

Start a read-only worker with `inspect_scene({"query":{"kind":"simplify-job","action":"start","groupId":"environment"}})`.
Omit the scope for the whole project or use a single partId. Poll with
`{"kind":"simplify-job","action":"status","jobId":"simplify-1"}` using the
returned jobId. When ready, use action `result` and pass each nextOffset as
offset until null. The items use the same counts and skip reasons as
simplify-preview. Use action `cancel` to terminate a running worker. Jobs expire
after five minutes and are bound to the attachment, project and revision.
Start again after a change or failed worker. Apply with a revision-pinned
simplify-parts command after reviewing the rows.

### Recovery and review workflows

After a transport timeout or restart, request a fresh summary. A new connection
uses the normal attachment handshake. Explicit revocation ends the connection.
If a write loses its acknowledgement, check the returned project identity and
revision, then inspect the affected parts before deciding whether any edit is
still needed. Never replay a lost write automatically. The optional
`modler-mcp-diagnose --scene-status` probe requests a summary and prints a
path-free status and suggested next step.

For measured polygon savings, set `rankSavings: true` on the simplify-job start
request. The rows distinguish triangle savings from weld deltas and flag
animation, repeated topology and mapped paint. For conservative reduction,
start a job with `partId` and `targetRatio` (the fraction of triangles to
retain). Check the achieved count, `targetReached` and `candidateDigest`.
Submit a single-part `simplify-parts` command using the same ratio, digest
and `previewRevision` at the reviewed base revision. Unsupported meshes are
skipped, including open surfaces, disconnected shells, sharp transitions and
mapped paint. Edits with a skipped target fail atomically.

Use `motion-analysis` with `autoPairs: true`, `targetIds`, `clipId` and a
`frameRange` containing start, end and step. A step of 1 checks every integer
frame. Explicit pairs are tagged as intended. The automatic review expands
groups up to 128 parts and samples up to 256 frames. Narrow the scope when
coverage is partial. Bounds overlap ranks confirmed surface intersections.
It cannot establish penetration depth or containment. Use a finding's
`preview` with compact `render_preview` or its `sheet` with native
`render_scene`. Remove `isolateNodeIds` for surrounding context.
Animate → Geometry review → Scan pairs also offers frame jumps and sheets.
Select 2–16 parts for a scoped scan. A revision change invalidates the result.

`add-mesh` and `lathe-profile` support `replaceExisting: true` to retain a
keyed part's identity. Supply its current position. Profiles also accept
`copies`, `spacing`, `heightVariation` and `bandColors`. Use
`animate-oscillate` with `rotationWave: true` for a local-axis wave in degrees.
Use `update-clip` with `capturePoseId`, `poseName` and `poseFrame` to save a
rig pose. Inspect `shared-rig` for the current namespace's pose count and
first page of names and IDs. A `pose-preview` with `poseId`, `toPoseId`,
`frame` and `endFrame` returns key commands. Overlapping keys require explicit
`overwrite: true`.

In GIF Export, select a static saved camera and choose **Encode clip sheet**.
The grid uses project order, up to four columns and twelve clips. Short clips
hold their last pose. Effects can leave the camera gate. The sheet uses the
chosen sampling rate rounded to GIF centiseconds, caps cells at 256 pixels
wide and reduces them to fit a 256 MiB frame buffer. Encodes over 20,000,000
bytes report the actual size before any save. Review the preview before saving.

### Local archive tools

### Local procedural component handoff

The opt-in `apply_generated_component` tool accepts a short receipt. The model
does not send mesh data or generator source through MCP. Run the TypeScript
authoring script in your workspace with Node and `tsx`; for example:

```sh
mkdir -m 700 /private/tmp/modler-generated
MODLER_GENERATED_ARTIFACT_DIR=/private/tmp/modler-generated node --import tsx scripts/headless/validate-procedural.ts --publish
MODLER_GENERATED_ARTIFACT_DIR=/private/tmp/modler-generated node --import tsx scripts/headless/validate-procedural.ts --input model.json --publish
```

Configure the MCP helper and authoring process with the same
`MODLER_GENERATED_ARTIFACT_DIR` value. Use a directory owned by the current
user with owner-only permissions (`0700`). Keep it local to the machine; do not
put it in a project, shared folder or source control. The helper advertises the
tool only when staging is configured. Receipts expire after 30
minutes. Receipt reads reject expired files by both receipt expiry and verified
file modification time; the publisher cleanup routine removes only expired,
owner-owned files when the local workflow invokes it.

Use this setup in Codex or OpenCode by adding the environment variable to the
Lowpoly Modler MCP server entry and exporting it in the shell that runs the
authoring script. The desktop helper must run as the same user. The example
prints only its receipt and bounded counts, never artifact bytes or local paths.

Start with a fresh `inspect_scene` summary, then compile and publish the package.
Use the summary's opaque generation string and revision, and copy four fields
from the publisher's nested `receipt`. This example assembles the tool arguments
from the two results in JavaScript.

```js
const { artifactId, digest, compressedBytes, expiresAt } = publication.receipt
const request = {
  mode: "preflight", operation: "create",
  generation: summary.generation, baseRevision: summary.revision,
  artifactId, digest, compressedBytes, expiresAt
}
```

Here `compressedBytes` is the integer size. The helper reads the data locally.
Pass `request` to `apply_generated_component`. Review the bounded diagnostics. Submit one explicit
`mode: "apply"` request at the same generation and revision, then inspect the
new root and its descendants with scoped `inspect_scene` queries. Use a
distinct instance key for another copy. Regeneration requires the explicit
managed root id and remains subject to the desktop regeneration capability.

To revise a managed instance, compile again with the same model and instance
keys. Call `apply_generated_component` once with `mode: "preflight"`,
`operation: "regenerate"` and the inspected `targetRootId`; review any field
conflicts, then send one explicit apply with the same pins. Unchanged fields
can retain manual edits. A field changed differently by both the artist and
the generator blocks the full update; resolve it with an ordinary edit, inspect
again and preview a fresh revision.

Rollback is one normal editor Undo after a successful apply; the generated
marker and geometry return together. Redo reapplies the same history entry. If
the apply acknowledgement is lost, treat it as unknown: refresh the summary
and inspect the stable root id and fingerprint before choosing an action. Do
not replay an old receipt or stale revision. If a generated component should
become ordinary geometry, use the editor's regular duplicate/edit workflow;
importing or duplicating the managed hierarchy clears its ownership identity.

The offline comparison commands are:

```sh
node scripts/benchmark/procedural-offline.mjs /tmp/modler-procedural-payloads
node --import tsx scripts/benchmark/procedural-editor-iterations.mjs /tmp/modler-procedural-editor.json
```

The second command runs local `EditorSession` transactions, not Codex/OpenCode
desktop hosts. Provider tokens, matched rendered previews, UI stalls, memory,
and helper identities remain unavailable until captured from configured hosts.

If an apply reply is lost, treat the result as unknown. Refresh the summary,
inspect the stable root id and fingerprint, and decide manually whether a new
action is needed. Never resend the old receipt. An expired or stale receipt
requires recompilation with fresh pins. Ordinary MCP tools and the manual
component picker remain available when local staging is not configured.

Run from the repository root with Node and the installed project dependencies.

```sh
node --import tsx scripts/headless/session.mjs --headless --out /tmp/modler-review --input source.lowpoly
node --import tsx scripts/headless/compare.mjs source.lowpoly candidate.lowpoly 1 0.98
```

The session reads one JSON object per line. Start with
`{"method":"inspect_scene","query":{"kind":"summary"}}`. Use `apply_edits`
with batch fields at the top level and `save_project` with only `baseRevision`
to publish a native archive under a private run directory. Omit the input
for a blank scene. Desktop workers, rendering and GPU export require Modler.

The comparison reads both archives without writing them. The optional
arguments are integer frame stride and minimum silhouette intersection over
union. It uses 96 × 96 CPU masks in the source's saved views and reports
triangle changes, binding changes, clip coverage, worst frames and new sampled
surface crossings. Geometry outside the saved views and subpixel changes may
be invisible. Empty masks and incomplete scans cannot pass verification.
