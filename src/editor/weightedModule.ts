/**
 * M1: exchange weighted (skinned) and rigid components in a live rig.
 *
 * A `WeightedModule` is a self-contained projection of one source subtree:
 * family-space rest geometry, fresh ids for every group/part/vertex/face/
 * texture/material, cloned referenced resources (shared materials/textures
 * are copied into the module, never stripped from the donor or the host),
 * skin records rekeyed onto the fresh vertex ids with influences kept by
 * stable binding name, and explicit slot metadata. Extraction is a pure
 * projection — the donor document is never mutated.
 *
 * Installation extends the R5 transaction (`componentReplacement.ts`)
 * without changing it: the planner strips the occupant's skin records and
 * the module's skins for the rigid remap, adds `rigid` to the slot kinds
 * internally for the skin path, then re-attaches rekeyed skin records
 * (bound by binding name, so source joint/order permutations are harmless)
 * with a fresh rest snapshot taken from the installed part. The host rig
 * declaration, binding names, clips and keys are restored verbatim, so
 * undo/redo and archive reload preserve exactly the pre-swap animation
 * state. All pins (host preview revision, generation, source revision,
 * source fingerprint via R5, module fingerprint here) recheck atomically.
 */
import { cloneSharedRig, isSkeletalSharedRig, type RigSlotMountInJoint, type SharedRigSlot } from './sharedRig'
import {
  cloneJsonRecord,
  socketOf,
  validateProjectDocument,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import type { DocumentEdit } from './session'
import {
  applyComponentReplacement,
  componentSourceFingerprint,
  planComponentReplacement,
  slotOccupancyOf,
  RIG_SLOT_OCCUPANCY_KEY,
  type ComponentReplacementDiagnostic,
  type ComponentReplacementPlan,
} from './componentReplacement'
import {
  clonePartSkinRecord,
  livePartRestMatrix,
  skinFamilyRefForRig,
  validatePartSkinRecords,
  type PartSkinRecord,
  type SkinFamilyRef,
} from './partSkin'
import { skinPaletteFor } from './skinDeformation'
import { canonicalizeRigFamily, layoutDigestOf } from './sharedRigCompare'
import { analyzeWorldMatrix, createNodeWorldMatrix } from '../scene/sceneMath'
import type { MaterialRecord } from './document'

export type WeightedModuleKind = 'skin' | 'rigid'

export type WeightedModuleDiagnosticCode =
  | ComponentReplacementDiagnostic['code']
  | 'missing-binding' | 'missing-material' | 'missing-texture' | 'missing-slot'
  | 'incompatible-parent' | 'unsupported-family' | 'duplicate-hierarchy'
  | 'missing-dependency' | 'kind-mismatch' | 'invalid-module'

export interface WeightedModuleDiagnostic {
  code: WeightedModuleDiagnosticCode
  message: string
  ids: string[]
}

export interface WeightedModuleJoint {
  bindingName: string
  parentBinding: string | null
}

export interface WeightedModuleMetadata {
  componentId: string
  /** Declared compatible slot (id + anchor + kinds + mount). */
  slot: SharedRigSlot
  kind: WeightedModuleKind
  /** Family the weights were bound against; null for rigid modules. */
  family: SkinFamilyRef | null
  /** Canonical layout digest of the donor family (rigid modules included). */
  layoutDigest: string
  /** Sorted union of bindings referenced by every skin row (empty if rigid). */
  closedBindingSet: string[]
  /** Canonical (binding-sorted) donor joint hierarchy. */
  joints: WeightedModuleJoint[]
  sourceId: string
  sourceRevision?: number
  sourceRootId: string
  /** Material/texture ids inside the module document (fresh ids). */
  materialIds: string[]
  textureIds: string[]
  /** Part ids inside the module document carrying skin records (fresh ids). */
  skinPartIds: string[]
}

export interface WeightedModule {
  metadata: WeightedModuleMetadata
  /** Self-contained fragment document: subtree only, no clips, no sharedRig. */
  document: ProjectDocument
}

export interface ExtractWeightedModuleOptions {
  slotId: string
  /** Explicit slot declaration; otherwise the donor's own slot of this id. */
  slot?: SharedRigSlot
  sourceRootId?: string
  componentId?: string
  kind?: WeightedModuleKind
  prefix?: string
  sourceId?: string
  sourceRevision?: number
  expectedSourceRevision?: number
}

export interface WeightedModuleResult {
  ok: boolean
  module: WeightedModule | null
  diagnostics: WeightedModuleDiagnostic[]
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

function fnv(parts: readonly string[], byteArrays: readonly Uint8Array[] = []): string {
  let h = 5381
  const mix = (n: number) => { h = ((h << 5) + h + n) >>> 0 }
  for (const s of parts) { for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i)); mix(0x1f) }
  for (const bytes of byteArrays) {
    mix(bytes.length); let acc = 0
    for (let i = 0; i < bytes.length; i++) { acc = (acc * 31 + bytes[i]) >>> 0; if ((i & 0x3fff) === 0x3fff) { mix(acc); acc = 0 } }
  }
  return `fnv:${h.toString(16)}`
}

/** Fingerprint of a module (metadata + document content); pins live modules at apply. */
export function weightedModuleFingerprint(module: WeightedModule): string {
  const d = module.document
  const payload = JSON.stringify({
    metadata: module.metadata, id: d.id, version: d.version,
    groups: d.groups, parts: d.parts,
    textures: d.textures.map(({ pixels: _p, ...rest }) => rest),
    materials: d.materials ?? [], skins: d.skins ?? [],
  })
  return `${fnv([payload], d.textures.map((t) => t.pixels))}:${payload.length}:${componentSourceFingerprint(strippedModuleSource(module))}`
}

