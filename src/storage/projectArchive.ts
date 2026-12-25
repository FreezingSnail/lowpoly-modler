/**
 * `.lowpoly` archive codec.
 *
 * A project archive is a ZIP containing:
 *
 * ```text
 * project.json
 * textures/<texture-id>.png
 * surfaces/<texture-id>-normal.png   (only when a PNG normal layer exists)
 * surfaces/<texture-id>-height.png   (only when a height layer exists, 7t3.3)
 * ```
 *
 * The manifest is the versioned JSON document produced by
 * `serializeProjectManifest`. Every texture is stored as an 8-bit RGBA PNG so
 * painted pixels survive the round trip byte-for-byte, including imported
 * source images that keep their original dimensions. Version-1 archives remain
 * readable; version 2 adds explicit imported-texture records and animation
 * clips. The decoder validates the ZIP structure, manifest, entry set, image
 * dimensions, and texture metadata before it reconstructs an editable
 * `ProjectDocument`.
 */

import { decode as decodePng, encode as encodePng } from 'fast-png'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { ProjectDocument, ValidationIssue } from '../editor/document'
import {
  ProjectManifestValidationError,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
  type ProjectManifest,
} from './projectManifest'

export const PROJECT_MANIFEST_ENTRY = 'project.json'

export type ProjectArchiveErrorCode =
  | 'invalid-archive'
  | 'missing-manifest'
  | 'invalid-manifest'
  | 'missing-texture'
  | 'unexpected-entry'
  | 'invalid-texture'
  | 'dimension-mismatch'

export class ProjectArchiveError extends Error {
  readonly code: ProjectArchiveErrorCode
  readonly issues: ValidationIssue[]

  constructor(
    code: ProjectArchiveErrorCode,
    message: string,
    issues: ValidationIssue[] = [],
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'ProjectArchiveError'
    this.code = code
    this.issues = issues
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Encode a project and its textures as a `.lowpoly` ZIP payload.
 *
 * Internal helper for the incremental recovery encoder (A16): a caller that
 * already holds canonical encoded texture entries may supply them by archive
 * path so unchanged PNG work is skipped. Missing entries are encoded exactly
 * like the full canonical path, and entry ordering/JSON/PNG options are
 * identical, so an archive built with canonical entries is byte-identical to
 * `encodeProjectArchive`.
 */
export function encodeProjectArchiveFromManifest(
  document: ProjectDocument,
  manifest: ProjectManifest,
  preparedEntries?: ReadonlyMap<string, Uint8Array>,
): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    [PROJECT_MANIFEST_ENTRY]: strToU8(JSON.stringify(manifest, null, 2)),
  }

  for (const texture of document.textures) {
    const imagePath = texturePath(manifest, texture.id)
    entries[imagePath] =
      preparedEntries?.get(imagePath) ??
      encodePng({
        width: texture.width,
        height: texture.height,
        data: texture.pixels,
        channels: 4,
        depth: 8,
      })
    if (texture.normalMap !== undefined) {
      const normalEntry = manifest.textures.find(
        (entry) => entry.id === texture.id,
      )?.normalMap
      if (normalEntry === undefined) {
        throw new Error(
          `normal map for texture "${texture.id}" is missing from the manifest`,
        )
      }
      // Immutable authored source bytes, stored verbatim (RGB/RGBA kept).
      entries[normalEntry.image] =
        preparedEntries?.get(normalEntry.image) ??
        new Uint8Array(texture.normalMap.sourceBytes)
    }
  }

  // Deterministic archive bytes: fflate defaults ZIP mtime to Date.now(),
  // which otherwise varies across 2-second boundaries on identical content.
  return zipSync(entries, { mtime: new Date(1980, 0, 1, 0, 0, 0) })
}

/** Encode a project and its textures as a `.lowpoly` ZIP payload. */
export function encodeProjectArchive(document: ProjectDocument): Uint8Array {
  // Validates the document and drops an invalid project before writing.
  const manifest = serializeProjectManifest(document)
  return encodeProjectArchiveFromManifest(document, manifest)
}

function texturePath(manifest: ProjectManifest, textureId: string): string {
  const texture = manifest.textures.find((entry) => entry.id === textureId)
  if (texture === undefined) {
    throw new Error(`texture "${textureId}" is missing from the manifest`)
  }
  return texture.image
}

function readManifest(entries: Record<string, Uint8Array>): {
  value: unknown
  manifest: ProjectManifest
} {
  const bytes = entries[PROJECT_MANIFEST_ENTRY]
  if (bytes === undefined) {
    throw new ProjectArchiveError(
      'missing-manifest',
      `Project archive is missing ${PROJECT_MANIFEST_ENTRY}.`,
    )
  }

  let value: unknown
  try {
    value = JSON.parse(strFromU8(bytes))
  } catch (error) {
    throw new ProjectArchiveError(
      'invalid-manifest',
      `Project archive has an unreadable ${PROJECT_MANIFEST_ENTRY}: ${describeError(error)}`,
      [],
      { cause: error },
    )
  }

  const issues = validateProjectManifest(value)
  if (issues.length > 0) {
    throw new ProjectArchiveError(
      'invalid-manifest',
      formatManifestError(issues),
      issues,
    )
  }

  return { value, manifest: value as ProjectManifest }
}

