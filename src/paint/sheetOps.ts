/**
 * Pure document operations behind sheet creation and UV projection
 * (`create-paint-sheet`, `project-uv`, `transform-uv`), shared by the
 * MCP planner in `liveEditorApi.ts` and the Paint-mode GUI panel.
 *
 * Each operation checks its document-level preconditions in the same
 * order the planner always has (part → face → eligibility → bounds)
 * and either returns a replacement document or throws a
 * {@link SheetOpError} carrying a stable code, a subject field for
 * issue-path mapping, and a human message. Lock policy stays with
 * callers: the planner applies `partLockedBlock` before delegating,
 * the GUI panel checks editability in its model — the ops themselves
 * never look at view state. Operations are pure: inputs are never
 * mutated, so a throw leaves the caller's document untouched.
 */

import type {
  Face,
  MappedFace,
  PartRecord,
  ProjectDocument,
  Rgba,
  TextureRecord,
  Uv,
  Vec3,
} from '../editor/document'
import {
  PaintAllocationError,
  isProjectAtlasTexture,
  projectFaceOntoRect,
  projectFaceOntoSheet,
} from './allocateUv'
import {
  MAX_SHEET_DIMENSION,
  MAX_SHEET_PIXELS,
} from '../scripting/editBatchDeclarations'

export type SheetOpErrorCode =
  | 'layout-locked'
  | 'unknown-part'
  | 'unknown-face'
  | 'already-mapped'
  | 'duplicate-id'
  | 'invalid-sheet-size'
  | 'zero-projection-area'
  | 'unsupported-geometry'
  | 'missing-texture'
  | 'atlas-texture-target'
  | 'invalid-paint-region'
  | 'mismatched-sheet'
  | 'collapsed-face'
  | 'zero-extent'
  | 'uv-out-of-bounds'
  | 'normal-map-remap'

export type SheetOpSubject =
  | 'partId'
  | 'faceId'
  | 'faceIds'
  | 'textureId'
  | 'width'
  | 'height'
  | 'rect'

export class SheetOpError extends Error {
  readonly code: SheetOpErrorCode
  readonly subject: SheetOpSubject
  /** Index into the caller's faceIds list for per-face subjects. */
  readonly faceIndex?: number
  /** Index into a regions list for per-region subjects. */
  readonly subjectIndex?: number

  constructor(
    code: SheetOpErrorCode,
    subject: SheetOpSubject,
    message: string,
    faceIndex?: number,
    subjectIndex?: number,
  ) {
    super(message)
    this.name = 'SheetOpError'
    this.code = code
    this.subject = subject
    this.faceIndex = faceIndex
    this.subjectIndex = subjectIndex
  }
}

export interface CreatePaintSheetParams {
  textureId: string
  name: string
  partId: string
  faceId: string
  width: number
  height: number
  background: Rgba
}

/** P07 variable-resolution region: same shape as a paint-sheet creation. */
export type AllocateFaceRegionParams = CreatePaintSheetParams

export interface ProjectUvParams {
  partId: string
  faceIds: readonly string[]
  textureId: string
  plane: 'XY' | 'XZ' | 'ZY'
  rect: { x: number; y: number; width: number; height: number }
  flipU?: boolean
  flipV?: boolean
}

export interface SetSheetLayoutParams {
  textureId: string
  regions: Array<{ name: string; x: number; y: number; width: number; height: number }>
  locked: boolean
}

export interface TransformUvParams {
  partId: string
  faceIds: readonly string[]
  pivotPx: { x: number; y: number }
  scale: { x: number; y: number }
  quarterTurns: number
  offsetPx: { x: number; y: number }
}

function resolvePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    const wrongKind = document.groups.some((group) => group.id === partId)
    throw new SheetOpError(
      'unknown-part',
      'partId',
      wrongKind ? `"${partId}" is a group, not a part` : `unknown part "${partId}"`,
    )
  }
  return part
}

function faceExistsSomewhere(document: ProjectDocument, faceId: string): boolean {
  return document.parts.some((part) =>
    part.mesh.faces.some((face) => face.id === faceId),
  )
}

