/**
 * Pure session model for the rig hierarchy tree (lowpoly-modler-vxdf.17).
 *
 * Rows are derived from the stable ids published by the vxdf.6 rig display
 * model: rig joints plus directly attached geometry and unassociated mesh
 * parts. Nothing here mutates the project document or undo stack. Visibility
 * and lock "masks" are session-only and kept independently for controls and
 * mesh, with named session collections and a nested, reversible isolation
 * stack per mask.
 */

import type { ProjectDocument } from '../editor/document'
import type {
  RigDisplayDiagnostic,
  RigDisplayModel,
  RigJoint,
  RigJointKind,
  RigJointSource,
} from '../viewport/rigDisplayModel'

export type RigMaskKind = 'controls' | 'mesh'

export const RIG_MASK_KINDS: readonly RigMaskKind[] = ['controls', 'mesh']

export type RigTreeRowKind = 'joint' | 'geometry'

export function rigTreeRowKey(kind: RigTreeRowKind, id: string): string {
  return `${kind}:${id}`
}

export interface RigCollection {
  readonly id: string
  readonly name: string
  readonly nodeIds: readonly string[]
  readonly enabled: boolean
}

export interface RigMaskState {
  /** Explicitly hidden node ids; descendants inherit hidden from ancestors. */
  readonly hiddenIds: ReadonlySet<string>
  /** Locked node ids; locks protect visibility state from hide/show and inclusion. */
  readonly lockedIds: ReadonlySet<string>
  /** Named session collections for this mask (never persisted to the document). */
  readonly collections: readonly RigCollection[]
  /** Nested isolation stack; the last entry is the active isolated branch. */
  readonly isolationNodeIds: readonly string[]
}

export interface RigTreeState {
  readonly searchTerm: string
  readonly collapsedIds: ReadonlySet<string>
  readonly selectedIds: readonly string[]
  readonly primaryTargetId: string | null
  readonly selectionAnchorId: string | null
  readonly masks: Readonly<Record<RigMaskKind, RigMaskState>>
}

export interface RigTreeSelection {
  readonly primaryTargetId: string | null
  readonly selectedIds: readonly string[]
}

function emptyMaskState(): RigMaskState {
  return {
    hiddenIds: new Set<string>(),
    lockedIds: new Set<string>(),
    collections: [],
    isolationNodeIds: [],
  }
}

export function createRigTreeState(): RigTreeState {
  return {
    searchTerm: '',
    collapsedIds: new Set<string>(),
    selectedIds: [],
    primaryTargetId: null,
    selectionAnchorId: null,
    masks: {
      controls: emptyMaskState(),
      mesh: emptyMaskState(),
    },
  }
}

export type RigTreeAction =
  | { readonly type: 'set-search'; readonly term: string }
  | { readonly type: 'set-collapsed'; readonly nodeId: string; readonly collapsed: boolean }
  | { readonly type: 'toggle-collapsed'; readonly nodeId: string }
  | { readonly type: 'expand-node'; readonly nodeId: string }
  | { readonly type: 'collapse-node'; readonly nodeId: string }
  | { readonly type: 'select-node'; readonly nodeId: string; readonly additive?: boolean }
  | {
      readonly type: 'set-selection'
      readonly selectedIds: readonly string[]
      readonly primaryTargetId: string | null
      readonly anchorId?: string | null
    }
  | { readonly type: 'clear-selection' }
  | { readonly type: 'hide-node'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'show-node'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'toggle-hide-node'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'hide-branch'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'show-branch'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'toggle-branch-hide'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'set-locked'; readonly mask: RigMaskKind; readonly nodeId: string; readonly locked: boolean }
  | { readonly type: 'toggle-lock'; readonly mask: RigMaskKind; readonly nodeId: string }
  | {
      readonly type: 'create-collection'
      readonly mask: RigMaskKind
      readonly name: string
      readonly nodeIds?: readonly string[]
      readonly enabled?: boolean
    }
  | { readonly type: 'rename-collection'; readonly mask: RigMaskKind; readonly collectionId: string; readonly name: string }
  | { readonly type: 'delete-collection'; readonly mask: RigMaskKind; readonly collectionId: string }
  | {
      readonly type: 'set-collection-enabled'
      readonly mask: RigMaskKind
      readonly collectionId: string
      readonly enabled: boolean
    }
  | { readonly type: 'toggle-collection'; readonly mask: RigMaskKind; readonly collectionId: string }
  | {
      readonly type: 'set-collection-members'
      readonly mask: RigMaskKind
      readonly collectionId: string
      readonly nodeIds: readonly string[]
    }
  | {
      readonly type: 'add-to-collection'
      readonly mask: RigMaskKind
      readonly collectionId: string
      readonly nodeIds: readonly string[]
    }
  | {
      readonly type: 'remove-from-collection'
      readonly mask: RigMaskKind
      readonly collectionId: string
      readonly nodeIds: readonly string[]
    }
  | { readonly type: 'isolate'; readonly mask: RigMaskKind; readonly nodeId: string }
  | { readonly type: 'restore-isolation'; readonly mask: RigMaskKind }
  | { readonly type: 'project-replaced' }
  | { readonly type: 'reset' }

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function updateMask(
  state: RigTreeState,
  mask: RigMaskKind,
  update: (current: RigMaskState) => RigMaskState,
): RigTreeState {
  const current = state.masks[mask]
  const next = update(current)
  if (next === current) {
    return state
  }
  return {
    ...state,
    masks: { ...state.masks, [mask]: next },
  }
}

function setHiddenId(maskState: RigMaskState, nodeId: string, hidden: boolean): RigMaskState {
  if (maskState.lockedIds.has(nodeId)) {
    return maskState
  }
  const has = maskState.hiddenIds.has(nodeId)
  if (hidden === has) {
    return maskState
  }
  const hiddenIds = new Set(maskState.hiddenIds)
  if (hidden) {
    hiddenIds.add(nodeId)
  } else {
    hiddenIds.delete(nodeId)
  }
  return { ...maskState, hiddenIds }
}

function setLockedId(maskState: RigMaskState, nodeId: string, locked: boolean): RigMaskState {
  const has = maskState.lockedIds.has(nodeId)
  if (locked === has) {
    return maskState
  }
  const lockedIds = new Set(maskState.lockedIds)
  if (locked) {
    lockedIds.add(nodeId)
  } else {
    lockedIds.delete(nodeId)
  }
  return { ...maskState, lockedIds }
}

function nextCollectionId(state: RigTreeState): string {
  const used = new Set<string>()
  for (const mask of RIG_MASK_KINDS) {
    for (const collection of state.masks[mask].collections) {
      used.add(collection.id)
    }
  }
  let index = 1
  while (used.has(`rig-collection-${index}`)) {
    index += 1
  }
  return `rig-collection-${index}`
}