function claim(base: string, taken: Set<string>): string {
  if (!taken.has(base)) { taken.add(base); return base }
  let n = 2
  while (taken.has(`${base}-${n}`)) n += 1
  const id = `${base}-${n}`; taken.add(id); return id
}

/** Module document with skins removed (the R5 rigid remap input). */
export function strippedModuleSource(module: WeightedModule): ProjectDocument {
  const doc: ProjectDocument = { ...module.document }
  delete doc.skins
  return doc
}

function layoutDigestFor(doc: ProjectDocument): string {
  if (doc.sharedRig === undefined) return ''
  return doc.sharedRig.family?.layoutDigest
    ?? (() => { try { return layoutDigestOf(canonicalizeRigFamily({ rig: doc.sharedRig! })) } catch { return '' } })()
}

/**
 * Project one donor subtree into a self-contained weighted/rigid module.
 * Pure: refuses (with diagnostics, `module: null`) unsupported families,
 * stale source pins, hierarchy-carrying roots, broken skin records and
 * slots whose closed binding set escapes `allowedBindings`.
 */
export function extractWeightedModule(
  source: ProjectDocument,
  options: ExtractWeightedModuleOptions,
): WeightedModuleResult {
  const diags: WeightedModuleDiagnostic[] = []
  const err = (code: WeightedModuleDiagnosticCode, message: string, ids: string[] = []) => { diags.push({ code, message, ids }) }

  if (options.sourceId !== undefined && options.sourceId !== source.id)
    err('stale-source', `source identity "${source.id}" does not match expected source "${options.sourceId}"`, [source.id])
  if (options.sourceRevision !== undefined && options.expectedSourceRevision !== undefined
    && options.sourceRevision !== options.expectedSourceRevision)
    err('stale-source', `source revision ${options.sourceRevision} does not match expected source revision ${options.expectedSourceRevision}`)

  let sourceRoot: GroupRecord | PartRecord | undefined
  if (options.sourceRootId !== undefined)
    sourceRoot = source.groups.find((g) => g.id === options.sourceRootId) ?? source.parts.find((p) => p.id === options.sourceRootId)
  else
    sourceRoot = source.groups.find((g) => g.parentGroupId === null) ?? source.parts.find((p) => p.parentGroupId === null) ?? source.groups[0] ?? source.parts[0]
  if (sourceRoot === undefined) {
    err('missing-source-root', `source "${source.id}" has no component root${options.sourceRootId ? ` named "${options.sourceRootId}"` : ''}`)
    return { ok: false, module: null, diagnostics: diags }
  }
  const subtree = subtreeIds(source, sourceRoot.id)

  // A module never carries its donor's control hierarchy: installing it
  // under a host anchor would duplicate the rig the host already animates.
  const controlGroupIds = new Set((source.sharedRig?.controls ?? []).map((c) => c.groupId))
  const hierarchyInside = [...subtree].filter((id) => controlGroupIds.has(id))
  if (hierarchyInside.length > 0)
    err('duplicate-hierarchy', `source root "${sourceRoot.id}" subtree contains rig control(s) ${hierarchyInside.join(', ')}; a module mounts below a host anchor and must not carry a second control hierarchy — pick a non-control subtree`, hierarchyInside)

  const skinsIn = (source.skins ?? []).filter((s) => subtree.has(s.partId))
  const inferredKind: WeightedModuleKind = skinsIn.length > 0 ? 'skin' : 'rigid'
  if (options.kind !== undefined && options.kind !== inferredKind)
    err('kind-mismatch', `module kind "${options.kind}" does not match source subtree content (${skinsIn.length} skin record(s) → "${inferredKind}")`, skinsIn.map((s) => s.partId))

  let family: SkinFamilyRef | null = null
  const closed = new Set<string>()
  if (inferredKind === 'skin') {
    if (source.sharedRig === undefined || !isSkeletalSharedRig(source.sharedRig)) {
      err('unsupported-family', `skinned source "${source.id}" is not bound to a skeletal (skin-v1) family; weighted modules require a compatible skeletal family`, [source.id])
    } else {
      family = skinFamilyRefForRig(source.sharedRig)
      for (const s of skinsIn) {
        if (s.family.namespace !== family!.namespace || s.family.profile !== family!.profile
          || s.family.revision !== family!.revision
          || (s.family.layoutDigest !== '' && family!.layoutDigest !== '' && s.family.layoutDigest !== family!.layoutDigest))
          err('incompatible-family', `skin on part "${s.partId}" was bound against family "${s.family.namespace}" rev ${s.family.revision}/${s.family.profile}, not the donor's live skeletal family "${family!.namespace}" rev ${family!.revision}/${family!.profile}`)
        for (const r of s.rows) for (const i of r.influences) closed.add(i.joint)
      }
      const paletteNames = new Set((skinPaletteFor(source) ?? []).map((j) => j.bindingName))
      for (const s of skinsIn) for (const r of s.rows) for (const i of r.influences)
        if (!paletteNames.has(i.joint))
          err('missing-binding', `skin on part "${s.partId}" vertex "${r.vertexId}" references binding "${i.joint}" which is not in the donor skeletal palette`, [s.partId, i.joint])
      for (const issue of validatePartSkinRecords(source))
        if (issue.path.startsWith('skins') && skinsIn.some((s) => issue.message.includes(`"${s.partId}"`)))
          err('invalid-module', `donor skin invalid: ${issue.message}`)
    }
  }

  // Slot declaration: explicit option wins, else the donor's declared slot.
  const slot: SharedRigSlot | undefined = options.slot
    ?? (source.sharedRig?.slots ?? []).find((s) => s.id === options.slotId)
  if (slot === undefined) {
    err('missing-slot', `no slot declaration for "${options.slotId}": pass options.slot or declare the slot on the donor rig`)
  } else {
    if (slot.id !== options.slotId)
      err('incompatible-parent', `declared slot id "${slot.id}" does not match requested slot "${options.slotId}"`, [slot.id])
    if (!slot.kinds.includes(inferredKind))
      err('incompatible-role', `slot "${slot.id}" kinds [${slot.kinds.join(', ')}] do not include "${inferredKind}"`, [slot.id])
    if (slot.allowedBindings !== undefined) {
      const allowed = new Set(slot.allowedBindings)
      for (const b of closed) if (!allowed.has(b))
        err('missing-dependency', `skin binding "${b}" is outside slot "${slot.id}" allowedBindings [${slot.allowedBindings.join(', ')}]`, [b])
    }
    if (inferredKind === 'skin' && source.sharedRig !== undefined
      && !closed.has(slot.anchorBinding) && !(source.sharedRig.controls ?? []).some((c) => c.bindingName === slot.anchorBinding))
      err('missing-anchor', `slot "${slot.id}" anchor binding "${slot.anchorBinding}" is not a donor rig control`, [slot.anchorBinding])
  }

  if (diags.length > 0 || slot === undefined) return { ok: false, module: null, diagnostics: diags }

  // Bake donor ancestor chain into root local transform when nested, so
  // family-space rest (part world matrices and skin meshToRigAtBind, which
  // are donor-world) is preserved in the parentless module document.
  let bakedRoot: { position: Vec3; rotation: { x: number; y: number; z: number; w: number }; scale: Vec3; pivot: Vec3 } | null = null
  if (sourceRoot.parentGroupId !== null) {
    const analysis = analyzeWorldMatrix(createNodeWorldMatrix(sourceRoot, source))
    if (analysis.trs === null || analysis.determinant <= 0) {
      err('transform-not-representable', `source root "${sourceRoot.id}" ancestor chain is not a positive TRS (${analysis.diagnostic ?? 'mirrored basis'}); nested extraction cannot bake its rest transform`, [sourceRoot.id])
      return { ok: false, module: null, diagnostics: diags }
    }
    bakedRoot = { position: analysis.trs.position, rotation: analysis.trs.rotation, scale: analysis.trs.scale, pivot: { x: 0, y: 0, z: 0 } }
  }

  // --- Fresh-id projection (referenced resources cloned, nothing stripped).
  const componentId = options.componentId ?? source.id
  const prefix = options.prefix ?? `mod-${componentId}`
  const fragGroups = source.groups.filter((g) => subtree.has(g.id))
  const fragParts = source.parts.filter((p) => subtree.has(p.id))
  const groupIds = new Set<string>(); const partIds = new Set<string>()
  const texIdsTaken = new Set<string>(); const matIdsTaken = new Set<string>()
  const vTaken = new Set<string>(); const fTaken = new Set<string>()
  const groupMap = new Map(fragGroups.map((g) => [g.id, claim(`${prefix}-${g.id}`, groupIds)] as const))
  const partMap = new Map(fragParts.map((p) => [p.id, claim(`${prefix}-${p.id}`, partIds)] as const))

  const texRefs = new Set<string>()
  for (const p of fragParts) for (const f of p.mesh.faces) if (f.textureId) texRefs.add(f.textureId)
  for (const t of source.textures) if (subtree.has(t.ownerPartId)) texRefs.add(t.id)
  const matRefs = new Set<string>()
  for (const p of fragParts) for (const f of p.mesh.faces) {
    const m = (f as { materialId?: string | null }).materialId
    if (m) matRefs.add(m)
  }
  const srcTextures = source.textures.filter((t) => texRefs.has(t.id))
  const srcMaterials = (source.materials ?? []).filter((m) => matRefs.has(m.id))
  for (const p of fragParts) for (const f of p.mesh.faces) {
    if (f.textureId && !srcTextures.some((t) => t.id === f.textureId))
      err('missing-texture', `part "${p.id}" face "${f.id}" references texture "${f.textureId}" absent from the donor`, [p.id, f.textureId])
    const m = (f as { materialId?: string | null }).materialId
    if (m && !srcMaterials.some((x) => x.id === m))
      err('missing-material', `part "${p.id}" face "${f.id}" references material "${m}" absent from the donor`, [p.id, m])
  }
  if (diags.length > 0) return { ok: false, module: null, diagnostics: diags }

  const texMap = new Map(srcTextures.map((t) => [t.id, claim(`${prefix}-texture-${t.id}`, texIdsTaken)] as const))
  const matMap = new Map(srcMaterials.map((m) => [m.id, claim(`${prefix}-material-${m.id}`, matIdsTaken)] as const))

  const outGroups: GroupRecord[] = fragGroups.map((g) => ({
    ...g,
    ...(g.id === sourceRoot.id && bakedRoot !== null ? bakedRoot : {}),
    id: groupMap.get(g.id)!,
    parentGroupId: g.id === sourceRoot.id ? null : (groupMap.get(g.parentGroupId ?? '') ?? null),
    ...(g.extras === undefined ? {} : { extras: cloneJsonRecord(g.extras) }),
  }))
  const vertexMapByPart = new Map<string, Map<string, string>>()
  const outParts: PartRecord[] = fragParts.map((p) => {
    const newPartId = partMap.get(p.id)!
    const vmap = new Map<string, string>()
    const vertices = p.mesh.vertices.map((v, i) => {
      const id = claim(`${newPartId}-vertex-${i}`, vTaken)
      vmap.set(v.id, id)
      return { ...structuredClone(v), id }
    })
    vertexMapByPart.set(p.id, vmap)
    const faces = p.mesh.faces.map((f, i) => {
      const cloned = structuredClone(f)
      cloned.id = claim(`${newPartId}-face-${i}`, fTaken)
      cloned.vertexIds = f.vertexIds.map((vid) => vmap.get(vid) ?? vid)
      if (cloned.textureId !== null && cloned.textureId !== undefined)
        cloned.textureId = texMap.get(cloned.textureId) ?? cloned.textureId
      const m = (cloned as { materialId?: string | null }).materialId
      if (m !== undefined && m !== null) (cloned as { materialId?: string | null }).materialId = matMap.get(m) ?? null
      return cloned
    })
    return {
      ...p, ...(p.id === sourceRoot.id && bakedRoot !== null ? bakedRoot : {}), id: newPartId,
      parentGroupId: p.id === sourceRoot.id ? null : (p.parentGroupId !== null && groupMap.has(p.parentGroupId) ? groupMap.get(p.parentGroupId)! : null),
      mesh: { ...p.mesh, vertices, faces },
      ...(p.extras === undefined ? {} : { extras: cloneJsonRecord(p.extras) }),
    }
  })
  const outTextures = srcTextures.map((t) => ({
    ...structuredClone({ ...t, pixels: undefined }) as unknown as Omit<typeof t, 'pixels'>,
    id: texMap.get(t.id)!,
    ownerPartId: partMap.get(t.ownerPartId) ?? t.ownerPartId,
    pixels: new Uint8Array(t.pixels),
  }))
  const outMaterials = srcMaterials.map((m) => ({ ...structuredClone(m), id: matMap.get(m.id)! }))

  const outSkins: PartSkinRecord[] = skinsIn.map((s) => {
    const vmap = vertexMapByPart.get(s.partId)!
    return {
      partId: partMap.get(s.partId)!,
      family: { ...s.family },
      meshToRigAtBind: [...s.meshToRigAtBind],
      rows: s.rows.map((r) => ({
        vertexId: vmap.get(r.vertexId) ?? r.vertexId,
        influences: r.influences.map((i) => ({ ...i })),
      })),
      ...(s.editSpace === undefined ? {} : { editSpace: s.editSpace }),
    }
  })

  const document: ProjectDocument = {
    ...source,
    // Keep the donor identity on the module document: R5's source pin
    // compares document id against the recorded source id.
    id: source.id,
    name: source.name,
    groups: outGroups, parts: outParts,
    textures: outTextures, materials: outMaterials,
    clips: [],
    ...(outSkins.length ? { skins: outSkins } : {}),
  }
  delete document.sharedRig
  delete (document as { sharedRig?: unknown }).sharedRig
  if (outSkins.length === 0) delete document.skins

  const joints: WeightedModuleJoint[] = (source.sharedRig?.controls ?? []).map((c) => ({ bindingName: c.bindingName, parentBinding: c.parentGroupId === null ? null : (source.sharedRig!.controls.find((x) => x.groupId === c.parentGroupId)?.bindingName ?? null) }))
    .sort((a, b) => a.bindingName.localeCompare(b.bindingName))

  const metadata: WeightedModuleMetadata = {
    componentId,
    slot: { ...slot, kinds: [...slot.kinds], ...(slot.mountInJoint === undefined ? {} : { mountInJoint: structuredClone(slot.mountInJoint) }), ...(slot.allowedBindings === undefined ? {} : { allowedBindings: [...slot.allowedBindings] }) },
    kind: inferredKind,
    family,
    layoutDigest: layoutDigestFor(source),
    closedBindingSet: [...closed].sort(),
    joints,
    sourceId: source.id,
    ...(options.sourceRevision !== undefined ? { sourceRevision: options.sourceRevision } : {}),
    sourceRootId: outGroups.find((g) => g.parentGroupId === null)?.id ?? outParts[0]?.id ?? '',
    materialIds: outMaterials.map((m) => m.id),
    textureIds: outTextures.map((t) => t.id),
    skinPartIds: outSkins.map((s) => s.partId),
  }
  return { ok: true, module: { metadata, document }, diagnostics: [] }
}