function resolveFaceOnPart(
  document: ProjectDocument,
  part: PartRecord,
  faceId: string,
  subject: 'faceId' | 'faceIds',
  faceIndex?: number,
): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new SheetOpError(
      'unknown-face',
      subject,
      faceExistsSomewhere(document, faceId)
        ? `face "${faceId}" is not on part "${part.id}"`
        : `unknown face "${faceId}" on part "${part.id}"`,
      faceIndex,
    )
  }
  return face
}

function replacePart(
  document: ProjectDocument,
  nextPart: PartRecord,
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((candidate) =>
      candidate.id === nextPart.id ? nextPart : candidate,
    ),
  }
}

/**
 * Create a fresh arbitrary-UV paint sheet and map one solid face onto
 * it. Checks part → face-on-part → solid → id-free → size caps →
 * projection, all before allocating anything. The sheet record
 * mirrors imported-image semantics (kind `imported`, null URI, clamp
 * wrap, the part as sole owner) filled with the background; the face
 * takes slot 0 with fitted pixel-centre UVs. No locked check — callers
 * apply the shared edit policy first.
 */
export function createPaintSheetDocument(
  working: ProjectDocument,
  params: CreatePaintSheetParams,
): { document: ProjectDocument; partId: string; faceId: string; textureId: string } {
  const part = resolvePart(working, params.partId)
  const face = resolveFaceOnPart(working, part, params.faceId, 'faceId')

  if (face.textureId !== null) {
    throw new SheetOpError(
      'already-mapped',
      'faceId',
      `face "${params.faceId}" is already mapped to texture "${face.textureId}"`,
    )
  }

  if (working.textures.some((texture) => texture.id === params.textureId)) {
    throw new SheetOpError(
      'duplicate-id',
      'textureId',
      `texture id "${params.textureId}" is already used`,
    )
  }

  for (const field of ['width', 'height'] as const) {
    const value = params[field]
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SHEET_DIMENSION) {
      throw new SheetOpError(
        'invalid-sheet-size',
        field,
        `expected ${field} to be an integer in the 1-${MAX_SHEET_DIMENSION} range`,
      )
    }
  }
  if (params.width * params.height > MAX_SHEET_PIXELS) {
    throw new SheetOpError(
      'invalid-sheet-size',
      'height',
      `expected width × height to be at most ${MAX_SHEET_PIXELS} pixels`,
    )
  }

  let uvs: Uv[]
  try {
    uvs = projectFaceOntoSheet(part, face, params.width, params.height)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (
      error instanceof PaintAllocationError &&
      (message.includes('projected area') ||
        message.includes('no usable normal') ||
        message.includes('no usable tangent'))
    ) {
      throw new SheetOpError('zero-projection-area', 'faceId', message)
    }
    throw new SheetOpError(
      'unsupported-geometry',
      'faceId',
      message || 'failed to project the face onto the sheet',
    )
  }

  const pixels = new Uint8Array(params.width * params.height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = params.background[0]
    pixels[offset + 1] = params.background[1]
    pixels[offset + 2] = params.background[2]
    pixels[offset + 3] = params.background[3]
  }
  const sheet: TextureRecord = {
    id: params.textureId,
    ownerPartId: part.id,
    width: params.width,
    height: params.height,
    pixels,
    kind: 'imported',
    source: {
      name: params.name,
      uri: null,
      mimeType: 'image/png',
      width: params.width,
      height: params.height,
      wrap: 'clamp',
    },
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((candidate) =>
        candidate.id === face.id
          ? { ...candidate, textureId: params.textureId, slot: 0, uvs }
          : candidate,
      ),
    },
  }

  return {
    document: {
      ...replacePart(working, nextPart),
      textures: [...working.textures, sheet],
    },
    partId: part.id,
    faceId: face.id,
    textureId: params.textureId,
  }
}

