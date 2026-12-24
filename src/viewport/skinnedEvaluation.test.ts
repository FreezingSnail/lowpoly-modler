/**
 * S4: evaluated skin geometry across interactive surfaces.
 *
 * Demo (acceptance): select the bent forearm at its visible position
 * while the attached rigid cuff and the measured bounds follow together.
 */
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { createPart, type ProjectDocument, type Vec3 } from '../editor/document'
import { clipPoseOverrides } from '../editor/animationPose'
import { applySkinBindPlan, planSkinBind } from '../editor/partSkin'
import { armDocument, armRows, boundArmDocument } from '../editor/partSkin.fixture'
import { persistedSkinBind } from '../editor/partSkin'
import { createSkinPreviewPlan, evaluateSkinCorners } from '../editor/skinDeformation'
import { collectOutlineSegments, DocumentScene } from './sceneObjects'
import { ModelEdgeOverlay } from './modelEdgeOverlay'
import { ModelDisplayController } from './modelDisplay'
import {
  SkinEvaluationCache,
  evaluatedSkinSourcePositions,
  skinRigRestFingerprint,
  type EvaluatedSkinFrame,
} from './skinnedEvaluation'

function closeVec(p: Vec3, x: number, y: number, z = 0): void {
  expect(Math.abs(p.x - x)).toBeLessThan(1e-4)
  expect(Math.abs(p.y - y)).toBeLessThan(1e-4)
  expect(Math.abs(p.z - z)).toBeLessThan(1e-4)
}

function overridesAt(doc: ProjectDocument, frame: number) {
  return clipPoseOverrides(doc, doc.clips[0]!, frame)
}