/** Which of the module's closed bindings the host palette lacks (by name). */
export function missingModuleBindings(host: ProjectDocument, module: WeightedModule): string[] {
  const palette = new Set((skinPaletteFor(host) ?? []).map((j) => j.bindingName))
  const referenced = new Set(module.metadata.closedBindingSet)
  for (const s of module.document.skins ?? []) for (const r of s.rows) for (const i of r.influences) referenced.add(i.joint)
  return [...referenced].filter((b) => !palette.has(b)).sort()
}

/**
 * Pre-commit dependency preview: absent bindings/materials/textures/slots,
 * family or parent incompatibilities — computed without touching the host.
 */
export function previewWeightedModuleInstall(
  host: ProjectDocument,
  module: WeightedModule,
): WeightedModuleDiagnostic[] {
  const diags: WeightedModuleDiagnostic[] = []
  const err = (code: WeightedModuleDiagnosticCode, message: string, ids: string[] = []) => { diags.push({ code, message, ids }) }
  const meta = module.metadata
  const doc = module.document

  if (host.sharedRig === undefined) {
    err('no-shared-rig', `host project "${host.id}" has no shared rig; slot "${meta.slot.id}" cannot be resolved`)
    return diags
  }
  const slot = (host.sharedRig.slots ?? []).find((s) => s.id === meta.slot.id)
  if (slot === undefined) {
    err('missing-slot', `host declares no slot "${meta.slot.id}" (slots: ${(host.sharedRig.slots ?? []).map((s) => s.id).join(', ') || 'none'})`, [meta.slot.id])
  } else {
    if (slot.anchorBinding !== meta.slot.anchorBinding)
      err('incompatible-parent', `module slot "${meta.slot.id}" anchors to "${meta.slot.anchorBinding}" but host slot anchors to "${slot.anchorBinding}"; a ${meta.slot.anchorBinding} module cannot mount on the ${slot.anchorBinding} parent`, [slot.anchorBinding, meta.slot.anchorBinding])
    if (!slot.kinds.includes(meta.kind))
      err('incompatible-role', `host slot "${slot.id}" kinds [${slot.kinds.join(', ')}] do not include "${meta.kind}"`, [slot.id])
    if (slot.allowedBindings !== undefined) {
      const allowed = new Set(slot.allowedBindings)
      for (const b of meta.closedBindingSet) if (!allowed.has(b))
        err('missing-dependency', `binding "${b}" is outside host slot "${slot.id}" allowedBindings [${slot.allowedBindings.join(', ')}]`, [b])
    }
    const control = host.sharedRig.controls.find((c) => c.bindingName === slot.anchorBinding)
    if (control === undefined || !host.groups.some((g) => g.id === control.groupId))
      err('missing-anchor', `host slot "${slot.id}" anchor binding "${slot.anchorBinding}" has no live control group`, control ? [control.groupId] : [])
  }

  if (meta.kind === 'skin') {
    if (!isSkeletalSharedRig(host.sharedRig))
      err('unsupported-family', `host rig "${host.sharedRig.exportNamespace}" is not a skeletal (skin-v1) family; a skinned module cannot bind to it`)
    for (const b of missingModuleBindings(host, module))
      err('missing-binding', `host palette has no binding "${b}" required by module "${meta.componentId}" closed set [${meta.closedBindingSet.join(', ')}]`, [b])
    const hostFamily = skinFamilyRefForRig(host.sharedRig)
    const mf = meta.family
    if (mf !== null && hostFamily !== null) {
      if (mf.namespace !== hostFamily.namespace || mf.profile !== hostFamily.profile || mf.revision !== hostFamily.revision
        || (mf.layoutDigest !== '' && hostFamily.layoutDigest !== '' && mf.layoutDigest !== hostFamily.layoutDigest))
        err('incompatible-family', `module family "${mf.namespace}" rev ${mf.revision}/${mf.profile} (digest ${mf.layoutDigest.slice(0, 8)}…) does not match host family "${hostFamily.namespace}" rev ${hostFamily.revision}/${hostFamily.profile} (digest ${hostFamily.layoutDigest.slice(0, 8)}…)`, [mf.namespace, hostFamily.namespace])
    }
  }

  const matIds = new Set((doc.materials ?? []).map((m) => m.id))
  const texIds = new Set(doc.textures.map((t) => t.id))
  for (const p of doc.parts) for (const f of p.mesh.faces) {
    const m = (f as { materialId?: string | null }).materialId
    if (m && !matIds.has(m))
      err('missing-material', `module part "${p.id}" face "${f.id}" references material "${m}" not carried by the module`, [p.id, m])
    if (f.textureId && !texIds.has(f.textureId))
      err('missing-texture', `module part "${p.id}" face "${f.id}" references texture "${f.textureId}" not carried by the module`, [p.id, f.textureId])
  }
  for (const s of doc.skins ?? [])
    if (!doc.parts.some((p) => p.id === s.partId))
      err('invalid-module', `module skin references unknown part "${s.partId}"`, [s.partId])
  return diags
}