/**
 * Allocate a variable-resolution paint region for one solid planar face
 * (P07): a fresh `width` × `height` sheet (same imported semantics and
 * size caps as {@link createPaintSheetDocument}) with the face stretched
 * over the ENTIRE rect via {@link projectFaceOntoRect} — no aspect
 * padding — so a 128×16 strip face gets 128×16 usable texels instead of
 * a centred patch in a fixed slot. Fixed-slot atlases are untouched.
 * Lock policy stays with callers, exactly like sheet creation.
 */
export function allocateFaceRegionDocument(
  working: ProjectDocument,
  params: AllocateFaceRegionParams,
): { document: ProjectDocument; partId: string; faceId: string; textureId: string } {
  const part = resolvePart(working, params.partId)
  const face = resolveFaceOnPart(working, part, params.faceId, 'faceId')

  if (face.textureId !== null) {
    throw new SheetOpError(
      'already-mapped',
      'faceId',
      `face "${params.faceId}" is already mapped to texture "${face.textureId}"`,
    )
  }

  if (working.textures.some((texture) => texture.id === params.textureId)) {
    throw new SheetOpError(
      'duplicate-id',
      'textureId',
      `texture id "${params.textureId}" is already used`,
    )
  }

  for (const field of ['width', 'height'] as const) {
    const value = params[field]
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SHEET_DIMENSION) {
      throw new SheetOpError(
        'invalid-sheet-size',
        field,
        `expected ${field} to be an integer in the 1-${MAX_SHEET_DIMENSION} range`,
      )
    }
  }
  if (params.width * params.height > MAX_SHEET_PIXELS) {
    throw new SheetOpError(
      'invalid-sheet-size',
      'height',
      `expected width × height to be at most ${MAX_SHEET_PIXELS} pixels`,
    )
  }

  let uvs: Uv[]
  try {
    uvs = projectFaceOntoRect(part, face, params.width, params.height)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (
      error instanceof PaintAllocationError &&
      (message.includes('projected area') ||
        message.includes('no usable normal') ||
        message.includes('no usable tangent'))
    ) {
      throw new SheetOpError('zero-projection-area', 'faceId', message)
    }
    throw new SheetOpError(
      'unsupported-geometry',
      'faceId',
      message || 'failed to project the face onto the region',
    )
  }

  const pixels = new Uint8Array(params.width * params.height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = params.background[0]
    pixels[offset + 1] = params.background[1]
    pixels[offset + 2] = params.background[2]
    pixels[offset + 3] = params.background[3]
  }
  const sheet: TextureRecord = {
    id: params.textureId,
    ownerPartId: part.id,
    width: params.width,
    height: params.height,
    pixels,
    kind: 'imported',
    source: {
      name: params.name,
      uri: null,
      mimeType: 'image/png',
      width: params.width,
      height: params.height,
      wrap: 'clamp',
    },
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((candidate) =>
        candidate.id === face.id
          ? { ...candidate, textureId: params.textureId, slot: 0, uvs }
          : candidate,
      ),
    },
  }

  return {
    document: {
      ...replacePart(working, nextPart),
      textures: [...working.textures, sheet],
    },
    partId: part.id,
    faceId: face.id,
    textureId: params.textureId,
  }
}

/**
 * Project a face selection into one continuous UV rectangle on a sheet.
 * One shared projected AABB (part-local plane axes) maps every selected
 * corner to pixel centres inside `rect`; the positive second axis
 * points up unless `flipV`. Only solid or same-sheet arbitrary faces
 * are eligible; texture pixels are never touched.
 */
