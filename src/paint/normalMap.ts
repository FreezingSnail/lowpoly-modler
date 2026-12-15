/**
 * Optional tangent-space normal PNG layer for one paint page (7t3.1).
 *
 * Pure document operations behind the minimal Paint import/remove actions:
 * {@link assignNormalMap} validates an 8-bit RGB/RGBA PNG against the target
 * page dimensions (alpha disregarded) and returns a new snapshot carrying
 * the immutable source bytes; {@link removeNormalMap} strips the layer.
 * Every rejection throws before any snapshot exists, so a failed import
 * leaves the document, history and the previous layer untouched (atomic).
 *
 * Preservation through copying, resize, packing and UV transforms
 * lands in 7t3.5 (`reliefTransform`, `copyPart`, `resizeTexture`,
 * `packTextureSheet`, `sheetOps`); the destructive weld bake still
 * refuses preflight in `weldSurfaceBake`.
 */

import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  hasPngSignature,
  type ProjectDocument,
  type TextureNormalMap,
  type TextureRecord,
} from '../editor/document'
import {
  isPartEditable,
  type PartViewState,
} from '../editor/editability'

export interface DecodedNormalMapPng {
  width: number
  height: number
  /** Source channels: 3 (RGB) or 4 (RGBA, alpha disregarded). */
  channels: 3 | 4
  /** Fresh RGBA bytes (alpha forced opaque; RGB verbatim). */
  pixels: Uint8Array
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Decode and validate one normal-map PNG against a page size. Accepts 8-bit
 * RGB and RGBA (alpha ignored); rejects corrupt bytes, other depths/channel
 * counts and dimension mismatches with an actionable message.
 */
export function decodeNormalMapPng(
  bytes: Uint8Array,
  expected: { width: number; height: number },
): DecodedNormalMapPng {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(
      'Normal map import rejected: no PNG data was provided. Choose an 8-bit RGB or RGBA PNG normal map.',
    )
  }
  if (!hasPngSignature(bytes)) {
    throw new Error(
      'Normal map import rejected: the selected file is not a PNG image. Choose an 8-bit RGB or RGBA PNG normal map.',
    )
  }
  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(bytes)
  } catch (error) {
    throw new Error(
      `Normal map import rejected: the PNG could not be decoded (${describeError(error)}). The previous normal map was kept.`,
    )
  }
  if (decoded.depth !== 8) {
    throw new Error(
      `Normal map import rejected: the PNG uses ${decoded.depth}-bit channels; expected an 8-bit RGB or RGBA normal map.`,
    )
  }
  if (decoded.channels !== 3 && decoded.channels !== 4) {
    throw new Error(
      `Normal map import rejected: the PNG uses ${decoded.channels} channels; expected RGB or RGBA (alpha is ignored).`,
    )
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw new Error(
      `Normal map import rejected: the PNG is ${decoded.width}x${decoded.height} but the paint page is ${expected.width}x${expected.height}. Normal maps must match the page dimensions exactly.`,
    )
  }
  const expectedLength = decoded.width * decoded.height * decoded.channels
  if (decoded.data.length !== expectedLength) {
    throw new Error(
      `Normal map import rejected: the PNG decoded to ${decoded.data.length} bytes; expected ${expectedLength}.`,
    )
  }
  let pixels: Uint8Array
  if (decoded.channels === 4) {
    pixels = new Uint8Array(decoded.data)
    for (let offset = 3; offset < pixels.length; offset += 4) {
      pixels[offset] = 255
    }
  } else {
    pixels = new Uint8Array(decoded.width * decoded.height * 4)
    for (let source = 0, target = 0; target < pixels.length; ) {
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = 255
    }
  }
  return {
    width: decoded.width,
    height: decoded.height,
    channels: decoded.channels as 3 | 4,
    pixels,
  }
}

/**
 * Normalize one DirectX-convention normal PNG to canonical OpenGL storage:
 * decode, invert the green channel exactly once, and re-encode as RGB.
 * Callers invoke this ONLY when the user explicitly requests DirectX input
 * handling; the default import path stores bytes verbatim.
 */
