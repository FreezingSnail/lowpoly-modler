/**
 * R5: swap a rigid component on an animated host (pure rest-space planner).
 *
 * Given a host project with a Shared Rig slot, a local source component
 * project (My Props or a picked project) and explicit options, plan the
 * replacement of the slot's owned subtree. Host clips/key arrays, rig
 * bindings, animated ancestors and unrelated parts are preserved exactly:
 * the new component is parented under the slot's anchor control in rest
 * space, so it follows every frame with no key edits. Static socket-fit
 * refusal on animated frames (`planSocketFit`) is untouched — this planner
 * never moves animated nodes, it only swaps content below a fixed anchor.
 *
 * Occupancy marker (additive extras on the occupant root group):
 *   extras.rigSlotOccupancy = { slotId, componentId, sourceId, sourceRevision? }
 * One instance per slot. Removing the marker root removes the component.
 *
 * Transaction boundary: `planComponentReplacement` returns a plan pinned to
 * host/source identity + a structural fingerprint. `applyComponentReplacement`
 * (and `componentReplacementEdit` for `EditorSession.apply`) rechecks the
 * fingerprint and any supplied revision/generation/source identity and
 * either returns the whole new document or throws with no mutation.
 * Session undo/redo restores the exact prior snapshot. Cancellation
 * (`cancelComponentReplacement`) leaves the document reference untouched.
 */
import * as THREE from 'three'
import { remapComponentDocument } from './componentInsert'
import {
  socketOf,
  validateProjectDocument,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type MaterialRecord,
  type Vec3,
} from './document'
import type { DocumentEdit } from './session'
import { evaluateSharedRigCompatibility, type SharedRigSlot } from './sharedRig'
import { socketRolesMate } from '../scene/socketFit'
import { analyzeWorldMatrix, createNodeWorldMatrix, createParentWorldMatrix } from '../scene/sceneMath'

export const RIG_SLOT_OCCUPANCY_KEY = 'rigSlotOccupancy'

export interface RigSlotOccupancy {
  slotId: string
  componentId: string
  sourceId: string
  sourceRevision?: number
  /** M1 weighted-module provenance (additive; absent on R5 rigid installs). */
  kind?: 'rigid' | 'skin'
  moduleComponentId?: string
  anchorBinding?: string
  closedBindingSet?: string[]
  layoutDigest?: string
  /** Installed (host) part ids carrying this module's skins. */
  skinPartIds?: string[]
}

export function slotOccupancyOf(group: GroupRecord): RigSlotOccupancy | null {
  const raw = (group.extras as Record<string, unknown> | undefined)?.[RIG_SLOT_OCCUPANCY_KEY]
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.slotId !== 'string' || typeof r.componentId !== 'string') return null
  return {
    slotId: r.slotId, componentId: r.componentId,
    sourceId: typeof r.sourceId === 'string' ? r.sourceId : '',
    ...(typeof r.sourceRevision === 'number' ? { sourceRevision: r.sourceRevision } : {}),
    ...(r.kind === 'rigid' || r.kind === 'skin' ? { kind: r.kind } : {}),
    ...(typeof r.moduleComponentId === 'string' ? { moduleComponentId: r.moduleComponentId } : {}),
    ...(typeof r.anchorBinding === 'string' ? { anchorBinding: r.anchorBinding } : {}),
    ...(Array.isArray(r.closedBindingSet) ? { closedBindingSet: r.closedBindingSet.filter((b): b is string => typeof b === 'string') } : {}),
    ...(typeof r.layoutDigest === 'string' ? { layoutDigest: r.layoutDigest } : {}),
    ...(Array.isArray(r.skinPartIds) ? { skinPartIds: r.skinPartIds.filter((b): b is string => typeof b === 'string') } : {}),
  }
}

export type ComponentReplacementDiagnosticCode =
  | 'missing-source' | 'stale-source' | 'stale-preview' | 'stale-generation'
  | 'no-shared-rig' | 'unknown-slot' | 'duplicate-slot' | 'incompatible-role'
  | 'incompatible-family' | 'missing-anchor' | 'stale-anchor' | 'duplicate-owner'
  | 'incompatible-owner' | 'locked-node' | 'protected-control' | 'external-reference'
  | 'nested-animated-root' | 'unknown-socket' | 'missing-source-root' | 'skinned-candidate' | 'skinned-host-part'
  | 'transform-not-representable' | 'invalid-candidate' | 'cancelled' | 'stale-host'

export interface ComponentReplacementDiagnostic {
  code: ComponentReplacementDiagnosticCode
  message: string
  ids: string[]
}

export interface ComponentReplacementOptions {
  slotId: string
  /** Local source component project (My Props entry or picked project). */
  sourceDocument?: ProjectDocument | null
  sourceKind?: 'project' | 'prop'
  sourceRootId?: string
  sourceSocketId?: string
  hostSocketId?: string
  expectedSourceSocketRole?: string
  /** Expected source identity; mismatch rejects as stale-source. */
  sourceId?: string
  sourceRevision?: number
  expectedSourceRevision?: number
  /** Revision the preview was taken at; must equal hostRevision when both set. */
  hostRevision?: number
  previewRevision?: number
  generation?: number
  expectedGeneration?: number
  rollDegrees?: number
  offset?: Vec3
  /** Fresh-id prefix base for remapped component ids. */
  prefix?: string
  componentId?: string
}