export function projectUvDocument(
  working: ProjectDocument,
  params: ProjectUvParams,
): { document: ProjectDocument; partId: string; newlyMappedTexture: boolean } {
  const part = resolvePart(working, params.partId)

  const texture = working.textures.find(
    (candidate) => candidate.id === params.textureId,
  )
  if (texture === undefined) {
    throw new SheetOpError(
      'missing-texture',
      'textureId',
      `unknown texture "${params.textureId}"`,
    )
  }
  if (isProjectAtlasTexture(texture)) {
    throw new SheetOpError(
      'atlas-texture-target',
      'textureId',
      `texture "${params.textureId}" is a shared atlas page, not a paint sheet`,
    )
  }
  if (texture.layout?.locked === true) {
    throw new SheetOpError(
      'layout-locked',
      'textureId',
      `texture "${params.textureId}" has a locked paint layout; unlock it before projecting UVs`,
    )
  }
  // 7t3.1 guard: (re)projecting UVs would misalign the page's normal
  // layer. Refuse pre-publication; reorientation lands with 7t3.5.
  if (texture.normalMap !== undefined) {
    throw new SheetOpError(
      'normal-map-remap',
      'textureId',
      `texture "${params.textureId}" has a normal map; projecting UVs would misalign its relief. Remove the normal map first (preservation through UV edits arrives in a later release).`,
    )
  }

  const { rect } = params
  if (rect.x + rect.width > texture.width || rect.y + rect.height > texture.height) {
    throw new SheetOpError(
      'invalid-paint-region',
      'rect',
      `rect {x:${rect.x}, y:${rect.y}, width:${rect.width}, height:${rect.height}} lies outside texture "${params.textureId}" (${texture.width}x${texture.height})`,
    )
  }

  const positions = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
  const [uAxis, vAxis] =
    params.plane === 'XY'
      ? (['x', 'y'] as const)
      : params.plane === 'XZ'
        ? (['x', 'z'] as const)
        : (['z', 'y'] as const)

  const faces = params.faceIds.map((faceId, faceIndex) =>
    resolveFaceOnPart(working, part, faceId, 'faceIds', faceIndex),
  )

  let newlyMapped = false
  for (const [faceIndex, face] of faces.entries()) {
    if (face.textureId === null) {
      newlyMapped = true
      continue
    }
    if (face.textureId !== texture.id || texture.kind !== 'imported') {
      throw new SheetOpError(
        'mismatched-sheet',
        'faceIds',
        `face "${face.id}" is mapped to a different texture than "${texture.id}"`,
        faceIndex,
      )
    }
  }

  let minU = Infinity
  let minV = Infinity
  let maxU = -Infinity
  let maxV = -Infinity
  const cornersByFace = faces.map((face, faceIndex) => {
    const corners = face.vertexIds.map((vertexId) => {
      const position = positions.get(vertexId)
      if (position === undefined) {
        throw new SheetOpError(
          'unknown-face',
          'faceIds',
          `face "${face.id}" references unknown vertex "${vertexId}"`,
          faceIndex,
        )
      }
      return position
    })
    let faceMinU = Infinity
    let faceMinV = Infinity
    let faceMaxU = -Infinity
    let faceMaxV = -Infinity
    for (const corner of corners) {
      const u = corner[uAxis]
      const v = corner[vAxis]
      if (u < faceMinU) faceMinU = u
      if (u > faceMaxU) faceMaxU = u
      if (v < faceMinV) faceMinV = v
      if (v > faceMaxV) faceMaxV = v
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
    }
    if (!(faceMaxU - faceMinU > 0) || !(faceMaxV - faceMinV > 0)) {
      throw new SheetOpError(
        'collapsed-face',
        'faceIds',
        `face "${face.id}" has zero projected area on plane ${params.plane}`,
        faceIndex,
      )
    }
    return corners
  })

  const extentU = maxU - minU
  const extentV = maxV - minV
  if (!(extentU > 0) || !(extentV > 0)) {
    throw new SheetOpError(
      'zero-extent',
      'rect',
      `selected faces have zero projected extent on plane ${params.plane}`,
    )
  }

  const flipU = params.flipU === true
  const flipV = params.flipV === true
  const uvByFaceId = new Map<string, Uv[]>()
  faces.forEach((face, faceIndex) => {
    uvByFaceId.set(
      face.id,
      cornersByFace[faceIndex].map((corner: Vec3) => {
        let normU = (corner[uAxis] - minU) / extentU
        if (flipU) normU = 1 - normU
        const normV = (corner[vAxis] - minV) / extentV
        const px = rect.x + normU * (rect.width - 1) + 0.5
        const py =
          rect.y + (flipV ? normV : 1 - normV) * (rect.height - 1) + 0.5
        return { u: px / texture.width, v: py / texture.height }
      }),
    )
  })

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((candidate) => {
        const uvs = uvByFaceId.get(candidate.id)
        return uvs === undefined
          ? candidate
          : { ...candidate, textureId: texture.id, slot: 0, uvs }
      }),
    },
  }

  return {
    document: replacePart(working, nextPart),
    partId: part.id,
    newlyMappedTexture: newlyMapped,
  }
}

