import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Mesh,
  type PartRecord,
} from '../editor/document'
import {
  createBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
} from '../editor/primitives'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { derivePartGeometry } from './meshGeometry'
import { DocumentScene } from './sceneObjects'
import {
  CornerOcclusionCache,
  cornerDepthTolerance,
  cornerVisibilityCacheKey,
  isDepthOccluded,
  isPointOccluded,
  OCCLUSION_ABSOLUTE_TOLERANCE,
  OCCLUSION_RELATIVE_TOLERANCE,
  queryCornerOcclusion,
  type PointOcclusionCounters,
} from './shapeVisibility'

const VIEWPORT = { viewportWidth: 800, viewportHeight: 800 }

function partWithMesh(id: string, mesh: Mesh): PartRecord {
  return createPart({ id, name: id, mesh })
}

function meshObject(part: PartRecord): THREE.Mesh {
  const object = new THREE.Mesh(derivePartGeometry(part).geometry)
  object.userData.partId = part.id
  object.updateMatrixWorld(true)
  return object
}

function worldOf(part: PartRecord, vertexId: string): THREE.Vector3 {
  const vertex = part.mesh.vertices.find(
    (candidate) => candidate.id === vertexId,
  )
  if (vertex === undefined) {
    throw new Error(`missing vertex ${vertexId}`)
  }
  return new THREE.Vector3(
    vertex.position.x,
    vertex.position.y,
    vertex.position.z,
  )
}

function cameraAt(
  position: THREE.Vector3,
  up: THREE.Vector3,
  target: THREE.Vector3 = new THREE.Vector3(0, 0, 0),
): THREE.OrthographicCamera {
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  camera.position.copy(position)
  camera.up.copy(up)
  camera.lookAt(target)
  camera.updateMatrixWorld(true)
  return camera
}

function occluded(
  world: THREE.Vector3,
  camera: THREE.Camera,
  object: THREE.Object3D,
): boolean {
  return isPointOccluded(
    world,
    camera,
    new THREE.Raycaster(),
    [object],
    VIEWPORT,
  )
}

describe('depth tolerance', () => {
  it('scales with depth and keeps an absolute floor', () => {
    expect(cornerDepthTolerance(0)).toBe(OCCLUSION_ABSOLUTE_TOLERANCE)
    expect(cornerDepthTolerance(0.01)).toBe(OCCLUSION_ABSOLUTE_TOLERANCE)
    expect(cornerDepthTolerance(1)).toBeCloseTo(
      OCCLUSION_RELATIVE_TOLERANCE,
      12,
    )
    expect(cornerDepthTolerance(10)).toBeCloseTo(
      OCCLUSION_RELATIVE_TOLERANCE * 10,
      12,
    )
    // Behind the camera the magnitude still drives the tolerance.
    expect(cornerDepthTolerance(-2)).toBeCloseTo(
      OCCLUSION_RELATIVE_TOLERANCE * 2,
      12,
    )
  })

  it('treats the boundary as visible and anything nearer as occluded', () => {
    const corner = 5
    const tolerance = cornerDepthTolerance(corner)

    expect(isDepthOccluded(corner, corner)).toBe(false)
    expect(isDepthOccluded(corner, corner - tolerance)).toBe(false)
    expect(isDepthOccluded(corner, corner - tolerance - 1e-6)).toBe(true)
    expect(isDepthOccluded(corner, Number.POSITIVE_INFINITY)).toBe(false)
    expect(isDepthOccluded(0, 1)).toBe(true)
    expect(isDepthOccluded(Number.NaN, 1)).toBe(true)
  })
})

function cacheKey(
  partId: string,
  camera: THREE.Camera,
  options: {
    occluderVersion?: number
    pointEditing?: boolean
    viewportWidth?: number
    viewportHeight?: number
    pixelRatio?: number
  } = {},
): string {
  return cornerVisibilityCacheKey({
    partId,
    occluderVersion: options.occluderVersion ?? 1,
    pointEditing: options.pointEditing ?? true,
    viewportWidth: options.viewportWidth ?? VIEWPORT.viewportWidth,
    viewportHeight: options.viewportHeight ?? VIEWPORT.viewportHeight,
    pixelRatio: options.pixelRatio ?? 1,
    cameraViewMatrix: camera.matrixWorldInverse.elements,
    cameraProjectionMatrix: camera.projectionMatrix.elements,
  })
}

