import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import { planPhaseWave } from './phaseWave'

function fixture() {
  const nodeIds = Array.from({ length: 8 }, (_, index) => `plate-${index}`)
  return {
    nodeIds,
    document: createProject({
      id: 'phase-wave', name: 'Phase wave',
      groups: nodeIds.map((id) => createGroup({ id, name: id })),
      parts: [createPart({ id: 'root-part', name: 'Root', mesh: createBoxMesh({ idPrefix: 'root-part' }) })],
      clips: [{ id: 'wave', name: 'Wave', endFrame: 24, loop: true, tracks: [] }],
    }),
  }
}

describe('planPhaseWave', () => {
  it('bakes an eight-node closed wave in forward and reversed order without root travel', () => {
    const { document, nodeIds } = fixture()
    const result = planPhaseWave(document, {
      clipId: 'wave', nodeIds, startFrame: 0, endFrame: 24, step: 3,
      cycles: 1, phaseDegrees: 0, amplitudeDegrees: 20, axis: { x: 0, y: 0, z: 1 },
    })
    const clip = result.clips[0]
    for (const id of nodeIds) {
      const keys = clip.tracks.find((track) => track.nodeId === id)!.keys
      expect(keys.map((key) => key.frame)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24])
      expect(keys[0].position).toEqual({ x: 0, y: 0, z: 0 })
      expect(keys.at(-1)!.rotation.x).toBeCloseTo(keys[0].rotation.x, 10)
      expect(keys.at(-1)!.rotation.y).toBeCloseTo(keys[0].rotation.y, 10)
      expect(keys.at(-1)!.rotation.z).toBeCloseTo(keys[0].rotation.z, 10)
      expect(keys.at(-1)!.rotation.w).toBeCloseTo(keys[0].rotation.w, 10)
    }
    const poses = sampleClipPose(resolveClipTracks(result, clip), 6)
    const angle = (q: { z: number; w: number }) => 2 * Math.atan2(q.z, q.w) * 180 / Math.PI
    const observed = nodeIds.map((id) => angle(poses.get(id)!.rotation))
    expect(observed[0]).toBeCloseTo(20, 5)
    expect(observed[1]).toBeCloseTo(20 * Math.cos(Math.PI / 4), 5)

    const reversed = planPhaseWave(document, {
      clipId: 'wave', nodeIds: [...nodeIds].reverse(), startFrame: 0, endFrame: 24, step: 4,
      cycles: 1, phaseDegrees: 0, amplitudeDegrees: 20, axis: { x: 0, y: 0, z: 1 },
    })
    expect(reversed.clips[0].tracks.map((track) => track.nodeId)).toEqual([...nodeIds].reverse())
  })

  it('preserves unrelated tracks and rejects conflicts unless overwrite is explicit', () => {
    const { document, nodeIds } = fixture()
    document.clips[0].tracks.push({ nodeId: nodeIds[0], keys: [{
      frame: 0, position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0, w: 1 },
    }] })
    document.clips[0].tracks.push({ nodeId: 'root-part', keys: [{
      frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 },
    }] })
    expect(() => planPhaseWave(document, {
      clipId: 'wave', nodeIds: [nodeIds[0]], startFrame: 0, endFrame: 24, step: 6,
      cycles: 1, phaseDegrees: 0, amplitudeDegrees: 10, axis: { x: 1, y: 0, z: 0 },
    })).toThrow(/conflict/)
    const result = planPhaseWave(document, {
      clipId: 'wave', nodeIds: [nodeIds[0]], startFrame: 0, endFrame: 24, step: 6,
      cycles: 1, phaseDegrees: 0, amplitudeDegrees: 10, axis: { x: 1, y: 0, z: 0 }, overwrite: true,
    })
    expect(result.clips[0].tracks.find((track) => track.nodeId === 'root-part')).toEqual(document.clips[0].tracks[1])
    expect(result.clips[0].tracks.find((track) => track.nodeId === nodeIds[0])!.keys[0].position)
      .toEqual({ x: 1, y: 2, z: 3 })
  })
})