/**
 * Numerically transform the UV loops of faces already mapped onto one
 * sheet: scale about the pivot, rotate clockwise quarter turns in
 * screen coords, then translate by integer pixels — all in continuous
 * pixel coords `p = (u·texW−0.5, v·texH−0.5)`, converting back at pixel
 * centres. Every selected face must be arbitrarily mapped onto the
 * same sheet; resulting UVs outside [0,1] reject naming the offenders.
 * Pixels, geometry and corner order are untouched.
 */
export function transformUvDocument(
  working: ProjectDocument,
  params: TransformUvParams,
): { document: ProjectDocument; partId: string } {
  const part = resolvePart(working, params.partId)

  const faces = params.faceIds.map((faceId, faceIndex) =>
    resolveFaceOnPart(working, part, faceId, 'faceIds', faceIndex),
  )

  let sheet: TextureRecord | null = null
  for (const [faceIndex, face] of faces.entries()) {
    if (face.textureId === null) {
      throw new SheetOpError(
        'mismatched-sheet',
        'faceIds',
        `face "${face.id}" is not mapped to a sheet`,
        faceIndex,
      )
    }
    const texture = working.textures.find(
      (candidate) => candidate.id === face.textureId,
    )
    if (texture === undefined) {
      throw new SheetOpError(
        'missing-texture',
        'faceIds',
        `face "${face.id}" references missing texture "${face.textureId}"`,
        faceIndex,
      )
    }
    if (isProjectAtlasTexture(texture) || texture.kind !== 'imported') {
      throw new SheetOpError(
        'mismatched-sheet',
        'faceIds',
        `face "${face.id}" is slot-mapped, not arbitrarily mapped onto a sheet`,
        faceIndex,
      )
    }
    if (sheet === null) {
      sheet = texture
    } else if (sheet.id !== texture.id) {
      throw new SheetOpError(
        'mismatched-sheet',
        'faceIds',
        `face "${face.id}" is mapped to a different sheet than "${sheet.id}"`,
        faceIndex,
      )
    }
  }
  const targetSheet = sheet!

  if (targetSheet.layout?.locked === true) {
    throw new SheetOpError(
      'layout-locked',
      'faceIds',
      `texture "${targetSheet.id}" has a locked paint layout; unlock it before transforming UVs`,
      0,
    )
  }
  // 7t3.1 guard: transforming UVs rotates/scales the sampling frame,
  // which would misalign (and for turns, wrongly orient) the normal
  // layer. Refuse pre-publication; reorientation lands with 7t3.5.
  if (targetSheet.normalMap !== undefined) {
    throw new SheetOpError(
      'normal-map-remap',
      'faceIds',
      `texture "${targetSheet.id}" has a normal map; transforming UVs would misalign its relief. Remove the normal map first (preservation through UV edits arrives in a later release).`,
      0,
    )
  }

  const turns = ((params.quarterTurns % 4) + 4) % 4
  const uvByFaceId = new Map<string, Uv[]>()
  const offenders: string[] = []
  for (const face of faces) {
    const mapped = face as MappedFace
    const uvs = mapped.uvs.map((uv) => {
      const px0 = uv.u * targetSheet.width - 0.5
      const py0 = uv.v * targetSheet.height - 0.5
      let dx = params.scale.x * (px0 - params.pivotPx.x)
      let dy = params.scale.y * (py0 - params.pivotPx.y)
      for (let turn = 0; turn < turns; turn += 1) {
        const nextX = -dy
        const nextY = dx
        dx = nextX
        dy = nextY
      }
      const px = params.pivotPx.x + dx + params.offsetPx.x
      const py = params.pivotPx.y + dy + params.offsetPx.y
      return { u: (px + 0.5) / targetSheet.width, v: (py + 0.5) / targetSheet.height }
    })
    if (
      uvs.some(
        (uv) =>
          !Number.isFinite(uv.u) ||
          !Number.isFinite(uv.v) ||
          uv.u < 0 ||
          uv.u > 1 ||
          uv.v < 0 ||
          uv.v > 1,
      )
    ) {
      offenders.push(face.id)
    }
    uvByFaceId.set(face.id, uvs)
  }

  if (offenders.length > 0) {
    throw new SheetOpError(
      'uv-out-of-bounds',
      'faceIds',
      `transformed UVs leave texture "${targetSheet.id}" for faces: ${offenders.join(', ')}`,
      params.faceIds.indexOf(offenders[0]),
    )
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((candidate) => {
        const uvs = uvByFaceId.get(candidate.id)
        return uvs === undefined
          ? candidate
          : { ...candidate, textureId: targetSheet.id, slot: 0, uvs }
      }),
    },
  }

  return {
    document: replacePart(working, nextPart),
    partId: part.id,
  }
}