// ── Exchange transaction ───────────────────────────────────────────────────

export interface WeightedModuleExchangeOptions {
  slotId: string
  module: WeightedModule
  sourceRevision?: number
  expectedSourceRevision?: number
  sourceId?: string
  hostRevision?: number
  previewRevision?: number
  generation?: number
  expectedGeneration?: number
  hostSocketId?: string
  sourceSocketId?: string
  rollDegrees?: number
  offset?: Vec3
  prefix?: string
  componentId?: string
}

export interface WeightedModuleExchangePlan {
  status: 'ready' | 'cancelled'
  slotId: string
  kind: WeightedModuleKind
  anchorBinding: string
  innerPlan: ComponentReplacementPlan
  /** Module-document part id → installed host part id. */
  installedPartIdMap: Record<string, string>
  /** Installed host part ids carrying this module's skins, in module order. */
  installedSkinPartIds: string[]
  moduleFingerprint: string
  module: WeightedModule
  preview: WeightedModuleDiagnostic[]
  hostRevision?: number
  previewRevision?: number
  generation?: number
  sourceRevision?: number
}

export interface WeightedModuleExchangeResult {
  ok: boolean
  plan: WeightedModuleExchangePlan | null
  diagnostics: WeightedModuleDiagnostic[]
}

/**
 * Resolve installed skin part ids for `metadata` in `document`: occupancy
 * stamp wins, then skinned parts under the slot occupant root, then direct
 * metadata ids present as skins. Module-document fresh ids alone never match.
 */
