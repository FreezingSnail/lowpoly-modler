import type { ProjectDocument, Rgba } from '../editor/document'

export const MAX_SOLID_PALETTE_MAPPINGS = 64
export const MAX_SOLID_PALETTE_FACES = 4096
export const MAX_SOLID_PALETTE_WINDOWS = 256

export interface SolidPaletteMapping {
  from: Rgba
  to: Rgba
}

export interface SolidPaletteInventoryEntry {
  color: Rgba
  eligibleFaceCount: number
  partIds: string[]
}

export interface SolidPaletteInventory {
  colors: SolidPaletteInventoryEntry[]
  examinedFaceCount: number
  protectedFaceCount: number
  exclusions: { mapped: number; materialBound: number; alpha: number }
  partTotals: Array<{ partId: string; eligible: number; protected: number }>
}

const colorKey = (color: Rgba): string => color.join(',')

/** Validate an exact, simultaneous opaque RGBA lookup table. */
export function solidPaletteLookup(mappings: readonly SolidPaletteMapping[]): Map<string, Rgba> {
  if (mappings.length < 1 || mappings.length > MAX_SOLID_PALETTE_MAPPINGS) {
    throw new RangeError(`palette mappings must contain 1-${MAX_SOLID_PALETTE_MAPPINGS} entries`)
  }
  const lookup = new Map<string, Rgba>()
  for (const [index, mapping] of mappings.entries()) {
    for (const [name, color] of [['from', mapping.from], ['to', mapping.to]] as const) {
      if (!Array.isArray(color) || color.length !== 4 || color.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) {
        throw new TypeError(`mappings[${index}].${name} must be an RGBA byte tuple`)
      }
      if (color[3] !== 255) throw new TypeError(`mappings[${index}].${name} must be opaque`)
    }
    const key = colorKey(mapping.from)
    if (lookup.has(key)) throw new TypeError(`duplicate palette source ${key}`)
    lookup.set(key, [...mapping.to] as Rgba)
  }
  return lookup
}

/** Build a C2 byte table from pinned originals; each channel is rounded once. */
export function buildRelativeBrightnessMappings(
  originals: readonly Rgba[],
  gain: number,
  offset: number,
): SolidPaletteMapping[] {
  if (!Number.isFinite(gain) || gain < 0 || gain > 4) throw new RangeError('gain must be finite and within 0-4')
  if (!Number.isFinite(offset) || offset < -255 || offset > 255) throw new RangeError('offset must be finite and within -255..255')
  const unique = new Map<string, Rgba>()
  for (const color of originals) {
    if (color.length !== 4 || color.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) throw new TypeError('original colors must be RGBA byte tuples')
    unique.set(colorKey(color), color)
  }
  return [...unique.values()].sort((a, b) => colorKey(a).localeCompare(colorKey(b))).map((from) => ({
    from: [...from] as Rgba,
    to: [
      Math.max(0, Math.min(255, Math.round(from[0] * gain + offset))),
      Math.max(0, Math.min(255, Math.round(from[1] * gain + offset))),
      Math.max(0, Math.min(255, Math.round(from[2] * gain + offset))),
      from[3],
    ],
  }))
}

export function solidPaletteWindows(faceCount: number): Array<{ start: number; end: number }> {
  if (!Number.isSafeInteger(faceCount) || faceCount < 0) throw new RangeError('face count must be a nonnegative safe integer')
  const count = Math.max(1, Math.ceil(faceCount / MAX_SOLID_PALETTE_FACES))
  if (count > MAX_SOLID_PALETTE_WINDOWS) throw new RangeError('part exceeds the 256-window atomic palette limit')
  return Array.from({ length: count }, (_, index) => ({
    start: index * MAX_SOLID_PALETTE_FACES,
    end: index * MAX_SOLID_PALETTE_FACES + MAX_SOLID_PALETTE_FACES - 1,
  }))
}

/** Build stable original-color counts. Mapped, material-bound and alpha faces stay protected. */
export function inspectSolidPalette(document: ProjectDocument): SolidPaletteInventory {
  const colors = new Map<string, { color: Rgba; eligibleFaceCount: number; partIds: Set<string> }>()
  const exclusions = { mapped: 0, materialBound: 0, alpha: 0 }
  const partTotals: SolidPaletteInventory['partTotals'] = []
  let examinedFaceCount = 0
  for (const part of document.parts) {
    let eligible = 0
    let protectedCount = 0
    for (const face of part.mesh.faces) {
      examinedFaceCount += 1
      if (face.textureId !== null) { exclusions.mapped += 1; protectedCount += 1; continue }
      if (face.materialId != null) { exclusions.materialBound += 1; protectedCount += 1; continue }
      if (face.baseColor[3] !== 255) { exclusions.alpha += 1; protectedCount += 1; continue }
      eligible += 1
      const key = colorKey(face.baseColor)
      let entry = colors.get(key)
      if (entry === undefined) {
        entry = { color: [...face.baseColor] as Rgba, eligibleFaceCount: 0, partIds: new Set() }
        colors.set(key, entry)
      }
      entry.eligibleFaceCount += 1
      entry.partIds.add(part.id)
    }
    partTotals.push({ partId: part.id, eligible, protected: protectedCount })
  }
  return {
    colors: [...colors.values()].sort((a, b) => colorKey(a.color).localeCompare(colorKey(b.color))).map((entry) => ({
      color: entry.color,
      eligibleFaceCount: entry.eligibleFaceCount,
      partIds: [...entry.partIds].sort(),
    })),
    examinedFaceCount,
    protectedFaceCount: exclusions.mapped + exclusions.materialBound + exclusions.alpha,
    exclusions,
    partTotals,
  }
}
