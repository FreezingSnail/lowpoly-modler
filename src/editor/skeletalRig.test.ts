import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { EditorSession } from './session'
import {
  captureSharedRig,
  cloneSharedRig,
  evaluateSharedRigCompatibility,
  sharedRigDefinitionsEqual,
  validateSharedRigDefinition,
} from './sharedRig'
import {
  applySkeletalConversion,
  compareJointFramesAcrossProfiles,
  evaluateJointFrames,
  planSkeletalConversion,
  skeletalConversionEdit,
  skeletalExportBlockReason,
  skeletalExportProfileInfo,
} from './skeletalRig'
import { serializeProjectManifest, validateProjectManifest } from '../storage/projectManifest'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { buildRigDisplay } from '../viewport/rigDisplayModel'
import { RigOverlay } from '../viewport/rigOverlay'
import { pickRigTarget } from '../viewport/rigPicking'
import { buildRigTreeView, createRigTreeState } from '../ui/rigTreeModel'

const S45 = 0.7071067811865476

function part(id: string, parentGroupId: string, position = { x: 0, y: 0, z: 0 }) {
  const p = createPart({
    id, name: id, parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [{
        id: `${id}-f0`, vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
        baseColor: [200, 180, 160, 255], textureId: null, slot: null, uvs: null,
      }],
    },
  })
  p.position = position
  return p
}

/** Pivoted two-link arm: shoulder at origin, elbow 1m up with nonzero pivot. */
function armDocument(): ProjectDocument {
  const shoulder = createGroup({ id: 'g-shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'g-elbow', name: 'Elbow', parentGroupId: 'g-shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  elbow.pivot = { x: 0, y: 0.5, z: 0 }
  const doc = createProject({
    id: 'project-arm', name: 'Arm',
    groups: [shoulder, elbow],
    parts: [
      part('part-upper', 'g-shoulder', { x: 0, y: 0.5, z: 0 }),
      part('part-fore', 'g-elbow', { x: 0, y: 1, z: 0 }),
    ],
  })
  doc.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [{
      nodeId: 'g-elbow',
      keys: [
        { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 12, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } },
        { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      ],
    }],
  }]
  doc.sharedRig = captureSharedRig(doc, 'g-shoulder', 'arm').sharedRig
  return doc
}

function skeletalArm(): ProjectDocument {
  const doc = armDocument()
  const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
  expect(plan.ok).toBe(true)
  return applySkeletalConversion(doc, plan)
}

