/**
 * Stable paint-region allocation on the project-wide shared texture atlas.
 *
 * A paint page is divided into 32 x 32 pixel slots. The project-level texture
 * size decides the grid for new pages: the default 256 x 265 page holds eight
 * columns and eight rows (64 slots, with nine spare pixel rows), while the
 * compact 128 x 128 page holds four columns and four rows (16 slots). Every
 * read uses the actual page dimensions recorded on its texture, so legacy
 * pages and imported images keep their original grids.
 *
 * The normal project has exactly one shared atlas, the `project-atlas`
 * texture. Every part allocates its faces there, which is what lets the 2D
 * canvas show one image and a GLB embed one colour texture. When that page is
 * full, allocation appends `project-atlas-page-2`, `project-atlas-page-3`, and
 * so on instead of overwriting a region or failing.
 *
 * Legacy projects keep their per-part texture records. Allocation never moves,
 * rewrites or reuses an existing mapping or pixel page; it only adds slots to
 * the atlas. A legacy document therefore stays visually intact and gains a
 * shared atlas only when it next allocates a face.
 *
 * UVs are upper-left image coordinates. Each corner is projected onto a
 * face-local plane, fitted into the slot without distortion, and kept inside
 * the outermost texel centres so nearest-neighbour sampling cannot bleed into
 * a neighbouring slot.
 */

import {
  authoredFaceFlags,
  isImportedTexture,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type TexturePageSize,
  type TextureRecord,
  type Uv,
  type Vec3,
} from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import {
  PAINT_SLOT_SIZE,
  paintPageCapacity,
  paintPageGrid,
  projectTextureSize,
} from './textureSize'

export { PAINT_SLOT_SIZE } from './textureSize'

/** Width of the original per-part paint page in pixels. */
export const PAINT_PAGE_WIDTH = 256

/** Height of the original per-part paint page in pixels. */
export const PAINT_PAGE_HEIGHT = 265

/** Slots across the original page. */
export const PAINT_SLOT_COLUMNS = 8

/** Slots down the original page. */
export const PAINT_SLOT_ROWS = 8

/** Total face slots on the original page. */
export const PAINT_SLOTS_PER_PAGE = PAINT_SLOT_COLUMNS * PAINT_SLOT_ROWS

/** Stable id of the first shared project atlas page. */
export const PROJECT_ATLAS_TEXTURE_ID = 'project-atlas'

const PROJECT_ATLAS_PAGE_PATTERN = /^project-atlas-page-([1-9][0-9]*)$/

/**
 * Authored face settings `authoredFaceFlags` deliberately omits: the named
 * material binding and the anonymous emissive carrier. Any remap that rebuilds
 * a face record without clearing its material identity must carry these
 * verbatim so mapping a solid face keeps its binding.
 */
export function carriedFaceFields(face: Face): Pick<Face, 'materialId' | 'emissive'> {
  return {
    ...(face.materialId != null ? { materialId: face.materialId } : {}),
    ...(face.emissive === undefined
      ? {}
      : { emissive: [...face.emissive] as [number, number, number] }),
  }
}

/** Distance between the first and last texel centre inside one slot. */
const SLOT_CENTRE_SPAN = PAINT_SLOT_SIZE - 1

const PROJECTION_EPSILON = 1e-9

/**
 * Expected allocation-domain failure: degenerate face geometry, an unusable
 * face record, or a project page too small to hold paint slots. The message is
 * user-facing and preserved by callers that surface allocation failures.
 */
export class PaintAllocationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PaintAllocationError'
  }
}

/** Location of a slot in its page and the page grid. */
export interface PaintSlotLocation {
  /** Zero-based page index. */
  pageIndex: number
  /** Zero-based slot inside the page, `0` through `63`. */
  localSlot: number
  /** Zero-based slot column, `0` through `7`. */
  column: number
  /** Zero-based slot row, `0` through `7`. */
  row: number
  /** Left edge of the slot in page pixels. */
  x: number
  /** Top edge of the slot in page pixels. */
  y: number
}