function updateCollection(
  maskState: RigMaskState,
  collectionId: string,
  update: (collection: RigCollection) => RigCollection,
): RigMaskState {
  let changed = false
  const collections = maskState.collections.map((collection) => {
    if (collection.id !== collectionId) return collection
    const next = update(collection)
    if (next !== collection) changed = true
    return next
  })
  return changed ? { ...maskState, collections } : maskState
}

function normalizeSelection(
  selectedIds: readonly string[],
  primaryTargetId: string | null,
  anchorId: string | null,
): { readonly selectedIds: readonly string[]; readonly primaryTargetId: string | null; readonly selectionAnchorId: string | null } {
  const ids = dedupeIds(selectedIds)
  const selectedSet = new Set(ids)
  const primary =
    primaryTargetId !== null && selectedSet.has(primaryTargetId)
      ? primaryTargetId
      : ids.length > 0
        ? ids[ids.length - 1]
        : null
  const anchor =
    anchorId !== undefined && anchorId !== null && selectedSet.has(anchorId)
      ? anchorId
      : primary
  return { selectedIds: ids, primaryTargetId: primary, selectionAnchorId: anchor }
}

/**
 * Reduce one session action. Masks are independent: an action names exactly
 * one mask and never touches the other.
 */
export function reduceRigTreeState(state: RigTreeState, action: RigTreeAction): RigTreeState {
  switch (action.type) {
    case 'set-search':
      return state.searchTerm === action.term ? state : { ...state, searchTerm: action.term }
    case 'set-collapsed': {
      const has = state.collapsedIds.has(action.nodeId)
      if (has === action.collapsed) return state
      const collapsedIds = new Set(state.collapsedIds)
      if (action.collapsed) collapsedIds.add(action.nodeId)
      else collapsedIds.delete(action.nodeId)
      return { ...state, collapsedIds }
    }
    case 'toggle-collapsed': {
      const collapsedIds = new Set(state.collapsedIds)
      if (collapsedIds.has(action.nodeId)) collapsedIds.delete(action.nodeId)
      else collapsedIds.add(action.nodeId)
      return { ...state, collapsedIds }
    }
    case 'expand-node':
      return reduceRigTreeState(state, { type: 'set-collapsed', nodeId: action.nodeId, collapsed: false })
    case 'collapse-node':
      return reduceRigTreeState(state, { type: 'set-collapsed', nodeId: action.nodeId, collapsed: true })
    case 'select-node': {
      if (action.additive === true) {
        if (state.selectedIds.includes(action.nodeId)) {
          const selectedIds = state.selectedIds.filter((id) => id !== action.nodeId)
          return { ...state, ...normalizeSelection(selectedIds, null, null) }
        }
        return {
          ...state,
          ...normalizeSelection([...state.selectedIds, action.nodeId], action.nodeId, action.nodeId),
        }
      }
      return {
        ...state,
        ...normalizeSelection([action.nodeId], action.nodeId, action.nodeId),
      }
    }
    case 'set-selection':
      return { ...state, ...normalizeSelection(action.selectedIds, action.primaryTargetId, action.anchorId ?? null) }
    case 'clear-selection':
      return {
        ...state,
        selectedIds: [],
        primaryTargetId: null,
        selectionAnchorId: null,
      }
    case 'hide-node':
    case 'hide-branch':
      return updateMask(state, action.mask, (mask) => setHiddenId(mask, action.nodeId, true))
    case 'show-node':
    case 'show-branch':
      return updateMask(state, action.mask, (mask) => setHiddenId(mask, action.nodeId, false))
    case 'toggle-hide-node':
    case 'toggle-branch-hide':
      return updateMask(state, action.mask, (mask) =>
        setHiddenId(mask, action.nodeId, !mask.hiddenIds.has(action.nodeId)),
      )
    case 'set-locked':
      return updateMask(state, action.mask, (mask) => setLockedId(mask, action.nodeId, action.locked))
    case 'toggle-lock':
      return updateMask(state, action.mask, (mask) =>
        setLockedId(mask, action.nodeId, !mask.lockedIds.has(action.nodeId)),
      )
    case 'create-collection': {
      const name = action.name.trim()
      const maskState = state.masks[action.mask]
      const collections = maskState.collections
      const collection: RigCollection = {
        id: nextCollectionId(state),
        name: name.length > 0 ? name : `Collection ${collections.length + 1}`,
        nodeIds: dedupeIds(action.nodeIds ?? []),
        enabled: action.enabled ?? true,
      }
      return updateMask(state, action.mask, (mask) => ({
        ...mask,
        collections: [...mask.collections, collection],
      }))
    }
    case 'rename-collection': {
      const name = action.name.trim()
      if (name.length === 0) return state
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) =>
          collection.name === name ? collection : { ...collection, name },
        ),
      )
    }
    case 'delete-collection':
      return updateMask(state, action.mask, (mask) => {
        const collections = mask.collections.filter(
          (collection) => collection.id !== action.collectionId,
        )
        return collections.length === mask.collections.length
          ? mask
          : { ...mask, collections }
      })
    case 'set-collection-enabled':
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) =>
          collection.enabled === action.enabled
            ? collection
            : { ...collection, enabled: action.enabled },
        ),
      )
    case 'toggle-collection':
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) => ({
          ...collection,
          enabled: !collection.enabled,
        })),
      )
    case 'set-collection-members':
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) => {
          const nodeIds = dedupeIds(action.nodeIds)
          if (
            nodeIds.length === collection.nodeIds.length &&
            nodeIds.every((id, index) => collection.nodeIds[index] === id)
          ) {
            return collection
          }
          return { ...collection, nodeIds }
        }),
      )
    case 'add-to-collection':
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) => {
          const nodeIds = dedupeIds([...collection.nodeIds, ...action.nodeIds])
          return nodeIds.length === collection.nodeIds.length
            ? collection
            : { ...collection, nodeIds }
        }),
      )
    case 'remove-from-collection':
      return updateMask(state, action.mask, (mask) =>
        updateCollection(mask, action.collectionId, (collection) => {
          const remove = new Set(action.nodeIds)
          const nodeIds = collection.nodeIds.filter((id) => !remove.has(id))
          return nodeIds.length === collection.nodeIds.length
            ? collection
            : { ...collection, nodeIds }
        }),
      )
    case 'isolate':
      return updateMask(state, action.mask, (mask) => {
        if (mask.isolationNodeIds[mask.isolationNodeIds.length - 1] === action.nodeId) {
          return mask
        }
        return {
          ...mask,
          isolationNodeIds: [...mask.isolationNodeIds, action.nodeId],
        }
      })
    case 'restore-isolation':
      return updateMask(state, action.mask, (mask) => {
        if (mask.isolationNodeIds.length === 0) return mask
        return {
          ...mask,
          isolationNodeIds: mask.isolationNodeIds.slice(0, -1),
        }
      })
    case 'project-replaced':
    case 'reset':
      return createRigTreeState()
  }
}

