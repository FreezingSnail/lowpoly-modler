/**
 * Shared pure named-material operations (M6): the single patch/create
 * semantics behind both the MCP planner (`liveEditorApi`) and the GUI
 * material inspector, so scripted and hand edits agree exactly.
 *
 * Patch semantics (cyp.5): omitted fields preserve; explicit null
 * resets that field to absent; black emissive / identity mapTint
 * normalize to absent; unlit stores only `true`. Unsupported resulting
 * combinations reject: unlit + non-black emissive, or an alphaCutoff
 * while the resulting alphaMode is not MASK.
 */
import {
  type AlphaMode,
  type MaterialRecord,
  type ProjectDocument,
  type Rgba,
} from './document'

export interface MaterialPatch {
  name?: string
  color?: Rgba
  unlit?: boolean | null
  emissive?: [number, number, number] | null
  emissiveStrength?: number | null
  mapTint?: [number, number, number] | null
  alphaMode?: AlphaMode | null
  alphaCutoff?: number | null
  metallic?: number | null
  roughness?: number | null
  doubleSided?: boolean | null
}

function sidednessFailure(
  value: boolean | null | undefined,
): { field: string; message: string } | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') {
    return { field: 'doubleSided', message: 'doubleSided must be a boolean or null' }
  }
  return null
}

function emissiveStrengthFailure(
  value: number | null | undefined,
): { field: string; message: string } | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 32) {
    return {
      field: 'emissiveStrength',
      message: 'emissiveStrength must be a finite number in [0, 32]',
    }
  }
  return null
}

function unitScalarFailure(
  field: 'metallic' | 'roughness',
  value: number | null | undefined,
): { field: string; message: string } | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return { field, message: `${field} must be a finite number in [0, 1]` }
  }
  return null
}

export type MaterialOpFailureCode =
  | 'unknown-material'
  | 'duplicate-material'
  | 'invalid-material-appearance'
  | 'part-locked'

export type MaterialOpResult =
  | { ok: true; document: ProjectDocument; changed: boolean }
  | {
      ok: false
      code: MaterialOpFailureCode
      field: string
      message: string
      partId?: string
    }

export function normalizeEmissiveField(
  value: [number, number, number] | null | undefined,
): [number, number, number] | undefined {
  if (value === undefined || value === null) return undefined
  if (value[0] === 0 && value[1] === 0 && value[2] === 0) return undefined
  return [value[0], value[1], value[2]]
}

export function normalizeMapTintField(
  value: [number, number, number] | null | undefined,
): [number, number, number] | undefined {
  if (value === undefined || value === null) return undefined
  if (value[0] === 1 && value[1] === 1 && value[2] === 1) return undefined
  return [value[0], value[1], value[2]]
}

function triplesEqual(
  a: [number, number, number] | undefined,
  b: [number, number, number] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
}

function comboFailure(
  candidate: {
    unlit?: boolean
    emissive?: [number, number, number]
    emissiveStrength?: number
    alphaMode?: AlphaMode
    alphaCutoff?: number
  },
): { field: string; message: string } | null {
  if (candidate.unlit === true && candidate.emissive !== undefined) {
    return {
      field: 'emissive',
      message: 'unlit materials cannot carry emissive',
    }
  }
  if (
    candidate.unlit === true &&
    candidate.emissiveStrength !== undefined &&
    candidate.emissiveStrength !== 0
  ) {
    return {
      field: 'emissiveStrength',
      message: 'unlit materials cannot carry emission strength',
    }
  }
  if (candidate.alphaCutoff !== undefined && candidate.alphaMode !== 'MASK') {
    return {
      field: 'alphaCutoff',
      message: 'alphaCutoff requires alphaMode MASK',
    }
  }
  return null
}

