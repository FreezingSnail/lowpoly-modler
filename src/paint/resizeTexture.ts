/**
 * Safe project-wide texture resize for the shared paint atlas.
 *
 * The project stores one page size, but existing shared atlas pages keep the
 * pixel grid they were authored with. Resizing rebuilds every shared atlas
 * page at the target size, copying each allocated 32 x 32 slot byte-for-byte
 * and translating its face UVs by the slot delta. Faces therefore keep their
 * painted texels and their association with the same document face.
 *
 * Legacy per-part pages and imported images are never rewritten; they keep
 * their own dimensions and pixels. The resize refuses before mutating anything
 * when a shared atlas page cannot be reflowed safely.
 */

import {
  authoredFaceFlags,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  PAINT_SLOT_SIZE,
  carriedFaceFields,
  projectAtlasPageIndex,
  projectAtlasPages,
  projectAtlasTextureId,
  paintSlotLocation,
} from './allocateUv'
import {
  isSupportedTextureSize,
  paintPageCapacity,
  paintPageGrid,
  projectTextureSize,
  TEXTURE_SIZE_PRESETS,
  type PaintPageGrid,
} from './textureSize'
import {
  copyReliefRect,
  createNeutralReliefField,
  decodeReliefField,
  encodeReliefField,
  reliefMetaOf,
  reliefSignature,
  type ReliefField,
  type ReliefMeta,
} from './reliefTransform'

/** Tolerance for UV corners that sit exactly on a slot edge. */
const SLOT_BOUNDS_EPSILON = 1e-6

interface AtlasFaceEntry {
  partId: string
  face: MappedFace
  pageIndex: number
  localSlot: number
  sourceLocation: ReturnType<typeof paintSlotLocation>
  source: TextureRecord
}

function supportedSizeList(): string {
  return TEXTURE_SIZE_PRESETS.map(
    (preset) => `${preset.width} x ${preset.height}`,
  ).join(', ')
}

function requireTargetSize(width: number, height: number): void {
  if (!isSupportedTextureSize(width, height)) {
    throw new Error(
      `Cannot resize the project texture to ${width} x ${height}. Supported sizes: ${supportedSizeList()}.`,
    )
  }
}

function requireAtlasGrid(texture: TextureRecord): PaintPageGrid {
  const grid = paintPageGrid(texture.width, texture.height)
  if (grid.capacity <= 0) {
    throw new Error(
      `Cannot resize the project texture: atlas page "${texture.id}" has unsupported dimensions ${texture.width} x ${texture.height}.`,
    )
  }

  const expectedBytes = texture.width * texture.height * 4
  if (texture.pixels.length !== expectedBytes) {
    throw new Error(
      `Cannot resize the project texture: atlas page "${texture.id}" stores ${texture.pixels.length} bytes but ${expectedBytes} are required for ${texture.width} x ${texture.height}.`,
    )
  }

  return grid
}

function collectAtlasFaces(
  document: ProjectDocument,
  pages: readonly TextureRecord[],
  pageIndexById: ReadonlyMap<string, number>,
): AtlasFaceEntry[] {
  const entries: AtlasFaceEntry[] = []

  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId === null || face.slot === null || face.uvs === null) {
        continue
      }
      const pageIndex = pageIndexById.get(face.textureId)
      if (pageIndex === undefined) {
        continue
      }

      const source = pages.find((page) => page.id === face.textureId)
      if (source === undefined) {
        throw new Error(
          `Cannot resize the project texture: face "${face.id}" references missing atlas page "${face.textureId}".`,
        )
      }

      const sourceLocation = paintSlotLocation(
        face.slot,
        source.width,
        source.height,
      )
      if (sourceLocation.pageIndex !== pageIndex) {
        throw new Error(
          `Cannot resize the project texture: face "${face.id}" slot ${face.slot} does not belong to atlas page "${source.id}".`,
        )
      }

      const left = sourceLocation.x
      const top = sourceLocation.y
      const right = left + PAINT_SLOT_SIZE
      const bottom = top + PAINT_SLOT_SIZE
      for (const uv of face.uvs) {
        const x = uv.u * source.width
        const y = uv.v * source.height
        if (
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          x < left - SLOT_BOUNDS_EPSILON ||
          x > right + SLOT_BOUNDS_EPSILON ||
          y < top - SLOT_BOUNDS_EPSILON ||
          y > bottom + SLOT_BOUNDS_EPSILON
        ) {
          throw new Error(
            `Cannot resize the project texture: face "${face.id}" UVs leave its 32 x 32 slot on atlas page "${source.id}". Its paint cannot be preserved automatically.`,
          )
        }
      }

      entries.push({
        partId: part.id,
        face,
        pageIndex,
        localSlot: sourceLocation.localSlot,
        sourceLocation,
        source,
      })
    }
  }

  entries.sort(
    (left, right) =>
      left.pageIndex - right.pageIndex ||
      left.localSlot - right.localSlot ||
      left.face.id.localeCompare(right.face.id),
  )

  return entries
}

