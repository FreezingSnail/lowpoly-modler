# Local glTF and GLB import

Supported `normalTexture` bindings are retained on import as page
relief layers; see the [normal maps guide](normal-maps.md) for source
kinds, limits and what imports flat with a warning.

`src/import/gltfImport.ts` is the browser file-intake boundary for editable
static glTF import. It intentionally has no React, editor-session, viewport, or
document dependency. A failed import returns validation errors instead of
touching the open project.

```ts
const prepared = await prepareGltfImport(files)
if (!prepared.ok) {
  // Show prepared.errors before changing editor state.
  return
}

const loaded = await loadPreparedGltfImport(prepared.preparation)
if (!loaded.ok) {
  // Show loaded.errors; the project and undo history are untouched.
  return
}

try {
  applyImport(loaded.scene, loaded.metadata)
} finally {
  loaded.dispose()
}
```

`importGltfFiles(files)` is the combined validate-and-load convenience call.
`prepareGltfImport` is useful when the UI wants to validate a selection before
the user confirms.

## Document conversion

`src/import/gltfScene.ts` turns a loaded scene into editable document data.
It is still independent of React and the editor session; a failed conversion
returns issues and leaves the open project untouched.

```ts
const loaded = await importGltfFiles(files)
if (!loaded.ok) return

const importId = freshImportId()
const converted = convertGltfScene(loaded, { idPrefix: importId })
if (!converted.ok) {
  // Show converted.errors; the project and undo history are unchanged.
  return
}

const materials = await importGltfMaterials(converted.scene, {
  idPrefix: importId,
})
if (!materials.ok) {
  // Show materials.errors; nothing has been applied yet.
  return
}

// Apply converted.scene.groups, materials.parts, and materials.textures in one
// session edit, then report materials.warnings and materials.stats.
loaded.dispose()
```

- `importGltfMaterials` converts source base-colour factors to sRGB solid
  faces and maps base-colour images into imported texture records. Images keep
  their original dimensions, upper-left per-corner UVs, and clamp sampling.
  Non-identity source tints are retained as separate linear `mapTint`
  factors (M3) — image bytes stay pristine and shared across tints.
- Images are reused within one import by source image; tints ride the
  named-material record or the face, never the pixels. Generated texture
  ids use the same fresh `idPrefix`, so separate imports are independent.
- Explicit `alphaMode` (`OPAQUE`/`MASK`/`BLEND`) and MASK `alphaCutoff`
  are preserved (M4): named materials carry them on the record,
  anonymous materials on their faces. Invalid mode/cutoff values warn
  and degrade to unspecified/default (0.5 for MASK); cutoffs on
  non-MASK materials warn and are ignored. Unspecified sources keep
  the legacy alpha behaviour exactly.
- The result reports material simplifications, including image
  primitives that have no UV attribute.

- `idPrefix` must be fresh for each import. Every group, part, vertex, face,
  and material descriptor id derives from it, so a reused glTF mesh still
  becomes an independently editable part.
- `scene.rootGroupId` names the single import root. Nested node transforms
  keep their position, quaternion, and signed scale, so rest placement,
  orientation, metre scale, and bounds match the loaded scene.
- Each triangle becomes one document face. Indexed primitives keep their index
  topology. Non-indexed triangle soup is welded only along an edge used by
  exactly two triangles in that primitive; ambiguous or boundary edges stay
  separate. UVs are carried per corner in upper-left image coordinates.
- A mesh with several material primitives becomes one part. Its faces retain
  the source primitive boundary, source material index, source image metadata,
  and loaded material/texture references in `appearances` for the material
  importer.
- Degenerate triangles are discarded and reported. Unsupported geometry such
  as skins, morph targets, lines, points, or sprites produces an error result.
  Omitted animation clips and extra scenes are reported as warnings.

## Painting imported images

Imported materials keep their source image dimensions and upper-left per-corner
UVs in a texture record marked `kind: "imported"`. Paint uses that UV loop, not
the editor's 32 x 32 atlas slot:

- A 3D brush samples the hit face's image UV and writes the source pixels
  directly. The brush footprint is clipped to the hit face's UV polygon, and
  interpolation never continues into another face or disconnected UV island.
  An eraser restores the hit face's `baseColor`.
- The 2D texture canvas switches to the selected face's image, keeps the
  canvas backing store at the source resolution, and fits large images into the
  panel. It hides the atlas slot outline and draws the face UV loops instead. A
  2D brush edits image pixels directly at the pointer position.
