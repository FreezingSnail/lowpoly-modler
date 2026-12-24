import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup, createPart, createProject, type ProjectDocument,
} from './document'
import { captureSharedRig, cloneSharedRig, sharedRigDefinitionsEqual, type SharedRigSlot } from './sharedRig'
import { planSkinBind, applySkinBindPlan, skinFamilyRefForRig, validatePartSkinRecords, livePartRestMatrix } from './partSkin'
import { clipPoseOverrides } from './animationPose'
import { persistedSkinBind } from './partSkin'
import { evaluateSkinVertex } from './skinDeformation'
import { worldJointMatrix } from './skeletalRig'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { EditorSession } from './session'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { validateProjectDocument } from './document'
import {
  extractWeightedModule,
  planWeightedModuleExchange,
  applyWeightedModuleExchange,
  weightedModuleExchangeEdit,
  materialRecordKey,
  previewWeightedModuleInstall,
  type WeightedModule,
} from './weightedModule'
import { slotOccupancyOf } from './componentReplacement'
import { describeSkeletalModuleExport } from '../export/skeletalModuleExport'

const QI = { x: 0, y: 0, z: 0, w: 1 }
const S45 = 0.7071067811865476
const IDENTITY_MOUNT = { position: { x: 0, y: 0, z: 0 }, rotation: QI, scale: { x: 1, y: 1, z: 1 } }

function triMesh(partId: string, matId: string | null, texId: string | null) {
  return {
    vertices: [
      { id: `${partId}-v0`, position: { x: 0, y: 0, z: 0 } },
      { id: `${partId}-v1`, position: { x: 0, y: 1, z: 0 } },
      { id: `${partId}-v2`, position: { x: 0, y: 2, z: 0 } },
    ],
    faces: [{
      id: `${partId}-f0`, vertexIds: [`${partId}-v0`, `${partId}-v1`, `${partId}-v2`],
      baseColor: [255, 255, 255, 255], textureId: texId, slot: texId ? 0 : null,
      uvs: texId ? [{ u: 0, v: 0 }, { u: 0, v: 1 }, { u: 1, v: 1 }] : null,
      ...(matId ? { materialId: matId } : {}),
    } as never],
  }
}

/** Two-arm skeletal family (`arm`, skin-v1): body → shoulder/elbow × L/R. */
function armDoc(id: string): ProjectDocument {
  const body = createGroup({ id: 'g-body', name: 'Body' })
  const shL = createGroup({ id: 'g-shoulder-l', name: 'Shoulder L', parentGroupId: 'g-body' })
  const elL = createGroup({ id: 'g-elbow-l', name: 'Elbow L', parentGroupId: 'g-shoulder-l' })
  elL.position = { x: 0, y: 1, z: 0 }; elL.pivot = { x: 0, y: 0.5, z: 0 }
  const shR = createGroup({ id: 'g-shoulder-r', name: 'Shoulder R', parentGroupId: 'g-body' })
  shR.position = { x: 2, y: 0, z: 0 }
  const elR = createGroup({ id: 'g-elbow-r', name: 'Elbow R', parentGroupId: 'g-shoulder-r' })
  elR.position = { x: 0, y: 1, z: 0 }; elR.pivot = { x: 0, y: 0.5, z: 0 }
  const doc = createProject({ id, name: id, groups: [body, shL, elL, shR, elR], parts: [] })
  const captured = captureSharedRig(doc, 'g-body', 'arm')
  const def = cloneSharedRig(captured.sharedRig!)
  const bindingByGroup = new Map(def.controls.map((c) => [c.groupId, c.bindingName] as const))
  def.profile = 'skin-v1'
  def.family = { namespace: 'arm', revision: 1, profile: 'skin-v1' }
  def.skeletal = {
    rootBinding: 'body',
    joints: def.controls.map((c) => ({
      bindingName: c.bindingName,
      parentBinding: c.parentGroupId === null ? null : bindingByGroup.get(c.parentGroupId)!,
      endLocal: { x: 0, y: 1, z: 0 },
    })),
  }
  def.family.layoutDigest = skinFamilyRefForRig(def)!.layoutDigest
  doc.sharedRig = def
  doc.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [
      { nodeId: 'g-shoulder-l', keys: [{ frame: 0, position: shL.position, rotation: QI }, { frame: 24, position: shL.position, rotation: QI }] },
      { nodeId: 'g-elbow-l', keys: [{ frame: 0, position: elL.position, rotation: QI }, { frame: 24, position: elL.position, rotation: { x: 0, y: 0, z: S45, w: S45 } }] },
      { nodeId: 'g-elbow-r', keys: [{ frame: 0, position: elR.position, rotation: QI }, { frame: 24, position: elR.position, rotation: { x: S45, y: 0, z: 0, w: S45 } }] },
    ],
  }]
  return doc
}

const sleeveSlotL: SharedRigSlot = { id: 'sleeve-l', anchorBinding: 'shoulder_l', kinds: ['skin'], required: true, mountInJoint: IDENTITY_MOUNT, allowedBindings: ['shoulder_l', 'elbow_l'] }
const sleeveSlotR: SharedRigSlot = { id: 'sleeve-r', anchorBinding: 'shoulder_r', kinds: ['skin'], required: false, mountInJoint: IDENTITY_MOUNT, allowedBindings: ['shoulder_r', 'elbow_r'] }
const toolSlot: SharedRigSlot = { id: 'tool', anchorBinding: 'elbow_l', kinds: ['rigid'], required: false, mountInJoint: IDENTITY_MOUNT }
const shellSlot: SharedRigSlot = { id: 'shell', anchorBinding: 'body', kinds: ['rigid'], required: false, mountInJoint: IDENTITY_MOUNT }

