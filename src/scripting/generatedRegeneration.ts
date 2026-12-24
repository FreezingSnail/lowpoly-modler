import { readGeneratedComponentMarker, validateGeneratedComponentMarker, writeGeneratedComponentMarker, type GeneratedComponentMarker } from '../editor/generatedComponent'
import { validateProjectDocument, type GroupRecord, type PartRecord, type ProjectDocument } from '../editor/document'
import { skinEditBlockReason, skinnedPartIdsUnderGroup } from '../editor/partSkin'
import { advanceGeneratedOwnership, generatedFieldSignature, planGeneratedRegeneration, readGeneratedValuesFromDocument, type GeneratedField, type GeneratedOwnership, type RegenerationConflict } from './generatedOwnership'

export type GeneratedDocumentRegenerationResult =
  | { ok: true; document: ProjectDocument; marker: GeneratedComponentMarker; noOp: boolean; changes: Array<{ key: string; field: GeneratedField | 'create' | 'remove' }> }
  | { ok: false; conflicts: RegenerationConflict[] }

const conflicts = (...items: RegenerationConflict[]): GeneratedDocumentRegenerationResult => ({ ok: false, conflicts: items })

function hasString(value: unknown, id: string): boolean {
  if (value === id) return true
  if (Array.isArray(value)) return value.some(item => hasString(item, id))
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(item => hasString(item, id))
  return false
}

function nodeFor(document: ProjectDocument, id: string): GroupRecord | PartRecord | undefined {
  return document.groups.find(node => node.id === id) ?? document.parts.find(node => node.id === id)
}

function topologySame(a: PartRecord, b: PartRecord): boolean {
  if (a.mesh.vertices.length !== b.mesh.vertices.length || a.mesh.faces.length !== b.mesh.faces.length) return false
  const index = new Map(a.mesh.vertices.map((vertex, i) => [vertex.id, i]))
  return a.mesh.faces.every((face, i) => JSON.stringify(face.vertexIds.map(id => index.get(id))) === JSON.stringify(b.mesh.faces[i]?.vertexIds.map(id => b.mesh.vertices.findIndex(vertex => vertex.id === id))))
}

function isPainted(part: PartRecord): boolean {
  return part.mesh.faces.some(face => face.textureId !== null || 'materialId' in face && face.materialId !== undefined)
}

function currentFieldEdited(key: string, ownership: GeneratedOwnership, current: Record<string, Partial<Record<GeneratedField, unknown>>>): boolean {
  const prior = ownership.baseline[key], value = current[key]
  return !prior || !value || Object.entries(prior).some(([field, signature]) => {
    const currentValue = value[field as GeneratedField]
    return currentValue === undefined || generatedFieldSignature(currentValue) !== signature
  })
}

/**
 * Plan a conflict-aware regeneration against an isolated candidate document.
 * Existing managed node ids are retained. Topology replacement, painted mesh
 * replacement, externally referenced removals and descendant captures reject
 * atomically; only stable-topology geometry and appearance changes are applied.
 */
