/**
 * Saved-component remapping (W6, lowpoly-modler-aa8.6).
 *
 * Pure document transform: every group/part/vertex/face/texture/material
 * id in the source fragment is rewritten behind one fresh prefix
 * (claim-checked against the target document and within the fragment),
 * pixels are cloned into independent buffers, and all intra-component
 * sharing is preserved (faces sharing one source texture/material share
 * the one new record). The fragment is returned under a fresh identity
 * wrapper group; transforms, UVs and slots survive. Ordinary extras are
 * cloned while generated-instance ownership markers are stripped.
 *
 * Asset profiles on fragment root groups are STRIPPED (with a warning
 * per strip): under the wrapper they would become non-top-level and
 * violate the A1 load invariant. All textures (even unreferenced) and
 * all materials are copied so the component stays self-contained.
 * If the caller merges via `appendImportedModel`, source
 * `assetExtras` rides along under its later-wins per-key merge.
 */

import { cloneAnimationClips } from './animationClipValidation'
import { evaluateSharedRigCompatibility } from './sharedRig'
import { clearGeneratedComponentMarker } from './generatedComponent'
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
import { PROP_PALETTE_ROLE_KEY } from './propPalette'

export interface ComponentInsertWarning {
  kind: 'asset-profile-stripped'
  assetId: string
}

function cloneImportedExtras(extras: JsonRecord | undefined): Pick<GroupRecord, 'extras'> | {} {
  if (!extras) return {}
  const copied = clearGeneratedComponentMarker(cloneJsonRecord(extras))
  return copied ? { extras: copied } : {}
}

export interface RemappedComponent {
  /** Wrapper group id (the fragment root to report/select). */
  rootId: string
  clips: ProjectDocument['clips']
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
  parentGroupId: string | null = null,
): RemappedComponent {
  // S3: the remapped fragment carries no skin records, so inserting weighted
  // geometry would silently drop every weight row. Refuse atomically; an
  // unskinned source (or an unskinned target receiving plain geometry) is
  // unchanged.
  if ((source.skins?.length ?? 0) > 0) {
    const names = source.skins!.map((s) => `"${s.partId}" (${s.rows.length} weight rows)`).join(', ')
    throw new Error(
      `inserting a component carrying native skin data (${names}) is refused: component insertion cannot rekey weight rows onto remapped vertices and would drop them; unbind the source component explicitly first`,
    )
  }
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

  if (parentGroupId !== null && !target.groups.some((g) => g.id === parentGroupId)) {
    throw new Error('Missing destination pivot')
  }
  const remapNode = (id: string) => {
    const mapped = groupIdBySource.get(id) ?? partIdBySource.get(id)
    if (!mapped) throw new Error('External component reference')
    return mapped
  }
  const clipIds = new Set(target.clips.map((clip) => clip.id))
  const clips = cloneAnimationClips(source.clips).map((clip) => {
    if (clip.cameraTracks?.length || clip.cameraCuts?.length) throw new Error('Component cameras are unsupported')
    return {
      ...clip,
      id: claimId(`${prefix}-${clip.id}`, clipIds),
      ...(clip.textureKeys && { textureKeys: clip.textureKeys.map((key) => ({
        ...key, textureId: textureIdBySource.get(key.textureId)!,
        variantId: key.variantId === null ? null : textureIdBySource.get(key.variantId)!,
      })) }),
      tracks: clip.tracks.map((track) => ({ ...track, nodeId: remapNode(track.nodeId) })),
    }
  })
  const rootId = claimId(`${prefix}-root`, nodeIds)
  const wrapper = createGroup({
    id: rootId,
    name:
      typeof source.name === 'string' && source.name.trim().length > 0
        ? source.name
        : 'Component',
    parentGroupId,
  })
  // A project has one top-level Shared Rig. Keep each nested assembly's
  // binding table local to its wrapper so multiple copies remain independent.
  if (source.sharedRig) {
    if (evaluateSharedRigCompatibility(source)?.status !== 'compatible') {
      throw new Error('Stale component rig')
    }
    wrapper.extras = {
      componentRig: {
        namespace: `${rootId}-${source.sharedRig.exportNamespace}`,
        rootGroupId: remapNode(source.sharedRig.rootGroupId),
        bindings: source.sharedRig.controls.map((control) => ({
          name: control.bindingName, groupId: remapNode(control.groupId),
        })),
      },
    }
  }

  const assetExtras = source.assetExtras && cloneJsonRecord(source.assetExtras)
  // Global library metadata belongs to the source project. Scope it to
  // the wrapper instead of overwriting the destination's saved poses.
  if (assetExtras?.modlerPoseLibrary !== undefined) {
    wrapper.extras = { ...wrapper.extras, modlerPoseLibrary: assetExtras.modlerPoseLibrary }
    delete assetExtras.modlerPoseLibrary
  }
  const warnings: ComponentInsertWarning[] = []
  const groups: GroupRecord[] = source.groups.map((group) => {
    let extras = group.extras === undefined ? undefined : clearGeneratedComponentMarker(cloneJsonRecord(group.extras))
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
    const faceIdBySource = new Map<string, string>()
    const faces = part.mesh.faces.map((face, index) => {
      const id = claimId(`${newPartId}-face-${index}`, faceIds)
      faceIdBySource.set(face.id, id)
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
    const copiedExtras = cloneImportedExtras(part.extras)
    const extras = 'extras' in copiedExtras ? copiedExtras.extras : undefined
    const rawRoles = extras?.[PROP_PALETTE_ROLE_KEY]
    if (rawRoles !== undefined && rawRoles !== null && typeof rawRoles === 'object' && !Array.isArray(rawRoles)) {
      extras![PROP_PALETTE_ROLE_KEY] = Object.fromEntries(
        Object.entries(rawRoles).flatMap(([faceId, role]) => {
          const mappedFaceId = faceIdBySource.get(faceId)
          return mappedFaceId === undefined ? [] : [[mappedFaceId, role]]
        }),
      )
    }
    return {
      ...part,
      id: newPartId,
      parentGroupId:
        part.parentGroupId === null
          ? rootId
          : (groupIdBySource.get(part.parentGroupId) ?? rootId),
      mesh: { ...part.mesh, vertices, faces },
      ...copiedExtras,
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
    clips,
    groups: [wrapper, ...groups],
    parts,
    textures,
    materials,
    ...(assetExtras && Object.keys(assetExtras).length ? { assetExtras } : {}),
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