export function normalizeDirectXNormalMapBytes(
  bytes: Uint8Array,
  expected: { width: number; height: number },
): Uint8Array {
  const decoded = decodeNormalMapPng(bytes, expected)
  const data = new Uint8Array(decoded.width * decoded.height * 3)
  for (
    let source = 0, target = 0;
    target < data.length;
  ) {
    data[target++] = decoded.pixels[source++]!
    data[target++] = 255 - decoded.pixels[source++]!
    data[target++] = decoded.pixels[source++]!
    source += 1 // skip forced-opaque alpha
  }
  return encodePng({
    width: decoded.width,
    height: decoded.height,
    data,
    channels: 3,
    depth: 8,
  })
}

function validateStrength(strength: number): number {
  if (
    typeof strength !== 'number' ||
    !Number.isFinite(strength) ||
    strength < TEXTURE_NORMAL_MAP_MIN_STRENGTH ||
    strength > TEXTURE_NORMAL_MAP_MAX_STRENGTH
  ) {
    throw new Error(
      `Normal map strength must be a finite number in [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}], received ${strength}.`,
    )
  }
  return strength
}

function replaceTexture(
  document: ProjectDocument,
  textureId: string,
  replace: (texture: TextureRecord) => TextureRecord,
): ProjectDocument {
  const index = document.textures.findIndex(
    (candidate) => candidate.id === textureId,
  )
  if (index === -1) {
    throw new Error(
      `Normal map edit rejected: unknown paint page "${textureId}".`,
    )
  }
  const textures = document.textures.slice()
  textures[index] = replace(textures[index]!)
  return { ...document, textures }
}

/**
 * Assign (or replace) the normal layer of one page from PNG bytes.
 * Dimensions must match the page; the stored bytes are a private copy.
 * Strength defaults to 1 and must be finite in [0, 4].
 */
export function assignNormalMap(
  document: ProjectDocument,
  textureId: string,
  bytes: Uint8Array,
  options?: { strength?: number; enabled?: boolean; directXInput?: boolean },
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map import rejected: unknown paint page "${textureId}".`,
    )
  }
  // DirectX input is normalized only on explicit request (7t3.2): invert
  // green once so the stored bytes stay canonical OpenGL.
  const storedBytes =
    options?.directXInput === true
      ? normalizeDirectXNormalMapBytes(bytes, texture)
      : bytes
  const decoded = decodeNormalMapPng(storedBytes, texture)
  const strength = validateStrength(
    options?.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  )
  const normalMap: TextureNormalMap = {
    kind: 'png',
    enabled: options?.enabled ?? true,
    strength,
    sourceBytes: new Uint8Array(storedBytes),
    width: decoded.width,
    height: decoded.height,
  }
  return replaceTexture(document, textureId, (candidate) => ({
    ...candidate,
    normalMap,
  }))
}

/** Remove the normal layer of one page (no-op snapshot when absent). */
export function removeNormalMap(
  document: ProjectDocument,
  textureId: string,
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map removal rejected: unknown paint page "${textureId}".`,
    )
  }
  if (texture.normalMap === undefined) {
    return document
  }
  return replaceTexture(document, textureId, (candidate) => {
    const { normalMap: _removed, ...rest } = candidate
    return rest
  })
}

/** Enable/disable one page's normal layer without touching its bytes. */
export function setNormalMapEnabled(
  document: ProjectDocument,
  textureId: string,
  enabled: boolean,
): ProjectDocument {
  return replaceTexture(document, textureId, (candidate) => {
    if (candidate.normalMap === undefined) {
      throw new Error(
        `Normal map edit rejected: paint page "${textureId}" has no normal map to ${
          enabled ? 'enable' : 'disable'
        }.`,
      )
    }
    return {
      ...candidate,
      normalMap: { ...candidate.normalMap, enabled },
    }
  })
}

