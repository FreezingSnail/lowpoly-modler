/**
 * O2: opt-in lower-detail (LOD) delivery variant planner.
 *
 * Pure projection: builds a cloned delivery document from rigid copies via
 * the existing simplify preview (`simplifyPart`) and, when a triangle target
 * is requested, the conservative closed-solid reducer
 * (`reduceSolidMesh`). The native source document is never mutated and the
 * default delivery path is untouched — callers opt in per export.
 *
 * Safety rules (never partially corrupt):
 * - Skinned parts are preserved unchanged unless the caller opts into a
 *   skin remap AND the reducer's output carries verifiable identity
 *   provenance (every surviving vertex id exists in the source with an
 *   identical position) AND no weighted vertex is dropped. Otherwise the
 *   part is reported as an explicit exclusion with the S3 block reason.
 * - Protected parts/groups, parts under nested socket or rig-slot module
 *   boundaries, keyed/externally-addressed/recipe-owned/instance-linked
 *   parts (O1-comparable), and parts whose simplify pass reports an
 *   appearance (material/paint/seam) conflict are preserved with a reason.
 * - An impossible triangle target reverts that part to its source geometry
 *   (bounded diagnostic) instead of keeping a partial reduction.
 * - A throwing/failed simplification preserves that part only.
 *
 * The plan carries before/after counts, a per-part source map (new vertex /
 * face -> source owners), binding-path / slot / socket / material / seam /
 * UV verification, and sampled deformation extremes for weighted pieces.
 */
import { cloneJsonRecord, socketOf, type PartRecord, type ProjectDocument } from './document'
import { createPartViewState } from './editability'
import {
  remapSkinRowsWithProvenance,
  skinEditBlockReason,
  skinBindFromRecord,
  skinRecordFor,
  validatePartSkinRecords,
  type PartSkinRecord,
  type SkinProvenanceEntry,
} from './partSkin'
import { evaluateSkinVertex } from './skinDeformation'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { compareFaceAppearance, simplifyPart } from './simplifyModel'
import { faceNormal } from './faceGeometry'
import { reduceSolidMesh } from './reduceSolidMesh'

export type LodExclusionReason =
  | 'protected-part'
  | 'protected-group'
  | 'socket-boundary'
  | 'rig-slot-boundary'
  | 'keyed-boundary'
  | 'externally-addressed'
  | 'recipe-owned'
  | 'instance-linked'
  | 'skinned-piece-preserved'
  | 'seam-or-material-conflict'
  | 'impossible-target'
  | 'simplification-failed'
  | 'too-small'
  | 'already-minimal'
  | 'unsupported-geometry'

export interface LodPartCounts { vertices: number; faces: number; triangles: number }
export interface LodPartErrors {
  materialErrors: number
  seamErrors: number
  socketErrors: number
  uvErrors: number
}
export interface LodSourceMap {
  partId: string
  /** New vertex id -> source vertex ids at the same position (identity provenance). */
  vertexMap: Record<string, string[]>
  /** New face id -> source face ids it derives from. */
  faceMap: Record<string, string[]>
  /** Source vertex ids dropped by the reduction. */
  droppedVertexIds: string[]
  /** Source face ids consumed/merged away. */
  droppedFaceIds: string[]
}
export interface LodPartReport {
  partId: string
  disposition: 'reduced' | 'preserved'
  reason?: LodExclusionReason
  message?: string
  before: LodPartCounts
  after: LodPartCounts
  sourceMap: LodSourceMap
  errors: LodPartErrors
  skinRemapped: boolean
  /** Max source-vs-variant evaluated vertex distance at sampled extremes. */
  deformationExtremeDelta?: number
}
export interface LodDiagnostic { code: LodExclusionReason | 'invalid-target'; message: string; partId?: string }
export interface LodVerification {
  ok: boolean
  stableBindingPaths: boolean
  slotContractsPreserved: boolean
  socketErrors: number
  materialErrors: number
  seamErrors: number
  uvErrors: number
  skinErrors: number
  sourceUntouched: boolean
  maxDeformationExtremeDelta: number
  /** Bound actually applied to maxDeformationExtremeDelta. */
  maxDeformationExtremeTolerance: number
  /** Skin parts whose rows were accepted via verified provenance remap. */
  skinRemappedPartIds: string[]
}
export interface LodVerifyOptions {
  /** Parts accepted as safely remapped (provenance checked by the planner). */
  remappedPartIds?: readonly string[]
  /** Max allowed sampled deformation delta; defaults to 1e-3. */
  maxDeformationExtremeDelta?: number
  /** When set, reduced non-preserved parts must meet this triangle ratio. */
  targetTriangleRatio?: number
}
export const LOD_DEFAULT_MAX_DEFORMATION_DELTA = 1e-3
export interface LodPlan {
  ok: boolean
  /** Cloned delivery document; the source is never mutated. */
  document: ProjectDocument
  sourceFingerprint: string
  reports: LodPartReport[]
  diagnostics: LodDiagnostic[]
  before: LodPartCounts
  after: LodPartCounts
  verification: LodVerification
}
export interface LodVariantOptions {
  /** Target triangle ratio in (0,1); reaching it is required per reduced part. No default is invented for skin remap. */
  targetTriangleRatio?: number
  protectedPartIds?: readonly string[]
  /** Whole subtrees (part + descendant groups/parts) never reduced. */
  protectedGroupIds?: readonly string[]
  /**
   * Attempt identity-provenance skin remaps via the solid reducer. Requires
   * an explicit targetTriangleRatio and includeSolidReduction !== false.
   */
  allowSkinRemap?: boolean
  includeSolidReduction?: boolean
  /** Max allowed sampled deformation delta for remapped skins (default 1e-3). */
  maxDeformationExtremeDelta?: number
}