export interface RigTreeNodeCatalogEntry {
  readonly key: string
  readonly id: string
  readonly kind: RigTreeRowKind
  readonly name: string
  readonly parentKey: string | null
  readonly parentId: string | null
  readonly childKeys: readonly string[]
  readonly joint: RigJoint | null
  readonly geometryOf: string | null
  readonly pathNames: readonly string[]
  readonly accessibleName: string
}

export interface RigTreeNodeCatalog {
  readonly entriesByKey: ReadonlyMap<string, RigTreeNodeCatalogEntry>
  readonly keysById: ReadonlyMap<string, string>
  readonly rootKeys: readonly string[]
  readonly jointIds: readonly string[]
  readonly geometryIds: readonly string[]
  readonly allNodeIds: readonly string[]
  readonly diagnosticsByNodeId: ReadonlyMap<string, readonly RigDisplayDiagnostic[]>
  readonly jointById: ReadonlyMap<string, RigJoint>
  readonly ownerByGeometryId: ReadonlyMap<string, string>
}

interface MutableEntry {
  key: string
  id: string
  kind: RigTreeRowKind
  name: string
  parentKey: string | null
  parentId: string | null
  childKeys: string[]
  joint: RigJoint | null
  geometryOf: string | null
}

function buildCatalog(
  model: RigDisplayModel,
  document?: ProjectDocument,
): RigTreeNodeCatalog {
  const jointById = new Map<string, RigJoint>()
  for (const joint of model.joints) {
    if (!jointById.has(joint.id)) jointById.set(joint.id, joint)
  }
  const partNameById = new Map<string, string>()
  if (document !== undefined) {
    for (const part of document.parts) {
      partNameById.set(part.id, part.name)
    }
  }

  const entriesByKey = new Map<string, MutableEntry>()
  const jointKeyById = new Map<string, string>()
  const geometryKeyById = new Map<string, string>()
  const ownerByGeometryId = new Map<string, string>()
  const geometryIds: string[] = []
  const geometryOrderSeen = new Set<string>()

  for (const joint of model.joints) {
    const key = rigTreeRowKey('joint', joint.id)
    jointKeyById.set(joint.id, key)
    entriesByKey.set(key, {
      key,
      id: joint.id,
      kind: 'joint',
      name: joint.name,
      parentKey: null,
      parentId: null,
      childKeys: [],
      joint,
      geometryOf: null,
    })
  }

  const addGeometry = (geometryId: string, owner: string | null): void => {
    if (geometryOrderSeen.has(geometryId)) return
    geometryOrderSeen.add(geometryId)
    geometryIds.push(geometryId)
    if (owner !== null && !ownerByGeometryId.has(geometryId)) {
      ownerByGeometryId.set(geometryId, owner)
    }
    if (jointKeyById.has(geometryId)) {
      // Explicitly animated part joints are represented by their joint row.
      return
    }
    const key = rigTreeRowKey('geometry', geometryId)
    geometryKeyById.set(geometryId, key)
    entriesByKey.set(key, {
      key,
      id: geometryId,
      kind: 'geometry',
      name: partNameById.get(geometryId) ?? geometryId,
      parentKey: owner !== null ? (jointKeyById.get(owner) ?? null) : null,
      parentId: owner,
      childKeys: [],
      joint: null,
      geometryOf: owner,
    })
  }

  for (const joint of model.joints) {
    for (const geometryId of joint.geometryIds) {
      addGeometry(geometryId, joint.id)
    }
  }
  for (const geometryId of model.unassociatedGeometryIds) {
    addGeometry(geometryId, null)
  }

  // Joint parent links are derived from the live model parentJointId.
  for (const joint of model.joints) {
    const entry = entriesByKey.get(rigTreeRowKey('joint', joint.id))
    if (entry === undefined) continue
    const parentKey =
      joint.parentJointId !== null && jointKeyById.has(joint.parentJointId)
        ? (jointKeyById.get(joint.parentJointId) ?? null)
        : null
    entry.parentKey = parentKey
    entry.parentId = parentKey === null ? null : joint.parentJointId
  }

  // Attach children in model/document order: joints first, then geometry.
  for (const joint of model.joints) {
    const parentKey =
      joint.parentJointId !== null && jointKeyById.has(joint.parentJointId)
        ? (jointKeyById.get(joint.parentJointId) ?? null)
        : null
    if (parentKey === null) continue
    const parent = entriesByKey.get(parentKey)
    const childKey = rigTreeRowKey('joint', joint.id)
    if (parent !== undefined && childKey !== parentKey && !parent.childKeys.includes(childKey)) {
      parent.childKeys.push(childKey)
    }
  }
  for (const geometryId of geometryIds) {
    const key = geometryKeyById.get(geometryId)
    if (key === undefined) continue
    const entry = entriesByKey.get(key)
    if (entry === undefined || entry.parentKey === null) continue
    const parent = entriesByKey.get(entry.parentKey)
    if (parent !== undefined && !parent.childKeys.includes(key)) {
      parent.childKeys.push(key)
    }
  }

  const rootKeys: string[] = []
  const rootSeen = new Set<string>()
  for (const rootId of model.rootJointIds) {
    const key = jointKeyById.get(rootId)
    if (key !== undefined && !rootSeen.has(key)) {
      rootSeen.add(key)
      rootKeys.push(key)
    }
  }
  for (const joint of model.joints) {
    const key = jointKeyById.get(joint.id)
    const entry = key === undefined ? undefined : entriesByKey.get(key)
    if (key !== undefined && entry !== undefined && entry.parentKey === null && !rootSeen.has(key)) {
      rootSeen.add(key)
      rootKeys.push(key)
    }
  }
  for (const geometryId of geometryIds) {
    const key = geometryKeyById.get(geometryId)
    const entry = key === undefined ? undefined : entriesByKey.get(key)
    if (key !== undefined && entry !== undefined && entry.parentKey === null && !rootSeen.has(key)) {
      rootSeen.add(key)
      rootKeys.push(key)
    }
  }

  // Also expose any joint declaration not reachable from the root list so
  // malformed documents never silently drop a stable id.
  const reachable = new Set<string>()
  const walk = (key: string): void => {
    if (reachable.has(key)) return
    reachable.add(key)
    const entry = entriesByKey.get(key)
    if (entry === undefined) return
    for (const childKey of entry.childKeys) walk(childKey)
  }
  for (const key of rootKeys) walk(key)
  for (const joint of model.joints) {
    const key = jointKeyById.get(joint.id)
    if (key !== undefined && !reachable.has(key)) {
      rootKeys.push(key)
      walk(key)
    }
  }
  for (const geometryId of geometryIds) {
    const key = geometryKeyById.get(geometryId)
    if (key !== undefined && !reachable.has(key)) {
      rootKeys.push(key)
      walk(key)
    }
  }

  const pathNamesByKey = new Map<string, readonly string[]>()
  const pathFor = (key: string, seen: Set<string>): readonly string[] => {
    const existing = pathNamesByKey.get(key)
    if (existing !== undefined) return existing
    const entry = entriesByKey.get(key)
    if (entry === undefined) return []
    if (entry.parentKey === null || seen.has(entry.parentKey)) {
      const names = [entry.name]
      pathNamesByKey.set(key, names)
      return names
    }
    const parentPath = pathFor(entry.parentKey, new Set([...seen, key]))
    const names = [...parentPath, entry.name]
    pathNamesByKey.set(key, names)
    return names
  }
  for (const key of entriesByKey.keys()) pathFor(key, new Set([key]))

  const nameCounts = new Map<string, number>()
  for (const entry of entriesByKey.values()) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1)
  }
  const pathCounts = new Map<string, number>()
  for (const entry of entriesByKey.values()) {
    const pathText = pathNamesByKey.get(entry.key)?.join(' > ') ?? entry.name
    const token = `${entry.name}\u0000${pathText}`
    pathCounts.set(token, (pathCounts.get(token) ?? 0) + 1)
  }

  const entriesByKeyFinal = new Map<string, RigTreeNodeCatalogEntry>()
  const keysById = new Map<string, string>()
  for (const entry of entriesByKey.values()) {
    const pathNames = pathNamesByKey.get(entry.key) ?? [entry.name]
    const pathText = pathNames.join(' > ')
    let accessibleName = entry.name
    if ((nameCounts.get(entry.name) ?? 0) > 1) {
      accessibleName = `${entry.name} (${pathText})`
      if ((pathCounts.get(`${entry.name}\u0000${pathText}`) ?? 0) > 1) {
        accessibleName = `${entry.name} (${pathText}) [${entry.id}]`
      }
    }
    entriesByKeyFinal.set(entry.key, {
      ...entry,
      childKeys: [...entry.childKeys],
      pathNames,
      accessibleName,
    })
    if (!keysById.has(entry.id)) keysById.set(entry.id, entry.key)
  }

  const diagnosticsByNodeId = new Map<string, RigDisplayDiagnostic[]>()
  for (const diagnostic of model.diagnostics) {
    if (diagnostic.nodeId === undefined) continue
    const bucket = diagnosticsByNodeId.get(diagnostic.nodeId) ?? []
    bucket.push(diagnostic)
    diagnosticsByNodeId.set(diagnostic.nodeId, bucket)
  }

  const jointIds = model.joints.map((joint) => joint.id)
  const allNodeIds = [...new Set([...jointIds, ...geometryIds])]

  return {
    entriesByKey: entriesByKeyFinal,
    keysById,
    rootKeys,
    jointIds,
    geometryIds,
    allNodeIds,
    diagnosticsByNodeId,
    jointById,
    ownerByGeometryId,
  }
}

