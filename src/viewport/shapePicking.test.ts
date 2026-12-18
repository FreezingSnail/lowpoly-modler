import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Mesh,
} from '../editor/document'
import {
  createBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
} from '../editor/primitives'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { derivePartGeometry, type DerivedPartGeometry } from './meshGeometry'
import { DocumentScene } from './sceneObjects'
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

/**
 * A8: conservative bounds-filtered shape picking agrees with the exhaustive
 * raycaster for ordinary and batched parts, including stale bounds after
 * pose/parent changes, hidden parts and canonical face/UV resolution.
 */
describe('accelerated shape picking parity (A8)', () => {
  function fixture() {
    const rig = createGroup({
      id: 'pick-rig',
      name: 'Pick rig',
      transform: createIdentityTransform(),
    })
    const grid = Array.from({ length: 12 }, (_, index) =>
      createPart({
        id: `pick-box-${index}`,
        name: `Pick box ${index}`,
        parentGroupId: index < 6 ? rig.id : null,
        transform: {
          ...createIdentityTransform(),
          position: {
            x: ((index % 4) - 1.5) * 1.4,
            y: (Math.floor(index / 4) - 1) * 1.4,
            z: 0,
          },
        },
        mesh: createBoxMesh({ idPrefix: `pick-box-${index}` }),
      }),
    )
    const cylinder = createPart({
      id: 'pick-cylinder',
      name: 'Pick cylinder',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 1.1 },
      },
      mesh: createCylinderMesh({ idPrefix: 'pick-cylinder' }),
    })
    const thinPlane = createPart({
      id: 'pick-plane',
      name: 'Pick plane',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 0.9 },
        rotation: {
          x: Math.SQRT1_2,
          y: 0,
          z: 0,
          w: Math.SQRT1_2,
        },
      },
      mesh: createPlaneMesh({ idPrefix: 'pick-plane' }),
    })
    const hidden = createPart({
      id: 'pick-hidden',
      name: 'Pick hidden',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 2.4 },
      },
      mesh: createBoxMesh({ idPrefix: 'pick-hidden' }),
    })
    const parts = [...grid, cylinder, thinPlane, hidden]
    return {
      document: createProject({ groups: [rig], parts }),
      grid,
      rig,
      hidden,
    }
  }

  function pickUsingScene(
    scene: DocumentScene,
    hits: readonly THREE.Intersection[],
  ): { partId: string; faceId: string; uv: unknown } | null {
    for (const hit of hits) {
      const read = scene.readHit(hit)
      if (read !== null) {
        return { partId: read.partId, faceId: read.faceId, uv: read.uv }
      }
    }
    return null
  }

  function pickUsingLibrary(
    scene: DocumentScene,
    hits: readonly THREE.Intersection[],
  ) {
    return pickShapeFaceFromIntersections(hits, (partId) =>
      scene.getPartObject(partId)?.derived,
    )
  }

  function assertParity(
    scene: DocumentScene,
    raycaster: THREE.Raycaster,
    checkLibrary: boolean,
  ) {
    const root = scene.root.children
    const nearBefore = raycaster.near
    const farBefore = raycaster.far
    const referenceHits = raycaster.intersectObjects(root, false)
    const exhaustiveHits = scene.intersectObjects(raycaster, root, {
      acceleration: 'off',
    })
    const acceleratedHits = scene.intersectObjects(raycaster, root, {
      acceleration: 'on',
    })
    expect(pickUsingScene(scene, acceleratedHits)).toEqual(
      pickUsingScene(scene, referenceHits),
    )
    expect(pickUsingScene(scene, exhaustiveHits)).toEqual(
      pickUsingScene(scene, referenceHits),
    )
    if (checkLibrary) {
      expect(pickUsingLibrary(scene, acceleratedHits)).toEqual(
        pickUsingLibrary(scene, referenceHits),
      )
      expect(pickUsingLibrary(scene, exhaustiveHits)).toEqual(
        pickUsingLibrary(scene, referenceHits),
      )
    }
    expect(raycaster.near).toBe(nearBefore)
    expect(raycaster.far).toBe(farBefore)
    return { referenceHits, exhaustiveHits, acceleratedHits }
  }

  function sampleRays(): THREE.Raycaster[] {
    const camera = new THREE.OrthographicCamera(-3, 3, 3, -3, 0.1, 100)
    camera.position.set(0, 0, 20)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    const rays: THREE.Raycaster[] = []
    for (let row = 0; row < 9; row += 1) {
      for (let column = 0; column < 9; column += 1) {
        const raycaster = new THREE.Raycaster()
        raycaster.setFromCamera(
          new THREE.Vector2(
            -0.9 + (1.8 * column) / 8,
            -0.9 + (1.8 * row) / 8,
          ),
          camera,
        )
        rays.push(raycaster)
      }
    }
    // Silhouette / near-edge rays for the cylinder and thin plane.
    for (const [x, y] of [
      [0.17, 0.0],
      [0.16, 0.16],
      [-0.32, 0.22],
      [0.72, 0.72],
    ]) {
      const raycaster = new THREE.Raycaster()
      raycaster.setFromCamera(new THREE.Vector2(x, y), camera)
      rays.push(raycaster)
    }
    return rays
  }

  it('matches the exhaustive shape-face target across batches, poses, hidden parts and ties', () => {
    const data = fixture()
    const scene = new DocumentScene()
    try {
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      expect(scene.instanceBatchViews().length).toBeGreaterThan(0)
      const rays = sampleRays()
      const seen = new Set<string>()
      for (const ray of rays) {
        const result = assertParity(scene, ray, true)
        const pick = pickUsingScene(scene, result.acceleratedHits)
        if (pick !== null) seen.add(pick.faceId)
      }
      expect(seen.size).toBeGreaterThan(2)

      // Pose parent and batched slots: boxes move 2 units in X; old rays and
      // new rays both agree with exhaustive queries and canonical faces.
      scene.applyPose(
        data.document,
        new Map([
          [
            data.rig.id,
            {
              position: { x: 2, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        ]) as PoseOverrideMap,
      )
      for (const ray of rays) assertParity(scene, ray, true)

      // Hide a lower batch member (slot shift) and a batch down to one part.
      scene.setHiddenPartIds(
        new Set([data.hidden.id, data.grid[0]!.id]),
      )
      scene.sync(data.document)
      for (const ray of rays) assertParity(scene, ray, true)

      // Restore all and verify exact tie ordering on a center ray.
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      const centerRay = new THREE.Raycaster(
        new THREE.Vector3(0, 0, 20),
        new THREE.Vector3(0, 0, -1),
      )
      assertParity(scene, centerRay, true)
    } finally {
      scene.dispose()
    }
  })

  it('reduces sparse-view shape-pick work with identical canonical hits', () => {
    const data = fixture()
    const scene = new DocumentScene({ instanceBatching: false })
    try {
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      const target = data.grid.find((part) => part.parentGroupId === null)!
      const ray = new THREE.Raycaster(
        new THREE.Vector3(target.position.x, target.position.y, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const root = scene.root.children
      const countersOff = {
        queries: 0,
        rootObjects: 0,
        boundsChecks: 0,
        rootObjectTests: 0,
        skippedRootObjects: 0,
        instanceTests: 0,
        skippedInstances: 0,
        triangleTests: 0,
        skippedTriangleTests: 0,
        accelerated: false,
      }
      const countersOn = { ...countersOff }
      const offHits = scene.intersectObjects(ray, root, {
        acceleration: 'off',
        counters: countersOff,
      })
      const onHits = scene.intersectObjects(ray, root, {
        acceleration: 'on',
        counters: countersOn,
      })
      expect(pickUsingScene(scene, onHits)).toEqual(
        pickUsingScene(scene, offHits),
      )
      expect(pickUsingLibrary(scene, onHits)).toEqual(
        pickUsingLibrary(scene, offHits),
      )
      expect(countersOff.accelerated).toBe(false)
      expect(countersOn.accelerated).toBe(true)
      expect(countersOn.rootObjectTests).toBeLessThan(
        countersOff.rootObjectTests,
      )
      expect(countersOn.triangleTests).toBeLessThan(
        countersOff.triangleTests / 10,
      )
      expect(countersOn.skippedRootObjects).toBeGreaterThan(0)
    } finally {
      scene.dispose()
    }
  })
})
