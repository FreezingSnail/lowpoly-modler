import { createGroup, createPart, createProject } from '../../../src/editor/document.ts'
import { createSphereMesh } from '../../../src/editor/primitives.ts'

export function runwayFixture({ camera = true } = {}) {
  // Match the number of groups, direct targets and model keys in the runway.
  // Regular untextured meshes approximate the face count, not the appearance.
  const groups = Array.from({ length: 27 }, (_, i) => createGroup({
    id: 'g' + i, name: 'Group ' + i,
    parentGroupId: i ? 'g' + Math.floor((i - 1) / 4) : null,
  }))
  const parts = Array.from({ length: 305 }, (_, i) => {
    const id = 'p' + i
    const part = createPart({
      id, name: 'Part ' + i, parentGroupId: 'g' + (1 + i % 26),
      mesh: createSphereMesh({ idPrefix: id, segments: i < 105 ? 16 : 8 }),
    })
    // Place occasional neighbors in contact within the review's check budget.
    const x = (i % 20) * 1.5 - (i % 5 === 1 ? 0.62 : 0)
    part.position = { x, y: Math.floor(i / 20) * 1.5, z: 0 }
    return part
  })
  const targets = [...groups.slice(1, 24), ...parts.slice(0, 17)]
  const counts = [[18, 97], [5, 33], [3, 97], [12, 9], [2, 8]]
    .flatMap(([count, size]) => Array(count).fill(size))
  const clip = {
    id: 'probe', name: 'Runway scale', endFrame: 96, loop: true,
    tracks: targets.map((target, i) => ({
      nodeId: target.id,
      keys: Array.from({ length: counts[i] }, (_, j) => {
        const frame = Math.round(96 * j / (counts[i] - 1))
        const shift = 0.05 * Math.sin((frame % 96) * Math.PI / 12 + i)
        return {
          frame,
          position: { ...target.position, y: target.position.y + shift },
          rotation: { w: Math.cos(shift), x: Math.sin(shift), y: 0, z: 0 },
        }
      }),
    })),
  }
  const position = { x: 14, y: 11, z: 40 }
  const cameras = camera ? [{
    id: 'front', name: 'Front', position, target: { ...position, z: 0 }, fovDegrees: 45,
  }] : []
  if (camera) {
    clip.cameraTracks = [{ cameraId: 'front', keys: [{
      frame: 0, eye: position, focus: 40, rotation: { x: 0, y: 0, z: 0, w: 1 }, fovDegrees: 45,
    }] }]
  }
  return createProject({ id: 'runway-bench', name: 'Runway CPU fixture', groups, parts, clips: [clip], cameras })
}

// Two leaf groups expand to 24 parts within the public 16-target limit.
export const reviewQuery = {
  kind: 'motion-analysis', clipId: 'probe', targetIds: ['g14', 'g15'],
  frameRange: { start: 0, end: 96, step: 1 }, autoPairs: true,
}