- Fill Face and the Line/Rectangle tools use the face UV polygon as their mask
  for imported images.
- Overlapping UVs intentionally share the same image bytes. Painting a shared
  texel updates every surface that covers it, and the canvas hint says so.
- **Make paintable** in the Paint toolbar allocates a project-atlas region for
  the selected solid faces through the regular allocator. Faces already using
  an imported image keep their UVs and pixels.
- Pulling an imported-mapped cap keeps the cap texture and UVs. The new side
  faces are allocated on the project atlas, and other atlas paint is preserved.
- If an atlas-specific action cannot safely edit an imported mapping, it
  returns an actionable result and leaves every pixel unchanged.

## Selection contract

- Select exactly one `.glb` or `.gltf` model.
- Companion files may be `.bin`, `.png`, `.jpg`, or `.jpeg`.
- File names are matched exactly first. A unique basename is accepted when the
  browser only exposes `File.name`; duplicate or ambiguous names fail before
  loading.
- Missing companions are listed by the glTF URI/name in the error result.
- External URLs, `blob:` URLs, absolute paths, drive-letter paths, backslashes,
  query/fragment strings, and `..` traversal are rejected before loading.
- Embedded `data:` resources and GLB buffer views are accepted and validated.

## No network access

The main file is parsed from the local `File` bytes. Every external buffer or
image is replaced with a local Blob URL through a Three.js `LoadingManager` URL
modifier. Any unexpected loader URL resolves to an empty `data:` URL, never the
network. Model loading therefore makes no HTTP request.

## Limits

Defaults are exported as `DEFAULT_GLTF_IMPORT_LIMITS` and can be narrowed or
raised through `GltfImportOptions.limits`. They are chosen against the 73
ComfyRV glTF fixtures referenced by the design spec. The largest observed
fixture values were a 22.2 MB BIN file, 821k vertices, 317k triangles, 334
nodes, 317 meshes, 47 materials, 6 images, and a 2048 px image.

| Limit | Default |
| --- | --- |
| One selected file | 64 MiB |
| Whole selection | 128 MiB |
| One glTF buffer | 64 MiB |
| Nodes | 2,000 |
| Meshes | 2,000 |
| Materials | 512 |
| Images | 64 |
| Vertices | 1,000,000 |
| Triangles | 500,000 |
| Image side | 4,096 px |
| Image pixels | 16,777,216 |
| Decoded image bytes | 128 MiB |

PNG and JPEG dimensions are read from their headers before decode. Buffer
byte lengths are checked against the declared glTF lengths. Geometry counts are
read from the accessors before GLTFLoader runs.

## Errors, warnings, and disposal

Errors are actionable and carry a stable `code`, a message naming the file or
JSON path, and an optional resource name. Warnings cover features that load but
are simplified or omitted, such as animation clips, extra scenes, unlit
materials, PBR maps, cameras, and lights.

The first pass rejects geometry that cannot be represented faithfully: skins,
morph targets, non-triangle primitive modes, blended/cutout materials,
GPU-instanced meshes, and compressed geometry/textures (Draco, meshopt, KTX2,
WebP, AVIF). It warns when animation clips are omitted and the rest pose is
used.

`GltfImportPreparation.dispose()` releases Blob URLs if a prepared selection is
abandoned. A successful `LoadedGltfImport.dispose()` releases all reachable
geometries, materials, textures, and local resource URLs. Disposal is
idempotent.

## Saved archive

Imported images and faces are ordinary `.lowpoly` data. The manifest reader
contract, including texture kinds, in-package PNG paths, hierarchy, transforms,
and upper-left UVs, is documented in [project-archive.md](project-archive.md).

## Compatibility fixtures

`src/import/fixtures/self-contained.glb` is a small project-owned GLB with an
embedded PNG. It is committed for automated regression coverage through
`src/import/fixtures.test.ts`, which imports the hierarchy and texture, then
round-trips the result through an encoded `.lowpoly` archive without the source
GLB.

The larger ComfyRV `camp-chair`, `roadliner`, and `daytripper` assets remain
local compatibility fixtures outside this repository. They are useful for
manual laptop-viewport checks of the nested hierarchy, 1024 × 512 paint image,
multiple source images, and material primitives. Do not make automated tests
depend on those external paths.