export function resolveInstalledSkinPartIds(document: ProjectDocument, metadata: WeightedModuleMetadata): string[] {
  const skinned = new Set((document.skins ?? []).map((s) => s.partId))
  for (const g of document.groups) {
    const occ = slotOccupancyOf(g)
    if (occ?.slotId !== metadata.slot.id) continue
    if (occ.skinPartIds !== undefined && occ.skinPartIds.length > 0) return occ.skinPartIds.filter((id) => skinned.has(id))
    const sub = subtreeIds(document, g.id)
    return [...sub].filter((id) => skinned.has(id))
  }
  return metadata.skinPartIds.filter((id) => skinned.has(id))
}

export interface WeightedModuleLiveContext {
  revision?: number
  generation?: number
  module?: WeightedModule
  sourceRevision?: number
  expectedSourceRevision?: number
}

function occupantSubtreeIds(host: ProjectDocument, slotId: string): Set<string> {
  const out = new Set<string>()
  for (const g of host.groups) if (slotOccupancyOf(g)?.slotId === slotId)
    for (const id of subtreeIds(host, g.id)) out.add(id)
  return out
}

/**
 * Host view for the R5 core: occupant skins removed (they are replaced
 * wholesale), and `rigid` added to the slot kinds so the rigid remap can
 * run for a skin slot. The real host declaration is restored verbatim on
 * the installed candidate.
 */
