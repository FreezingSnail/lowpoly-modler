/**
 * R6: pure, deterministic game-delivery check planner shared by the GLB
 * export dialog, `exportSummary` and the `asset-check` live inspection.
 * Read-only: never mutates the document, never writes a file, never
 * fabricates an engine pass. Legacy `assetCheck.pass` semantics are
 * preserved untouched — this planner layers a stricter profile verdict
 * on top (a `game` profile cannot pass while its required checks are
 * skipped/incomplete/unavailable).
 */
import type { AnimationClip } from '../editor/animationTypes'
import type { ProjectDocument } from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import { countModelExport, type ModelExportCounts } from '../export/exportGlb'
import { evaluateSharedRigClipEligibilities } from '../export/sharedRigExport'
import { analyzeAsset, type AssetCheckLimits, type AssetCheckResult } from './assetCheck'
import { measurementDocumentToGroup } from './sceneExport'

export type GameDeliveryProfile = 'legacy' | 'game'
export type GameDeliveryCheckStatus = 'pass' | 'fail' | 'skipped' | 'incomplete' | 'unavailable'
export type GameDeliveryVerdict = 'pass' | 'fail' | 'incomplete' | 'unavailable' | 'stale'
export type GameDeliverySeverity = 'error' | 'warning' | 'info'
export type RootDisplacement = 'in-place' | 'translating' | 'unclassified'

export interface GameDeliveryLimits extends AssetCheckLimits {
  maxTriangles?: number
  maxMaterials?: number
  maxTextures?: number
}

export interface GameDeliveryContactInput {
  /** Pages expected; when both given, received < expected is incomplete. */
  expectedPages?: number
  receivedPages?: number
  complete?: boolean
}

export interface GameDeliveryCheckInput {
  document: ProjectDocument
  profile?: GameDeliveryProfile
  mode?: 'model-with-animations' | 'model-only' | 'animation-library'
  rootGroupId?: string | null
  limits?: GameDeliveryLimits
  /** Revision/context the check was computed against; mismatch = stale. */
  revision?: number
  checkedRevision?: number
  contextHash?: string
  checkedContextHash?: string
  /** Engine (Godot) verification evidence; omitted/false is unavailable, never pass. */
  engineVerified?: boolean
  engineName?: string
  contact?: GameDeliveryContactInput
  selectedClipIds?: readonly string[]
  /**
   * Canonical limit field names (`maxSpanM`, `maxMeshes`, ...) already known
   * invalid by the caller (e.g. raw-string parsing that could not represent
   * them numerically). Merged with fields detected here; valid limits are
   * preserved and evaluated — an invalid sibling never rewrites them.
   */
  invalidLimitFields?: readonly string[]
}

export interface GameDeliveryCheck {
  id: string
  status: GameDeliveryCheckStatus
  /** true: this check must pass for a profile verdict of `pass`. */
  required: boolean
  message: string
  nodeIds: string[]
  clipIds: string[]
}

export interface GameDeliveryIssue {
  id: string
  code: string
  severity: GameDeliverySeverity
  checkId: string
  message: string
  nodeIds: string[]
  clipId?: string
  trackNodeId?: string
}

export interface GameDeliveryClipSummary {
  clipId: string
  clipName: string
  loop: boolean
  displacement: RootDisplacement
  trackNodeIds: string[]
  unsupportedLanes: string[]
  markerOnly: boolean
  eligibleForLibrary: boolean
  /** True when no selection was supplied, or this clip is in it. */
  selected: boolean
}

export interface GameDeliveryCounts {
  meshes: number | null
  surfaces: number | null
  triangles: number | null
  materials: number | null
  textures: number | null
  joints: number
  tracks: number
  poseKeys: number
  clips: number
  parts: number
}