function jointSubtreeIds(catalog: RigTreeNodeCatalog, jointId: string): string[] {
  if (!catalog.jointById.has(jointId)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  const stack = [jointId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (seen.has(current)) continue
    seen.add(current)
    const joint = catalog.jointById.get(current)
    if (joint === undefined) continue
    ids.push(current)
    for (let index = joint.childJointIds.length - 1; index >= 0; index -= 1) {
      const childId = joint.childJointIds[index]
      if (childId !== undefined && catalog.jointById.has(childId)) stack.push(childId)
    }
  }
  return ids
}

/**
 * Concrete node ids affected by a mask action on `nodeId`. Branch actions
 * include descendants for the mask's hierarchy; controls only contain joint
 * ids, while mesh contains joint branch ids plus all attached geometry ids.
 */
export function rigMaskTargetIds(
  model: RigDisplayModel,
  mask: RigMaskKind,
  nodeId: string,
  mode: 'node' | 'branch' = 'node',
  document?: ProjectDocument,
): string[] {
  const catalog = buildCatalogForModel(model, document)
  return maskTargetIdsWithCatalog(catalog, mask, nodeId, mode)
}

function maskTargetIdsWithCatalog(
  catalog: RigTreeNodeCatalog,
  mask: RigMaskKind,
  nodeId: string,
  mode: 'node' | 'branch',
): string[] {
  const exists = catalog.keysById.has(nodeId)
  if (!exists) return []
  if (mask === 'controls') {
    if (!catalog.jointById.has(nodeId)) return []
    return mode === 'branch' ? jointSubtreeIds(catalog, nodeId) : [nodeId]
  }
  if (mode === 'node') return [nodeId]
  if (catalog.jointById.has(nodeId)) {
    const jointIds = jointSubtreeIds(catalog, nodeId)
    const jointSet = new Set(jointIds)
    const targets = [...jointIds]
    for (const geometryId of catalog.geometryIds) {
      const owner = catalog.ownerByGeometryId.get(geometryId)
      if (
        (owner !== undefined && jointSet.has(owner)) ||
        jointSet.has(geometryId)
      ) {
        if (!targets.includes(geometryId)) targets.push(geometryId)
      }
    }
    return targets
  }
  return [nodeId]
}

const catalogCache = new WeakMap<RigDisplayModel, { readonly document: ProjectDocument | undefined; readonly catalog: RigTreeNodeCatalog }>()

function buildCatalogForModel(
  model: RigDisplayModel,
  document?: ProjectDocument,
): RigTreeNodeCatalog {
  const cached = catalogCache.get(model)
  if (cached !== undefined && cached.document === document) return cached.catalog
  const catalog = buildCatalog(model, document)
  catalogCache.set(model, { document, catalog })
  return catalog
}

function ancestorsForMask(
  catalog: RigTreeNodeCatalog,
  mask: RigMaskKind,
  nodeId: string,
): string[] {
  const joint = catalog.jointById.get(nodeId)
  const ancestors: string[] = []
  if (joint !== undefined) {
    const seen = new Set<string>([joint.id])
    let parentId = joint.parentJointId
    while (parentId !== null && catalog.jointById.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId)
      ancestors.push(parentId)
      parentId = catalog.jointById.get(parentId)?.parentJointId ?? null
    }
    return ancestors
  }
  if (mask === 'mesh') {
    const owner = catalog.ownerByGeometryId.get(nodeId)
    if (owner !== undefined && owner !== nodeId && catalog.jointById.has(owner)) {
      const seen = new Set<string>([nodeId])
      let current: string | null = owner
      while (current !== null && catalog.jointById.has(current) && !seen.has(current)) {
        seen.add(current)
        ancestors.push(current)
        current = catalog.jointById.get(current)?.parentJointId ?? null
      }
    }
  }
  return ancestors
}