/** One newly allocated face region. */
export interface PaintRegionAllocation {
  faceId: string
  textureId: string
  /** Stable document slot number. Page `n` owns slots `n * 64` through `n * 64 + 63`. */
  slot: number
  pageIndex: number
  localSlot: number
  column: number
  row: number
  /** Slot rectangle in page pixels. */
  x: number
  y: number
  /** One normalized upper-left UV per ordered face corner. */
  uvs: Uv[]
}

export interface AllocateUvResult {
  document: ProjectDocument
  allocations: PaintRegionAllocation[]
}

/**
 * Resolve a document slot number to its page, slot and pixel rectangle.
 * Throws for negative or non-integer values. Pass the actual page dimensions
 * for a shared atlas page; the defaults describe the original 256 x 265 page.
 */
export function paintSlotLocation(
  slot: number,
  pageWidth: number = PAINT_PAGE_WIDTH,
  pageHeight: number = PAINT_PAGE_HEIGHT,
): PaintSlotLocation {
  if (!Number.isSafeInteger(slot) || slot < 0) {
    throw new Error('paint slot must be a non-negative integer')
  }

  const grid = paintPageGrid(pageWidth, pageHeight)
  if (grid.capacity <= 0) {
    throw new Error(
      `Cannot locate slot ${slot} on a ${pageWidth} x ${pageHeight} paint page`,
    )
  }

  const pageIndex = Math.floor(slot / grid.capacity)
  const localSlot = slot % grid.capacity
  const column = localSlot % grid.columns
  const row = Math.floor(localSlot / grid.columns)

  return {
    pageIndex,
    localSlot,
    column,
    row,
    x: column * PAINT_SLOT_SIZE,
    y: row * PAINT_SLOT_SIZE,
  }
}

/**
 * ID used for a per-part page generated by the legacy allocator. New
 * allocations use {@link projectAtlasTextureId} instead.
 */
export function paintPageTextureId(partId: string, pageIndex: number): string {
  return pageIndex === 0
    ? `${partId}-texture`
    : `${partId}-texture-page-${pageIndex + 1}`
}

/** Texture id for shared atlas page `pageIndex`, zero-based. */
export function projectAtlasTextureId(pageIndex: number): string {
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) {
    throw new Error('atlas page index must be a non-negative integer')
  }

  return pageIndex === 0
    ? PROJECT_ATLAS_TEXTURE_ID
    : `${PROJECT_ATLAS_TEXTURE_ID}-page-${pageIndex + 1}`
}

/**
 * Resolve a record to its shared atlas page index, or `null` when it is not a
 * grid-backed atlas record. Unknown ids and legacy per-part pages return
 * `null`, which keeps old multi-image projects untouched. Dimensions are read
 * per record, so 256 x 265 and 128 x 128 atlas pages can coexist.
 */
export function projectAtlasPageIndex(texture: {
  id: string
  width: number
  height: number
  kind?: 'slot' | 'imported'
}): number | null {
  // An explicit imported image keeps its bytes even when its saved id happens
  // to match an atlas page. Only omitted/`slot` records may be treated as
  // grid-backed pages.
  if (isImportedTexture(texture)) {
    return null
  }

  if (paintPageCapacity(texture.width, texture.height) <= 0) {
    return null
  }

  if (texture.id === PROJECT_ATLAS_TEXTURE_ID) {
    return 0
  }

  const match = PROJECT_ATLAS_PAGE_PATTERN.exec(texture.id)
  if (match === null) {
    return null
  }

  const pageNumber = Number(match[1])
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 2) {
    return null
  }

  return pageNumber - 1
}

/** Whether a record is a shared project atlas page. */
export function isProjectAtlasTexture(texture: {
  id: string
  width: number
  height: number
  kind?: 'slot' | 'imported'
}): boolean {
  return projectAtlasPageIndex(texture) !== null
}

/**
 * Shared atlas pages in page order. Legacy per-part pages are excluded, so
 * callers can treat the result as the single project-wide paint image pool.
 */
export function projectAtlasPages(document: ProjectDocument): TextureRecord[] {
  return document.textures
    .map((texture, order) => ({
      texture,
      pageIndex: projectAtlasPageIndex(texture),
      order,
    }))
    .filter(
      (
        entry,
      ): entry is {
        texture: TextureRecord
        pageIndex: number
        order: number
      } => entry.pageIndex !== null,
    )
    .sort((left, right) => left.pageIndex - right.pageIndex || left.order - right.order)
    .map((entry) => entry.texture)
}