export interface ComponentReplacementPlan {
  status: 'ready' | 'cancelled'
  slotId: string
  anchorBinding: string
  anchorGroupId: string
  removedGroupIds: string[]
  removedPartIds: string[]
  removedTextureIds: string[]
  removedMaterialIds: string[]
  preservedTextureIds: string[]
  preservedMaterialIds: string[]
  addedRootId: string
  addedGroupIds: string[]
  addedPartIds: string[]
  addedTextureIds: string[]
  addedMaterialIds: string[]
  wrapperTransform: { position: Vec3; rotation: { x: number; y: number; z: number; w: number }; scale: Vec3; pivot: Vec3 }
  sourceIdentity: { sourceId: string; sourceRevision?: number; sourceKind: string; sourceRootId: string; sourceSocketId: string | null }
  hostRevision?: number
  previewRevision?: number
  generation?: number
  fingerprint: string
  /** Content fingerprint of the planned source document; live source must match at apply. */
  sourceFingerprint?: string
  coverage: {
    hostClipCount: number; hostTrackCount: number; hostKeyCount: number
    keyedAncestorIds: string[]
    removedExternalTracks: number
    sampledFrames: 'rest-only'
  }
  options: ComponentReplacementOptions
}

export interface ComponentReplacementResult {
  ok: boolean
  plan: ComponentReplacementPlan | null
  diagnostics: ComponentReplacementDiagnostic[]
}

function subtreeIds(doc: ProjectDocument, rootId: string): Set<string> {
  const ids = new Set<string>([rootId]); const q = [rootId]
  while (q.length) {
    const c = q.shift()!
    for (const g of doc.groups) if (g.parentGroupId === c && !ids.has(g.id)) { ids.add(g.id); q.push(g.id) }
    for (const p of doc.parts) if (p.parentGroupId === c && !ids.has(p.id)) { ids.add(p.id); q.push(p.id) }
  }
  return ids
}

function ancestors(doc: ProjectDocument, id: string): string[] {
  const out: string[] = []; const seen = new Set<string>([id])
  let cur = doc.groups.find((g) => g.id === id)?.parentGroupId ?? doc.parts.find((p) => p.id === id)?.parentGroupId ?? null
  const byId = new Map(doc.groups.map((g) => [g.id, g]))
  while (cur !== null && !seen.has(cur)) { seen.add(cur); out.push(cur); cur = byId.get(cur)?.parentGroupId ?? null }
  return out
}

function keyedNodeIds(doc: ProjectDocument): Set<string> {
  const s = new Set<string>()
  for (const c of doc.clips) for (const t of c.tracks) if (t.keys.length) s.add(t.nodeId)
  for (const c of doc.sharedRig?.libraryClips ?? []) for (const t of c.tracks) if (t.keys.length) s.add(t.nodeId)
  return s
}

function fnvHash(parts: readonly string[], byteArrays: readonly Uint8Array[] = []): string {
  let h = 5381
  const mix = (n: number) => { h = ((h << 5) + h + n) >>> 0 }
  for (const s of parts) { for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i)); mix(0x1f) }
  for (const bytes of byteArrays) {
    mix(bytes.length); let acc = 0
    for (let i = 0; i < bytes.length; i++) { acc = (acc * 31 + bytes[i]) >>> 0; if ((i & 0x3fff) === 0x3fff) { mix(acc); acc = 0 } }
    mix(acc)
  }
  return `fnv:${h.toString(16)}`
}

function texturePixelArrays(doc: ProjectDocument): Uint8Array[] {
  return doc.textures.map((t) => t.pixels)
}

/**
 * Host context fingerprint: clips/rig plus kept-group transforms/extras,
 * every part's mesh + node record, every texture (metadata + pixel bytes),
 * every material, cameras and presentation defaults. Any edit to host
 * textures/materials/part geometry/presentation between preview and apply
 * changes this digest and stale-rejects. Removed occupancy ids are part of
 * the payload so swapping a different occupant also mismatches.
 */
function fingerprint(doc: ProjectDocument, slotId: string, removedIds: readonly string[]): string {
  const removed = new Set(removedIds)
  const payload = JSON.stringify({
    id: doc.id, version: doc.version, textureSize: doc.textureSize,
    clips: doc.clips, sharedRig: doc.sharedRig,
    groups: doc.groups,
    removed: doc.groups.filter((g) => removed.has(g.id)).map((g) => g.id),
    parts: doc.parts,
    removedParts: doc.parts.filter((p) => removed.has(p.id)).map((p) => p.id),
    textures: doc.textures.map(({ pixels: _pixels, ...rest }) => rest),
    materials: doc.materials ?? [],
    cameras: doc.cameras,
    presentation: doc.presentation,
    skins: doc.skins ?? [],
    slotId,
  })
  return `${fnvHash([payload], texturePixelArrays(doc))}:${payload.length}`
}

/** Content fingerprint of a source component document (geometry, textures, materials, presentation, clips, rig). */
export function componentSourceFingerprint(source: ProjectDocument): string {
  const payload = JSON.stringify({
    id: source.id, name: source.name, version: source.version, textureSize: source.textureSize,
    groups: source.groups, parts: source.parts,
    textures: source.textures.map(({ pixels: _pixels, ...rest }) => rest),
    materials: source.materials ?? [], cameras: source.cameras,
    presentation: source.presentation, clips: source.clips, sharedRig: source.sharedRig, skins: source.skins ?? [],
  })
  return `${fnvHash([payload], texturePixelArrays(source))}:${payload.length}`
}

function isLockedNode(extras: unknown): boolean {
  return typeof extras === 'object' && extras !== null && (extras as Record<string, unknown>).locked === true
}