describe('corner visibility cache', () => {
  it('counts rays, mixes visible and hidden corners, and reuses cached occlusion', () => {
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, 0, -1),
    )
    const cache = new CornerOcclusionCache()
    const counters: PointOcclusionCounters = { samples: 0, intersections: 0 }
    const raycaster = new THREE.Raycaster()
    const evaluate = (key: string) => {
      const cached = cache.get(key)
      if (cached !== null) return { results: cached, reused: true }
      const results = queryCornerOcclusion({
        vertexIds: part.mesh.vertices.map((vertex) => vertex.id),
        worldOf: (vertexId) => worldOf(part, vertexId),
        camera,
        raycaster,
        objects: [object],
        viewportWidth: VIEWPORT.viewportWidth,
        viewportHeight: VIEWPORT.viewportHeight,
        counters,
      })
      cache.set(key, results)
      return { results, reused: false }
    }

    const key = cacheKey('cyl', camera)
    const first = evaluate(key)
    expect(first.reused).toBe(false)
    // Hidden bottom-rim corners early-terminate once a sample proves
    // occlusion; visible top-rim corners still cast all five offsets.
    expect(counters.samples).toBeGreaterThanOrEqual(8 * 5)
    expect(counters.samples).toBeLessThan(part.mesh.vertices.length * 5)
    expect(counters.intersections).toBeGreaterThan(0)
    const visibleTop = [...Array(8).keys()].filter(
      (index) => first.results.get(`cyl-vertex-top-${index}`) === false,
    )
    const hiddenBottom = [...Array(8).keys()].filter(
      (index) => first.results.get(`cyl-vertex-bottom-${index}`) === true,
    )
    expect(visibleTop).toHaveLength(8)
    expect(hiddenBottom).toHaveLength(8)

    const samplesAfterFirst = counters.samples
    const second = evaluate(key)
    expect(second.reused).toBe(true)
    expect(second.results).toEqual(first.results)
    expect(counters.samples).toBe(samplesAfterFirst)
  })

  it('keeps hidden screen corners out of ray work and counts only visible corners', () => {
    const part = partWithMesh('box', createBoxMesh({ idPrefix: 'box' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 0, 5),
      new THREE.Vector3(0, 1, 0),
    )
    const counters: PointOcclusionCounters = { samples: 0, intersections: 0 }
    const results = queryCornerOcclusion({
      vertexIds: part.mesh.vertices.map((vertex) => vertex.id),
      worldOf: (vertexId) => worldOf(part, vertexId),
      isVisible: (vertexId) => 'box-vertex-6' === vertexId,
      camera,
      raycaster: new THREE.Raycaster(),
      objects: [object],
      viewportWidth: VIEWPORT.viewportWidth,
      viewportHeight: VIEWPORT.viewportHeight,
      counters,
    })
    expect(counters.samples).toBe(5)
    expect(results.get('box-vertex-6')).toBe(false)
    expect(results.get('box-vertex-5')).toBe(false)
  })

  it('invalidates when an occluder moves, and on projection, resize and DPR changes', () => {
    const part = partWithMesh('box', createBoxMesh({ idPrefix: 'box' }))
    const object = meshObject(part)
    const occluder = meshObject(
      partWithMesh('occ', createBoxMesh({ idPrefix: 'occ' })),
    )
    const camera = cameraAt(
      new THREE.Vector3(0, 0, 5),
      new THREE.Vector3(0, 1, 0),
    )
    const cache = new CornerOcclusionCache()
    const raycaster = new THREE.Raycaster()
    const frontId = 'box-vertex-6'
    const world = worldOf(part, frontId)
    const evaluate = (key: string) => {
      const cached = cache.get(key)
      if (cached !== null) {
        return {
          results: cached,
          reused: true,
          counters: null as PointOcclusionCounters | null,
        }
      }
      const counters: PointOcclusionCounters = {
        samples: 0,
        intersections: 0,
      }
      const results = queryCornerOcclusion({
        vertexIds: [frontId],
        worldOf: () => world.clone(),
        camera,
        raycaster,
        objects: [object, occluder],
        viewportWidth: VIEWPORT.viewportWidth,
        viewportHeight: VIEWPORT.viewportHeight,
        counters,
      })
      cache.set(key, results)
      return { results, reused: false, counters }
    }

    const baseKey = cacheKey('box', camera, { occluderVersion: 1 })
    const first = evaluate(baseKey)
    expect(first.results.get(frontId)).toBe(false)

    occluder.position.set(0.5, 0.5, 1.25)
    occluder.updateMatrixWorld(true)
    const movedKey = cacheKey('box', camera, { occluderVersion: 2 })
    expect(movedKey).not.toBe(baseKey)
    const moved = evaluate(movedKey)
    expect(moved.reused).toBe(false)
    expect(moved.results.get(frontId)).toBe(true)

    // Projection changes alter the key and force a fresh evaluation.
    const projectionKey = cacheKey('box', camera, {
      occluderVersion: 2,
    })
    const originalProjection = camera.projectionMatrix.clone()
    camera.zoom = 0.75
    camera.updateProjectionMatrix()
    expect(cacheKey('box', camera, { occluderVersion: 2 })).not.toBe(
      projectionKey,
    )
    camera.projectionMatrix.copy(originalProjection)

    // Resize and DPR are cache inputs too.
    expect(
      cacheKey('box', camera, { occluderVersion: 2, viewportWidth: 640 }),
    ).not.toBe(cacheKey('box', camera, { occluderVersion: 2 }))
    expect(
      cacheKey('box', camera, { occluderVersion: 2, viewportHeight: 600 }),
    ).not.toBe(cacheKey('box', camera, { occluderVersion: 2 }))
    expect(
      cacheKey('box', camera, { occluderVersion: 2, pixelRatio: 2 }),
    ).not.toBe(cacheKey('box', camera, { occluderVersion: 2 }))

    // Re-evaluating after a projection change casts fresh rays.
    camera.zoom = 1.25
    camera.updateProjectionMatrix()
    const changed = evaluate(
      cacheKey('box', camera, { occluderVersion: 2 }),
    )
    expect(changed.reused).toBe(false)
    expect(changed.counters?.samples).toBeGreaterThan(0)
    expect(changed.counters?.samples).toBeLessThanOrEqual(5)
  })
})