describe('skeletal conversion planner (S1)', () => {
  it('converts pivoted two-link arm: mapping, parents, end guides, validation', () => {
    const doc = armDocument()
    const before = JSON.stringify(doc)
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    expect(JSON.stringify(doc)).toBe(before) // dry run: no mutation
    expect(plan.ok).toBe(true)
    expect(plan.definition?.profile).toBe('skin-v1')
    expect(plan.definition?.skeletal?.rootBinding).toBe('shoulder')
    expect(plan.mapping).toEqual([
      { groupId: 'g-shoulder', bindingName: 'shoulder', parentGroupId: null, parentBinding: null, displayName: 'Shoulder' },
      { groupId: 'g-elbow', bindingName: 'elbow', parentGroupId: 'g-shoulder', parentBinding: 'shoulder', displayName: 'Elbow' },
    ])
    const joints = plan.definition!.skeletal!.joints
    // Shoulder end aims at elbow joint (0,1,0); elbow end from forearm part minus pivot.
    expect(joints[0].endLocal).toEqual({ x: 0, y: 1, z: 0 })
    expect(joints[1].endLocal).toEqual({ x: 0, y: 0.5, z: 0 })
    expect(validateSharedRigDefinition(plan.definition)).toEqual([])
    expect(sharedRigDefinitionsEqual(plan.definition!, cloneSharedRig(plan.definition!))).toBe(true)
  })

  it('apply is undoable, clips retained verbatim, cancel (discard plan) leaves doc untouched', () => {
    const doc = armDocument()
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    void plan // cancelled: never applied
    expect(doc.sharedRig?.profile).toBeUndefined()
    const session = new EditorSession(doc)
    expect(session.apply(skeletalConversionEdit({ rootGroupId: 'g-shoulder' }))).toBe(true)
    expect(session.document.sharedRig?.profile).toBe('skin-v1')
    expect(session.document.clips).toEqual(doc.clips)
    expect(session.undo()).toBe(true)
    expect(session.document.sharedRig?.profile).toBeUndefined()
  })

  it('rejects unsupported animated scale naming control, clip and frame', () => {
    const doc = armDocument()
    doc.clips[0].tracks[0].keys[1].scale = { x: 2, y: 1, z: 1 }
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    expect(plan.ok).toBe(false)
    const d = plan.diagnostics.find((x) => x.kind === 'unsupported-scale-key')
    expect(d?.severity).toBe('error')
    expect(d?.message).toContain('elbow')
    expect(d?.message).toContain('Bend')
    expect(d?.message).toContain('frame 12')
    expect(d?.frame).toBe(12)
  })

  it('rejects non-unit rest scale and zero-length (disconnected) joints', () => {
    const scaled = armDocument()
    scaled.groups.find((g) => g.id === 'g-elbow')!.scale = { x: 2, y: 1, z: 1 }
    const p1 = planSkeletalConversion(scaled, { rootGroupId: 'g-shoulder' })
    expect(p1.ok).toBe(false)
    expect(p1.diagnostics.some((d) => d.kind === 'unsupported-rest-scale')).toBe(true)

    const coincident = armDocument()
    coincident.groups.find((g) => g.id === 'g-elbow')!.position = { x: 0, y: 0, z: 0 }
    const p2 = planSkeletalConversion(coincident, { rootGroupId: 'g-shoulder' })
    expect(p2.diagnostics.some((d) => d.kind === 'zero-length-joint' && d.severity === 'error')).toBe(true)
  })

  it('reports missing ancestor unless intervening groups are included; explicit root required', () => {
    const doc = armDocument()
    const only = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder', candidateGroupIds: ['g-elbow'] })
    expect(only.ok).toBe(false)
    expect(only.diagnostics.some((d) => d.kind === 'missing-root')).toBe(true)
    const included = planSkeletalConversion(doc, {
      rootGroupId: 'g-shoulder', candidateGroupIds: ['g-elbow'], includeIntervening: true,
    })
    expect(included.ok).toBe(true)
    expect(included.mapping.map((m) => m.bindingName)).toEqual(['shoulder', 'elbow'])
  })

  it('socket subtree excluded from skeletal controls and reported (default + explicit candidates)', () => {
    const doc = armDocument()
    const socket = createGroup({
      id: 'g-socket', name: 'ToolMount', parentGroupId: 'g-elbow',
      extras: { socket: { version: 1, name: 'ToolMount', role: 'mount' } },
    })
    const socketChild = createGroup({ id: 'g-socket-child', name: 'ToolTip', parentGroupId: 'g-socket' })
    socketChild.position = { x: 0, y: 0.25, z: 0 }
    doc.groups.push(socket, socketChild)
    const before = JSON.stringify(doc)
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    expect(JSON.stringify(doc)).toBe(before)
    expect(plan.ok).toBe(true)
    expect(plan.mapping.map((m) => m.groupId)).toEqual(['g-shoulder', 'g-elbow'])
    expect(plan.excludedGroupIds).toEqual(expect.arrayContaining(['g-socket', 'g-socket-child']))
    expect(plan.definition?.controls.map((c) => c.groupId)).not.toContain('g-socket')
    const d = plan.diagnostics.filter((x) => x.kind === 'socket-excluded')
    expect(d).toHaveLength(1)
    expect(d[0].severity).toBe('info')
    expect(d[0].groupId).toBe('g-socket')
    expect(d[0].message).toContain('ToolMount')
    expect(d[0].message).toContain('subtree')
    // Explicitly listing socket subtree members still excludes (no blocking error).
    const explicit = planSkeletalConversion(doc, {
      rootGroupId: 'g-shoulder',
      candidateGroupIds: ['g-shoulder', 'g-elbow', 'g-socket', 'g-socket-child'],
    })
    expect(explicit.ok).toBe(true)
    expect(explicit.mapping.map((m) => m.groupId)).toEqual(['g-shoulder', 'g-elbow'])
    expect(explicit.excludedGroupIds).toEqual(expect.arrayContaining(['g-socket', 'g-socket-child']))
    expect(explicit.diagnostics.some((x) => x.kind === 'socket-excluded' && x.groupId === 'g-socket')).toBe(true)
  })

  it('rejects disconnected candidate referencing missing parent', () => {
    const doc = armDocument()
    const orphan = createGroup({ id: 'g-orphan', name: 'Orphan', parentGroupId: 'g-ghost' })
    doc.groups.push(orphan)
    const plan = planSkeletalConversion(doc, {
      rootGroupId: 'g-shoulder',
      candidateGroupIds: ['g-shoulder', 'g-elbow', 'g-orphan'],
    })
    expect(plan.ok).toBe(false)
    // Parent ref dangles outside root: rejected (outside-root; missing-parent
    // fires only for in-root candidates whose ancestor chain dangles).
    expect(plan.diagnostics.some((d) => (d.kind === 'outside-root' || d.kind === 'missing-parent') && d.groupId === 'g-orphan')).toBe(true)
    expect(plan.mapping.map((m) => m.groupId)).not.toContain('g-orphan')
  })

  it('display rename preserves binding (re-plan + compatibility)', () => {
    const doc = skeletalArm()
    doc.groups.find((g) => g.id === 'g-elbow')!.name = 'Forearm Renamed'
    expect(evaluateSharedRigCompatibility(doc)?.status).toBe('compatible')
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    expect(plan.mapping.find((m) => m.groupId === 'g-elbow')?.bindingName).toBe('elbow')
    expect(plan.mapping.find((m) => m.groupId === 'g-elbow')?.displayName).toBe('Forearm Renamed')
  })

  it('recapture preserves skeletal profile on identical layout, refuses changed layout same namespace', () => {
    const doc = skeletalArm()
    const again = captureSharedRig(doc, 'g-shoulder', 'arm')
    expect(again.sharedRig?.profile).toBe('skin-v1')
    expect(sharedRigDefinitionsEqual(again.sharedRig!, doc.sharedRig!)).toBe(true)
    const moved = skeletalArm()
    moved.groups.find((g) => g.id === 'g-elbow')!.position = { x: 0, y: 2, z: 0 }
    expect(() => captureSharedRig(moved, 'g-shoulder', 'arm')).toThrow(/skeletal/)
    // Distinct-namespace revise produces a fresh rigid definition.
    const revised = captureSharedRig(moved, 'g-shoulder', 'arm2', { replace: true })
    expect(revised.sharedRig?.profile).toBeUndefined()
  })

  it('rigid capture regression + skeletal export gate', () => {
    const rigid = armDocument()
    expect(rigid.sharedRig?.profile).toBeUndefined()
    expect(skeletalExportBlockReason(rigid.sharedRig)).toBeNull()
    const sk = skeletalArm()
    expect(skeletalExportBlockReason(sk.sharedRig)).toContain('bundled model and model-only are tested (S5)')
    expect(skeletalExportBlockReason(sk.sharedRig)).toContain('animation_library')
    expect(skeletalExportProfileInfo(sk.sharedRig).animationLibrary).toBe('available-gated')
    expect(skeletalExportProfileInfo(rigid.sharedRig).profile).toBe('rigid')
  })

  it('validation rejects skin-v1 without skeletal declaration and non-unit rest scale', () => {
    const sk = skeletalArm()
    const bad = cloneSharedRig(sk.sharedRig!)
    delete bad.skeletal
    expect(validateSharedRigDefinition(bad).some((i) => i.path.endsWith('.skeletal'))).toBe(true)
    const bad2 = cloneSharedRig(sk.sharedRig!)
    bad2.controls[1].rest.scale = { x: 3, y: 1, z: 1 }
    expect(validateSharedRigDefinition(bad2).some((i) => i.message.includes('unit'))).toBe(true)
  })
})