export function planComponentReplacement(host: ProjectDocument, options: ComponentReplacementOptions): ComponentReplacementResult {
  const diags: ComponentReplacementDiagnostic[] = []
  const err = (code: ComponentReplacementDiagnosticCode, message: string, ids: string[] = []) => { diags.push({ code, message, ids }) }

  if (options.previewRevision !== undefined && options.hostRevision !== undefined && options.previewRevision !== options.hostRevision)
    err('stale-preview', `preview was taken at host revision ${options.previewRevision}, current host revision is ${options.hostRevision}`)
  if (options.expectedGeneration !== undefined && options.generation !== undefined && options.expectedGeneration !== options.generation)
    err('stale-generation', `preview generation ${options.generation} does not match expected generation ${options.expectedGeneration}`)
  if (options.sourceRevision !== undefined && options.expectedSourceRevision !== undefined && options.sourceRevision !== options.expectedSourceRevision)
    err('stale-source', `source revision ${options.sourceRevision} does not match expected source revision ${options.expectedSourceRevision}`)
  const effectiveSourceRevision = options.sourceRevision ?? options.expectedSourceRevision
  const effectiveGeneration = options.generation ?? options.expectedGeneration
  const effectiveHostRevision = options.hostRevision ?? options.previewRevision

  const source = options.sourceDocument ?? null
  if (source === null) err('missing-source', 'no local source component document was supplied')
  else {
    if (options.sourceId !== undefined && options.sourceId !== source.id)
      err('stale-source', `source identity "${source.id}" does not match expected source "${options.sourceId}"`, [source.id])
  }

  const rig = host.sharedRig
  if (rig === undefined) { err('no-shared-rig', `host project "${host.id}" has no shared rig; slot "${options.slotId}" cannot be resolved`); return { ok: false, plan: null, diagnostics: diags } }
  const slots = rig.slots ?? []
  const slotMatches = slots.filter((s) => s.id === options.slotId)
  if (slotMatches.length === 0) err('unknown-slot', `unknown slot "${options.slotId}" in rig "${rig.exportNamespace}"`, slots.map((s) => s.id))
  if (slotMatches.length > 1) err('duplicate-slot', `slot "${options.slotId}" is declared ${slotMatches.length} times`, slotMatches.map((s) => s.id))
  const slot: SharedRigSlot | undefined = slotMatches[0]
  if (slot !== undefined && !slot.kinds.includes('rigid'))
    err('incompatible-role', `slot "${slot.id}" kinds [${slot.kinds.join(', ')}] do not include "rigid"; rigid replacement cannot fill it`, [slot.id])

  const control = slot === undefined ? undefined : rig.controls.find((c) => c.bindingName === slot.anchorBinding)
  const anchor = control === undefined ? undefined : host.groups.find((g) => g.id === control.groupId)
  if (slot !== undefined && (control === undefined || anchor === undefined))
    err('missing-anchor', `slot "${slot.id}" anchor binding "${slot.anchorBinding}" has no live control group`, control ? [control.groupId] : [])
  if (slot !== undefined && anchor !== undefined) {
    const compat = evaluateSharedRigCompatibility(host)
    const bad = compat?.diagnostics.filter((d) => d.bindingName === slot.anchorBinding) ?? []
    for (const d of bad) err('stale-anchor', `slot "${slot.id}" anchor "${slot.anchorBinding}": ${d.message}`, [d.groupId])
  }

  // Occupancy / duplicate owners.
  const occupants = host.groups.flatMap((g) => { const o = slotOccupancyOf(g); return o?.slotId === options.slotId ? [{ group: g, occ: o }] : [] })
  if (occupants.length > 1)
    err('duplicate-owner', `slot "${options.slotId}" already has ${occupants.length} owners (one instance per slot)`, occupants.map((o) => o.group.id))
  const occupant = occupants[0]
  if (occupant !== undefined && anchor !== undefined && !ancestors(host, occupant.group.id).includes(anchor.id))
    err('incompatible-owner', `occupant "${occupant.group.id}" for slot "${options.slotId}" is not under anchor "${anchor.id}" ("${slot?.anchorBinding}")`, [occupant.group.id, anchor.id])

  const ownedIds = occupant === undefined ? new Set<string>() : subtreeIds(host, occupant.group.id)
  const ownedGroups = host.groups.filter((g) => ownedIds.has(g.id))
  const ownedParts = host.parts.filter((p) => ownedIds.has(p.id))

  // S3: removed host-owned parts carrying skin would drop weight rows the
  // planner has no rekey path for. Refuse in-plan (apply stays atomic).
  for (const s of host.skins ?? []) {
    if (!ownedIds.has(s.partId)) continue
    err('skinned-host-part', `owned part "${s.partId}" is skinned (${s.rows.length} weight rows); removing it would drop its weights — unbind explicitly first`, [s.partId])
  }
  for (const g of ownedGroups) if (isLockedNode(g.extras)) err('locked-node', `owned group "${g.id}" ("${g.name}") is locked`, [g.id])
  for (const p of ownedParts) if (isLockedNode(p.extras)) err('locked-node', `owned part "${p.id}" ("${p.name}") is locked`, [p.id])
  const ownedTextureIds = new Set(host.textures.filter((t) => ownedIds.has(t.ownerPartId)).map((t) => t.id))
  for (const t of host.textures) if (ownedTextureIds.has(t.id) && (t.layout as { locked?: boolean } | undefined)?.locked === true)
    err('locked-node', `texture "${t.id}" owned by removed part "${t.ownerPartId}" has a locked paint layout`, [t.id, t.ownerPartId])

  const controlGroupIds = new Set(rig.controls.map((c) => c.groupId))
  for (const id of ownedIds) if (controlGroupIds.has(id))
    err('protected-control', `owned node "${id}" is a shared-rig control ("${rig.controls.find((c) => c.groupId === id)?.bindingName}"); controls are never removed by a swap`, [id])

  // External references into removed contents.
  const allHostClips = [...host.clips, ...(rig.libraryClips ?? [])]
  for (const clip of allHostClips) for (const t of clip.tracks)
    if (ownedIds.has(t.nodeId)) err('external-reference', `clip "${clip.id}" track targets removed node "${t.nodeId}"; retarget or remove that track first`, [clip.id, t.nodeId])
  for (const r of host.recipes ?? []) {
    const pid = (r.ownership as { partId?: string }).partId
    if (pid !== undefined && ownedIds.has(pid))
      err('external-reference', `recipe "${r.kind}" owns removed part "${pid}"`, [pid])
  }
  for (const link of host.instanceLinks ?? []) {
    const hit = [...ownedIds].find((id) => JSON.stringify(link).includes(id))
    if (hit) err('external-reference', `instance link references removed node "${hit}"`, [hit])
  }

  // Source subtree.
  let sourceRoot: GroupRecord | PartRecord | undefined
  let sourceSubtree = new Set<string>()
  let sourceSocket: GroupRecord | undefined
  let fragment: ProjectDocument | null = null
  if (source !== null) {
    if (options.sourceRootId !== undefined)
      sourceRoot = source.groups.find((g) => g.id === options.sourceRootId) ?? source.parts.find((p) => p.id === options.sourceRootId)
    else
      sourceRoot = source.groups.find((g) => g.parentGroupId === null) ?? source.parts.find((p) => p.parentGroupId === null) ?? source.groups[0] ?? source.parts[0]
    if (sourceRoot === undefined) err('missing-source-root', `source "${source.id}" has no component root${options.sourceRootId ? ` named "${options.sourceRootId}"` : ''}`)
    else {
      sourceSubtree = subtreeIds(source, sourceRoot.id)
      // Nested / own animated roots.
      const srcClips = [...source.clips, ...(source.sharedRig?.libraryClips ?? [])]
      for (const clip of srcClips) for (const t of clip.tracks)
        if (sourceSubtree.has(t.nodeId) && t.keys.length)
          err('nested-animated-root', `source clip "${clip.id}" animates "${t.nodeId}" inside the component; a rigid swap cannot carry its own animated root (strip its clips or pick a static subtree)`, [clip.id, t.nodeId])
      if (source.sharedRig !== undefined && sourceSubtree.has(source.sharedRig.rootGroupId))
        err('nested-animated-root', `source root "${sourceRoot.id}" is its own shared-rig root; pick a static component subtree`, [sourceRoot.id])
      // S3: replacement fragments carry no skin records, so a skinned source
      // part inside the candidate would lose its weights on insert. Refuse
      // explicitly (R5 rigid behavior and diagnostics are otherwise unchanged).
      const candidateSkins = (source.skins ?? []).filter((s) => sourceSubtree.has(s.partId))
      if (candidateSkins.length > 0)
        err('skinned-candidate', `component candidate carries native skin data on part(s) ${candidateSkins.map((s) => `"${s.partId}" (${s.rows.length} weight rows)`).join(', ')}; component replacement cannot rekey weight rows onto remapped vertices — unbind the candidate explicitly first`, candidateSkins.map((s) => s.partId))
      const socketGroups = source.groups.filter((g) => sourceSubtree.has(g.id) && socketOf(g) !== null)
      if (options.sourceSocketId !== undefined) {
        sourceSocket = socketGroups.find((g) => g.id === options.sourceSocketId)
        if (sourceSocket === undefined) err('unknown-socket', `source socket "${options.sourceSocketId}" is not a socket inside component "${sourceRoot.id}"`, [options.sourceSocketId])
      } else sourceSocket = socketGroups[0]
      const srcRole = sourceSocket === undefined ? null : socketOf(sourceSocket)!.role
      if (options.expectedSourceSocketRole !== undefined && srcRole !== options.expectedSourceSocketRole)
        err('incompatible-role', `source socket "${sourceSocket?.id ?? '(none)'}" role "${srcRole ?? 'none'}" does not match expected role "${options.expectedSourceSocketRole}"`, sourceSocket ? [sourceSocket.id] : [])
      // Family identity when both sides declare one.
      const hf = rig.family; const sf = source.sharedRig?.family
      if (hf !== undefined && sf !== undefined && (hf.namespace !== sf.namespace || hf.profile !== sf.profile))
        err('incompatible-family', `source family "${sf.namespace}"/"${sf.profile}" (revision ${sf.revision}) is incompatible with host family "${hf.namespace}"/"${hf.profile}" (revision ${hf.revision})`)
      // Host socket mating check.
      if (options.hostSocketId !== undefined) {
        const hs = host.groups.find((g) => g.id === options.hostSocketId)
        const hSock = hs === undefined ? null : socketOf(hs)
        if (hs === undefined || hSock === null) err('unknown-socket', `host socket "${options.hostSocketId}" is not a socket group`, [options.hostSocketId])
        else if (srcRole !== null && !socketRolesMate(srcRole, hSock.role))
          err('incompatible-role', `source socket role "${srcRole}" does not mate with host socket role "${hSock.role}" on "${hs!.id}"`, [sourceSocket!.id, hs!.id])
      }
      // Build fragment: subtree only, referenced resources only, no clips.
      const fragGroups = source.groups.filter((g) => sourceSubtree.has(g.id))
        .map((g) => ({ ...g, parentGroupId: g.id === sourceRoot!.id ? null : g.parentGroupId }))
      const fragParts = source.parts.filter((p) => sourceSubtree.has(p.id))
        .map((p) => ({ ...p, parentGroupId: p.parentGroupId === null || !sourceSubtree.has(p.parentGroupId) ? null : p.parentGroupId }))
      const texIds = new Set<string>()
      for (const p of fragParts) for (const f of p.mesh.faces) if (f.textureId) texIds.add(f.textureId)
      for (const t of source.textures) if (sourceSubtree.has(t.ownerPartId)) texIds.add(t.id)
      const matIds = new Set<string>()
      for (const p of fragParts) for (const f of p.mesh.faces) { const m = (f as { materialId?: string | null }).materialId; if (m) matIds.add(m) }
      fragment = {
        ...source, groups: fragGroups, parts: fragParts,
        textures: source.textures.filter((t) => texIds.has(t.id)),
        materials: (source.materials ?? []).filter((m) => matIds.has(m.id)),
        clips: [], sharedRig: undefined,
      }
      delete (fragment as { sharedRig?: unknown }).sharedRig
    }
  }

  if (diags.length > 0 || slot === undefined || anchor === undefined || source === null || fragment === null || sourceRoot === undefined)
    return { ok: false, plan: null, diagnostics: diags }

  // --- Rest-space placement -------------------------------------------------
  const rollDegrees = options.rollDegrees ?? 0
  const offset: Vec3 = options.offset ?? { x: 0, y: 0, z: 0 }
  if (!Number.isFinite(rollDegrees) || !Number.isFinite(offset.x + offset.y + offset.z)) {
    err('transform-not-representable', 'rollDegrees/offset must be finite'); return { ok: false, plan: null, diagnostics: diags }
  }
  const keptParts = host.parts.filter((p) => !ownedIds.has(p.id))
  const keptTexRefs = new Set<string>()
  for (const p of keptParts) for (const f of p.mesh.faces) if (f.textureId) keptTexRefs.add(f.textureId)
  for (const c of host.clips) for (const k of c.textureKeys ?? []) { keptTexRefs.add(k.textureId); if (k.variantId) keptTexRefs.add(k.variantId) }
  const ownedReferencedTex = new Set<string>()
  for (const p of ownedParts) for (const f of p.mesh.faces) if (f.textureId) ownedReferencedTex.add(f.textureId)
  // A texture survives when a kept part still references it or owns it;
  // only textures owned by removed parts and unreferenced elsewhere go.
  const removedTextures = host.textures.filter((t) => !keptTexRefs.has(t.id) && ownedIds.has(t.ownerPartId) && (ownedTextureIds.has(t.id) || ownedReferencedTex.has(t.id)))
  const preservedTextures = host.textures.filter((t) => ownedReferencedTex.has(t.id) && (keptTexRefs.has(t.id) || !ownedIds.has(t.ownerPartId)))
  const keptMatRefs = new Set<string>()
  for (const p of keptParts) for (const f of p.mesh.faces) { const m = (f as { materialId?: string | null }).materialId; if (m) keptMatRefs.add(m) }
  const ownedMatIds = new Set<string>()
  for (const p of ownedParts) for (const f of p.mesh.faces) { const m = (f as { materialId?: string | null }).materialId; if (m) ownedMatIds.add(m) }
  const removedMaterials = (host.materials ?? []).filter((m) => ownedMatIds.has(m.id) && !keptMatRefs.has(m.id))
  const preservedMaterials = (host.materials ?? []).filter((m) => ownedMatIds.has(m.id) && keptMatRefs.has(m.id))

  const baseDoc: ProjectDocument = {
    ...host,
    groups: host.groups.filter((g) => !ownedIds.has(g.id)),
    parts: keptParts,
    textures: host.textures.filter((t) => !removedTextures.includes(t)),
    materials: (host.materials ?? []).filter((m) => !removedMaterials.includes(m)),
  }

  const prefix = options.prefix ?? `r5-${slot.id}`
  let remapped: ReturnType<typeof remapComponentDocument>
  try {
    remapped = remapComponentDocument(baseDoc, fragment, prefix, anchor.id)
  } catch (e) {
    err('invalid-candidate', `component remap failed: ${e instanceof Error ? e.message : String(e)}`); return { ok: false, plan: null, diagnostics: diags }
  }

  const anchorWorld = createNodeWorldMatrix(anchor, host)
  let hostFrame: THREE.Matrix4
  if (options.hostSocketId !== undefined) {
    hostFrame = createNodeWorldMatrix(host.groups.find((g) => g.id === options.hostSocketId)!, host)
  } else {
    const mount = slot.mountInJoint ?? { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(mount.position.x, mount.position.y, mount.position.z),
      new THREE.Quaternion(mount.rotation.x, mount.rotation.y, mount.rotation.z, mount.rotation.w),
      new THREE.Vector3(mount.scale.x, mount.scale.y, mount.scale.z),
    )
    if (mount.pivot !== undefined) m.multiply(new THREE.Matrix4().makeTranslation(-mount.pivot.x, -mount.pivot.y, -mount.pivot.z))
    // Joint frame: anchor world with its pivot offset (contents frame is anchor world itself).
    hostFrame = anchorWorld.clone().multiply(new THREE.Matrix4().makeTranslation(anchor.pivot.x, anchor.pivot.y, anchor.pivot.z)).multiply(m)
  }
  const frameAnalysis = analyzeWorldMatrix(hostFrame)
  if (frameAnalysis.trs === null || frameAnalysis.determinant <= 0) {
    err('transform-not-representable', `host slot frame for "${slot.id}" is not a positive TRS (${frameAnalysis.trs === null ? frameAnalysis.diagnostic : 'mirrored basis'})`, [anchor.id])
    return { ok: false, plan: null, diagnostics: diags }
  }
  const rollRad = (rollDegrees * Math.PI) / 180
  const rollQ = new THREE.Quaternion(0, Math.sin(rollRad / 2), 0, Math.cos(rollRad / 2))
  const flipQ = sourceSocket === undefined ? new THREE.Quaternion(0, 0, 0, 1) : new THREE.Quaternion(1, 0, 0, 0)
  const desiredRot = new THREE.Quaternion(frameAnalysis.trs.rotation.x, frameAnalysis.trs.rotation.y, frameAnalysis.trs.rotation.z, frameAnalysis.trs.rotation.w).multiply(flipQ).multiply(rollQ).normalize()
  const desiredPos = new THREE.Vector3(frameAnalysis.trs.position.x, frameAnalysis.trs.position.y, frameAnalysis.trs.position.z)
    .add(new THREE.Vector3(offset.x, offset.y, offset.z).applyQuaternion(new THREE.Quaternion(frameAnalysis.trs.rotation.x, frameAnalysis.trs.rotation.y, frameAnalysis.trs.rotation.z, frameAnalysis.trs.rotation.w)))
  const desired = new THREE.Matrix4().compose(desiredPos, desiredRot, new THREE.Vector3(1, 1, 1))

  const sourceRootWorld = createNodeWorldMatrix(sourceRoot, source)
  const sourceMountWorld = sourceSocket === undefined ? sourceRootWorld : createNodeWorldMatrix(sourceSocket, source)
  const align = desired.clone().multiply(sourceMountWorld.clone().invert())
  const wrapperWorld = align.multiply(sourceRootWorld)

  const parentInverse = createParentWorldMatrix(remapped.groups[0] as GroupRecord, { ...baseDoc, groups: [...baseDoc.groups, ...remapped.groups] }).invert()
  // Parent world of wrapper = anchor world (in candidate doc).
  const candidatePre: ProjectDocument = { ...baseDoc, groups: [...baseDoc.groups, ...remapped.groups], parts: [...baseDoc.parts, ...remapped.parts], textures: [...baseDoc.textures, ...remapped.textures], materials: [...(baseDoc.materials ?? []), ...remapped.materials] }
  const wrapperNode = candidatePre.groups.find((g) => g.id === remapped.rootId)!
  const parentInv2 = createParentWorldMatrix(wrapperNode, candidatePre).invert()
  void parentInverse
  const handle = parentInv2.clone().multiply(wrapperWorld).multiply(new THREE.Matrix4().makeTranslation(sourceRoot.pivot.x, sourceRoot.pivot.y, sourceRoot.pivot.z))
  const pos = new THREE.Vector3(); const rot = new THREE.Quaternion(); const scl = new THREE.Vector3()
  handle.decompose(pos, rot, scl); rot.normalize()
  const wrapperTransform = {
    position: { x: pos.x, y: pos.y, z: pos.z },
    rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
    scale: { ...sourceRoot.scale },
    pivot: { ...sourceRoot.pivot },
  }
  const occ: RigSlotOccupancy = {
    slotId: slot.id, componentId: options.componentId ?? fragment.id,
    sourceId: source.id, ...(effectiveSourceRevision !== undefined ? { sourceRevision: effectiveSourceRevision } : {}),
  }
  const wrapper: GroupRecord = {
    ...wrapperNode, ...wrapperTransform,
    extras: { ...(wrapperNode.extras ?? {}), [RIG_SLOT_OCCUPANCY_KEY]: occ as unknown as never },
  }
  const candidate: ProjectDocument = {
    ...candidatePre,
    groups: candidatePre.groups.map((g) => (g.id === remapped.rootId ? wrapper : g)),
  }
  // Verify residual: candidate socket world vs desired (or wrapper vs desired when no socket).
  const candWrapperWorld = createNodeWorldMatrix(wrapper, candidate)
  const candMount = sourceSocket === undefined ? candWrapperWorld
    : candWrapperWorld.clone().multiply(sourceRootWorld.clone().invert()).multiply(sourceMountWorld)
  const candAnalysis = analyzeWorldMatrix(candMount)
  if (candAnalysis.trs === null) {
    err('transform-not-representable', `placement leaves component mount in a non-TRS frame (${candAnalysis.diagnostic})`, [remapped.rootId]); return { ok: false, plan: null, diagnostics: diags }
  }
  const residualM = Math.hypot(candAnalysis.trs.position.x - desiredPos.x, candAnalysis.trs.position.y - desiredPos.y, candAnalysis.trs.position.z - desiredPos.z)
  if (residualM > 1e-5) {
    err('transform-not-representable', `placement residual ${residualM.toExponential(2)} m exceeds tolerance (shear or singular parent)`, [remapped.rootId]); return { ok: false, plan: null, diagnostics: diags }
  }
  if (JSON.stringify(candidate.clips) !== JSON.stringify(host.clips)) {
    err('invalid-candidate', 'candidate would change host clips'); return { ok: false, plan: null, diagnostics: diags }
  }
  const issues = validateProjectDocument(candidate)
  if (issues.length > 0) {
    err('invalid-candidate', `candidate is invalid: ${issues.slice(0, 3).map((i) => `${i.path}: ${i.message}`).join('; ')}`); return { ok: false, plan: null, diagnostics: diags }
  }

  const keyed = keyedNodeIds(host)
  const plan: ComponentReplacementPlan = {
    status: 'ready', slotId: slot.id, anchorBinding: slot.anchorBinding, anchorGroupId: anchor.id,
    removedGroupIds: ownedGroups.map((g) => g.id), removedPartIds: ownedParts.map((p) => p.id),
    removedTextureIds: removedTextures.map((t) => t.id), removedMaterialIds: removedMaterials.map((m) => m.id),
    preservedTextureIds: preservedTextures.map((t) => t.id), preservedMaterialIds: preservedMaterials.map((m) => m.id),
    addedRootId: remapped.rootId,
    addedGroupIds: remapped.groups.map((g) => g.id), addedPartIds: remapped.parts.map((p) => p.id),
    addedTextureIds: remapped.textures.map((t) => t.id), addedMaterialIds: remapped.materials.map((m) => m.id),
    wrapperTransform,
    sourceIdentity: {
      sourceId: source.id, ...(effectiveSourceRevision !== undefined ? { sourceRevision: effectiveSourceRevision } : {}),
      sourceKind: options.sourceKind ?? 'project', sourceRootId: sourceRoot.id, sourceSocketId: sourceSocket?.id ?? null,
    },
    ...(effectiveHostRevision !== undefined ? { hostRevision: effectiveHostRevision } : {}),
    ...(options.previewRevision !== undefined ? { previewRevision: options.previewRevision } : {}),
    ...(effectiveGeneration !== undefined ? { generation: effectiveGeneration } : {}),
    fingerprint: fingerprint(host, slot.id, [...ownedIds]),
    sourceFingerprint: componentSourceFingerprint(source),
    coverage: {
      hostClipCount: host.clips.length,
      hostTrackCount: host.clips.reduce((n, c) => n + c.tracks.length, 0),
      hostKeyCount: host.clips.reduce((n, c) => n + c.tracks.reduce((m, t) => m + t.keys.length, 0), 0),
      keyedAncestorIds: [anchor.id, ...ancestors(host, anchor.id)].filter((id) => keyed.has(id)),
      removedExternalTracks: 0, sampledFrames: 'rest-only',
    },
    options,
  }
  void sourceSubtree
  return { ok: true, plan, diagnostics: [] }
}