export function createMaterialDocument(
  document: ProjectDocument,
  input: {
    id: string
    name: string
    color: Rgba
    unlit?: boolean | null
    emissive?: [number, number, number] | null
    emissiveStrength?: number | null
    mapTint?: [number, number, number] | null
    alphaMode?: AlphaMode | null
    alphaCutoff?: number | null
    metallic?: number | null
    roughness?: number | null
    doubleSided?: boolean | null
  },
): MaterialOpResult {
  const materials = document.materials ?? []
  if (materials.some((m) => m.id === input.id)) {
    return {
      ok: false,
      code: 'duplicate-material',
      field: 'materialId',
      message: `material "${input.id}" already exists`,
    }
  }
  const emissive = normalizeEmissiveField(input.emissive)
  const mapTint = normalizeMapTintField(input.mapTint)
  const alphaMode = input.alphaMode ?? undefined
  const alphaCutoff =
    alphaMode === 'MASK' ? (input.alphaCutoff ?? undefined) : undefined
  for (const field of ['metallic', 'roughness'] as const) {
    const invalid = unitScalarFailure(field, input[field])
    if (invalid !== null) {
      return { ok: false, code: 'invalid-material-appearance', ...invalid }
    }
  }
  const sidedInvalid = sidednessFailure(input.doubleSided)
  if (sidedInvalid !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...sidedInvalid }
  }
  const strengthInvalid = emissiveStrengthFailure(input.emissiveStrength)
  if (strengthInvalid !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...strengthInvalid }
  }
  const combo = comboFailure({
    ...(input.unlit === true ? { unlit: true } : {}),
    ...(emissive === undefined ? {} : { emissive }),
    ...(input.emissiveStrength == null ? {} : { emissiveStrength: input.emissiveStrength }),
    ...(alphaMode === undefined ? {} : { alphaMode }),
    ...(input.alphaCutoff != null && alphaMode !== 'MASK'
      ? { alphaCutoff: input.alphaCutoff }
      : alphaCutoff === undefined
        ? {}
        : { alphaCutoff }),
  })
  if (combo !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...combo }
  }
  const record: MaterialRecord = {
    id: input.id,
    name: input.name,
    color: [...input.color] as Rgba,
    ...(input.unlit === true ? { unlit: true } : {}),
    ...(emissive === undefined ? {} : { emissive }),
    ...(input.emissiveStrength == null ? {} : { emissiveStrength: input.emissiveStrength }),
    ...(mapTint === undefined ? {} : { mapTint }),
    ...(alphaMode === undefined ? {} : { alphaMode }),
    ...(alphaCutoff === undefined ? {} : { alphaCutoff }),
    ...(input.metallic == null ? {} : { metallic: input.metallic }),
    ...(input.roughness == null ? {} : { roughness: input.roughness }),
    ...(input.doubleSided == null ? {} : { doubleSided: input.doubleSided }),
  }
  return {
    ok: true,
    changed: true,
    document: { ...document, materials: [...materials, record] },
  }
}

/**
 * Patch one material. `lockedPartIds` are the context's locked part set:
 * any referencing face on a locked part rejects the whole patch.
 * Identical results report `changed: false` with the input document.
 */
