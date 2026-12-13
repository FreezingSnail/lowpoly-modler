/**
 * Pure model behind the material inspector panel (M6): selection
 * resolution, enablement, draft validation and patch building. Commits
 * delegate to the shared pure op in `../editor/materialOps` — the same
 * code the MCP planner wraps — so GUI and scripted results agree.
 * Lock/visibility gating mirrors the planner (locked user disables).
 */
import type {
  AlphaMode,
  MaterialRecord,
  PartRecord,
  ProjectDocument,
} from '../editor/document'
import { isPartLocked, type PartViewState } from '../editor/editability'
import {
  normalizeEmissiveField,
  normalizeMapTintField,
  patchMaterialDocument,
  type MaterialPatch,
} from '../editor/materialOps'

export interface MaterialBindingSummary {
  materialId: string | null
  name: string | null
  faceCount: number
  partCount: number
}

export interface MaterialEnablement {
  all: boolean
  emissive: boolean
  emissiveStrength: boolean
  mapTint: boolean
  alphaCutoff: boolean
  reasons: string[]
}

export type MaterialInspectorState =
  | { kind: 'missing'; reason: 'no-selection' | 'unassigned' }
  | { kind: 'mixed'; bindings: MaterialBindingSummary[] }
  | {
      kind: 'bound'
      materialId: string
      record: MaterialRecord
      faceCount: number
      partCount: number
      userPartNames: string[]
      hasTexturedUsers: boolean
      lockedUserPartId: string | null
      enablement: MaterialEnablement
    }

export function resolveMaterialInspector(
  document: ProjectDocument,
  faceIds: readonly string[],
  viewState: PartViewState,
): MaterialInspectorState {
  const faceById = new Map<string, { face: PartRecord['mesh']['faces'][number]; part: PartRecord }>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      faceById.set(face.id, { face, part })
    }
  }
  const selected = faceIds
    .map((id) => faceById.get(id))
    .filter((entry) => entry !== undefined)
  if (selected.length === 0) {
    return { kind: 'missing', reason: 'no-selection' }
  }

  const recordsById = new Map((document.materials ?? []).map((m) => [m.id, m]))
  const bindingKey = (materialId: string | null | undefined): string | null =>
    materialId !== null &&
    materialId !== undefined &&
    recordsById.has(materialId)
      ? materialId
      : null

  const selectedBindings = new Map<string | null, { faceCount: number; partIds: Set<string> }>()
  for (const { face, part } of selected) {
    const key = bindingKey(face.materialId)
    const entry = selectedBindings.get(key) ?? { faceCount: 0, partIds: new Set<string>() }
    entry.faceCount += 1
    entry.partIds.add(part.id)
    selectedBindings.set(key, entry)
  }

  if (selectedBindings.size > 1) {
    const bindings: MaterialBindingSummary[] = [...selectedBindings.entries()]
      .map(([materialId, counts]) => ({
        materialId,
        name: materialId === null ? null : recordsById.get(materialId)!.name,
        faceCount: counts.faceCount,
        partCount: counts.partIds.size,
      }))
      .sort((a, b) =>
        a.materialId === null
          ? 1
          : b.materialId === null
            ? -1
            : a.materialId < b.materialId
              ? -1
              : 1,
      )
    return { kind: 'mixed', bindings }
  }

  const onlyKey = [...selectedBindings.keys()][0]
  if (onlyKey === null) {
    return { kind: 'missing', reason: 'unassigned' }
  }
  const record = recordsById.get(onlyKey)!
  const userFaces: Array<{ part: PartRecord; textured: boolean }> = []
  const partIds = new Set<string>()
  const userPartNames: string[] = []
  let faceCount = 0
  for (const part of document.parts) {
    const partFaces = part.mesh.faces.filter((f) => f.materialId === onlyKey)
    if (partFaces.length === 0) continue
    faceCount += partFaces.length
    partIds.add(part.id)
    if (userPartNames.length < 8) userPartNames.push(part.name)
    userFaces.push(...partFaces.map((f) => ({ part, textured: f.textureId !== null })))
  }
  const hasTexturedUsers = userFaces.some((u) => u.textured)
  const lockedUserPartId =
    document.parts.find(
      (part) =>
        partIds.has(part.id) && isPartLocked(part.id, viewState),
    )?.id ?? null

  const reasons: string[] = []
  if (lockedUserPartId !== null) {
    reasons.push(`locked user part "${lockedUserPartId}"`)
  }
  const unlit = record.unlit === true
  if (unlit) {
    reasons.push('emissive unavailable while unlit')
  }
  const enablement: MaterialEnablement = {
    all: lockedUserPartId === null,
    emissive: !unlit,
    emissiveStrength: !unlit,
    mapTint: hasTexturedUsers,
    alphaCutoff: record.alphaMode === 'MASK',
    reasons,
  }

  return {
    kind: 'bound',
    materialId: onlyKey,
    record,
    faceCount,
    partCount: partIds.size,
    userPartNames,
    hasTexturedUsers,
    lockedUserPartId,
    enablement,
  }
}

