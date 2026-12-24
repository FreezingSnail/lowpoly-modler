import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createGroup, createPart, createProject, socketOf, type ProjectDocument } from './document'
import { captureSharedRig, cloneSharedRig } from './sharedRig'
import { EditorSession } from './session'
import { planSocketFit } from '../scene/socketFit'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  applyComponentReplacement, cancelComponentReplacement, componentReplacementEdit,
  planComponentReplacement, slotOccupancyOf, RIG_SLOT_OCCUPANCY_KEY,
  type ComponentReplacementOptions,
} from './componentReplacement'

const QI = { x: 0, y: 0, z: 0, w: 1 }
function triPart(id: string, parent: string | null, textureId: string | null, matId?: string) {
  const p = createPart({ id, name: id, parentGroupId: parent })
  p.mesh = {
    vertices: [{ id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } }, { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } }, { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } }],
    faces: [textureId ? { id: `${id}-f0`, vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`], baseColor: [255, 255, 255, 255], textureId, slot: 0, uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 0, v: 1 }], ...(matId ? { materialId: matId } : {}) } as never
      : { id: `${id}-f0`, vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`], baseColor: [255, 255, 255, 255], textureId: null, slot: null, uvs: null, ...(matId ? { materialId: matId } : {}) } as never],
  }
  return p
}

function hostDoc(): ProjectDocument {
  const root = createGroup({ id: 'g-root', name: 'Car' })
  const wheel = createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-root' })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }; wheel.pivot = { x: 0.1, y: 0.2, z: 0 }
  const door = createGroup({ id: 'g-door', name: 'Door', parentGroupId: 'g-root' })
  door.position = { x: -0.2, y: 0.3, z: 1.1 }
  const doorPart = triPart('p-door', 'g-door', 'tex-shared', 'mat-shared')
  const doc0 = createProject({
    id: 'host-car', name: 'Host Car', groups: [root, wheel, door], parts: [doorPart],
    textures: [{ id: 'tex-shared', ownerPartId: 'p-door', width: 4, height: 4, pixels: new Uint8Array(64) }],
    materials: [{ id: 'mat-shared', name: 'Shared', color: [255, 0, 0, 255] }, { id: 'mat-old', name: 'Old', color: [0, 255, 0, 255] }],
    clips: [{
      id: 'drive', name: 'Drive', endFrame: 24, loop: true,
      tracks: [
        { nodeId: 'g-wheel', keys: [{ frame: 0, position: wheel.position, rotation: QI }, { frame: 24, position: wheel.position, rotation: { x: 1, y: 0, z: 0, w: 0 } }] },
        { nodeId: 'g-door', keys: [{ frame: 0, position: door.position, rotation: QI }, { frame: 12, position: { x: -0.2, y: 0.9, z: 1.1 }, rotation: QI }] },
      ],
    }],
  })
  const captured = captureSharedRig(doc0, 'g-root', 'car')
  const slot = { id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['rigid'] as const, required: true, mountInJoint: { position: { x: 0, y: -0.1, z: 0 }, rotation: QI, scale: { x: 1, y: 1, z: 1 } } }
  const withSlot: ProjectDocument = { ...captured, sharedRig: { ...cloneSharedRig(captured.sharedRig!), slots: [slot as never] } }
  // Occupant AFTER capture (not a control). Old wheel: exclusive tex/mat + shared tex/mat.
  const occ = createGroup({ id: 'g-old-wheel', name: 'OldWheel', parentGroupId: 'g-wheel', extras: { [RIG_SLOT_OCCUPANCY_KEY]: { slotId: 'wheel-mount', componentId: 'old-comp', sourceId: 'old-src' } } })
  occ.position = { x: 0, y: -0.1, z: 0 }
  const oldPart = triPart('p-old', 'g-old-wheel', 'tex-old')
  const oldPart2 = triPart('p-old2', 'g-old-wheel', 'tex-shared', 'mat-shared')
  void oldPart2
  // merge mats: give oldPart mat-old via face
  ;(oldPart.mesh.faces[0] as unknown as { materialId?: string }).materialId = 'mat-old'
  return {
    ...withSlot, groups: [...withSlot.groups, occ], parts: [...withSlot.parts, oldPart, oldPart2],
    textures: [...withSlot.textures, { id: 'tex-old', ownerPartId: 'p-old', width: 4, height: 4, pixels: new Uint8Array(64) }],
  }
}

