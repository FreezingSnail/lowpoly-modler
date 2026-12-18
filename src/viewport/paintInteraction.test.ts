import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
} from '../editor/document'
import { createBoxMesh, createPlaneMesh } from '../editor/primitives'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { projectAtlasTextureId } from '../paint/allocateUv'
import type { PartHit } from './meshGeometry'
import { findDocumentFace, paintSampleFromHit } from './paintInteraction'
import { DocumentScene } from './sceneObjects'

function mappedPlane(explicitFace?: MappedFace | SolidFace): {
  document: ProjectDocument
  face: MappedFace | SolidFace
} {
  const mesh = createPlaneMesh({ idPrefix: 'part-paint' })
  const base = mesh.faces[0]
  const face: MappedFace | SolidFace =
    explicitFace ??
    {
      id: base.id,
      vertexIds: [...base.vertexIds],
      baseColor: base.baseColor,
      textureId: 'atlas',
      slot: 63,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.3, v: 0.4 },
        { u: 0.5, v: 0.6 },
        { u: 0.7, v: 0.8 },
      ],
    }

  return {
    document: createProject({
      id: 'project-paint',
      name: 'Paint interaction',
      parts: [
        createPart({
          id: 'part-paint',
          name: 'Paint plane',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: 'atlas',
          ownerPartId: 'part-paint',
          width: 256,
          height: 265,
          pixels: new Uint8Array(256 * 265 * 4),
        },
      ],
    }),
    face,
  }
}

function hitFor(faceId: string, u: number | null, v: number | null): PartHit {
  return {
    partId: 'part-paint',
    faceId,
    triangleIndex: 0,
    faceTriangleIndex: 0,
    point: { x: 0, y: 0, z: 0 },
    localPoint: { x: 0, y: 0, z: 0 },
    distance: 1,
    uv: u === null || v === null ? null : { u, v },
  }
}

