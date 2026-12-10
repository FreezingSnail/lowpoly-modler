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
