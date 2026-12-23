/**
 * X10 trial (lowpoly-modler-c6e1.10): Align (one-time socket fit) versus
 * Attach (fit + rigid reparent under the owning socket group, one undo).
 */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  socketOf,
  type GroupRecord,
  type ProjectDocument,
  type Quaternion,
  type Transform,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { EditorSession } from '../editor/session'
import { buildProp } from '../editor/propCatalog'
import { commitPropInsert, planPropInsert } from '../editor/propInsert'
import { reparentNodeToFollow } from '../editor/rigEdits'
import { createNodeLocalMatrix, createNodeWorldMatrix } from '../scene/sceneMath'
import { planSocketFit } from '../scene/socketFit'
import {
  applyPropSocketAttach,
  applyPropSocketAttachToPlan,
  applyPropSocketAttachment,
  findPropSocketAttachments,
  propSocketAttachAvailability,
  propSocketAttachEdit,
  propSocketPlacementNotes,
} from './propPlacementSockets'

const qY = (degrees: number): Quaternion => {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}
const IDENTITY_Q: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const transform = (overrides: Partial<Transform> = {}): Transform => ({
  ...createIdentityTransform(),
  ...overrides,
})
const key = (frame: number, position: Transform['position'], rotation: Quaternion): PoseKey => ({
  frame, position, rotation,
})
const socket = (
  id: string,
  parentGroupId: string | null,
  role: 'mount' | 'hitch',
  overrides: Partial<Transform> = {},
): GroupRecord =>
  createGroup({
    id,
    name: id,
    parentGroupId,
    transform: transform(overrides),
    extras: { socket: { version: 1 as const, name: id, role } },
  })
const part = (id: string, parentGroupId: string): ProjectDocument['parts'][number] =>
  createPart({
    id,
    name: id,
    parentGroupId,
    transform: transform(),
    mesh: createBoxMesh({ idPrefix: id }),
  })

/**
 * Palm joint (keyed, rotY 0→90) carrying the mount socket; two hitch
 * handles (A, B) and a keyed wheel, all at scene root.
 */
function scene(options: { palmScale?: Transform['scale'] } = {}): ProjectDocument {
  const wheelRest = { x: -1, y: 2, z: 0 }
  const clip: AnimationClip = {
    id: 'clip-main',
    name: 'Main',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'palm',
        keys: [
          key(0, { x: 0, y: 0, z: 0 }, IDENTITY_Q),
          key(24, { x: 0, y: 0, z: 0 }, qY(90)),
        ],
      },
      {
        nodeId: 'wheel',
        keys: [key(0, wheelRest, IDENTITY_Q), key(24, wheelRest, qY(90))],
      },
    ],
  }
  return createProject({
    groups: [
      createGroup({
        id: 'palm',
        name: 'Palm',
        transform: transform(
          options.palmScale ? { scale: options.palmScale } : {},
        ),
      }),
      socket('socket-hand', 'palm', 'mount', { position: { x: 0, y: 1, z: 0 } }),
      createGroup({
        id: 'handle-a',
        name: 'Handle A',
        transform: transform({ position: { x: -3, y: 0, z: 0 } }),
      }),
      socket('socket-a', 'handle-a', 'hitch', { position: { x: 0, y: 0.5, z: 0 } }),
      createGroup({
        id: 'handle-b',
        name: 'Handle B',
        transform: transform({ position: { x: 3, y: 1, z: 0 } }),
      }),
      socket('socket-b', 'handle-b', 'hitch', { position: { x: 0, y: 0.5, z: 0 } }),
      createGroup({
        id: 'wheel',
        name: 'Wheel',
        transform: transform({ position: wheelRest }),
      }),
      socket('socket-wheel', 'wheel', 'hitch'),
    ],
    parts: [
      part('part-palm', 'palm'),
      part('part-socket-hand', 'socket-hand'),
      part('part-a', 'handle-a'),
      part('part-b', 'handle-b'),
      part('part-wheel', 'wheel'),
    ],
    clips: [clip],
  })
}