function copySlot(
  source: TextureRecord,
  sourceLocation: ReturnType<typeof paintSlotLocation>,
  destination: TextureRecord,
  destinationLocation: ReturnType<typeof paintSlotLocation>,
): void {
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const sourceStart =
      ((sourceLocation.y + row) * source.width + sourceLocation.x) * 4
    const destinationStart =
      ((destinationLocation.y + row) * destination.width +
        destinationLocation.x) *
      4
    destination.pixels.set(
      source.pixels.subarray(
        sourceStart,
        sourceStart + PAINT_SLOT_SIZE * 4,
      ),
      destinationStart,
    )
  }
}

function translateSlotUvs(
  face: MappedFace,
  source: TextureRecord,
  sourceLocation: ReturnType<typeof paintSlotLocation>,
  destination: TextureRecord,
  destinationLocation: ReturnType<typeof paintSlotLocation>,
): MappedFace['uvs'] {
  const deltaX = destinationLocation.x - sourceLocation.x
  const deltaY = destinationLocation.y - sourceLocation.y

  return face.uvs.map((uv) => ({
    u: (uv.u * source.width + deltaX) / destination.width,
    v: (uv.v * source.height + deltaY) / destination.height,
  }))
}

interface ResizedAtlas {
  textures: TextureRecord[]
  replacements: Map<string, Face>
}

function rebuildAtlas(
  document: ProjectDocument,
  pages: readonly TextureRecord[],
  entries: readonly AtlasFaceEntry[],
  width: number,
  height: number,
): ResizedAtlas {
  const capacity = paintPageCapacity(width, height)
  if (capacity <= 0) {
    throw new Error(
      `Cannot resize the project texture to ${width} x ${height}: the page has no paint slots.`,
    )
  }

  const pageCount = Math.ceil(entries.length / capacity)
  const ownerPartId = entries[0].partId
  const takenIds = new Set(
    document.textures
      .filter((texture) => !pages.some((page) => page.id === texture.id))
      .map((texture) => texture.id),
  )

  const replacements = new Map<string, Face>()
  const newPages: TextureRecord[] = []

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const id = projectAtlasTextureId(pageIndex)
    if (takenIds.has(id)) {
      throw new Error(
        `Cannot resize the project texture: texture id "${id}" is already used by another image.`,
      )
    }
    takenIds.add(id)
    newPages.push({
      id,
      ownerPartId,
      width,
      height,
      pixels: new Uint8Array(width * height * 4),
    })
  }

  // 7t3.5 relief fields, one per new page: created neutral and filled
  // 1:1 from each entry's source slot (never edge-smeared). A page's
  // signature is the single non-null signature among its entries —
  // `resizeProjectTexture` preflights conflicts before this runs.
  const sourceFields = new Map<string, ReliefField>()
  const reliefFields: Array<{ field: ReliefField; meta: ReliefMeta } | undefined> =
    newPages.map(() => undefined)
  entries.forEach((entry, index) => {
    const pageIndex = Math.floor(index / capacity)
    const localSlot = index % capacity
    const destination = newPages[pageIndex]
    const destinationLocation = paintSlotLocation(
      pageIndex * capacity + localSlot,
      width,
      height,
    )

    copySlot(
      entry.source,
      entry.sourceLocation,
      destination,
      destinationLocation,
    )

    const sourceLayer = entry.source.normalMap
    if (sourceLayer !== undefined) {
      let carried = reliefFields[pageIndex]
      if (carried === undefined) {
        carried = {
          field: createNeutralReliefField(sourceLayer.kind, width, height),
          meta: reliefMetaOf(sourceLayer),
        }
        reliefFields[pageIndex] = carried
      }
      let sourceField = sourceFields.get(entry.source.id)
      if (sourceField === undefined) {
        sourceField = decodeReliefField(sourceLayer, {
          width: entry.source.width,
          height: entry.source.height,
        })
        sourceFields.set(entry.source.id, sourceField)
      }
      copyReliefRect(
        sourceField,
        entry.sourceLocation.x,
        entry.sourceLocation.y,
        carried.field,
        destinationLocation.x,
        destinationLocation.y,
        PAINT_SLOT_SIZE,
        PAINT_SLOT_SIZE,
      )
    }

    replacements.set(entry.face.id, {
      id: entry.face.id,
      vertexIds: [...entry.face.vertexIds],
      baseColor: entry.face.baseColor,
      ...authoredFaceFlags(entry.face),
      ...carriedFaceFields(entry.face),
      textureId: destination.id,
      slot: pageIndex * capacity + localSlot,
      uvs: translateSlotUvs(
        entry.face,
        entry.source,
        entry.sourceLocation,
        destination,
        destinationLocation,
      ),
    })
  })

  reliefFields.forEach((carried, pageIndex) => {
    if (carried !== undefined) {
      newPages[pageIndex] = {
        ...newPages[pageIndex]!,
        normalMap: encodeReliefField(carried.field, carried.meta),
      }
    }
  })

  return { textures: newPages, replacements }
}

