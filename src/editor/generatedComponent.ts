import { cloneJsonRecord, validateProjectDocument, type JsonRecord, type ProjectDocument } from './document'
import { generatedFieldSignature, validateGeneratedOwnership, type GeneratedOwnership } from '../scripting/generatedOwnership'

export const GENERATED_COMPONENT_MARKER_KEY = 'modlerGeneratedComponent'
export const GENERATED_NODE_OWNERSHIP_KEY = 'modlerGeneratedNodeOwnership'
export type GeneratedComponentMarker = {
  version: 1
  modelKey: string
  instanceKey: string
  generatorVersion: string
  packageFingerprint: string
  ownership?: GeneratedOwnership
}

const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
type GeneratedNodeOwnership = { version: 1; modelKey: string; instanceKey: string; generatorVersion: string; logicalKey: string; baseline: GeneratedOwnership['baseline'][string] }

function validNodeOwnership(value: unknown, marker: GeneratedComponentMarker): value is GeneratedNodeOwnership {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const node = value as Partial<GeneratedNodeOwnership>
  return node.version === 1 && node.modelKey === marker.modelKey && node.instanceKey === marker.instanceKey && node.generatorVersion === marker.generatorVersion && typeof node.logicalKey === 'string' && keyPattern.test(node.logicalKey) && !!node.baseline && typeof node.baseline === 'object' && Object.entries(node.baseline).every(([field, sig]) => ['name', 'transform', 'color', 'vertices', 'faces'].includes(field) && typeof sig === 'string' && /^[0-9a-f]{16}$/.test(sig))
}

export function validateGeneratedComponentMarker(value: unknown): value is GeneratedComponentMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const marker = value as Partial<GeneratedComponentMarker>
  return marker.version === 1 && [marker.modelKey, marker.instanceKey, marker.generatorVersion].every(v => typeof v === 'string' && keyPattern.test(v)) && typeof marker.packageFingerprint === 'string' && /^[0-9a-f]{64}$/.test(marker.packageFingerprint) && (marker.ownership === undefined || (validateGeneratedOwnership(marker.ownership) && marker.ownership.modelKey === marker.modelKey && marker.ownership.instanceKey === marker.instanceKey && marker.ownership.generatorVersion === marker.generatorVersion))
}

// Check the distributed baselines as a whole. Missing nodes must not be
// mistaken for newly added generator keys. Root placement stays user-owned.
function ownershipSignature(document: ProjectDocument, rootId: string, ownership: GeneratedOwnership) {
  const parents = new Map([...document.groups, ...document.parts].map(node => [node.id, node.parentGroupId]))
  const hierarchy = Object.fromEntries(Object.values(ownership.bindings)
    .filter(id => id !== rootId)
    .map(id => [id, parents.get(id)]))
  return generatedFieldSignature({ ownership, hierarchy })
}

export function readGeneratedComponentMarker(document: ProjectDocument, rootId: string): GeneratedComponentMarker | null {
  const root = document.groups.find(group => group.id === rootId)
  if (!root) return null
  const raw = root.extras?.[GENERATED_COMPONENT_MARKER_KEY]
  if (!validateGeneratedComponentMarker(raw)) return null
  if (raw.ownership) return raw // Backward-compatible in-memory marker form.
  const bindings: Record<string, string> = {}, baseline: GeneratedOwnership['baseline'] = {}
  for (const node of [...document.groups, ...document.parts]) {
    const record = node.extras?.[GENERATED_NODE_OWNERSHIP_KEY]
    if (!record || !validNodeOwnership(record, raw)) continue
    if (Object.hasOwn(bindings, record.logicalKey)) return null
    bindings[record.logicalKey] = node.id
    baseline[record.logicalKey] = { ...record.baseline }
  }
  const ownership: GeneratedOwnership = { version: 1, modelKey: raw.modelKey, instanceKey: raw.instanceKey, generatorVersion: raw.generatorVersion, bindings, baseline }
  if (!validateGeneratedOwnership(ownership) || !Object.values(bindings).includes(rootId)) return null
  const { ownershipSignature: signature, ...marker } = raw as GeneratedComponentMarker & { ownershipSignature?: string }
  if (signature !== ownershipSignature(document, rootId, ownership)) return null
  return { ...marker, ownership }
}