function sourceDoc(id: string, size: number): ProjectDocument {
  const rootG = createGroup({ id: 's-root', name: 'WheelComp' })
  rootG.position = { x: 2, y: 3, z: 0 }; rootG.pivot = { x: 0.05, y: -0.07, z: 0.02 }
  const sock = createGroup({ id: 's-sock', name: 'Hub', parentGroupId: 's-root', extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } } })
  sock.position = { x: 0, y: size, z: 0 }
  const part = triPart('s-part', 's-root', null)
  part.position = { x: 0, y: 0.5, z: 0 }
  return createProject({ id, name: `Wheel ${size}`, groups: [rootG, sock], parts: [part], clips: [] })
}

const opts = (over: Partial<ComponentReplacementOptions> = {}): ComponentReplacementOptions => ({
  slotId: 'wheel-mount', sourceDocument: sourceDoc('wheel-small', 0.3), sourceKind: 'prop',
  sourceId: 'wheel-small', sourceRevision: 3, hostRevision: 7, previewRevision: 7, ...over,
})

describe('componentReplacement R5', () => {
  it('swaps rigid component under keyed anchor; host keys/door identical; shared resources preserved, exclusive removed', () => {
    const host = hostDoc()
    const res = planComponentReplacement(host, opts())
    expect(res.ok, JSON.stringify(res.diagnostics)).toBe(true)
    const plan = res.plan!
    expect(plan.removedPartIds).toContain('p-old')
    expect(plan.preservedTextureIds).toContain('tex-shared')
    expect(plan.removedTextureIds).toEqual(['tex-old'])
    const next = applyComponentReplacement(host, plan, { revision: 7 })
    expect(JSON.stringify(next.clips)).toBe(JSON.stringify(host.clips))
    expect(next.parts.find((p) => p.id === 'p-door')).toEqual(host.parts.find((p) => p.id === 'p-door'))
    expect(next.groups.find((g) => g.id === 'g-wheel')).toEqual(host.groups.find((g) => g.id === 'g-wheel'))
    expect(next.textures.map((t) => t.id)).toContain('tex-shared')
    expect(next.textures.map((t) => t.id)).not.toContain('tex-old')
    expect(next.materials?.map((m) => m.id)).not.toContain('mat-old')
    expect(next.materials?.map((m) => m.id)).toContain('mat-shared')
    const wrapper = next.groups.find((g) => g.id === plan.addedRootId)!
    expect(wrapper.parentGroupId).toBe('g-wheel')
    expect(wrapper.pivot).toEqual({ x: 0.05, y: -0.07, z: 0.02 })
    expect(slotOccupancyOf(wrapper)?.slotId).toBe('wheel-mount')
    expect(plan.coverage.keyedAncestorIds).toContain('g-wheel')
    expect(plan.coverage.hostKeyCount).toBe(host.clips[0].tracks.reduce((n, t) => n + t.keys.length, 0))
  })

  it('opposing mating axes applied once; nonzero pivot fixed under keyed ancestor pose', () => {
    const host = hostDoc()
    const plan = planComponentReplacement(host, opts()) .plan!
    const next = applyComponentReplacement(host, plan)
    const sock = next.groups.find((g) => socketOf(g)?.role === 'hitch')!
    const m = createNodeWorldMatrix(sock, next)
    const yAxis = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize()
    // Host frame Y: wheel group world Y (mount identity rotation) -> anti-parallel.
    const wheelWorld = createNodeWorldMatrix(next.groups.find((g) => g.id === 'g-wheel')!, next)
    const hostY = new THREE.Vector3().setFromMatrixColumn(wheelWorld, 1).normalize()
    expect(yAxis.dot(hostY)).toBeCloseTo(-1, 5)
    // Pose the keyed ancestor as at frame 24; wrapper LOCAL transform unchanged.
    const posed: ProjectDocument = { ...next, groups: next.groups.map((g) => g.id === 'g-wheel' ? { ...g, rotation: { x: 1, y: 0, z: 0, w: 0 } } : g) }
    expect(posed.groups.find((g) => g.id === plan.addedRootId)).toEqual(next.groups.find((g) => g.id === plan.addedRootId))
    // Socket world moved rigidly with ancestor (pivot preserved, no double transform).
    const m2 = createNodeWorldMatrix(posed.groups.find((g) => g.id === sock.id)!, posed)
    expect(new THREE.Vector3().setFromMatrixColumn(m2, 1).normalize().dot(new THREE.Vector3(0, -1, 0))).toBeCloseTo(-1, 5)
  })

  it('stale preview / stale apply revision reject without mutation', () => {
    const host = hostDoc(); const before = JSON.stringify(host)
    const stale = planComponentReplacement(host, opts({ previewRevision: 6 }))
    expect(stale.ok).toBe(false); expect(stale.diagnostics.map((d) => d.code)).toContain('stale-preview')
    const plan = planComponentReplacement(host, opts()).plan!
    expect(() => applyComponentReplacement(host, plan, { revision: 99 })).toThrow(/stale preview/)
    expect(JSON.stringify(host)).toBe(before)
    const badSource = planComponentReplacement(host, opts({ sourceId: 'wheel-large' }))
    expect(badSource.diagnostics.map((d) => d.code)).toContain('stale-source')
  })

  it('blocked external references, incompatible roles, duplicate owners, locked, nested animated source', () => {
    const host = hostDoc()
    const blocked: ProjectDocument = { ...host, clips: [...host.clips, { id: 'fx', name: 'FX', endFrame: 4, loop: false, tracks: [{ nodeId: 'p-old', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: QI }] }] }] }
    const r1 = planComponentReplacement(blocked, opts())
    expect(r1.ok).toBe(false); expect(r1.diagnostics.some((d) => d.code === 'external-reference' && d.ids.includes('p-old'))).toBe(true)

    const skinHost: ProjectDocument = { ...host, sharedRig: { ...cloneSharedRig(host.sharedRig!), slots: [{ id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['skin'], required: true }] } }
    expect(planComponentReplacement(skinHost, opts()).diagnostics.map((d) => d.code)).toContain('incompatible-role')
    expect(planComponentReplacement(host, opts({ expectedSourceSocketRole: 'mount' })).diagnostics.map((d) => d.code)).toContain('incompatible-role')

    const dup: ProjectDocument = { ...host, groups: [...host.groups, { ...createGroup({ id: 'g-dup', name: 'Dup', parentGroupId: 'g-wheel', extras: { [RIG_SLOT_OCCUPANCY_KEY]: { slotId: 'wheel-mount', componentId: 'x', sourceId: 'y' } } }) }] }
    expect(planComponentReplacement(dup, opts()).diagnostics.map((d) => d.code)).toContain('duplicate-owner')

    const locked: ProjectDocument = { ...host, parts: host.parts.map((p) => p.id === 'p-old' ? { ...p, extras: { locked: true } } : p) }
    expect(planComponentReplacement(locked, opts()).diagnostics.map((d) => d.code)).toContain('locked-node')

    const animSrc = sourceDoc('wheel-anim', 0.4)
    animSrc.clips = [{ id: 'spin', name: 'Spin', endFrame: 8, loop: false, tracks: [{ nodeId: 's-root', keys: [{ frame: 0, position: { x: 2, y: 3, z: 0 }, rotation: QI }] }] }]
    expect(planComponentReplacement(host, opts({ sourceDocument: animSrc, sourceId: 'wheel-anim' })).diagnostics.map((d) => d.code)).toContain('nested-animated-root')
    expect(planComponentReplacement(host, opts({ slotId: 'nope' })).diagnostics.map((d) => d.code)).toContain('unknown-slot')
    expect(planComponentReplacement(host, opts({ sourceDocument: null })).diagnostics.map((d) => d.code)).toContain('missing-source')
  })

  it('cancellation leaves document untouched; apply after cancel throws', () => {
    const host = hostDoc()
    const plan = planComponentReplacement(host, opts()).plan!
    cancelComponentReplacement(plan)
    expect(() => applyComponentReplacement(host, plan)).toThrow(/cancelled/)
  })

  it('real EditorSession.apply(componentReplacementEdit(plan, liveCtx)) rechecks pins: stale revision/source revision reject untouched, live accepts', () => {
    const liveOpts = (src: ProjectDocument, session: EditorSession) => opts({
      sourceDocument: src, hostRevision: session.revision, previewRevision: session.revision,
      generation: session.generation, sourceRevision: 3, expectedSourceRevision: 3,
    })
    // Stale host revision.
    {
      const host = hostDoc(); const session = new EditorSession(host); const src = sourceDoc('wheel-small', 0.3)
      const plan = planComponentReplacement(host, liveOpts(src, session)).plan!
      const revBefore = session.revision
      expect(() => session.apply(componentReplacementEdit(plan, {
        revision: revBefore + 99, generation: session.generation, sourceDocument: src, sourceRevision: 3, expectedSourceRevision: 3,
      }), 'Swap wheel')).toThrow(/stale preview/)
      expect(session.document).toBe(host); expect(session.revision).toBe(revBefore)
    }
    // Stale source revision.
    {
      const host = hostDoc(); const session = new EditorSession(host); const src = sourceDoc('wheel-small', 0.3)
      const plan = planComponentReplacement(host, liveOpts(src, session)).plan!
      const revBefore = session.revision
      expect(() => session.apply(componentReplacementEdit(plan, {
        revision: session.revision, generation: session.generation, sourceDocument: src, sourceRevision: 4, expectedSourceRevision: 3,
      }), 'Swap wheel')).toThrow(/stale source/)
      expect(session.document).toBe(host); expect(session.revision).toBe(revBefore)
      // Missing live source revision while plan pins one also rejects.
      expect(() => session.apply(componentReplacementEdit(plan, {
        revision: session.revision, generation: session.generation, sourceDocument: src,
      }), 'Swap wheel')).toThrow(/stale source/)
      expect(session.document).toBe(host); expect(session.revision).toBe(revBefore)
    }
    // Stale generation.
    {
      const host = hostDoc(); const session = new EditorSession(host); const src = sourceDoc('wheel-small', 0.3)
      const plan = planComponentReplacement(host, liveOpts(src, session)).plan!
      expect(() => session.apply(componentReplacementEdit(plan, {
        revision: session.revision, generation: session.generation + 1, sourceDocument: src, sourceRevision: 3,
      }), 'Swap wheel')).toThrow(/stale generation/)
      expect(session.document).toBe(host); expect(session.revision).toBe(0)
    }
    // Live pins accept.
    {
      const host = hostDoc(); const session = new EditorSession(host); const src = sourceDoc('wheel-small', 0.3)
      const plan = planComponentReplacement(host, liveOpts(src, session)).plan!
      expect(session.apply(componentReplacementEdit(plan, {
        revision: session.revision, generation: session.generation, sourceDocument: src, sourceRevision: 3, expectedSourceRevision: 3,
      }), 'Swap wheel')).toBe(true)
      expect(session.document).not.toBe(host)
      expect(session.revision).toBe(1)
    }
  })

  it('host fingerprint stale-rejects texture/material/part-mesh/presentation edits between preview and apply', () => {
    const host = hostDoc()
    const plan = planComponentReplacement(host, opts()).plan!
    const pixels = new Uint8Array(64).fill(9)
    const mutatedTex: ProjectDocument = { ...host, textures: host.textures.map((t) => t.id === 'tex-shared' ? { ...t, pixels } : t) }
    expect(() => applyComponentReplacement(mutatedTex, plan, { revision: 7 })).toThrow(/stale host/)
    const mutatedMat: ProjectDocument = { ...host, materials: (host.materials ?? []).map((m) => m.id === 'mat-shared' ? { ...m, color: [0, 0, 255, 255] as const } : m) }
    expect(() => applyComponentReplacement(mutatedMat, plan, { revision: 7 })).toThrow(/stale host/)
    const mutatedMesh: ProjectDocument = {
      ...host,
      parts: host.parts.map((p) => p.id === 'p-door' ? { ...p, mesh: { ...p.mesh, vertices: p.mesh.vertices.map((v, i) => i === 0 ? { ...v, position: { ...v.position, x: 5 } } : v) } } : p),
    }
    expect(() => applyComponentReplacement(mutatedMesh, plan, { revision: 7 })).toThrow(/stale host/)
    const mutatedPres: ProjectDocument = { ...host, presentation: { background: [10, 20, 30] } as never }
    expect(() => applyComponentReplacement(mutatedPres, plan, { revision: 7 })).toThrow(/stale host/)
    // Changed live source content (same identity/revision) also stale-rejects.
    expect(() => applyComponentReplacement(host, plan, { revision: 7, sourceDocument: sourceDoc('wheel-small', 0.9), sourceRevision: 3 })).toThrow(/stale source/)
    // Unmutated host still applies.
    expect(applyComponentReplacement(host, plan, { revision: 7 })).toBeTruthy()
  })

  it('exact undo/redo via session; repeated swaps (two sizes)', () => {
    const host = hostDoc()
    const session = new EditorSession(host)
    const src1 = sourceDoc('wheel-small', 0.3)
    const plan1 = planComponentReplacement(host, opts({
      sourceDocument: src1, hostRevision: session.revision, previewRevision: session.revision, generation: session.generation,
    })).plan!
    expect(session.apply(componentReplacementEdit(plan1, {
      revision: session.revision, generation: session.generation, sourceDocument: src1, sourceRevision: 3, expectedSourceRevision: 3,
    }), 'Swap wheel')).toBe(true)
    const swapped = session.document
    expect(JSON.stringify(swapped.clips)).toBe(JSON.stringify(host.clips))
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(host)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(swapped)
    // Repeated swap on swapped doc: large wheel.
    const plan2 = planComponentReplacement(swapped, opts({ sourceDocument: sourceDoc('wheel-large', 0.6), sourceId: 'wheel-large' })).plan!
    expect(plan2).not.toBeNull()
    const next2 = applyComponentReplacement(swapped, plan2)
    expect(JSON.stringify(next2.clips)).toBe(JSON.stringify(host.clips))
    expect(next2.groups.filter((g) => slotOccupancyOf(g)?.slotId === 'wheel-mount')).toHaveLength(1)
    expect(next2.groups.find((g) => g.id === plan2.addedRootId)).toBeTruthy()
  })

  it('host-owned skinned part blocks plan naming weight rows; source skinned candidate blocks too; apply stays atomic', () => {
    const host = hostDoc()
    const skinRecord = (partId: string, vertexIds: string[]) => ({
      partId,
      family: { namespace: 'car', revision: 1, profile: 'rigid-v1', layoutDigest: 'a'.repeat(64) },
      meshToRigAtBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      rows: vertexIds.map((vertexId) => ({ vertexId, influences: [{ joint: 'wheel', weight: 1 }] })),
    })
    const skinnedHost: ProjectDocument = {
      ...host,
      skins: [skinRecord('p-old', ['p-old-v0', 'p-old-v1', 'p-old-v2']) as never],
    }
    const rHost = planComponentReplacement(skinnedHost, opts())
    expect(rHost.ok).toBe(false)
    const hostDiag = rHost.diagnostics.find((d) => d.code === 'skinned-host-part')
    expect(hostDiag?.ids).toContain('p-old')
    expect(hostDiag?.message).toMatch(/"p-old".*3 weight rows.*unbind/)
    // Plan made on unskinned host cannot be applied onto skinned host.
    const plan = planComponentReplacement(host, opts()).plan!
    const before = JSON.stringify(skinnedHost)
    expect(() => applyComponentReplacement(skinnedHost, plan, { revision: 7 })).toThrow(/skinned-host-part|stale host|no longer applies/)
    expect(JSON.stringify(skinnedHost)).toBe(before)

    const src = sourceDoc('wheel-skinned', 0.3)
    const skinnedSrc: ProjectDocument = {
      ...src,
      skins: [skinRecord('s-part', ['s-part-v0', 's-part-v1', 's-part-v2']) as never],
    }
    const rSrc = planComponentReplacement(host, opts({ sourceDocument: skinnedSrc, sourceId: 'wheel-skinned' }))
    expect(rSrc.ok).toBe(false)
    const srcDiag = rSrc.diagnostics.find((d) => d.code === 'skinned-candidate')
    expect(srcDiag?.ids).toContain('s-part')
    expect(srcDiag?.message).toMatch(/"s-part".*3 weight rows/)
  })

  it('static snap refusal unchanged on animated frames', () => {
    const host = hostDoc()
    const r = planSocketFit(host, { movingRootId: 'g-old-wheel', movingSocketId: 'g-old-wheel', targetSocketId: 'g-old-wheel' })
    // animated-target or unknown-socket refusal still produced (never ok)
    expect(r.ok).toBe(false)
    const keyed = planSocketFit(host, { movingRootId: 'g-wheel', movingSocketId: 'g-wheel', targetSocketId: 'g-wheel' })
    expect(keyed.ok).toBe(false)
  })
})
