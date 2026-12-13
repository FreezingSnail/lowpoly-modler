import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { ViewportCamera } from './cameraControls'
import {
  combinePartBounds,
  frameSelectionPartIds,
} from './frameSelection'

function frameSelection(partIds: readonly string[]): THREE.Box3 | null {
  return combinePartBounds(partIds, (partId) => bounds.get(partId) ?? null)
}

const bounds = new Map<string, THREE.Box3>([
  // Seven-part car-style selection: body, four wheels, exhaust tube and a
  // chamfered box prop spread across the scene.
  ['body', new THREE.Box3(new THREE.Vector3(-1.2, 0, -0.6), new THREE.Vector3(1.2, 0.8, 0.6))],
  ['wheel-front-left', new THREE.Box3(new THREE.Vector3(-1.1, 0, 0.45), new THREE.Vector3(-0.55, 0.55, 1))],
  ['wheel-front-right', new THREE.Box3(new THREE.Vector3(0.55, 0, 0.45), new THREE.Vector3(1.1, 0.55, 1))],
  ['wheel-rear-left', new THREE.Box3(new THREE.Vector3(-1.1, 0, -1), new THREE.Vector3(-0.55, 0.55, -0.45))],
  ['wheel-rear-right', new THREE.Box3(new THREE.Vector3(0.55, 0, -1), new THREE.Vector3(1.1, 0.55, -0.45))],
  ['exhaust', new THREE.Box3(new THREE.Vector3(-0.35, 0, -1.6), new THREE.Vector3(-0.1, 0.2, -1.1))],
  ['prop', new THREE.Box3(new THREE.Vector3(2.4, 0, -0.4), new THREE.Vector3(3.2, 1.2, 0.4))],
])

describe('frameSelectionPartIds', () => {
  it('keeps the selected group as the framing target', () => {
    expect(
      frameSelectionPartIds({
        groupId: 'group-1',
        groupPartIds: ['body', 'wheel-front-left'],
        selectedPartIds: ['prop'],
        primaryPartId: 'prop',
      }),
    ).toEqual(['body', 'wheel-front-left'])
  })

  it('frames every part in a multi-part selection', () => {
    const selected = [
      'body',
      'wheel-front-left',
      'wheel-front-right',
      'wheel-rear-left',
      'wheel-rear-right',
      'exhaust',
      'prop',
    ]
    expect(
      frameSelectionPartIds({
        groupId: null,
        groupPartIds: [],
        selectedPartIds: selected,
        primaryPartId: 'prop',
      }),
    ).toEqual(selected)
  })

  it('falls back to the primary part for a legacy selection', () => {
    expect(
      frameSelectionPartIds({
        groupId: null,
        groupPartIds: [],
        selectedPartIds: [],
        primaryPartId: 'body',
      }),
    ).toEqual(['body'])
  })
})

describe('frame selection of seven parts at 1280 x 800', () => {
  it('fits the combined world bounds of every selected part in the viewport', () => {
    const selected = [
      'body',
      'wheel-front-left',
      'wheel-front-right',
      'wheel-rear-left',
      'wheel-rear-right',
      'exhaust',
      'prop',
    ]
    const box = frameSelection(selected)
    expect(box).not.toBeNull()

    const rig = new ViewportCamera()
    rig.setViewportSize(1280, 800)
    rig.frame(box)

    // The framing target must be the union center, not any single part.
    const expectedCenter = box!.getCenter(new THREE.Vector3())
    expect(rig.target.x).toBeCloseTo(expectedCenter.x)
    expect(rig.target.y).toBeCloseTo(expectedCenter.y)
    expect(rig.target.z).toBeCloseTo(expectedCenter.z)

    rig.camera.updateMatrixWorld(true)
    const corner = new THREE.Vector3()
    for (const partId of selected) {
      const partBox = bounds.get(partId)!
      for (const x of [partBox.min.x, partBox.max.x]) {
        for (const y of [partBox.min.y, partBox.max.y]) {
          for (const z of [partBox.min.z, partBox.max.z]) {
            corner.set(x, y, z).project(rig.camera)
            expect(Math.abs(corner.x)).toBeLessThanOrEqual(1)
            expect(Math.abs(corner.y)).toBeLessThanOrEqual(1)
            expect(corner.z).toBeGreaterThan(-1)
            expect(corner.z).toBeLessThan(1)
          }
        }
      }
    }
  })

  it('does not fit a lone primary part when seven parts are selected', () => {
    const selected = [
      'body',
      'wheel-front-left',
      'wheel-front-right',
      'wheel-rear-left',
      'wheel-rear-right',
      'exhaust',
      'prop',
    ]
    const allBox = frameSelection(selected)!
    const primaryBox = frameSelection(['prop'])!

    expect(allBox.containsPoint(primaryBox.min)).toBe(true)
    expect(allBox.containsPoint(primaryBox.max)).toBe(true)
    expect(allBox.getSize(new THREE.Vector3()).x).toBeGreaterThan(
      primaryBox.getSize(new THREE.Vector3()).x,
    )
  })
})

describe('hasVisibleGeometry (Frame Scene availability)', () => {
  it('enables only when a non-hidden part has geometry', async () => {
    const { createIdentityTransform, createProject } = await import('../editor/document')
    const { createPrimitivePart } = await import('../editor/primitives')
    const { hasVisibleGeometry } = await import('./frameSelection')
    const box = createPrimitivePart({
      id: 'part-box', name: 'Box', kind: 'box',
      transform: createIdentityTransform(),
    })
    const document = createProject({ parts: [box] })
    expect(hasVisibleGeometry(document, new Set())).toBe(true)
    expect(hasVisibleGeometry(document, new Set(['part-box']))).toBe(false)
    expect(hasVisibleGeometry(createProject({ parts: [] }), new Set())).toBe(false)
  })
})