export interface RigMaskResolution {
  readonly mask: RigMaskKind
  readonly nodeIds: readonly string[]
  /** Visible ids in this mask (after hide, lock, isolation and collections). */
  readonly visibleIds: ReadonlySet<string>
  /** Ids not visible in this mask (complement over nodeIds). */
  readonly hiddenIds: ReadonlySet<string>
  /** Ids hidden by the explicit hide set or an explicitly hidden ancestor. */
  readonly hideSetHiddenIds: ReadonlySet<string>
  /** Ids locked directly or through a locked ancestor. */
  readonly lockedIds: ReadonlySet<string>
  /** Active isolation scope, or null when nothing is isolated. */
  readonly isolationRootId: string | null
  readonly isolationStack: readonly string[]
  readonly isolatedIds: ReadonlySet<string> | null
  readonly collectionIdsByNodeId: ReadonlyMap<string, readonly string[]>
  readonly enabledCollectionIdsByNodeId: ReadonlyMap<string, readonly string[]>
}

function buildMaskResolution(
  catalog: RigTreeNodeCatalog,
  mask: RigMaskKind,
  maskState: RigMaskState,
): RigMaskResolution {
  const nodeIds = mask === 'controls' ? catalog.jointIds : catalog.allNodeIds
  const nodeSet = new Set(nodeIds)

  let isolationRootId: string | null = null
  let isolationScope: Set<string> | null = null
  for (let index = maskState.isolationNodeIds.length - 1; index >= 0; index -= 1) {
    const candidate = maskState.isolationNodeIds[index]
    if (candidate === undefined || !nodeSet.has(candidate)) continue
    if (mask === 'controls' && !catalog.jointById.has(candidate)) continue
    isolationRootId = candidate
    isolationScope = new Set(maskTargetIdsWithCatalog(catalog, mask, candidate, 'branch'))
    break
  }

  // Inclusive collection coverage: an enabled collection covers its members
  // and their mask branch, but final visibility still checks explicit hide
  // and lock below.
  const collectionIdsByNodeId = new Map<string, string[]>()
  const enabledCollectionIdsByNodeId = new Map<string, string[]>()
  const enabledCoverage = new Set<string>()
  for (const collection of maskState.collections) {
    const covered = new Set<string>()
    for (const memberId of collection.nodeIds) {
      for (const targetId of maskTargetIdsWithCatalog(catalog, mask, memberId, 'branch')) {
        covered.add(targetId)
        if (collection.enabled) enabledCoverage.add(targetId)
      }
    }
    for (const id of covered) {
      const all = collectionIdsByNodeId.get(id) ?? []
      all.push(collection.id)
      collectionIdsByNodeId.set(id, all)
      if (collection.enabled) {
        const enabled = enabledCollectionIdsByNodeId.get(id) ?? []
        enabled.push(collection.id)
        enabledCollectionIdsByNodeId.set(id, enabled)
      }
    }
  }

  const visibleIds = new Set<string>()
  const hiddenIds = new Set<string>()
  const hideSetHiddenIds = new Set<string>()
  const lockedIds = new Set<string>()

  for (const id of nodeIds) {
    const ancestors = ancestorsForMask(catalog, mask, id)
    const selfHidden = maskState.hiddenIds.has(id)
    const ancestorHidden = ancestors.some((ancestor) => maskState.hiddenIds.has(ancestor))
    const selfLocked = maskState.lockedIds.has(id)
    const ancestorLocked = ancestors.some((ancestor) => maskState.lockedIds.has(ancestor))
    const locked = selfLocked || ancestorLocked
    const hideBySet = selfHidden || ancestorHidden
    // A self lock keeps an ancestor's branch hide from hiding this node;
    // explicit self hide still wins, and collection inclusion never overrides
    // either explicit hide or lock.
    const hiddenEffective = selfHidden || (ancestorHidden && !selfLocked)
    const isolated = isolationScope === null ? true : isolationScope.has(id)
    const included = enabledCoverage.has(id) && !locked
    const visible = !hiddenEffective && (isolated || included)
    if (visible) visibleIds.add(id)
    else hiddenIds.add(id)
    if (hideBySet) hideSetHiddenIds.add(id)
    if (locked) lockedIds.add(id)
  }
  return {
    mask,
    nodeIds,
    visibleIds,
    hiddenIds,
    hideSetHiddenIds,
    lockedIds,
    isolationRootId,
    isolationStack: [...maskState.isolationNodeIds],
    isolatedIds: isolationScope,
    collectionIdsByNodeId,
    enabledCollectionIdsByNodeId,
  }
}

export interface RigTreeFilter {
  readonly term: string
  readonly active: boolean
  readonly matchedKeys: ReadonlySet<string>
  readonly visibleKeys: ReadonlySet<string>
  /** Keys that must be shown expanded because a matching descendant exists. */
  readonly ancestorOfMatchKeys: ReadonlySet<string>
  readonly hasMatches: boolean
}

export interface RigTreeBuildOptions {
  readonly document?: ProjectDocument
}

export function normalizeRigTreeSearch(query: string): string {
  return query.trim().toLocaleLowerCase()
}

function buildFilter(
  catalog: RigTreeNodeCatalog,
  query: string,
): RigTreeFilter {
  const term = normalizeRigTreeSearch(query)
  const matchedKeys = new Set<string>()
  const visibleKeys = new Set<string>()
  const ancestorOfMatchKeys = new Set<string>()
  if (term.length === 0) {
    for (const key of catalog.entriesByKey.keys()) visibleKeys.add(key)
    return {
      term,
      active: false,
      matchedKeys,
      visibleKeys,
      ancestorOfMatchKeys,
      hasMatches: catalog.entriesByKey.size > 0,
    }
  }
  for (const entry of catalog.entriesByKey.values()) {
    if (!entry.name.toLocaleLowerCase().includes(term)) continue
    matchedKeys.add(entry.key)
    visibleKeys.add(entry.key)
    let parentKey = entry.parentKey
    const seen = new Set<string>([entry.key])
    while (parentKey !== null && !seen.has(parentKey)) {
      seen.add(parentKey)
      visibleKeys.add(parentKey)
      ancestorOfMatchKeys.add(parentKey)
      parentKey = catalog.entriesByKey.get(parentKey)?.parentKey ?? null
    }
  }
  return {
    term,
    active: true,
    matchedKeys,
    visibleKeys,
    ancestorOfMatchKeys,
    hasMatches: matchedKeys.size > 0,
  }
}