function hostDoc(): ProjectDocument {
  const doc = armDoc('host-arm')
  doc.sharedRig = { ...cloneSharedRig(doc.sharedRig!), slots: [sleeveSlotL, sleeveSlotR, toolSlot, shellSlot] }
  // Pre-installed skinned sleeve occupant (bound in-place).
  const occSleeve = createGroup({
    id: 'g-occ-sleeve', name: 'OldSleeve', parentGroupId: 'g-shoulder-l',
    extras: { rigSlotOccupancy: { slotId: 'sleeve-l', componentId: 'old-sleeve', sourceId: 'old-src' } },
  })
  const oldSleeve = createPart({ id: 'p-occ-sleeve', name: 'OldSleevePart', parentGroupId: 'g-occ-sleeve', mesh: triMesh('p-occ-sleeve', 'mat-old', null) })
  const occTool = createGroup({
    id: 'g-occ-tool', name: 'OldTool', parentGroupId: 'g-elbow-l',
    extras: { rigSlotOccupancy: { slotId: 'tool', componentId: 'old-tool', sourceId: 'old-src' } },
  })
  occTool.position = { x: 0, y: 0.5, z: 0 }
  const oldTool = createPart({ id: 'p-occ-tool', name: 'OldToolPart', parentGroupId: 'g-occ-tool', mesh: triMesh('p-occ-tool', 'mat-old', null) })
  const withParts: ProjectDocument = {
    ...doc,
    groups: [...doc.groups, occSleeve, occTool],
    parts: [oldSleeve, oldTool],
    materials: [{ id: 'mat-old', name: 'Old', color: [1, 2, 3, 255] }],
  }
  const rows = oldSleeve.mesh.vertices.map((v, i) => ({
    vertexId: v.id,
    influences: i === 0 ? [{ bindingName: 'shoulder_l', weight: 1 }] : i === 1 ? [{ bindingName: 'elbow_l', weight: 1 }] : [{ bindingName: 'shoulder_l', weight: 0.5 }, { bindingName: 'elbow_l', weight: 0.5 }],
  }))
  return applySkinBindPlan(withParts, planSkinBind(withParts, 'p-occ-sleeve', rows))
}

function sleeveDonor(side: 'l' | 'r', opts: { shuffle?: boolean; componentId?: string } = {}): { doc: ProjectDocument; module: WeightedModule } {
  const doc = armDoc(`donor-sleeve-${side}`)
  const root = createGroup({ id: 'g-sleeve-src', name: `Sleeve ${side.toUpperCase()}` })
  const part = createPart({ id: 'p-sleeve', name: 'SleevePart', parentGroupId: 'g-sleeve-src', mesh: triMesh('p-sleeve', 'mat-paint', 'tex-paint') })
  // Off-axis mid vertex: a point exactly on the elbow pivot cannot show bend motion.
  part.mesh.vertices[1].position = { x: 0.3, y: 1.2, z: 0 }
  doc.groups = [...doc.groups, root]
  doc.parts = [part]
  doc.materials = [{ id: 'mat-paint', name: 'Paint', color: [10, 20, 30, 255] }]
  doc.textures = [{ id: 'tex-paint', ownerPartId: 'p-sleeve', width: 2, height: 2, pixels: new Uint8Array(16).fill(7) }]
  doc.sharedRig = { ...cloneSharedRig(doc.sharedRig!), slots: [side === 'l' ? sleeveSlotL : sleeveSlotR] }
  if (opts.shuffle) {
    // Out-of-order source joints: elbow joint + controls listed first.
    const def = cloneSharedRig(doc.sharedRig!)
    def.skeletal = { ...def.skeletal!, joints: [...def.skeletal!.joints].reverse() }
    def.controls = [...def.controls].reverse()
    doc.sharedRig = def
    doc.clips = []
  }
  const shoulder = `shoulder_${side}`; const elbow = `elbow_${side}`
  const rows = part.mesh.vertices.map((v, i) => ({
    vertexId: v.id,
    // Tip row deliberately lists elbow before shoulder.
    influences: i === 0 ? [{ bindingName: shoulder, weight: 1 }] : i === 1 ? [{ bindingName: elbow, weight: 1 }] : [{ bindingName: elbow, weight: 0.5 }, { bindingName: shoulder, weight: 0.5 }],
  }))
  const bound = applySkinBindPlan(doc, planSkinBind(doc, 'p-sleeve', rows))
  const slot = side === 'l' ? sleeveSlotL : sleeveSlotR
  const res = extractWeightedModule(bound, {
    slotId: slot.id, slot, sourceRootId: 'g-sleeve-src',
    componentId: opts.componentId ?? `sleeve-${side}-v2`, sourceRevision: 5,
  })
  if (!res.ok || res.module === null) throw new Error(`fixture extraction failed: ${JSON.stringify(res.diagnostics)}`)
  return { doc: bound, module: res.module }
}