function formatManifestError(issues: ValidationIssue[]): string {
  const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
  return `Invalid project manifest:\n${details.join('\n')}`
}

interface DecodedTexture {
  path: string
  pixels: Uint8Array
}

function decodeTexture(
  path: string,
  bytes: Uint8Array,
  declaredWidth: number,
  declaredHeight: number,
  index: number,
): DecodedTexture {
  const issuePath = `textures[${index}].image`

  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(bytes)
  } catch (error) {
    throw new ProjectArchiveError(
      'invalid-texture',
      `Texture "${path}" is not a readable PNG: ${describeError(error)}`,
      [{ path: issuePath, message: 'expected a readable PNG image' }],
      { cause: error },
    )
  }

  if (decoded.depth !== 8) {
    throw new ProjectArchiveError(
      'invalid-texture',
      `Texture "${path}" uses ${decoded.depth}-bit channels; expected an 8-bit PNG.`,
      [{ path: issuePath, message: 'expected an 8-bit PNG' }],
    )
  }

  if (decoded.channels !== 3 && decoded.channels !== 4) {
    throw new ProjectArchiveError(
      'invalid-texture',
      `Texture "${path}" uses ${decoded.channels} colour channels; expected RGB or RGBA.`,
      [{ path: issuePath, message: 'expected an RGB or RGBA PNG' }],
    )
  }

  if (
    decoded.width !== declaredWidth ||
    decoded.height !== declaredHeight
  ) {
    throw new ProjectArchiveError(
      'dimension-mismatch',
      `Texture "${path}" is ${decoded.width}x${decoded.height} but the manifest declares ${declaredWidth}x${declaredHeight}.`,
      [
        {
          path: issuePath,
          message: `expected ${declaredWidth}x${declaredHeight}, received ${decoded.width}x${decoded.height}`,
        },
      ],
    )
  }

  const expectedLength = declaredWidth * declaredHeight * 4
  const decodedLength =
    decoded.width * decoded.height * decoded.channels
  if (decoded.data.length !== decodedLength) {
    throw new ProjectArchiveError(
      'invalid-texture',
      `Texture "${path}" decoded to ${decoded.data.length} bytes; expected ${decodedLength}.`,
      [
        {
          path: issuePath,
          message: `expected ${decodedLength} pixel bytes, received ${decoded.data.length}`,
        },
      ],
    )
  }

  let pixels: Uint8Array
  if (decoded.channels === 4) {
    // fast-png returns a fresh 8-bit Uint8Array for RGBA inputs; keep its
    // buffer instead of copying every texture's pixels a second time.
    pixels =
      decoded.data instanceof Uint8Array
        ? decoded.data
        : new Uint8Array(decoded.data)
  } else {
    // RGB inputs carry no alpha; store them as fully opaque RGBA.
    pixels = new Uint8Array(expectedLength)
    for (let source = 0, target = 0; target < expectedLength; ) {
      pixels[target++] = decoded.data[source++]
      pixels[target++] = decoded.data[source++]
      pixels[target++] = decoded.data[source++]
      pixels[target++] = 255
    }
  }

  if (pixels.length !== expectedLength) {
    throw new ProjectArchiveError(
      'invalid-texture',
      `Texture "${path}" decoded to ${pixels.length} RGBA bytes; expected ${expectedLength}.`,
      [
        {
          path: issuePath,
          message: `expected ${expectedLength} RGBA bytes, received ${pixels.length}`,
        },
      ],
    )
  }

  return { path, pixels }
}

/**
 * Decode a `.lowpoly` ZIP payload into a validated, editable document.
 *
 * Throws `ProjectArchiveError` with a stable `code` for damaged archives,
 * missing or unexpected entries, unreadable images, dimension mismatches, and
 * invalid manifests (including unsupported versions).
 */
