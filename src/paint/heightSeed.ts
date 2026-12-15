/**
 * Seed editable height from existing colour paint (7t3.4).
 *
 * Deterministic luminance conversion of one page's RGBA colour bytes into
 * the page's single-channel height layer (neutral 128 = flat, see
 * `heightMap.ts`). The conversion is a pure snapshot: it reads colour once,
 * at preview/apply time, and stores plain height bytes. Later colour edits
 * therefore never move seeded height, and height edits never touch colour.
 *
 * Conversion (frozen): Rec. 601 luma with integer weights
 * `lum = round((299*R + 587*G + 114*B) / 1000)` in [0, 255]; with `invert`,
 * the seeded value is `255 - lum`. Texels with alpha 0 are transparent gaps:
 * their colour is ignored and their previous height is retained verbatim
 * (neutral 128 when the page has no height layer yet). Alpha > 0 uses the
 * stored RGB as-is (no premultiplication changes). Same inputs always
 * produce byte-identical PNG output.
 *
 * Scope: the whole page, one mapped face's UV coverage (the UI's selected
 * region), or an explicit texel rect. Height outside the scope is retained
 * exactly when a height layer already exists; with no layer it starts
 * neutral, and when the page carries an imported PNG normal map the seeded
 * height replaces that layer entirely (outside scope becomes neutral) —
 * previews state this and only an explicit, pinned Apply performs it, as
 * one undo step. Cancel (never calling the pinned handler) leaves the
 * previous source bytes untouched.
 */

import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  type ProjectDocument,
  type TextureHeightMap,
  type TextureRecord,
} from '../editor/document'
import type { PartViewState } from '../editor/editability'
import {
  facePaintCoverage,
  findMappedFace,
  pointInPolygon,
} from './fillFace'
import {
  HEIGHT_NEUTRAL_VALUE,
  createNeutralHeightPixels,
  encodeHeightMapPng,
  heightPixelsOf,
} from './heightMap'
import {
  commitPinnedNormalMapEdit,
  type NormalMapCommitPin,
  type NormalMapSessionLike,
} from './normalMap'
import {
  containsPixel,
  imagePixelRect,
  intersectPixelRects,
  type PixelRect,
} from './pixelCoordinates'

/** Documented Rec. 601 luma weights (per-mille) for the colour seed. */
export const HEIGHT_SEED_LUMINANCE_WEIGHTS = { r: 299, g: 587, b: 114 } as const

/** Deterministic luma of one opaque RGB texel, in [0, 255]. */
export function heightSeedLuminance(r: number, g: number, b: number): number {
  const { r: wr, g: wg, b: wb } = HEIGHT_SEED_LUMINANCE_WEIGHTS
  return Math.round((wr * r + wg * g + wb * b) / 1000)
}

export type HeightSeedScope =
  | { kind: 'page' }
  | { kind: 'face'; faceId: string }
  | { kind: 'rect'; rect: PixelRect }

export interface HeightSeedRequest {
  textureId: string
  scope: HeightSeedScope
  invert?: boolean
}

export type HeightSeedPreviousKind = 'none' | 'height' | 'png'

export interface HeightSeedSummary {
  textureId: string
  invert: boolean
  /** Source-kind being read: always the page's colour paint. */
  sourceKind: 'color'
  previousKind: HeightSeedPreviousKind
  /** True when Apply discards an imported PNG normal map on this page. */
  replacesImportedPng: boolean
  scopeKind: HeightSeedScope['kind']
  faceId: string | null
  /** Bounding rect of the scope texels (clipped to the page), or null. */
  rect: PixelRect | null
  /** Texels in scope whose colour will seed height (alpha > 0). */
  texelCount: number
  /** In-scope transparent (alpha 0) texels skipped; height retained. */
  transparentCount: number
  /** Page texels outside scope; their height is retained as-is. */
  outsideCount: number
}

export interface HeightSeedPreview {
  summary: HeightSeedSummary
  /** Full-page seeded height pixels (discarded copy, never published). */
  pixels: Uint8Array
  /** Preview document carrying the seeded layer (colour buffer shared). */
  document: ProjectDocument
}

