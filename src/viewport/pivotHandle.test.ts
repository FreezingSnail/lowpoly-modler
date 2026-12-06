import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type GroupRecord,
} from '../editor/document'
import { setNodePivot } from '../editor/rigEdits'
import { createNodeWorldMatrix } from './meshGeometry'
import {
  pivotFromWorldPosition,
  pivotHandleMatrix,
  pivotWorldPosition,
} from './pivotHandle'

function rotatedY(angle: number) {
  const rotation = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    angle,
  )
  return { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w }
}

function nestedPivot(): {
  document: ReturnType<typeof createProject>
  pivot: GroupRecord
} {
  const transform = createIdentityTransform()
  transform.position = { x: 1.5, y: -0.25, z: 2 }
  transform.rotation = rotatedY(Math.PI / 5)
  transform.scale = { x: 2, y: 1, z: 0.5 }
  transform.pivot = { x: 0.3, y: 0.2, z: -0.4 }

  const parentTransform = createIdentityTransform()
  parentTransform.position = { x: -2, y: 1, z: 0.75 }
  parentTransform.rotation = rotatedY(-Math.PI / 7)
  parentTransform.pivot = { x: 0.1, y: 0, z: 0.2 }

  const parent = createGroup({
    id: 'group-parent',
    name: 'Parent',
    transform: parentTransform,
  })
  const pivot = createGroup({
    id: 'group-pivot',
    name: 'Pivot',
    parentGroupId: parent.id,
    transform,
  })

  return {
    document: createProject({ groups: [parent, pivot] }),
    pivot,
  }
}

function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4) {
  for (let index = 0; index < 16; index += 1) {
    expect(actual.elements[index]).toBeCloseTo(expected.elements[index], 9)
  }
}

describe('pivot handle helpers', () => {
  it('places the handle translation at the saved pivot world point', () => {
    const { document, pivot } = nestedPivot()
    const expected = new THREE.Vector3(pivot.pivot.x, pivot.pivot.y, pivot.pivot.z)
      .applyMatrix4(createNodeWorldMatrix(pivot, document))
    const handle = new THREE.Vector3().setFromMatrixPosition(
      pivotHandleMatrix(pivot, document),
    )

    expect(handle.x).toBeCloseTo(expected.x, 9)
    expect(handle.y).toBeCloseTo(expected.y, 9)
    expect(handle.z).toBeCloseTo(expected.z, 9)
    expect(pivotWorldPosition(pivot, document).distanceTo(handle)).toBeCloseTo(
      0,
      9,
    )
  })

  it('converts a dragged world point into a local pivot that keeps the mesh still', () => {
    const { document, pivot } = nestedPivot()
    const target = pivotWorldPosition(pivot, document).add(
      new THREE.Vector3(0.6, 0.9, -0.3),
    )
    const nextPivot = pivotFromWorldPosition(pivot, document, target)
    const moved = setNodePivot(document, pivot.id, nextPivot)
    const nextNode = moved.groups.find((group) => group.id === pivot.id)!

    const movedTarget = pivotWorldPosition(nextNode, moved)
    expect(movedTarget.x).toBeCloseTo(target.x, 9)
    expect(movedTarget.y).toBeCloseTo(target.y, 9)
    expect(movedTarget.z).toBeCloseTo(target.z, 9)

    // The rest-pose world matrix is unchanged; only the pivot moves.
    expectMatrixClose(
      createNodeWorldMatrix(nextNode, moved),
      createNodeWorldMatrix(pivot, document),
    )
  })

  it('returns the same pivot when the world point did not move', () => {
    const { document, pivot } = nestedPivot()
    const next = pivotFromWorldPosition(
      pivot,
      document,
      pivotWorldPosition(pivot, document),
    )

    expect(next.x).toBeCloseTo(pivot.pivot.x, 9)
    expect(next.y).toBeCloseTo(pivot.pivot.y, 9)
    expect(next.z).toBeCloseTo(pivot.pivot.z, 9)
  })
})