function requirePart(
  document: ProjectDocument,
  partId: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot allocate paint regions on unknown part "${partId}"`)
  }
  return part
}

function createEmptyPage(
  id: string,
  ownerPartId: string,
  size: TexturePageSize,
): TextureRecord {
  return {
    id,
    ownerPartId,
    width: size.width,
    height: size.height,
    pixels: new Uint8Array(size.width * size.height * 4),
  }
}

function fillSlot(
  pixels: Uint8Array,
  pageWidth: number,
  slot: PaintSlotLocation,
  baseColor: SolidFace['baseColor'],
): void {
  for (let offsetY = 0; offsetY < PAINT_SLOT_SIZE; offsetY += 1) {
    for (let offsetX = 0; offsetX < PAINT_SLOT_SIZE; offsetX += 1) {
      const pixel = (slot.y + offsetY) * pageWidth + slot.x + offsetX
      const byte = pixel * 4
      pixels[byte] = baseColor[0]
      pixels[byte + 1] = baseColor[1]
      pixels[byte + 2] = baseColor[2]
      pixels[byte + 3] = baseColor[3]
    }
  }
}

function subtract(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.x - right.x,
    y: left.y - right.y,
    z: left.z - right.z,
  }
}

function dot(left: Vec3, right: Vec3): number {
  return left.x * right.x + left.y * right.y + left.z * right.z
}

function cross(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.y * right.z - left.z * right.y,
    y: left.z * right.x - left.x * right.z,
    z: left.x * right.y - left.y * right.x,
  }
}

function length(value: Vec3): number {
  return Math.hypot(value.x, value.y, value.z)
}

function scale(value: Vec3, factor: number): Vec3 {
  return { x: value.x * factor, y: value.y * factor, z: value.z * factor }
}

/** Unit outward normal for an ordered loop, using Newell's method. */
function faceNormal(corners: readonly Vec3[]): Vec3 {
  let x = 0
  let y = 0
  let z = 0

  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    x += (current.y - next.y) * (current.z + next.z)
    y += (current.z - next.z) * (current.x + next.x)
    z += (current.x - next.x) * (current.y + next.y)
  }

  const normalLength = Math.hypot(x, y, z)
  if (normalLength < PROJECTION_EPSILON) {
    throw new PaintAllocationError('Cannot map a degenerate face with no usable normal')
  }

  return { x: x / normalLength, y: y / normalLength, z: z / normalLength }
}

/**
 * One face projected onto its plane and fitted into a square region.
 *
 * `localUvs` are normalized inside the square's outermost texel centres:
 * `0` maps to the first texel centre and `1` to the last, so callers can place
 * the face in any square slot size without bleeding.
 */
export interface FaceProjection {
  face: SolidFace
  corners: Vec3[]
  /** Corner positions on the face plane, normalized inside the square. */
  localUvs: Array<{ x: number; y: number }>
}

/**
 * Project an ordered face loop onto a face-local plane and fit the result into
 * a square. The projection keeps the loop's aspect ratio and centres the
 * shorter axis so every face receives an undistorted region.
 *
 * The default size matches a shared paint slot. Pass an explicit size to fit
 * the same projection discipline into a packed solid island.
 */
/**
 * Shared plane projection behind {@link projectFace} and
 * {@link projectFaceOntoSheet}: ordered corners on the face plane under
 * the first-edge tangent / Newell-normal basis, plus the projected AABB.
 * Throws {@link PaintAllocationError} for unknown corners, fewer than
 * three corners, a degenerate normal/tangent, or zero projected area.
 */
function projectFacePlanePoints(
  part: PartRecord,
  face: { id: string; vertexIds: readonly string[] },
): {
  corners: Vec3[]
  planePoints: Array<{ x: number; y: number }>
  minX: number
  minY: number
  projWidth: number
  projHeight: number
} {
  const positions = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )

  const corners: Vec3[] = []
  for (const vertexId of face.vertexIds) {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new PaintAllocationError(
        `Cannot allocate face "${face.id}": unknown corner vertex "${vertexId}"`,
      )
    }
    corners.push(position)
  }

  if (corners.length < 3) {
    throw new PaintAllocationError(
      `Cannot allocate face "${face.id}" with fewer than three corners`,
    )
  }

  const normal = faceNormal(corners)

  let tangent: Vec3 | null = null
  for (let index = 0; index < corners.length; index += 1) {
    const edge = subtract(corners[(index + 1) % corners.length], corners[index])
    const projected = subtract(edge, scale(normal, dot(edge, normal)))
    const projectedLength = length(projected)
    if (projectedLength > PROJECTION_EPSILON) {
      tangent = scale(projected, 1 / projectedLength)
      break
    }
  }

  if (tangent === null) {
    throw new PaintAllocationError('Cannot map a degenerate face with no usable tangent')
  }

  // `cross(tangent, normal)` keeps the face's visual up direction at the top
  // of the slot, matching the document's upper-left image coordinates.
  const bitangent = cross(tangent, normal)
  const origin = corners[0]

  const planePoints = corners.map((corner) => {
    const relative = subtract(corner, origin)
    return {
      x: dot(relative, tangent),
      y: dot(relative, bitangent),
    }
  })

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of planePoints) {
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }
  const projWidth = maxX - minX
  const projHeight = maxY - minY

  if (
    projWidth < PROJECTION_EPSILON ||
    projHeight < PROJECTION_EPSILON
  ) {
    throw new PaintAllocationError('Cannot map a degenerate face with no projected area')
  }

  return { corners, planePoints, minX, minY, projWidth, projHeight }
}

export function projectFace(
  part: PartRecord,
  face: SolidFace,
  squareSize: number = PAINT_SLOT_SIZE,
): FaceProjection {
  if (!Number.isSafeInteger(squareSize) || squareSize < 2) {
    throw new PaintAllocationError(
      'Cannot project a face into a square smaller than two pixels',
    )
  }
  const span = squareSize - 1
  const { corners, planePoints, minX, minY, projWidth: width, projHeight: height } =
    projectFacePlanePoints(part, face)

  const fit = Math.min(span / width, span / height)
  const fittedWidth = width * fit
  const fittedHeight = height * fit
  const padX = (span - fittedWidth) / 2
  const padY = (span - fittedHeight) / 2

  return {
    face,
    corners,
    localUvs: planePoints.map((point) => ({
      x: (padX + (point.x - minX) * fit) / span,
      y: (padY + (point.y - minY) * fit) / span,
    })),
  }
}

/**
 * Fit one solid face's planar loop into an arbitrary `width` × `height`
 * paint sheet, preserving aspect and centring in the leftover space.
 * Uses the same plane basis as {@link projectFace} and the same
 * texel-centre convention as slot UVs: the fitted rect spans the sheet
 * minus one texel on each axis (`width − 1` / `height − 1` centre span),
 * each corner lands at a pixel centre `(px + 0.5) / width`, and a
 * one-pixel axis collapses to its single centre (0.5). Returns one UV
 * pair per corner in loop order. Throws {@link PaintAllocationError}
 * exactly like {@link projectFace} for degenerate projections.
 */
export function projectFaceOntoSheet(
  part: PartRecord,
  face: SolidFace,
  width: number,
  height: number,
): Uv[] {
  if (
    !Number.isSafeInteger(width) || width < 1 ||
    !Number.isSafeInteger(height) || height < 1
  ) {
    throw new PaintAllocationError(
      'Cannot project a face onto a sheet smaller than one pixel',
    )
  }
  const { planePoints, minX, minY, projWidth, projHeight } =
    projectFacePlanePoints(part, face)

  const spanX = width - 1
  const spanY = height - 1
  const fitCandidates: number[] = []
  if (spanX > 0) fitCandidates.push(spanX / projWidth)
  if (spanY > 0) fitCandidates.push(spanY / projHeight)
  const fit = fitCandidates.length > 0 ? Math.min(...fitCandidates) : 1
  const padX = (spanX - projWidth * fit) / 2
  const padY = (spanY - projHeight * fit) / 2

  return planePoints.map((point) => ({
    u: (padX + (point.x - minX) * fit + 0.5) / width,
    v: (padY + (point.y - minY) * fit + 0.5) / height,
  }))
}

/**
 * Project one solid face onto the FULL `width` × `height` pixel rect
 * (P07 variable-resolution region): the face's planar AABB stretches to
 * the whole rect at pixel centres, unlike {@link projectFaceOntoSheet}'s
 * aspect-preserving centred fit. A long thin face on a 128×16 strip
 * therefore uses every texel instead of a centred 16×16 patch. Same
 * plane basis and centre convention as the sheet fit; a one-pixel axis
 * collapses to its single centre (0.5).
 */
export function projectFaceOntoRect(
  part: PartRecord,
  face: SolidFace,
  width: number,
  height: number,
): Uv[] {
  if (
    !Number.isSafeInteger(width) || width < 1 ||
    !Number.isSafeInteger(height) || height < 1
  ) {
    throw new PaintAllocationError(
      'Cannot project a face onto a rect smaller than one pixel',
    )
  }
  const { planePoints, minX, minY, projWidth, projHeight } =
    projectFacePlanePoints(part, face)
  const spanX = width - 1
  const spanY = height - 1
  return planePoints.map((point) => ({
    u: ((point.x - minX) / projWidth) * spanX / width + 0.5 / width,
    v: ((point.y - minY) / projHeight) * spanY / height + 0.5 / height,
  }))
}

function slotUvs(
  localUvs: readonly { x: number; y: number }[],
  location: PaintSlotLocation,
  pageWidth: number,
  pageHeight: number,
): Uv[] {
  return localUvs.map((local) => {
    const pixelX = location.x + 0.5 + local.x * SLOT_CENTRE_SPAN
    const pixelY = location.y + 0.5 + local.y * SLOT_CENTRE_SPAN
    return {
      u: pixelX / pageWidth,
      v: pixelY / pageHeight,
    }
  })
}

function requireUnmappedFace(
  part: PartRecord,
  faceId: string,
): SolidFace {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(
      `Cannot allocate unknown face "${faceId}" on part "${part.id}"`,
    )
  }

  if (face.textureId !== null || face.slot !== null || face.uvs !== null) {
    throw new Error(
      `Cannot allocate already mapped face "${faceId}" on part "${part.id}"`,
    )
  }

  return face
}

function collectOccupiedSlots(
  document: ProjectDocument,
  textureId: string,
  capacity: number,
): Set<number> {
  const occupied = new Set<number>()

  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId) {
        continue
      }
      occupied.add(face.slot % capacity)
    }
  }

  return occupied
}

interface PageState {
  record: TextureRecord
  pageIndex: number
  occupied: Set<number>
  /** Copy-on-write pixels; `null` until this allocation touches the page. */
  pixels: Uint8Array | null
}

function findFreeSlot(
  occupied: ReadonlySet<number>,
  capacity: number,
): number {
  for (let slot = 0; slot < capacity; slot += 1) {
    if (!occupied.has(slot)) {
      return slot
    }
  }
  return -1
}

/**
 * Allocate paint regions for exactly the requested unmapped faces.
 *
 * Existing shared-atlas pages are filled from their first free slot. Legacy
 * per-part pages are never reused. When every atlas page is full a new shared
 * overflow page is appended. Existing mappings, pixel bytes and face records
 * are never rewritten; only the requested faces and the slots they occupy
 * change.
 */
export function allocateUv(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
): AllocateUvResult {
  const part = requirePart(document, partId)

  if (faceIds.length === 0) {
    throw new Error('Cannot allocate an empty face selection')
  }

  const uniqueIds = new Set(faceIds)
  if (uniqueIds.size !== faceIds.length) {
    throw new Error('Cannot allocate duplicate face ids')
  }

  // Validate and project every request before building any replacement data.
  const projections = faceIds.map((faceId) =>
    projectFace(part, requireUnmappedFace(part, faceId)),
  )

  const pageSize = projectTextureSize(document)
  const newPageCapacity = paintPageCapacity(pageSize.width, pageSize.height)
  if (newPageCapacity <= 0) {
    throw new PaintAllocationError(
      `Cannot allocate paint regions on a ${pageSize.width} x ${pageSize.height} project texture`,
    )
  }

  const pageStates: PageState[] = projectAtlasPages(document).map((record) => {
    const capacity = paintPageCapacity(record.width, record.height)
    return {
      record,
      pageIndex: projectAtlasPageIndex(record)!,
      occupied: collectOccupiedSlots(document, record.id, capacity),
      pixels: null,
    }
  })
  const newPages: PageState[] = []
  const takenTextureIds = new Set(document.textures.map((texture) => texture.id))

  let nextAtlasPageIndex = pageStates.reduce(
    (highest, state) => Math.max(highest, state.pageIndex),
    -1,
  ) + 1

  const createAtlasPage = (): PageState => {
    let pageIndex = nextAtlasPageIndex
    let id = projectAtlasTextureId(pageIndex)
    while (takenTextureIds.has(id)) {
      pageIndex += 1
      id = projectAtlasTextureId(pageIndex)
    }

    const record = createEmptyPage(id, part.id, pageSize)
    takenTextureIds.add(id)
    nextAtlasPageIndex = pageIndex + 1

    const state: PageState = {
      record,
      pageIndex,
      occupied: new Set<number>(),
      pixels: record.pixels.slice(),
    }
    pageStates.push(state)
    newPages.push(state)
    return state
  }

  const allocations: PaintRegionAllocation[] = []
  const replacements = new Map<string, Face>()

  for (const projection of projections) {
    let state: PageState | null = null
    let localSlot = -1

    for (const candidate of pageStates) {
      const capacity = paintPageCapacity(
        candidate.record.width,
        candidate.record.height,
      )
      const free = findFreeSlot(candidate.occupied, capacity)
      if (free !== -1) {
        state = candidate
        localSlot = free
        break
      }
    }

    if (state === null) {
      state = createAtlasPage()
      localSlot = 0
    }

    state.occupied.add(localSlot)

    const capacity = paintPageCapacity(
      state.record.width,
      state.record.height,
    )
    const location = {
      ...paintSlotLocation(
        state.pageIndex * capacity + localSlot,
        state.record.width,
        state.record.height,
      ),
      pageIndex: state.pageIndex,
      localSlot,
    }

    const uvs = slotUvs(
      projection.localUvs,
      location,
      state.record.width,
      state.record.height,
    )

    if (state.pixels === null) {
      state.pixels = state.record.pixels.slice()
    }
    fillSlot(state.pixels, state.record.width, location, projection.face.baseColor)

    const mapped: MappedFace = {
      id: projection.face.id,
      vertexIds: [...projection.face.vertexIds],
      baseColor: projection.face.baseColor,
      ...authoredFaceFlags(projection.face),
      ...carriedFaceFields(projection.face),
      textureId: state.record.id,
      slot: state.pageIndex * capacity + localSlot,
      uvs,
    }
    replacements.set(mapped.id, mapped)

    allocations.push({
      faceId: mapped.id,
      textureId: state.record.id,
      slot: mapped.slot,
      pageIndex: state.pageIndex,
      localSlot,
      column: location.column,
      row: location.row,
      x: location.x,
      y: location.y,
      uvs,
    })
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map(
        (face) => replacements.get(face.id) ?? face,
      ),
    },
  }

  const replacementById = new Map<string, TextureRecord>()
  for (const state of pageStates) {
    if (state.pixels !== null) {
      replacementById.set(state.record.id, {
        ...state.record,
        pixels: state.pixels,
      })
    }
  }

  const textures: TextureRecord[] = document.textures.map(
    (texture) => replacementById.get(texture.id) ?? texture,
  )
  const existingIds = new Set(textures.map((texture) => texture.id))
  for (const page of newPages) {
    if (existingIds.has(page.record.id)) {
      continue
    }
    textures.push({
      ...page.record,
      pixels: page.pixels!,
    })
    existingIds.add(page.record.id)
  }

  return {
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? nextPart : candidate,
      ),
      textures,
    },
    allocations,
  }
}

/** Session-compatible edit for {@link allocateUv}. */
export function allocateUvEdit(
  partId: string,
  faceIds: readonly string[],
): DocumentEdit {
  return (document) => allocateUv(document, partId, faceIds).document
}