function rigidDonor(kind: 'tool' | 'shell'): WeightedModule {
  const doc = armDoc(`donor-${kind}`)
  const root = createGroup({ id: 'g-rigid-src', name: kind })
  const part = createPart({ id: 'p-rigid', name: 'RigidPart', parentGroupId: 'g-rigid-src', mesh: triMesh('p-rigid', kind === 'shell' ? 'mat-paint' : 'mat-tool', kind === 'shell' ? 'tex-paint' : null) })
  doc.groups = [...doc.groups, root]
  doc.parts = [part]
  doc.materials = kind === 'shell'
    ? [{ id: 'mat-paint', name: 'Paint', color: [10, 20, 30, 255] }]
    : [{ id: 'mat-tool', name: 'ToolMat', color: [9, 9, 9, 255] }]
  if (kind === 'shell') doc.textures = [{ id: 'tex-paint', ownerPartId: 'p-rigid', width: 2, height: 2, pixels: new Uint8Array(16).fill(7) }]
  doc.clips = []
  const slot = kind === 'tool' ? toolSlot : shellSlot
  const res = extractWeightedModule(doc, { slotId: slot.id, slot, sourceRootId: 'g-rigid-src', componentId: `${kind}-v1`, sourceRevision: 2 })
  if (!res.ok || res.module === null) throw new Error(`fixture extraction failed: ${JSON.stringify(res.diagnostics)}`)
  return res.module
}

const swapOpts = (module: WeightedModule, over: Record<string, unknown> = {}) => ({
  slotId: module.metadata.slot.id, module, sourceRevision: 5, expectedSourceRevision: 5,
  hostRevision: 7, previewRevision: 7, generation: 3, ...over,
})