describe('isPointOccluded', () => {
  it('keeps the cylinder Top-view front rim and hides the overlapping back rim', () => {
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, 0, -1),
    )

    const frontRim = worldOf(part, 'cyl-vertex-top-0')
    const backRim = worldOf(part, 'cyl-vertex-bottom-0')
    expect(frontRim.x).toBeCloseTo(backRim.x, 12)
    expect(frontRim.z).toBeCloseTo(backRim.z, 12)

    expect(occluded(frontRim, camera, object)).toBe(false)
    expect(occluded(backRim, camera, object)).toBe(true)
  })

  it('hides every back-rim corner and keeps every front-rim corner in Top view', () => {
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, 0, -1),
    )

    for (let index = 0; index < 8; index += 1) {
      expect(
        occluded(worldOf(part, `cyl-vertex-bottom-${index}`), camera, object),
      ).toBe(true)
      expect(
        occluded(worldOf(part, `cyl-vertex-top-${index}`), camera, object),
      ).toBe(false)
    }
  })

  it('keeps a visible top-rim corner in an angled view', () => {
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(2.5, 3.5, 4),
      new THREE.Vector3(0, 1, 0),
    )

    const nearTopRim = worldOf(part, 'cyl-vertex-top-0')
    const farTopRim = worldOf(part, 'cyl-vertex-top-4')
    expect(occluded(nearTopRim, camera, object)).toBe(false)
    expect(occluded(farTopRim, camera, object)).toBe(false)
  })

  it('keeps a box front corner and hides the corner behind it', () => {
    const part = partWithMesh('box', createBoxMesh({ idPrefix: 'box' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 0, 5),
      new THREE.Vector3(0, 1, 0),
    )

    // Vertex 6 is the front-top-right corner; vertex 5 sits directly behind it.
    const front = worldOf(part, 'box-vertex-6')
    const back = worldOf(part, 'box-vertex-5')
    expect(front.x).toBeCloseTo(back.x, 12)
    expect(front.y).toBeCloseTo(back.y, 12)

    expect(occluded(front, camera, object)).toBe(false)
    expect(occluded(back, camera, object)).toBe(true)
  })

  it('does not report a corner occluded when nothing is hit', () => {
    const part = partWithMesh('box', createBoxMesh({ idPrefix: 'box' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 0, 5),
      new THREE.Vector3(0, 1, 0),
    )

    // A vertex far outside the rendered box sits against empty background.
    const detached = new THREE.Vector3(4, 4, 0)
    expect(occluded(detached, camera, object)).toBe(false)
  })

  it('keeps hover occlusion accurate on synced scene objects after a pose-only move (F05)', () => {
    // F05: selection/hover/pose changes must stay accurate without a
    // document sync. The pose effect moves existing objects via
    // applyPose; occlusion against the synced object (not a fresh mesh)
    // must follow the new pose with object and geometry identity kept.
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const document = createProject({ parts: [part] })
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const before = scene.getPartObject('cyl')!
      before.object.updateMatrixWorld(true)

      const pose: PoseOverrideMap = new Map([
        [
          'cyl',
          {
            position: { x: 10, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          },
        ],
      ])
      scene.applyPose(document, pose)
      const after = scene.getPartObject('cyl')!
      expect(after.object).toBe(before.object)
      expect(after.object.geometry).toBe(before.object.geometry)
      after.object.updateMatrixWorld(true)

      const camera = cameraAt(
        new THREE.Vector3(10, 5, 0),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(10, 0, 0),
      )
      const shift = new THREE.Vector3(10, 0, 0)
      const frontRim = worldOf(part, 'cyl-vertex-top-0').add(shift)
      const backRim = worldOf(part, 'cyl-vertex-bottom-0').add(shift)
      expect(occluded(frontRim, camera, after.object)).toBe(false)
      expect(occluded(backRim, camera, after.object)).toBe(true)
    } finally {
      scene.dispose()
    }
  })
})