export function planGeneratedDocumentRegeneration(currentDocument: ProjectDocument, desiredCandidateDocument: ProjectDocument, rootId: string, expectedMarker: GeneratedComponentMarker, desiredMarker: GeneratedComponentMarker): GeneratedDocumentRegenerationResult {
  const marker = readGeneratedComponentMarker(currentDocument, rootId)
  if (!marker || !validateGeneratedComponentMarker(expectedMarker) || generatedFieldSignature(marker) !== generatedFieldSignature(expectedMarker)) return conflicts({ key: rootId, field: 'identity', reason: 'generated instance marker is missing, invalid or stale' })
  if (!validateGeneratedComponentMarker(desiredMarker) || !marker.ownership || !desiredMarker.ownership || marker.modelKey !== desiredMarker.modelKey || marker.instanceKey !== desiredMarker.instanceKey) return conflicts({ key: rootId, field: 'identity', reason: 'regeneration marker identity or ownership baseline is incompatible' })
  const currentRootKey = Object.entries(marker.ownership.bindings).find(([, id]) => id === rootId)?.[0]
  const desiredRootKey = Object.entries(desiredMarker.ownership.bindings).find(([, id]) => id === rootId)?.[0]
  if (!currentRootKey || !desiredRootKey) return conflicts({ key: currentRootKey ?? desiredRootKey ?? 'root', field: 'identity', reason: 'root logical binding does not match the selected root' })

  const currentValues = readGeneratedValuesFromDocument(currentDocument, marker.ownership.bindings)
  const desiredValues = readGeneratedValuesFromDocument(desiredCandidateDocument, desiredMarker.ownership.bindings)
  // Root placement belongs to the caller. Generator placement only applies to
  // descendants, so keep the live root transform as the next baseline.
  if (currentValues[currentRootKey]?.transform !== undefined && desiredValues[desiredRootKey]) desiredValues[desiredRootKey].transform = currentValues[currentRootKey].transform
  const removalSafety: Record<string, { edited?: boolean; referenced?: boolean; painted?: boolean; bound?: boolean }> = {}
  for (const key of Object.keys(marker.ownership.bindings)) {
    if (Object.hasOwn(desiredMarker.ownership.bindings, key)) continue
    const id = marker.ownership.bindings[key], node = nodeFor(currentDocument, id)
    const isRoot = id === rootId
    const childIds = [...currentDocument.groups, ...currentDocument.parts].filter(candidate => candidate.parentGroupId === id && !Object.values(marker.ownership!.bindings).includes(candidate.id)).map(candidate => candidate.id)
    removalSafety[key] = {
      edited: currentFieldEdited(key, marker.ownership, currentValues),
      referenced: isRoot || childIds.length > 0 || hasString(currentDocument.clips, id) || hasString(currentDocument.sharedRig, id) || hasString(currentDocument.instanceLinks, id) || hasString(currentDocument.recipes, id),
      painted: node !== undefined && 'mesh' in node && isPainted(node),
      bound: hasString(currentDocument.clips, id) || hasString(currentDocument.sharedRig, id) || hasString(currentDocument.instanceLinks, id) || hasString(currentDocument.recipes, id),
    }
  }
  const plan = planGeneratedRegeneration({ ownership: marker.ownership, current: currentValues, desired: desiredValues, removalSafety })
  if (plan.conflicts.length) return { ok: false, conflicts: plan.conflicts }

  // S3: a regenerated transform on a bound part (or an ancestor group of one)
  // would stale its meshToRigAtBind snapshot. Refuse those changes atomically;
  // same-topology vertex/paint regeneration keeps ids and rows, so it passes.
  if ((currentDocument.skins?.length ?? 0) > 0) {
    const skinConflicts: RegenerationConflict[] = []
    for (const change of plan.changes) {
      if (change.field !== 'transform') continue
      const id = marker.ownership.bindings[change.key]
      if (id === undefined) continue
      const affected = currentDocument.parts.some((p) => p.id === id)
        ? [id]
        : skinnedPartIdsUnderGroup(currentDocument, id)
      for (const partId of affected) {
        const reason = skinEditBlockReason(currentDocument, partId, 'rest-move')
        if (reason !== null) skinConflicts.push({ key: change.key, field: 'transform', reason })
      }
    }
    if (skinConflicts.length) return { ok: false, conflicts: skinConflicts }
  }

  const nextBindings = { ...desiredMarker.ownership.bindings }
  const nextOwnership = advanceGeneratedOwnership(marker.ownership, plan, nextBindings, desiredMarker.generatorVersion)
  let document: ProjectDocument = currentDocument
  const changes: Array<{ key: string; field: GeneratedField | 'create' | 'remove' }> = []

  // Add new nodes in parent-first order, keeping package-derived stable ids.
  const added = Object.keys(desiredMarker.ownership.bindings).filter(key => !Object.hasOwn(marker.ownership!.bindings, key))
  for (const key of added) {
    const id = desiredMarker.ownership.bindings[key]
    const desiredNode = nodeFor(desiredCandidateDocument, id)
    if (!desiredNode || nodeFor(document, id)) return conflicts({ key, field: 'identity', reason: 'new generated node is missing or collides with a live id' })
    if (desiredNode.parentGroupId && !nodeFor(document, desiredNode.parentGroupId) && !added.some(other => desiredMarker.ownership!.bindings[other] === desiredNode.parentGroupId)) return conflicts({ key, field: 'identity', reason: 'new generated node parent is outside the managed instance' })
    if ('mesh' in desiredNode) document = { ...document, parts: [...document.parts, structuredClone(desiredNode)] }
    else document = { ...document, groups: [...document.groups, structuredClone(desiredNode)] }
    changes.push({ key, field: 'create' })
  }

  for (const change of plan.changes) {
    const id = desiredMarker.ownership.bindings[change.key]
    const desiredNode = nodeFor(desiredCandidateDocument, id)
    if (!desiredNode) return conflicts({ key: change.key, field: change.field, reason: 'desired candidate node is missing' })
    const liveNode = nodeFor(document, marker.ownership.bindings[change.key] ?? id)
    if (!liveNode) continue // New nodes were copied above.
    if ('mesh' in liveNode !== 'mesh' in desiredNode) return conflicts({ key: change.key, field: change.field, reason: 'node kind changed' })
    if (change.field === 'name' || change.field === 'transform') {
      const update = change.field === 'name'
        ? { ...liveNode, name: desiredNode.name }
        : { ...liveNode, position: { ...desiredNode.position }, rotation: { ...desiredNode.rotation }, scale: { ...desiredNode.scale }, pivot: { ...desiredNode.pivot } }
      if ('mesh' in liveNode) document = { ...document, parts: document.parts.map(node => node.id === liveNode.id ? update as PartRecord : node) }
      else document = { ...document, groups: document.groups.map(node => node.id === liveNode.id ? update as GroupRecord : node) }
    } else if ('mesh' in liveNode && 'mesh' in desiredNode) {
      if (!topologySame(liveNode, desiredNode)) return conflicts({ key: change.key, field: change.field, reason: 'topology replacement is unsupported; stable topology is required' })
      if (change.field === 'color' && isPainted(liveNode)) return conflicts({ key: change.key, field: change.field, reason: 'painted or material-bound mesh color cannot be regenerated' })
      const mesh = structuredClone(liveNode.mesh)
      if (change.field === 'vertices') mesh.vertices = mesh.vertices.map((vertex, index) => ({ ...vertex, position: { ...desiredNode.mesh.vertices[index].position } }))
      else if (change.field === 'color') mesh.faces = mesh.faces.map((face, index) => ({ ...face, baseColor: [...desiredNode.mesh.faces[index].baseColor] as typeof face.baseColor }))
      document = { ...document, parts: document.parts.map(node => node.id === liveNode.id ? { ...node, mesh } : node) }
    }
    changes.push({ key: change.key, field: change.field })
  }

  const removed = Object.keys(marker.ownership.bindings).filter(key => !Object.hasOwn(desiredMarker.ownership!.bindings, key))
  const removedIds = new Set(removed.map(key => marker.ownership!.bindings[key]))
  document = { ...document, groups: document.groups.filter(node => !removedIds.has(node.id)), parts: document.parts.filter(node => !removedIds.has(node.id)) }
  for (const key of removed) changes.push({ key, field: 'remove' })
  const nextMarker = { ...desiredMarker, ownership: nextOwnership }
  document = writeGeneratedComponentMarker(document, rootId, nextMarker)
  const issues = validateProjectDocument(document)
  if (issues.length) return conflicts({ key: rootId, field: 'identity', reason: `regenerated document failed validation: ${issues[0].message}` })
  return { ok: true, document, marker: nextMarker, noOp: changes.length === 0 && generatedFieldSignature(marker) === generatedFieldSignature(nextMarker), changes }
}
