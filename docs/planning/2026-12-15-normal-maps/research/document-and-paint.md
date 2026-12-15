# Where surface data lives

Architecture review • 15 December 2026 • Beads `lowpoly-modler-7t3`

## Current path

[Mapped faces](../../../../src/editor/document.ts#L542) refer to a texture ID and slot and have one UV pair per corner. [TextureRecord](../../../../src/editor/document.ts#L862) contains an owner, dimensions, immutable top-down RGBA bytes, optional source metadata and layout. Other parts can share the same page. [Appearance resolution](../../../../src/editor/document.ts#L292) gives mapped paint priority over a named material color. [Materials](../../../../src/editor/document.ts#L70) include scalar metallic and roughness values. Neither of those defines a change in surface direction.

```mermaid
flowchart LR
  A[Paint controls] --> B[Active texture page]
  F[Mapped faces on multiple parts] -->|ID, slot, UVs| B
  B --> C[Immutable document edit]
  C --> D[EditorSession history]
  D --> E[Viewport]
  D --> G[Project manifest and PNGs]
  G --> H[Archive decoder and document validation]
  H --> D
```

A page-level layer would reuse existing navigation and UVs. Changing it could affect several parts. A per-material assignment would allow two uses of the same paint to have different relief, but needs binding rules for anonymous faces and shared pages. A per-face second UV set would require broader editing and exchange support. These are alternatives pending requirements.

## Persistence and compatibility

- [Manifest version and texture metadata](../../../../src/storage/projectManifest.ts#L112) currently support formats 1 through 25. [Serialization](../../../../src/storage/projectManifest.ts#L1890) chooses the version by features present. [The archive](../../../../src/storage/projectArchive.ts#L65) stores JSON and separate color PNGs. [Decoding](../../../../src/storage/projectArchive.ts#L272) rejects unexpected entries. [The worker](../../../../src/storage/projectArchive.worker.ts#L104) explicitly transfers color buffers.
- The confirmed default is **no assignment**. Opening a file or page without a map must produce no warning, synthesized pixels, dirty state or required conversion. Include partially mapped projects in that check. A declared image with damaged or missing data is a separate recovery decision.
- If extending the manifest, audit the explicit reader version lists, [layout emission](../../../../src/storage/projectManifest.ts#L1971), [material emission](../../../../src/storage/projectManifest.ts#L2012) and [camera emission](../../../../src/storage/projectManifest.ts#L2039). The writer currently gates layout on exactly 11 and enumerates materials and cameras only up to 23. A higher version can omit existing fields unless these gates are addressed. Verify combined features through actual encode/decode and preserve no-map behavior.
- A separate PNG needs a canonical path, bounds before allocation, channel and dimension validation, archive entry accounting, worker transfer and snapshot coverage. A generated layer needs a reproducible source and settings or a stored result. Compare file size, determinism, repaint cost and undo storage.

## Editing risks

| Operation | Evidence and design implication |
|---|---|
| Choosing and changing a page | [TextureCanvas](../../../../src/ui/TextureCanvas.tsx#L218) exposes the active page. [Shared references](../../../../src/paint/asepriteLink.ts#L90) let the UI disclose all affected parts. Recheck the project generation, page identity and locks after asynchronous loads. |
| Paint and undo | [Stroke edits](../../../../src/paint/stroke.ts#L126) replace a pixel buffer, [session publication](../../../../src/editor/session.ts#L230) records one change. Independent normals should survive recoloring. A generated layer needs an explicit refresh policy. A dark serial number may represent flat paint. |
| Duplication and mirroring | [Owned textures](../../../../src/editor/copyPart.ts#L489) and [atlas slots](../../../../src/editor/copyPart.ts#L714) use distinct paths. Preserve the copied source, orientation and edit independence. Exercise a mirror twice and test the original remains unchanged. |
| Resize, pack and UV transforms | [Slot copying](../../../../src/paint/resizeTexture.ts#L160), [region packing and gutters](../../../../src/paint/packTextureSheet.ts#L769) and [UV edits](../../../../src/paint/sheetOps.ts#L590) can move islands or rebuild entire sheets. Test mixed mapped and plain regions. Adjacent islands must not contribute to each other's gradients. |
| Welding or changing topology | [Weld baking](../../../../src/paint/weldSurfaceBake.ts#L710) changes the surface parameterization. A tangent-space map may need reprojection. Choose preservation, rebaking or an explicit preflight explanation for unsupported cases. Silent loss would be hard to detect. |
| External painting | [Linked editing](../../../../src/paint/asepriteCoordinator.ts#L228) compares paint pixels against a baseline. Specify whether external color updates influence generated height and whether separate channel editing is in scope. |

## Questions for the design

Which authoring source ships first? Is a map tied to the texture page, a material binding or a selected region? Can users paint color without changing relief? How should disabled maps, shared pages, missing declared images and unsupported remaps behave?
