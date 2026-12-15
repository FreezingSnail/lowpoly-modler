# Native geometry-to-normal baking

Lowpoly Modler should let a user or MCP client transfer shallow mesh detail onto a receiving surface, inspect the result under moving light, and remove the source detail in one undoable edit. The entire workflow runs in Modler. The desktop build, automated checks, and acceptance workflow have no Blender dependency.

## User workflow

1. Choose the detail parts and the receiving faces or parts. For the frigate, start with the deck and ventral microdetail and the packed fine service hardware. Use the corresponding faces of `arcing-hull` and any nearby painted armor that actually receives detail. The inspected source has 905 parts and 49,527 faces. The 27 packed scatter parts contain 25,638 faces and form the initial candidate set.
2. Preview the bake. Show the affected paint pages, coverage by source, projection misses and conflicts, estimated texture memory, and the projected geometry counts. Show before and after from a fixed camera under two light directions. The after view can hide only the parts proposed for removal.
3. Commit either the maps alone or the maps and an explicit selection of eligible source parts. Preserve the hull silhouette, larger fittings, paint, and markings. Undo restores the previous maps and the deleted parts together. Save and reopen through the native project format and export normals through the existing GLB exporter.

## Projection and texture ownership

- Build a deterministic projection worker over the committed rest geometry. Use the editor's triangulation, world transforms, corner normals, and UV convention. Rasterize the receiver UV triangles, query the selected source triangles through a spatial index within an explicit projection distance, and express the accepted hits in the receiver's tangent frame. Supersample shallow bevels and transitions, extend island edge texels within gutters, and use neutral normals outside the mapped area. Support rotated receivers, nonuniform and mirrored transforms, and mirrored UV islands. Use the viewport and GLB shader response as the convention test.
- Start with lit, UV-mapped receivers and their existing page resolution. Reuse the page when its affected texels belong to the chosen receivers. If a page is shared with other faces, copy the color page and remap the selected bindings only when that preserves their paint and isolates the bake. Distinguish equivalent overlap from incompatible overlap by checking the surface samples and resulting normals at shared texels. Reject unresolved conflicts in the first slice. Add isolated, padded UV islands for incompatible receivers, with color reprojection and texel density checks, before frigate acceptance. Reuse Modler's sheet packing where applicable.
- Treat an existing normal layer as owned data. Initially require choosing a clear page or explicitly replacing the layer on an isolated page, with the replacement shown in preview. Preserve the color and material bindings. Reuse the existing normal PNG layer, validation, strength and enabled controls, archive encoding, and GLB tangent export. Keep physical roughness independent of the baked relief.
- Track receiver coverage and source coverage independently. For a packed part, examine each meaningful connected component. Report missing, out-of-range, ambiguous, or sub-texel projection and flag components that contribute visible silhouette or substantial height. If the worker cannot establish eligibility, retain that part. Honor locked, hidden, keyed, linked, and protected geometry. Require the caller to name each part to remove and reject the transaction if any requested part is ineligible. A partial bake can still be committed with the source retained.

## Desktop and MCP contract

Use one Modler-owned worker and one commit path for both desktop and MCP. The proposed MCP tool is `bake_surface_normals`, with four actions.

| Action | Contract |
| --- | --- |
| `start` | Accept `baseRevision`, a bounded source part selection, a bounded receiver face or part selection, projection distance, and normal strength. Pin the committed document and its generation. Return an opaque job ID and start a cancellable preview. |
| `status` | Report progress, a typed error, or ready status with bounded coverage and eligibility summaries, exact totals, and a candidate ID. Keep raster buffers and candidate documents in the editor. |
| `cancel` | Release the job and its candidate. A cancel before commit leaves the project untouched. |
| `commit` | Accept the ready candidate ID, `baseRevision`, and an explicit optional `removePartIds`. Recheck generation, revision, candidates, and editor write guards. Publish one normal edit transaction, including any UV and texture changes and source removals. Repeating a completed commit returns its outcome without applying it again. |

Extend the native capture path so `render_scene` can render a ready candidate with an optional eligible removal set. Keep the same camera and light configuration for comparison, and add a light override for this comparison if the capture path needs one. A scene edit or project replacement invalidates the old candidate. Worker failure, cancellation, invalid input, or size limits preserve the pre-operation project and history. Bound source triangles, output texels, work, and job lifetime before allocating. Set production bounds using measurements on the frigate and report rejections and observed costs. Allow independent upper and lower hull runs if one job exceeds a bound.

The desktop command should expose the same receiver and source selections, reports, lighting comparison, and commit choices. Generate MCP schemas and reference entries from the same request definitions. Verify the packaged desktop worker, active editor capabilities, and MCP reference catalog together. After this workflow ships, a separate MCP native-picker action can delegate assignment of a user-chosen PNG to the existing Paint command for externally authored textures.

## Delivery and acceptance

| Increment | Acceptance |
| --- | --- |
| Native projection on an isolated mapped page | A known bevel bakes to tangent-space normals. Two opposite light directions swap its highlights. Mirrored and rotated fixtures verify the basis. A save/reopen and GLB export preserve the response and the base color. |
| Preview and commit through desktop and MCP | Compare fixed-camera renders for a ready candidate, commit its maps, verify `relief-pages`, and undo. Exercise cancellation, stale scene or generation, retry after lost response, and packaged worker startup. |
| Shared pages and scatter replacement | Preserve existing paint on shared and overlapping UV layouts. Prove independent receivers can use separate padded islands. A low-profile fixture can be removed in the same commit as its maps. Unsupported, detached, and silhouette-forming details are reported and retained. |
| Frigate acceptance | Run entirely against the Modler scene through MCP. Inspect dorsal and ventral results from grazing and overhead views, then record actual parts, faces and export triangles removed, maps and texture bytes added, skipped geometry, and timings. Verify source measurements, one-step undo, native reopen, and normal textures and tangents in the GLB. Determine the reduction from eligible geometry and visual comparison. |

## Existing implementation to reuse

- `prepareWeldPartsCandidate` and `startWeldPartsAction` establish a worker-backed candidate and guarded editor commit pattern. [Weld action](../../src/editor/weldPartsAction.ts)
- UV overlap analysis and the sheet packer provide existing receiver diagnostics and bounded packing. [UV analysis](../../src/paint/uvLayoutAnalysis.ts) · [Sheet packing](../../src/paint/packTextureSheet.ts)
- The normal layer already validates PNGs and is supported by the viewport and export. [Normal map operations](../../src/paint/normalMap.ts) · [GLB normal and tangent handling](../../src/export/exportNormals.ts) · [Normal map workflow](../normal-maps.md)
- The TypeScript dispatcher and Rust MCP catalog need to publish the same capability. [Live editor API](../../src/scripting/liveEditorApi.ts) · [MCP catalog](../../src-tauri/crates/modler-mcp/src/lib.rs)