describe('joint frames (local/world, both profiles)', () => {
  it('rigid carrier and skeletal profiles agree on world joints; locals differ by pivot terms', () => {
    const doc = skeletalArm()
    const rows = compareJointFramesAcrossProfiles(doc)
    expect(rows.map((r) => r.bindingName)).toEqual(['shoulder', 'elbow'])
    for (const row of rows) {
      expect(row.worldMaxDelta).toBe(0)
      expect(row.chainMaxDelta).toBeLessThan(1e-9)
    }
    const elbow = rows[1]
    expect(elbow.rigidCarrierLocal).not.toEqual(elbow.skeletalJointLocal)
    // Elbow world joint sits at its position (0,1,0) regardless of pivot offset.
    expect([elbow.skeletalWorldJoint[12], elbow.skeletalWorldJoint[13], elbow.skeletalWorldJoint[14]])
      .toEqual([0, 1, 0])
  })

  it('ordinary clip keys drive joint frames: +90Z elbow bend moves forearm tip to (-0.5,1,0)', () => {
    const doc = skeletalArm()
    const rest = evaluateJointFrames(doc)
    const bent = evaluateJointFrames(doc, { clipId: 'bend', frame: 12 })
    const elbowRest = rest.find((r) => r.bindingName === 'elbow')!
    const elbowBent = bent.find((r) => r.bindingName === 'elbow')!
    expect(elbowBent.worldPosition).toEqual({ x: 0, y: 1, z: 0 })
    expect(elbowBent.world).not.toEqual(elbowRest.world)
    const tipLocal = doc.sharedRig!.skeletal!.joints[1].endLocal
    const tip = new THREE.Vector3(tipLocal.x, tipLocal.y, tipLocal.z)
      .applyMatrix4(new THREE.Matrix4().fromArray(elbowBent.world))
    expect(tip.x).toBeCloseTo(-0.5, 9)
    expect(tip.y).toBeCloseTo(1, 9)
    expect(tip.z).toBeCloseTo(0, 9)
    // Clip itself is retained untouched (no duplicate timeline).
    expect(doc.clips[0].tracks[0].keys).toHaveLength(3)
  })
})