export interface MaterialDraft {
  name: string
  colorHex: string
  /** Alpha byte as decimal string (M07 opacity, surfaced with alpha mode). */
  opacity: string
  unlit: boolean
  emissive: [string, string, string]
  /** Emission strength multiplier text (M07); effective default 1. */
  emissiveStrength: string
  mapTint: [string, string, string]
  alphaMode: '' | AlphaMode
  alphaCutoff: string
  /** Physical metallic factor text (M07); effective default 0. */
  metallic: string
  /** Physical roughness factor text (M07); effective default 1. */
  roughness: string
  /** Side mode (M07): '' unspecified, 'true' double-sided, 'false' front only. */
  doubleSided: '' | 'true' | 'false'
}

function tripleStrings(
  triple: [number, number, number] | undefined,
): [string, string, string] {
  return triple === undefined ? ['', '', ''] : [String(triple[0]), String(triple[1]), String(triple[2])]
}

export function draftFromRecord(record: MaterialRecord): MaterialDraft {
  const hex = (byte: number) => byte.toString(16).padStart(2, '0')
  return {
    name: record.name,
    colorHex: `#${hex(record.color[0])}${hex(record.color[1])}${hex(record.color[2])}`,
    opacity: String(record.color[3]),
    unlit: record.unlit === true,
    emissive: tripleStrings(record.emissive),
    emissiveStrength: String(record.emissiveStrength ?? 1),
    mapTint: tripleStrings(record.mapTint),
    alphaMode: record.alphaMode ?? '',
    alphaCutoff: record.alphaCutoff === undefined ? '' : String(record.alphaCutoff),
    metallic: String(record.metallic ?? 0),
    roughness: String(record.roughness ?? 1),
    doubleSided:
      record.doubleSided === undefined ? '' : String(record.doubleSided) as 'true' | 'false',
  }
}

function parseTripleInput(
  values: readonly [string, string, string],
  field: string,
  errors: string[],
): [number, number, number] | null {
  if (values.every((v) => v.trim() === '')) return null
  const parsed = values.map((v) => Number(v.trim()))
  parsed.forEach((component, i) => {
    if (
      values[i].trim() === '' ||
      !Number.isFinite(component) ||
      component < 0 ||
      component > 1
    ) {
      errors.push(`${field}[${i}] must be a number in [0, 1]`)
    }
  })
  return errors.length > 0 ? null : (parsed as [number, number, number])
}

export function draftErrors(draft: MaterialDraft): string[] {
  const errors: string[] = []
  if (draft.name.trim() === '') {
    errors.push('name must not be blank')
  }
  if (!/^#[0-9a-f]{6}$/i.test(draft.colorHex.trim())) {
    errors.push('color must be a hex colour')
  }
  parseTripleInput(draft.emissive, 'emissive', errors)
  parseTripleInput(draft.mapTint, 'mapTint', errors)
  for (const [field, raw] of [
    ['metallic', draft.metallic],
    ['roughness', draft.roughness],
  ] as const) {
    if (raw.trim() !== '') {
      const value = Number(raw.trim())
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        errors.push(`${field} must be a number in [0, 1]`)
      }
    }
  }
  if (draft.emissiveStrength.trim() !== '') {
    const strength = Number(draft.emissiveStrength.trim())
    if (!Number.isFinite(strength) || strength < 0 || strength > 32) {
      errors.push('emissiveStrength must be a number in [0, 32]')
    }
  }
  const opacity = draft.opacity.trim() === '' ? Number.NaN : Number(draft.opacity.trim())
  if (!Number.isInteger(opacity) || opacity < 0 || opacity > 255) {
    errors.push('opacity must be an integer in [0, 255]')
  }
  if (draft.unlit) {
    const emissiveScratch: string[] = []
    const emissive = parseTripleInput(draft.emissive, 'emissive', emissiveScratch)
    if (
      emissiveScratch.length === 0 &&
      emissive !== null &&
      emissive.some((component) => component > 0)
    ) {
      errors.push('unlit materials cannot carry emissive')
    }
    const strength = Number(draft.emissiveStrength.trim())
    // The implicit default (1, stored absent) patches nothing and
    // cannot conflict; any other nonzero text would store a strength.
    if (Number.isFinite(strength) && strength !== 0 && strength !== 1) {
      errors.push('unlit materials cannot carry emission strength')
    }
  }
  if (draft.alphaMode === 'MASK' && draft.alphaCutoff.trim() !== '') {
    const cutoff = Number(draft.alphaCutoff.trim())
    if (!Number.isFinite(cutoff) || cutoff < 0) {
      errors.push('alphaCutoff must be a nonnegative number')
    }
  }
  return errors
}

/**
 * Changes-only numeric patch value: undefined = leave alone (equal to
 * the effective stored value), null = clear via empty text, number =
 * set. Invalid text yields undefined here (draftErrors gates commits).
 */