export function filterRigTree(
  model: RigDisplayModel,
  query: string,
  options: RigTreeBuildOptions = {},
): RigTreeFilter {
  const catalog = buildCatalogForModel(model, options.document)
  return buildFilter(catalog, query)
}

export interface RigRowMaskState {
  readonly present: boolean
  readonly visible: boolean
  readonly hidden: boolean
  readonly hideSetHidden: boolean
  readonly selfHidden: boolean
  readonly locked: boolean
  readonly selfLocked: boolean
  readonly isolated: boolean
  readonly isolationRoot: boolean
  readonly collectionIds: readonly string[]
  readonly enabledCollectionIds: readonly string[]
}

export interface RigTreeRow {
  readonly key: string
  readonly id: string
  readonly kind: RigTreeRowKind
  readonly maskKind: RigMaskKind
  readonly name: string
  readonly label: string
  readonly pathNames: readonly string[]
  readonly parentId: string | null
  readonly parentKey: string | null
  readonly depth: number
  readonly childKeys: readonly string[]
  readonly hasChildren: boolean
  readonly expanded: boolean
  readonly matched: boolean
  readonly selected: boolean
  readonly primary: boolean
  /** Own-mask convenience mirrors; both independent masks remain on `masks`. */
  readonly visible: boolean
  readonly hidden: boolean
  readonly explicitlyHidden: boolean
  readonly locked: boolean
  readonly isolated: boolean
  readonly isolationRoot: boolean
  readonly masks: Readonly<Record<RigMaskKind, RigRowMaskState>>
  readonly bindingName: string | null
  /** Skeletal (skin-v1) joint flag; bindingName stays stable across display renames. */
  readonly isSkeletalJoint?: boolean
  /** End-guide hit id (`end:<jointId>`) for skeletal joints, when present. */
  readonly endGuideId?: string | null
  readonly jointKind: RigJointKind | null
  readonly sources: readonly RigJointSource[]
  readonly clipIds: readonly string[]
  readonly geometryOf: string | null
  readonly diagnostics: readonly RigDisplayDiagnostic[]
  readonly hasDiagnostics: boolean
  readonly collectionIds: readonly string[]
}

export interface RigTreeView {
  readonly filter: RigTreeFilter
  readonly rows: readonly RigTreeRow[]
  readonly allRowCount: number
  readonly selectedIds: readonly string[]
  readonly primaryTargetId: string | null
  readonly primaryTargetRow: RigTreeRow | null
  readonly primaryTargetHidden: boolean
  /** Selected ids that are not currently rendered (filtered, collapsed or missing). */
  readonly filteredOutSelectionIds: readonly string[]
  /** Selected valid ids hidden by their own mask visibility. */
  readonly visibilityHiddenSelectionIds: readonly string[]
  /** Union of filtered and visibility-hidden selections (minus missing ids). */
  readonly hiddenSelectionIds: readonly string[]
  /** Selected ids no longer present in the live model. */
  readonly missingSelectionIds: readonly string[]
  readonly diagnostics: readonly RigDisplayDiagnostic[]
  readonly masks: Readonly<Record<RigMaskKind, RigMaskResolution>>
  readonly collections: Readonly<Record<RigMaskKind, readonly RigCollection[]>>
}

function rowMaskState(
  resolution: RigMaskResolution,
  maskState: RigMaskState,
  id: string,
): RigRowMaskState {
  const present = resolution.nodeIds.includes(id)
  const visible = resolution.visibleIds.has(id)
  return {
    present,
    visible,
    hidden: present && !visible,
    hideSetHidden: resolution.hideSetHiddenIds.has(id),
    selfHidden: maskState.hiddenIds.has(id),
    locked: resolution.lockedIds.has(id),
    selfLocked: maskState.lockedIds.has(id),
    isolated: resolution.isolatedIds?.has(id) ?? false,
    isolationRoot: resolution.isolationRootId === id,
    collectionIds: resolution.collectionIdsByNodeId.get(id) ?? [],
    enabledCollectionIds: resolution.enabledCollectionIdsByNodeId.get(id) ?? [],
  }
}

