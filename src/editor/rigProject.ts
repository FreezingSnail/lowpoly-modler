/**
 * Create a new project from a reusable Shared Rig (R4).
 *
 * Pure planner: copies a source document's recorded control hierarchy into
 * fresh group ids (stable binding names and rest transforms preserved),
 * maps selected clips onto the fresh ids with fresh clip ids, carries slot
 * contracts anchored to included controls, optionally stamps family
 * metadata, and validates the result against the R3 family comparer.
 * Source is never mutated; any rejection is atomic (throws, no document).
 * Socket subtrees are excluded via `socketOf`. The created document is
 * self-contained: reopening it needs no source file.
 */
import {
  createGroup,
  createProject,
  socketOf,
  validateProjectDocument,
  type GroupRecord,
  type ProjectDocument,
} from './document'
import type { AnimationClip } from './animationTypes'
import { resolveClipFps, validateClipFps } from './clipClock'
import {
  cloneLibraryClip,
  cloneSharedRigSlot,
  validateSharedRigDefinition,
  type SharedRigDefinition,
  type SharedRigFamilyMetadata,
  type SharedRigSlot,
} from './sharedRig'
import {
  canonicalizeRigFamily,
  compareRigFamilies,
  layoutDigestOf,
  rigFamilySourceFromDocument,
  type RigFamilySource,
  type RigSlotDefinition,
} from './sharedRigCompare'
import type { DocumentEdit } from './session'
import { resolvePoseBindings, savedPoses, type SavedPose } from './poseLibrary'
import { clonePropertyTracks } from './propertyLanes'
import { cloneAnimationLayers } from './animationLayers'

export interface CreateRigProjectOptions {
  projectId: string
  projectName?: string
  /** Explicit control subset by binding name; must include root + ancestors. */
  controlBindings?: readonly string[]
  /** Clip ids from source.clips (promoted into the new project's clips). */
  clipIds?: readonly string[]
  /** Explicit library clip ids from source.sharedRig.libraryClips; only these are copied into sharedRig.libraryClips. */
  libraryClipIds?: readonly string[]
  /** Saved-pose ids to preserve (default: all compatible); unknown ids fail. */
  poseIds?: readonly string[]
  /** Set false to drop all saved poses (default true). */
  includeSavedPoses?: boolean
  /** Also include all source library clips (default false). */
  includeLibraryClips?: boolean
  /** Copy source parts under included controls as removable reference geometry (extras.rigReference=true). */
  includeReferenceGeometry?: boolean
  /** Derive slots from existing socket datums (socketOf) and add them (deduped by id). */
  deriveSocketSlots?: boolean
  /** Slot overrides/additions applied to the new rig (validated). */
  slots?: readonly SharedRigSlot[]
  /** Family metadata override; defaults to source family or a fresh stamp. */
  family?: SharedRigFamilyMetadata
  /** Expected family source; mismatch rejects (incompatible family). */
  expectedFamily?: RigFamilySource
  /** Deterministic id factory; defaults derive from projectId. */
  idFactory?: (kind: 'group' | 'clip' | 'part', sourceId: string) => string
}

export interface RigProjectPreview {
  namespace: string
  controls: { bindingName: string; parentBinding: string | null; included: boolean; excludedReason?: string }[]
  slots: { id: string; anchorBinding: string; required: boolean; included: boolean }[]
  /** Slots derivable from socket datums in the source. */
  socketSlots: SharedRigSlot[]
  clips: { id: string; name: string; source: 'clip' | 'library'; included: boolean; reason?: string }[]
  poses: { id: string; name: string; included: boolean; reason?: string }[]
  /** Rest guide rows for every control (included flagged). */
  restGuide: RigRestGuideRow[]
  /** Reference-geometry parts that would be copied when enabled. */
  referenceParts: { id: string; name: string; parentBinding: string | null; included: boolean; excludedReason?: string }[]
  issues: string[]
}

export interface RigRestGuideRow {
  bindingName: string
  parentBinding: string | null
  included: boolean
  position: { x: number; y: number; z: number }
  rotation: { x: number; y: number; z: number; w: number }
  scale: { x: number; y: number; z: number }
  pivot: { x: number; y: number; z: number }
}

/** Pure rest-guide builder from a source document's recorded controls. */
export function buildRigRestGuide(source: ProjectDocument): RigRestGuideRow[] {
  const rig = source.sharedRig
  if (rig === undefined) return []
  const parentBinding = (parentGroupId: string | null): string | null =>
    parentGroupId === null ? null : (rig.controls.find((c) => c.groupId === parentGroupId)?.bindingName ?? null)
  return rig.controls.map((c) => ({
    bindingName: c.bindingName,
    parentBinding: parentBinding(c.parentGroupId),
    included: true,
    position: { ...c.rest.position }, rotation: { ...c.rest.rotation },
    scale: { ...c.rest.scale }, pivot: { ...c.rest.pivot },
  }))
}