describe('archive v34', () => {
  it('skeletal doc emits formatVersion 34 and round-trips; rigid legacy stays byte/version-stable', () => {
    const sk = skeletalArm()
    const manifest = serializeProjectManifest(sk)
    expect(manifest.formatVersion).toBe(34)
    const decoded = decodeProjectArchive(encodeProjectArchive(sk))
    expect(decoded.sharedRig?.profile).toBe('skin-v1')
    expect(sharedRigDefinitionsEqual(decoded.sharedRig!, sk.sharedRig!)).toBe(true)

    const rigid = armDocument()
    const rigidManifest = serializeProjectManifest(rigid)
    expect(rigidManifest.formatVersion).toBeLessThan(34)
    expect(rigidManifest.formatVersion).toBe(5)
    expect(JSON.stringify(serializeProjectManifest(rigid))).toBe(JSON.stringify(rigidManifest))
  })

  it('older versions explicitly reject skeletal fields', () => {
    const sk = skeletalArm()
    const manifest = serializeProjectManifest(sk) as unknown as Record<string, unknown>
    manifest.formatVersion = 33
    const issues = validateProjectManifest(manifest as never)
    expect(issues.some((i) => i.path === 'sharedRig.skeletal' && i.message.includes('34'))).toBe(true)
    expect(issues.some((i) => i.path === 'sharedRig.profile')).toBe(true)
  })
})

describe('display, overlay, picking, tree (S1 guides)', () => {
  it('buildRigDisplay exposes end guides + zero-length diagnostic; rename keeps binding label', () => {
    const doc = skeletalArm()
    doc.groups.find((g) => g.id === 'g-elbow')!.name = 'Forearm'
    const model = buildRigDisplay(doc)
    expect(model.profile).toBe('skin-v1')
    expect(model.endGuides).toHaveLength(2)
    const elbowGuide = model.endGuides!.find((g) => g.bindingName === 'elbow')!
    expect(elbowGuide.displayName).toBe('Forearm')
    expect(elbowGuide.zeroLength).toBe(false)
    expect(elbowGuide.to).toEqual({ x: 0, y: 1.5, z: 0 })
    const elbowJoint = model.joints.find((j) => j.id === 'g-elbow')!
    expect(elbowJoint.isSkeletalJoint).toBe(true)
    expect(elbowJoint.bindingName).toBe('elbow')

    const zeroed = skeletalArm()
    zeroed.sharedRig!.skeletal!.joints[1].endLocal = { x: 0, y: 0, z: 0 }
    const zm = buildRigDisplay(zeroed)
    expect(zm.diagnostics.some((d) => d.kind === 'zero-length-end-guide')).toBe(true)
    expect(zm.endGuides!.find((g) => g.bindingName === 'elbow')?.zeroLength).toBe(true)
  })

  it('overlay publishes end-guide hit target; picking selects end guide tip', () => {
    const doc = skeletalArm()
    const model = buildRigDisplay(doc)
    const overlay = new RigOverlay()
    overlay.sync(model)
    const guide = model.endGuides!.find((g) => g.bindingName === 'elbow')!
    const target = overlay.hitTargets.find((t) => t.id === guide.id)
    expect(target?.kind).toBe('end-guide')
    expect(target?.jointId).toBe('g-elbow')

    const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 100)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    // Project tip (0,1.5,0) manually: ortho top=5 -> y fraction (1-1.5/5)/2*200... compute via camera.
    const v = new THREE.Vector3(guide.to.x, guide.to.y, guide.to.z).project(camera)
    const px = (v.x * 0.5 + 0.5) * 200
    const py = (-v.y * 0.5 + 0.5) * 200
    const hit = pickRigTarget(overlay.hitTargets, { camera, width: 200, height: 200, x: px, y: py })
    expect(hit?.kind).toBe('end-guide')
    expect(hit?.jointId).toBe('g-elbow')
    overlay.dispose()
  })

  it('RigTree rows carry skeletal flag, binding and end-guide id; selection still by node id', () => {
    const doc = skeletalArm()
    const model = buildRigDisplay(doc)
    const view = buildRigTreeView(model, createRigTreeState(), { document: doc })
    const elbow = view.rows.find((r) => r.id === 'g-elbow')!
    expect(elbow.isSkeletalJoint).toBe(true)
    expect(elbow.bindingName).toBe('elbow')
    expect(elbow.endGuideId).toBe('end:g-elbow')
    expect(elbow.label).toContain('(elbow)')
  })
})