export interface GameDeliveryCheckResult {
  kind: 'game-delivery-check'
  profile: GameDeliveryProfile
  mode: string
  verdict: GameDeliveryVerdict
  /** Legacy asset-check verdict, preserved verbatim when a root was measured. */
  legacyPass: boolean | null
  rootGroupId: string | null
  scope: 'selected-root' | 'delivered-document' | 'none'
  coverage: 'full' | 'partial' | 'unknown'
  revision: number | null
  contextHash: string
  stale: boolean
  counts: GameDeliveryCounts
  deliveredCounts: GameDeliveryCounts | null
  limits: GameDeliveryLimits
  invalidLimitFields: string[]
  checks: GameDeliveryCheck[]
  issues: GameDeliveryIssue[]
  /** Validated selection echoed back (doc order), or null when none supplied. */
  selectedClipIds: string[] | null
  unknownSelectedClipIds: string[]
  clips: GameDeliveryClipSummary[]
  assetCheck: AssetCheckResult | null
}

/** Deterministic FNV-1a hash over stable document facts (ids, clip shape, counts). */
export function gameDeliveryContextHash(document: ProjectDocument, rootGroupId?: string | null): string {
  const facts = [
    document.id,
    rootGroupId ?? '',
    document.parts.map((p) => `${p.id}:${p.mesh.vertices.length}:${p.mesh.faces.length}`).join(','),
    document.groups.map((g) => g.id).join(','),
    document.textures.map((t) => t.id).join(','),
    document.materials?.map((m) => m.id).join(',') ?? '',
    document.clips
      .map((c) => `${c.id}:${c.loop}:${c.endFrame}:${c.tracks.map((t) => `${t.nodeId}@${t.keys.map((k) => k.frame).join('.')}`).join(';')}:${c.textureKeys?.length ?? 0}:${c.cameraTracks?.length ?? 0}:${c.markers?.length ?? 0}`)
      .join('|'),
    document.sharedRig ? `${document.sharedRig.exportNamespace}:${document.sharedRig.controls.length}` : '',
  ].join('#')
  let h = 0x811c9dc5
  for (let i = 0; i < facts.length; i++) {
    h ^= facts.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

const EPS = 1e-6

export function classifyClipDisplacement(clip: AnimationClip): RootDisplacement {
  let sawBoundaryPair = false
  for (const track of clip.tracks) {
    if (track.keys.length === 0) continue
    const first = track.keys[0]
    const last = track.keys[track.keys.length - 1]
    // Only a track keyed at both ends can prove closure / translation.
    if (first.frame !== 0 || last.frame !== clip.endFrame) continue
    sawBoundaryPair = true
    const d = Math.hypot(last.position.x - first.position.x, last.position.y - first.position.y, last.position.z - first.position.z)
    if (d > EPS) return 'translating'
  }
  return sawBoundaryPair ? 'in-place' : 'unclassified'
}

function validLimit(_name: string, v: number | undefined, kind: 'span' | 'count' | 'any'): boolean {
  if (v === undefined) return true
  if (!Number.isFinite(v)) return false
  if (kind === 'span') return v > 0
  if (kind === 'count') return Number.isSafeInteger(v) && v >= 0
  return v >= 0
}

/** FNV-stable issue ids keep ordering deterministic across runs. */
function issueId(code: string, key: string): string {
  return `${code}:${key}`
}

export function planGameDeliveryCheck(input: GameDeliveryCheckInput): GameDeliveryCheckResult {
  const doc = input.document
  const profile: GameDeliveryProfile = input.profile ?? 'game'
  const mode = input.mode ?? 'model-with-animations'
  const rootGroupId = input.rootGroupId ?? null
  const limits = input.limits ?? {}
  const isGame = profile === 'game'
  const contextHash = gameDeliveryContextHash(doc, rootGroupId)
  const stale =
    (input.checkedRevision !== undefined && input.revision !== undefined && input.checkedRevision !== input.revision) ||
    (input.checkedContextHash !== undefined && input.checkedContextHash !== contextHash)

  const checks: GameDeliveryCheck[] = []
  const issues: GameDeliveryIssue[] = []
  const addCheck = (c: GameDeliveryCheck) => checks.push(c)
  const addIssue = (i: GameDeliveryIssue) => issues.push(i)

  // --- limits validity (invalid numeric limits are a hard fail, never coerced)
  const invalidLimitFields: string[] = []
  const limitKinds: Array<[string, number | undefined, 'span' | 'count' | 'any']> = [
    ['maxSpanM', limits.maxSpanM, 'span'],
    ['maxMeshes', limits.maxMeshes, 'count'],
    ['maxSurfaces', limits.maxSurfaces, 'count'],
    ['maxTriangles', limits.maxTriangles, 'count'],
    ['maxMaterials', limits.maxMaterials, 'count'],
    ['maxTextures', limits.maxTextures, 'count'],
  ]
  for (const [name, v, kind] of limitKinds) {
    if (!validLimit(name, v, kind)) invalidLimitFields.push(name)
  }
  const knownFields = new Set(limitKinds.map(([name]) => name))
  for (const name of input.invalidLimitFields ?? []) {
    if (knownFields.has(name) && !invalidLimitFields.includes(name)) invalidLimitFields.push(name)
  }
  addCheck({
    id: 'limits-valid',
    status: invalidLimitFields.length === 0 ? 'pass' : 'fail',
    required: true,
    message: invalidLimitFields.length === 0 ? 'all supplied limits are finite and in range' : `invalid limit(s): ${invalidLimitFields.join(', ')} (value must be ${'a positive finite number / non-negative safe integer'})`,
    nodeIds: rootGroupId ? [rootGroupId] : [],
    clipIds: [],
  })
  if (invalidLimitFields.length) {
    addIssue({ id: issueId('invalid-numeric-limit', invalidLimitFields.join('+')), code: 'invalid-numeric-limit', severity: 'error', checkId: 'limits-valid', message: `Invalid numeric limit(s) ${invalidLimitFields.join(', ')}; fix the limit — it was not treated as unlimited.`, nodeIds: rootGroupId ? [rootGroupId] : [] })
  }

  // --- empty project
  const empty = doc.parts.length === 0
  addCheck({
    id: 'project-nonempty',
    status: empty ? 'fail' : 'pass',
    required: true,
    message: empty ? 'project has no parts to deliver' : `${doc.parts.length} part(s) in document`,
    nodeIds: rootGroupId ? [rootGroupId] : [],
    clipIds: [],
  })

  // --- multiple roots / scope
  const topLevelGroups = doc.groups.filter((g) => g.parentGroupId === null)
  const multipleRoots = topLevelGroups.length > 1
  addCheck({
    id: 'asset-scope',
    status: rootGroupId ? 'pass' : multipleRoots ? 'skipped' : 'pass',
    required: false,
    message: rootGroupId
      ? `selected root "${rootGroupId}"`
      : multipleRoots
        ? `${topLevelGroups.length} top-level roots; delivered-document scope covers all of them`
        : 'delivered-document scope (single root)',
    nodeIds: topLevelGroups.map((g) => g.id),
    clipIds: [],
  })
  if (multipleRoots && rootGroupId) {
    const selectedSet = new Set(collectGroupPartIds(doc, rootGroupId))
    const outside = doc.parts.filter((p) => !selectedSet.has(p.id)).map((p) => p.id)
    if (outside.length) {
      addIssue({ id: issueId('partial-coverage', rootGroupId), code: 'partial-coverage', severity: 'warning', checkId: 'asset-scope', message: `Selected root "${rootGroupId}" covers ${selectedSet.size} of ${doc.parts.length} part(s); ${outside.length} part(s) outside it still ship in a delivered-document export.`, nodeIds: outside.slice(0, 64) })
    }
  }

  // --- asset check (legacy) when a root is selected
  let assetCheck: AssetCheckResult | null = null
  if (rootGroupId) {
    try {
      const cleanLimits: AssetCheckLimits = {}
      if (validLimit('maxSpanM', limits.maxSpanM, 'span')) cleanLimits.maxSpanM = limits.maxSpanM
      if (validLimit('maxMeshes', limits.maxMeshes, 'count')) cleanLimits.maxMeshes = limits.maxMeshes
      if (validLimit('maxSurfaces', limits.maxSurfaces, 'count')) cleanLimits.maxSurfaces = limits.maxSurfaces
      assetCheck = analyzeAsset(doc, rootGroupId, cleanLimits)
    } catch {
      assetCheck = null
    }
  }
  if (assetCheck) {
    for (const c of assetCheck.checks) {
      addCheck({ id: `asset:${c.id}`, status: c.status, required: isGame && c.status !== 'skipped', message: c.message, nodeIds: c.nodeIds, clipIds: [] })
      if (c.status === 'fail') addIssue({ id: issueId('asset-check-fail', c.id), code: 'asset-check-fail', severity: 'error', checkId: `asset:${c.id}`, message: `${c.id}: ${c.message}`, nodeIds: c.nodeIds })
    }
    for (const d of assetCheck.diagnostics) {
      if (d.code === 'partial-shared-rig') {
        addCheck({ id: 'rig-scope', status: 'incomplete', required: true, message: d.message, nodeIds: d.nodeIds ?? [rootGroupId!], clipIds: [] })
        addIssue({ id: issueId('partial-shared-rig', rootGroupId!), code: 'partial-shared-rig', severity: 'error', checkId: 'rig-scope', message: d.message, nodeIds: d.nodeIds ?? [rootGroupId!] })
      } else if (d.code === 'partial-coverage') {
        // Planner already emitted partial-coverage for this root above;
        // never emit a second issue with the same id.
        if (!issues.some((i) => i.code === 'partial-coverage')) {
          addIssue({ id: issueId('partial-coverage', rootGroupId!), code: 'partial-coverage', severity: 'warning', checkId: 'asset-scope', message: d.message, nodeIds: d.nodeIds ?? [] })
        }
      }
    }
  }

  // --- measured counts (selected scope + delivered document)
  const countOf = (d: ProjectDocument): ModelExportCounts | null => {
    try { return countModelExport(d) } catch { return null }
  }
  const joints = doc.sharedRig?.controls.length ?? 0
  const totalTracks = doc.clips.reduce((n, c) => n + c.tracks.length, 0)
  const totalKeys = doc.clips.reduce((n, c) => n + c.tracks.reduce((m, t) => m + t.keys.length, 0), 0)
  const baseCounts = (c: ModelExportCounts | null): GameDeliveryCounts => ({
    meshes: c?.meshes ?? null, surfaces: c?.primitives ?? null, triangles: c?.triangles ?? null,
    materials: c?.materials ?? null, textures: c?.textures ?? null,
    joints, tracks: totalTracks, poseKeys: totalKeys, clips: doc.clips.length, parts: doc.parts.length,
  })

  let selectedCounts: ModelExportCounts | null = null
  let measuredDoc: ProjectDocument = doc
  if (rootGroupId && doc.groups.some((g) => g.id === rootGroupId)) {
    try { measuredDoc = measurementDocumentToGroup(doc, rootGroupId) } catch { measuredDoc = doc }
  }
  selectedCounts = empty ? null : countOf(measuredDoc)
  const deliveredRaw = empty ? null : countOf(doc)
  const counts = baseCounts(selectedCounts)
  const deliveredCounts = deliveredRaw ? baseCounts(deliveredRaw) : null

  // extended limits against measured counts
  const extChecks: Array<[string, number | undefined, number | null, string]> = [
    ['maxTriangles', limits.maxTriangles, counts.triangles, 'triangles'],
    ['maxMaterials', limits.maxMaterials, counts.materials, 'materials'],
    ['maxTextures', limits.maxTextures, counts.textures, 'textures'],
  ]
  for (const [field, limit, measured, label] of extChecks) {
    if (limit === undefined || !validLimit(field, limit, 'count')) continue
    if (measured === null) {
      addCheck({ id: `export-limit-${field}`, status: 'unavailable', required: isGame, message: `${label} limit ${limit} supplied but measurement unavailable`, nodeIds: rootGroupId ? [rootGroupId] : [], clipIds: [] })
    } else if (measured > limit) {
      addCheck({ id: `export-limit-${field}`, status: 'fail', required: true, message: `${label} ${measured} exceeds limit ${limit}`, nodeIds: rootGroupId ? [rootGroupId] : [], clipIds: [] })
      addIssue({ id: issueId('export-limit-exceeded', field), code: 'export-limit-exceeded', severity: 'error', checkId: `export-limit-${field}`, message: `${label} ${measured} exceeds limit ${limit}.`, nodeIds: rootGroupId ? [rootGroupId] : [] })
    } else {
      addCheck({ id: `export-limit-${field}`, status: 'pass', required: true, message: `${label} ${measured} within limit ${limit}`, nodeIds: [], clipIds: [] })
    }
  }
  if (!rootGroupId && counts.meshes !== null) {
    addCheck({ id: 'export-counts', status: 'pass', required: false, message: `measured delivered document: ${counts.meshes} meshes, ${counts.surfaces} surfaces, ${counts.triangles} triangles, ${counts.materials} materials, ${counts.textures} textures`, nodeIds: [], clipIds: [] })
  }

  // --- clips: targets, marker-only, loop/displacement, unsupported lanes, textures
  const nodeIds = new Set<string>([...doc.groups.map((g) => g.id), ...doc.parts.map((p) => p.id)])
  const eligibilities = new Map(evaluateSharedRigClipEligibilities(doc).map((e) => [e.clipId, e.eligible]))
  // --- clip selection (animation-library scope): validate, then only
  // selected clips count for library eligibility/ineligibility.
  const knownClipIds = new Set(doc.clips.map((c) => c.id))
  const selectedSet: Set<string> | null = input.selectedClipIds !== undefined ? new Set(input.selectedClipIds) : null
  const selectedKnown = selectedSet === null ? new Set<string>() : new Set([...selectedSet].filter((id) => knownClipIds.has(id)))
  const unknownSelectedClipIds = selectedSet === null ? [] : [...selectedSet].filter((id) => !knownClipIds.has(id)).sort()
  const selectedClipIdsOrdered = selectedSet === null ? null : doc.clips.filter((c) => selectedKnown.has(c.id)).map((c) => c.id)
  if (selectedSet !== null) {
    const selectionBad = unknownSelectedClipIds.length > 0 || (mode === 'animation-library' && selectedKnown.size === 0)
    addCheck({
      id: 'clip-selection',
      status: selectionBad ? 'fail' : 'pass',
      required: mode === 'animation-library',
      message: unknownSelectedClipIds.length
        ? `selected clip(s) not in document: ${unknownSelectedClipIds.join(', ')}`
        : mode === 'animation-library' && selectedKnown.size === 0
          ? 'animation library selected no known clip(s)'
          : `selected clip(s): ${selectedClipIdsOrdered!.join(', ') || 'none'}`,
      nodeIds: [], clipIds: unknownSelectedClipIds,
    })
    for (const id of unknownSelectedClipIds) {
      addIssue({ id: issueId('unknown-selected-clip', id), code: 'unknown-selected-clip', severity: 'error', checkId: 'clip-selection', message: `Selected clip "${id}" does not exist in the document.`, nodeIds: [], clipId: id })
    }
    if (mode === 'animation-library' && selectedKnown.size === 0 && unknownSelectedClipIds.length === 0) {
      addIssue({ id: issueId('no-clips-selected-for-library', 'library'), code: 'no-clips-selected-for-library', severity: 'error', checkId: 'clip-selection', message: 'Animation library delivery needs at least one selected known clip.', nodeIds: [] })
    }
  }
  const clipSummaries: GameDeliveryClipSummary[] = []
  const missingTargets: string[] = []
  const translatingLoops: string[] = []
  const unclassifiedLoops: string[] = []
  const markerOnly: string[] = []
  const unsupported: Array<{ clipId: string; lanes: string[] }> = []
  const textureClips: string[] = []

  for (const clip of doc.clips) {
    const hasKeys = clip.tracks.some((t) => t.keys.length > 0)
    const isMarkerOnly = !hasKeys && (clip.markers?.length ?? 0) > 0
    if (isMarkerOnly) markerOnly.push(clip.id)
    const displacement = classifyClipDisplacement(clip)
    if (clip.loop && displacement === 'translating') translatingLoops.push(clip.id)
    if (clip.loop && displacement === 'unclassified' && hasKeys) unclassifiedLoops.push(clip.id)
    for (const t of clip.tracks) {
      if (!nodeIds.has(t.nodeId)) missingTargets.push(t.nodeId)
    }
    const lanes: string[] = []
    if (clip.cameraTracks?.length) lanes.push('cameraTracks')
    if (clip.cameraCuts?.length) lanes.push('cameraCuts')
    if (clip.textureKeys?.length) { lanes.push('textureKeys'); textureClips.push(clip.id) }
    // position/rotation/scale are authored GLB channels — supported lanes.
    if (lanes.length) unsupported.push({ clipId: clip.id, lanes })
    clipSummaries.push({
      clipId: clip.id, clipName: clip.name, loop: clip.loop, displacement,
      trackNodeIds: clip.tracks.map((t) => t.nodeId), unsupportedLanes: lanes,
      markerOnly: isMarkerOnly, eligibleForLibrary: eligibilities.get(clip.id) ?? false,
      selected: selectedSet === null || selectedKnown.has(clip.id),
    })
  }

  addCheck({ id: 'clip-targets', status: doc.clips.length === 0 ? 'skipped' : missingTargets.length ? 'fail' : 'pass', required: doc.clips.length > 0, message: doc.clips.length === 0 ? 'no clips to check targets against' : missingTargets.length ? `track target(s) missing from document: ${[...new Set(missingTargets)].join(', ')}` : 'every track target exists in the document', nodeIds: [...new Set(missingTargets)], clipIds: [...new Set(doc.clips.filter((c) => c.tracks.some((t) => missingTargets.includes(t.nodeId))).map((c) => c.id))] })
  for (const clip of doc.clips) {
    for (const t of clip.tracks) {
      if (!nodeIds.has(t.nodeId)) addIssue({ id: issueId('missing-clip-target', `${clip.id}:${t.nodeId}`), code: 'missing-clip-target', severity: 'error', checkId: 'clip-targets', message: `Clip "${clip.name}" tracks unknown node "${t.nodeId}".`, nodeIds: [t.nodeId], clipId: clip.id, trackNodeId: t.nodeId })
    }
  }

  addCheck({ id: 'loop-displacement', status: translatingLoops.length ? 'fail' : unclassifiedLoops.length ? 'incomplete' : doc.clips.some((c) => c.loop) ? 'pass' : 'skipped', required: isGame && doc.clips.some((c) => c.loop), message: translatingLoops.length ? `looping clip(s) translate instead of closing: ${translatingLoops.join(', ')}` : unclassifiedLoops.length ? `looping clip(s) have no track keyed at both clip ends, displacement unclassified: ${unclassifiedLoops.join(', ')}` : 'looping clips are in-place or no clip loops', nodeIds: [], clipIds: [...translatingLoops, ...unclassifiedLoops] })
  for (const id of translatingLoops) {
    const clip = doc.clips.find((c) => c.id === id)!
    addIssue({ id: issueId('translating-loop-mislabel', id), code: 'translating-loop-mislabel', severity: 'error', checkId: 'loop-displacement', message: `Clip "${clip.name}" is marked loop but its tracked nodes translate between frame 0 and frame ${clip.endFrame}; looping it in an engine will jump. Clear loop or make it in-place.`, nodeIds: clip.tracks.map((t) => t.nodeId), clipId: id })
  }
  for (const id of unclassifiedLoops) {
    const clip = doc.clips.find((c) => c.id === id)!
    addIssue({ id: issueId('loop-displacement-unclassified', id), code: 'loop-displacement-unclassified', severity: 'warning', checkId: 'loop-displacement', message: `Clip "${clip.name}" loops but no track is keyed at both ends; root displacement cannot be classified.`, nodeIds: clip.tracks.map((t) => t.nodeId), clipId: id })
  }

  addCheck({ id: 'marker-only-clips', status: markerOnly.length ? 'incomplete' : 'pass', required: false, message: markerOnly.length ? `marker-only clip(s) carry no pose keys and export nothing: ${markerOnly.join(', ')}` : 'no marker-only clips', nodeIds: [], clipIds: markerOnly })
  for (const id of markerOnly) {
    const clip = doc.clips.find((c) => c.id === id)!
    addIssue({ id: issueId('marker-only-clip', id), code: 'marker-only-clip', severity: 'warning', checkId: 'marker-only-clips', message: `Clip "${clip.name}" has markers but no pose keys; it exports no animation.`, nodeIds: [], clipId: id })
  }

  addCheck({ id: 'unsupported-lanes', status: unsupported.length ? 'incomplete' : 'pass', required: false, message: unsupported.length ? unsupported.map((u) => `${u.clipId}: ${u.lanes.join(',')}`).join('; ') + ' — not carried by GLB export' : 'no unsupported clip lanes', nodeIds: [], clipIds: unsupported.map((u) => u.clipId) })
  for (const u of unsupported) {
    const clip = doc.clips.find((c) => c.id === u.clipId)!
    addIssue({ id: issueId('unsupported-lane', u.clipId), code: 'unsupported-lanes', severity: 'warning', checkId: 'unsupported-lanes', message: `Clip "${clip.name}" uses ${u.lanes.join(', ')} lane(s) that GLB export does not carry; they stay in the native project.`, nodeIds: clip.tracks.map((t) => t.nodeId), clipId: u.clipId })
  }

  addCheck({ id: 'texture-changes', status: textureClips.length ? 'incomplete' : 'pass', required: false, message: textureClips.length ? `animated texture change(s) in ${textureClips.join(', ')} stay in the native project; GLB uses base paint` : 'no animated texture changes', nodeIds: [], clipIds: textureClips })
  for (const id of textureClips) {
    const clip = doc.clips.find((c) => c.id === id)!
    addIssue({ id: issueId('texture-changes-not-exported', id), code: 'texture-changes-not-exported', severity: 'warning', checkId: 'texture-changes', message: `Clip "${clip.name}" changes textures over time; GLB export keeps only base paint.`, nodeIds: [], clipId: id })
  }

  // rig problems (shared-rig export eligibility layer)
  const rigIneligible = doc.clips.filter((c) => {
    // Selection-sensitive: unselected clips never block a library.
    if (selectedSet !== null && !selectedKnown.has(c.id)) return false
    const e = eligibilities.get(c.id)
    return e === false && c.tracks.some((t) => t.keys.length > 0)
  })
  if (doc.sharedRig && rigIneligible.length && mode === 'animation-library') {
    addCheck({ id: 'rig-compatibility', status: 'fail', required: true, message: `${rigIneligible.length} clip(s) ineligible for an animation library (changed rig or unregistered targets)`, nodeIds: [], clipIds: rigIneligible.map((c) => c.id) })
  }

  // --- contact pages
  const contact = input.contact
  let contactStatus: GameDeliveryCheckStatus = 'skipped'
  let contactMessage = 'no contact evidence supplied'
  if (contact) {
    // Complete only on explicit confirmation or a full expected/received
    // pair; `{}` / received-only evidence is incomplete, never a pass.
    const completePages = contact.complete === true
      || (contact.expectedPages !== undefined && contact.expectedPages > 0
        && contact.receivedPages !== undefined && contact.receivedPages >= contact.expectedPages)
    const incompletePages = !completePages
    contactStatus = incompletePages ? 'incomplete' : 'pass'
    contactMessage = incompletePages
      ? `contact pages incomplete: received ${contact.receivedPages ?? 'unknown'} of ${contact.expectedPages ?? 'unknown'} expected (complete=${String(contact.complete ?? 'unknown')})`
      : `contact pages complete: received ${contact.receivedPages ?? 'unknown'} of ${contact.expectedPages ?? 'unknown'} expected`
    if (incompletePages) {
      addIssue({ id: issueId('incomplete-contact-pages', rootGroupId ?? 'document'), code: 'incomplete-contact-pages', severity: 'error', checkId: 'contact-pages', message: contactMessage + '; the full contact range was not verified.', nodeIds: rootGroupId ? [rootGroupId] : [] })
    }
  }
  addCheck({ id: 'contact-pages', status: contactStatus, required: isGame && contact !== undefined, message: contactMessage, nodeIds: rootGroupId ? [rootGroupId] : [], clipIds: [] })

  // --- engine verification: unavailable is never a pass
  const engineStatus: GameDeliveryCheckStatus = input.engineVerified ? 'pass' : 'unavailable'
  addCheck({ id: 'engine-verification', status: engineStatus, required: isGame, message: input.engineVerified ? `verified in ${input.engineName ?? 'engine'}` : `engine verification unavailable${input.engineName ? ` (${input.engineName})` : ''} — not run, not passed`, nodeIds: rootGroupId ? [rootGroupId] : [], clipIds: [] })
  if (!input.engineVerified) {
    addIssue({ id: issueId('missing-engine-verification', 'engine'), code: 'missing-engine-verification', severity: 'warning', checkId: 'engine-verification', message: 'No engine verification evidence supplied; GLB compatibility in the target engine is unverified.', nodeIds: rootGroupId ? [rootGroupId] : [] })
  }

  // --- stale
  addCheck({ id: 'check-freshness', status: stale ? 'incomplete' : 'pass', required: true, message: stale ? `check is stale: computed against revision ${input.checkedRevision ?? '?'} / context ${input.checkedContextHash ?? '?'} but current context is ${contextHash} (revision ${input.revision ?? '?'}) — refresh before trusting it` : 'check matches current revision/context', nodeIds: rootGroupId ? [rootGroupId] : [], clipIds: [] })
  if (stale) {
    addIssue({ id: issueId('stale-check', contextHash), code: 'stale-check', severity: 'error', checkId: 'check-freshness', message: 'This delivery check was computed against an older revision/context; refresh it.', nodeIds: rootGroupId ? [rootGroupId] : [] })
  }

  // --- verdict: pass only when every required check passes (legacy profile: engine/contact optional)
  let verdict: GameDeliveryVerdict
  if (stale) verdict = 'stale'
  else if (checks.some((c) => c.status === 'fail')) verdict = 'fail'
  else if (checks.some((c) => c.required && (c.status === 'incomplete' || c.status === 'skipped' || c.status === 'unavailable'))) {
    verdict = checks.some((c) => c.required && c.status === 'unavailable') && !checks.some((c) => c.required && c.status === 'incomplete') ? 'unavailable' : 'incomplete'
  } else verdict = 'pass'

  // legacy profile never lets optional/unavailable evidence downgrade a clean asset-check pass to fail (still visible)
  if (!isGame && !stale && !checks.some((c) => c.id.startsWith('asset:') && c.status === 'fail') && invalidLimitFields.length === 0 && !empty && !missingTargets.length && !translatingLoops.length) {
    if (verdict !== 'fail') verdict = assetCheck ? (assetCheck.pass ? 'pass' : 'fail') : verdict === 'pass' ? 'pass' : verdict
  }

  // Deterministic uniqueness: suffix any repeated issue id by occurrence.
  const seenIssueIds = new Map<string, number>()
  for (const issue of issues) {
    const n = (seenIssueIds.get(issue.id) ?? 0) + 1
    seenIssueIds.set(issue.id, n)
    if (n > 1) issue.id = `${issue.id}-${n}`
  }

  const coverage: GameDeliveryCheckResult['coverage'] = assetCheck ? assetCheck.coverage : rootGroupId ? 'partial' : 'full'
  return {
    kind: 'game-delivery-check',
    profile,
    mode,
    verdict,
    legacyPass: assetCheck?.pass ?? null,
    rootGroupId,
    scope: empty ? 'none' : rootGroupId ? 'selected-root' : 'delivered-document',
    coverage: empty ? 'unknown' : coverage,
    revision: input.revision ?? null,
    contextHash,
    stale,
    counts,
    deliveredCounts,
    limits,
    invalidLimitFields,
    checks,
    issues,
    selectedClipIds: selectedClipIdsOrdered,
    unknownSelectedClipIds,
    clips: clipSummaries,
    assetCheck,
  }
}

/** Compact UI/API parity summary lines for one delivery result. */
export function summarizeGameDelivery(result: GameDeliveryCheckResult): string[] {
  const lines = [
    `Delivery ${result.verdict.toUpperCase()} (${result.profile}) — scope ${result.scope}, coverage ${result.coverage}`,
    `Counts: ${result.counts.meshes ?? '?'} meshes, ${result.counts.surfaces ?? '?'} surfaces, ${result.counts.triangles ?? '?'} triangles, ${result.counts.materials ?? '?'} materials, ${result.counts.textures ?? '?'} textures, ${result.counts.joints} joints, ${result.counts.tracks} tracks`,
  ]
  for (const c of result.checks) {
    if (c.status !== 'pass') lines.push(`${c.id} ${c.status.toUpperCase()} — ${c.message}`)
  }
  return lines
}