function strippedHostForExchange(host: ProjectDocument, slotId: string, kind: WeightedModuleKind): ProjectDocument {
  const owned = occupantSubtreeIds(host, slotId)
  const doc: ProjectDocument = { ...host }
  // A texture owned by the outgoing occupant but still referenced by a kept
  // part (shared paint) survives the swap — its owner must move to a kept
  // referencing part or the candidate dangles.
  const keptParts = host.parts.filter((p) => !owned.has(p.id))
  doc.textures = host.textures.map((t) => {
    if (!owned.has(t.ownerPartId)) return t
    const referencer = keptParts.find((p) => p.mesh.faces.some((f) => f.textureId === t.id))
    return referencer === undefined ? t : { ...t, ownerPartId: referencer.id }
  })
  const keptSkins = (host.skins ?? []).filter((s) => !owned.has(s.partId)).map(clonePartSkinRecord)
  if (keptSkins.length) doc.skins = keptSkins; else delete doc.skins
  if (kind === 'skin' && host.sharedRig !== undefined) {
    const rig = cloneSharedRig(host.sharedRig)
    rig.slots = (rig.slots ?? []).map((s) => s.id === slotId && !s.kinds.includes('rigid') ? { ...s, kinds: [...s.kinds, 'rigid'] as SharedRigSlot['kinds'] } : s)
    doc.sharedRig = rig
  }
  return doc
}

export function planWeightedModuleExchange(
  host: ProjectDocument,
  options: WeightedModuleExchangeOptions,
): WeightedModuleExchangeResult {
  const diags: WeightedModuleDiagnostic[] = []
  const err = (code: WeightedModuleDiagnosticCode, message: string, ids: string[] = []) => { diags.push({ code, message, ids }) }
  const module = options.module
  const meta = module.metadata

  if (options.slotId !== meta.slot.id)
    err('incompatible-parent', `exchange slot "${options.slotId}" does not match module slot "${meta.slot.id}" (anchor "${meta.slot.anchorBinding}")`, [options.slotId, meta.slot.id])
  if (options.sourceId !== undefined && options.sourceId !== meta.sourceId)
    err('stale-source', `module source "${meta.sourceId}" does not match expected source "${options.sourceId}"`, [meta.sourceId])
  const plannedSourceRevision = options.sourceRevision ?? options.expectedSourceRevision ?? meta.sourceRevision
  if (options.sourceRevision !== undefined && options.expectedSourceRevision !== undefined
    && options.sourceRevision !== options.expectedSourceRevision)
    err('stale-source', `source revision ${options.sourceRevision} does not match expected source revision ${options.expectedSourceRevision}`)

  const preview = previewWeightedModuleInstall(host, module)
  diags.push(...preview)
  if (diags.length > 0) return { ok: false, plan: null, diagnostics: diags }

  const stripped = strippedHostForExchange(host, options.slotId, meta.kind)
  const inner = planComponentReplacement(stripped, {
    slotId: options.slotId,
    sourceDocument: strippedModuleSource(module),
    sourceKind: 'project',
    sourceRootId: meta.sourceRootId,
    ...(options.sourceSocketId !== undefined ? { sourceSocketId: options.sourceSocketId } : {}),
    ...(options.hostSocketId !== undefined ? { hostSocketId: options.hostSocketId } : {}),
    sourceId: meta.sourceId,
    ...(plannedSourceRevision !== undefined ? { sourceRevision: plannedSourceRevision } : {}),
    ...(options.hostRevision !== undefined ? { hostRevision: options.hostRevision } : {}),
    ...(options.previewRevision !== undefined ? { previewRevision: options.previewRevision } : {}),
    ...(options.generation !== undefined ? { generation: options.generation } : {}),
    ...(options.expectedGeneration !== undefined ? { expectedGeneration: options.expectedGeneration } : {}),
    ...(options.rollDegrees !== undefined ? { rollDegrees: options.rollDegrees } : {}),
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    componentId: options.componentId ?? meta.componentId,
  })
  if (!inner.ok || inner.plan === null) {
    diags.push(...inner.diagnostics)
    return { ok: false, plan: null, diagnostics: diags }
  }
  const installedPartIdMap: Record<string, string> = {}
  module.document.parts.forEach((p, i) => { const added = inner.plan!.addedPartIds[i]; if (added !== undefined) installedPartIdMap[p.id] = added })
  const installedSkinPartIds = (module.document.skins ?? []).map((s) => installedPartIdMap[s.partId]).filter((id): id is string => id !== undefined)
  const plan: WeightedModuleExchangePlan = {
    status: 'ready',
    slotId: options.slotId,
    kind: meta.kind,
    anchorBinding: meta.slot.anchorBinding,
    innerPlan: inner.plan,
    installedPartIdMap,
    installedSkinPartIds,
    moduleFingerprint: weightedModuleFingerprint(module),
    module: structuredClone({ metadata: meta, document: { ...module.document, textures: module.document.textures.map((t) => ({ ...t, pixels: new Uint8Array(t.pixels) })) } }) as WeightedModule,
    preview,
    ...(options.hostRevision !== undefined ? { hostRevision: options.hostRevision } : {}),
    ...(options.previewRevision !== undefined ? { previewRevision: options.previewRevision } : {}),
    ...(options.generation !== undefined ? { generation: options.generation } : {}),
    ...(plannedSourceRevision !== undefined ? { sourceRevision: plannedSourceRevision } : {}),
  }
  return { ok: true, plan, diagnostics: [] }
}

/** Key-order-insensitive rig equality (slot literals may order keys differently). */
function rigDeclarationsEqual(a: unknown, b: unknown): boolean {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
    return v
  }
  return JSON.stringify(sort(a)) === JSON.stringify(sort(b))
}

/** Full MaterialRecord identity minus id. Only `unlit` absent≡false is normalized; every other explicit-vs-absent/value difference stays distinct. */
export function materialRecordKey(m: MaterialRecord): string {
  const { id: _id, ...rest } = m
  const normalized = { ...rest, color: [...m.color], unlit: m.unlit ?? false }
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
    return v
  }
  return JSON.stringify(sort(normalized))
}

