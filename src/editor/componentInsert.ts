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
  type BezierPathRecord,
  type GroupRecord,
  type JsonRecord,
  type MaterialRecord,
  type PartRecord,
  type PathConstraintRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import {
  remapPathConstraintNodeIds,
  type TriangleAnchorRef,
} from './pathConstraints'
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
  /** Remapped routes (1.17 repair R3); present only when the source carried routes. */
  bezierRoutes?: BezierPathRecord[]
  /** Remapped constraints (1.17 repair R3); present only when the source carried constraints. */
  pathConstraints?: PathConstraintRecord[]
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
  // R3 (1.17 repair): camera rigs drive saved cameras, which components
  // do not carry (component clips already refuse camera tracks above);
  // refuse instead of silently dropping them. Routes and constraints
  // rekey onto the remapped fragment below.
  if ((source.cameraRigs?.length ?? 0) > 0) {
    throw new Error('Component camera rigs are unsupported')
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
  const clipIdBySource = new Map<string, string>()
  const clips = cloneAnimationClips(source.clips).map((clip) => {
    if (clip.cameraTracks?.length || clip.cameraCuts?.length) throw new Error('Component cameras are unsupported')
    const claimedClipId = claimId(`${prefix}-${clip.id}`, clipIds)
    clipIdBySource.set(clip.id, claimedClipId)
    return {
      ...clip,
      id: claimedClipId,
      ...(clip.textureKeys && { textureKeys: clip.textureKeys.map((key) => ({
        ...key, textureId: textureIdBySource.get(key.textureId)!,
        variantId: key.variantId === null ? null : textureIdBySource.get(key.variantId)!,
      })) }),
      tracks: clip.tracks.map((track) => ({ ...track, nodeId: remapNode(track.nodeId) })),
      // M06: layer targets remap with their owners exactly like base
      // tracks/lanes (external references refuse via remapNode/material
      // map instead of dangling or silently dropping layers).
      ...(clip.layers === undefined
        ? {}
        : {
            layers: clip.layers.map((layer) => ({
              ...layer,
              ...(layer.tracks === undefined
                ? {}
                : {
                    tracks: layer.tracks.map((track) => ({
                      ...track,
                      nodeId: remapNode(track.nodeId),
                    })),
                  }),
              ...(layer.propertyTracks === undefined
                ? {}
                : {
                    propertyTracks: layer.propertyTracks.map((lane) => {
                      if (lane.targetKind === 'node') {
                        return { ...lane, targetId: remapNode(lane.targetId) }
                      }
                      if (lane.targetKind === 'material') {
                        const mapped = materialIdBySource.get(lane.targetId)
                        if (mapped === undefined) throw new Error('External component reference')
                        return { ...lane, targetId: mapped }
                      }
                      throw new Error(`Component layer property lane target kind "${lane.targetKind}" is unsupported`)
                    }),
                  }),
            })),
          }),
      // M03: property lane targets remap with their owners (node lanes via
      // the node map, material lanes via the material map); a lane pointing
      // outside the fragment rejects instead of dangling or dropping.
      ...(clip.propertyTracks === undefined
        ? {}
        : {
            propertyTracks: clip.propertyTracks.map((lane) => {
              if (lane.targetKind === 'node') {
                return { ...lane, targetId: remapNode(lane.targetId), keys: lane.keys.map((k) => ({ ...k, value: Array.isArray(k.value) ? ([...k.value] as [number, number, number]) : k.value })) }
              }
              if (lane.targetKind === 'material') {
                const mapped = materialIdBySource.get(lane.targetId)
                if (mapped === undefined) throw new Error('External component reference')
                return { ...lane, targetId: mapped, keys: lane.keys.map((k) => ({ ...k, value: Array.isArray(k.value) ? ([...k.value] as [number, number, number]) : k.value })) }
              }
              throw new Error(`Component property lane target kind "${lane.targetKind}" is unsupported`)
            }),
          }),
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
  // R3: fragment-global face/vertex remaps for constraint anchors.
  const faceIdByPartFace = new Map<string, string>()
  const vertexIdByPartVertex = new Map<string, string>()
  const parts: PartRecord[] = source.parts.map((part) => {
    const newPartId = partIdBySource.get(part.id)!
    const vertexIdBySource = new Map<string, string>()
    const vertices = part.mesh.vertices.map((vertex, index) => {
      const id = claimId(`${newPartId}-vertex-${index}`, vertexIds)
      vertexIdBySource.set(vertex.id, id)
      vertexIdByPartVertex.set(`${part.id}\0${vertex.id}`, id)
      return { ...structuredClone(vertex), id }
    })
    const faceIdBySource = new Map<string, string>()
    const faces = part.mesh.faces.map((face, index) => {
      const id = claimId(`${newPartId}-face-${index}`, faceIds)
      faceIdBySource.set(face.id, id)
      faceIdByPartFace.set(`${part.id}\0${face.id}`, id)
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

  // R3 (1.17 repair): rekey M08 routes and M09 constraints onto the
  // remapped fragment (nodes, faces, vertices, clips, routes all follow
  // their owners; external references refuse like clip tracks do).
  const nodeIdBySource = new Map<string, string>([
    ...groupIdBySource,
    ...partIdBySource,
  ])
  const routeIds = new Set((target.bezierRoutes ?? []).map((route) => route.id))
  const routeIdBySource = new Map<string, string>()
  const bezierRoutes: BezierPathRecord[] = (source.bezierRoutes ?? []).map((route) => {
    const claimedId = claimId(`${prefix}-${route.id}`, routeIds)
    routeIdBySource.set(route.id, claimedId)
    return {
      ...structuredClone(route),
      id: claimedId,
      ...(route.parentId === undefined ? {} : { parentId: remapNode(route.parentId) }),
    }
  })
  const remapAnchor = (anchor: TriangleAnchorRef): TriangleAnchorRef => {
    // Face/vertex ids rekey here; the part id and topology digest are
    // rekeyed by remapPathConstraintNodeIds below (it re-witnesses the
    // digest over the new part/face/vertex ids).
    remapNode(anchor.partId)
    const faceId = faceIdByPartFace.get(`${anchor.partId}\0${anchor.faceId}`)
    if (faceId === undefined) throw new Error('External component reference')
    const vertexIds = anchor.vertexIds.map((vertexId) => {
      const mapped = vertexIdByPartVertex.get(`${anchor.partId}\0${vertexId}`)
      if (mapped === undefined) throw new Error('External component reference')
      return mapped
    }) as unknown as TriangleAnchorRef['vertexIds']
    return { ...anchor, faceId, vertexIds }
  }
  const constraintIds = new Set((target.pathConstraints ?? []).map((record) => record.id))
  const pathConstraints: PathConstraintRecord[] = (source.pathConstraints ?? []).map((record) => {
    // External node references refuse (component tracks precedent)
    // instead of remapDocumentCinematicNodeIds' identity fallback.
    const referenced = new Set<string>([record.subjectId])
    if (record.anchor !== undefined) referenced.add(record.anchor.partId)
    if (record.lookAt?.kind === 'anchor') referenced.add(record.lookAt.anchor.partId)
    if (record.lookAt?.kind === 'node') referenced.add(record.lookAt.nodeId)
    for (const id of referenced) remapNode(id)
    const preRemapped: PathConstraintRecord = {
      ...structuredClone(record),
      ...(record.anchor === undefined ? {} : { anchor: remapAnchor(record.anchor) }),
      ...(record.lookAt?.kind === 'anchor'
        ? { lookAt: { kind: 'anchor' as const, anchor: remapAnchor(record.lookAt.anchor)! } }
        : {}),
    }
    const remapped = remapPathConstraintNodeIds(preRemapped, nodeIdBySource)
    const routeId = record.pathRouteId === undefined
      ? undefined
      : routeIdBySource.get(record.pathRouteId)
    if (record.pathRouteId !== undefined && routeId === undefined) {
      throw new Error('External component reference')
    }
    const clipId = record.clipId === undefined
      ? undefined
      : clipIdBySource.get(record.clipId)
    if (record.clipId !== undefined && clipId === undefined) {
      throw new Error('External component reference')
    }
    return {
      ...remapped,
      id: claimId(`${prefix}-${record.id}`, constraintIds),
      ...(routeId === undefined ? {} : { pathRouteId: routeId }),
      ...(clipId === undefined ? {} : { clipId }),
    }
  })

  return {
    rootId,
    clips,
    groups: [wrapper, ...groups],
    parts,
    textures,
    materials,
    ...(bezierRoutes.length > 0 ? { bezierRoutes } : {}),
    ...(pathConstraints.length > 0 ? { pathConstraints } : {}),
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
