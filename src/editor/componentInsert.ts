/**
 * Saved-component remapping (W6, lowpoly-modler-aa8.6).
 *
 * Pure document transform: every group/part/vertex/face/texture/material
 * id in the source fragment is rewritten behind one fresh prefix
 * (claim-checked against the target document and within the fragment),
 * pixels are cloned into independent buffers, and all intra-component
 * sharing is preserved (faces sharing one source texture/material share
 * the one new record). The fragment is returned under a fresh identity
 * wrapper group; transforms, UVs, slots and extras survive byte-equal
 * per part modulo ids.
 *
 * Asset profiles on fragment root groups are STRIPPED (with a warning
 * per strip): under the wrapper they would become non-top-level and
 * violate the A1 load invariant. All textures (even unreferenced) and
 * all materials are copied so the component stays self-contained.
 * If the caller merges via `appendImportedModel`, source
 * `assetExtras` rides along under its later-wins per-key merge.
 */

import {
  cloneJsonRecord,
  createGroup,
  type GroupRecord,
  type JsonRecord,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'

export interface ComponentInsertWarning {
  kind: 'asset-profile-stripped'
  assetId: string
}

export interface RemappedComponent {
  /** Wrapper group id (the fragment root to report/select). */
  rootId: string
  groups: GroupRecord[]
  parts: PartRecord[]
  textures: TextureRecord[]
  materials: MaterialRecord[]
  assetExtras?: JsonRecord
  warnings: ComponentInsertWarning[]
  counts: {
    groups: number
    parts: number
    faces: number
    textures: number
    materials: number
  }
}

function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

export function remapComponentDocument(
  target: ProjectDocument,
  source: ProjectDocument,
  prefix: string,
): RemappedComponent {
  const nodeIds = new Set<string>([
    ...target.groups.map((g) => g.id),
    ...target.parts.map((p) => p.id),
  ])
  const vertexIds = new Set<string>()
  const faceIds = new Set<string>()
  for (const part of target.parts) {
    for (const vertex of part.mesh.vertices) vertexIds.add(vertex.id)
    for (const face of part.mesh.faces) faceIds.add(face.id)
  }
  const textureIds = new Set(target.textures.map((t) => t.id))
  const materialIds = new Set((target.materials ?? []).map((m) => m.id))

  const groupIdBySource = new Map<string, string>()
  for (const group of source.groups) {
    groupIdBySource.set(group.id, claimId(`${prefix}-${group.id}`, nodeIds))
  }
  const partIdBySource = new Map<string, string>()
  for (const part of source.parts) {
    partIdBySource.set(part.id, claimId(`${prefix}-${part.id}`, nodeIds))
  }
  const textureIdBySource = new Map<string, string>()
  for (const texture of source.textures) {
    textureIdBySource.set(
      texture.id,
      claimId(`${prefix}-texture-${texture.id}`, textureIds),
    )
  }
  const materialIdBySource = new Map<string, string>()
  for (const material of source.materials ?? []) {
    materialIdBySource.set(
      material.id,
      claimId(`${prefix}-material-${material.id}`, materialIds),
    )
  }

  const rootId = claimId(`${prefix}-root`, nodeIds)
  const wrapper = createGroup({
    id: rootId,
    name:
      typeof source.name === 'string' && source.name.trim().length > 0
        ? source.name
        : 'Component',
    parentGroupId: null,
  })

  const warnings: ComponentInsertWarning[] = []
  const groups: GroupRecord[] = source.groups.map((group) => {
    let extras = group.extras === undefined ? undefined : cloneJsonRecord(group.extras)
    const profile = extras?.assetProfile
    if (extras !== undefined && profile !== undefined) {
      delete extras.assetProfile
      if (Object.keys(extras).length === 0) {
        extras = undefined
      }
      if (group.parentGroupId === null) {
        const assetId =
          typeof profile === 'object' &&
          profile !== null &&
          typeof (profile as { assetId?: unknown }).assetId === 'string'
            ? ((profile as { assetId: string }).assetId as string)
            : ''
        warnings.push({ kind: 'asset-profile-stripped', assetId })
      }
    }
    return {
      ...group,
      id: groupIdBySource.get(group.id)!,
      parentGroupId:
        group.parentGroupId === null
          ? rootId
          : (groupIdBySource.get(group.parentGroupId) ?? rootId),
      // Always assign: a stripped profile must not fall back to the
      // source group's extras via the spread above.
      extras,
    }
  })

  let faceCount = 0
  const parts: PartRecord[] = source.parts.map((part) => {
    const newPartId = partIdBySource.get(part.id)!
    const vertexIdBySource = new Map<string, string>()
    const vertices = part.mesh.vertices.map((vertex, index) => {
      const id = claimId(`${newPartId}-vertex-${index}`, vertexIds)
      vertexIdBySource.set(vertex.id, id)
      return { ...structuredClone(vertex), id }
    })
    const faces = part.mesh.faces.map((face, index) => {
      const id = claimId(`${newPartId}-face-${index}`, faceIds)
      faceCount += 1
      const cloned = structuredClone(face)
      cloned.id = id
      cloned.vertexIds = face.vertexIds.map(
        (vertexId) => vertexIdBySource.get(vertexId) ?? vertexId,
      )
      if (cloned.textureId !== null && cloned.textureId !== undefined) {
        cloned.textureId =
          textureIdBySource.get(cloned.textureId) ?? cloned.textureId
      }
      const materialId = (cloned as { materialId?: string | null }).materialId
      if (materialId !== undefined && materialId !== null) {
        cloned.materialId = materialIdBySource.get(materialId) ?? null
      }
      return cloned
    })
    return {
      ...part,
      id: newPartId,
      parentGroupId:
        part.parentGroupId === null
          ? rootId
          : (groupIdBySource.get(part.parentGroupId) ?? rootId),
      mesh: { ...part.mesh, vertices, faces },
      ...(part.extras === undefined
        ? {}
        : { extras: cloneJsonRecord(part.extras) }),
    }
  })

  const textures: TextureRecord[] = source.textures.map((texture) => ({
    ...texture,
    id: textureIdBySource.get(texture.id)!,
    ownerPartId: partIdBySource.get(texture.ownerPartId) ?? texture.ownerPartId,
    pixels: new Uint8Array(texture.pixels),
    ...(texture.normalMap === undefined
      ? {}
      : {
          normalMap: {
            ...texture.normalMap,
            sourceBytes: texture.normalMap.sourceBytes.slice(),
          },
        }),
  }))

  const materials: MaterialRecord[] = (source.materials ?? []).map((material) => ({
    ...structuredClone(material),
    id: materialIdBySource.get(material.id)!,
  }))

  return {
    rootId,
    groups: [wrapper, ...groups],
    parts,
    textures,
    materials,
    ...(source.assetExtras === undefined
      ? {}
      : { assetExtras: cloneJsonRecord(source.assetExtras) }),
    warnings,
    counts: {
      groups: groups.length + 1,
      parts: parts.length,
      faces: faceCount,
      textures: textures.length,
      materials: materials.length,
    },
  }
}