export function buildRigTreeView(
  model: RigDisplayModel,
  state: RigTreeState,
  options: RigTreeBuildOptions = {},
): RigTreeView {
  const catalog = buildCatalogForModel(model, options.document)
  const filter = buildFilter(catalog, state.searchTerm)
  const controlsResolution = buildMaskResolution(catalog, 'controls', state.masks.controls)
  const meshResolution = buildMaskResolution(catalog, 'mesh', state.masks.mesh)

  const rawSelected = dedupeIds(state.selectedIds)
  const selectedValid = rawSelected.filter((id) => catalog.keysById.has(id))
  const selectedSet = new Set(selectedValid)
  const primaryTargetId =
    state.primaryTargetId !== null && selectedSet.has(state.primaryTargetId)
      ? state.primaryTargetId
      : selectedValid.length > 0
        ? selectedValid[selectedValid.length - 1]
        : null

  const maskStateById = (mask: RigMaskKind, id: string): RigRowMaskState =>
    rowMaskState(
      mask === 'controls' ? controlsResolution : meshResolution,
      state.masks[mask],
      id,
    )

  const rows: RigTreeRow[] = []
  const visit = (key: string, depth: number, visited: Set<string>): void => {
    if (visited.has(key)) return
    const entry = catalog.entriesByKey.get(key)
    if (entry === undefined) return
    if (filter.active && !filter.visibleKeys.has(key)) return
    visited.add(key)
    const visibleChildKeys = entry.childKeys.filter(
      (childKey) => !filter.active || filter.visibleKeys.has(childKey),
    )
    const hasChildren = visibleChildKeys.length > 0
    const expanded =
      hasChildren &&
      (!state.collapsedIds.has(entry.id) || (filter.active && filter.ancestorOfMatchKeys.has(key)))
    const controls = maskStateById('controls', entry.id)
    const mesh = maskStateById('mesh', entry.id)
    const own = entry.kind === 'joint' ? controls : mesh
    const joint = entry.joint
    const diagnostics = catalog.diagnosticsByNodeId.get(entry.id) ?? []
    const row: RigTreeRow = {
      key: entry.key,
      id: entry.id,
      kind: entry.kind,
      maskKind: entry.kind === 'joint' ? 'controls' : 'mesh',
      name: entry.name,
      label:
        joint?.isSkeletalJoint && joint.bindingName && joint.bindingName !== entry.accessibleName
          ? `${entry.accessibleName} (${joint.bindingName})`
          : entry.accessibleName,
      pathNames: entry.pathNames,
      parentId: entry.parentId,
      parentKey: entry.parentKey,
      depth,
      childKeys: visibleChildKeys,
      hasChildren,
      expanded,
      matched: filter.matchedKeys.has(key),
      selected: selectedSet.has(entry.id),
      primary: entry.id === primaryTargetId,
      visible: own.visible,
      hidden: own.hidden,
      explicitlyHidden: own.hideSetHidden,
      locked: own.locked,
      isolated: own.isolated,
      isolationRoot: own.isolationRoot,
      masks: { controls, mesh },
      bindingName: joint?.bindingName ?? null,
      ...(joint?.isSkeletalJoint
        ? {
            isSkeletalJoint: true,
            endGuideId: joint.endWorldPosition ? `end:${entry.id}` : null,
          }
        : {}),
      jointKind: joint?.kind ?? null,
      sources: joint?.sources ?? [],
      clipIds: joint?.clipIds ?? [],
      geometryOf: entry.geometryOf,
      diagnostics,
      hasDiagnostics: diagnostics.length > 0,
      collectionIds:
        entry.kind === 'joint' ? controls.collectionIds : mesh.collectionIds,
    }
    rows.push(row)
    if (expanded) {
      for (const childKey of visibleChildKeys) {
        visit(childKey, depth + 1, visited)
      }
    }
  }
  const visited = new Set<string>()
  for (const rootKey of catalog.rootKeys) {
    visit(rootKey, 0, visited)
  }

  const visibleRowById = new Map<string, RigTreeRow>()
  for (const row of rows) {
    if (!visibleRowById.has(row.id)) visibleRowById.set(row.id, row)
  }
  const filteredOutSelectionIds: string[] = []
  const visibilityHiddenSelectionIds: string[] = []
  const hiddenSelectionIds: string[] = []
  for (const id of rawSelected) {
    const row = visibleRowById.get(id)
    const filteredOut = row === undefined
    const visibilityHidden = row !== undefined && row.hidden
    if (filteredOut) filteredOutSelectionIds.push(id)
    if (visibilityHidden) visibilityHiddenSelectionIds.push(id)
    if (filteredOut || visibilityHidden) hiddenSelectionIds.push(id)
  }
  const missingSelectionIds = rawSelected.filter(
    (id) => !catalog.keysById.has(id),
  )
  const primaryTargetRow =
    primaryTargetId === null ? null : (visibleRowById.get(primaryTargetId) ?? null)
  const primaryTargetHidden =
    (primaryTargetId !== null && hiddenSelectionIds.includes(primaryTargetId)) ||
    (state.primaryTargetId !== null &&
      missingSelectionIds.includes(state.primaryTargetId))

  return {
    filter,
    rows,
    allRowCount: catalog.entriesByKey.size,
    selectedIds: selectedValid,
    primaryTargetId,
    primaryTargetRow,
    primaryTargetHidden,
    filteredOutSelectionIds,
    visibilityHiddenSelectionIds,
    hiddenSelectionIds,
    missingSelectionIds,
    diagnostics: model.diagnostics,
    masks: { controls: controlsResolution, mesh: meshResolution },
    collections: {
      controls: state.masks.controls.collections,
      mesh: state.masks.mesh.collections,
    },
  }
}

export function rigTreeSelectionFromState(state: RigTreeState): RigTreeSelection {
  return {
    primaryTargetId: state.primaryTargetId,
    selectedIds: state.selectedIds,
  }
}

export interface RigTreeSelectionOptions {
  readonly additive?: boolean
  readonly range?: boolean
}

export interface RigTreeSelectionResult {
  readonly selection: RigTreeSelection
  readonly anchorId: string | null
}

/**
 * Resolve a click/keyboard selection against the currently rendered rows.
 * Range selection spans only active (visible/filtered) rows and ends on the
 * target row; missing anchors fall back to a single-row selection.
 */
export function nextRigTreeSelection(
  state: RigTreeState,
  rows: readonly RigTreeRow[],
  rowKey: string,
  options: RigTreeSelectionOptions = {},
): RigTreeSelectionResult {
  const row = rows.find((candidate) => candidate.key === rowKey)
  if (row === undefined) {
    return {
      selection: rigTreeSelectionFromState(state),
      anchorId: state.selectionAnchorId,
    }
  }
  if (options.range === true) {
    const anchorKey = state.selectionAnchorId ?? state.primaryTargetId
    const anchorRow =
      anchorKey === null
        ? undefined
        : rows.find((candidate) => candidate.id === anchorKey)
    if (anchorRow !== undefined) {
      const anchorIndex = rows.indexOf(anchorRow)
      const targetIndex = rows.indexOf(row)
      const from = Math.min(anchorIndex, targetIndex)
      const to = Math.max(anchorIndex, targetIndex)
      const between = rows.slice(from, to + 1).map((candidate) => candidate.id)
      const selectedIds =
        anchorIndex <= targetIndex ? between : between.reverse()
      return {
        selection: { primaryTargetId: row.id, selectedIds },
        anchorId: anchorRow.id,
      }
    }
  }
  if (options.additive === true) {
    if (state.selectedIds.includes(row.id)) {
      const selectedIds = state.selectedIds.filter((id) => id !== row.id)
      const primary =
        selectedIds.length > 0 ? selectedIds[selectedIds.length - 1] : null
      return {
        selection: { primaryTargetId: primary, selectedIds },
        anchorId: primary,
      }
    }
    const selectedIds = [...state.selectedIds, row.id]
    return {
      selection: { primaryTargetId: row.id, selectedIds },
      anchorId: row.id,
    }
  }
  return {
    selection: { primaryTargetId: row.id, selectedIds: [row.id] },
    anchorId: row.id,
  }
}

export type RigTreeKeyAction =
  | { readonly type: 'move'; readonly key: string }
  | { readonly type: 'expand'; readonly nodeId: string }
  | { readonly type: 'collapse'; readonly nodeId: string }
  | { readonly type: 'select'; readonly nodeId: string; readonly key: string }
  | { readonly type: 'none' }

/**
 * Resolve arrow/Home/End/Enter/Space keys on the flattened active rows.
 * Arrow keys traverse the rendered focus order; Right expands or enters the
 * first child; Left collapses or jumps to the parent row.
 */