/**
 * A8: corner occlusion uses the conservative bounds-filtered raycast seam
 * and may terminate a corner once one sample proves occlusion. Both must
 * agree with the exhaustive reference across views, poses, hidden parts and
 * instance membership changes, without leaving raycaster state behind.
 */
describe('accelerated corner occlusion parity (A8)', () => {
  function visibilityFixture() {
    const rig = createGroup({
      id: 'vis-rig',
      name: 'Visibility rig',
      transform: createIdentityTransform(),
    })
    const occluders = Array.from({ length: 4 }, (_, index) =>
      createPart({
        id: `vis-occ-${index}`,
        name: `Occluder ${index}`,
        parentGroupId: rig.id,
        transform: {
          ...createIdentityTransform(),
          position: {
            x: 0.55,
            y: 0.9 + (index % 2) * 0.3,
            z: (index - 1.5) * 0.6,
          },
        },
        mesh: createBoxMesh({ idPrefix: `vis-occ-${index}` }),
      }),
    )
    const thinPlane = createPart({
      id: 'vis-thin-plane',
      name: 'Thin occluder plane',
      transform: {
        ...createIdentityTransform(),
        position: { x: -0.42, y: 0.58, z: 0 },
        scale: { x: 0.22, y: 1, z: 1 },
      },
      mesh: createPlaneMesh({ idPrefix: 'vis-thin-plane' }),
    })
    const hidden = createPart({
      id: 'vis-hidden',
      name: 'Hidden cylinder',
      transform: {
        ...createIdentityTransform(),
        position: { x: 6, y: 0, z: 0 },
      },
      mesh: createCylinderMesh({
        idPrefix: 'vis-hidden',
        segments: 16,
      }),
    })
    const target = createPart({
      id: 'vis-target',
      name: 'Visibility target',
      mesh: createCylinderMesh({ idPrefix: 'vis-target' }),
    })
    const parts = [...occluders, thinPlane, hidden, target]
    return {
      document: createProject({ groups: [rig], parts }),
      target,
      rig,
      occluders,
      hidden,
    }
  }

  function makeCameras(): Array<[string, THREE.OrthographicCamera]> {
    return [
      [
        'top',
        cameraAt(
          new THREE.Vector3(0, 5, 0),
          new THREE.Vector3(0, 0, -1),
        ),
      ],
      [
        'angle',
        cameraAt(
          new THREE.Vector3(2.5, 3.5, 4),
          new THREE.Vector3(0, 1, 0),
        ),
      ],
      [
        'front',
        cameraAt(
          new THREE.Vector3(0, 0, 5),
          new THREE.Vector3(0, 1, 0),
        ),
      ],
    ]
  }

  function queryView(
    scene: DocumentScene,
    target: PartRecord,
    camera: THREE.Camera,
  ) {
    const partObject = scene.getPartObject(target.id)
    if (partObject === undefined) {
      throw new Error('missing target part object')
    }
    partObject.object.updateMatrixWorld(true)
    const worldMatrix = partObject.object.matrixWorld
    const positions = new Map(
      target.mesh.vertices.map(
        (vertex) => [vertex.id, vertex.position] as const,
      ),
    )
    const vertexIds = target.mesh.vertices.map((vertex) => vertex.id)
    const worldOf = (vertexId: string): THREE.Vector3 => {
      const position = positions.get(vertexId)!
      return new THREE.Vector3(
        position.x,
        position.y,
        position.z,
      ).applyMatrix4(worldMatrix)
    }
    const base = {
      vertexIds,
      worldOf,
      camera,
      objects: scene.root.children,
      viewportWidth: VIEWPORT.viewportWidth,
      viewportHeight: VIEWPORT.viewportHeight,
    }
    const exhaustiveCounters: PointOcclusionCounters = {
      samples: 909,
      intersections: 909,
    }
    const acceleratedCounters: PointOcclusionCounters = {
      samples: 0,
      intersections: 320,
    }
    const raycaster = new THREE.Raycaster()
    raycaster.near = 866
    raycaster.far = 990
    const exhaustive = queryCornerOcclusion({
      ...base,
      raycaster,
      counters: exhaustiveCounters,
      earlyTermination: false,
      raycast: (ray, objects) =>
        scene.intersectObjects(ray, objects, { acceleration: 'off' }),
    })
    expect(raycaster.near).toBe(866)
    expect(raycaster.far).toBe(990)
    const accelerated = queryCornerOcclusion({
      ...base,
      raycaster,
      counters: acceleratedCounters,
      raycast: (ray, objects) =>
        scene.intersectObjects(ray, objects, { acceleration: 'on' }),
    })
    expect(raycaster.near).toBe(866)
    expect(raycaster.far).toBe(990)
    // Direct exhaustive raycaster reference (no bounds seam at all).
    const reference = queryCornerOcclusion({
      ...base,
      raycaster: new THREE.Raycaster(),
      earlyTermination: false,
    })
    expect([...accelerated.entries()]).toEqual([...exhaustive.entries()])
    expect([...exhaustive.entries()]).toEqual([...reference.entries()])
    expect(acceleratedCounters.samples).toBeLessThanOrEqual(
      exhaustiveCounters.samples,
    )
    expect(exhaustiveCounters.samples).toBeGreaterThan(0)
    expect(acceleratedCounters.samples).toBeGreaterThan(0)
    expect(acceleratedCounters.intersections).toBeLessThanOrEqual(
      exhaustiveCounters.intersections,
    )
    return {
      results: accelerated,
      acceleratedCounters,
      exhaustiveCounters,
    }
  }

  it('matches exhaustive corner visibility across views, poses, hidden parts and slot changes', () => {
    const fixture = visibilityFixture()
    const scene = new DocumentScene()
    try {
      scene.setHiddenPartIds(new Set([fixture.hidden.id]))
      scene.sync(fixture.document)
      expect(scene.instanceBatchViews()).toHaveLength(1)
      const cameras = makeCameras()
      function checkAllViews(label: string) {
        const seen = new Set<boolean>()
        let acceleratedSamples = 0
        let exhaustiveSamples = 0
        for (const [name, camera] of cameras) {
          const view = queryView(scene, fixture.target, camera)
          for (const value of view.results.values()) seen.add(value)
          acceleratedSamples += view.acceleratedCounters.samples
          exhaustiveSamples += view.exhaustiveCounters.samples
          expect(
            view.acceleratedCounters.samples,
            `${label}:${name}`,
          ).toBeLessThanOrEqual(view.exhaustiveCounters.samples)
        }
        expect(seen, `${label}: mixed visibility`).toEqual(
          new Set([false, true]),
        )
        expect(acceleratedSamples, `${label}: early termination`).toBeLessThan(
          exhaustiveSamples,
        )
      }
      checkAllViews('initial')

      // Hide one batched occluder: instance membership/slots rebuild.
      scene.setHiddenPartIds(
        new Set([fixture.hidden.id, fixture.occluders[0]!.id]),
      )
      scene.sync(fixture.document)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(3)
      checkAllViews('hidden-occluder')

      // Reveal all (including the distant hidden cylinder).
      scene.setHiddenPartIds(new Set())
      scene.sync(fixture.document)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(4)
      checkAllViews('revealed')

      // Pose-only parent move: bounds refit and aggregate batch union update.
      const beforePose = scene.raycastBoundsReport()
      scene.applyPose(
        fixture.document,
        new Map([
          [
            fixture.rig.id,
            {
              position: { x: 2.5, y: -0.25, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        ]) as PoseOverrideMap,
      )
      const afterPose = scene.raycastBoundsReport()
      expect(afterPose.refits).toBeGreaterThan(beforePose.refits)
      checkAllViews('posed-parent')
      expect(scene.raycastBoundsReport().aggregateRefits).toBeGreaterThan(
        beforePose.aggregateRefits,
      )

      // Structural sync back to rest: bounds and root bindings match again.
      scene.sync(fixture.document)
      checkAllViews('restored')
    } finally {
      scene.dispose()
    }
  })

  it('early-terminates occluded corners without changing the Boolean rule or raycaster state', () => {
    const part = partWithMesh('cyl', createCylinderMesh({ idPrefix: 'cyl' }))
    const object = meshObject(part)
    const camera = cameraAt(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, 0, -1),
    )
    const raycaster = new THREE.Raycaster()
    raycaster.near = 0.375
    raycaster.far = 7.25
    const backRim = worldOf(part, 'cyl-vertex-bottom-0')
    expect(
      isPointOccluded(backRim, camera, raycaster, [object], {
        ...VIEWPORT,
        raycast: (ray, objects) => ray.intersectObjects([...objects], false),
        earlyTermination: true,
      }),
    ).toBe(true)
    expect(raycaster.near).toBe(0.375)
    expect(raycaster.far).toBe(7.25)
    expect(
      isPointOccluded(backRim, camera, raycaster, [object], {
        ...VIEWPORT,
        earlyTermination: false,
      }),
    ).toBe(true)
    expect(raycaster.near).toBe(0.375)
    expect(raycaster.far).toBe(7.25)
    const frontRim = worldOf(part, 'cyl-vertex-top-0')
    const earlyCounters: PointOcclusionCounters = {
      samples: 0,
      intersections: 0,
    }
    const fullCounters: PointOcclusionCounters = {
      samples: 0,
      intersections: 0,
    }
    expect(
      isPointOccluded(frontRim, camera, new THREE.Raycaster(), [object], {
        ...VIEWPORT,
        counters: earlyCounters,
        earlyTermination: true,
      }),
    ).toBe(false)
    expect(
      isPointOccluded(frontRim, camera, new THREE.Raycaster(), [object], {
        ...VIEWPORT,
        counters: fullCounters,
        earlyTermination: false,
      }),
    ).toBe(false)
    // Visible tangent corners cast all offsets in either mode.
    expect(earlyCounters.samples).toBe(5)
    expect(fullCounters.samples).toBe(5)
    const backEarly: PointOcclusionCounters = { samples: 0, intersections: 0 }
    const backFull: PointOcclusionCounters = { samples: 0, intersections: 0 }
    expect(
      isPointOccluded(backRim, camera, new THREE.Raycaster(), [object], {
        ...VIEWPORT,
        counters: backEarly,
        earlyTermination: true,
      }),
    ).toBe(true)
    expect(
      isPointOccluded(backRim, camera, new THREE.Raycaster(), [object], {
        ...VIEWPORT,
        counters: backFull,
        earlyTermination: false,
      }),
    ).toBe(true)
    expect(backEarly.samples).toBeLessThan(backFull.samples)
    expect(backEarly.intersections).toBeLessThanOrEqual(
      backFull.intersections,
    )
  })
})