const optsA = {
  movingRootId: 'handle-a',
  movingSocketId: 'socket-a',
  targetSocketId: 'socket-hand',
}
const optsB = {
  movingRootId: 'handle-b',
  movingSocketId: 'socket-b',
  targetSocketId: 'socket-hand',
}

function nodeOf(document: ProjectDocument, id: string) {
  const node =
    document.groups.find((g) => g.id === id) ??
    document.parts.find((p) => p.id === id)
  if (node === undefined) throw new Error(`missing ${id}`)
  return node
}

/** World matrix of `nodeId` sampled at `frame` of the document's first clip. */
function worldAt(document: ProjectDocument, nodeId: string, frame: number): THREE.Matrix4 {
  const clip = document.clips[0]!
  const poses = sampleClipPose(resolveClipTracks(document, clip), frame)
  return createNodeWorldMatrix(nodeOf(document, nodeId), document, poses)
}

/**
 * Test-local one-time align (the prod Align paths are `snap-sockets` and
 * `applyPropSocketAttachment`; there is no committed-document align API).
 */
function alignOnce(
  document: ProjectDocument,
  opts: { movingRootId: string; movingSocketId: string; targetSocketId: string },
): ProjectDocument {
  const fit = planSocketFit({ ...document, clips: [] }, opts)
  if (!fit.ok) throw new Error(fit.message)
  const pose = {
    position: fit.plan.position,
    rotation: fit.plan.rotation,
    scale: fit.plan.scale,
  }
  return {
    ...document,
    groups: document.groups.map((g) => (g.id === opts.movingRootId ? { ...g, ...pose } : g)),
    parts: document.parts.map((p) => (p.id === opts.movingRootId ? { ...p, ...pose } : p)),
  }
}

function expectMatricesClose(
  actual: THREE.Matrix4,
  expected: THREE.Matrix4,
  tolerance = 1e-6,
): void {
  for (let index = 0; index < 16; index += 1) {
    const difference = Math.abs(actual.elements[index] - expected.elements[index])
    if (difference > tolerance * Math.max(1, Math.abs(expected.elements[index]))) {
      throw new Error(`matrix element ${index}: ${actual.elements[index]} vs ${expected.elements[index]}`)
    }
  }
}