describe('paintSampleFromHit', () => {
  it('converts an interpolated image UV to upper-left texture pixels', () => {
    const { document, face } = mappedPlane()
    const sample = paintSampleFromHit(
      document,
      hitFor(face.id, 0.25, 0.5),
    )

    expect(sample).toEqual({
      textureId: 'atlas',
      slot: 63,
      faceId: face.id,
      x: 64,
      y: 132.5,
    })
  })

  it('rejects solid, untextured, unknown and out-of-range hits', () => {
    const { document } = mappedPlane(
      {
        id: 'part-paint-face-top',
        vertexIds: [
          'part-paint-vertex-0',
          'part-paint-vertex-1',
          'part-paint-vertex-2',
          'part-paint-vertex-3',
        ],
        baseColor: [200, 200, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
    )

    expect(
      paintSampleFromHit(
        document,
        hitFor('part-paint-face-top', 0.5, 0.5),
      ),
    ).toBeNull()
    expect(
      paintSampleFromHit(document, hitFor('missing-face', 0.5, 0.5)),
    ).toBeNull()
    expect(
      paintSampleFromHit(document, hitFor('part-paint-face-top', null, null)),
    ).toBeNull()
  })

  it('rejects a mapped face whose texture record is missing', () => {
    const { document, face } = mappedPlane()
    const missingTexture: ProjectDocument = { ...document, textures: [] }

    expect(
      paintSampleFromHit(missingTexture, hitFor(face.id, 0.25, 0.5)),
    ).toBeNull()
  })

  it('returns imported hit pixels far beyond the 32px atlas slot', () => {
    const mesh = createPlaneMesh({ idPrefix: 'roadliner' })
    const base = mesh.faces[0]
    const face: MappedFace = {
      id: 'roadliner-face',
      vertexIds: [...base.vertexIds],
      baseColor: [255, 255, 255, 255],
      textureId: 'roadliner-image',
      slot: 0,
      uvs: [
        { u: 0.8, v: 0.5 },
        { u: 0.95, v: 0.5 },
        { u: 0.95, v: 0.8 },
        { u: 0.8, v: 0.8 },
      ],
    }
    const document = createProject({
      id: 'project-roadliner',
      name: 'Roadliner',
      parts: [
        createPart({
          id: 'roadliner',
          name: 'Roadliner',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: 'roadliner-image',
          ownerPartId: 'roadliner',
          width: 1024,
          height: 512,
          pixels: new Uint8Array(1024 * 512 * 4),
          kind: 'imported',
          source: {
            name: 'roadliner.png',
            uri: 'roadliner.png',
            mimeType: 'image/png',
            width: 1024,
            height: 512,
            wrap: 'clamp',
          },
        },
      ],
    })

    expect(paintSampleFromHit(document, hitFor(face.id, 0.9, 0.6))).toEqual({
      textureId: 'roadliner-image',
      slot: 0,
      faceId: face.id,
      x: 921.6,
      y: 307.2,
    })
  })

  it('resolves the hit face page id on the shared overflow atlas', () => {
    const mesh = createPlaneMesh({ idPrefix: 'overflow' })
    const base = mesh.faces[0]
    const overflowId = projectAtlasTextureId(1)
    const face: MappedFace = {
      id: 'overflow-face',
      vertexIds: [...base.vertexIds],
      baseColor: [12, 34, 56, 255],
      textureId: overflowId,
      slot: 64,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.3, v: 0.4 },
        { u: 0.5, v: 0.6 },
        { u: 0.7, v: 0.8 },
      ],
    }
    const document = createProject({
      id: 'project-overflow',
      name: 'Overflow',
      parts: [
        createPart({
          id: 'overflow-part',
          name: 'Overflow plane',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: overflowId,
          ownerPartId: 'overflow-part',
          width: 256,
          height: 265,
          pixels: new Uint8Array(256 * 265 * 4),
        },
      ],
    })

    expect(paintSampleFromHit(document, hitFor(face.id, 0.25, 0.5))).toEqual({
      textureId: overflowId,
      slot: 64,
      faceId: face.id,
      x: 64,
      y: 132.5,
    })
  })
})

describe('findDocumentFace', () => {
  it('finds a face across parts and returns null when absent', () => {
    const { document, face } = mappedPlane()
    expect(findDocumentFace(document, face.id)?.id).toBe(face.id)
    expect(findDocumentFace(document, 'missing')).toBeNull()
  })
})

/**
 * A8: paint sampling from conservative bounds-filtered hits must agree with
 * the exhaustive raycaster on sample order, face identity and image UV,
 * including skipped unpaintable surfaces, occluder edges, poses and hidden
 * parts.
 */
describe('accelerated paint sample parity (A8)', () => {
  function mappedBoxPart(
    id: string,
    options: {
      parentGroupId?: string
      position?: { x: number; y: number; z: number }
    } = {},
  ): PartRecord {
    const box = createBoxMesh({ idPrefix: id })
    return createPart({
      id,
      name: `Mapped ${id}`,
      ...(options.parentGroupId === undefined
        ? {}
        : { parentGroupId: options.parentGroupId }),
      transform: {
        ...createIdentityTransform(),
        ...(options.position === undefined
          ? {}
          : { position: options.position }),
      },
      mesh: {
        vertices: box.vertices,
        faces: box.faces.map((face, faceIndex): MappedFace => ({
          id: face.id,
          vertexIds: [...face.vertexIds],
          baseColor: face.baseColor,
          textureId: 'paint-atlas',
          slot: faceIndex % 4,
          uvs: face.vertexIds.map((_, corner) => ({
            u: ((faceIndex + 1) % 5) * 0.12 + corner * 0.07,
            v: ((faceIndex + 2) % 7) * 0.11 + corner * 0.05,
          })),
        })),
      },
    })
  }

  function mappedPlanePart(id: string, x: number, y: number, z: number): PartRecord {
    const plane = createPlaneMesh({ idPrefix: id })
    const base = plane.faces[0]!
    const face: MappedFace = {
      id: base.id,
      vertexIds: [...base.vertexIds],
      baseColor: base.baseColor,
      textureId: 'paint-atlas',
      slot: 5,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.4, v: 0.25 },
        { u: 0.45, v: 0.6 },
        { u: 0.15, v: 0.65 },
      ],
    }
    return createPart({
      id,
      name: `Mapped plane ${id}`,
      transform: {
        ...createIdentityTransform(),
        position: { x, y, z },
        rotation: { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 },
      },
      mesh: { vertices: plane.vertices, faces: [face] },
    })
  }

  function solidOccluder(id: string, x: number, y: number, z: number): PartRecord {
    return createPart({
      id,
      name: `Solid occluder ${id}`,
      transform: {
        ...createIdentityTransform(),
        position: { x, y, z },
      },
      mesh: createBoxMesh({ idPrefix: id }),
    })
  }

  function paintFixture() {
    const rig = createGroup({
      id: 'paint-rig',
      name: 'Paint rig',
      transform: createIdentityTransform(),
    })
    const mapped = [
      mappedBoxPart('paint-box-0', {
        parentGroupId: rig.id,
        position: { x: -0.6, y: 0.5, z: 0 },
      }),
      mappedBoxPart('paint-box-1', {
        parentGroupId: rig.id,
        position: { x: 0.6, y: 0.5, z: 0 },
      }),
      mappedBoxPart('paint-box-2', { position: { x: -0.6, y: -0.5, z: 0 } }),
      mappedBoxPart('paint-box-3', { position: { x: 0.6, y: -0.5, z: 0 } }),
      mappedPlanePart('paint-plane', 0, 0, 0.55),
    ]
    const solid = [
      solidOccluder('paint-solid-0', 0.15, 0.25, 0.95),
      solidOccluder('paint-solid-1', 0.55, -0.35, 0.95),
      solidOccluder('paint-solid-2', -0.5, 0.15, 0.95),
    ]
    const hidden = mappedBoxPart('paint-hidden', {
      position: { x: 0.0, y: 0.0, z: 1.7 },
    })
    const pixels = new Uint8Array(32 * 32 * 4)
    pixels.fill(180)
    for (let index = 3; index < pixels.length; index += 4) {
      pixels[index] = 255
    }
    const parts = [...mapped, ...solid, hidden]
    return {
      document: createProject({
        groups: [rig],
        parts,
        textures: [
          {
            id: 'paint-atlas',
            ownerPartId: mapped[0]!.id,
            width: 32,
            height: 32,
            pixels,
          },
        ],
      }),
      mapped,
      solid,
      hidden,
      rig,
    }
  }

  function paintFromHits(
    scene: DocumentScene,
    document: ProjectDocument,
    hits: readonly THREE.Intersection[],
  ) {
    const hitReads = hits.map((hit) => {
      const read = scene.readHit(hit)
      return read === null
        ? null
        : {
            partId: read.partId,
            faceId: read.faceId,
            triangleIndex: read.triangleIndex,
            faceTriangleIndex: read.faceTriangleIndex,
            uv: read.uv,
            distance: read.distance,
            point: read.point,
            localPoint: read.localPoint,
          }
    })
    for (const hit of hits) {
      const read = scene.readHit(hit)
      if (read === null) continue
      const sample = paintSampleFromHit(document, read)
      if (sample !== null) {
        return { sample, hitReads }
      }
    }
    return { sample: null, hitReads }
  }

  function assertParity(
    scene: DocumentScene,
    document: ProjectDocument,
    raycaster: THREE.Raycaster,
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
    const reference = paintFromHits(scene, document, referenceHits)
    const exhaustive = paintFromHits(scene, document, exhaustiveHits)
    const accelerated = paintFromHits(scene, document, acceleratedHits)
    expect(accelerated.hitReads).toEqual(reference.hitReads)
    expect(exhaustive.hitReads).toEqual(reference.hitReads)
    expect(accelerated.sample).toEqual(reference.sample)
    expect(exhaustive.sample).toEqual(reference.sample)
    expect(raycaster.near).toBe(nearBefore)
    expect(raycaster.far).toBe(farBefore)
    return { referenceHits, reference }
  }

  function sampleRays(): THREE.Raycaster[] {
    const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 100)
    camera.position.set(0, 0, 20)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    const rays: THREE.Raycaster[] = []
    for (let row = 0; row < 11; row += 1) {
      for (let column = 0; column < 11; column += 1) {
        const raycaster = new THREE.Raycaster()
        raycaster.setFromCamera(
          new THREE.Vector2(
            -0.9 + (1.8 * column) / 10,
            -0.9 + (1.8 * row) / 10,
          ),
          camera,
        )
        raycaster.near = 14
        raycaster.far = 26
        rays.push(raycaster)
      }
    }
    for (const [x, y] of [
      [0.1, 0.15],
      [0.3, -0.18],
      [-0.25, 0.25],
      [0.5, 0.5],
    ]) {
      const raycaster = new THREE.Raycaster()
      raycaster.setFromCamera(new THREE.Vector2(x, y), camera)
      raycaster.near = 14
      raycaster.far = 26
      rays.push(raycaster)
    }
    return rays
  }

  it('matches exhaustive paint targets, UVs and hit/sample order across occluders, poses and hidden parts', () => {
    const data = paintFixture()
    const scene = new DocumentScene()
    try {
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      expect(scene.instanceBatchViews()).toHaveLength(1)
      const rays = sampleRays()
      let painted = 0
      let skippedUnpaintable = 0
      const faceIds = new Set<string>()
      for (const ray of rays) {
        const result = assertParity(scene, data.document, ray)
        if (result.reference.sample !== null) {
          painted += 1
          faceIds.add(result.reference.sample.faceId)
        }
        if (result.reference.sample !== null && result.referenceHits.length > 0) {
          const firstRead = scene.readHit(result.referenceHits[0]!)
          if (
            firstRead !== null &&
            paintSampleFromHit(data.document, firstRead) === null
          ) {
            skippedUnpaintable += 1
          }
        }
      }
      expect(painted).toBeGreaterThan(5)
      expect(faceIds.size).toBeGreaterThan(1)
      // Some rays pass a batched solid occluder before reaching mapped paint.
      expect(skippedUnpaintable).toBeGreaterThan(0)

      // Pose parent with the two mapped boxes: old and new views both match.
      scene.applyPose(
        data.document,
        new Map([
          [
            data.rig.id,
            {
              position: { x: 1.25, y: -0.25, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        ]) as PoseOverrideMap,
      )
      for (const ray of rays) assertParity(scene, data.document, ray)

      // Move the solid batch members by hiding one lower slot, then restore.
      scene.setHiddenPartIds(
        new Set([data.hidden.id, data.solid[0]!.id]),
      )
      scene.sync(data.document)
      for (const ray of rays) assertParity(scene, data.document, ray)
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      for (const ray of rays) assertParity(scene, data.document, ray)
    } finally {
      scene.dispose()
    }
  })

  it('reduces exact work on sparse paint rays while keeping UV/corner identity', () => {
    const data = paintFixture()
    const scene = new DocumentScene({ instanceBatching: false })
    try {
      scene.setHiddenPartIds(new Set([data.hidden.id]))
      scene.sync(data.document)
      const ray = new THREE.Raycaster(
        new THREE.Vector3(-0.6, 0.5, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const root = scene.root.children
      const zeroCounters = () => ({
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
      })
      const offCounters = zeroCounters()
      const onCounters = zeroCounters()
      const offHits = scene.intersectObjects(ray, root, {
        acceleration: 'off',
        counters: offCounters,
      })
      const onHits = scene.intersectObjects(ray, root, {
        acceleration: 'on',
        counters: onCounters,
      })
      expect(paintFromHits(scene, data.document, onHits).hitReads).toEqual(
        paintFromHits(scene, data.document, offHits).hitReads,
      )
      expect(paintFromHits(scene, data.document, onHits).sample).toEqual(
        paintFromHits(scene, data.document, offHits).sample,
      )
      expect(onCounters.accelerated).toBe(true)
      expect(offCounters.accelerated).toBe(false)
      expect(onCounters.rootObjectTests).toBeLessThan(
        offCounters.rootObjectTests,
      )
      expect(onCounters.skippedRootObjects).toBeGreaterThan(0)
      expect(onCounters.triangleTests).toBeLessThan(
        offCounters.triangleTests / 2,
      )
    } finally {
      scene.dispose()
    }
  })
})