export function resolveRigTreeKey(
  rows: readonly RigTreeRow[],
  currentKey: string,
  key: string,
): RigTreeKeyAction {
  const index = rows.findIndex((row) => row.key === currentKey)
  if (index < 0) return { type: 'none' }
  const current = rows[index]
  const moveTo = (row: RigTreeRow | undefined): RigTreeKeyAction =>
    row === undefined ? { type: 'none' } : { type: 'move', key: row.key }
  switch (key) {
    case 'ArrowDown':
      return moveTo(rows[index + 1])
    case 'ArrowUp':
      return moveTo(rows[index - 1])
    case 'Home':
      return moveTo(rows[0])
    case 'End':
      return moveTo(rows[rows.length - 1])
    case 'ArrowRight': {
      if (current === undefined || !current.hasChildren) return { type: 'none' }
      if (!current.expanded) return { type: 'expand', nodeId: current.id }
      const firstChild = rows.find((row) => row.key === current.childKeys[0])
      return moveTo(firstChild ?? rows[index + 1])
    }
    case 'ArrowLeft': {
      if (current === undefined) return { type: 'none' }
      if (current.expanded && current.hasChildren) {
        return { type: 'collapse', nodeId: current.id }
      }
      if (current.parentKey === null) return { type: 'none' }
      return moveTo(rows.find((row) => row.key === current.parentKey))
    }
    case 'Enter':
    case ' ':
      return current === undefined
        ? { type: 'none' }
        : { type: 'select', nodeId: current.id, key: current.key }
    default:
      return { type: 'none' }
  }
}

export interface RigTreeRowKeyEvent {
  readonly key: string
  readonly target: unknown
  readonly currentTarget: unknown
  preventDefault(): void
  stopPropagation(): void
}

/**
 * Resolve a row keydown while ignoring events bubbled from nested controls.
 * Nested disclosure/action buttons keep native Enter/Space activation because
 * the row handler neither prevents default nor stops propagation for them.
 */
export function resolveRigTreeRowKeyEvent(
  rows: readonly RigTreeRow[],
  currentKey: string,
  event: RigTreeRowKeyEvent,
): RigTreeKeyAction {
  if (event.target !== event.currentTarget) return { type: 'none' }
  const action = resolveRigTreeKey(rows, currentKey, event.key)
  if (action.type === 'none') return action
  event.preventDefault()
  event.stopPropagation()
  return action
}

/**
 * Expand every ancestor of `nodeId` in the collapsed set (selection reveal).
 * The node itself is not expanded; unknown ids keep the set unchanged.
 */
export function expandRigTreeAncestors(
  model: RigDisplayModel,
  collapsedIds: ReadonlySet<string>,
  nodeId: string,
  options: RigTreeBuildOptions = {},
): ReadonlySet<string> {
  const catalog = buildCatalogForModel(model, options.document)
  const key = catalog.keysById.get(nodeId)
  if (key === undefined) return collapsedIds
  let next: Set<string> | null = null
  let parentKey = catalog.entriesByKey.get(key)?.parentKey ?? null
  const seen = new Set<string>([key])
  while (parentKey !== null && !seen.has(parentKey)) {
    seen.add(parentKey)
    const parentId = catalog.entriesByKey.get(parentKey)?.id
    if (parentId !== undefined && collapsedIds.has(parentId)) {
      next ??= new Set(collapsedIds)
      next.delete(parentId)
    }
    parentKey = catalog.entriesByKey.get(parentKey)?.parentKey ?? null
  }
  return next ?? collapsedIds
}

function pruneSet(
  input: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
): { readonly value: ReadonlySet<string>; readonly changed: boolean } {
  let changed = false
  const next = new Set<string>()
  for (const id of input) {
    if (allowed.has(id)) next.add(id)
    else changed = true
  }
  return { value: changed ? next : input, changed }
}

/**
 * Reconcile session state with the live model after deletions, undo,
 * reparenting or renames. Existing ids (and every mask/collection/isolation
 * entry that still resolves) are kept untouched; only missing ids are pruned.
 * Project replacement must additionally dispatch `project-replaced` to reset
 * session-only collections and masks completely.
 */
export function reconcileRigTreeState(
  model: RigDisplayModel,
  state: RigTreeState,
  options: RigTreeBuildOptions = {},
): RigTreeState {
  const catalog = buildCatalogForModel(model, options.document)
  const allAllowed = new Set(catalog.allNodeIds)
  const controlsAllowed = new Set(catalog.jointIds)

  let changed = false
  const collapsed = pruneSet(state.collapsedIds, allAllowed)
  if (collapsed.changed) changed = true

  const validSelected = state.selectedIds.filter((id) => allAllowed.has(id))
  if (validSelected.length !== state.selectedIds.length) changed = true
  const selectedIds = dedupeIds(validSelected)
  const selectedSet = new Set(selectedIds)
  const primaryTargetId =
    state.primaryTargetId !== null && selectedSet.has(state.primaryTargetId)
      ? state.primaryTargetId
      : selectedIds.length > 0
        ? selectedIds[selectedIds.length - 1]
        : null
  if (primaryTargetId !== state.primaryTargetId) changed = true
  const selectionAnchorId =
    state.selectionAnchorId !== null && selectedSet.has(state.selectionAnchorId)
      ? state.selectionAnchorId
      : primaryTargetId
  if (selectionAnchorId !== state.selectionAnchorId) changed = true

  const masks = { ...state.masks }
  for (const mask of RIG_MASK_KINDS) {
    const maskState = state.masks[mask]
    const allowed = mask === 'controls' ? controlsAllowed : allAllowed
    const hidden = pruneSet(maskState.hiddenIds, allowed)
    const locked = pruneSet(maskState.lockedIds, allowed)
    let collectionsChanged = false
    const collections: RigCollection[] = []
    for (const collection of maskState.collections) {
      const nodeIds = dedupeIds(collection.nodeIds.filter((id) => allowed.has(id)))
      if (nodeIds.length !== collection.nodeIds.length) {
        collectionsChanged = true
        collections.push({ ...collection, nodeIds })
      } else {
        collections.push(collection)
      }
    }
    const isolationNodeIds = maskState.isolationNodeIds.filter((id) => {
      if (!allowed.has(id)) return false
      if (mask === 'controls' && !catalog.jointById.has(id)) return false
      return true
    })
    const isolationChanged = isolationNodeIds.length !== maskState.isolationNodeIds.length
    if (hidden.changed || locked.changed || collectionsChanged || isolationChanged) {
      changed = true
      masks[mask] = {
        hiddenIds: hidden.value,
        lockedIds: locked.value,
        collections: collectionsChanged ? collections : maskState.collections,
        isolationNodeIds: isolationChanged
          ? isolationNodeIds
          : maskState.isolationNodeIds,
      }
    } else {
      masks[mask] = maskState
    }
  }

  if (!changed) return state
  return {
    searchTerm: state.searchTerm,
    collapsedIds: collapsed.value,
    selectedIds,
    primaryTargetId,
    selectionAnchorId,
    masks,
  }
}

/** Export the catalog builder for integration and diagnostics lookups. */
export function inspectRigTreeNodes(
  model: RigDisplayModel,
  options: RigTreeBuildOptions = {},
): RigTreeNodeCatalog {
  return buildCatalogForModel(model, options.document)
}