/** Attach a bounded marker to one existing root group and return a new document. */
export function writeGeneratedComponentMarker(document: ProjectDocument, rootId: string, marker: GeneratedComponentMarker): ProjectDocument {
  if (!validateGeneratedComponentMarker(marker)) throw Error('invalid generated component marker')
  const index = document.groups.findIndex(group => group.id === rootId)
  if (index < 0) throw Error('generated component root group does not exist')
  if (marker.ownership && !Object.values(marker.ownership.bindings).includes(rootId)) throw Error('generated ownership root does not match marker root')
  const rootMarker = {
    ...marker,
    ...(marker.ownership ? { ownershipSignature: ownershipSignature(document, rootId, marker.ownership) } : {}),
  }
  delete rootMarker.ownership
  const writeNode = <T extends { id: string; extras?: JsonRecord }>(node: T): T => {
    const extras = cloneGeneratedExtras(node.extras, marker)
    const logicalKey = Object.entries(marker.ownership?.bindings ?? {}).find(([, id]) => id === node.id)?.[0]
    if (logicalKey && marker.ownership) extras[GENERATED_NODE_OWNERSHIP_KEY] = { version: 1, modelKey: marker.modelKey, instanceKey: marker.instanceKey, generatorVersion: marker.generatorVersion, logicalKey, baseline: marker.ownership.baseline[logicalKey] } as unknown as import('./document').JsonValue
    if (node.id === rootId) extras[GENERATED_COMPONENT_MARKER_KEY] = rootMarker as unknown as import('./document').JsonValue
    return { ...node, ...(Object.keys(extras).length ? { extras } : {}) } as T
  }
  const candidate = { ...document, groups: document.groups.map(writeNode), parts: document.parts.map(writeNode) }
  const issues = validateProjectDocument(candidate)
  if (issues.length) throw Error(`generated ownership marker exceeds document limits: ${issues[0].message}`)
  return candidate
}

function cloneGeneratedExtras(extras: JsonRecord | undefined, marker: GeneratedComponentMarker): JsonRecord {
  const next = cloneJsonRecord(extras ?? {})
  const nodeRecord = next[GENERATED_NODE_OWNERSHIP_KEY] as Partial<GeneratedNodeOwnership> | undefined
  if (nodeRecord?.modelKey === marker.modelKey && nodeRecord.instanceKey === marker.instanceKey) delete next[GENERATED_NODE_OWNERSHIP_KEY]
  if (next[GENERATED_COMPONENT_MARKER_KEY] && nodeRecord?.modelKey === marker.modelKey && nodeRecord.instanceKey === marker.instanceKey) delete next[GENERATED_COMPONENT_MARKER_KEY]
  return next
}

export function clearGeneratedComponentMarker(extras: JsonRecord | undefined): JsonRecord | undefined {
  if (!extras || (!(GENERATED_COMPONENT_MARKER_KEY in extras) && !(GENERATED_NODE_OWNERSHIP_KEY in extras))) return extras
  const next = cloneJsonRecord(extras)
  delete next[GENERATED_COMPONENT_MARKER_KEY]
  delete next[GENERATED_NODE_OWNERSHIP_KEY]
  return Object.keys(next).length ? next : undefined
}

/** Duplicate/import paths must not copy a managed instance identity. */
export function cloneNodeExtrasWithoutGeneratedOwnership(extras: JsonRecord | undefined): JsonRecord | undefined {
  return extras === undefined ? undefined : clearGeneratedComponentMarker(cloneJsonRecord(extras))
}