/** True when a part is removable copied reference geometry. */
export function isRigReferencePart(part: { extras?: unknown }): boolean {
  return typeof part.extras === 'object' && part.extras !== null && !Array.isArray(part.extras)
    && (part.extras as Record<string, unknown>).rigReference === true
}

/** Remove all parts marked as rig reference geometry; identity when none. */
export function removeRigReferenceGeometry<T extends ProjectDocument>(document: T): T {
  if (!document.parts.some(isRigReferencePart)) return document
  return { ...document, parts: document.parts.filter((p) => !isRigReferencePart(p)) }
}

/**
 * Derive slot definitions from socket datum groups (`socketOf`).
 * Each socket group's nearest ancestor rig control is its anchor;
 * mountInJoint is the socket group's local transform in that joint.
 * Role `mount` slots are required; other roles are optional.
 */
export function deriveSocketRigSlots(source: ProjectDocument): SharedRigSlot[] {
  const rig = source.sharedRig
  if (rig === undefined) return []
  const controlByGroupId = new Map(rig.controls.map((c) => [c.groupId, c]))
  const groupById = new Map(source.groups.map((g) => [g.id, g]))
  const slots: SharedRigSlot[] = []
  const usedIds = new Set<string>()
  for (const group of source.groups) {
    const socket = socketOf(group)
    if (socket === null) continue
    // Nearest ancestor (starting at parent) that is a recorded control.
    let anchor: string | null = null
    let cursor: string | null = group.parentGroupId
    const seen = new Set<string>()
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor)
      const control = controlByGroupId.get(cursor)
      if (control !== undefined) { anchor = control.bindingName; break }
      cursor = groupById.get(cursor)?.parentGroupId ?? null
    }
    if (anchor === null) continue
    const slug = socket.name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'socket'
    let id = `${anchor}_${slug}`
    let suffix = 2
    while (usedIds.has(id)) { id = `${anchor}_${slug}_${suffix}`; suffix += 1 }
    usedIds.add(id)
    slots.push({
      id, anchorBinding: anchor, kinds: ['rigid'], required: socket.role === 'mount',
      mountInJoint: {
        position: { ...group.position }, rotation: { ...group.rotation },
        scale: { ...group.scale }, pivot: { ...group.pivot },
      },
    })
  }
  return slots
}

export interface RigProjectSourceSummary {
  id: string
  name: string
  namespace: string
  controlCount: number
  clipCount: number
  libraryClipCount: number
}

export function rigProjectSourceSummary(source: ProjectDocument): RigProjectSourceSummary {
  return {
    id: source.id, name: source.name,
    namespace: source.sharedRig?.exportNamespace ?? '',
    controlCount: source.sharedRig?.controls.length ?? 0,
    clipCount: source.clips.length,
    libraryClipCount: source.sharedRig?.libraryClips?.length ?? 0,
  }
}

/**
 * Decode + validate a picked native `.lowpoly` source via the caller's
 * archive decoder (e.g. storage decodeProjectArchive). Throws a clear
 * error when bytes are not a rig source; never mutates the decoded doc.
 */
export function decodeRigProjectSource(
  bytes: Uint8Array,
  decodeArchive: (bytes: Uint8Array) => ProjectDocument,
): ProjectDocument {
  let document: ProjectDocument
  try { document = decodeArchive(bytes) } catch (e) {
    throw new Error(`Cannot use picked rig source: not a decodable native project archive · ${e instanceof Error ? e.message : String(e)}`)
  }
  if (document.sharedRig === undefined) {
    throw new Error(`Cannot use picked rig source "${document.name}" (${document.id}): project has no shared rig`)
  }
  const issues = validateSharedRigDefinition(document.sharedRig)
  if (issues.length > 0) throw new Error(`Cannot use picked rig source "${document.name}": invalid shared rig · ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`)
  return document
}

/** Explicit cancel: returns the document unchanged (same reference). */
export function cancelRigProjectCreation<T>(document: T): T { return document }

function fail(msg: string): never { throw new Error(`Cannot create rig project: ${msg}`) }

function socketExcludedGroupIds(document: ProjectDocument): Set<string> {
  const excluded = new Set<string>()
  const children = new Map<string, string[]>()
  for (const g of document.groups) {
    if (g.parentGroupId !== null) {
      const list = children.get(g.parentGroupId) ?? []
      list.push(g.id); children.set(g.parentGroupId, list)
    }
  }
  const visit = (id: string) => {
    if (excluded.has(id)) return
    excluded.add(id)
    for (const c of children.get(id) ?? []) visit(c)
  }
  for (const g of document.groups) if (socketOf(g) !== null) visit(g.id)
  return excluded
}