function factorPatchValue(
  raw: string,
  stored: number | undefined,
  fallback: number,
): number | null | undefined {
  if (raw.trim() === '') {
    return stored === undefined ? undefined : null
  }
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed)) return undefined
  return parsed === (stored ?? fallback) ? undefined : parsed
}

/** Build the M5 patch for a draft vs the current record (changes only). */
export function buildMaterialPatch(
  record: MaterialRecord,
  draft: MaterialDraft,
): MaterialPatch {
  const patch: MaterialPatch = {}
  if (draft.name !== record.name) {
    patch.name = draft.name
  }
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(draft.colorHex.trim())
  const opacityParsed =
    draft.opacity.trim() === '' ? Number.NaN : Number(draft.opacity.trim())
  const alpha =
    Number.isInteger(opacityParsed) && opacityParsed >= 0 && opacityParsed <= 255
      ? opacityParsed
      : record.color[3]
  const color: [number, number, number, number] = [
    hex !== null ? Number.parseInt(hex[1], 16) : record.color[0],
    hex !== null ? Number.parseInt(hex[2], 16) : record.color[1],
    hex !== null ? Number.parseInt(hex[3], 16) : record.color[2],
    alpha,
  ]
  if (
    color[0] !== record.color[0] ||
    color[1] !== record.color[1] ||
    color[2] !== record.color[2] ||
    color[3] !== record.color[3]
  ) {
    patch.color = color
  }
  if (draft.unlit !== (record.unlit === true)) {
    patch.unlit = draft.unlit ? true : null
  }
  const emissiveErrors: string[] = []
  const emissive = parseTripleInput(draft.emissive, 'emissive', emissiveErrors)
  if (emissiveErrors.length === 0) {
    const next = normalizeEmissiveField(emissive)
    if (JSON.stringify(next ?? null) !== JSON.stringify(normalizeEmissiveField(record.emissive) ?? null)) {
      patch.emissive = next ?? null
    }
  }
  const tintErrors: string[] = []
  const mapTint = parseTripleInput(draft.mapTint, 'mapTint', tintErrors)
  if (tintErrors.length === 0) {
    const next = normalizeMapTintField(mapTint)
    if (JSON.stringify(next ?? null) !== JSON.stringify(normalizeMapTintField(record.mapTint) ?? null)) {
      patch.mapTint = next ?? null
    }
  }
  const nextMode: AlphaMode | null = draft.alphaMode === '' ? null : draft.alphaMode
  if ((nextMode ?? undefined) !== record.alphaMode) {
    patch.alphaMode = nextMode
  }
  if (draft.alphaMode === 'MASK') {
    if (draft.alphaCutoff.trim() !== '') {
      const cutoff = Number(draft.alphaCutoff.trim())
      if (Number.isFinite(cutoff) && cutoff >= 0 && cutoff !== record.alphaCutoff) {
        patch.alphaCutoff = cutoff
      }
    } else if (record.alphaCutoff !== undefined) {
      patch.alphaCutoff = null
    }
  } else if (record.alphaCutoff !== undefined) {
    // Leaving/never MASK: a stored cutoff would be an unsupported combo.
    patch.alphaCutoff = null
  }
  const metallic = factorPatchValue(draft.metallic, record.metallic, 0)
  if (metallic !== undefined) patch.metallic = metallic
  const roughness = factorPatchValue(draft.roughness, record.roughness, 1)
  if (roughness !== undefined) patch.roughness = roughness
  const emissiveStrength = factorPatchValue(
    draft.emissiveStrength,
    record.emissiveStrength,
    1,
  )
  if (emissiveStrength !== undefined) patch.emissiveStrength = emissiveStrength
  const nextSided =
    draft.doubleSided === '' ? undefined : draft.doubleSided === 'true'
  if (nextSided !== record.doubleSided) {
    patch.doubleSided = nextSided ?? null
  }
  return patch
}

export type ApplyMaterialDraftResult =
  | { ok: true; document: ProjectDocument; changed: boolean }
  | { ok: false; code: string; message: string }

/** Validate a draft and commit it through the shared pure op. */
export function applyMaterialDraft(
  document: ProjectDocument,
  materialId: string,
  draft: MaterialDraft,
  lockedPartIds: ReadonlySet<string>,
): ApplyMaterialDraftResult {
  const errors = draftErrors(draft)
  if (errors.length > 0) {
    return { ok: false, code: 'invalid-material-appearance', message: errors.join('; ') }
  }
  const record = (document.materials ?? []).find((m) => m.id === materialId)
  if (record === undefined) {
    return { ok: false, code: 'unknown-material', message: `unknown material "${materialId}"` }
  }
  const result = patchMaterialDocument(
    document,
    materialId,
    buildMaterialPatch(record, draft),
    lockedPartIds,
  )
  if (!result.ok) {
    return { ok: false, code: result.code, message: result.message }
  }
  return { ok: true, document: result.document, changed: result.changed }
}
