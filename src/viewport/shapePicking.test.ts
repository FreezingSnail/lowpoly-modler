import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createPart, type Mesh } from '../editor/document'
import { createBoxMesh, createCylinderMesh } from '../editor/primitives'
import { derivePartGeometry, type DerivedPartGeometry } from './meshGeometry'
import { pickShapeFaceFromIntersections } from './shapePicking'

function partWithMesh(id: string, mesh: Mesh) {
  return createPart({ id, name: id, mesh })
}

function meshObject(
  partId: string,
  derived: DerivedPartGeometry,
): THREE.Mesh {
  const object = new THREE.Mesh(derived.geometry)
  object.userData.partId = partId
  object.updateMatrixWorld(true)
  return object
}

function derivedById(
  entries: ReadonlyArray<[string, DerivedPartGeometry]>,
): (partId: string) => DerivedPartGeometry | undefined {
  const byId = new Map(entries)
  return (partId) => byId.get(partId)
}

describe('pickShapeFaceFromIntersections', () => {
  it('targets the cylinder end face from the same Top-view ray', () => {
    const part = partWithMesh(
      'cyl',
      createCylinderMesh({ idPrefix: 'cyl' }),
    )
    const derived = derivePartGeometry(part)
    const object = meshObject('cyl', derived)

    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
    camera.position.set(0, 5, 0)
    camera.up.set(0, 0, -1)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)

    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera)
    const intersections = raycaster.intersectObject(object, false)

    expect(
      pickShapeFaceFromIntersections(intersections, derivedById([['cyl', derived]])),
    ).toEqual({ partId: 'cyl', faceId: 'cyl-face-top-cap' })
  })

  it('prefers a nearer visible surface over a face behind it', () => {
    const nearPart = partWithMesh('near', createBoxMesh({ idPrefix: 'near' }))
    const farPart = partWithMesh('far', createBoxMesh({ idPrefix: 'far' }))
    const nearDerived = derivePartGeometry(nearPart)
    const farDerived = derivePartGeometry(farPart)

    const nearObject = meshObject('near', nearDerived)
    nearObject.position.z = 1
    nearObject.updateMatrixWorld(true)
    const farObject = meshObject('far', farDerived)
    farObject.position.z = -1
    farObject.updateMatrixWorld(true)

    const raycaster = new THREE.Raycaster()
    raycaster.set(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1))
    // Deliberately list the farther part first; distance sorting must win.
    const intersections = raycaster.intersectObjects(
      [farObject, nearObject],
      false,
    )

    expect(
      pickShapeFaceFromIntersections(
        intersections,
        derivedById([
          ['near', nearDerived],
          ['far', farDerived],
        ]),
      ),
    ).toEqual({ partId: 'near', faceId: 'near-face-front' })
  })

  it('ignores hits that do not resolve to a document face', () => {
    expect(pickShapeFaceFromIntersections([], () => undefined)).toBeNull()
    expect(
      pickShapeFaceFromIntersections(
        [
          {
            object: new THREE.Object3D(),
          } as unknown as THREE.Intersection,
        ],
        () => undefined,
      ),
    ).toBeNull()
  })
})