/** Convert native slots to R3 comparer slots. */
export function rigSlotsForCompare(slots: readonly SharedRigSlot[] | undefined): RigSlotDefinition[] {
  return (slots ?? []).map((s) => ({
    id: s.id,
    anchorBinding: s.anchorBinding,
    kinds: [...s.kinds],
    ...(s.mountInJoint === undefined ? {} : { mount: { position: { ...s.mountInJoint.position }, rotation: { ...s.mountInJoint.rotation }, scale: { ...s.mountInJoint.scale }, ...(s.mountInJoint.pivot === undefined ? {} : { pivot: { ...s.mountInJoint.pivot } }) } }),
    required: s.required,
    ...(s.allowedBindings === undefined ? {} : { allowedBindings: [...s.allowedBindings] }),
  }))
}

export function rigFamilySourceForDefinition(
  definition: SharedRigDefinition,
  profile?: RigFamilySource['profile'],
): RigFamilySource {
  return {
    rig: definition,
    profile: profile ?? {
      exportProfile: definition.family?.profile ?? 'rigid-v1',
      units: 'meters', up: '+Y', forward: '', right: '',
    },
    slots: rigSlotsForCompare(definition.slots),
  }
}

interface SelectedClips { clips: AnimationClip[]; libraryClips: AnimationClip[] }

function selectClips(source: ProjectDocument, options: CreateRigProjectOptions): SelectedClips {
  const wanted = new Set(options.clipIds ?? [])
  const libraryWanted = new Set(options.libraryClipIds ?? [])
  if (options.includeLibraryClips === true) {
    for (const c of source.sharedRig?.libraryClips ?? []) libraryWanted.add(c.id)
  }
  const byId = new Map<string, AnimationClip>()
  for (const clip of [...source.clips, ...(source.sharedRig?.libraryClips ?? [])]) {
    if (!byId.has(clip.id)) byId.set(clip.id, clip)
  }
  for (const id of wanted) if (!byId.has(id)) fail(`unknown clip id "${id}"`)
  const libraryById = new Map((source.sharedRig?.libraryClips ?? []).map((c) => [c.id, c]))
  for (const id of libraryWanted) if (!libraryById.has(id)) fail(`unknown library clip id "${id}"`)
  const clips = [...wanted].map((id) => byId.get(id)!)
  const libraryClips = [...libraryWanted].map((id) => libraryById.get(id)!)
  return { clips, libraryClips }
}

function referencePartsForPreview(source: ProjectDocument, includedGroupIds: ReadonlySet<string>, bindingByGroupId: ReadonlyMap<string,string>): RigProjectPreview['referenceParts'] {
  return source.parts.map((p) => {
    const parentBinding = p.parentGroupId !== null ? (bindingByGroupId.get(p.parentGroupId) ?? null) : null
    const included = p.parentGroupId === null || includedGroupIds.has(p.parentGroupId)
    return {
      id: p.id, name: p.name, parentBinding, included,
      ...(included ? {} : { excludedReason: `parent control "${parentBinding ?? p.parentGroupId}" is not included` }),
    }
  })
}

export interface RigProjectPosePlan { id: string; name: string; included: boolean; reason?: string; pose?: SavedPose }

export function planRigProjectPoses(source: ProjectDocument, includedBindings?: ReadonlySet<string>, options?: Pick<CreateRigProjectOptions, 'poseIds' | 'includeSavedPoses'>): RigProjectPosePlan[] {
  const rig = source.sharedRig
  const all = savedPoses(source)
  if (options?.poseIds !== undefined) {
    for (const id of options.poseIds) if (!all.some((p) => p.id === id)) fail(`unknown saved pose id "${id}"`)
  }
  const included = includedBindings ?? new Set(rig?.controls.map((c) => c.bindingName) ?? [])
  return all.map((pose) => {
    const base = { id: pose.id, name: pose.name }
    if (options?.includeSavedPoses === false) return { ...base, included: false, reason: 'saved poses disabled by options' }
    if (options?.poseIds !== undefined && !options.poseIds.includes(pose.id)) return { ...base, included: false, reason: 'not in explicit pose selection' }
    if (rig === undefined) return { ...base, included: false, reason: 'source project has no shared rig' }
    if (pose.rigNamespace !== rig.exportNamespace) return { ...base, included: false, reason: `saved pose rig namespace "${pose.rigNamespace}" does not match source rig "${rig.exportNamespace}"` }
    if (pose.poses.length === 0) return { ...base, included: false, reason: 'saved pose has no binding entries' }
    const bad = pose.poses.find((e) => !included.has(e.binding))
    if (bad !== undefined) return { ...base, included: false, reason: `saved pose binding "${bad.binding}" is not an included control` }
    const copied: SavedPose = { id: pose.id, name: pose.name, rigNamespace: pose.rigNamespace, poses: pose.poses.map((e) => ({ binding: e.binding, position: { ...e.position }, rotation: { ...e.rotation }, scale: { ...e.scale } })) }
    return { ...base, included: true, pose: copied }
  })
}