export function patchMaterialDocument(
  document: ProjectDocument,
  materialId: string,
  patch: MaterialPatch,
  lockedPartIds: ReadonlySet<string>,
): MaterialOpResult {
  const materials = document.materials ?? []
  const material = materials.find((candidate) => candidate.id === materialId)
  if (material === undefined) {
    return {
      ok: false,
      code: 'unknown-material',
      field: 'materialId',
      message: `unknown material "${materialId}"`,
    }
  }

  const name = patch.name ?? material.name
  const color =
    patch.color === undefined ? material.color : ([...patch.color] as Rgba)
  const unlit =
    patch.unlit === undefined
      ? material.unlit
      : patch.unlit === true
        ? true
        : undefined
  const emissive =
    patch.emissive === undefined
      ? normalizeEmissiveField(material.emissive)
      : normalizeEmissiveField(patch.emissive)
  const mapTint =
    patch.mapTint === undefined
      ? normalizeMapTintField(material.mapTint)
      : normalizeMapTintField(patch.mapTint)
  const alphaMode =
    patch.alphaMode === undefined
      ? material.alphaMode
      : (patch.alphaMode ?? undefined)
  const alphaCutoff =
    patch.alphaCutoff === undefined
      ? material.alphaCutoff
      : (patch.alphaCutoff ?? undefined)
  for (const field of ['metallic', 'roughness'] as const) {
    const invalid = unitScalarFailure(field, patch[field])
    if (invalid !== null) {
      return { ok: false, code: 'invalid-material-appearance', ...invalid }
    }
  }
  const metallic =
    patch.metallic === undefined
      ? material.metallic
      : (patch.metallic ?? undefined)
  const roughness =
    patch.roughness === undefined
      ? material.roughness
      : (patch.roughness ?? undefined)
  const sidedInvalid = sidednessFailure(patch.doubleSided)
  if (sidedInvalid !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...sidedInvalid }
  }
  const doubleSided =
    patch.doubleSided === undefined
      ? material.doubleSided
      : (patch.doubleSided ?? undefined)
  const strengthInvalid = emissiveStrengthFailure(patch.emissiveStrength)
  if (strengthInvalid !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...strengthInvalid }
  }
  const emissiveStrength =
    patch.emissiveStrength === undefined
      ? material.emissiveStrength
      : (patch.emissiveStrength ?? undefined)

  const combo = comboFailure({
    ...(unlit === true ? { unlit: true } : {}),
    ...(emissive === undefined ? {} : { emissive }),
    ...(emissiveStrength === undefined ? {} : { emissiveStrength }),
    ...(alphaMode === undefined ? {} : { alphaMode }),
    ...(alphaCutoff === undefined ? {} : { alphaCutoff }),
  })
  if (combo !== null) {
    return { ok: false, code: 'invalid-material-appearance', ...combo }
  }

  const changed =
    name !== material.name ||
    color[0] !== material.color[0] ||
    color[1] !== material.color[1] ||
    color[2] !== material.color[2] ||
    color[3] !== material.color[3] ||
    unlit !== material.unlit ||
    !triplesEqual(emissive, normalizeEmissiveField(material.emissive)) ||
    emissiveStrength !== material.emissiveStrength ||
    !triplesEqual(mapTint, normalizeMapTintField(material.mapTint)) ||
    alphaMode !== material.alphaMode ||
    alphaCutoff !== material.alphaCutoff ||
    metallic !== material.metallic ||
    roughness !== material.roughness ||
    doubleSided !== material.doubleSided
  if (!changed) {
    return { ok: true, changed: false, document }
  }

  for (const part of document.parts) {
    if (
      lockedPartIds.has(part.id) &&
      part.mesh.faces.some((face) => face.materialId === materialId)
    ) {
      return {
        ok: false,
        code: 'part-locked',
        field: 'materialId',
        message: `material "${materialId}" is used by locked part "${part.id}"`,
        partId: part.id,
      }
    }
  }

  const next: MaterialRecord = { ...material, name, color }
  if (unlit === true) next.unlit = true
  else delete next.unlit
  if (emissive === undefined) delete next.emissive
  else next.emissive = emissive
  if (emissiveStrength === undefined) delete next.emissiveStrength
  else next.emissiveStrength = emissiveStrength
  if (mapTint === undefined) delete next.mapTint
  else next.mapTint = mapTint
  if (alphaMode === undefined) delete next.alphaMode
  else next.alphaMode = alphaMode
  if (alphaCutoff === undefined) delete next.alphaCutoff
  else next.alphaCutoff = alphaCutoff
  if (metallic === undefined) delete next.metallic
  else next.metallic = metallic
  if (roughness === undefined) delete next.roughness
  else next.roughness = roughness
  if (doubleSided === undefined) delete next.doubleSided
  else next.doubleSided = doubleSided

  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      materials: materials.map((candidate) =>
        candidate.id === materialId ? next : candidate,
      ),
    },
  }
}