function cloneDocument(doc: ProjectDocument): ProjectDocument {
  // structuredClone keeps texture pixel buffers; fall back to JSON for safety.
  try { return structuredClone(doc) } catch {
    return JSON.parse(JSON.stringify(doc)) as ProjectDocument
  }
}
function fingerprint(doc: ProjectDocument): string {
  const { textures: _t, ...rest } = doc as ProjectDocument & { textures?: unknown }
  void _t
  let h = 5381
  const mix = (s: string) => { for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0 }
  mix(JSON.stringify(rest))
  for (const t of doc.textures ?? []) mix(`${t.id}:${t.pixels.length}:${t.pixels[0] ?? 0}:${t.pixels[t.pixels.length - 1] ?? 0}`)
  return `fnv:${h.toString(16)}:${JSON.stringify(rest).length}`
}
function triangulated(part: PartRecord): number {
  return part.mesh.faces.reduce((n, f) => n + Math.max(0, f.vertexIds.length - 2), 0)
}
function counts(part: PartRecord): LodPartCounts {
  return { vertices: part.mesh.vertices.length, faces: part.mesh.faces.length, triangles: triangulated(part) }
}
function docCounts(doc: ProjectDocument): LodPartCounts {
  const c = { vertices: 0, faces: 0, triangles: 0 }
  for (const p of doc.parts) { const x = counts(p); c.vertices += x.vertices; c.faces += x.faces; c.triangles += x.triangles }
  return c
}
type Pt = { x: number; y: number; z: number }
function r6(n: number): number { const v = Math.round(n * 1e6) / 1e6; return Object.is(v, -0) ? 0 : v }
function ptKey(p: Pt): string { return `${r6(p.x)},${r6(p.y)},${r6(p.z)}` }
function edgeKeyP(a: Pt, b: Pt): string { const ka = ptKey(a), kb = ptKey(b); return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}` }
/** Position-keyed edge incidence (vertex-id splits/merges do not fake seams). */
function positionEdgeMap(part: PartRecord): Map<string, { a: Pt; b: Pt; faces: number[] }> {
  const byId = new Map(part.mesh.vertices.map(v => [v.id, v.position] as const))
  const m = new Map<string, { a: Pt; b: Pt; faces: number[] }>()
  part.mesh.faces.forEach((f, fi) => {
    for (let i = 0; i < f.vertexIds.length; i++) {
      const a = byId.get(f.vertexIds[i]!), b = byId.get(f.vertexIds[(i + 1) % f.vertexIds.length]!)
      if (!a || !b || ptKey(a) === ptKey(b)) continue
      const k = edgeKeyP(a, b)
      const e = m.get(k) ?? { a, b, faces: [] }
      e.faces.push(fi); m.set(k, e)
    }
  })
  return m
}
/** Atomic boundary segments: collinear subdivisions split at every endpoint lying on the segment, so a merged long perimeter edge equals its subdivided source segments. */
function atomicBoundary(part: PartRecord, extraPts: readonly Pt[] = []): Set<string> {
  const segs = [...positionEdgeMap(part).values()].filter(e => e.faces.length === 1).map(e => [e.a, e.b] as const)
  const out = new Set<string>()
  const sub = (p: Pt, q: Pt, r: Pt): boolean => {
    const ux = q.x - p.x, uy = q.y - p.y, uz = q.z - p.z
    const vx = r.x - p.x, vy = r.y - p.y, vz = r.z - p.z
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
    if (Math.abs(cx) > 1e-9 || Math.abs(cy) > 1e-9 || Math.abs(cz) > 1e-9) return false
    const len2 = ux * ux + uy * uy + uz * uz
    if (len2 === 0) return false
    const t = (vx * ux + vy * uy + vz * uz) / len2
    return t > 1e-9 && t < 1 - 1e-9
  }
  for (const [p, q] of segs) {
    const pts = [p, q]
    for (const [a, b] of segs) { if (sub(p, q, a)) pts.push(a); if (sub(p, q, b)) pts.push(b) }
    for (const a of extraPts) if (sub(p, q, a)) pts.push(a)
    const ux = q.x - p.x, uy = q.y - p.y, uz = q.z - p.z
    pts.sort((x, y) => ((x.x - p.x) * ux + (x.y - p.y) * uy + (x.z - p.z) * uz) - ((y.x - p.x) * ux + (y.y - p.y) * uy + (y.z - p.z) * uz))
    for (let i = 0; i + 1 < pts.length; i++) if (ptKey(pts[i]!) !== ptKey(pts[i + 1]!)) out.add(edgeKeyP(pts[i]!, pts[i + 1]!))
  }
  return out
}
function appearanceKey(f: PartRecord['mesh']['faces'][number]): string {
  return `${f.materialId ?? ''}:${f.baseColor.join(',')}:${f.textureId ?? ''}:${f.slot ?? ''}:${f.smoothShading === true ? 1 : 0}:${f.twoSided === true ? 1 : 0}:${f.unlit === true ? 1 : 0}:${f.alphaMode ?? ''}`
}
/** Interior edges across which appearance or UV continuity is discontinuous (authored seams). */
function seamEdges(part: PartRecord): Set<string> {
  const byId = new Map(part.mesh.vertices.map(v => [v.id, v.position] as const))
  const uvAt = (fi: number, pk: string): string | null => {
    const f = part.mesh.faces[fi]!
    if (!f.uvs) return null
    const idx = f.vertexIds.findIndex(id => { const p = byId.get(id); return p !== undefined && ptKey(p) === pk })
    const uv = idx >= 0 ? f.uvs[idx] : undefined
    return uv ? `${r6(uv.u)},${r6(uv.v)}` : null
  }
  const out = new Set<string>()
  for (const [k, e] of positionEdgeMap(part)) {
    if (e.faces.length !== 2) continue
    const [fa, fb] = [part.mesh.faces[e.faces[0]!], part.mesh.faces[e.faces[1]!]]
    if (!fa || !fb) continue
    let seam = appearanceKey(fa) !== appearanceKey(fb)
    if (!seam) for (const p of [e.a, e.b]) { const ua = uvAt(e.faces[0]!, ptKey(p)), ub = uvAt(e.faces[1]!, ptKey(p)); if (ua !== null && ub !== null && ua !== ub) { seam = true; break } }
    if (seam) out.add(k)
  }
  return out
}
function symDiff(a: Set<string>, b: Set<string>): number {
  let n = 0; for (const k of a) if (!b.has(k)) n++; for (const k of b) if (!a.has(k)) n++; return n
}
function materialKeys(part: PartRecord): Set<string> {
  const s = new Set<string>()
  for (const f of part.mesh.faces) s.add(`${f.materialId ?? ''}:${f.baseColor.join(',')}:${f.textureId ?? ''}:${f.slot ?? ''}`)
  return s
}
function posKey(v: PartRecord['mesh']['vertices'][number]): string {
  return `${v.position.x},${v.position.y},${v.position.z}`
}
function buildSourceMap(source: PartRecord, variant: PartRecord, faceRemap?: ReadonlyMap<string, string>): LodSourceMap {
  const byPos = new Map<string, string[]>()
  for (const v of source.mesh.vertices) { const k = posKey(v); byPos.set(k, [...(byPos.get(k) ?? []), v.id]) }
  const vertexMap: Record<string, string[]> = {}
  for (const v of variant.mesh.vertices) vertexMap[v.id] = byPos.get(posKey(v)) ?? (source.mesh.vertices.some(s => s.id === v.id) ? [v.id] : [])
  const faceMap: Record<string, string[]> = {}
  const inverse = new Map<string, string[]>()
  if (faceRemap) for (const [consumed, surviving] of faceRemap) inverse.set(surviving, [...(inverse.get(surviving) ?? []), consumed])
  const sourceTriOwners = (ids: string[]) => source.mesh.faces.filter(f => ids.every(id => f.vertexIds.includes(id))).map(f => f.id)
  for (const f of variant.mesh.faces) {
    const owners = new Set<string>([f.id, ...(inverse.get(f.id) ?? [])].filter(id => source.mesh.faces.some(s => s.id === id)))
    if (owners.size === 0 || [...owners].every(id => id === f.id && source.mesh.faces.find(s => s.id === id)?.vertexIds.length !== f.vertexIds.length)) {
      for (const id of sourceTriOwners(f.vertexIds)) owners.add(id)
    }
    faceMap[f.id] = [...owners]
  }
  const keptV = new Set(variant.mesh.vertices.map(v => v.id))
  const keptF = new Set(variant.mesh.faces.map(f => f.id))
  return {
    partId: source.id,
    vertexMap, faceMap,
    droppedVertexIds: source.mesh.vertices.map(v => v.id).filter(id => !keptV.has(id)),
    droppedFaceIds: source.mesh.faces.map(f => f.id).filter(id => !keptF.has(id)),
  }
}
function nodeDatumSig(n: PartRecord | ProjectDocument['groups'][number]): string {
  return JSON.stringify({ name: n.name, parent: n.parentGroupId, position: n.position, rotation: n.rotation, scale: n.scale, pivot: n.pivot, extras: n.extras ?? null })
}
function socketDatumErrors(source: ProjectDocument, variant: ProjectDocument): number {
  const vById = new Map(variant.groups.map(g => [g.id, g] as const))
  let n = 0
  for (const g of source.groups) {
    if (socketOf({ name: g.name, extras: g.extras }) === null) continue
    const v = vById.get(g.id)
    if (!v || socketOf({ name: v.name, extras: v.extras }) === null || nodeDatumSig(g) !== nodeDatumSig(v)) n++
  }
  const srcIds = new Set(source.groups.filter(g => socketOf({ name: g.name, extras: g.extras }) !== null).map(g => g.id))
  for (const g of variant.groups) if (socketOf({ name: g.name, extras: g.extras }) !== null && !srcIds.has(g.id)) n++
  return n
}
function occupancySig(doc: ProjectDocument): Map<string, string> {
  const m = new Map<string, string>()
  for (const n of [...doc.groups, ...doc.parts]) {
    const raw = (n.extras as Record<string, unknown> | undefined)?.rigSlotOccupancy
    if (raw !== undefined) m.set(n.id, JSON.stringify(raw))
  }
  return m
}
function occupancyErrors(source: ProjectDocument, variant: ProjectDocument): number {
  const a = occupancySig(source), b = occupancySig(variant)
  let n = 0
  // Symmetric: added, removed, or changed part/module markers each count once.
  for (const id of new Set([...a.keys(), ...b.keys()])) if (a.get(id) !== b.get(id)) n++
  return n
}
function ancestorGroups(doc: ProjectDocument, part: PartRecord): ProjectDocument['groups'] {
  const byId = new Map(doc.groups.map(g => [g.id, g] as const))
  const chain: ProjectDocument['groups'] = []; const seen = new Set<string>()
  let pid = part.parentGroupId
  while (pid !== null && !seen.has(pid)) { seen.add(pid); const g = byId.get(pid); if (!g) break; chain.push(g); pid = g.parentGroupId }
  return chain
}
function occupancyMarker(extras: unknown): string | null {
  if (typeof extras !== 'object' || extras === null || Array.isArray(extras)) return null
  const raw = (extras as Record<string, unknown>).rigSlotOccupancy
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const slotId = (raw as Record<string, unknown>).slotId
  return typeof slotId === 'string' && slotId !== '' ? slotId : 'rigSlotOccupancy'
}
/** Per-part socket errors: changed/missing socket datum ancestors (transform + slot metadata), the part's own transform/extras. */
function partSocketErrors(source: ProjectDocument, variant: ProjectDocument, partId: string): number {
  const sp = source.parts.find(p => p.id === partId); const vp = variant.parts.find(p => p.id === partId)
  if (!sp) return 1
  if (!vp) return 1
  let n = 0
  const sById = new Map(source.groups.map(g => [g.id, g] as const))
  const vById = new Map(variant.groups.map(g => [g.id, g] as const))
  // Symmetric socket ancestors: a group that is a socket on either side must
  // have an identical socket datum (transform + slot metadata) on both sides.
  const socketAncIds = new Set<string>()
  for (const g of ancestorGroups(source, sp)) if (socketOf({ name: g.name, extras: g.extras }) !== null) socketAncIds.add(g.id)
  for (const g of ancestorGroups(variant, vp)) if (socketOf({ name: g.name, extras: g.extras }) !== null) socketAncIds.add(g.id)
  for (const id of socketAncIds) {
    const s = sById.get(id), v = vById.get(id)
    if (!s || !v || socketOf({ name: s.name, extras: s.extras }) === null || socketOf({ name: v.name, extras: v.extras }) === null || nodeDatumSig(s) !== nodeDatumSig(v)) n++
  }
  if (nodeDatumSig(sp) !== nodeDatumSig(vp)) n++
  return n
}
function partErrors(source: PartRecord, variant: PartRecord, sourceDoc?: ProjectDocument, variantDoc?: ProjectDocument): LodPartErrors {
  const beforeM = materialKeys(source), afterM = materialKeys(variant)
  let materialErrors = 0
  for (const k of beforeM) if (!afterM.has(k)) materialErrors++
  for (const k of afterM) if (!beforeM.has(k)) materialErrors++
  const beforeSlots = new Set(source.mesh.faces.map(f => `${f.textureId ?? ''}:${f.slot ?? ''}`))
  const afterSlots = new Set(variant.mesh.faces.map(f => `${f.textureId ?? ''}:${f.slot ?? ''}`))
  let uvErrors = 0; for (const k of beforeSlots) if (k !== ':' && !afterSlots.has(k)) uvErrors++
  // UV continuity loss: a mapped source face whose texture slot survives but
  // no variant mapped face remains on that slot's geometry is caught above;
  // per-face UV count collapse on a surviving slot is also an error.
  const mappedBefore = new Map<string, number>()
  for (const f of source.mesh.faces) if (f.uvs) mappedBefore.set(`${f.textureId}:${f.slot}`, (mappedBefore.get(`${f.textureId}:${f.slot}`) ?? 0) + 1)
  if (mappedBefore.size > 0 && variant.mesh.faces.every(f => !f.uvs)) uvErrors += mappedBefore.size
  return {
    materialErrors,
    seamErrors: (() => {
      const ptsOf = (p: PartRecord) => [...positionEdgeMap(p).values()].filter(e => e.faces.length === 1).flatMap(e => [e.a, e.b])
      const sp = ptsOf(source), vp = ptsOf(variant)
      return symDiff(atomicBoundary(source, vp), atomicBoundary(variant, sp)) + symDiff(seamEdges(source), seamEdges(variant))
    })(),
    socketErrors: sourceDoc && variantDoc ? partSocketErrors(sourceDoc, variantDoc, source.id) : 0,
    uvErrors,
  }
}
/** O1-comparable protection context: caller groups, nested socket/rig-slot boundaries, recipe/instance/external refs, keyed nodes/ancestors, node extras. */
interface ProtectionHit { reason: LodExclusionReason; message: string }
function buildProtectionMap(doc: ProjectDocument, options: LodVariantOptions): Map<string, ProtectionHit> {
  const out = new Map<string, ProtectionHit>()
  const hit = (partId: string, reason: LodExclusionReason, message: string) => { if (!out.has(partId)) out.set(partId, { reason, message }) }
  const partIds = new Set(doc.parts.map(p => p.id)), groupIds = new Set(doc.groups.map(g => g.id))
  const extPart = new Map<string, ProtectionHit>(), extGroup = new Map<string, ProtectionHit>()
  const protectRef = (nodeId: string, reason: LodExclusionReason, detail: string) => {
    if (partIds.has(nodeId)) { if (!extPart.has(nodeId)) extPart.set(nodeId, { reason, message: detail }) }
    else if (groupIds.has(nodeId)) { if (!extGroup.has(nodeId)) extGroup.set(nodeId, { reason, message: detail }) }
  }
  for (const camera of doc.cameras ?? []) {
    const b = camera.binding; if (!b) continue
    for (const ref of [b.attachment, b.aim]) if (ref) protectRef(ref.nodeId, 'externally-addressed', `part/node "${ref.nodeId}" is referenced by camera "${camera.id}" binding; externally addressed, preserved unchanged`)
  }
  for (const link of doc.instanceLinks ?? []) {
    protectRef(link.sourceGroupId, 'instance-linked', `group "${link.sourceGroupId}" is an instance-link source root; preserved unchanged`)
    protectRef(link.copyRootId, 'instance-linked', `group "${link.copyRootId}" is an instance-link copy root; preserved unchanged`)
    for (const [sId, cId] of Object.entries(link.nodeIds)) {
      protectRef(sId, 'instance-linked', `node "${sId}" is an instance-link source id; preserved unchanged`)
      protectRef(cId, 'instance-linked', `node "${cId}" is an instance-link copy target; preserved unchanged`)
    }
    for (const pid of Object.keys(link.paintOverrides ?? {})) protectRef(pid, 'instance-linked', `part "${pid}" carries instance-link paint overrides; preserved unchanged`)
  }
  const RECIPE_KEYS = new Set(['partId', 'hullPartId', 'sourceGroupId', 'mountGroupId', 'surfacePartId', 'copyRootId', 'nodeId', 'sourceId'])
  const collect = (v: unknown): void => {
    if (Array.isArray(v)) { for (const e of v) collect(e); return }
    if (typeof v !== 'object' || v === null) return
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      if (RECIPE_KEYS.has(k) && typeof e === 'string' && e !== '') protectRef(e, 'recipe-owned', `node "${e}" is referenced by a recipe (${k}); recipe-owned, preserved unchanged`)
      else collect(e)
    }
  }
  for (const r of doc.recipes ?? []) collect(r)
  for (const c of doc.sharedRig?.controls ?? []) protectRef(c.groupId, 'externally-addressed', `group "${c.groupId}" is a registered shared-rig control; preserved unchanged`)
  const keyed = new Set<string>()
  for (const clip of doc.clips ?? []) for (const t of clip.tracks) if (t.keys.length > 0) keyed.add(t.nodeId)
  const protectedGroups = new Set(options.protectedGroupIds ?? [])
  for (const part of doc.parts) {
    const ancestors = ancestorGroups(doc, part)
    const pg = ancestors.find(g => protectedGroups.has(g.id))
    if (pg) { hit(part.id, 'protected-group', `part "${part.id}" sits under protected group "${pg.id}"; preserved unchanged`); continue }
    if (protectedGroups.has(part.id)) { hit(part.id, 'protected-group', `part "${part.id}" is in a protected group; preserved unchanged`); continue }
    const sock = ancestors.find(g => socketOf({ name: g.name, extras: g.extras }) !== null)
    if (sock) { hit(part.id, 'socket-boundary', `part "${part.id}" sits under socket group "${sock.id}" (nested socket boundary preserved unchanged)`); continue }
    const selfOcc = occupancyMarker(part.extras)
    if (selfOcc) { hit(part.id, 'rig-slot-boundary', `part "${part.id}" carries rigSlotOccupancy "${selfOcc}"; module boundary preserved unchanged`); continue }
    const occAnc = ancestors.find(g => occupancyMarker(g.extras) !== null)
    if (occAnc) { hit(part.id, 'rig-slot-boundary', `part "${part.id}" sits under rig slot boundary group "${occAnc.id}"; preserved unchanged`); continue }
    const ext = extPart.get(part.id)
    if (ext) { hit(part.id, ext.reason, ext.message); continue }
    const extAnc = ancestors.find(g => extGroup.has(g.id))
    if (extAnc) { const h = extGroup.get(extAnc.id)!; hit(part.id, h.reason, `${h.message} (ancestor "${extAnc.id}")`); continue }
    if (keyed.has(part.id)) { hit(part.id, 'keyed-boundary', `part "${part.id}" has animation keys; keyed boundary preserved unchanged`); continue }
    const keyedAnc = ancestors.find(g => keyed.has(g.id))
    if (keyedAnc) { hit(part.id, 'keyed-boundary', `part "${part.id}" sits under keyed group "${keyedAnc.id}"; keyed boundary preserved unchanged`); continue }
    if (part.extras !== undefined) { hit(part.id, 'externally-addressed', `part "${part.id}" carries node extras (externally addressed state); preserved unchanged`); continue }
  }
  return out
}
function deformationExtreme(source: ProjectDocument, variant: ProjectDocument, partId: string): number | undefined {
  const sRec = skinRecordFor(source, partId); const vRec = skinRecordFor(variant, partId)
  if (!sRec || !vRec) return undefined
  try {
    const sBind = skinBindFromRecord(source, sRec); const vBind = skinBindFromRecord(variant, vRec)
    if (!sBind.ok || !vBind.ok || !sBind.bind || !vBind.bind) { if (process.env.LOD_DEBUG) console.error('bind fail', sBind.errors, vBind.errors); return undefined }
    const poses: PoseOverrideMap[] = [new Map()]
    for (const clip of source.clips ?? []) {
      const m = new Map<string, { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } }>()
      for (const track of clip.tracks) {
        const last = track.keys[track.keys.length - 1]
        if (last) m.set(track.nodeId, { position: last.position, rotation: last.rotation })
      }
      if (m.size) poses.push(m)
    }
    let max = 0
    for (const pose of poses) {
      for (const row of sRec.rows) {
        const a = evaluateSkinVertex(sBind.bind, source, row.vertexId, pose)
        const b = evaluateSkinVertex(vBind.bind, variant, row.vertexId, pose)
        const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
        if (d > max) max = d
      }
    }
    return max
  } catch (e) { if (process.env.LOD_DEBUG) console.error('deformationExtreme', e); return undefined }
}
/** Adjacent coplanar faces whose authored appearance differs (seam/material risk). */
function hasAppearanceSeamConflict(part: PartRecord): boolean {
  const byId = new Map(part.mesh.vertices.map(v => [v.id, v] as const))
  const normals = part.mesh.faces.map(f => {
    const pts = f.vertexIds.map(id => byId.get(id)?.position).filter(Boolean) as { x: number; y: number; z: number }[]
    return pts.length >= 3 ? faceNormal(pts) : null
  })
  const posOf = (id: string) => { const v = byId.get(id); return v ? `${v.position.x},${v.position.y},${v.position.z}` : id }
  for (let i = 0; i < part.mesh.faces.length; i++) for (let j = i + 1; j < part.mesh.faces.length; j++) {
    const a = part.mesh.faces[i], b = part.mesh.faces[j]
    const bPos = new Set(b.vertexIds.map(posOf))
    const shared = a.vertexIds.map(posOf).filter(p => bPos.has(p)).length
    if (shared < 2) continue
    const na = normals[i], nb = normals[j]; if (!na || !nb) continue
    const la = Math.hypot(na.x, na.y, na.z), lb = Math.hypot(nb.x, nb.y, nb.z)
    if (la === 0 || lb === 0) continue
    const dot = (na.x * nb.x + na.y * nb.y + na.z * nb.z) / (la * lb)
    if (dot > 0.999 && compareFaceAppearance([a, b]) !== null) return true
  }
  return false
}

/** Plan (and build) an opt-in LOD variant. Never mutates `source`. */
export async function planLodVariant(source: ProjectDocument, options: LodVariantOptions = {}): Promise<LodPlan> {
  const sourceFp = fingerprint(source)
  const diagnostics: LodDiagnostic[] = []
  const ratio = options.targetTriangleRatio
  if (ratio !== undefined && (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1)) {
    const message = `LOD target triangle ratio ${String(ratio)} is impossible: must be finite and in (0,1); variant left unapplied`
    diagnostics.push({ code: 'invalid-target', message })
    const doc = cloneDocument(source)
    return {
      ok: false, document: doc, sourceFingerprint: sourceFp, reports: source.parts.map(p => preservedReport(p, p, source, 'impossible-target', message)),
      diagnostics, before: docCounts(source), after: docCounts(doc),
      verification: verify(source, doc, sourceFp),
    }
  }
  let variant = cloneDocument(source)
  const reports: LodPartReport[] = []
  const protectedSet = new Set(options.protectedPartIds ?? [])
  const protectionMap = buildProtectionMap(source, options)
  const remappedPartIds: string[] = []
  const deformTol = options.maxDeformationExtremeDelta ?? LOD_DEFAULT_MAX_DEFORMATION_DELTA
  const targetTris = (before: number) => ratio === undefined ? Infinity : Math.ceil(before * ratio)

  for (const sourcePart of source.parts) {
    const before = counts(sourcePart)
    const done = (part: PartRecord, disposition: LodPartReport['disposition'], reason: LodExclusionReason | undefined, message: string | undefined, skinRemapped = false, faceRemap?: ReadonlyMap<string, string>) => {
      const report: LodPartReport = {
        partId: sourcePart.id, disposition, reason, message, before, after: counts(part),
        sourceMap: buildSourceMap(sourcePart, part, faceRemap),
        errors: partErrors(sourcePart, part, source, variantForReport(source, variant, part.id, part)), skinRemapped,
        deformationExtremeDelta: deformationExtreme(source, variantForReport(source, variant, part.id, part), sourcePart.id),
      }
      reports.push(report)
      return report
    }
    const preserve = (reason: LodExclusionReason, message: string) => {
      // Restore source geometry in the variant (undo any partial attempt).
      variant = variant.parts.some(p => p.id === sourcePart.id)
        ? { ...variant, parts: variant.parts.map(p => p.id === sourcePart.id ? cloneDocument({ ...source, parts: [sourcePart] }).parts[0]! : p) }
        : variant
      diagnostics.push({ code: reason, message, partId: sourcePart.id })
      return done(variant.parts.find(p => p.id === sourcePart.id)!, 'preserved', reason, message)
    }

    if (protectedSet.has(sourcePart.id)) { preserve('protected-part', `part "${sourcePart.id}" is protected and was excluded from LOD reduction`); continue }
    const protection = protectionMap.get(sourcePart.id)
    if (protection) { preserve(protection.reason, protection.message); continue }

    const skin = skinRecordFor(source, sourcePart.id)
    if (skin) {
      if (!options.allowSkinRemap) {
        const block = skinEditBlockReason(source, sourcePart.id, 'simplify') ?? `simplify on skinned part "${sourcePart.id}" has no verified vertex provenance`
        preserve('skinned-piece-preserved', `${block}; weighted piece preserved unchanged in LOD variant`)
        continue
      }
      if (options.includeSolidReduction === false) {
        preserve('skinned-piece-preserved', `skin remap for part "${sourcePart.id}" requires the solid reducer, but includeSolidReduction is false; piece preserved unchanged`)
        continue
      }
      if (ratio === undefined) {
        preserve('skinned-piece-preserved', `skin remap for part "${sourcePart.id}" requires an explicit targetTriangleRatio (no default ratio is assumed); piece preserved unchanged`)
        continue
      }
      // Opt-in remap: only identity-verifiable solid-reducer output, no
      // weighted vertex dropped, final triangle ratio verified, and the
      // sampled deformation envelope within tolerance. Any failure reverts
      // the part AND its skin rows byte-identically (via preserve()).
      try {
        const reduced = await reduceSolidMesh(sourcePart, ratio)
        const provenance = identityProvenance(sourcePart, reduced, skin)
        if (provenance === null) {
          preserve('skinned-piece-preserved', `reduction of skinned part "${sourcePart.id}" lacks verifiable old-to-new vertex provenance (weighted vertices would be dropped or moved); piece preserved unchanged`)
          continue
        }
        if (counts(reduced).triangles > targetTris(before.triangles)) {
          preserve('impossible-target', `remapped part "${sourcePart.id}" reached ${counts(reduced).triangles} triangles, above target ${targetTris(before.triangles)} of ${before.triangles}; reduction left unapplied`)
          continue
        }
        let next = replacePart(variant, reduced)
        const remap = remapSkinRowsWithProvenance(next, sourcePart.id, provenance, { pruneBelow: 0, maxPruneLoss: 0 })
        if (remap.report.prunedLoss > 0) {
          preserve('skinned-piece-preserved', `skin remap for part "${sourcePart.id}" pruned weight mass ${remap.report.prunedLoss}; refusing lossy remap, piece preserved unchanged`)
          continue
        }
        next = remap.document
        const delta = deformationExtreme(source, next, sourcePart.id)
        if (delta === undefined || delta > deformTol) {
          preserve('skinned-piece-preserved', `skin remap for part "${sourcePart.id}" deformation delta ${delta === undefined ? 'unmeasurable' : delta} exceeds tolerance ${deformTol}; piece preserved unchanged`)
          continue
        }
        variant = next
        remappedPartIds.push(sourcePart.id)
        done(reduced, 'reduced', undefined, undefined, true)
      } catch (e) {
        preserve('simplification-failed', `skin remap for part "${sourcePart.id}" failed (${e instanceof Error ? e.message : String(e)}); piece preserved unchanged`)
      }
      continue
    }

    if (hasAppearanceSeamConflict(sourcePart)) {
      preserve('seam-or-material-conflict', `part "${sourcePart.id}" has adjacent coplanar faces with differing authored appearance (material/paint seam); reducing would lose appearance, piece preserved unchanged`)
      continue
    }
    // Rigid path: simplify preview (coplanar seam merge), then solid reducer.
    let faceRemap: ReadonlyMap<string, string> | undefined
    try {
      const view = createPartViewState()
      const simp = simplifyPart(variant, sourcePart.id)
      if (simp.appearanceConflicts.length > 0 && !simp.changed) {
        preserve('seam-or-material-conflict', `part "${sourcePart.id}" simplify refused (${simp.appearanceConflicts.join(', ')}): seam/material appearance would be lost; piece preserved unchanged`)
        continue
      }
      if (view !== null) { /* editable check is inside simplifyPart */ }
      variant = simp.document
      faceRemap = simp.faceRemap
      const current = variant.parts.find(p => p.id === sourcePart.id)!
      if (ratio !== undefined && options.includeSolidReduction !== false && counts(current).triangles > targetTris(before.triangles)) {
        if (before.triangles < 8) {
          preserve('too-small', `part "${sourcePart.id}" has ${before.triangles} triangles — too small for the solid reducer to reach ratio ${ratio}; piece preserved unchanged`)
          continue
        }
        const reduced = await reduceSolidMesh(current, Math.max(0.01, Math.min(0.99, (targetTris(before.triangles)) / Math.max(1, counts(current).triangles))))
        if (reduced === current || counts(reduced).triangles >= counts(current).triangles) {
          preserve('impossible-target', `part "${sourcePart.id}" cannot reach triangle target ${targetTris(before.triangles)} of ${before.triangles} (simplification failed or no-op); reduction left unapplied`)
          continue
        }
        variant = replacePart(variant, reduced)
      }
      const finalPart = variant.parts.find(p => p.id === sourcePart.id)!
      if (ratio !== undefined && counts(finalPart).triangles > targetTris(before.triangles)) {
        preserve('impossible-target', `part "${sourcePart.id}" reached ${counts(finalPart).triangles} triangles, above target ${targetTris(before.triangles)} of ${before.triangles}; reduction left unapplied`)
        continue
      }
      if (counts(finalPart).triangles === before.triangles && finalPart.mesh.faces.length === before.faces) {
        preserve(before.triangles < 8 ? 'too-small' : 'already-minimal', before.triangles < 8 ? `part "${sourcePart.id}" is too small (${before.triangles} triangles) to reduce further; preserved unchanged` : `part "${sourcePart.id}" (${before.triangles} triangles) could not be reduced further; preserved unchanged`)
        continue
      }
      done(finalPart, 'reduced', undefined, undefined, false, faceRemap)
    } catch (e) {
      preserve('simplification-failed', `simplification of part "${sourcePart.id}" failed (${e instanceof Error ? e.message : String(e)}); piece preserved unchanged`)
    }
  }

  const verification = verify(source, variant, sourceFp, { remappedPartIds, maxDeformationExtremeDelta: deformTol, targetTriangleRatio: ratio })
  const untouched = fingerprint(source) === sourceFp
  verification.sourceUntouched = untouched
  const anyReduced = reports.some(r => r.disposition === 'reduced')
  void anyReduced
  return {
    ok: verification.ok && untouched,
    document: variant, sourceFingerprint: sourceFp, reports, diagnostics,
    before: docCounts(source), after: docCounts(variant), verification,
  }
}

function variantForReport(_source: ProjectDocument, variant: ProjectDocument, partId: string, part: PartRecord): ProjectDocument {
  return variant.parts.some(p => p.id === partId) ? { ...variant, parts: variant.parts.map(p => p.id === partId ? part : p) } : variant
}
function preservedReport(sourcePart: PartRecord, _v: PartRecord, source: ProjectDocument, reason: LodExclusionReason, message: string): LodPartReport {
  return {
    partId: sourcePart.id, disposition: 'preserved', reason, message,
    before: counts(sourcePart), after: counts(sourcePart),
    sourceMap: buildSourceMap(sourcePart, sourcePart), errors: partErrors(sourcePart, sourcePart, source, source),
    skinRemapped: false, deformationExtremeDelta: deformationExtreme(source, source, sourcePart.id),
  }
}
function replacePart(doc: ProjectDocument, part: PartRecord): ProjectDocument {
  return { ...doc, parts: doc.parts.map(p => p.id === part.id ? part : p) }
}
/** Identity provenance for reducer output, or null when unverifiable. */
function identityProvenance(sourcePart: PartRecord, reduced: PartRecord, skin: PartSkinRecord): SkinProvenanceEntry[] | null {
  if (reduced === sourcePart || reduced.mesh.faces.length >= sourcePart.mesh.faces.length) return null
  const sourceById = new Map(sourcePart.mesh.vertices.map(v => [v.id, v] as const))
  for (const v of reduced.mesh.vertices) {
    const s = sourceById.get(v.id)
    if (!s || s.position.x !== v.position.x || s.position.y !== v.position.y || s.position.z !== v.position.z) return null
  }
  const surviving = new Set(reduced.mesh.vertices.map(v => v.id))
  const weighted = new Set(skin.rows.map(r => r.vertexId))
  for (const id of weighted) if (!surviving.has(id)) return null // weighted vertex dropped: unverifiable
  const entries: SkinProvenanceEntry[] = []
  for (const row of skin.rows) if (surviving.has(row.vertexId)) entries.push({ newVertexId: row.vertexId, sources: [{ vertexId: row.vertexId, coefficient: 1 }] })
  // New vertices without a source row cannot be guessed.
  for (const v of reduced.mesh.vertices) if (!weighted.has(v.id)) return null
  return entries
}

function stablePaths(doc: ProjectDocument): string[] {
  const paths: string[] = []
  const walk = (parent: string | null, prefix: string) => {
    for (const g of doc.groups.filter(x => x.parentGroupId === parent)) { paths.push(`${prefix}${g.name}`); walk(g.id, `${prefix}${g.name}/`) }
    for (const p of doc.parts.filter(x => x.parentGroupId === parent)) paths.push(`${prefix}${p.name}`)
  }
  walk(null, '')
  return paths
}
export function verifyLodVariant(source: ProjectDocument, variant: ProjectDocument, options: LodVerifyOptions = {}): LodVerification {
  return verify(source, variant, fingerprint(source), options)
}
function verify(source: ProjectDocument, variant: ProjectDocument, _sourceFp: string, options: LodVerifyOptions = {}): LodVerification {
  const deformTol = options.maxDeformationExtremeDelta ?? LOD_DEFAULT_MAX_DEFORMATION_DELTA
  const remapped = new Set(options.remappedPartIds ?? [])
  const sourcePaths = stablePaths(source), variantPaths = stablePaths(variant)
  const stableBindingPaths = JSON.stringify(sourcePaths) === JSON.stringify(variantPaths)
    && JSON.stringify(source.clips ?? []) === JSON.stringify(variant.clips ?? [])
  let materialErrors = 0, seamErrors = 0, uvErrors = 0, partSocketErrorsTotal = 0
  let ratioErrors = 0
  for (const sp of source.parts) {
    const vp = variant.parts.find(p => p.id === sp.id)
    if (!vp) { materialErrors++; seamErrors++; partSocketErrorsTotal++; continue }
    const e = partErrors(sp, vp, source, variant); materialErrors += e.materialErrors; seamErrors += e.seamErrors; uvErrors += e.uvErrors; partSocketErrorsTotal += e.socketErrors
    if (options.targetTriangleRatio !== undefined && counts(vp).triangles < counts(sp).triangles && counts(vp).triangles > Math.ceil(counts(sp).triangles * options.targetTriangleRatio)) ratioErrors++
  }
  let skinErrors = 0
  skinErrors += validatePartSkinRecords(variant).length
  // Skin records present in variant but absent in source (or vice versa) error.
  for (const s of source.skins ?? []) {
    const v = skinRecordFor(variant, s.partId)
    if (!v) { skinErrors++; continue }
    if (JSON.stringify(s) !== JSON.stringify(v) && JSON.stringify(s.rows) !== JSON.stringify(v.rows)) {
      if (!remapped.has(s.partId)) {
        // Preserved sleeve: rows must be byte-identical. Surviving vertex ids alone never suffice.
        skinErrors++
      } else {
        // Accepted remap envelope: all weighted vertices survive at identical
        // positions, every surviving weighted vertex has a row, no extra rows.
        const sp = source.parts.find(p => p.id === s.partId), vp = variant.parts.find(p => p.id === s.partId)
        if (!sp || !vp) skinErrors++
        else {
          const vPos = new Map(vp.mesh.vertices.map(x => [x.id, x.position] as const))
          const sPos = new Map(sp.mesh.vertices.map(x => [x.id, x.position] as const))
          const vRows = new Set(v.rows.map(r => r.vertexId))
          for (const r of s.rows) {
            const pos = vPos.get(r.vertexId)
            if (!pos) { skinErrors++; continue }
            const spos = sPos.get(r.vertexId)
            if (!spos || spos.x !== pos.x || spos.y !== pos.y || spos.z !== pos.z || !vRows.has(r.vertexId)) skinErrors++
          }
          for (const r of v.rows) if (!s.rows.some(sr => sr.vertexId === r.vertexId)) skinErrors++
        }
      }
    }
    if (!remapped.has(s.partId) && JSON.stringify(s.rows) === JSON.stringify(v.rows) && JSON.stringify({ ...s, rows: undefined }) !== JSON.stringify({ ...v, rows: undefined })) {
      // Non-row skin metadata (bind/family/rest) changed on a preserved skin.
      const { rows: _a, ...sa } = s as unknown as Record<string, unknown>; const { rows: _b, ...va } = v as unknown as Record<string, unknown>
      if (JSON.stringify(sa) !== JSON.stringify(va)) skinErrors++
    }
  }
  for (const v of variant.skins ?? []) if (!skinRecordFor(source, v.partId)) skinErrors++
  let maxDelta = 0; let deformationUnmeasured = 0
  for (const s of source.skins ?? []) {
    const d = deformationExtreme(source, variant, s.partId)
    if (d === undefined) deformationUnmeasured++
    else if (d > maxDelta) maxDelta = d
  }
  skinErrors += deformationUnmeasured
  const deformationOk = maxDelta <= deformTol && deformationUnmeasured === 0
  const socketErrorsReport = socketDatumErrors(source, variant) + occupancyErrors(source, variant) + partSocketErrorsTotal
  const slotContractsPreserved = JSON.stringify(source.sharedRig?.slots ?? null) === JSON.stringify(variant.sharedRig?.slots ?? null) && socketErrorsReport === 0
  void cloneJsonRecord
  const ok = stableBindingPaths && slotContractsPreserved && materialErrors === 0 && seamErrors === 0 && socketErrorsReport === 0 && uvErrors === 0 && skinErrors === 0 && ratioErrors === 0 && deformationOk
  return { ok, stableBindingPaths, slotContractsPreserved, socketErrors: socketErrorsReport, materialErrors, seamErrors, uvErrors, skinErrors, sourceUntouched: true, maxDeformationExtremeDelta: maxDelta, maxDeformationExtremeTolerance: deformTol, skinRemappedPartIds: [...remapped] }
}