export function decodeProjectArchive(bytes: Uint8Array): ProjectDocument {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new ProjectArchiveError(
      'invalid-archive',
      'Project archive is empty or not a ZIP payload.',
    )
  }

  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes)
  } catch (error) {
    throw new ProjectArchiveError(
      'invalid-archive',
      `Project archive is not a readable ZIP: ${describeError(error)}`,
      [],
      { cause: error },
    )
  }

  const { value, manifest } = readManifest(entries)

  const expected = new Set<string>([
    PROJECT_MANIFEST_ENTRY,
    ...manifest.textures.map((texture) => texture.image),
    ...manifest.textures.flatMap((texture) =>
      texture.normalMap === undefined ? [] : [texture.normalMap.image],
    ),
  ])
  const actual = Object.keys(entries).filter(
    (path) => !path.endsWith('/'),
  )

  for (const path of actual) {
    if (!expected.has(path)) {
      throw new ProjectArchiveError(
        'unexpected-entry',
        `Project archive contains unexpected entry "${path}".`,
        [{ path, message: 'archive entry is not referenced by the manifest' }],
      )
    }
  }

  const pixelsByPath = new Map<string, Uint8Array>()
  manifest.textures.forEach((texture, index) => {
    const image = entries[texture.image]
    if (image === undefined) {
      throw new ProjectArchiveError(
        'missing-texture',
        `Project archive is missing texture image "${texture.image}" declared by the manifest.`,
        [
          {
            path: `textures[${index}].image`,
            message: `archive entry "${texture.image}" is missing`,
          },
        ],
      )
    }

    const decoded = decodeTexture(
      texture.image,
      image,
      texture.width,
      texture.height,
      index,
    )
    pixelsByPath.set(decoded.path, decoded.pixels)
  })

  const normalBytesByPath = new Map<string, Uint8Array>()
  manifest.textures.forEach((texture, index) => {
    if (texture.normalMap === undefined) {
      return
    }
    const image = entries[texture.normalMap.image]
    const issuePath = `textures[${index}].normalMap.image`
    if (image === undefined) {
      throw new ProjectArchiveError(
        'missing-texture',
        `Project archive is missing normal map image "${texture.normalMap.image}" declared by the manifest for texture "${texture.id}".`,
        [
          {
            path: issuePath,
            message: `archive entry "${texture.normalMap.image}" is missing`,
          },
        ],
      )
    }
    let decoded: ReturnType<typeof decodePng>
    try {
      decoded = decodePng(image)
    } catch (error) {
      throw new ProjectArchiveError(
        'invalid-texture',
        `Normal map "${texture.normalMap.image}" is not a readable PNG: ${describeError(error)}`,
        [{ path: issuePath, message: 'expected a readable PNG normal map' }],
        { cause: error },
      )
    }
    if (decoded.depth !== 8) {
      throw new ProjectArchiveError(
        'invalid-texture',
        `Normal map "${texture.normalMap.image}" uses ${decoded.depth}-bit channels; expected an 8-bit PNG.`,
        [{ path: issuePath, message: 'expected an 8-bit PNG normal map' }],
      )
    }
    if (texture.normalMap.kind === 'height') {
      if (decoded.channels !== 1) {
        throw new ProjectArchiveError(
          'invalid-texture',
          `Height map "${texture.normalMap.image}" uses ${decoded.channels} colour channels; expected a single-channel grayscale PNG.`,
          [
            {
              path: issuePath,
              message: 'expected a single-channel grayscale PNG height map',
            },
          ],
        )
      }
    } else if (decoded.channels !== 3 && decoded.channels !== 4) {
      throw new ProjectArchiveError(
        'invalid-texture',
        `Normal map "${texture.normalMap.image}" uses ${decoded.channels} colour channels; expected RGB or RGBA.`,
        [{ path: issuePath, message: 'expected an RGB or RGBA PNG normal map' }],
      )
    }
    if (
      decoded.width !== texture.normalMap.width ||
      decoded.height !== texture.normalMap.height
    ) {
      throw new ProjectArchiveError(
        'dimension-mismatch',
        `Normal map "${texture.normalMap.image}" is ${decoded.width}x${decoded.height} but the manifest declares ${texture.normalMap.width}x${texture.normalMap.height}.`,
        [
          {
            path: issuePath,
            message: `expected ${texture.normalMap.width}x${texture.normalMap.height}, received ${decoded.width}x${decoded.height}`,
          },
        ],
      )
    }
    // Keep the declared source bytes verbatim (alpha, if any, is ignored
    // later at decode-for-render time; the archive never rewrites them).
    normalBytesByPath.set(texture.normalMap.image, new Uint8Array(image))
  })

  let document: ProjectDocument
  try {
    document = parseProjectManifest(
      value,
      (imagePath) => {
        const pixels = pixelsByPath.get(imagePath)
        if (pixels === undefined) {
          throw new Error(`archive entry "${imagePath}" is missing`)
        }
        return pixels
      },
      (imagePath) => {
        const bytes = normalBytesByPath.get(imagePath)
        if (bytes === undefined) {
          throw new Error(`archive entry "${imagePath}" is missing`)
        }
        return bytes
      },
    )
  } catch (error) {
    if (error instanceof ProjectManifestValidationError) {
      throw new ProjectArchiveError(
        'invalid-manifest',
        formatManifestError(error.issues),
        error.issues,
        { cause: error },
      )
    }
    throw error
  }

  return document
}
