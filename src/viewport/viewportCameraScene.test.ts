import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type PartRecord,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { ViewportCamera } from './cameraControls'
import {
  ditherAxisScales,
  resolveGrainFrame,
  resolveGrainOctave,
  resolveLightingRig,
} from './ditheredLighting'
import { DocumentScene } from './sceneObjects'
import {
  buildCameraHelperFrustum,
  cameraTargetEditBlock,
  outputMonitorGate,
} from './editorRenderer'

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
  documentScene: DocumentScene,
  ids: readonly string[],
  grid: THREE.GridHelper,
): FrameSnapshot {
  const matrices: Record<string, number[]> = {}
  const worldCorners: Record<string, number[]> = {}

  for (const id of ids) {
    const object = documentScene.getPartObject(id)?.object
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
      const before = snapshot(documentScene, ids, grid)
      const groundCornerBefore = new THREE.Vector3().fromArray(
        before.worldCorners['part-ground'],
      )

      cameraRig.orbit(140, -30)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)

      cameraRig.pan(60, 40)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)

      cameraRig.zoom(-240)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)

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

  it('applies the current pose through sync on a fresh scene (antialias recreation)', () => {
    // F05: when the antialias-keyed mount effect recreates the renderer,
    // the structural effect re-pushes the document WITH the current pose
    // overrides. A fresh DocumentScene must therefore land posed after
    // sync alone, identical to sync + applyPose.
    const document = createProject({ parts: [unitPart()] })
    const pose: PoseOverrideMap = new Map([
      [
        'part-box',
        {
          position: { x: 5, y: 0.5, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    const fresh = new DocumentScene()
    const posed = new DocumentScene()
    try {
      fresh.sync(document, pose)
      posed.sync(document)
      posed.applyPose(document, pose)

      const freshObject = fresh.getPartObject('part-box')!.object
      const posedObject = posed.getPartObject('part-box')!.object
      freshObject.updateMatrixWorld(true)
      posedObject.updateMatrixWorld(true)
      expect(freshObject.matrixWorld.equals(posedObject.matrixWorld)).toBe(
        true,
      )
      const position = new THREE.Vector3().setFromMatrixPosition(
        freshObject.matrixWorld,
      )
      expect(position.x).toBeCloseTo(5)
    } finally {
      fresh.dispose()
      posed.dispose()
    }
  })

  it('ends an edit + pose landing in one frame at edited geometry under the new pose', () => {
    // F05: a document edit and a pose change in the same commit run the
    // structural sync with the new pose; the pose effect then coalesces
    // its duplicate applyPose. At the scene layer that contract is:
    // sync(edited, newPose) shows the edit posed, and a following
    // applyPose(edited, newPose) changes nothing.
    const document = createProject({ parts: [groundPart(), unitPart()] })
    const poseAt = (x: number): PoseOverrideMap =>
      new Map([
        [
          'part-box',
          {
            position: { x, y: 0.5, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      ])
    const edited = {
      ...document,
      parts: document.parts.map((part) =>
        part.id === 'part-box'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                vertices: part.mesh.vertices.map((vertex) => ({
                  ...vertex,
                  position: { ...vertex.position, x: vertex.position.x * 2 },
                })),
              },
            }
          : part,
      ),
    }
    const documentScene = new DocumentScene()
    try {
      documentScene.sync(document, poseAt(5))
      documentScene.sync(edited, poseAt(7))

      const object = documentScene.getPartObject('part-box')!.object
      object.updateMatrixWorld(true)
      expect(
        new THREE.Vector3().setFromMatrixPosition(object.matrixWorld).x,
      ).toBeCloseTo(7)
      object.geometry.computeBoundingBox()
      expect(
        object.geometry.boundingBox!.max.x - object.geometry.boundingBox!.min.x,
      ).toBeCloseTo(2)

      const before = [...object.matrixWorld.elements]
      documentScene.applyPose(edited, poseAt(7))
      object.updateMatrixWorld(true)
      expect([...object.matrixWorld.elements]).toEqual(before)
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

/**
 * D03 (lowpoly-modler-krs.1.3): the grain frame follows the real camera and
 * logical height through zoom, resize and projection switches, pushed into
 * the shared uniforms only — no material allocation, and no threshold
 * motion when only the lights move at a fixed camera.
 */
describe('grain lighting frame wiring (D03)', () => {
  function grainScene() {
    const base = createProject({ parts: [unitPart()] })
    const document = {
      ...base,
      presentation: {
        background: [24, 24, 28] as [number, number, number],
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 1, bands: 3 },
      },
    }
    const documentScene = new DocumentScene()
    documentScene.sync(document)
    const cameraRig = new ViewportCamera()
    cameraRig.setViewportSize(1280, 800)
    const partObject = documentScene.getPartObject('part-box')!
    const material = partObject.materials[0] as THREE.ShaderMaterial
    return { document, documentScene, cameraRig, material }
  }

  it('pushes real projection + logical height, and follows ortho switches', () => {
    const { documentScene, cameraRig, material } = grainScene()
    try {
      const uniforms = material.uniforms
      // Before any frame push: invalid legacy fallback (D02 pitch).
      expect(uniforms.uGrainFrameValid.value).toBe(0)

      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(uniforms.uGrainFrameValid.value).toBe(1)
      expect(uniforms.uGrainOrthographic.value).toBe(0)
      expect(uniforms.uGrainProjectionScale.value).toBeCloseTo(
        Math.abs(cameraRig.camera.projectionMatrix.elements[5]),
        12,
      )
      expect(uniforms.uGrainLogicalHeight.value).toBe(800)

      // Camera switch to orthographic: flag flips, p follows the ortho rig.
      cameraRig.setNamedView('front')
      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(uniforms.uGrainOrthographic.value).toBe(1)
      expect(uniforms.uGrainFrameValid.value).toBe(1)
      expect(uniforms.uGrainProjectionScale.value).toBeCloseTo(
        Math.abs(cameraRig.camera.projectionMatrix.elements[5]),
        12,
      )

      // Ortho zoom changes the projection coefficient; frame follows.
      const pBefore = uniforms.uGrainProjectionScale.value
      cameraRig.zoom(-240)
      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(uniforms.uGrainProjectionScale.value).not.toBe(pBefore)

      // Back to perspective.
      cameraRig.setPerspective()
      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(uniforms.uGrainOrthographic.value).toBe(0)
      expect(uniforms.uGrainFrameValid.value).toBe(1)
    } finally {
      documentScene.dispose()
    }
  })

  it('follows resize (logical height) and zoom without allocating materials', () => {
    const { documentScene, cameraRig, material } = grainScene()
    try {
      const uniforms = material.uniforms
      const frameUniforms = [
        uniforms.uGrainProjectionScale,
        uniforms.uGrainLogicalHeight,
        uniforms.uGrainOrthographic,
        uniforms.uGrainFrameValid,
      ]
      documentScene.setLightingFrame(cameraRig.camera, 800)

      // Resize: logical height is the CSS height, never device pixels.
      cameraRig.setViewportSize(880, 440)
      documentScene.setLightingFrame(cameraRig.camera, 440)
      expect(uniforms.uGrainLogicalHeight.value).toBe(440)

      // Repeated zoom + frame pushes: same material, same uniform objects.
      for (let step = 0; step < 5; step += 1) {
        cameraRig.zoom(-120)
        documentScene.setLightingFrame(cameraRig.camera, 440)
      }
      const partObject = documentScene.getPartObject('part-box')!
      expect(partObject.materials[0]).toBe(material)
      expect([
        uniforms.uGrainProjectionScale,
        uniforms.uGrainLogicalHeight,
        uniforms.uGrainOrthographic,
        uniforms.uGrainFrameValid,
      ]).toEqual(frameUniforms)
      expect(uniforms.uGrainFrameValid.value).toBe(1)
      expect(uniforms.uGrainLogicalHeight.value).toBe(440)
    } finally {
      documentScene.dispose()
    }
  })

  it('keeps pitch fixed when lights move at a fixed camera', () => {
    const { document, documentScene, cameraRig, material } = grainScene()
    try {
      const uniforms = material.uniforms
      documentScene.setLightingFrame(cameraRig.camera, 800)
      const frameBefore = resolveGrainFrame(cameraRig.camera, 800)
      const selectionBefore = resolveGrainOctave(frameBefore, 2, 12)
      const frameValuesBefore = [
        uniforms.uGrainProjectionScale.value,
        uniforms.uGrainLogicalHeight.value,
        uniforms.uGrainOrthographic.value,
        uniforms.uGrainFrameValid.value,
      ]
      const directionBefore = [...uniforms.uLightDirection.value.toArray()]

      // Move the sun via the P03 preview seam; camera untouched.
      documentScene.previewLightingRig(
        resolveLightingRig({
          ...document.presentation,
          directional: {
            color: [255, 255, 255],
            intensity: 1,
            direction: { x: -0.2, y: 0.3, z: 0.9 },
          },
        }),
      )
      documentScene.setLightingFrame(cameraRig.camera, 800)

      // The light really moved…
      expect(uniforms.uLightDirection.value.toArray()).not.toEqual(directionBefore)
      // …but every pitch input is bit-identical (no threshold motion).
      expect([
        uniforms.uGrainProjectionScale.value,
        uniforms.uGrainLogicalHeight.value,
        uniforms.uGrainOrthographic.value,
        uniforms.uGrainFrameValid.value,
      ]).toEqual(frameValuesBefore)
      expect(resolveGrainOctave(resolveGrainFrame(cameraRig.camera, 800), 2, 12)).toEqual(
        selectionBefore,
      )
    } finally {
      documentScene.dispose()
    }
  })

  it('tolerates malformed frame input with the legacy fallback', () => {
    const { documentScene, cameraRig, material } = grainScene()
    try {
      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(material.uniforms.uGrainFrameValid.value).toBe(1)
      documentScene.setLightingFrame(cameraRig.camera, Number.NaN)
      expect(material.uniforms.uGrainFrameValid.value).toBe(0)
      documentScene.setLightingFrame(cameraRig.camera, 0)
      expect(material.uniforms.uGrainFrameValid.value).toBe(0)
      documentScene.setLightingFrame(cameraRig.camera, 800)
      expect(material.uniforms.uGrainFrameValid.value).toBe(1)
    } finally {
      documentScene.dispose()
    }
  })
})

/**
 * D03 source guard: the mounting effect must push the grain frame after
 * resize and before every render (covering zoom/orbit/pan/camera-switch
 * mutations), with the logical CSS height — the React component cannot be
 * mounted under Node (WebGL), so the seam is pinned structurally here and
 * exercised live by the lighting-comparison harness.
 */
describe('Viewport grain-frame wiring (D03)', () => {
  const source = readFileSync(new URL('./Viewport.tsx', import.meta.url), 'utf8')

  it('pushes the frame in resize and in the render loop', () => {
    expect(source).toContain('const syncLightingFrame')
    expect(source).toContain(
      'documentScene.setLightingFrame(cameraRig.camera, host.clientHeight)',
    )
    // One definition + calls from resize() and animate() (pre-render).
    expect(source.split('syncLightingFrame()').length - 1).toBeGreaterThanOrEqual(2)
    const resizeAt = source.indexOf('const resize = ')
    const resizeCall = source.indexOf('syncLightingFrame()', resizeAt)
    const resizeEnd = source.indexOf('const resizeObserver', resizeAt)
    expect(resizeCall).toBeGreaterThan(resizeAt)
    expect(resizeCall).toBeLessThan(resizeEnd)
    const animateAt = source.indexOf('const animate = ')
    const animateCall = source.indexOf('syncLightingFrame()', animateAt)
    const renderAt = source.indexOf(
      'renderViewportDisplayFrame({',
      animateAt,
    )
    expect(animateCall).toBeGreaterThan(animateAt)
    expect(renderAt).toBeGreaterThan(animateAt)
    expect(animateCall).toBeLessThan(renderAt)
  })

  it('uses logical CSS height, never the drawing-buffer size', () => {
    const at = source.indexOf('.setLightingFrame(cameraRig.camera,')
    expect(at).toBeGreaterThanOrEqual(0)
    const arg = source.slice(at, source.indexOf(')', at))
    expect(arg).toContain('host.clientHeight')
    expect(arg).not.toContain('PixelRatio')
    expect(arg).not.toContain('getSize')
    expect(arg).not.toContain('drawingBuffer')
  })
})

/**
 * F05 source guard (lowpoly-modler-5sr.5): the React Viewport cannot be
 * mounted in the Node test environment (WebGL), so the effect split is
 * pinned structurally. The structural effect is the only
 * DocumentScene.sync call site and its dependency list carries only
 * genuine scene inputs; selection/snap/tool/mode/face-selection changes
 * must never re-enter it. The browser-side counts live in
 * test/desktop/dom/viewport-sync-flow.mjs.
 */
describe('Viewport sync effect split (F05)', () => {
  const source = readFileSync(
    new URL('./Viewport.tsx', import.meta.url),
    'utf8',
  )

  function depsSlice(needle: string): string {
    const at = source.indexOf(needle)
    expect(at, `missing call site: ${needle}`).toBeGreaterThanOrEqual(0)
    const depsStart = source.indexOf('}, [', at)
    const depsEnd = source.indexOf('])', depsStart)
    expect(depsStart).toBeGreaterThan(at)
    expect(depsEnd).toBeGreaterThan(depsStart)
    return source.slice(depsStart, depsEnd)
  }

  it('has exactly one structural sync and one pose call site', () => {
    expect(source.split('.documentScene.sync(').length - 1).toBe(1)
    expect(source.split('.documentScene.applyPose(').length - 1).toBe(1)
  })

  it('keeps selection, snap, tool and preview-selection deps off the structural sync', () => {
    const deps = depsSlice(
      'runtime.documentScene.sync(props.document, effectivePoseOverrides, lightSample)',
    )
    for (const required of [
      'props.document',
      'props.hiddenPartIds',
      'props.outlines',
      'props.previewOverrides',
      'antialiasKey',
    ]) {
      expect(deps, `structural deps missing ${required}`).toContain(required)
    }
    for (const forbidden of [
      'selectedPartId',
      'selectedGroupId',
      'snapEnabled',
      'snapSettings',
      'transformTool',
      'interactionMode',
      'lockedPartIds',
      'intersectionPair',
      'setPivotEnabled',
      'selectedFace',
      'selectedCorner',
      'cutFacePreview',
      'bevelPreview',
      'pointEditing',
      'props.mode',
      'props.poseOverrides',
      'effectivePoseOverrides',
    ]) {
      expect(deps, `structural deps must not contain ${forbidden}`).not.toContain(
        forbidden,
      )
    }
  })

  it('keeps the pose effect on pose + antialias deps only', () => {
    const deps = depsSlice(
      'runtime.documentScene.applyPose(props.document, effectivePoseOverrides, lightSample)',
    )
    expect(deps).toContain('effectivePoseOverrides')
    expect(deps).toContain('antialiasKey')
    for (const forbidden of [
      'selectedPartId',
      'snapEnabled',
      'transformTool',
      'props.document',
    ]) {
      expect(deps, `pose deps must not contain ${forbidden}`).not.toContain(
        forbidden,
      )
    }
  })

  it('gives every split effect the antialias key and reads no snap props', () => {
    const regionStart = source.indexOf('// Structural sync (lowpoly-modler-5sr.5)')
    expect(regionStart).toBeGreaterThanOrEqual(0)
    const regionEnd = source.indexOf('useImperativeHandle', regionStart)
    const region = source.slice(regionStart, regionEnd)
    // Structural, pose, selection, widget, shape and overlay effects.
    expect(region.split('antialiasKey,').length - 1).toBeGreaterThanOrEqual(6)
    expect(region).not.toContain('props.snapEnabled')
    expect(region).not.toContain('props.snapSettings')
    expect(region.split('.documentScene.sync(').length - 1).toBe(1)
    expect(region.split('.documentScene.applyPose(').length - 1).toBe(1)
  })
})

/**
 * FL8.5: free look, local fly movement, picked orbit pivot and focus keep the
 * world geometry and grid fixed. The React viewport cannot mount in Node, so
 * the keyboard/pilot wiring is pinned structurally alongside the live rig
 * behavior it drives.
 */
describe('Viewport camera pilot and picked-pivot navigation (FL8.5)', () => {
  const viewportSource = readFileSync(
    new URL('./Viewport.tsx', import.meta.url),
    'utf8',
  )
  const appSource = readFileSync(
    new URL('../App.tsx', import.meta.url),
    'utf8',
  )

  it('free look, local fly movement and a picked far pivot leave world geometry fixed', () => {
    const { documentScene, scene, grid, cameraRig } = setup()
    const ids = ['part-ground', 'part-box']
    try {
      const before = snapshot(documentScene, ids, grid)
      cameraRig.orbit(40, -20)
      const eye = cameraRig.perspective.position.clone()
      cameraRig.look(70, 25)
      expect(cameraRig.perspective.position.distanceTo(eye)).toBeCloseTo(0, 6)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)

      cameraRig.setOrbitPivot({ x: 20, y: 1, z: -20 })
      const pivotBefore = cameraRig.getOrbitPivot()
      cameraRig.orbit(80, 30)
      expect(cameraRig.getOrbitPivot()).toEqual(pivotBefore)
      cameraRig.fly(1, -0.5, 0.25, 0.4)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)

      // Focus the wide ground: target becomes its centre and the picked
      // pivot returns to the look target; geometry stays identical.
      const ground = documentScene.getPartObject('part-ground')!
      ground.object.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(ground.object)
      cameraRig.frame(box)
      expect(cameraRig.target.x).toBeCloseTo(0, 6)
      expect(cameraRig.target.y).toBeCloseTo(-0.11, 6)
      expect(cameraRig.target.z).toBeCloseTo(0, 6)
      expect(cameraRig.getOrbitPivot().picked).toBe(false)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(before)
    } finally {
      documentScene.dispose()
    }
  })

  it('wires Fly drag, local keyboard movement, blur/lost-focus cleanup and pivot picking', () => {
    for (const required of [
      'flyMovementFromKeys',
      'resolveCameraKeyCommand',
      'cameraRig.look(deltaX, deltaY)',
      'cameraRig.fly(',
      'cameraNavigationEnabledRef',
      'window.addEventListener(\'keydown\', onCameraKeyDown)',
      'window.addEventListener(\'keyup\', onCameraKeyUp)',
      'window.addEventListener(\'blur\', onCameraWindowBlur)',
      'window.removeEventListener(\'keydown\', onCameraKeyDown)',
      'window.removeEventListener(\'keyup\', onCameraKeyUp)',
      'window.removeEventListener(\'blur\', onCameraWindowBlur)',
      'heldFlyKeys.clear()',
      'stopFlyLoop()',
      'stopFlyMotion',
      'stopCameraFlyMotion',
      'isCameraInteractionActive',
      "interactionModeRef.current !== 'fly'",
      'isTextInputTarget(event.target)',
      'pickSurfacePointAt',
      'cameraRig.setOrbitPivot(picked.point)',
      'orbit-pivot-indicator',
      'host.dataset.orbitPivotPicked',
      'host.dataset.orbitPivotPickMode',
      'beginOrbitPivotPick',
      'restoreRigSnapshot',
      'captureRigSnapshot',
      'focusSelectionNow',
      'onCameraChangeRef',
      'onCameraSpeedChangeRef',
      'onOrbitPivotPickRef',
    ]) {
      expect(viewportSource, `Viewport missing ${required}`).toContain(required)
    }
    // Paint/tool samples still win over the Fly left-drag path and active
    // drags block keyboard movement before it can mutate the rig.
    expect(viewportSource).toContain('resolveCameraDrag({')
    expect(viewportSource).toContain('if (mode === \'orbit\' || mode === \'pan\' || mode === \'look\')')
    expect(viewportSource).toContain('if (event.key === \'Escape\' && pivotPickArmed)')
    expect(viewportSource).toContain('pointerType: event.pointerType')
  })

  it('wires pilot draft Apply/Cancel, Escape and focus gating in the editor shell', () => {
    for (const required of [
      'planCameraPilotApply',
      'captureRigSnapshot()',
      'restoreRigSnapshot(',
      'Pilot cancelled · previous view restored',
      'onCameraPilotPick',
      'onOrbitPivotPick={handleOrbitPivotPicked}',
      'cameraNavigationEnabled={',
      'isTextTarget(event.target)',
      'event.key !== \'Escape\'',
      'data-camera-pilot="',
      'data-camera-pilot-apply="',
      'data-camera-pilot-cancel="',
      'data-camera-pilot-banner="',
      'data-camera-nav="orbit"',
      'data-camera-nav="fly"',
      'data-camera-speed-value="',
      'data-camera-speed-up="',
      'data-camera-speed-down="',
      'data-camera-pilot-pick-pivot="',
      'data-camera-pilot-focus="',
      'commands: [planned.command]',
      'baseRevision: pilot.baselineRevision',
      'stopCameraFlyMotion',
      'isCameraInteractionActive',
      'sidebarDragRef.current !== null',
      'lightGesture.activeOwner !== null',
    ]) {
      const needle = required === 'onCameraPilotPick' ? 'onOrbitPivotPick' : required
      expect(appSource, `App missing ${needle}`).toContain(needle)
    }
    expect(appSource).toContain('Unlock the camera before piloting it')
    expect(appSource).toContain('Unlock the camera before replacing it')
  })
})

/**
 * FL8.6: saved-camera helper frusta, editable target handles and the
 * collapsible clean output monitor. The React viewport/DOM monitor cannot
 * mount in Node (WebGL), so pure geometry/policy and structural wiring are
 * pinned here alongside the live geometry invariance checks.
 */
describe('Viewport camera helper layer and output monitor (FL8.6)', () => {
  const viewportSource = readFileSync(
    new URL('./Viewport.tsx', import.meta.url),
    'utf8',
  )
  const appSource = readFileSync(
    new URL('../App.tsx', import.meta.url),
    'utf8',
  )
  const cssSource = readFileSync(
    new URL('../App.css', import.meta.url),
    'utf8',
  )

  it('keeps editor orbit independent from a saved camera frustum and aim line', () => {
    const { documentScene, scene, grid, cameraRig } = setup()
    const ids = ['part-ground', 'part-box']
    const record: NamedCameraRecord = {
      id: 'camera-dock',
      name: 'Dock',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 45,
    }
    try {
      const beforeGeometry = snapshot(documentScene, ids, grid)
      const beforeHelper = buildCameraHelperFrustum(record, 16 / 9)!
      const beforeViewport = cameraRig.getCameraState()
      cameraRig.orbit(120, 35)
      cameraRig.zoom(-180)
      scene.updateMatrixWorld(true)
      expect(snapshot(documentScene, ids, grid)).toEqual(beforeGeometry)
      expect(cameraRig.getCameraState()).not.toEqual(beforeViewport)
      // Saved camera frustum/aim/target are world records independent of the
      // editor rig, so orbiting the editor leaves the monitor camera fixed.
      expect(buildCameraHelperFrustum(record, 16 / 9)).toEqual(beforeHelper)
      expect(beforeHelper.aimLine.slice(3)).toEqual([0, 0.5, 0])
    } finally {
      documentScene.dispose()
    }
  })

  it('scales helper frustum width on viewport resize and caps monitor gates', () => {
    const record: NamedCameraRecord = {
      id: 'camera-resize',
      name: 'Resize',
      position: { x: 0, y: 2, z: 8 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
    }
    const wide = buildCameraHelperFrustum(record, 16 / 9)!
    const narrow = buildCameraHelperFrustum(record, 1)! 
    expect(wide.segments).not.toEqual(narrow.segments)
    expect(wide.aimLine).toEqual(narrow.aimLine)
    expect(outputMonitorGate({ width: 960, height: 540 })).toEqual({
      width: 384,
      height: 216,
    })
    expect(outputMonitorGate({ width: 540, height: 960 })).toEqual({
      width: 216,
      height: 384,
    })
  })

  it('blocks locked camera handles and stale revisions before planning an edit', () => {
    const locked: NamedCameraRecord = {
      id: 'camera-locked',
      name: 'Locked',
      position: { x: 4, y: 3, z: 6 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      locked: true,
    }
    const open: NamedCameraRecord = { ...locked, id: 'camera-open', locked: false }
    const base = {
      cameraMode: true,
      helpersVisible: true,
      sessionIsEditing: false,
      baselineRevision: 5,
      currentRevision: 5,
      baselineGeneration: 2,
      currentGeneration: 2,
    }
    expect(cameraTargetEditBlock({ ...base, record: locked })).toBe('camera-locked')
    expect(
      cameraTargetEditBlock({
        ...base,
        record: open,
        currentRevision: 6,
      }),
    ).toBe('stale-revision')
    expect(
      cameraTargetEditBlock({
        ...base,
        record: open,
        currentGeneration: 3,
      }),
    ).toBe('stale-revision')
    expect(cameraTargetEditBlock({ ...base, record: undefined })).toBe(
      'camera-missing',
    )
    expect(
      cameraTargetEditBlock({ ...base, record: open, cameraMode: false }),
    ).toBe('camera-mode-off')
    expect(cameraTargetEditBlock({ ...base, record: open })).toBeNull()
  })

  it('keeps helper layer outside DocumentScene, off normal picks and out of capture', () => {
    expect(viewportSource).toContain("cameraHelperGroup.name = 'CameraHelperLayer'")
    expect(viewportSource).toContain('scene.add(cameraHelperGroup)')
    expect(viewportSource).not.toContain('documentScene.root.add(cameraHelperGroup)')
    expect(viewportSource).toContain('pickCameraHelperAt(')
    expect(viewportSource).toContain(
      "cameraHelpersRef.current?.cameraMode === true",
    )
    // Picks only intercept in camera mode, after the pivot pick and before
    // part/socket selection; normal part clicks never see helper geometry.
    const pickAt = viewportSource.indexOf('pickCameraHelperAt(event.clientX')
    const partPickAt = viewportSource.indexOf(
      'pickPartAt(event.clientX, event.clientY)',
      pickAt,
    )
    expect(pickAt).toBeGreaterThan(0)
    expect(partPickAt).toBeGreaterThan(pickAt)
    expect(viewportSource).toContain('record.locked === true')
    expect(viewportSource).toContain('translateCameraTargetDrag(')
    expect(viewportSource).toContain('baselineRevision: documentRevisionRef.current')
    expect(viewportSource).toContain('baselineGeneration: projectGenerationRef.current')
    expect(viewportSource).toContain('onTargetDragEnd?.({')
    expect(viewportSource).not.toContain('scene.add(documentScene.root);\n    scene.add(documentScene.guidesRoot)\n    scene.add(cameraHelperGroup)')
  })

  it('wires viewport flythrough control-point editing and path preview outside DocumentScene (FL8.13)', () => {
    expect(viewportSource).toContain('sampleCameraFlythroughPath(')
    expect(viewportSource).toContain("line.name = 'CameraPathPreview'")
    expect(viewportSource).toContain('beginCameraPathPointDrag(')
    expect(viewportSource).toContain('cameraPathDragPreview')
    expect(viewportSource).toContain('camera-path-point')
    expect(viewportSource).toContain('cameraPathEditable')
    expect(viewportSource).toContain('translateCameraTargetDrag(')
    expect(viewportSource).not.toContain('documentScene.root.add(cameraHelperGroup)')
    for (const required of [
      'onApplyCameraFollow: handleAnimationApplyCameraFollow',
      'onApplyCameraFlythrough: handleAnimationApplyCameraFlythrough',
      'cameraPathPoints: flythroughPoints',
      'cameraPathClosed: flythroughClosed',
      'handleCameraPathMovePoint',
      'planCameraFollowPreset',
      'planCameraSplineFlythrough',
    ]) {
      expect(appSource, `App missing ${required}`).toContain(required)
    }
    expect(cssSource).toContain('.camera-path-point')
    expect(cssSource).toContain("data-camera-path-editable='true'")
  })

  it('wires the collapsible output monitor keyed by output, gate, revision and playhead', () => {
    for (const required of [
      'OutputMonitorPanel',
      'buildOutputMonitorCapture',
      'OutputMonitorController',
      'openGifCaptureSession',
      'data-output-monitor-toggle',
      'data-output-monitor-preview',
      'data-output-monitor-key',
      'data-output-monitor-revision',
      'data-output-monitor-playhead-frame',
      'data-output-monitor-gate',
      'data-output-monitor-camera-helpers',
      'data-output-monitor-use-view',
      'data-output-monitor-guides',
      'data-output-monitor-active',
      'data-output-monitor-frames',
      'controller.dispose()',
      'URL.revokeObjectURL',
      'key={projectLifecycle.generation}',
      'cameraHelpers={viewportCameraHelpers}',
      'cameraTargetEditBlock({',
      'commands: [planned.command]',
      'handleCameraTargetDragEnd',
      'data-camera-helpers-toggle',
    ]) {
      expect(appSource, `App missing ${required}`).toContain(required)
    }
    expect(viewportSource).toContain('syncCameraHelpers')
    expect(viewportSource).toContain('disposeCameraHelpers()')
    expect(viewportSource).toContain('cameraHelperDragPreview')
    expect(cssSource).toContain('.camera-helper-target')
    expect(cssSource).toContain('.output-monitor-dock')
    expect(cssSource).toContain('@media (max-width: 720px)')
  })
})