/** Set one page's normal strength (finite, [0, 4]) without touching bytes. */
export function setNormalMapStrength(
  document: ProjectDocument,
  textureId: string,
  strength: number,
): ProjectDocument {
  const valid = validateStrength(strength)
  return replaceTexture(document, textureId, (candidate) => {
    if (candidate.normalMap === undefined) {
      throw new Error(
        `Normal map edit rejected: paint page "${textureId}" has no normal map to restyle.`,
      )
    }
    return {
      ...candidate,
      normalMap: { ...candidate.normalMap, strength: valid },
    }
  })
}

/** One part referencing a paint page, for shared-use disclosure (7t3.2). */
export interface NormalMapReferencedPart {
  partId: string
  name: string
  faceCount: number
  /** False when the part is hidden or locked in the given view state. */
  editable: boolean
}

/**
 * Every part with at least one face mapped into `textureId`, in document
 * order. A normal edit on the page affects all of them, so the UI discloses
 * this list before editing and the commit pin guards the same set.
 */
export function referencedPartsForTexturePage(
  document: ProjectDocument,
  textureId: string,
  viewState?: PartViewState,
): NormalMapReferencedPart[] {
  const referenced: NormalMapReferencedPart[] = []
  for (const part of document.parts) {
    let faceCount = 0
    for (const face of part.mesh.faces) {
      if (face.textureId === textureId) faceCount += 1
    }
    if (faceCount > 0) {
      referenced.push({
        partId: part.id,
        name: part.name,
        faceCount,
        editable:
          viewState === undefined || isPartEditable(part.id, viewState),
      })
    }
  }
  return referenced
}

/**
 * Commit pin captured when an asynchronous file selection (or a control
 * gesture) starts: the exact revision, project generation, target page
 * and referencing-part set it was made against. Committing against a
 * different revision/generation/page set rejects atomically.
 */
export interface NormalMapCommitPin {
  textureId: string
  revision: number
  generation: number
  referencedPartIds: readonly string[]
}

function describeBlockedParts(
  referenced: readonly NormalMapReferencedPart[],
): string {
  return referenced
    .filter((part) => !part.editable)
    .map((part) => `"${part.name}"`)
    .join(', ')
}

/**
 * Pin one normal-map edit to the current revision/generation and the
 * page's referencing parts. Throws (before anything is staged) when the
 * page is unknown or any referencing part is hidden/locked, so protected
 * parts are never edited through a shared page.
 */
export function pinNormalMapCommit(input: {
  document: ProjectDocument
  textureId: string
  revision: number
  generation: number
  viewState?: PartViewState
}): NormalMapCommitPin {
  const texture = input.document.textures.find(
    (candidate) => candidate.id === input.textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map edit rejected: unknown paint page "${input.textureId}".`,
    )
  }
  const referenced = referencedPartsForTexturePage(
    input.document,
    input.textureId,
    input.viewState,
  )
  const blocked = describeBlockedParts(referenced)
  if (blocked !== '') {
    throw new Error(
      `Normal map edit rejected: paint page "${input.textureId}" is shared with inaccessible part(s) ${blocked}. Unlock or show them before editing this page.`,
    )
  }
  return {
    textureId: input.textureId,
    revision: input.revision,
    generation: input.generation,
    referencedPartIds: referenced.map((part) => part.partId),
  }
}

/**
 * Verify a pin still describes the open project at commit time. Any
 * drift — project replaced (generation), any edit since selection
 * (revision), the page gone, the referencing set changed, or a
 * referencing part since locked/hidden — throws and the caller must not
 * publish anything.
 */
export function assertNormalMapCommitCurrent(
  pin: NormalMapCommitPin,
  current: {
    document: ProjectDocument
    revision: number
    generation: number
    viewState?: PartViewState
  },
): void {
  if (current.generation !== pin.generation) {
    throw new Error(
      'Normal map edit rejected: the project changed since this file was selected (stale selection). Choose the file again.',
    )
  }
  if (current.revision !== pin.revision) {
    throw new Error(
      'Normal map edit rejected: the project changed since this file was selected (stale selection). Choose the file again.',
    )
  }
  const texture = current.document.textures.find(
    (candidate) => candidate.id === pin.textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map edit rejected: paint page "${pin.textureId}" no longer exists. The previous normal map was kept.`,
    )
  }
  const referenced = referencedPartsForTexturePage(
    current.document,
    pin.textureId,
    current.viewState,
  )
  const referencedIds = referenced.map((part) => part.partId)
  const sameSet =
    referencedIds.length === pin.referencedPartIds.length &&
    referencedIds.every((partId) => pin.referencedPartIds.includes(partId))
  if (!sameSet) {
    throw new Error(
      'Normal map edit rejected: the parts using this paint page changed since selection. Review the shared parts and try again.',
    )
  }
  const blocked = describeBlockedParts(referenced)
  if (blocked !== '') {
    throw new Error(
      `Normal map edit rejected: paint page "${pin.textureId}" is shared with inaccessible part(s) ${blocked}. Unlock or show them before editing this page.`,
    )
  }
}