/**
 * Live pins supplied by the real editor at apply time. Fields present here
 * are compared against the plan atomically; a mismatch throws before any
 * mutation. `componentReplacementEdit` requires this context.
 */
export interface ComponentReplacementLiveContext {
  revision?: number
  generation?: number
  sourceDocument?: ProjectDocument | null
  sourceRevision?: number
  expectedSourceRevision?: number
}

/** Apply a ready plan atomically. Rechecks fingerprint + any pin in ctx. Throws on stale/cancelled. */
export function applyComponentReplacement(
  host: ProjectDocument,
  plan: ComponentReplacementPlan,
  ctx?: ComponentReplacementLiveContext,
): ProjectDocument {
  if (plan.status === 'cancelled') throw new Error(`component replacement for slot "${plan.slotId}" was cancelled`)
  if (ctx?.revision !== undefined && plan.hostRevision !== undefined && ctx.revision !== plan.hostRevision)
    throw new Error(`stale preview: host revision ${ctx.revision} != planned revision ${plan.hostRevision} for slot "${plan.slotId}"`)
  if (ctx?.generation !== undefined && plan.generation !== undefined && ctx.generation !== plan.generation)
    throw new Error(`stale generation: ${ctx.generation} != planned generation ${plan.generation} for slot "${plan.slotId}"`)
  if (ctx?.sourceDocument !== undefined) {
    if (ctx.sourceDocument === null || ctx.sourceDocument.id !== plan.sourceIdentity.sourceId)
      throw new Error(`stale source: source identity changed since planning slot "${plan.slotId}"`)
    if (plan.sourceFingerprint !== undefined && componentSourceFingerprint(ctx.sourceDocument) !== plan.sourceFingerprint)
      throw new Error(`stale source: source content changed since planning slot "${plan.slotId}" (source fingerprint mismatch)`)
  }
  const plannedSourceRevision = plan.sourceIdentity.sourceRevision ?? plan.options.expectedSourceRevision ?? plan.options.sourceRevision
  const expectedSourceRevision = ctx?.expectedSourceRevision ?? plannedSourceRevision
  if (ctx?.sourceRevision !== undefined && plannedSourceRevision !== undefined && ctx.sourceRevision !== plannedSourceRevision)
    throw new Error(`stale source: source revision ${ctx.sourceRevision} != planned ${plannedSourceRevision}`)
  if (ctx?.sourceRevision !== undefined && ctx.expectedSourceRevision !== undefined && ctx.sourceRevision !== ctx.expectedSourceRevision)
    throw new Error(`stale source: source revision ${ctx.sourceRevision} != expected source revision ${ctx.expectedSourceRevision}`)
  if (expectedSourceRevision !== undefined && plannedSourceRevision !== undefined && expectedSourceRevision !== plannedSourceRevision)
    throw new Error(`stale source: expected source revision ${expectedSourceRevision} != planned ${plannedSourceRevision}`)
  const occupants = host.groups.flatMap((g) => { const o = slotOccupancyOf(g); return o?.slotId === plan.slotId ? [g.id] : [] })
  const fp = fingerprint(host, plan.slotId, plan.removedGroupIds.length || plan.removedPartIds.length ? [...plan.removedGroupIds, ...plan.removedPartIds] : occupants.flatMap((id) => [...subtreeIds(host, id)]))
  // Fingerprint in plan was over owned subtree ids; recompute over current occupant subtree.
  const currentOwned = occupants.flatMap((id) => [...subtreeIds(host, id)])
  const fp2 = fingerprint(host, plan.slotId, currentOwned)
  if (fp2 !== plan.fingerprint && fp !== plan.fingerprint)
    throw new Error(`stale host: slot "${plan.slotId}" structure changed since planning (fingerprint mismatch)`)
  const replanned = planComponentReplacement(host, {
    ...plan.options,
    generation: ctx?.generation ?? plan.options.generation,
    expectedGeneration: ctx?.generation ?? plan.options.expectedGeneration,
    hostRevision: ctx?.revision ?? plan.options.hostRevision,
    previewRevision: plan.options.previewRevision,
    sourceDocument: ctx?.sourceDocument !== undefined ? ctx.sourceDocument : plan.options.sourceDocument,
    sourceRevision: ctx?.sourceRevision ?? plan.options.sourceRevision,
    expectedSourceRevision: ctx?.expectedSourceRevision ?? plan.options.expectedSourceRevision,
    sourceId: plan.sourceIdentity.sourceId,
  })
  if (!replanned.ok || replanned.plan === null)
    throw new Error(`component replacement for slot "${plan.slotId}" no longer applies: ${replanned.diagnostics.map((d) => `[${d.code}] ${d.message}`).join('; ')}`)
  // Rebuild candidate from the replanned (live-source) plan so applied
  // content is exactly the rechecked live source, never the stale snapshot.
  return buildCandidate(host, replanned.plan)
}