function validateStrength(strength: number): number {
  if (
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

function previousKindOf(texture: TextureRecord): HeightSeedPreviousKind {
  return texture.normalMap?.kind ?? 'none'
}

/**
 * Scope membership predicate for one page. Page = every texel; rect = the
 * clipped rect; face = the face's UV-coverage polygon (same coverage the
 * height fill uses). Throws for unknown/mismatched faces.
 */
interface ResolvedSeedScope {
  contains: (x: number, y: number) => boolean
  rect: PixelRect | null
  faceId: string | null
}

function scopeContains(
  document: ProjectDocument,
  texture: TextureRecord,
  scope: HeightSeedScope,
): ResolvedSeedScope {
  if (scope.kind === 'page') {
    return {
      contains: () => true,
      rect: imagePixelRect(texture.width, texture.height),
      faceId: null,
    }
  }
  if (scope.kind === 'rect') {
    const clipped = intersectPixelRects(scope.rect, imagePixelRect(texture.width, texture.height))
    if (clipped === null) {
      return { contains: () => false, rect: null, faceId: null }
    }
    return {
      contains: (x: number, y: number) => containsPixel(clipped, { x, y }),
      rect: clipped,
      faceId: null,
    }
  }
  const face = findMappedFace(document, scope.faceId)
  if (face === null) {
    throw new Error(`Height seed rejected: unknown or unmapped face "${scope.faceId}".`)
  }
  if (face.textureId !== texture.id) {
    throw new Error(
      `Height seed rejected: face "${scope.faceId}" does not use paint page "${texture.id}".`,
    )
  }
  const coverage = facePaintCoverage(texture, face)
  if (coverage === null) {
    throw new Error(
      `Height seed rejected: face "${scope.faceId}" has no paint coverage on page "${texture.id}".`,
    )
  }
  const { bounds, polygon } = coverage
  return {
    contains: (x: number, y: number) =>
      containsPixel(bounds, { x, y }) &&
      pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon),
    rect: { ...bounds },
    faceId: face.id,
  }
}

/**
 * Compute the seeded full-page height field without publishing anything.
 * Existing height outside scope (and in transparent gaps) is retained;
 * a missing or PNG layer starts from neutral height. Colour bytes are
 * only read. Throws for unknown pages, bad scopes and empty scopes.
 */
export function previewHeightSeed(
  document: ProjectDocument,
  request: HeightSeedRequest,
): HeightSeedPreview {
  const texture = document.textures.find((candidate) => candidate.id === request.textureId)
  if (texture === undefined) {
    throw new Error(`Height seed rejected: unknown paint page "${request.textureId}".`)
  }
  if (texture.pixels.length !== texture.width * texture.height * 4) {
    throw new Error(
      `Height seed rejected: paint page "${texture.id}" colour data does not match its ${texture.width}x${texture.height} dimensions.`,
    )
  }
  const invert = request.invert === true
  const previousKind = previousKindOf(texture)
  const retained =
    previousKind === 'height'
      ? heightPixelsOf(texture) ??
        createNeutralHeightPixels(texture.width, texture.height)
      : createNeutralHeightPixels(texture.width, texture.height)
  const pixels = new Uint8Array(retained)
  const scope: ResolvedSeedScope = scopeContains(document, texture, request.scope)
  let texelCount = 0
  let transparentCount = 0
  let minX = texture.width
  let minY = texture.height
  let maxX = -1
  let maxY = -1
  if (scope.rect !== null) {
    for (let y = scope.rect.y; y < scope.rect.y + scope.rect.height; y += 1) {
      for (let x: number = scope.rect.x; x < scope.rect.x + scope.rect.width; x += 1) {
        if (!scope.contains(x, y)) continue
        const offset = y * texture.width + x
        const colorOffset = offset * 4
        if (texture.pixels[colorOffset + 3] === 0) {
          transparentCount += 1
          continue
        }
        texelCount += 1
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        const lum = heightSeedLuminance(
          texture.pixels[colorOffset]!,
          texture.pixels[colorOffset + 1]!,
          texture.pixels[colorOffset + 2]!,
        )
        pixels[offset] = invert ? 255 - lum : lum
      }
    }
  }
  if (texelCount + transparentCount === 0) {
    throw new Error(
      `Height seed rejected: the selected scope contains no texels on paint page "${texture.id}". Choose the whole page or an on-page region.`,
    )
  }
  const summary: HeightSeedSummary = {
    textureId: texture.id,
    invert,
    sourceKind: 'color',
    previousKind,
    replacesImportedPng: previousKind === 'png',
    scopeKind: request.scope.kind,
    faceId: scope.faceId,
    rect:
      maxX === -1
        ? scope.rect
        : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    texelCount,
    transparentCount,
    outsideCount: texture.width * texture.height - texelCount - transparentCount,
  }
  const previous = texture.normalMap
  const layer: TextureHeightMap = {
    kind: 'height',
    enabled: previous?.enabled ?? true,
    strength: validateStrength(
      previous?.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
    ),
    sourceBytes: encodeHeightMapPng(pixels, texture.width, texture.height),
    width: texture.width,
    height: texture.height,
  }
  const textures = document.textures.map((candidate) =>
    candidate.id === texture.id ? { ...candidate, normalMap: layer } : candidate,
  )
  return { summary, pixels, document: { ...document, textures } }
}

/**
 * Pure seed edit: returns a new snapshot whose height layer is seeded from
 * colour in scope. Recomputes from the given document, so a pinned caller
 * always seeds the colour that is current at commit (never a stale copy).
 */
export function seedHeightInDocument(
  document: ProjectDocument,
  request: HeightSeedRequest,
): ProjectDocument {
  return previewHeightSeed(document, request).document
}

export interface HeightSeedSessionHandlers {
  onSeedHeightFromColor: (
    pin: NormalMapCommitPin,
    request: Omit<HeightSeedRequest, 'textureId'> & { textureId?: string },
  ) => string | null
}

/**
 * Pinned, lock-checked seed commit: re-verifies revision, generation,
 * page and shared locks inside one session edit (one undo step), then
 * recomputes the seed from the current colour. Stale pins throw before
 * anything is staged, leaving document and history untouched. Cancelling
 * a preview simply never calls this handler.
 */
export function createHeightSeedSessionHandlers(
  session: NormalMapSessionLike,
  getViewState: () => PartViewState | undefined,
): HeightSeedSessionHandlers {
  return {
    onSeedHeightFromColor: (pin, request) => {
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
            (document) =>
              seedHeightInDocument(document, {
                ...request,
                textureId: request.textureId ?? pin.textureId,
              }),
          ),
        )
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
  }
}

/** Human-readable overwrite disclosure for the seed preview (UI + tests). */
export function describeHeightSeedReplacement(summary: HeightSeedSummary): string {
  const scope =
    summary.scopeKind === 'page'
      ? 'the whole page'
      : summary.scopeKind === 'face'
        ? `selected face "${summary.faceId ?? ''}"`
        : summary.rect !== null
          ? `region x${summary.rect.x} y${summary.rect.y} ${summary.rect.width}x${summary.rect.height}`
          : 'the selected region'
  const base = `Seed height from colour paint on page "${summary.textureId}" — scope: ${scope}${summary.invert ? ' (inverted)' : ''}; ${summary.texelCount} texel(s) seeded`
  if (summary.previousKind === 'png') {
    return `${base}. This replaces the imported PNG normal map on this page entirely; height outside the scope becomes neutral (${HEIGHT_NEUTRAL_VALUE}).`
  }
  if (summary.previousKind === 'height') {
    return `${base}. Existing height outside the scope (and in transparent gaps) is retained.`
  }
  return `${base}. Creates a height layer; height outside the scope starts neutral (${HEIGHT_NEUTRAL_VALUE}).`
}
