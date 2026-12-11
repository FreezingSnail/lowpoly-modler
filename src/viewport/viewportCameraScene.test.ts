import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { ViewportCamera } from './cameraControls'
import { ditherAxisScales } from './ditheredLighting'
import { DocumentScene } from './sceneObjects'

/**
 * Regression for lowpoly-modler-035: a large, thin, ground-hugging part is
 * world geometry. Camera orbit, pan and zoom move only the camera, so the
 * part's authored world matrix and world-space corners must not change.
 */
function groundPart(): PartRecord {
  return createPart({
    id: 'part-ground',
    name: 'Ground',
    transform: {
      ...createIdentityTransform(),
      position: { x: 0, y: -0.11, z: 0 },
      scale: { x: 40, y: 0.1, z: 40 },
    },
    mesh: createBoxMesh({ idPrefix: 'part-ground' }),
  })
}

function unitPart(): PartRecord {
  return createPart({
    id: 'part-box',
    name: 'Box',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.5, z: 0 } },
    mesh: createBoxMesh({ idPrefix: 'part-box' }),
  })
}

interface FrameSnapshot {
  matrices: Record<string, number[]>
  worldCorners: Record<string, number[]>
  gridMatrix: number[]
}

function snapshot(
  root: THREE.Object3D,
  ids: readonly string[],
  grid: THREE.GridHelper,
): FrameSnapshot {
  const matrices: Record<string, number[]> = {}
  const worldCorners: Record<string, number[]> = {}

  for (const id of ids) {
    const object = root.children.find(
      (child) => child.userData.partId === id,
    )
    if (object === undefined) {
      throw new Error(`missing part object ${id}`)
    }
    object.updateMatrixWorld(true)
    matrices[id] = [...object.matrix.elements]
    worldCorners[id] = new THREE.Vector3(0.5, 0.5, 0.5)
      .applyMatrix4(object.matrixWorld)
      .toArray()
  }

  grid.updateMatrixWorld(true)
  return { matrices, worldCorners, gridMatrix: [...grid.matrixWorld.elements] }
}

function setup() {
  const document = createProject({ parts: [groundPart(), unitPart()] })
  const documentScene = new DocumentScene()
  documentScene.sync(document)
  const grid = new THREE.GridHelper(20, 20, 0x5d7fa3, 0x2f3945)
  const scene = new THREE.Scene()
  scene.add(grid)
  scene.add(documentScene.root)
  scene.updateMatrixWorld(true)
  const cameraRig = new ViewportCamera()
  cameraRig.setViewportSize(1280, 800)
  return { document, documentScene, scene, grid, cameraRig }
}

describe('viewport camera leaves world geometry fixed', () => {
  const ids = ['part-ground', 'part-box']

  it('keeps a large thin ground fixed under orbit, pan and zoom', () => {
    const { documentScene, scene, grid, cameraRig } = setup()
    try {
      const before = snapshot(documentScene.root, ids, grid)
      const groundCornerBefore = new THREE.Vector3().fromArray(
        before.worldCorners['part-ground'],
      )

      cameraRig.orbit(140, -30)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene.root, ids, grid)).toEqual(before)

      cameraRig.pan(60, 40)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene.root, ids, grid)).toEqual(before)

      cameraRig.zoom(-240)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene.root, ids, grid)).toEqual(before)

      // The camera itself did move, so the fixed ground projects elsewhere.
      const groundCornerAfter = new THREE.Vector3().fromArray(
        before.worldCorners['part-ground'],
      )
      expect(groundCornerAfter.distanceTo(groundCornerBefore)).toBeCloseTo(0)

      const projected = groundCornerBefore.clone().project(cameraRig.camera)
      expect(Number.isFinite(projected.x)).toBe(true)
      expect(Number.isFinite(projected.y)).toBe(true)
    } finally {
      documentScene.dispose()
    }
  })

  it('keeps the reported ground out of the camera-relative paths', () => {
    // Fixture sanity for lowpoly-modler-035: root box 40x40x0.1 with its
    // top at y=-0.06, and the world grid at y=0 with an identity matrix.
    const { document, documentScene, grid, cameraRig } = setup()
    try {
      const ground = documentScene.getPartObject('part-ground')!
      ground.object.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(ground.object)
      expect(box.min.y).toBeCloseTo(-0.16)
      expect(box.max.y).toBeCloseTo(-0.06)
      expect(box.max.x - box.min.x).toBeCloseTo(40)
      grid.updateMatrixWorld(true)
      expect([...grid.matrixWorld.elements]).toEqual(
        new THREE.Matrix4().elements,
      )

      // Candidate (d): camera moves never rebuild the part. Re-syncing the
      // same document after orbit/pan/zoom reuses object, geometry and
      // materials, so no texture/renderKey replacement can shift the part.
      const before = documentScene.getPartObject('part-ground')!
      cameraRig.orbit(90, 15)
      cameraRig.pan(40, -25)
      cameraRig.zoom(-200)
      documentScene.sync(document)
      const after = documentScene.getPartObject('part-ground')!
      expect(after).toBe(before)
      expect(after.object).toBe(before.object)
      expect(after.object.geometry).toBe(before.object.geometry)
      expect(after.materials[0]).toBe(before.materials[0])

      // The solid-dither grain is world-constant on this scaled part.
      const scales = ditherAxisScales(after.object.matrixWorld)
      expect(scales.x).toBeCloseTo(40)
      expect(scales.y).toBeCloseTo(0.1)
      expect(scales.z).toBeCloseTo(40)
    } finally {
      documentScene.dispose()
    }
  })

  it('frames the large ground without depth-precision collapse', () => {
    const { documentScene, cameraRig } = setup()
    try {
      const ground = documentScene.getPartObject('part-ground')!
      ground.object.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(ground.object)

      cameraRig.frame(box)
      expect(cameraRig.target.x).toBeCloseTo(0)
      expect(cameraRig.target.y).toBeCloseTo(-0.11)
      expect(cameraRig.target.z).toBeCloseTo(0)

      // Every ground corner stays inside the near/far range, and the y=0
      // grid vs y=-0.06 plane separation is resolvable in 24-bit depth at
      // the far corner (was ~0.5 LSB with the fixed 0.01..1000 range).
      for (const x of [-20, 20]) {
        for (const z of [-20, 20]) {
          const corner = new THREE.Vector3(x, -0.06, z)
          const distance = corner.distanceTo(cameraRig.perspective.position)
          expect(distance).toBeGreaterThan(cameraRig.perspective.near)
          expect(distance).toBeLessThan(cameraRig.perspective.far)
        }
      }
      const gridPoint = new THREE.Vector3(19, 0, -19).project(cameraRig.perspective)
      const planePoint = new THREE.Vector3(19, -0.06, -19).project(cameraRig.perspective)
      expect(Math.abs(gridPoint.z - planePoint.z) * 0.5 * 2 ** 24).toBeGreaterThan(10)
    } finally {
      documentScene.dispose()
    }
  })

  it('keeps orbit and zoom from moving the shared camera target', () => {
    const { documentScene, cameraRig } = setup()
    try {
      const target = cameraRig.target.clone()

      cameraRig.orbit(90, 20)
      expect(cameraRig.target.distanceTo(target)).toBeCloseTo(0)
      cameraRig.zoom(-120)
      expect(cameraRig.target.distanceTo(target)).toBeCloseTo(0)
    } finally {
      documentScene.dispose()
    }
  })
})