function buildCandidate(host: ProjectDocument, plan: ComponentReplacementPlan): ProjectDocument {
  // Re-plan is pure; to materialize, run the planner again and apply its
  // wrapper transform onto a fresh remap. Implemented by delegating to the
  // same code path: plan again and stitch using planned ids/transform.
  const result = planComponentReplacement(host, plan.options)
  if (!result.ok || result.plan === null) throw new Error('component replacement became invalid during apply')
  const p = result.plan
  const owned = new Set<string>([...p.removedGroupIds, ...p.removedPartIds])
  const keptTex = new Set(p.preservedTextureIds)
  const keptMat = new Set(p.preservedMaterialIds)
  const removedTex = new Set(p.removedTextureIds); const removedMat = new Set(p.removedMaterialIds)
  void keptTex; void keptMat
  const baseGroups = host.groups.filter((g) => !owned.has(g.id))
  const baseParts = host.parts.filter((part) => !owned.has(part.id))
  const baseTextures = host.textures.filter((t) => !removedTex.has(t.id))
  const baseMaterials = (host.materials ?? []).filter((m) => !removedMat.has(m.id))
  // Re-derive fragment the same way planner did.
  const source = plan.options.sourceDocument!
  const sourceRootId = p.sourceIdentity.sourceRootId
  const sub = subtreeIds(source, sourceRootId)
  const fragGroups = source.groups.filter((g) => sub.has(g.id)).map((g) => ({ ...g, parentGroupId: g.id === sourceRootId ? null : g.parentGroupId }))
  const fragParts = source.parts.filter((part) => sub.has(part.id)).map((part) => ({ ...part, parentGroupId: part.parentGroupId === null || !sub.has(part.parentGroupId) ? null : part.parentGroupId }))
  const texIds = new Set<string>()
  for (const part of fragParts) for (const f of part.mesh.faces) if (f.textureId) texIds.add(f.textureId)
  for (const t of source.textures) if (sub.has(t.ownerPartId)) texIds.add(t.id)
  const matIds = new Set<string>()
  for (const part of fragParts) for (const f of part.mesh.faces) { const m = (f as { materialId?: string | null }).materialId; if (m) matIds.add(m) }
  const fragment: ProjectDocument = { ...source, groups: fragGroups, parts: fragParts, textures: source.textures.filter((t) => texIds.has(t.id)), materials: (source.materials ?? []).filter((m) => matIds.has(m.id)), clips: [] }
  delete (fragment as { sharedRig?: unknown }).sharedRig
  const baseDoc: ProjectDocument = { ...host, groups: baseGroups, parts: baseParts, textures: baseTextures, materials: baseMaterials }
  const remapped = remapComponentDocument(baseDoc, fragment, plan.options.prefix ?? `r5-${plan.slotId}`, p.anchorGroupId)
  const occRevision = p.sourceIdentity.sourceRevision ?? plan.options.sourceRevision ?? plan.options.expectedSourceRevision
  const occ: RigSlotOccupancy = { slotId: p.slotId, componentId: plan.options.componentId ?? fragment.id, sourceId: source.id, ...(occRevision !== undefined ? { sourceRevision: occRevision } : {}) }
  const wrapper: GroupRecord = {
    ...remapped.groups[0], ...p.wrapperTransform,
    extras: { ...(remapped.groups[0].extras ?? {}), [RIG_SLOT_OCCUPANCY_KEY]: occ as unknown as never },
  }
  const candidate: ProjectDocument = {
    ...baseDoc,
    groups: [...baseGroups, wrapper, ...remapped.groups.slice(1)],
    parts: [...baseParts, ...remapped.parts],
    textures: [...baseTextures, ...remapped.textures],
    materials: [...baseMaterials, ...remapped.materials],
  }
  const issues = validateProjectDocument(candidate)
  if (issues.length > 0) throw new Error(`component replacement candidate is invalid: ${issues.slice(0, 3).map((i) => `${i.path}: ${i.message}`).join('; ')}`)
  return candidate
}