function cuffPart() {
  return createPart({
    id: 'cuff', name: 'Elbow cuff', parentGroupId: 'g-elbow',
    mesh: {
      vertices: [
        { id: 'c-a', position: { x: 0, y: 1, z: 0 } },
        { id: 'c-b', position: { x: 0.2, y: 1, z: 0 } },
        { id: 'c-c', position: { x: 0, y: 1.2, z: 0 } },
      ],
      faces: [
        { id: 'c-f', vertexIds: ['c-a', 'c-b', 'c-c'], baseColor: [120, 120, 140, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
}

function boundWithCuff(): ProjectDocument {
  const doc = boundArmDocument()
  doc.parts.push(cuffPart())
  return doc
}

function pickAtCentroid(scene: DocumentScene, origin: THREE.Vector3) {
  // Fixture faces wind toward -Z; pick from the front-face side.
  const raycaster = new THREE.Raycaster(origin, new THREE.Vector3(0, 0, 1))
  scene.root.updateMatrixWorld(true)
  const hits = raycaster.intersectObjects(scene.root.children, false)
  return hits.length === 0 ? null : scene.readHit(hits[0]!)
}

describe('S4 evaluated skin geometry in DocumentScene', () => {
  it('demo: bent forearm picked at its visible position; cuff + bounds follow', () => {
    const doc = boundWithCuff()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const restBounds = scene.getPartWorldBounds('part-arm')!
    const restCuff = scene.getPartWorldBounds('cuff')!
    expect(restBounds.max.y).toBeCloseTo(2, 4) // rest tip y=2
    closeVec({ x: restCuff.min.x, y: restCuff.min.y, z: restCuff.min.z }, 0, 1.5)

    // Bent key (frame 24, +90° elbow).
    scene.applyPose(doc, overridesAt(doc, 24))
    const frame = scene.getEvaluatedSkinFrame('part-arm')
    expect(frame).not.toBeNull()
    // 50/50 tip: (-0.5, 1.5, 0); fully-elbow elbow vertex stays at its pivot-side point.
    closeVec(frame!.sourceWorld.get('v-tip')!, -0.5, 1.5)
    closeVec(frame!.sourceWorld.get('v-base')!, 1, 0)

    // Pick the bent f-seam triangle at its visible centroid (f-front is
    // degenerate/collinear at exactly +90° in this fixture).
    const tip = frame!.sourceWorld.get('v-tip')!
    const elbow = frame!.sourceWorld.get('v-elbow')!
    const side = frame!.sourceWorld.get('v-side')!
    const centroid = new THREE.Vector3(
      (tip.x + elbow.x + side.x) / 3,
      (tip.y + elbow.y + side.y) / 3,
      5,
    )
    const hit = pickAtCentroid(scene, centroid.setZ(-5))
    expect(hit?.partId).toBe('part-arm')
    expect(hit?.faceId).toBe('f-seam')
    // Between keys the f-front triangle has moved off rest and picks there.
    scene.applyPose(doc, overridesAt(doc, 12))
    const midFrame = scene.getEvaluatedSkinFrame('part-arm')!
    const mTip = midFrame.sourceWorld.get('v-tip')!
    const mElbow = midFrame.sourceWorld.get('v-elbow')!
    const mBase = midFrame.sourceWorld.get('v-base')!
    const midHit = pickAtCentroid(scene, new THREE.Vector3(
      (mTip.x + mElbow.x + mBase.x) / 3, (mTip.y + mElbow.y + mBase.y) / 3, -5,
    ))
    expect(midHit?.faceId).toBe('f-front')
    scene.applyPose(doc, overridesAt(doc, 24))

    // Measured bounds follow the bent surface, not rest.
    const bentBounds = scene.getPartWorldBounds('part-arm')!
    // Bent bounds differ from rest bounds (rest minX=0, tip at (0,2)).
    expect(bentBounds.min.x).toBeCloseTo(-0.5, 3)
    expect(bentBounds.max.x).toBeCloseTo(1, 3)
    expect(bentBounds.max.y).toBeCloseTo(2, 3) // fully-elbow side vertex (0,2)
    closeVec(frame!.boundsWorld!.max, 1, 2, 0)
    closeVec(frame!.boundsWorld!.min, -0.5, 0, 0)

    // Attached rigid cuff follows the elbow joint through the rigid path.
    const bentCuff = scene.getPartWorldBounds('cuff')!
    expect(bentCuff.max.x).toBeCloseTo(-0.5, 3)
    expect(Math.abs(bentCuff.min.y - 1)).toBeLessThan(0.05)
    expect(scene.getEvaluatedSkinFrame('cuff')).toBeNull()
    expect(scene.skinEvaluationReport().skinnedPartIds).toEqual(['part-arm'])

    // Scrub back: cuff and bounds return with the rest pose together.
    scene.applyPose(doc, overridesAt(doc, 0))
    expect(scene.getPartWorldBounds('part-arm')!.max.y).toBeCloseTo(2, 4)
    expect(scene.getPartWorldBounds('cuff')!.max.y).toBeCloseTo(1.7, 3)
    scene.dispose()
  })

  it('hit IDs/positions agree with the S2 oracle at rest, bent and between keys', () => {
    const doc = boundArmDocument()
    const rows = doc.skins![0]!.rows.map((r) => ({
      vertexId: r.vertexId,
      influences: r.influences.map((i) => ({ bindingName: i.joint, weight: i.weight })),
    }))
    const plan = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [] })
    expect(plan.ok).toBe(true)
    const scene = new DocumentScene({ instanceBatching: false })
    for (const frameNo of [0, 6, 12, 18, 24]) {
      scene.sync(doc, overridesAt(doc, frameNo))
      const evaluated = scene.getEvaluatedSkinFrame('part-arm')!
      const oracle = plan.evaluateAtFrame!(frameNo).buffers!
      for (const vertexId of ['v-base', 'v-elbow', 'v-tip', 'v-side']) {
        const got = evaluated.sourceWorld.get(vertexId)!
        const want = oracle.sourcePositions.get(vertexId)!
        closeVec(got, want.x, want.y, want.z)
      }
      // Triangle centroid pick resolves at every sample (f-seam at the
      // degenerate +90° keyframe, f-front elsewhere).
      const tip = evaluated.sourceWorld.get('v-tip')!
      const elbow = evaluated.sourceWorld.get('v-elbow')!
      const third = frameNo === 24
        ? evaluated.sourceWorld.get('v-side')!
        : evaluated.sourceWorld.get('v-base')!
      const hit = pickAtCentroid(scene, new THREE.Vector3((tip.x + elbow.x + third.x) / 3, (tip.y + elbow.y + third.y) / 3, -5))
      expect(hit?.faceId, `frame ${frameNo}`).toBe(frameNo === 24 ? 'f-seam' : 'f-front')
    }
    scene.dispose()
  })

  it('preserves UVs, face provenance and normalized normals while bent', () => {
    const doc = boundArmDocument()
    // Give f-front image UVs (uv edits never invalidate weights).
    const part = doc.parts[0]!
    const front = part.mesh.faces[0]!
    part.mesh.faces[0] = {
      ...front,
      textureId: front.textureId ?? 'tex-s4',
      uvs: [{ u: 0, v: 0 }, { u: 0.5, v: 0.5 }, { u: 1, v: 1 }],
    } as typeof front
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const restUvs = new Float32Array(
      (scene.getPartObject('part-arm')!.derived.geometry.getAttribute('uv') as THREE.BufferAttribute).array as Float32Array,
    )
    const restImage = scene.getPartObject('part-arm')!.derived.triangles[0]!.imageUvs

    scene.applyPose(doc, overridesAt(doc, 24))
    const partObject = scene.getPartObject('part-arm')!
    const bentUvs = (partObject.derived.geometry.getAttribute('uv') as THREE.BufferAttribute).array as Float32Array
    expect(Array.from(bentUvs)).toEqual(Array.from(restUvs))
    expect(partObject.derived.triangles[0]!.imageUvs).toEqual(restImage)
    expect(partObject.derived.triangles.map((t) => t.faceId)).toEqual(['f-front', 'f-seam'])

    // Lighting normals remain unit length; geometric normals agree per corner.
    const normals = (partObject.derived.geometry.getAttribute('normal') as THREE.BufferAttribute).array as Float32Array
    for (let i = 0; i < normals.length; i += 3) {
      const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!)
      expect(Math.abs(len - 1)).toBeLessThan(1e-4)
    }
    const geo = (partObject.derived.geometry.getAttribute('geometricNormal') as THREE.BufferAttribute)
      .array as Float32Array
    for (let t = 0; t < geo.length / 9; t += 1) {
      const a = [geo[t * 9]!, geo[t * 9 + 1]!, geo[t * 9 + 2]!]
      const b = [geo[t * 9 + 3]!, geo[t * 9 + 4]!, geo[t * 9 + 5]!]
      expect(a).toEqual(b)
    }
    // Pick UV is image-space and lies inside the authored triangle
    // (between keys, where f-front is non-degenerate).
    scene.applyPose(doc, overridesAt(doc, 12))
    const frame = scene.getEvaluatedSkinFrame('part-arm')!
    const tip = frame.sourceWorld.get('v-tip')!
    const elbow = frame.sourceWorld.get('v-elbow')!
    const base = frame.sourceWorld.get('v-base')!
    const hit = pickAtCentroid(scene, new THREE.Vector3((tip.x + elbow.x + base.x) / 3, (tip.y + elbow.y + base.y) / 3, -5))
    expect(hit?.faceId).toBe('f-front')
    expect(hit?.uv).not.toBeNull()
    expect(hit!.uv!.u).toBeGreaterThanOrEqual(0)
    expect(hit!.uv!.u).toBeLessThanOrEqual(1)
    scene.dispose()
  })

  it('seam twins share evaluated positions but keep distinct provenance', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    const partObject = scene.getPartObject('part-arm')!
    const front = partObject.derived.triangles.filter((t) => t.faceId === 'f-front')
    const seam = partObject.derived.triangles.filter((t) => t.faceId === 'f-seam')
    expect(front).toHaveLength(1)
    expect(seam).toHaveLength(1)
    // v-tip is corner 2 of f-front and corner 1 of f-seam: same bent position.
    const a = front[0]!.positions[2]!
    const b = seam[0]!.positions[1]!
    closeVec(a, b.x, b.y, b.z)
    closeVec(a, -0.5, 1.5)
    scene.dispose()
  })

  it('outlines and edge overlay follow the evaluated surface', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false, outlines: true })
    scene.sync(doc, overridesAt(doc, 24))
    const points = collectOutlineSegments(doc, new Set(), overridesAt(doc, 24))
    const hasBentTip = points.some((p) => Math.abs(p.x + 0.5) < 1e-4 && Math.abs(p.y - 1.5) < 1e-4)
    expect(hasBentTip).toBe(true)
    // Scene outline overlay geometry agrees (built from evaluated locals).
    expect(scene.getPartObject('part-arm')).toBeDefined()
    const outlineGeoms: Float32Array[] = []
    scene.outlineRoot.traverse((o) => {
      const mesh = o as THREE.LineSegments
      const attr = mesh.geometry?.getAttribute('position') as THREE.BufferAttribute | undefined
      if (attr !== undefined) outlineGeoms.push(attr.array as Float32Array)
    })
    const flat = outlineGeoms.flatMap((a) => Array.from(a))
    let found = false
    for (let i = 0; i < flat.length; i += 3) {
      if (Math.abs(flat[i]! + 0.5) < 1e-4 && Math.abs(flat[i + 1]! - 1.5) < 1e-4) found = true
    }
    expect(found).toBe(true)

    const overlay = new ModelEdgeOverlay()
    overlay.sync(doc, { poseOverrides: overridesAt(doc, 24) })
    expect(overlay.entryCount).toBe(1)
    let edgeFound = false
    overlay.root.traverse((o) => {
      const line = o as LineSegments2
      const attr = (line.geometry as THREE.BufferGeometry | undefined)?.attributes?.instanceStart as
        | THREE.InterleavedBufferAttribute | undefined
      if (attr === undefined) return
      const arr = attr.data.array as Float32Array
      for (let i = 0; i < arr.length; i += 3) {
        if (Math.abs(arr[i]! + 0.5) < 1e-4 && Math.abs(arr[i + 1]! - 1.5) < 1e-4) edgeFound = true
      }
    })
    expect(edgeFound).toBe(true)
    overlay.dispose()
    scene.dispose()
  })

  it('time jumps: one palette per rig/sample, typed cache hits on revisit, bounded LRU', () => {
    const doc = boundWithCuff()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const geometry = scene.getPartObject('part-arm')!.object.geometry
    const positionArray = (geometry.getAttribute('position') as THREE.BufferAttribute).array
    const baseline = scene.skinEvaluationReport()
    expect(baseline.paletteComputations).toBe(1) // one rig, one sample

    scene.applyPose(doc, overridesAt(doc, 24))
    scene.applyPose(doc, overridesAt(doc, 12))
    const mid = scene.skinEvaluationReport()
    expect(mid.misses).toBe(baseline.misses + 2)
    expect(mid.paletteComputations).toBe(baseline.paletteComputations + 2)

    // Jump back to a seen sample: cache hit, no new geometry.
    scene.applyPose(doc, overridesAt(doc, 24))
    const revisit = scene.skinEvaluationReport()
    expect(revisit.hits).toBe(mid.hits + 1)
    expect(revisit.misses).toBe(mid.misses)
    expect(scene.getPartObject('part-arm')!.object.geometry).toBe(geometry)
    expect((geometry.getAttribute('position') as THREE.BufferAttribute).array).toBe(positionArray)

    // Many distinct fractional samples: entries stay bounded, evictions occur.
    for (let i = 0; i < 160; i += 1) {
      scene.applyPose(doc, overridesAt(doc, i * 0.37))
    }
    const after = scene.skinEvaluationReport()
    expect(after.entries).toBeLessThanOrEqual(64)
    expect(after.evictions).toBeGreaterThan(0)
    // No geometry growth across scrubbing.
    expect(scene.getPartObject('part-arm')!.object.geometry).toBe(geometry)
    expect((geometry.getAttribute('position') as THREE.BufferAttribute).array).toBe(positionArray)
    expect(scene.partCount).toBe(2)
    scene.dispose()
    expect(scene.skinEvaluationReport().entries).toBe(0)
  })

  it('revision/rebind invalidation: new record or explicit invalidate drops stale frames', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    const before = scene.skinEvaluationReport()
    scene.invalidateSkinEvaluation('part-arm')
    scene.applyPose(doc, overridesAt(doc, 24))
    const afterInvalidate = scene.skinEvaluationReport()
    expect(afterInvalidate.misses).toBe(before.misses + 1)

    // A fresh document revision (new mesh/record identities) re-evaluates.
    const doc2 = boundArmDocument()
    scene.sync(doc2, overridesAt(doc2, 24))
    expect(scene.getEvaluatedSkinFrame('part-arm')!.sourceWorld.get('v-tip')!.x).toBeCloseTo(-0.5, 4)
    expect(scene.skinEvaluationReport().misses).toBeGreaterThan(afterInvalidate.misses)

    // Removing the skin (unbind plan) restores the rigid rest surface.
    const unbound = structuredClone(doc2) as ProjectDocument
    delete (unbound as { skins?: unknown }).skins
    scene.sync(unbound, overridesAt(unbound, 24))
    expect(scene.getEvaluatedSkinFrame('part-arm')).toBeNull()
    expect(scene.getPartObject('part-arm')!.skin).toBeUndefined()
    // Rest geometry restored: tip back at (0,2,0) in local triangles.
    const tipTri = scene.getPartObject('part-arm')!.derived.triangles[0]!
    closeVec(tipTri.positions[2]!, 0, 2)
    scene.dispose()
  })

  it('invalid persisted rest snapshot falls back to rigid path and is reported', () => {
    const doc = boundArmDocument()
    // Move the part after binding: stored rest snapshot no longer matches.
    doc.parts[0]!.position = { x: 3, y: 0, z: 0 }
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    expect(scene.skinEvaluationReport().invalidSkinnedPartIds).toEqual(['part-arm'])
    expect(scene.getEvaluatedSkinFrame('part-arm')).toBeNull()
    // Rigid path: rest local tip transformed by posed part matrix (offset +3).
    const tipTri = scene.getPartObject('part-arm')!.derived.triangles[0]!
    closeVec(tipTri.positions[2]!, 0, 2)
    scene.dispose()
  })

  it('nonidentity rest placement (offset before bind) evaluates against the oracle', () => {
    const doc = armDocument()
    doc.parts[0]!.position = { x: 2, y: 1, z: 0 }
    const plan = planSkinBind(doc, 'part-arm', armRows)
    const bound = applySkinBindPlan(doc, plan)
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(bound, overridesAt(bound, 24))
    const frame = scene.getEvaluatedSkinFrame('part-arm')!
    // Shoulder-bound base vertex carries the +2,+1 rest offset.
    closeVec(frame.sourceWorld.get('v-base')!, 3, 1)
    // Bent tip agrees with the independent S2 oracle at the offset rest.
    const oracle = createSkinPreviewPlan(bound, 'part-arm', armRows, { clipId: 'bend', frames: [] })
    const wantTip = oracle.evaluateAtFrame!(24).buffers!.sourcePositions.get('v-tip')!
    const gotTip = frame.sourceWorld.get('v-tip')!
    closeVec(gotTip, wantTip.x, wantTip.y, wantTip.z)
    // No double transform: applied world corner = posed matrix * local corner.
    const partObject = scene.getPartObject('part-arm')!
    partObject.object.updateMatrixWorld(true)
    const local = partObject.derived.triangles[0]!.positions[2]!
    const world = new THREE.Vector3(local.x, local.y, local.z).applyMatrix4(partObject.object.matrixWorld)
    closeVec({ x: world.x, y: world.y, z: world.z }, gotTip.x, gotTip.y, gotTip.z)
    scene.dispose()
  })

  it('mixed rigid/skinned scene: rigid parts keep existing path and bounds', () => {
    const doc = boundWithCuff()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const restCuffGeometry = scene.getPartObject('cuff')!.object.geometry
    const restCuffArray = (restCuffGeometry.getAttribute('position') as THREE.BufferAttribute).array
    scene.applyPose(doc, overridesAt(doc, 24))
    expect(scene.getPartObject('cuff')!.object.geometry).toBe(restCuffGeometry)
    expect((restCuffGeometry.getAttribute('position') as THREE.BufferAttribute).array).toBe(restCuffArray)
    expect(scene.skinEvaluationReport().skinnedPartIds).toEqual(['part-arm'])
    scene.dispose()
  })

  it('standalone evaluated source positions agree with scene evaluation', () => {
    const doc = boundArmDocument()
    const standalone = evaluatedSkinSourcePositions(doc, 'part-arm', overridesAt(doc, 24))!
    closeVec(standalone.world.get('v-tip')!, -0.5, 1.5)
    expect(standalone.boundsWorld!.max.y).toBeLessThan(2)
    expect(evaluatedSkinSourcePositions(doc, 'no-such-part')).toBeNull()
    const rigidDoc = armDocument()
    expect(evaluatedSkinSourcePositions(rigidDoc, 'part-arm', overridesAt(rigidDoc, 24))).toBeNull()
  })

  it('SkinEvaluationCache unit: LRU eviction, per-part invalidation, dispose', () => {
    const cache = new SkinEvaluationCache(2)
    const frame = (partId: string): EvaluatedSkinFrame => ({
      partId,
      positionsLocal: new Float32Array(0), normalsLocal: new Float32Array(0),
      geometricNormalsLocal: new Float32Array(0),
      sourceWorld: new Map(), sourceLocal: new Map(), boundsWorld: null,
      jointWorldPositions: [],
    })
    const a = cache.getOrCompute('p|a', () => frame('p'))
    expect(cache.getOrCompute('p|a', () => frame('p'))).toBe(a)
    cache.getOrCompute('p|b', () => frame('p'))
    cache.getOrCompute('p|c', () => frame('p'))
    expect(cache.stats).toMatchObject({ entries: 2, hits: 1, misses: 3, evictions: 1 })
    cache.invalidatePart('p')
    expect(cache.stats.entries).toBe(0)
    cache.getOrCompute('x|a', () => frame('x'))
    cache.dispose()
    expect(cache.stats.entries).toBe(0)
    expect(cache.disposed).toBe(true)
  })

  it('rig REST move after sync invalidates bind/cache (same objects, oracle agrees)', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    const beforeFrame = scene.getEvaluatedSkinFrame('part-arm')!
    const tipBefore = beforeFrame.sourceWorld.get('v-tip')!
    closeVec(tipBefore, -0.5, 1.5)
    const missesBefore = scene.skinEvaluationReport().misses
    const rigBefore = skinRigRestFingerprint(doc, 'part-arm')
    const standaloneBefore = evaluatedSkinSourcePositions(doc, 'part-arm', overridesAt(doc, 24))!

    // Move the elbow REST position in place (same objects). The clip
    // pose at frame 24 still keys position (0,1,0), so only the bind's
    // rest side changes — a stale cached bind serves the old tip.
    const elbow = doc.groups.find((g) => g.id === 'g-elbow')!
    elbow.position = { x: 0, y: 1.6, z: 0 }
    expect(skinRigRestFingerprint(doc, 'part-arm')).not.toBe(rigBefore)

    scene.sync(doc, overridesAt(doc, 24))
    const afterFrame = scene.getEvaluatedSkinFrame('part-arm')!
    expect(afterFrame).not.toBe(beforeFrame)
    expect(scene.skinEvaluationReport().misses).toBeGreaterThan(missesBefore)
    const tipAfter = afterFrame.sourceWorld.get('v-tip')!
    const dist = Math.hypot(tipAfter.x - tipBefore.x, tipAfter.y - tipBefore.y, tipAfter.z - tipBefore.z)
    expect(dist).toBeGreaterThan(0.01)
    // S2 oracle on the mutated document agrees with the scene (no stale serve).
    const persisted = persistedSkinBind(doc, 'part-arm')!
    expect(persisted.ok).toBe(true)
    const want = evaluateSkinCorners(persisted.bind!, doc, overridesAt(doc, 24))
      .sourcePositions.get('v-tip')!
    closeVec(tipAfter, want.x, want.y, want.z)
    const standaloneAfter = evaluatedSkinSourcePositions(doc, 'part-arm', overridesAt(doc, 24))!
    expect(standaloneAfter.key).not.toBe(standaloneBefore.key)
    closeVec(standaloneAfter.world.get('v-elbow')!, afterFrame.sourceWorld.get('v-elbow')!.x, afterFrame.sourceWorld.get('v-elbow')!.y)
    scene.dispose()
  })

  it('flat (non-smooth) faces use geometric normals at every corner; smooth faces keep corner blends', () => {
    // Bend about X (non-axis for the planar Z-normal fixture): weighted
    // corner normals visibly diverge across mixed-weight corners.
    const half = Math.PI / 8
    const bendX = new Map([['g-elbow', {
      position: { x: 0, y: 1, z: 0 },
      rotation: { x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) },
    }]])
    // Non-smooth default: f-front mixes shoulder-rigid, elbow-rigid and
    // 50/50 corners — weighted corner normals would diverge per corner.
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, bendX as never)
    const normals = (scene.getPartObject('part-arm')!.derived.geometry.getAttribute('normal') as THREE.BufferAttribute).array as Float32Array
    const geo = (scene.getPartObject('part-arm')!.derived.geometry.getAttribute('geometricNormal') as THREE.BufferAttribute).array as Float32Array
    for (let t = 0; t < 2; t += 1) {
      for (let c = 0; c < 3; c += 1) {
        const o = (t * 3 + c) * 3
        const go = t * 9
        expect(normals[o], `tri ${t} corner ${c} x`).toBeCloseTo(geo[go]!, 5)
        expect(normals[o + 1], `tri ${t} corner ${c} y`).toBeCloseTo(geo[go + 1]!, 5)
        expect(normals[o + 2], `tri ${t} corner ${c} z`).toBeCloseTo(geo[go + 2]!, 5)
      }
    }
    scene.dispose()

    // Smooth face: corner normals remain per-corner weighted blends.
    const smoothDoc = boundArmDocument()
    const part = smoothDoc.parts[0]!
    part.mesh.faces[0] = { ...part.mesh.faces[0]!, smoothShading: true } as typeof part.mesh.faces[0]
    const smoothScene = new DocumentScene({ instanceBatching: false })
    smoothScene.sync(smoothDoc, bendX as never)
    const sNormals = (smoothScene.getPartObject('part-arm')!.derived.geometry.getAttribute('normal') as THREE.BufferAttribute).array as Float32Array
    const c0 = [sNormals[0]!, sNormals[1]!, sNormals[2]!]
    const c2 = [sNormals[6]!, sNormals[7]!, sNormals[8]!]
    const drift = Math.hypot(c0[0] - c2[0], c0[1] - c2[1], c0[2] - c2[2])
    expect(drift).toBeGreaterThan(1e-3)
    smoothScene.dispose()
  })

  it('overlay reuses scene-shared provider: buffer identity across scrubs, one palette per sample, disposal', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    const overlay = new ModelEdgeOverlay({ skinProvider: scene.skinEvaluationProvider })
    overlay.sync(doc, { poseOverrides: overridesAt(doc, 24) })
    expect(overlay.entryCount).toBe(1)
    // Same pose already evaluated by the scene: frame cache hit, no new palette beyond the scene's.
    const afterFirst = scene.skinEvaluationReport()
    const line = (() => {
      let found: LineSegments2 | undefined
      overlay.root.traverse((o) => { if (o instanceof LineSegments2 && found === undefined) found = o })
      return found!
    })()
    const geometry = line.geometry
    const buffer = (geometry.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array as Float32Array
    const disposeSpy = vi.spyOn(geometry, 'dispose')

    for (const frameNo of [12, 0, 24, 6, 24]) {
      overlay.sync(doc, { poseOverrides: overridesAt(doc, frameNo) })
      let again: LineSegments2 | undefined
      overlay.root.traverse((o) => { if (o instanceof LineSegments2 && again === undefined) again = o })
      expect(again!.geometry).toBe(geometry)
      expect((again!.geometry.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array).toBe(buffer)
    }
    expect(disposeSpy).not.toHaveBeenCalled()
    const afterScrubs = scene.skinEvaluationReport()
    // Overlay scrubs to poses the scene already sampled are hits, not re-evaluation.
    expect(afterScrubs.hits).toBeGreaterThan(afterFirst.hits)
    // Bent tip content present in the reused buffer at frame 24.
    const hasBentTip = Array.from(buffer).some((_, i) => i % 3 === 0 && Math.abs(buffer[i]! + 0.5) < 1e-4)
    expect(hasBentTip).toBe(true)

    overlay.dispose()
    overlay.dispose()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    // Provider cache belongs to the scene: still alive until scene disposal.
    expect(scene.skinEvaluationReport().entries).toBeGreaterThan(0)
    scene.dispose()
    expect(scene.skinEvaluationReport().entries).toBe(0)
  })

  it('overlay bounds follow in-place deformed rewrite (no stale frustum clipping)', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const overlay = new ModelEdgeOverlay({ skinProvider: scene.skinEvaluationProvider })
    overlay.sync(doc, { poseOverrides: overridesAt(doc, 0) })
    let line: LineSegments2 | undefined
    overlay.root.traverse((o) => { if (o instanceof LineSegments2 && line === undefined) line = o })
    const geometry = line!.geometry as THREE.BufferGeometry & {
      boundingBox: THREE.Box3 | null; boundingSphere: THREE.Sphere | null
    }
    const restBox = geometry.boundingBox!.clone()
    const restSphere = geometry.boundingSphere!.clone()
    expect(restBox.min.x).toBeGreaterThanOrEqual(0)

    // Bent sample rewrites the SAME geometry buffer in place.
    overlay.sync(doc, { poseOverrides: overridesAt(doc, 24) })
    overlay.root.updateMatrixWorld(true)
    const box = geometry.boundingBox!
    const sphere = geometry.boundingSphere!
    expect(box.min.x).toBeCloseTo(-0.5, 3) // bent tip, not stale rest minX=0
    expect(box.min.x).toBeLessThan(restBox.min.x - 0.4)
    // Every rewritten instance endpoint lies inside the recomputed bounds.
    const arr = (geometry.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array as Float32Array
    for (let i = 0; i < arr.length; i += 3) {
      expect(arr[i]!).toBeGreaterThanOrEqual(box.min.x - 1e-6)
      expect(arr[i]!).toBeLessThanOrEqual(box.max.x + 1e-6)
      expect(arr[i + 1]!).toBeGreaterThanOrEqual(box.min.y - 1e-6)
      expect(arr[i + 1]!).toBeLessThanOrEqual(box.max.y + 1e-6)
    }
    expect(sphere.center.x).toBeLessThan(restSphere.center.x)
    // 3D clipping: a narrow frustum aimed only at the bent tip (x<-0.2)
    // intersects the new bounds but would miss the stale rest bounds.
    const camera = new THREE.PerspectiveCamera(12, 1, 0.1, 100)
    camera.position.set(-0.6, 1.5, 5)
    camera.lookAt(-0.6, 1.5, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    )
    const worldBox = box.clone().applyMatrix4(line!.matrixWorld)
    expect(frustum.intersectsBox(worldBox)).toBe(true)
    expect(frustum.intersectsBox(restBox.clone().applyMatrix4(line!.matrixWorld))).toBe(false)
    expect(frustum.intersectsObject(line!)).toBe(true)
    overlay.dispose()
    scene.dispose()
  })

  it('production wiring: ModelDisplayController + scene share one palette computation per sample', () => {
    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const controller = new ModelDisplayController({
      meshMode: 'solid-wireframe',
      skinProvider: scene.skinEvaluationProvider,
    })
    try {
      expect(controller.skinEvaluationProvider).toBe(scene.skinEvaluationProvider)
      const before = scene.skinEvaluationReport().paletteComputations
      // Overlay sample first at a pose the scene has not applied.
      controller.sync(doc, { meshMode: 'solid-wireframe', poseOverrides: overridesAt(doc, 24) })
      expect(controller.entryCount).toBe(1)
      // Scene applies the SAME sample: palette memo + frame cache shared.
      scene.applyPose(doc, overridesAt(doc, 24))
      const after = scene.skinEvaluationReport()
      expect(after.paletteComputations - before).toBe(1)
      // Repeat of same sample through both consumers: still no recompute.
      controller.sync(doc, { meshMode: 'solid-wireframe', poseOverrides: overridesAt(doc, 24) })
      scene.applyPose(doc, overridesAt(doc, 24))
      expect(scene.skinEvaluationReport().paletteComputations - before).toBe(1)
    } finally {
      controller.dispose()
      scene.dispose()
    }
  })

  it('coverage: bent cuff contacts arm bounds, rest-position ray misses, offscreen part still evaluates', () => {
    const doc = boundWithCuff()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 24))
    const armBounds = scene.getPartWorldBounds('part-arm')!
    const cuffBounds = scene.getPartWorldBounds('cuff')!
    expect(armBounds.intersectsBox(cuffBounds)).toBe(true)
    // Ray through the REST tip centroid must miss at the bent pose (no stale surface).
    const restHit = pickAtCentroid(scene, new THREE.Vector3(0.05, 1.95, -5))
    expect(restHit?.partId).not.toBe('part-arm')
    scene.dispose()

    // Offscreen far-away skinned part: evaluation + bounds still correct.
    const far = armDocument()
    far.parts[0]!.position = { x: 1000, y: 500, z: -200 }
    const plan = planSkinBind(far, 'part-arm', armRows)
    const boundFar = applySkinBindPlan(far, plan)
    const farScene = new DocumentScene({ instanceBatching: false })
    farScene.sync(boundFar, overridesAt(boundFar, 24))
    const farFrame = farScene.getEvaluatedSkinFrame('part-arm')!
    expect(farFrame.boundsWorld!.max.x).toBeGreaterThan(1000)
    expect(farScene.getPartWorldBounds('part-arm')!.max.x).toBeGreaterThan(1000)
    farScene.dispose()
  })

  it('leak loop: 50 sync/scrub/overlay/dispose cycles leave no monotonic cache or geometry growth', () => {
    const doc = boundArmDocument()
    const entrySamples: number[] = []
    const geometryAfterDispose: number[] = []
    for (let i = 0; i < 50; i += 1) {
      const scene = new DocumentScene({ instanceBatching: false })
      scene.sync(doc, overridesAt(doc, i % 25))
      const overlay = new ModelEdgeOverlay({ skinProvider: scene.skinEvaluationProvider })
      overlay.sync(doc, { poseOverrides: overridesAt(doc, (i * 7) % 25) })
      let disposedGeometries = 0
      overlay.root.traverse((o) => {
        if (o instanceof LineSegments2) disposedGeometries += 1
      })
      expect(disposedGeometries).toBe(2)
      overlay.dispose()
      expect(overlay.entryCount).toBe(0)
      const entries = scene.skinEvaluationReport().entries
      expect(entries).toBeLessThanOrEqual(64)
      entrySamples.push(entries)
      scene.dispose()
      expect(scene.skinEvaluationReport().entries).toBe(0)
      geometryAfterDispose.push(overlay.entryCount)
    }
    // No growth trend: last cycle within the first cycle's cache footprint bound.
    expect(Math.max(...entrySamples)).toBeLessThanOrEqual(64)
    expect(geometryAfterDispose.every((n) => n === 0)).toBe(true)
  })

  it('perf comparison (recorded, not asserted): rigid vs skinned scrub + palette counts', () => {
    const COUNT = 120
    const rigidDoc = armDocument() // same scene content, no skins
    const rigid = new DocumentScene({ instanceBatching: false })
    rigid.sync(rigidDoc, overridesAt(rigidDoc, 0))
    let t0 = performance.now()
    for (let i = 0; i < COUNT; i += 1) rigid.applyPose(rigidDoc, overridesAt(rigidDoc, (i / COUNT) * 24))
    const rigidMs = performance.now() - t0
    rigid.dispose()

    const doc = boundArmDocument()
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(doc, overridesAt(doc, 0))
    const afterSync = scene.skinEvaluationReport()
    t0 = performance.now()
    for (let i = 0; i < COUNT; i += 1) scene.applyPose(doc, overridesAt(doc, (i / COUNT) * 24))
    const distinctMs = performance.now() - t0
    const afterDistinct = scene.skinEvaluationReport()
    t0 = performance.now()
    // Reverse revisit: the 64 most recent frames are still cache-resident.
    for (let i = COUNT - 1; i >= 0; i -= 1) scene.applyPose(doc, overridesAt(doc, (i / COUNT) * 24))
    const revisitMs = performance.now() - t0
    const afterRevisit = scene.skinEvaluationReport()
    // Honest accounting: one palette per DISTINCT sampled frame. Frame 0 of
    // the scrub equals the sync sample, so the provider memo serves it
    // (COUNT-1 new computations); no per-vertex/per-part palettes.
    expect(afterDistinct.paletteComputations - afterSync.paletteComputations).toBe(COUNT - 1)
    expect(afterRevisit.hits - afterDistinct.hits).toBe(64)
    expect(afterRevisit.misses - afterDistinct.misses).toBe(COUNT - 64)
    // eslint-disable-next-line no-console
    console.info('SKIN_PERF', JSON.stringify({
      frames: COUNT,
      rigidApplyPoseMs: Number(rigidMs.toFixed(3)),
      skinnedDistinctMs: Number(distinctMs.toFixed(3)),
      skinnedRevisitMs: Number(revisitMs.toFixed(3)),
      paletteComputations: afterRevisit.paletteComputations,
      hits: afterRevisit.hits, misses: afterRevisit.misses, evictions: afterRevisit.evictions,
      vertices: doc.parts[0]!.mesh.vertices.length,
    }))
    scene.dispose()
  })
})