/** Preview mapping without creating a document; never throws for bad input. */
export function previewRigProject(source: ProjectDocument, options: CreateRigProjectOptions = { projectId: 'preview' }): RigProjectPreview {
  const issues: string[] = []
  const rig = source.sharedRig
  if (rig === undefined) return { namespace: '', controls: [], slots: [], socketSlots: [], clips: [], poses: [], restGuide: [], referenceParts: [], issues: ['source project has no shared rig'] }
  const excludedSockets = socketExcludedGroupIds(source)
  const byBinding = new Map(rig.controls.map((c) => [c.bindingName, c]))
  const byGroupId = new Map(rig.controls.map((c) => [c.groupId, c]))
  const wanted = options.controlBindings
  const isWanted = (b: string) => wanted === undefined || wanted.includes(b)
  // Transitive inclusion: a control is included only when wanted, not in a
  // socket subtree, and its parent chain is included. Descendants of a
  // broken/missing/excluded ancestor are excluded with that reason, so
  // preview agrees with createProjectFromRig rejection.
  const memo = new Map<string, { included: boolean; reason?: string }>()
  const resolve = (control: (typeof rig.controls)[number], visiting: Set<string>): { included: boolean; reason?: string } => {
    const hit = memo.get(control.groupId)
    if (hit) return hit
    let result: { included: boolean; reason?: string }
    if (excludedSockets.has(control.groupId)) result = { included: false, reason: 'socket subtree' }
    else if (!isWanted(control.bindingName)) result = { included: false, reason: 'not in explicit subset' }
    else if (control.parentGroupId === null) result = { included: true }
    else {
      const parent = byGroupId.get(control.parentGroupId)
      if (parent === undefined) result = { included: false, reason: 'missing parent control' }
      else if (visiting.has(parent.groupId)) result = { included: false, reason: `ancestor control "${parent.bindingName}" is part of a parent cycle` }
      else {
        visiting.add(control.groupId)
        const parentResult = resolve(parent, visiting)
        visiting.delete(control.groupId)
        result = parentResult.included ? { included: true } : { included: false, reason: `ancestor control "${parent.bindingName}" excluded: ${parentResult.reason ?? 'not included'}` }
      }
    }
    memo.set(control.groupId, result)
    return result
  }
  const controls = rig.controls.map((c) => {
    const r = resolve(c, new Set())
    return {
      bindingName: c.bindingName,
      parentBinding: c.parentGroupId === null ? null : (byGroupId.get(c.parentGroupId)?.bindingName ?? null),
      included: r.included,
      ...(r.reason === undefined ? {} : { excludedReason: r.reason }),
    }
  })
  for (const b of wanted ?? []) if (!byBinding.has(b)) issues.push(`unknown control binding "${b}"`)
  const includedGroupIds = new Set(rig.controls.filter((c) => controls.find((p) => p.bindingName === c.bindingName)?.included).map((c) => c.groupId))
  const bindingByGroupId = new Map(rig.controls.map((c) => [c.groupId, c.bindingName]))
  const slots = (rig.slots ?? []).map((s) => ({ id: s.id, anchorBinding: s.anchorBinding, required: s.required, included: controls.some((c) => c.bindingName === s.anchorBinding && c.included) }))
  const socketSlots = deriveSocketRigSlots(source)
  const restGuide = buildRigRestGuide(source).map((row) => ({ ...row, included: controls.find((c) => c.bindingName === row.bindingName)?.included ?? false }))
  const referenceParts = referencePartsForPreview(source, includedGroupIds, bindingByGroupId)
  const isTrackIncluded = (clip: AnimationClip) => clip.tracks.every((t) => includedGroupIds.has(t.nodeId))
  // Property lanes (M03): node visibility lanes on included controls carry
  // (remapped); material/light/other lanes cannot exist in a rig project
  // (it carries no materials), so preview excludes the clip with a reason
  // and creation refuses instead of silently dropping the lane.
  const propertyLaneProblem = (clip: AnimationClip): string | null => {
    // 1.12: an authored rate must be carried or refused, never reverted to 24.
    const fpsProblem = validateClipFps(clip.fps)
    if (fpsProblem !== null) return fpsProblem
    for (const lane of clip.propertyTracks ?? []) {
      if (lane.targetKind !== 'node') {
        return `${lane.targetKind} property lane "${lane.property}" on target "${lane.targetId}" cannot be carried into a rig project (no materials/lights are copied)`
      }
      if (!includedGroupIds.has(lane.targetId)) {
        return `property lane "${lane.property}" targets non-included node "${lane.targetId}"`
      }
    }
    // M06: layer pose/property targets follow the same rule — preview
    // excludes (and creation refuses) instead of silently dropping layers.
    for (const layer of clip.layers ?? []) {
      for (const track of layer.tracks ?? []) {
        if (!includedGroupIds.has(track.nodeId)) {
          return `animation layer "${layer.id}" track targets non-included node "${track.nodeId}"`
        }
      }
      for (const lane of layer.propertyTracks ?? []) {
        if (lane.targetKind !== 'node') {
          return `animation layer "${layer.id}" ${lane.targetKind} property lane "${lane.property}" on target "${lane.targetId}" cannot be carried into a rig project (no materials/lights are copied)`
        }
        if (!includedGroupIds.has(lane.targetId)) {
          return `animation layer "${layer.id}" property lane "${lane.property}" targets non-included node "${lane.targetId}"`
        }
      }
    }
    return null
  }
  let clips: RigProjectPreview['clips'] = []
  try {
    const selected = selectClips(source, options)
    const entries: RigProjectPreview['clips'] = []
    for (const clip of selected.clips) {
      const bad = clip.tracks.find((t) => !includedGroupIds.has(t.nodeId))
      const laneProblem = bad === undefined ? propertyLaneProblem(clip) : null
      const reason = bad ? `track targets non-included node "${bad.nodeId}"` : laneProblem
      entries.push({ id: clip.id, name: clip.name, source: 'clip', included: reason === null, ...(reason ? { reason } : {}) })
    }
    for (const clip of selected.libraryClips) {
      if (entries.some((e) => e.source === 'clip' && e.id === clip.id)) continue
      const bad = clip.tracks.find((t) => !includedGroupIds.has(t.nodeId))
      const laneProblem = bad === undefined ? propertyLaneProblem(clip) : null
      const reason = bad ? `track targets non-included node "${bad.nodeId}"` : laneProblem
      entries.push({ id: clip.id, name: clip.name, source: 'library', included: reason === null, ...(reason ? { reason } : {}) })
    }
    clips = entries
    void isTrackIncluded
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)) }
  let poses: RigProjectPreview['poses'] = []
  try {
    const includedBindings = new Set(controls.filter((c) => c.included).map((c) => c.bindingName))
    poses = planRigProjectPoses(source, includedBindings, options).map(({ id, name, included, reason }) => ({ id, name, included, ...(reason === undefined ? {} : { reason }) }))
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)) }
  return { namespace: rig.exportNamespace, controls, slots, socketSlots, clips, poses, restGuide, referenceParts, issues }
}