/**
 * Session edit wrapping {@link applyComponentReplacement} (one undo step).
 * The live context is required: any pin the plan carries (host revision,
 * generation, source revision) must be supplied by the caller from the
 * current session/source, and mismatches reject atomically inside apply.
 */
export function componentReplacementEdit(
  plan: ComponentReplacementPlan,
  liveCtx: ComponentReplacementLiveContext,
): DocumentEdit {
  return (document) => {
    if (plan.hostRevision !== undefined && liveCtx.revision === undefined)
      throw new Error(`stale preview: live host revision is required to apply slot "${plan.slotId}" (planned revision ${plan.hostRevision})`)
    if (plan.generation !== undefined && liveCtx.generation === undefined)
      throw new Error(`stale generation: live generation is required to apply slot "${plan.slotId}" (planned generation ${plan.generation})`)
    const plannedSourceRevision = plan.sourceIdentity.sourceRevision ?? plan.options.expectedSourceRevision
    if (plannedSourceRevision !== undefined && liveCtx.sourceRevision === undefined && liveCtx.expectedSourceRevision === undefined)
      throw new Error(`stale source: live source revision is required to apply slot "${plan.slotId}" (planned source revision ${plannedSourceRevision})`)
    return applyComponentReplacement(document, plan, liveCtx)
  }
}

/** Cancel a plan. The host document is never touched (same reference semantics). */
export function cancelComponentReplacement(plan: ComponentReplacementPlan): ComponentReplacementPlan {
  plan.status = 'cancelled'
  return plan
}

export type { TextureRecord, MaterialRecord }
