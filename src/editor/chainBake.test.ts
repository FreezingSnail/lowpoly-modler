import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { createProject, createGroup, createPart, createIdentityTransform } from './document'
import { EditorSession } from './session'
import { clipPoseOverrides } from './animationPose'
import { planChainBake, type ChainRequest } from './chainBake'
import { bakeTargetKeysEdit, targetBakeSetKeyCommands } from './animationTargetEdits'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

const vec = (x: number, y: number, z = 0) => ({ x, y, z })
const base = createIdentityTransform()
function assembly() {
  const parent = createGroup({ id: 'stand', name: 'Stand' })
  parent.position = vec(0, 0, 1)
  const root = createGroup({ id: 'upper', name: 'Upper', parentGroupId: parent.id })
  root.pivot = vec(0.1, 0)
  const joint = createGroup({ id: 'lower', name: 'Lower', parentGroupId: root.id })
  joint.position = vec(1.1, 0)
  const tip = createPart({ id: 'tool', name: 'Tool', parentGroupId: joint.id })
  tip.position = vec(1, 0)
  tip.scale = vec(2, 1, 1)
  tip.pivot = vec(0.1, 0.2)
  return createProject({ groups: [parent, root, joint], parts: [tip], clips: [
    { id: 'reach', name: 'Reach', endFrame: 24, loop: false, tracks: [
      { nodeId: parent.id, keys: [
        { frame: 0, rotation: base.rotation, position: vec(0, 0, 1) },
        { frame: 14, rotation: base.rotation, position: vec(0.4, 0, 1) },
      ] },
    ] },
  ] })
}
const request: ChainRequest = {
  rootId: 'upper', jointId: 'lower', tipId: 'tool', clipId: 'reach',
  startFrame: 0, endFrame: 14, pole: vec(0, 2, 1), target: null, offset: vec(0, 0),
}
function world(doc: ReturnType<typeof assembly>, at: number) {
  return createNodeWorldMatrix(doc.parts[0], doc, clipPoseOverrides(doc, doc.clips[0], at))
}
describe('document target baking', () => {
  it('holds a pivot while its ancestor moves, preserves source tracks and round trips atomically', () => {
    const session = new EditorSession(assembly())
    const before = session.document
    const plan = planChainBake(before, session.revision, request)
    expect(plan.frameCount).toBe(15)
    expect(session.document).toBe(before)
    session.apply(bakeTargetKeysEdit(plan, session.revision))
    const saved = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(saved.clips[0].tracks[0]).toEqual(before.clips[0].tracks[0])
    for (let i = 0; i <= 14; i++) {
      const point = new Vector3(0.1, 0.2, 0).applyMatrix4(world(saved, i))
      expect(point.distanceTo(new Vector3(2, 0, 1))).toBeLessThan(0.001)
    }
    expect(() => session.apply(bakeTargetKeysEdit(plan, session.revision))).toThrow(/stale/)
    session.undo()
    expect(session.document).toEqual(before)
    expect(session.redo()).toBe(true)
  })
  it('lands an offset tip at frame 14 using ordinary DSL keys, without translating the attachment', () => {
    const session = new EditorSession(assembly())
    const target = vec(1.4, 1.5, 1)
    const plan = planChainBake(session.document, session.revision, {
      ...request, startFrame: 14, target, offset: vec(0.25, 0),
      aim: { axis: vec(1, 0), direction: vec(0, 1) },
    })
    const result = createLiveEditorApi({ session }).execute({
      dslVersion: 1, baseRevision: session.revision, commands: targetBakeSetKeyCommands(plan),
    })
    expect(result.ok).toBe(true)
    const matrix = world(session.document, 14)
    expect(new Vector3(0.35, 0.2, 0).applyMatrix4(matrix).distanceTo(new Vector3(1.4, 1.5, 1))).toBeLessThan(0.001)
    expect(new Vector3(1, 0, 0).transformDirection(matrix).y).toBeCloseTo(1)
    expect(session.document.clips[0].tracks.find((t) => t.nodeId === 'tool')!.keys[0].position).toEqual(vec(1, 0))
    expect(() => planChainBake(session.document, 1, { ...request, target: vec(10, 20) })).toThrow(/unreachable/)
  })
})