export function createProjectFromRig(
  source: ProjectDocument,
  options: CreateRigProjectOptions,
): ProjectDocument {
  if (!options.projectId?.trim()) fail('projectId is required')
  const rig = source.sharedRig
  if (rig === undefined) fail('source project has no shared rig')
  const validation = validateSharedRigDefinition(rig)
  if (validation.length > 0) fail(`invalid source shared rig: ${validation.map((i) => `${i.path}: ${i.message}`).join('; ')}`)

  const sourceFamily = rigFamilySourceFromDocument(source) ?? rigFamilySourceForDefinition(rig)
  if (options.expectedFamily !== undefined) {
    const cmp = compareRigFamilies(options.expectedFamily, sourceFamily)
    if (!cmp.compatible) fail(`incompatible family: ${cmp.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message).join('; ') || cmp.status}`)
  }

  const preview = previewRigProject(source, options)
  if (preview.issues.length > 0) fail(preview.issues.join('; '))
  const excludedSockets = socketExcludedGroupIds(source)
  const byBinding = new Map(rig.controls.map((c) => [c.bindingName, c]))
  const includedControls = rig.controls.filter((c) => preview.controls.find((p) => p.bindingName === c.bindingName)?.included)
  const includedBindings = new Set(includedControls.map((c) => c.bindingName))
  // Explicit subset: every included control's parent must be included.
  for (const c of includedControls) {
    if (c.parentGroupId !== null) {
      const parent = rig.controls.find((p) => p.groupId === c.parentGroupId)
      if (parent === undefined || !includedBindings.has(parent.bindingName)) {
        fail(`control "${c.bindingName}" is missing its parent control "${parent?.bindingName ?? c.parentGroupId}"`)
      }
    }
  }
  if (!includedControls.some((c) => c.groupId === rig.rootGroupId)) fail('root control is not included')
  for (const b of options.controlBindings ?? []) {
    const c = byBinding.get(b)
    if (c === undefined) fail(`unknown control binding "${b}"`)
    if (excludedSockets.has(c.groupId)) fail(`control "${b}" is inside a socket subtree`)
    const row = preview.controls.find((p) => p.bindingName === b)
    if (row !== undefined && !row.included) fail(`control "${b}" is excluded: ${row.excludedReason ?? 'not included'}`)
  }
  // Live groups must exist for included controls.
  for (const c of includedControls) {
    if (!source.groups.some((g) => g.id === c.groupId)) fail(`control "${c.bindingName}" is missing from the source hierarchy`)
  }

  const idFor = options.idFactory ?? ((kind: string, src: string) => kind === 'clip' ? `${options.projectId}-clip-${src}` : `${options.projectId}-group-${src}`)
  const groupIdByBinding = new Map<string, string>()
  const usedIds = new Set<string>()
  for (const c of includedControls) {
    const fresh = idFor('group', c.bindingName)
    if (!fresh || usedIds.has(fresh)) fail(`duplicate or empty fresh group id "${fresh}"`)
    usedIds.add(fresh); groupIdByBinding.set(c.bindingName, fresh)
  }
  const groupBySourceId = new Map(source.groups.map((g) => [g.id, g]))
  const groups: GroupRecord[] = includedControls.map((c) => {
    const live = groupBySourceId.get(c.groupId)!
    const parentFresh = c.parentGroupId === null ? null : groupIdByBinding.get(rig.controls.find((p) => p.groupId === c.parentGroupId)!.bindingName)!
    return createGroup({
      id: groupIdByBinding.get(c.bindingName)!,
      name: live.name,
      parentGroupId: parentFresh,
      transform: {
        position: { ...c.rest.position }, rotation: { ...c.rest.rotation },
        scale: { ...c.rest.scale }, pivot: { ...c.rest.pivot },
      },
      ...(live.extras === undefined ? {} : { extras: live.extras }),
    })
  })

  // Slots: carry anchored-to-included; required anchored out rejects.
  const carriedSlots: SharedRigSlot[] = []
  for (const s of rig.slots ?? []) {
    if (includedBindings.has(s.anchorBinding)) carriedSlots.push(cloneSharedRigSlot(s))
    else if (s.required) fail(`required slot "${s.id}" is anchored to excluded control "${s.anchorBinding}"`)
  }
  if (options.deriveSocketSlots === true) {
    for (const s of deriveSocketRigSlots(source)) {
      if (!carriedSlots.some((x) => x.id === s.id) && includedBindings.has(s.anchorBinding)) {
        carriedSlots.push(cloneSharedRigSlot(s))
      } else if (!carriedSlots.some((x) => x.id === s.id) && s.required) {
        fail(`required socket slot "${s.id}" is anchored to excluded control "${s.anchorBinding}"`)
      }
    }
  }
  for (const s of options.slots ?? []) {
    // Validate against included bindings (allowed may reference included only).
    const replaced = carriedSlots.findIndex((x) => x.id === s.id)
    if (replaced >= 0) carriedSlots[replaced] = cloneSharedRigSlot(s)
    else carriedSlots.push(cloneSharedRigSlot(s))
  }
  // allowedBindings + anchors must reference included controls.
  for (const s of carriedSlots) {
    if (!includedBindings.has(s.anchorBinding)) fail(`slot "${s.id}" anchor "${s.anchorBinding}" is not an included control`)
    for (const b of s.allowedBindings ?? []) if (!includedBindings.has(b)) fail(`slot "${s.id}" allowed binding "${b}" is not an included control`)
  }

  // Clips: remap tracks by binding (source nodeId -> control -> fresh id).
  // Regular clips land in `clips`; library clips land ONLY in
  // sharedRig.libraryClips, and only when explicitly selected
  // (libraryClipIds / includeLibraryClips). A clip selected as both
  // reuses one remapped copy in both lists.
  const selected = selectClips(source, options)
  const clips: AnimationClip[] = []
  const libraryClips: AnimationClip[] = []
  const remappedBySourceId = new Map<string, AnimationClip>()
  const bindingBySourceGroup = new Map(includedControls.map((c) => [c.groupId, c.bindingName]))
  const remapClip = (clip: AnimationClip): AnimationClip => {
    const existing = remappedBySourceId.get(clip.id)
    if (existing !== undefined) return existing
    if (clip.cameraTracks !== undefined || clip.cameraCuts !== undefined || clip.textureKeys !== undefined) {
      fail(`clip "${clip.id}" uses camera/texture lanes that are not copied into a rig project`)
    }
    // 1.12: preserve the authored fps (legacy omission stays omitted);
    // refuse an unsupported named rate instead of reverting to 24.
    resolveClipFps(clip)
    const freshId = idFor('clip', clip.id)
    if (!freshId || [...remappedBySourceId.values()].some((c) => c.id === freshId)) fail(`duplicate or empty fresh clip id "${freshId}"`)
    const tracks = clip.tracks.map((t) => {
      const binding = bindingBySourceGroup.get(t.nodeId)
      if (binding === undefined) fail(`clip "${clip.id}" track targets node "${t.nodeId}" outside the included controls (incompatible mapping)`)
      return { nodeId: groupIdByBinding.get(binding)!, keys: t.keys.map((k) => ({ frame: k.frame, position: { ...k.position }, rotation: { ...k.rotation }, ...(k.scale === undefined ? {} : { scale: { ...k.scale } }) })) }
    })
    // Property lanes + fps (M03): carry node lanes on included controls
    // remapped to fresh ids and the authored fps; refuse (never silently
    // drop) material/other-kind lanes and lanes on non-control nodes.
    const propertyTracks = clonePropertyTracks(clip.propertyTracks ?? []).map((lane) => {
      if (lane.targetKind !== 'node') {
        fail(`clip "${clip.id}" ${lane.targetKind} property lane "${lane.property}" on target "${lane.targetId}" cannot be carried into a rig project, which copies no materials or lights`)
      }
      const binding = bindingBySourceGroup.get(lane.targetId)
      if (binding === undefined) {
        fail(`clip "${clip.id}" property lane "${lane.property}" targets node "${lane.targetId}" outside the included controls (incompatible mapping)`)
      }
      return { ...lane, targetId: groupIdByBinding.get(binding)! }
    })
    // M06: layers carry remapped by binding like base tracks/lanes;
    // targets outside the included controls (or non-node property kinds)
    // refuse creation instead of silently omitting the layer.
    const layers = cloneAnimationLayers(clip.layers ?? []).map((layer) => {
      const remappedTracks = (layer.tracks ?? []).map((track) => {
        const binding = bindingBySourceGroup.get(track.nodeId)
        if (binding === undefined) {
          fail(`clip "${clip.id}" animation layer "${layer.id}" track targets node "${track.nodeId}" outside the included controls (incompatible mapping)`)
        }
        return { ...track, nodeId: groupIdByBinding.get(binding)! }
      })
      const seenNodes = new Set<string>()
      for (const track of remappedTracks) {
        if (seenNodes.has(track.nodeId)) {
          fail(`clip "${clip.id}" animation layer "${layer.id}" would write node "${track.nodeId}" twice after remapping`)
        }
        seenNodes.add(track.nodeId)
      }
      const remappedLanes = (layer.propertyTracks ?? []).map((lane) => {
        if (lane.targetKind !== 'node') {
          fail(`clip "${clip.id}" animation layer "${layer.id}" ${lane.targetKind} property lane "${lane.property}" on target "${lane.targetId}" cannot be carried into a rig project, which copies no materials or lights`)
        }
        const binding = bindingBySourceGroup.get(lane.targetId)
        if (binding === undefined) {
          fail(`clip "${clip.id}" animation layer "${layer.id}" property lane "${lane.property}" targets node "${lane.targetId}" outside the included controls (incompatible mapping)`)
        }
        return { ...lane, targetId: groupIdByBinding.get(binding)! }
      })
      const seenLanes = new Set<string>()
      for (const lane of remappedLanes) {
        const identity = `${lane.targetKind}:${lane.targetId}:${lane.property}`
        if (seenLanes.has(identity)) {
          fail(`clip "${clip.id}" animation layer "${layer.id}" would write lane "${identity}" twice after remapping`)
        }
        seenLanes.add(identity)
      }
      return {
        ...layer,
        ...(layer.tracks === undefined ? {} : { tracks: remappedTracks }),
        ...(layer.propertyTracks === undefined ? {} : { propertyTracks: remappedLanes }),
      }
    })
    const remapped: AnimationClip = { id: freshId, name: clip.name, endFrame: clip.endFrame, ...(clip.fps === undefined ? {} : { fps: clip.fps }), loop: clip.loop, tracks, ...(clip.markers === undefined ? {} : { markers: clip.markers.map((m) => ({ ...m })) }), ...(propertyTracks.length === 0 ? {} : { propertyTracks }), ...(layers.length === 0 ? {} : { layers }) }
    remappedBySourceId.set(clip.id, remapped)
    return remapped
  }
  for (const clip of selected.clips) clips.push(remapClip(clip))
  for (const clip of selected.libraryClips) libraryClips.push(remapClip(clip))
  // Reference geometry: deep-copied source parts under included controls
  // (or scene root), marked extras.rigReference=true for one-click removal.
  const referenceParts: ProjectDocument['parts'] = []
  if (options.includeReferenceGeometry === true) {
    const rootFreshId = groupIdByBinding.get(rig.controls.find((c) => c.groupId === rig.rootGroupId)!.bindingName)!
    const usedPartIds = new Set<string>()
    for (const part of source.parts) {
      const parentFresh = part.parentGroupId === null ? rootFreshId : groupIdByBinding.get(bindingBySourceGroup.get(part.parentGroupId) ?? '')
      if (parentFresh === undefined) continue
      const freshId = idFor('part', part.id)
      if (!freshId || usedPartIds.has(freshId)) fail(`duplicate or empty fresh part id "${freshId}"`)
      usedPartIds.add(freshId)
      const cloned = JSON.parse(JSON.stringify(part)) as typeof part
      cloned.id = freshId
      cloned.parentGroupId = parentFresh
      cloned.extras = { ...(cloned.extras ?? {}), rigReference: true }
      referenceParts.push(cloned)
    }
  }

  const newControls = includedControls.map((c) => ({
    groupId: groupIdByBinding.get(c.bindingName)!,
    bindingName: c.bindingName,
    parentGroupId: c.parentGroupId === null ? null : groupIdByBinding.get(rig.controls.find((p) => p.groupId === c.parentGroupId)!.bindingName)!,
    rest: { position: { ...c.rest.position }, rotation: { ...c.rest.rotation }, scale: { ...c.rest.scale }, pivot: { ...c.rest.pivot } },
  }))
  const newDefinition: SharedRigDefinition = {
    exportNamespace: rig.exportNamespace,
    rootGroupId: groupIdByBinding.get(rig.controls.find((c) => c.groupId === rig.rootGroupId)!.bindingName)!,
    controls: newControls,
    ...(carriedSlots.length > 0 ? { slots: carriedSlots } : {}),
    ...(libraryClips.length > 0 ? { libraryClips: libraryClips.map(cloneLibraryClip) } : {}),
  }
  // Family stamp: digest over projected (subset) family.
  const projectedExpected: RigFamilySource = {
    rig: { exportNamespace: rig.exportNamespace, rootGroupId: rig.rootGroupId, controls: includedControls },
    profile: sourceFamily.profile,
    slots: rigSlotsForCompare(carriedSlots),
  }
  const family: SharedRigFamilyMetadata = options.family ?? rig.family ?? {
    namespace: rig.exportNamespace, revision: 1, profile: 'rigid-v1',
  }
  const digest = layoutDigestOf(canonicalizeRigFamily(projectedExpected))
  newDefinition.family = { ...family, layoutDigest: digest }

  const posePlan = planRigProjectPoses(source, includedBindings, options)
  let document = createProject({
    id: options.projectId,
    name: options.projectName ?? `${source.name} (rig copy)`,
    groups,
    parts: referenceParts,
    textures: [],
    clips,
    sharedRig: newDefinition,
  })
  // Preserve compatible saved poses (binding-based; bindings survive remap).
  // Re-resolve against the created doc; any failure omits that pose only.
  const preservedPoses = posePlan.filter((p) => p.included && p.pose !== undefined).map((p) => p.pose!).filter((pose) => {
    try { resolvePoseBindings(document, pose); return true } catch { return false }
  })
  if (preservedPoses.length > 0) {
    document = { ...document, assetExtras: { modlerPoseLibrary: { version: 1, poses: preservedPoses } as never } }
  }
  const issues = validateProjectDocument(document)
  if (issues.length > 0) fail(`created document is invalid: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`)

  // Self-check with R3 comparer on the subset projection.
  const actual = rigFamilySourceForDefinition(newDefinition, sourceFamily.profile)
  const cmp = compareRigFamilies(projectedExpected, actual)
  if (!cmp.compatible) fail(`created rig is incompatible with source family: ${cmp.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message).join('; ')}`)
  return document
}

/**
 * Undoable session edit: replace the current document's rig with a newly
 * created rig project (same document identity is NOT preserved by design -
 * callers that want a new project should use createProjectFromRig directly
 * and projectLifecycle.newProject). This edit instead installs the created
 * hierarchy into the current document, keeping its id/name/textures/parts
 * out (parts cleared) so undo restores the exact prior document.
 */
export function installRigProjectEdit(options: CreateRigProjectOptions): DocumentEdit {
  return (document) => {
    const created = createProjectFromRig(document, options)
    return { ...created, id: document.id, name: document.name }
  }
}