/**
 * Resize the project-level shared atlas size.
 *
 * A project with no shared atlas pages only records the new size for future
 * allocations. A project with existing atlas pages is reflowed slot-by-slot so
 * every painted texel and face mapping survives. Unsupported sizes, malformed
 * pages and UVs that leave their slot are rejected before any state changes.
 */
export function resizeProjectTexture(
  document: ProjectDocument,
  width: number,
  height: number,
): ProjectDocument {
  requireTargetSize(width, height)

  const pages = projectAtlasPages(document)
  if (pages.length === 0) {
    const current = document.textureSize
    if (
      current !== undefined &&
      current.width === width &&
      current.height === height
    ) {
      return document
    }
    return { ...document, textureSize: { width, height } }
  }

  const currentSize = projectTextureSize(document)
  if (
    currentSize.width === width &&
    currentSize.height === height &&
    pages.every((page) => page.width === width && page.height === height)
  ) {
    return document
  }

  // 7t3.5: atlas reflow carries relief slot-by-slot into neutral
  // fields at the new size (see `rebuildAtlas`). Nothing is rebuilt
  // here; signature conflicts between source pages that would merge
  // onto one new page are preflighted after entry collection below.

  for (const page of pages) {
    requireAtlasGrid(page)
  }

  const pageIndexById = new Map(
    pages.map((page) => [page.id, projectAtlasPageIndex(page)!]),
  )
  const entries = collectAtlasFaces(document, pages, pageIndexById)
  if (entries.length === 0) {
    throw new Error(
      `Cannot resize the project texture: the shared atlas has pages but no mapped faces to preserve. Create a new project at ${width} x ${height} instead.`,
    )
  }

  const mappedPages = new Set(entries.map((entry) => entry.source.id))
  const unmappedPage = pages.find((page) => !mappedPages.has(page.id))
  if (unmappedPage !== undefined) {
    throw new Error(
      `Cannot resize the project texture: atlas page "${unmappedPage.id}" has no mapped faces, so its pixels cannot be preserved automatically.`,
    )
  }

  // Preflight relief conflicts before rebuilding anything: entries are
  // reflowed onto new pages in order, so two source pages with
  // different normal-map signatures (kind/strength/enabled) landing on
  // the same new page cannot be represented by one layer. Entries from
  // a plain page landing beside a relief page are fine — their slots
  // stay neutral in the carried layer.
  const capacity = paintPageCapacity(width, height)
  const signaturesByPage = new Map<number, Set<string>>()
  entries.forEach((entry, index) => {
    const signature = reliefSignature(entry.source.normalMap)
    if (signature === null) return
    const pageIndex = Math.floor(index / capacity)
    const signatures = signaturesByPage.get(pageIndex) ?? new Set<string>()
    signatures.add(signature)
    signaturesByPage.set(pageIndex, signatures)
  })
  for (const [pageIndex, signatures] of signaturesByPage) {
    if (signatures.size > 1) {
      const sources = [...new Set(
        entries
          .filter((_, index) => Math.floor(index / capacity) === pageIndex)
          .map((entry) => entry.source.id),
      )].join(', ')
      throw new Error(
        `Cannot resize the project texture: conflicting normal map layers (${[...signatures].join(' vs ')}) from atlas pages ${sources} would merge onto one ${width} x ${height} page. Unify their kind, strength and enabled state, or remove the normal maps, before resizing; the original project is intact.`,
      )
    }
  }
  // Decode every carried layer now so corrupt relief rejects before
  // any page is rebuilt.
  for (const page of pages) {
    if (page.normalMap !== undefined) {
      decodeReliefField(page.normalMap, { width: page.width, height: page.height })
    }
  }

  const rebuilt = rebuildAtlas(document, pages, entries, width, height)
  const pageIds = new Set(pages.map((page) => page.id))
  const firstAtlasIndex = document.textures.findIndex((texture) =>
    pageIds.has(texture.id),
  )
  const remaining = document.textures.filter(
    (texture) => !pageIds.has(texture.id),
  )
  const insertAt =
    firstAtlasIndex === -1
      ? remaining.length
      : Math.min(firstAtlasIndex, remaining.length)

  const parts: PartRecord[] = document.parts.map((part) => ({
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map(
        (face) => rebuilt.replacements.get(face.id) ?? face,
      ),
    },
  }))

  return {
    ...document,
    parts,
    textures: [
      ...remaining.slice(0, insertAt),
      ...rebuilt.textures,
      ...remaining.slice(insertAt),
    ],
    textureSize: { width, height },
  }
}