describe('weightedModule extraction', () => {
  it('produces a self-contained module: fresh ids, rekeyed skins, slot metadata, donor untouched', () => {
    const { doc, module } = sleeveDonor('l', { shuffle: true })
    const donorBefore = JSON.stringify(doc.parts)
    expect(module.metadata.kind).toBe('skin')
    expect(module.metadata.slot.id).toBe('sleeve-l')
    expect(module.metadata.slot.anchorBinding).toBe('shoulder_l')
    expect(module.metadata.closedBindingSet).toEqual(['elbow_l', 'shoulder_l'])
    expect(module.metadata.family?.namespace).toBe('arm')
    expect(module.metadata.family?.profile).toBe('skin-v1')
    expect(module.metadata.layoutDigest).toMatch(/^[0-9a-f]{64}$/)
    // Fresh ids everywhere; skins rekeyed onto the fresh vertices.
    const part = module.document.parts[0]
    expect(part.id).not.toBe('p-sleeve')
    expect(module.document.skins?.[0].partId).toBe(part.id)
    expect(module.document.skins?.[0].rows.map((r) => r.vertexId)).toEqual(part.mesh.vertices.map((v) => v.id))
    expect(module.document.skins?.[0].rows[2].influences.map((i) => i.joint)).toEqual(['elbow_l', 'shoulder_l'])
    // Self-contained resources ride along.
    expect(module.document.materials?.map((m) => m.id)).toHaveLength(1)
    expect(module.document.textures.map((t) => t.id)).toHaveLength(1)
    expect(module.document.clips).toEqual([])
    expect(module.document.sharedRig).toBeUndefined()
    // Donor untouched by extraction; later donor mutation does not leak in.
    expect(JSON.stringify(doc.parts)).toBe(donorBefore)
    const donorMat = doc.materials![0]
    const mutated = { ...doc, materials: [{ ...donorMat, color: [99, 99, 99, 255] as const }] }
    expect(mutated.materials?.[0].color).not.toEqual(module.document.materials?.[0].color)
    // Joints canonical (binding-sorted) despite shuffled donor order.
    expect(module.metadata.joints.map((j) => j.bindingName)).toEqual(['body', 'elbow_l', 'elbow_r', 'shoulder_l', 'shoulder_r'])
  })

  it('refuses: rig-root extraction (duplicate hierarchy), rigid-profile skins, stale source, allowedBindings escape', () => {
    const { doc } = sleeveDonor('l')
    expect(extractWeightedModule(doc, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-body' }).diagnostics.map((d) => d.code)).toContain('duplicate-hierarchy')
    const rigidDoc: ProjectDocument = { ...doc, sharedRig: { ...cloneSharedRig(doc.sharedRig!), profile: 'rigid-v1', skeletal: undefined } }
    delete (rigidDoc.sharedRig as { skeletal?: unknown }).skeletal
    expect(extractWeightedModule(rigidDoc, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-sleeve-src' }).diagnostics.map((d) => d.code)).toContain('unsupported-family')
    expect(extractWeightedModule(doc, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-sleeve-src', sourceId: 'someone-else' }).diagnostics.map((d) => d.code)).toContain('stale-source')
    expect(extractWeightedModule(doc, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-sleeve-src', sourceRevision: 1, expectedSourceRevision: 2 }).diagnostics.map((d) => d.code)).toContain('stale-source')
    const narrow: SharedRigSlot = { ...sleeveSlotL, allowedBindings: ['shoulder_l'] }
    expect(extractWeightedModule(doc, { slotId: 'sleeve-l', slot: narrow, sourceRootId: 'g-sleeve-src' }).diagnostics.map((d) => d.code)).toContain('missing-dependency')
    expect(extractWeightedModule(doc, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-sleeve-src', kind: 'rigid' }).diagnostics.map((d) => d.code)).toContain('kind-mismatch')
  })

  it('preview names missing bindings/materials/textures/slots without touching the host', () => {
    const host = hostDoc()
    const before = JSON.stringify(host.clips)
    const { module } = sleeveDonor('l')
    expect(previewWeightedModuleInstall(host, module).map((d) => d.code)).toEqual([])

    const badJoint = structuredClone({ ...module, document: { ...module.document, textures: module.document.textures.map((t) => ({ ...t, pixels: new Uint8Array(t.pixels) })) } }) as WeightedModule
    badJoint.document.skins![0].rows[0].influences = [{ joint: 'wrist_l', weight: 1 }]
    expect(previewWeightedModuleInstall(host, badJoint).map((d) => d.code)).toContain('missing-binding')

    const noMat = structuredClone({ ...module, document: { ...module.document, materials: [], textures: module.document.textures.map((t) => ({ ...t, pixels: new Uint8Array(t.pixels) })) } }) as WeightedModule
    expect(previewWeightedModuleInstall(host, noMat).map((d) => d.code)).toContain('missing-material')

    const noTex = structuredClone({ ...module, document: { ...module.document, textures: [], materials: module.document.materials } }) as WeightedModule
    expect(previewWeightedModuleInstall(host, noTex).map((d) => d.code)).toContain('missing-texture')

    const noSlotHost: ProjectDocument = { ...host, sharedRig: { ...cloneSharedRig(host.sharedRig!), slots: (host.sharedRig!.slots ?? []).filter((s) => s.id !== 'sleeve-l') } }
    expect(previewWeightedModuleInstall(noSlotHost, module).map((d) => d.code)).toContain('missing-slot')
    expect(JSON.stringify(host.clips)).toBe(before)
  })
})

describe('weightedModuleExchange M1', () => {
  it('demo: swaps sleeve + rigid tool independently under one moving arm; elbow alignment kept, no duplicate hierarchy', () => {
    const host = hostDoc()
    expect(validateProjectDocument(host)).toEqual([])
    expect(validatePartSkinRecords(host)).toEqual([])
    const session = new EditorSession(host)
    const sleeve = sleeveDonor('l', { shuffle: true }).module
    const tool = rigidDonor('tool')

    // Sleeve swap (out-of-order donor joints) in one undo step.
    const sleevePlanRes = planWeightedModuleExchange(host, swapOpts(sleeve, {
      hostRevision: session.revision, previewRevision: session.revision, generation: session.generation,
    }))
    expect(sleevePlanRes.ok, JSON.stringify(sleevePlanRes.diagnostics)).toBe(true)
    const sleevePlan = sleevePlanRes.plan!
    expect(session.apply(weightedModuleExchangeEdit(sleevePlan, {
      revision: session.revision, generation: session.generation, module: sleeve, sourceRevision: 5, expectedSourceRevision: 5,
    }), 'Swap sleeve')).toBe(true)
    const afterSleeve = session.document
    // Host animation state identical: clips, rig declaration, controls.
    expect(JSON.stringify(afterSleeve.clips)).toBe(JSON.stringify(host.clips))
    expect(sharedRigDefinitionsEqual(
      { ...afterSleeve.sharedRig!, slots: afterSleeve.sharedRig!.slots?.map((s) => ({ id: s.id, anchorBinding: s.anchorBinding, kinds: s.kinds, required: s.required })) },
      { ...host.sharedRig!, slots: host.sharedRig!.slots?.map((s) => ({ id: s.id, anchorBinding: s.anchorBinding, kinds: s.kinds, required: s.required })) },
    )).toBe(true)
    expect(afterSleeve.sharedRig!.slots?.map((s) => s.kinds)).toEqual(host.sharedRig!.slots?.map((s) => s.kinds))
    expect(afterSleeve.sharedRig!.controls.map((c) => c.groupId)).toEqual(host.sharedRig!.controls.map((c) => c.groupId))
    expect(afterSleeve.skins).toHaveLength(1)
    const sleeveRec = afterSleeve.skins![0]
    expect(sleeveRec.partId).not.toBe('p-occ-sleeve')
    expect(sleeveRec.family.namespace).toBe('arm')
    // Influences remapped by binding name.
    expect(sleeveRec.rows.map((r) => r.influences.map((i) => `${i.joint}:${i.weight}`).join('+'))).toEqual([
      'shoulder_l:1', 'elbow_l:1', 'elbow_l:0.5+shoulder_l:0.5',
    ])
    // Occupancy carries module provenance; no componentRig/extra controls.
    const occGroups = afterSleeve.groups.filter((g) => slotOccupancyOf(g)?.slotId === 'sleeve-l')
    expect(occGroups).toHaveLength(1)
    expect(slotOccupancyOf(occGroups[0])?.kind).toBe('skin')
    expect(slotOccupancyOf(occGroups[0])?.moduleComponentId).toBe('sleeve-l-v2')
    expect(slotOccupancyOf(occGroups[0])?.closedBindingSet).toEqual(['elbow_l', 'shoulder_l'])
    expect(slotOccupancyOf(occGroups[0])?.anchorBinding).toBe('shoulder_l')
    expect(afterSleeve.groups.some((g) => (g.extras as Record<string, unknown> | undefined)?.componentRig !== undefined)).toBe(false)
    expect(validatePartSkinRecords(afterSleeve)).toEqual([])

    // Rigid tool swap independently (sleeve untouched).
    const toolPlanRes = planWeightedModuleExchange(afterSleeve, swapOpts(tool, {
      hostRevision: session.revision, previewRevision: session.revision, generation: session.generation, sourceRevision: 2, expectedSourceRevision: 2,
    }))
    expect(toolPlanRes.ok, JSON.stringify(toolPlanRes.diagnostics)).toBe(true)
    expect(session.apply(weightedModuleExchangeEdit(toolPlanRes.plan!, {
      revision: session.revision, generation: session.generation, module: tool, sourceRevision: 2, expectedSourceRevision: 2,
    }), 'Swap tool')).toBe(true)
    const afterTool = session.document
    expect(JSON.stringify(afterTool.clips)).toBe(JSON.stringify(host.clips))
    expect(afterTool.skins).toEqual(afterSleeve.skins)
    expect(afterTool.skins).toHaveLength(1)
    const toolPart = afterTool.parts.find((p) => p.id === toolPlanRes.plan!.innerPlan.addedPartIds[0])!
    expect(toolPart).toBeTruthy()

    // Elbow alignment at frame 24: sleeve (rigid-to-elbow vertex) and the
    // rigid tool both follow exactly the elbow joint delta.
    const bindRes = persistedSkinBind(afterTool, sleeveRec.partId)
    expect(bindRes?.ok).toBe(true)
    const bind = bindRes!.bind!
    const midVertex = sleeveRec.rows[1].vertexId
    const restOverrides = clipPoseOverrides(afterTool, afterTool.clips[0], 0)
    const bentOverrides = clipPoseOverrides(afterTool, afterTool.clips[0], 24)
    const sleeveRest = evaluateSkinVertex(bind, afterTool, midVertex, restOverrides)
    const sleeveBent = evaluateSkinVertex(bind, afterTool, midVertex, bentOverrides)
    const jRest = worldJointMatrix(afterTool, 'g-elbow-l')!
    const jBent = worldJointMatrix(afterTool, 'g-elbow-l', bentOverrides)!
    const delta = jBent.clone().multiply(jRest.clone().invert())
    const expectedSleeve = new THREE.Vector3(sleeveRest.x, sleeveRest.y, sleeveRest.z).applyMatrix4(delta)
    expect(sleeveBent.x).toBeCloseTo(expectedSleeve.x, 6)
    expect(sleeveBent.y).toBeCloseTo(expectedSleeve.y, 6)
    expect(sleeveBent.z).toBeCloseTo(expectedSleeve.z, 6)
    expect(Math.hypot(sleeveBent.x - sleeveRest.x, sleeveBent.y - sleeveRest.y)).toBeGreaterThan(0.1)
    // Tool vertex rides the same delta (it is parented under the elbow anchor).
    const toolVertex = toolPart.mesh.vertices[1]
    const toolRestW = new THREE.Vector3().setFromMatrixColumn(createNodeWorldMatrix(toolPart, afterTool), 3)
    const posedDoc: ProjectDocument = {
      ...afterTool,
      groups: afterTool.groups.map((g) => g.id === 'g-elbow-l' ? { ...g, rotation: { x: 0, y: 0, z: S45, w: S45 } } : g),
    }
    const toolBentW = new THREE.Vector3().setFromMatrixColumn(createNodeWorldMatrix(toolPart, posedDoc), 3)
    const expectedTool = toolRestW.clone().applyMatrix4(delta)
    expect(toolBentW.x).toBeCloseTo(expectedTool.x, 6)
    expect(toolBentW.y).toBeCloseTo(expectedTool.y, 6)
    expect(toolBentW.z).toBeCloseTo(expectedTool.z, 6)
    void toolVertex

    // Undo/redo restore exact snapshots; tracks unchanged throughout.
    expect(session.undo()).toBe(true); expect(session.document).toBe(afterSleeve)
    expect(session.undo()).toBe(true); expect(session.document).toBe(host)
    expect(JSON.stringify(session.document.clips)).toBe(JSON.stringify(host.clips))
    expect(session.redo()).toBe(true); expect(session.document).toBe(afterSleeve)
    expect(session.redo()).toBe(true); expect(session.document).toBe(afterTool)
  })

  it('left/right sleeves, hard shell sharing paint with the sleeve, repeated swaps', () => {
    const host = hostDoc()
    const left = sleeveDonor('l').module
    const right = sleeveDonor('r').module
    const shell = rigidDonor('shell')

    const d1 = applyWeightedModuleExchange(host, planWeightedModuleExchange(host, swapOpts(left)).plan!)
    expect(d1.skins).toHaveLength(1)
    // Right sleeve installs into its own slot independently.
    const d2 = applyWeightedModuleExchange(d1, planWeightedModuleExchange(d1, swapOpts(right)).plan!)
    expect(d2.skins).toHaveLength(2)
    const rightRec = d2.skins!.find((s) => s.rows.some((r) => r.influences.some((i) => i.joint === 'shoulder_r')))!
    expect(rightRec.rows.every((r) => r.influences.every((i) => i.joint === 'shoulder_r' || i.joint === 'elbow_r'))).toBe(true)
    expect(validatePartSkinRecords(d2)).toEqual([])
    // Hard shell (rigid) sharing the sleeve's paint/material + texture.
    const d3 = applyWeightedModuleExchange(d2, planWeightedModuleExchange(d2, swapOpts(shell)).plan!)
    expect(d3.skins).toHaveLength(2)
    const paints = (d3.materials ?? []).filter((m) => m.name === 'Paint')
    expect(paints).toHaveLength(1)
    const sleevePartL = d3.parts.find((p) => p.id === d1.skins![0].partId)!
    const shellPart = d3.parts.find((p) => p.id === planWeightedModuleExchange(d2, swapOpts(shell)).plan!.innerPlan.addedPartIds[0])!
    const matOf = (p: typeof sleevePartL) => (p.mesh.faces[0] as { materialId?: string }).materialId
    expect(matOf(sleevePartL)).toBe(paints[0].id)
    expect(matOf(shellPart)).toBe(paints[0].id)
    // mat-old survives only through the still-installed old tool (shared, never stripped).
    expect((d3.materials ?? []).map((m) => m.id)).toContain('mat-old')
    // Repeated swap of the left sleeve: still one owner, one skin record.
    const leftV3 = sleeveDonor('l', { componentId: 'sleeve-l-v3' }).module
    const d4Res = planWeightedModuleExchange(d3, swapOpts(leftV3))
    expect(d4Res.ok, JSON.stringify(d4Res.diagnostics)).toBe(true)
    const d4 = applyWeightedModuleExchange(d3, d4Res.plan!)
    expect(d4.groups.filter((g) => slotOccupancyOf(g)?.slotId === 'sleeve-l')).toHaveLength(1)
    expect(d4.skins).toHaveLength(2)
    expect(slotOccupancyOf(d4.groups.find((g) => slotOccupancyOf(g)?.slotId === 'sleeve-l')!)?.moduleComponentId).toBe('sleeve-l-v3')
    expect(JSON.stringify(d4.clips)).toBe(JSON.stringify(host.clips))
    // Shared paint texture (owned by the first sleeve) re-homed, never dangling.
    expect(validateProjectDocument(d4)).toEqual([])
  })

  it('refuses incompatible parents, stale pins and mutated sources atomically', () => {
    const host = hostDoc()
    const before = JSON.stringify(host)
    const { module: right } = sleeveDonor('r')
    const wrongSlot = planWeightedModuleExchange(host, swapOpts(right, { slotId: 'sleeve-l' }))
    expect(wrongSlot.ok).toBe(false)
    expect(wrongSlot.diagnostics.map((d) => d.code)).toContain('incompatible-parent')

    // Host slot re-anchored to a different parent than the module declares.
    const reanchoredHost: ProjectDocument = {
      ...host,
      sharedRig: {
        ...cloneSharedRig(host.sharedRig!),
        slots: (host.sharedRig!.slots ?? []).map((s) => s.id === 'sleeve-r' ? { ...s, anchorBinding: 'elbow_r' } : s),
      },
    }
    const anchored = planWeightedModuleExchange(reanchoredHost, { slotId: 'sleeve-r', module: right, hostRevision: 7, previewRevision: 7 })
    expect(anchored.ok).toBe(false)
    expect(anchored.diagnostics.map((d) => d.code)).toContain('incompatible-parent')

    const left = sleeveDonor('l').module
    const plan = planWeightedModuleExchange(host, swapOpts(left)).plan!
    expect(() => applyWeightedModuleExchange(host, plan, { revision: 99 })).toThrow(/stale preview/)
    expect(() => applyWeightedModuleExchange(host, plan, { generation: 99 })).toThrow(/stale generation/)
    expect(() => applyWeightedModuleExchange(host, plan, { sourceRevision: 6, expectedSourceRevision: 5 })).toThrow(/stale source/)
    const mutatedModule = structuredClone({ ...left, document: { ...left.document, textures: left.document.textures.map((t) => ({ ...t, pixels: new Uint8Array(t.pixels) })) } }) as WeightedModule
    mutatedModule.metadata.componentId = 'sleeve-l-mutated'
    expect(() => applyWeightedModuleExchange(host, plan, { module: mutatedModule })).toThrow(/stale source/)
    const mutatedHost: ProjectDocument = { ...host, parts: host.parts.map((p) => p.id === 'p-occ-tool' ? { ...p, position: { x: 9, y: 0, z: 0 } } : p) }
    expect(() => applyWeightedModuleExchange(mutatedHost, plan)).toThrow(/stale|no longer applies/)
    expect(JSON.stringify(host)).toBe(before)
    // Unmutated still applies.
    expect(applyWeightedModuleExchange(host, plan)).toBeTruthy()
  })

  it('archive reload preserves module ownership, slot metadata and skin records; export description plans', () => {
    const host = hostDoc()
    const left = sleeveDonor('l', { shuffle: true }).module
    const swapped = applyWeightedModuleExchange(host, planWeightedModuleExchange(host, swapOpts(left)).plan!)
    const reopened = decodeProjectArchive(encodeProjectArchive(swapped))
    expect(JSON.stringify(reopened.clips)).toBe(JSON.stringify(host.clips))
    expect(reopened.sharedRig?.slots).toEqual(host.sharedRig?.slots)
    expect(reopened.skins).toEqual(JSON.parse(JSON.stringify(swapped.skins)))
    const occ = reopened.groups.find((g) => slotOccupancyOf(g)?.slotId === 'sleeve-l')!
    expect(slotOccupancyOf(occ)?.kind).toBe('skin')
    expect(slotOccupancyOf(occ)?.closedBindingSet).toEqual(['elbow_l', 'shoulder_l'])
    expect(validatePartSkinRecords(reopened)).toEqual([])
    // Skin still binds/evaluates after reload.
    expect(persistedSkinBind(reopened, reopened.skins![0].partId)?.ok).toBe(true)

    // Real extracted metadata (module-document fresh skinPartIds): descriptor
    // must resolve installed ids via exchange plan/occupancy, not fresh ids.
    expect(left.metadata.skinPartIds).not.toContain(swapped.skins![0].partId)
    const desc = describeSkeletalModuleExport(reopened, left.metadata)
    expect(desc.profile).toBe('standalone-module-skeletal')
    expect(desc.jointOrder[0]).toBe('body')
    expect(desc.closedBindingSet).toEqual(['elbow_l', 'shoulder_l'])
    expect(desc.skinnedPartIds).toEqual([swapped.skins![0].partId])
    expect(desc.plan.parts.map((p) => p.partId)).toContain(swapped.skins![0].partId)
  })

  it('exchange plan exposes installed skin mapping aligned with applied document', () => {
    const host = hostDoc()
    const left = sleeveDonor('l').module
    const plan = planWeightedModuleExchange(host, swapOpts(left)).plan!
    expect(plan.installedSkinPartIds).toHaveLength(1)
    expect(plan.installedPartIdMap[left.metadata.skinPartIds[0]]).toBe(plan.installedSkinPartIds[0])
    const swapped = applyWeightedModuleExchange(host, plan)
    expect(plan.installedSkinPartIds).toEqual(swapped.skins!.map((s) => s.partId))
    expect(slotOccupancyOf(swapped.groups.find((g) => slotOccupancyOf(g)?.slotId === 'sleeve-l')!)?.skinPartIds).toEqual(plan.installedSkinPartIds)
    const desc = describeSkeletalModuleExport(swapped, left.metadata, plan)
    expect(desc.skinnedPartIds).toEqual(plan.installedSkinPartIds)
  })
})

describe('weightedModule material identity (full MaterialRecord)', () => {
  const base = { id: 'm1', name: 'Paint', color: [10, 20, 30, 255] as [number, number, number, number] }
  it('materialRecordKey: unlit absent≡false collapses; every other field difference is distinct', () => {
    expect(materialRecordKey(base)).toBe(materialRecordKey({ ...base, id: 'other', unlit: false }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, unlit: true }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, emissive: [1, 0, 0] }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, emissive: [0, 0, 0] }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, emissiveStrength: 1 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, emissiveStrength: 2 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, mapTint: [1, 1, 1] }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, alphaMode: 'OPAQUE' }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, alphaMode: 'BLEND', alphaCutoff: 0.5 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, alphaCutoff: 0.5 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, metallic: 0 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, roughness: 1 }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, doubleSided: false }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, name: 'Other' }))
    expect(materialRecordKey(base)).not.toBe(materialRecordKey({ ...base, color: [10, 20, 31, 255] }))
  })

  it('differing material fields survive exchange: no collapse, faces keep module material', () => {
    const variants: Array<Record<string, unknown>> = [
      { emissive: [1, 0, 0] }, { emissiveStrength: 2 }, { mapTint: [0.5, 1, 1] },
      { alphaMode: 'BLEND' }, { alphaMode: 'MASK', alphaCutoff: 0.25 }, { alphaCutoff: 0.25 },
      { metallic: 0.9 }, { roughness: 0.2 }, { doubleSided: true }, { unlit: true },
    ]
    for (const variant of variants) {
      const shell = rigidDonor('shell')
      const modMat = { ...shell.document.materials![0], ...variant } as never
      const module: WeightedModule = { ...shell, document: { ...shell.document, materials: [modMat], textures: shell.document.textures.map((t) => ({ ...t, pixels: new Uint8Array(t.pixels) })) } }
      const host: ProjectDocument = {
        ...hostDoc(),
        materials: [...hostDoc().materials!, { id: 'mat-host-paint', name: 'Paint', color: [10, 20, 30, 255] }],
      }
      const swapped = applyWeightedModuleExchange(host, planWeightedModuleExchange(host, swapOpts(module, { sourceRevision: 2, expectedSourceRevision: 2 })).plan!)
      const paints = (swapped.materials ?? []).filter((m) => m.name === 'Paint')
      expect(paints, JSON.stringify(variant)).toHaveLength(2)
      const shellPart = swapped.parts.find((p) => p.id === planWeightedModuleExchange(host, swapOpts(module, { sourceRevision: 2, expectedSourceRevision: 2 })).plan!.innerPlan.addedPartIds[0])!
      const faceMatId = (shellPart.mesh.faces[0] as { materialId?: string }).materialId
      const faceMat = swapped.materials!.find((m) => m.id === faceMatId)!
      expect(faceMat).toEqual(expect.objectContaining(variant))
      expect(faceMat.id).not.toBe('mat-host-paint')
      expect(validateProjectDocument(swapped)).toEqual([])
    }
    // Identical (incl. unlit:false host vs absent module) still collapses to shared paint.
    const shell = rigidDonor('shell')
    const host: ProjectDocument = { ...hostDoc(), materials: [...hostDoc().materials!, { id: 'mat-host-paint', name: 'Paint', color: [10, 20, 30, 255], unlit: false }] }
    const swapped = applyWeightedModuleExchange(host, planWeightedModuleExchange(host, swapOpts(shell, { sourceRevision: 2, expectedSourceRevision: 2 })).plan!)
    expect((swapped.materials ?? []).filter((m) => m.name === 'Paint')).toHaveLength(1)
  })
})

describe('weightedModule nested-root extraction', () => {
  function nestedSleeveDonor(ancestor: { position?: { x: number; y: number; z: number }; rotation?: { x: number; y: number; z: number; w: number }; scale?: { x: number; y: number; z: number }; pivot?: { x: number; y: number; z: number }; rootRotation?: { x: number; y: number; z: number; w: number } }) {
    const doc = armDoc('donor-nested-sleeve')
    const offset = createGroup({ id: 'g-offset', name: 'Offset' })
    if (ancestor.position) offset.position = ancestor.position
    if (ancestor.rotation) offset.rotation = ancestor.rotation
    if (ancestor.scale) offset.scale = ancestor.scale
    if (ancestor.pivot) offset.pivot = ancestor.pivot
    const root = createGroup({ id: 'g-sleeve-src', name: 'Sleeve L nested', parentGroupId: 'g-offset' })
    root.position = { x: 0.5, y: 0.25, z: 0 }
    if (ancestor.rootRotation) root.rotation = ancestor.rootRotation
    const part = createPart({ id: 'p-sleeve', name: 'SleevePart', parentGroupId: 'g-sleeve-src', mesh: triMesh('p-sleeve', 'mat-paint', null) })
    part.mesh.vertices[1].position = { x: 0.3, y: 1.2, z: 0 }
    doc.groups = [...doc.groups, offset, root]
    doc.parts = [part]
    doc.materials = [{ id: 'mat-paint', name: 'Paint', color: [10, 20, 30, 255] }]
    doc.sharedRig = { ...cloneSharedRig(doc.sharedRig!), slots: [sleeveSlotL] }
    const rows = part.mesh.vertices.map((v, i) => ({
      vertexId: v.id,
      influences: i === 0 ? [{ bindingName: 'shoulder_l', weight: 1 }] : i === 1 ? [{ bindingName: 'elbow_l', weight: 1 }] : [{ bindingName: 'elbow_l', weight: 0.5 }, { bindingName: 'shoulder_l', weight: 0.5 }],
    }))
    return applySkinBindPlan(doc, planSkinBind(doc, 'p-sleeve', rows))
  }

  it('bakes nonzero ancestor rest into module root; meshToRig consistent; exchange bend alignment holds', () => {
    const donor = nestedSleeveDonor({ position: { x: 2, y: 3, z: -1 }, rotation: { x: 0, y: 0, z: Math.sin(Math.PI / 12), w: Math.cos(Math.PI / 12) }, pivot: { x: 0.25, y: 0, z: 0 } })
    const donorWorld = livePartRestMatrix(donor, 'p-sleeve')!
    const res = extractWeightedModule(donor, { slotId: 'sleeve-l', slot: sleeveSlotL, sourceRootId: 'g-sleeve-src', componentId: 'nested-sleeve', sourceRevision: 5 })
    expect(res.ok, JSON.stringify(res.diagnostics)).toBe(true)
    const module = res.module!
    const modPartId = module.metadata.skinPartIds[0]
    const modWorld = livePartRestMatrix(module.document, modPartId)!
    modWorld.forEach((v, i) => expect(v, `element ${i}`).toBeCloseTo(donorWorld[i], 9))
    const rec = module.document.skins![0]
    rec.meshToRigAtBind.forEach((v, i) => expect(v).toBeCloseTo(modWorld[i], 9))

    const host = hostDoc()
    const swapped = applyWeightedModuleExchange(host, planWeightedModuleExchange(host, swapOpts(module)).plan!)
    expect(validatePartSkinRecords(swapped)).toEqual([])
    const bind = persistedSkinBind(swapped, swapped.skins![0].partId)!.bind!
    const mid = swapped.skins![0].rows[1].vertexId
    const rest = evaluateSkinVertex(bind, swapped, mid, clipPoseOverrides(swapped, swapped.clips[0], 0))
    const bent = evaluateSkinVertex(bind, swapped, mid, clipPoseOverrides(swapped, swapped.clips[0], 24))
    const jRest = worldJointMatrix(swapped, 'g-elbow-l')!
    const jBent = worldJointMatrix(swapped, 'g-elbow-l', clipPoseOverrides(swapped, swapped.clips[0], 24))!
    const expected = new THREE.Vector3(rest.x, rest.y, rest.z).applyMatrix4(jBent.clone().multiply(jRest.clone().invert()))
    expect(bent.x).toBeCloseTo(expected.x, 6); expect(bent.y).toBeCloseTo(expected.y, 6); expect(bent.z).toBeCloseTo(expected.z, 6)
    expect(Math.hypot(bent.x - rest.x, bent.y - rest.y)).toBeGreaterThan(0.1)
  })

  it('refuses unrepresentable (sheared) ancestor chain explicitly', () => {
    const donor = armDoc('donor-shear')
    const offset = createGroup({ id: 'g-offset', name: 'Offset' })
    offset.position = { x: 1, y: 0, z: 0 }; offset.scale = { x: 2, y: 1, z: 1 }
    const root = createGroup({ id: 'g-sleeve-src', name: 'Sheared', parentGroupId: 'g-offset' })
    root.position = { x: 0.5, y: 0, z: 0 }
    root.rotation = { x: 0, y: 0, z: 0.3826834323650898, w: 0.9238795325112867 }
    const part = createPart({ id: 'p-sleeve', name: 'P', parentGroupId: 'g-sleeve-src', mesh: triMesh('p-sleeve', null, null) })
    donor.groups = [...donor.groups, offset, root]
    donor.parts = [part]
    donor.clips = []
    const res = extractWeightedModule(donor, { slotId: 'shell', slot: shellSlot, sourceRootId: 'g-sleeve-src' })
    expect(res.ok).toBe(false)
    expect(res.diagnostics.map((d) => d.code)).toContain('transform-not-representable')
  })
})