function regionsDeepEqual(
  left: ReadonlyArray<SetSheetLayoutParams['regions'][number]>,
  right: ReadonlyArray<SetSheetLayoutParams['regions'][number]>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (region, index) =>
        region.name === right[index].name &&
        region.x === right[index].x &&
        region.y === right[index].y &&
        region.width === right[index].width &&
        region.height === right[index].height,
    )
  )
}

/**
 * Replace one texture's named paint layout (regions + lock flag).
 * `regions: []` with `locked: false` clears the layout field. When the
 * current layout is locked, the only allowed change is a pure unlock:
 * the same regions with `locked: false` — any region change bundled
 * with an unlock, or re-locking with different regions, rejects with
 * `layout-locked`. Re-applying the identical layout is a no-op at the
 * planner/session level (deep-equal document). Region rects must lie
 * inside the texture (`invalid-paint-region`).
 */
export function setSheetLayoutDocument(
  working: ProjectDocument,
  params: SetSheetLayoutParams,
): { document: ProjectDocument; textureId: string } {
  const texture = working.textures.find(
    (candidate) => candidate.id === params.textureId,
  )
  if (texture === undefined) {
    throw new SheetOpError(
      'missing-texture',
      'textureId',
      `unknown texture "${params.textureId}"`,
    )
  }

  params.regions.forEach((region, regionIndex) => {
    if (
      region.x + region.width > texture.width ||
      region.y + region.height > texture.height
    ) {
      throw new SheetOpError(
        'invalid-paint-region',
        'rect',
        `region "${region.name}" lies outside texture "${params.textureId}" (${texture.width}x${texture.height})`,
        undefined,
        regionIndex,
      )
    }
  })

  const current = texture.layout
  if (
    current !== undefined &&
    current.locked === params.locked &&
    regionsDeepEqual(params.regions, current.regions)
  ) {
    return { document: working, textureId: texture.id }
  }
  if (current === undefined && params.regions.length === 0 && params.locked === false) {
    return { document: working, textureId: texture.id }
  }
  if (current?.locked === true) {
    const pureUnlock =
      params.locked === false &&
      regionsDeepEqual(params.regions, current.regions)
    if (!pureUnlock) {
      throw new SheetOpError(
        'layout-locked',
        'textureId',
        `texture "${params.textureId}" has a locked paint layout; unlock it with unchanged regions before editing`,
      )
    }
  }

  const nextLayout: TextureRecord['layout'] =
    params.regions.length === 0 && params.locked === false
      ? undefined
      : {
          regions: params.regions.map((region) => ({ ...region })),
          locked: params.locked,
        }

  return {
    document: {
      ...working,
      textures: working.textures.map((candidate) =>
        candidate.id === texture.id
          ? { ...candidate, layout: nextLayout }
          : candidate,
      ),
    },
    textureId: texture.id,
  }
}
