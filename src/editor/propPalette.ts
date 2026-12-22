import type { JsonRecord, ProjectDocument, Rgba } from './document'

export const PROP_PALETTE_ROLES = ['primary', 'secondary', 'metal', 'accent', 'glass', 'emission'] as const
export type PropPaletteRole = (typeof PROP_PALETTE_ROLES)[number]
export const PROP_PALETTE_ROLE_KEY = 'modlerColorRoles'

export const PROP_PALETTES = {
  industrial: { id: 'industrial', name: 'Industrial yellow', colors: { primary: [216, 159, 40, 255], secondary: [54, 58, 59, 255], metal: [151, 163, 166, 255], accent: [238, 105, 39, 255], glass: [103, 170, 188, 255], emission: [255, 196, 73, 255] } },
  arctic: { id: 'arctic', name: 'Arctic research', colors: { primary: [221, 235, 237, 255], secondary: [55, 89, 115, 255], metal: [171, 191, 201, 255], accent: [239, 115, 59, 255], glass: [100, 193, 220, 255], emission: [173, 235, 250, 255] } },
  retro: { id: 'retro', name: 'Retro science fiction', colors: { primary: [53, 186, 161, 255], secondary: [48, 44, 78, 255], metal: [159, 163, 178, 255], accent: [244, 82, 135, 255], glass: [100, 217, 222, 255], emission: [255, 222, 95, 255] } },
  desert: { id: 'desert', name: 'Desert salvage', colors: { primary: [187, 130, 67, 255], secondary: [88, 65, 49, 255], metal: [130, 125, 111, 255], accent: [211, 94, 47, 255], glass: [87, 144, 145, 255], emission: [239, 180, 75, 255] } },
  pastel: { id: 'pastel', name: 'Pastel toy', colors: { primary: [246, 172, 176, 255], secondary: [151, 196, 224, 255], metal: [206, 195, 169, 255], accent: [255, 215, 129, 255], glass: [165, 221, 219, 255], emission: [255, 243, 155, 255] } },
  maritime: { id: 'maritime', name: 'Weathered maritime', colors: { primary: [42, 105, 104, 255], secondary: [90, 84, 68, 255], metal: [142, 133, 105, 255], accent: [193, 83, 51, 255], glass: [94, 150, 164, 255], emission: [240, 183, 83, 255] } },
} as const satisfies Record<string, { id: string; name: string; colors: Record<PropPaletteRole, Rgba> }>

export type PropPaletteId = keyof typeof PROP_PALETTES

const roleSet = new Set<string>(PROP_PALETTE_ROLES)
const asRoles = (extras: JsonRecord | undefined): Record<string, PropPaletteRole> => {
  const value = extras?.[PROP_PALETTE_ROLE_KEY]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, PropPaletteRole] => typeof entry[1] === 'string' && roleSet.has(entry[1])))
}

/** Semantic starter role assignment for original catalog part names. */
export function inferPropPaletteRole(name: string): PropPaletteRole {
  const normalized = name.toLocaleLowerCase()
  if (/lens|glass|window/.test(normalized)) return 'glass'
  if (/glow|lamp|beacon|light/.test(normalized)) return 'emission'
  if (/metal|axle|bolt|washer|shaft|bracket|rim|hub/.test(normalized)) return 'metal'
  if (/accent|trim|cuff|cap|stripe|end grip|tip|knuckle/.test(normalized)) return 'accent'
  if (/base|frame|underframe|housing|wrist|rail|plate|tire/.test(normalized)) return 'secondary'
  return 'primary'
}

/** Attach a bounded face-id role map to one authored part. */
export function annotatePalettePart<T extends { id: string; name: string; mesh: { faces: readonly { id: string }[] }; extras?: JsonRecord }>(part: T): T {
  const roles = asRoles(part.extras)
  for (const face of part.mesh.faces) roles[face.id] ??= inferPropPaletteRole(part.name)
  return {
    ...part,
    extras: { ...(part.extras ?? {}), [PROP_PALETTE_ROLE_KEY]: roles },
  }
}

export interface PropPaletteSummary {
  readonly changedFaces: number
  readonly skippedMappedFaces: number
  readonly annotatedFaces: number
  readonly roleCounts: Readonly<Record<PropPaletteRole, number>>
}

export function inspectPropPalette(document: ProjectDocument, partIds: readonly string[]): PropPaletteSummary {
  const selected = new Set(partIds)
  const roleCounts: Record<PropPaletteRole, number> = { primary: 0, secondary: 0, metal: 0, accent: 0, glass: 0, emission: 0 }
  let skippedMappedFaces = 0
  let annotatedFaces = 0
  for (const part of document.parts) {
    if (!selected.has(part.id)) continue
    const roles = asRoles(part.extras)
    for (const face of part.mesh.faces) {
      const role = roles[face.id]
      if (!role) continue
      annotatedFaces += 1
      if (face.textureId !== null || face.materialId) skippedMappedFaces += 1
      else roleCounts[role] += 1
    }
  }
  return { changedFaces: Object.values(roleCounts).reduce((sum, count) => sum + count, 0), skippedMappedFaces, annotatedFaces, roleCounts }
}

/** Resolve an explicit selection plus all part descendants of selected groups. */
export function propPalettePartIds(document: ProjectDocument, partIds: readonly string[], groupIds: readonly string[] = []): string[] {
  const selectedGroups = new Set(groupIds)
  const groups = new Map(document.groups.map((group) => [group.id, group.parentGroupId] as const))
  const included = new Set(partIds)
  for (const part of document.parts) {
    let parent = part.parentGroupId
    const seen = new Set<string>()
    while (parent !== null && !seen.has(parent)) {
      if (selectedGroups.has(parent)) { included.add(part.id); break }
      seen.add(parent)
      parent = groups.get(parent) ?? null
    }
  }
  return [...included].filter((id) => document.parts.some((part) => part.id === id))
}

/** Build a preview from the immutable source document and selected parts only. */
export function applyPropPalette(document: ProjectDocument, partIds: readonly string[], paletteId: PropPaletteId): { document: ProjectDocument; summary: PropPaletteSummary } {
  const palette = PROP_PALETTES[paletteId]
  const selected = new Set(partIds)
  const summary = inspectPropPalette(document, partIds)
  const parts = document.parts.map((part) => {
    if (!selected.has(part.id)) return part
    const roles = asRoles(part.extras)
    let changed = false
    const faces = part.mesh.faces.map((face) => {
      const role = roles[face.id]
      if (!role || face.textureId !== null || face.materialId) return face
      const [red, green, blue] = palette.colors[role]
      if (face.baseColor[0] === red && face.baseColor[1] === green && face.baseColor[2] === blue) return face
      changed = true
      return { ...face, baseColor: [red, green, blue, face.baseColor[3]] as Rgba }
    })
    return changed ? { ...part, mesh: { ...part.mesh, faces } } : part
  })
  return { document: parts.every((part, index) => part === document.parts[index]) ? document : { ...document, parts }, summary }
}