function materialKey(m: MaterialRecord): string { return materialRecordKey(m) }

function textureKey(t: ProjectDocument['textures'][number]): string {
  const { id: _id, ownerPartId: _owner, pixels, ...rest } = t
  let bytes = ''
  for (let i = 0; i < pixels.length; i += 1) bytes += String.fromCharCode(pixels[i]!)
  return `${JSON.stringify(rest)}#${bytes.length}#${bytes}`
}

/** Merge module-installed resources onto identical pre-existing records (shared paint stays shared). */
function mergeSharedModuleResources(candidate: ProjectDocument, plan: ComponentReplacementPlan): ProjectDocument {
  const addedMats = new Set(plan.addedMaterialIds)
  const addedTexs = new Set(plan.addedTextureIds)
  if (addedMats.size === 0 && addedTexs.size === 0) return candidate
  const matRemap = new Map<string, string>()
  const keptMats = (candidate.materials ?? []).filter((m) => !addedMats.has(m.id))
  const keptMatByKey = new Map(keptMats.map((m) => [materialKey(m), m.id] as const))
  const dropMats = new Set<string>()
  for (const m of candidate.materials ?? []) {
    if (!addedMats.has(m.id)) continue
    const existing = keptMatByKey.get(materialKey(m))
    if (existing !== undefined) { matRemap.set(m.id, existing); dropMats.add(m.id) }
    else keptMatByKey.set(materialKey(m), m.id)
  }
  const texRemap = new Map<string, string>()
  const keptTexByKey = new Map<string, string>()
  for (const t of candidate.textures) if (!addedTexs.has(t.id)) keptTexByKey.set(textureKey(t), t.id)
  const dropTexs = new Set<string>()
  for (const t of candidate.textures) {
    if (!addedTexs.has(t.id)) continue
    const existing = keptTexByKey.get(textureKey(t))
    if (existing !== undefined) { texRemap.set(t.id, existing); dropTexs.add(t.id) }
    else keptTexByKey.set(textureKey(t), t.id)
  }
  if (matRemap.size === 0 && texRemap.size === 0) return candidate
  return {
    ...candidate,
    parts: candidate.parts.map((p) => ({
      ...p,
      mesh: {
        ...p.mesh,
        faces: p.mesh.faces.map((f) => {
          const m = (f as { materialId?: string | null }).materialId
          const cloned = { ...f }
          if (m && matRemap.has(m)) (cloned as { materialId?: string | null }).materialId = matRemap.get(m)!
          if (cloned.textureId && texRemap.has(cloned.textureId)) cloned.textureId = texRemap.get(cloned.textureId)!
          return cloned
        }),
      },
    })),
    materials: (candidate.materials ?? []).filter((m) => !dropMats.has(m.id)),
    textures: candidate.textures.filter((t) => !dropTexs.has(t.id)),
  }
}

function installSkins(
  candidate: ProjectDocument,
  module: WeightedModule,
  plan: ComponentReplacementPlan,
  hostFamily: SkinFamilyRef,
): ProjectDocument {
  const moduleParts = module.document.parts
  const addedParts = plan.addedPartIds.map((id) => candidate.parts.find((p) => p.id === id))
  if (addedParts.length !== moduleParts.length || addedParts.some((p) => p === undefined))
    throw new Error(`weighted module install failed: added part count ${addedParts.length} does not match module part count ${moduleParts.length}`)
  const newSkins: PartSkinRecord[] = []
  for (const record of module.document.skins ?? []) {
    const srcIndex = moduleParts.findIndex((p) => p.id === record.partId)
    const srcPart = moduleParts[srcIndex]!
    const dstPart = addedParts[srcIndex]!
    if (srcPart.mesh.vertices.length !== dstPart.mesh.vertices.length)
      throw new Error(`weighted module install failed: part "${record.partId}" vertex count changed during remap`)
    const matrix = livePartRestMatrix(candidate, dstPart.id)
    if (matrix === null) throw new Error(`weighted module install failed: cannot snapshot rest matrix for "${dstPart.id}"`)
    const vertexBySource = new Map(srcPart.mesh.vertices.map((v, i) => [v.id, dstPart.mesh.vertices[i]!.id] as const))
    newSkins.push({
      partId: dstPart.id,
      family: { ...hostFamily },
      meshToRigAtBind: matrix,
      rows: record.rows.map((r) => {
        const vertexId = vertexBySource.get(r.vertexId)
        if (vertexId === undefined) throw new Error(`weighted module install failed: unknown source vertex "${r.vertexId}"`)
        return { vertexId, influences: r.influences.map((i) => ({ joint: i.joint, weight: i.weight })) }
      }),
      ...(record.editSpace === undefined ? {} : { editSpace: record.editSpace }),
    })
  }
  const skins = [...(candidate.skins ?? []).map(clonePartSkinRecord), ...newSkins]
  return skins.length ? { ...candidate, skins } : candidate
}