describe('X10 align vs attach', () => {
  it('aligns free placement one-time: pose exactly mated, parent unchanged, later palm pose does not move it', () => {
    const document = scene()
    const alignedDocument = alignOnce(document, optsA)
    expect(nodeOf(alignedDocument, 'handle-a').parentGroupId).toBeNull()
    // Surface-aligned exactness on the rest document.
    const refit = planSocketFit({ ...alignedDocument, clips: [] }, optsA)
    expect(refit.ok).toBe(true)
    if (refit.ok) {
      expect(refit.residual.distanceM).toBeLessThan(1e-6)
      expect(refit.residual.angleDegrees).toBeLessThan(1e-4)
    }
    // Palm poses at frame 24; the aligned handle stays at its rest world.
    const rest = createNodeWorldMatrix(nodeOf(alignedDocument, 'handle-a'), alignedDocument)
    expectMatricesClose(worldAt(alignedDocument, 'handle-a', 24), rest)
  })

  it('demo: aligned A stays, attached B follows the palm, relatively rigid', () => {
    const document = scene()
    const alignedADocument = alignOnce(document, optsA)
    const attachedB = applyPropSocketAttach(alignedADocument, optsB)
    expect(attachedB.ok).toBe(true)
    if (!attachedB.ok) return
    const doc = attachedB.document
    expect(attachedB.owningGroupId).toBe('socket-hand')
    expect(nodeOf(doc, 'handle-b').parentGroupId).toBe('socket-hand')
    expect(nodeOf(doc, 'handle-a').parentGroupId).toBeNull()

    // Rest worlds preserved by both operations.
    expectMatricesClose(
      worldAt(doc, 'handle-a', 0),
      createNodeWorldMatrix(nodeOf(alignedADocument, 'handle-a'), alignedADocument),
    )
    expectMatricesClose(
      worldAt(doc, 'handle-b', 0),
      createNodeWorldMatrix(nodeOf(doc, 'handle-b'), doc),
    )

    // Frame 24: palm rotated 90°. A unchanged; B moved with the palm and
    // its transform relative to the owning socket group is unchanged.
    expectMatricesClose(
      worldAt(doc, 'handle-a', 24),
      createNodeWorldMatrix(nodeOf(alignedADocument, 'handle-a'), alignedADocument),
    )
    const rel0 = worldAt(doc, 'socket-hand', 0).clone().invert().multiply(worldAt(doc, 'handle-b', 0))
    const rel24 = worldAt(doc, 'socket-hand', 24).clone().invert().multiply(worldAt(doc, 'handle-b', 24))
    expectMatricesClose(rel24, rel0)
    // …and B really moved (not just numerically different).
    const moved = worldAt(doc, 'handle-b', 24).elements
      .reduce((sum, v, i) => sum + Math.abs(v - worldAt(doc, 'handle-b', 0).elements[i]!), 0)
    expect(moved).toBeGreaterThan(0.1)
  })

  it('attach is one undo step restoring original parent and transform', () => {
    const session = new EditorSession(scene())
    const before = session.document
    expect(session.apply(propSocketAttachEdit(optsB))).toBe(true)
    expect(nodeOf(session.document, 'handle-b').parentGroupId).toBe('socket-hand')
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(before)
    expect(nodeOf(session.document, 'handle-b').parentGroupId).toBeNull()
    expect(session.canUndo).toBe(false)
  })

  it('lock policy (F2): part-precise refusals naming the side and part; unrelated locks pass', () => {
    const document = scene()
    // (a) moving descendant part locked (UI-style part id).
    const movingPart = applyPropSocketAttach(document, {
      ...optsB,
      lockedNodeIds: new Set(['part-b']),
    })
    expect(movingPart.ok).toBe(false)
    if (!movingPart.ok) {
      expect(movingPart.code).toBe('locked')
      expect(movingPart.message).toBe('Moving assembly part "part-b" is locked.')
    }
    // (a′) group-id lock expands to its descendant parts.
    const movingGroup = applyPropSocketAttach(document, {
      ...optsB,
      lockedNodeIds: new Set(['handle-b']),
    })
    expect(movingGroup.ok).toBe(false)
    if (!movingGroup.ok) {
      expect(movingGroup.message).toBe('Moving assembly part "part-b" is locked.')
    }
    // (b) target socket descendant part locked.
    const targetPart = applyPropSocketAttach(document, {
      ...optsB,
      lockedNodeIds: new Set(['part-socket-hand']),
    })
    expect(targetPart.ok).toBe(false)
    if (!targetPart.ok) {
      expect(targetPart.code).toBe('locked')
      expect(targetPart.message).toBe(
        'Target socket part "part-socket-hand" is locked.',
      )
    }
    // (b′) ancestor group lock expands into the socket subtree.
    expect(propSocketAttachAvailability(document, {
      ...optsB,
      lockedNodeIds: new Set(['palm']),
    })).toMatchObject({
      available: false,
      owningGroupId: null,
      reason: 'Target socket part "part-socket-hand" is locked.',
    })
    // Unrelated locked parts elsewhere do not block attach.
    for (const lockedId of ['part-a', 'part-wheel', 'part-palm']) {
      const ok = applyPropSocketAttach(document, {
        ...optsB,
        lockedNodeIds: new Set([lockedId]),
      })
      expect(ok.ok, lockedId).toBe(true)
    }
  })

  it('refuses wrong fit and unknown sockets with reasons, input untouched', () => {
    const document = scene()
    const before = structuredClone(document)
    const mismatch = applyPropSocketAttach(document, {
      movingRootId: 'handle-a',
      movingSocketId: 'socket-a',
      targetSocketId: 'socket-wheel',
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.code).toBe('role-mismatch')

    const unknown = applyPropSocketAttach(document, {
      ...optsB,
      targetSocketId: 'socket-missing',
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.message).toMatch(/no longer exists/)
    expect(document).toEqual(before)
  })

  it('refuses negative-scaling (mirrored) owning frames without shear corruption', () => {
    const document = scene({ palmScale: { x: -1, y: 1, z: 1 } })
    const before = structuredClone(document)
    const result = applyPropSocketAttach(document, optsB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('transform-not-representable')
    expect(document).toEqual(before)
  })

  it('refuses a keyed wheel when the frame conversion needs non-uniform scale', () => {
    const document = scene({ palmScale: { x: 2, y: 1, z: 1 } })
    const result = applyPropSocketAttach(document, {
      movingRootId: 'wheel',
      movingSocketId: 'socket-wheel',
      targetSocketId: 'socket-hand',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('not-representable')
      expect(result.message).toMatch(/preserving motion/)
    }
  })

  it('reparent failure is atomic: session document unchanged, no undo entry', () => {
    const document = scene({ palmScale: { x: -1, y: 1, z: 1 } })
    const session = new EditorSession(document)
    expect(() => session.apply(propSocketAttachEdit(optsB))).toThrow()
    expect(session.document).toBe(document)
    expect(session.canUndo).toBe(false)
  })

  it('refuses cyclic attach (owning group inside the moving subtree)', () => {
    const document = scene()
    const result = applyPropSocketAttach(document, {
      movingRootId: 'palm',
      movingSocketId: 'socket-hand',
      targetSocketId: 'socket-hand',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('cyclic')
      expect(result.message).toMatch(/descendant of itself/)
    }
  })

  it('local wheel spin after attach: parent motion applies exactly once, spin stays local', () => {
    const document = scene()
    const attached = applyPropSocketAttach(document, {
      movingRootId: 'wheel',
      movingSocketId: 'socket-wheel',
      targetSocketId: 'socket-hand',
    })
    expect(attached.ok).toBe(true)
    if (!attached.ok) return
    const doc = attached.document
    // Frame 0: rest world preserved (palm identity, wheel identity key).
    expectMatricesClose(worldAt(doc, 'wheel', 0), worldAt(document, 'wheel', 0))
    // Frame 24: palm rotY90 × wheel local key rotY90 = rotY180 total —
    // one hierarchy composition, no double application of either motion.
    const world24 = worldAt(doc, 'wheel', 24)
    const position = new THREE.Vector3()
    const rotation = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    world24.decompose(position, rotation, scale)
    const angleY = 2 * Math.acos(Math.min(1, Math.abs(rotation.w))) * 180 / Math.PI
    expect(Math.abs(angleY - 180)).toBeLessThan(1e-3)
    // Relative to the owning socket, the wheel carries exactly its local key.
    const relative = worldAt(doc, 'socket-hand', 24).clone().invert().multiply(world24)
    const relPos = new THREE.Vector3()
    const relRot = new THREE.Quaternion()
    const relScale = new THREE.Vector3()
    relative.decompose(relPos, relRot, relScale)
    const relAngle = 2 * Math.acos(Math.min(1, Math.abs(relRot.w))) * 180 / Math.PI
    expect(Math.abs(relAngle - 90)).toBeLessThan(1e-3)
    // Converted keys live on the wheel root track; palm track untouched.
    const wheelTrack = doc.clips[0]!.tracks.find((t) => t.nodeId === 'wheel')!
    expect(wheelTrack.keys).toHaveLength(2)
    expect(doc.clips[0]!.tracks.find((t) => t.nodeId === 'palm')).toEqual(
      document.clips[0]!.tracks.find((t) => t.nodeId === 'palm'),
    )
  })

  it('independent copies: attaching one handle to a socket leaves the aligned twin untouched', () => {
    const document = scene()
    const alignedBDocument = alignOnce(alignOnce(document, optsA), optsB)
    const attachedB = applyPropSocketAttach(alignedBDocument, optsB)
    expect(attachedB.ok).toBe(true)
    if (!attachedB.ok) return
    const doc = attachedB.document
    expect(nodeOf(doc, 'handle-a')).toEqual(nodeOf(alignedBDocument, 'handle-a'))
    expectMatricesClose(worldAt(doc, 'handle-a', 24), worldAt(doc, 'handle-a', 0))
  })

  it('availability reports the owning group when attach is legal', () => {
    const document = scene()
    expect(propSocketAttachAvailability(document, optsB)).toEqual({
      available: true,
      owningGroupId: 'socket-hand',
      reason: null,
    })
  })

  // --- F3 committed branch probes ------------------------------------------

  it('F3 descendant-keyed prop (unkeyed root): clips deep-equal preserved, world follows, joint still spins locally', () => {
    const base = scene()
    const joint = createGroup({
      id: 'handle-b-joint',
      name: 'handle-b-joint',
      parentGroupId: 'handle-b',
      transform: transform({ position: { x: 0, y: 0.2, z: 0 } }),
    })
    const jointRest = { x: 0, y: 0.2, z: 0 }
    const document: ProjectDocument = {
      ...base,
      groups: [...base.groups, joint],
      parts: [...base.parts, part('part-b-joint', 'handle-b-joint')],
      clips: [{
        ...base.clips[0]!,
        tracks: [
          ...base.clips[0]!.tracks,
          {
            nodeId: 'handle-b-joint',
            keys: [key(0, jointRest, IDENTITY_Q), key(24, jointRest, qY(90))],
          },
        ],
      }],
    }
    const attached = applyPropSocketAttach(document, optsB)
    expect(attached.ok).toBe(true)
    if (!attached.ok) return
    const doc = attached.document
    // Unkeyed root: every authored clip is preserved deep-equal.
    expect(doc.clips).toEqual(document.clips)
    // Root follows the palm rigidly…
    const rel0 = worldAt(doc, 'socket-hand', 0).clone().invert().multiply(worldAt(doc, 'handle-b', 0))
    const rel24 = worldAt(doc, 'socket-hand', 24).clone().invert().multiply(worldAt(doc, 'handle-b', 24))
    expectMatricesClose(rel24, rel0)
    // …and the descendant joint still spins in its local frame.
    const jointRel0 = worldAt(doc, 'handle-b', 0).clone().invert().multiply(worldAt(doc, 'handle-b-joint', 0))
    const jointRel24 = worldAt(doc, 'handle-b', 24).clone().invert().multiply(worldAt(doc, 'handle-b-joint', 24))
    const spin = jointRel0.clone().invert().multiply(jointRel24)
    const spinQ = new THREE.Quaternion()
    spin.decompose(new THREE.Vector3(), spinQ, new THREE.Vector3())
    const spinAngle = 2 * Math.acos(Math.min(1, Math.abs(spinQ.w))) * 180 / Math.PI
    expect(Math.abs(spinAngle - 90)).toBeLessThan(1e-3)
  })

  it('F3 keyed scale keys on the wheel root convert exactly (translation-only frame)', () => {
    const base = scene()
    const wheelRest = { x: -1, y: 2, z: 0 }
    const scaled: PoseKey[] = [
      { frame: 0, position: wheelRest, rotation: IDENTITY_Q, scale: { x: 2, y: 2, z: 2 } },
      { frame: 24, position: wheelRest, rotation: qY(90), scale: { x: 3, y: 3, z: 3 } },
    ]
    const document: ProjectDocument = {
      ...base,
      clips: [{
        ...base.clips[0]!,
        tracks: base.clips[0]!.tracks.map((t) =>
          t.nodeId === 'wheel' ? { nodeId: 'wheel', keys: scaled } : t),
      }],
    }
    const attached = applyPropSocketAttach(document, {
      movingRootId: 'wheel',
      movingSocketId: 'socket-wheel',
      targetSocketId: 'socket-hand',
    })
    expect(attached.ok).toBe(true)
    if (!attached.ok) return
    const doc = attached.document
    const converted = doc.clips[0]!.tracks.find((t) => t.nodeId === 'wheel')!.keys
    // Conversion C = inv(socket-hand rest world) * I = translation (0,-1,0),
    // rotation identity, scale 1: positions shift, rotations/scales pass through.
    expect(converted[0]!.position).toEqual({ x: -1, y: 1, z: 0 })
    expect(converted[0]!.scale).toEqual({ x: 2, y: 2, z: 2 })
    expect(converted[1]!.position).toEqual({ x: -1, y: 1, z: 0 })
    expect(converted[1]!.scale).toEqual({ x: 3, y: 3, z: 3 })
    expect(converted[1]!.rotation.y).toBeCloseTo(Math.SQRT1_2, 6)
    // World at frame 24 = owning socket world x converted local key, exactly.
    const relative = worldAt(doc, 'socket-hand', 24).clone().invert().multiply(worldAt(doc, 'wheel', 24))
    expectMatricesClose(
      relative,
      createNodeLocalMatrix(nodeOf(doc, 'wheel'), {
        position: converted[1]!.position,
        rotation: converted[1]!.rotation,
        scale: converted[1]!.scale,
      }),
    )
  })

  it('F3 animated OLD parent: drop semantics — only the new owning group moves the prop', () => {
    const base = scene()
    const document: ProjectDocument = {
      ...base,
      groups: [
        ...base.groups.map((g) =>
          g.id === 'handle-b' ? { ...g, parentGroupId: 'carrier' } : g),
        createGroup({ id: 'carrier', name: 'Carrier' }),
      ],
      clips: [{
        ...base.clips[0]!,
        tracks: [
          ...base.clips[0]!.tracks,
          {
            nodeId: 'carrier',
            keys: [
              key(0, { x: 0, y: 0, z: 0 }, IDENTITY_Q),
              key(24, { x: 0, y: 0, z: 0 }, qY(-90)),
            ],
          },
        ],
      }],
    }
    const attached = applyPropSocketAttach(document, optsB)
    expect(attached.ok).toBe(true)
    if (!attached.ok) return
    const doc = attached.document
    expect(nodeOf(doc, 'handle-b').parentGroupId).toBe('socket-hand')
    // Drop semantics: frame-24 world is exactly the NEW parent's pose
    // composed with the rest relative transform…
    const rel0 = worldAt(doc, 'socket-hand', 0).clone().invert()
      .multiply(worldAt(doc, 'handle-b', 0))
    const expectedNew = worldAt(doc, 'socket-hand', 24).clone().multiply(rel0)
    expectMatricesClose(worldAt(doc, 'handle-b', 24), expectedNew)
    // …and NOT the old carrier's counter-rotation applied to the rest pose.
    const expectedOld = worldAt(doc, 'carrier', 24).clone()
      .multiply(worldAt(doc, 'carrier', 0).clone().invert())
      .multiply(worldAt(doc, 'handle-b', 0))
    const drift = worldAt(doc, 'handle-b', 24).elements
      .reduce((sum, v, i) => sum + Math.abs(v - expectedOld.elements[i]!), 0)
    expect(drift).toBeGreaterThan(0.1)
  })

  it('F3 non-unit rest rotation on a keyed root is refused by reparentNodeToFollow', () => {
    const base = scene()
    const document: ProjectDocument = {
      ...base,
      groups: base.groups.map((g) =>
        g.id === 'wheel' ? { ...g, rotation: { x: 0, y: 2, z: 0, w: 0 } } : g),
    }
    expect(() => reparentNodeToFollow(document, 'wheel', 'socket-hand'))
      .toThrow(/not unit-length/)
    // Note: through applyPropSocketAttach the fit solve normalizes the
    // root rest rotation first, so this gate bites on direct reparenting.
  })

  // --- F1 insert flow with an animated hand target --------------------------

  it('F1 animated hand target: attach option offered (rest solve), insert-commit attaches and follows; align control stays', () => {
    const animated = animatedHandleBase()
    const plan = planPropInsert(animated, buildProp('right-grip-hand'), 'hand')
    const found = findPropSocketAttachments(plan)
    expect(found.unavailable.some((u) => /authored keys/.test(u.message))).toBe(false)
    expect(found.attachments).toHaveLength(1)
    const option = found.attachments[0]!

    // Align control: one-time commit; posing the hand later does not move it.
    const alignSession = new EditorSession(animated)
    commitPropInsert(
      alignSession,
      applyPropSocketAttachment(
        planPropInsert(animated, buildProp('right-grip-hand'), 'hand'),
        option,
      ),
    )
    const alignRootId = plan.rootId
    expect(nodeOf(alignSession.document, alignRootId).parentGroupId).toBeNull()
    expectMatricesClose(
      worldAt(alignSession.document, alignRootId, 24),
      createNodeWorldMatrix(nodeOf(alignSession.document, alignRootId), alignSession.document),
    )

    // Attach: same rest solve through applyPropSocketAttachToPlan, then
    // rigid reparent — verify the commit uses it (not a keyed refusal).
    const attachSession = new EditorSession(animated)
    const attachPlan = planPropInsert(animated, buildProp('right-grip-hand'), 'hand')
    const attached = applyPropSocketAttachToPlan(attachPlan, {
      movingSocketId: option.movingSocketId,
      targetSocketId: option.targetSocketId,
    })
    expect(attached.ok).toBe(true)
    if (!attached.ok || attached.plan === undefined) return
    commitPropInsert(attachSession, attached.plan)
    expect(nodeOf(attachSession.document, attachPlan.rootId).parentGroupId)
      .toBe(option.targetSocketId)
    const rel0 = worldAt(attachSession.document, option.targetSocketId, 0).clone().invert()
      .multiply(worldAt(attachSession.document, attachPlan.rootId, 0))
    const rel24 = worldAt(attachSession.document, option.targetSocketId, 24).clone().invert()
      .multiply(worldAt(attachSession.document, attachPlan.rootId, 24))
    expectMatricesClose(rel24, rel0)
    // One commit = one undo back to the animated base.
    expect(attachSession.undo()).toBe(true)
    expect(attachSession.document).toEqual(animated)
    expect(attachSession.canUndo).toBe(false)
  })

  it('F1 placement notes: locked animated target is never silently absent', () => {
    const animated = animatedHandleBase()
    const plan = planPropInsert(animated, buildProp('right-grip-hand'), 'hand')
    const lockedPartId = animated.parts[0]!.id
    const found = findPropSocketAttachments(plan, new Set([lockedPartId]))
    expect(found.attachments).toEqual([])
    const notes = propSocketPlacementNotes(found, null, null)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('unavailable')
    expect(notes[0]).toContain('Target assembly is locked.')
    // Selected option with an attach refusal surfaces that refusal.
    expect(
      propSocketPlacementNotes(found, 'socket-x', 'Target socket part "y" is locked.'),
    ).toEqual(['Attach unavailable: Target socket part "y" is locked.'])
    // Selected option without refusal: no notes.
    expect(propSocketPlacementNotes(found, 'socket-x', null)).toEqual([])
  })
})

/** Catalog handle base with its socket's top assembly keyed (rotY 0→90). */
function animatedHandleBase(): ProjectDocument {
  const base = buildProp('handle')
  let root = base.groups.find((g) => socketOf(g) !== null)!
  for (;;) {
    const parent = root.parentGroupId === null
      ? undefined
      : base.groups.find((g) => g.id === root.parentGroupId)
    if (parent === undefined) break
    root = parent
  }
  return {
    ...base,
    clips: [{
      id: 'clip-handle',
      name: 'Handle',
      endFrame: 24,
      loop: false,
      tracks: [{
        nodeId: root.id,
        keys: [
          { frame: 0, position: root.position, rotation: root.rotation },
          { frame: 24, position: root.position, rotation: qY(90) },
        ],
      }],
    }],
  }
}