/**
 * Run one pure normal-map operation against the current document only
 * when `pin` is still current. Throws before any snapshot exists when
 * the pin is stale, so document and history stay untouched.
 */
export function commitPinnedNormalMapEdit(
  pin: NormalMapCommitPin,
  current: {
    document: ProjectDocument
    revision: number
    generation: number
    viewState?: PartViewState
  },
  operation: (document: ProjectDocument) => ProjectDocument,
): ProjectDocument {
  assertNormalMapCommitCurrent(pin, current)
  return operation(current.document)
}

/** Minimal session surface the normal-map handlers need (EditorSession). */
export interface NormalMapSessionLike {
  readonly revision: number
  readonly generation: number
  apply: (edit: (document: ProjectDocument) => ProjectDocument) => boolean
}

export interface NormalMapSessionHandlers {
  onAssignNormalMap: (
    pin: NormalMapCommitPin,
    bytes: Uint8Array,
    options?: {
      directXInput?: boolean
      strength?: number
      enabled?: boolean
    },
  ) => string | null
  onRemoveNormalMap: (pin: NormalMapCommitPin) => string | null
  onSetNormalMapEnabled: (
    pin: NormalMapCommitPin,
    enabled: boolean,
  ) => string | null
  onSetNormalMapStrength: (
    pin: NormalMapCommitPin,
    strength: number,
  ) => string | null
}

/**
 * The one pinned, lock-checked handler set shared by the App and tests:
 * every operation re-verifies revision, generation, target page and
 * shared locks at commit inside the session edit, and returns the
 * rejection message (or null) without dirtying the project on failure.
 * Cancelling a staged selection never calls these handlers at all.
 */
export function createNormalMapSessionHandlers(
  session: NormalMapSessionLike,
  getViewState: () => PartViewState | undefined,
): NormalMapSessionHandlers {
  const run = (
    pin: NormalMapCommitPin,
    operation: (document: ProjectDocument) => ProjectDocument,
  ): string | null => {
    try {
      session.apply((current) =>
        commitPinnedNormalMapEdit(
          pin,
          {
            document: current,
            revision: session.revision,
            generation: session.generation,
            viewState: getViewState(),
          },
          operation,
        ),
      )
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  return {
    onAssignNormalMap: (pin, bytes, options) =>
      run(pin, (document) =>
        assignNormalMap(document, pin.textureId, bytes, options),
      ),
    onRemoveNormalMap: (pin) =>
      run(pin, (document) => removeNormalMap(document, pin.textureId)),
    onSetNormalMapEnabled: (pin, enabled) =>
      run(pin, (document) =>
        setNormalMapEnabled(document, pin.textureId, enabled),
      ),
    onSetNormalMapStrength: (pin, strength) =>
      run(pin, (document) =>
        setNormalMapStrength(document, pin.textureId, strength),
      ),
  }
}