/** Apply a ready exchange plan atomically. Throws (no mutation) on any stale/incompatible pin. */
export function applyWeightedModuleExchange(
  host: ProjectDocument,
  plan: WeightedModuleExchangePlan,
  ctx?: WeightedModuleLiveContext,
): ProjectDocument {
  if (plan.status === 'cancelled') throw new Error(`weighted module exchange for slot "${plan.slotId}" was cancelled`)
  if (ctx?.revision !== undefined && plan.hostRevision !== undefined && ctx.revision !== plan.hostRevision)
    throw new Error(`stale preview: host revision ${ctx.revision} != planned revision ${plan.hostRevision} for slot "${plan.slotId}"`)
  if (ctx?.generation !== undefined && plan.generation !== undefined && ctx.generation !== plan.generation)
    throw new Error(`stale generation: ${ctx.generation} != planned generation ${plan.generation} for slot "${plan.slotId}"`)
  if (ctx?.module !== undefined && weightedModuleFingerprint(ctx.module) !== plan.moduleFingerprint)
    throw new Error(`stale source: module content changed since planning slot "${plan.slotId}" (module fingerprint mismatch)`)
  if (ctx?.sourceRevision !== undefined && plan.sourceRevision !== undefined && ctx.sourceRevision !== plan.sourceRevision)
    throw new Error(`stale source: source revision ${ctx.sourceRevision} != planned ${plan.sourceRevision}`)
  if (ctx?.expectedSourceRevision !== undefined && plan.sourceRevision !== undefined && ctx.expectedSourceRevision !== plan.sourceRevision)
    throw new Error(`stale source: expected source revision ${ctx.expectedSourceRevision} != planned ${plan.sourceRevision}`)

  const preview = previewWeightedModuleInstall(host, plan.module)
  if (preview.length > 0)
    throw new Error(`weighted module exchange for slot "${plan.slotId}" no longer applies: ${preview.map((d) => `[${d.code}] ${d.message}`).join('; ')}`)

  const stripped = strippedHostForExchange(host, plan.slotId, plan.kind)
  const raw = applyComponentReplacement(stripped, plan.innerPlan, {
    revision: ctx?.revision,
    generation: ctx?.generation,
    sourceDocument: strippedModuleSource(plan.module),
    sourceRevision: ctx?.sourceRevision ?? plan.sourceRevision,
    expectedSourceRevision: ctx?.expectedSourceRevision ?? plan.sourceRevision,
  })

  // Restore the host rig declaration verbatim (slot kinds were widened
  // only inside the R5 core) and stamp module provenance on the wrapper.
  const meta = plan.module.metadata
  let candidate: ProjectDocument = { ...raw, sharedRig: host.sharedRig === undefined ? raw.sharedRig : cloneSharedRig(host.sharedRig) }
  const occ = slotOccupancyOf(candidate.groups.find((g) => g.id === plan.innerPlan.addedRootId)!)
  candidate = {
    ...candidate,
    groups: candidate.groups.map((g) => g.id !== plan.innerPlan.addedRootId ? g : {
      ...g,
      extras: {
        ...(g.extras ?? {}),
        [RIG_SLOT_OCCUPANCY_KEY]: {
          ...(occ ?? { slotId: plan.slotId, componentId: meta.componentId, sourceId: meta.sourceId }),
          kind: meta.kind,
          moduleComponentId: meta.componentId,
          anchorBinding: meta.slot.anchorBinding,
          closedBindingSet: [...meta.closedBindingSet],
          layoutDigest: meta.layoutDigest,
          skinPartIds: (plan.installedSkinPartIds ?? (plan.module.document.skins ?? []).map((s) => plan.innerPlan.addedPartIds[plan.module.document.parts.findIndex((p) => p.id === s.partId)]).filter((id): id is string => id !== undefined) as string[]),
        } as never,
      },
    }),
  }
  candidate = mergeSharedModuleResources(candidate, plan.innerPlan)
  if (meta.kind === 'skin' && (plan.module.document.skins?.length ?? 0) > 0) {
    const hostFamily = skinFamilyRefForRig(host.sharedRig)
    if (hostFamily === null) throw new Error(`weighted module install failed: host slot "${plan.slotId}" has no skeletal family to bind against`)
    candidate = installSkins(candidate, plan.module, plan.innerPlan, hostFamily)
  }
  if (JSON.stringify(candidate.clips) !== JSON.stringify(host.clips))
    throw new Error('weighted module install failed: candidate would change host clips')
  if ((candidate.sharedRig === undefined) !== (host.sharedRig === undefined)
    || (candidate.sharedRig !== undefined && host.sharedRig !== undefined && !rigDeclarationsEqual(candidate.sharedRig, host.sharedRig)))
    throw new Error('weighted module install failed: candidate would change the host rig declaration')
  const issues = validateProjectDocument(candidate)
  if (issues.length > 0)
    throw new Error(`weighted module candidate is invalid: ${issues.slice(0, 3).map((i) => `${i.path}: ${i.message}`).join('; ')}`)
  const skinIssues = validatePartSkinRecords(candidate)
  if (skinIssues.length > 0)
    throw new Error(`weighted module candidate skin is invalid: ${skinIssues.slice(0, 3).map((i) => i.message).join('; ')}`)
  void socketOf
  return candidate
}

/** Session edit wrapping {@link applyWeightedModuleExchange} (one undo step). */
export function weightedModuleExchangeEdit(
  plan: WeightedModuleExchangePlan,
  liveCtx: WeightedModuleLiveContext,
): DocumentEdit {
  return (document) => {
    if (plan.hostRevision !== undefined && liveCtx.revision === undefined)
      throw new Error(`stale preview: live host revision is required to apply slot "${plan.slotId}" (planned revision ${plan.hostRevision})`)
    if (plan.generation !== undefined && liveCtx.generation === undefined)
      throw new Error(`stale generation: live generation is required to apply slot "${plan.slotId}" (planned generation ${plan.generation})`)
    if (plan.sourceRevision !== undefined && liveCtx.sourceRevision === undefined && liveCtx.expectedSourceRevision === undefined)
      throw new Error(`stale source: live source revision is required to apply slot "${plan.slotId}" (planned source revision ${plan.sourceRevision})`)
    return applyWeightedModuleExchange(document, plan, liveCtx)
  }
}

/** Cancel an exchange plan. The host document is never touched. */
export function cancelWeightedModuleExchange(plan: WeightedModuleExchangePlan): WeightedModuleExchangePlan {
  plan.status = 'cancelled'
  plan.innerPlan.status = 'cancelled'
  return plan
}

export type { RigSlotMountInJoint, Vec3 }
