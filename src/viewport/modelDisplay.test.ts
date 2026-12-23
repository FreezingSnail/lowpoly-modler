import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type PointLightRecord,
  type TextureRecord,
  type Transform,
} from '../editor/document'
import type { PoseOverrideMap } from '../scene/sceneMath'
import {
  createViewportDisplayState,
  desiredViewportDisplay,
  effectiveViewportDisplay,
  reduceViewportDisplay,
} from '../ui/viewportDisplay'
import { ReferenceLayer } from '../ui/ReferenceLayer'
import { deriveModelEdgePositions } from './modelEdges'
import { EDGE_DIMMED_OPACITY_SCALE } from './modelEdgeOverlay'
import { PointLightGizmoOverlay } from './pointLightGizmo'
import {
  DEFAULT_EFFECTIVE_VIEWPORT_DISPLAY,
  MODEL_DISPLAY_DEPTH_MATERIAL_NAME,
  MODEL_DISPLAY_ROOT_NAME,
  ModelDisplayController,
  createModelDisplayDepthMaterial,
  renderModelDisplayFrame,
  resolveModelDisplayRenderPlan,
} from './modelDisplay'
import {
  LEGACY_EFFECTIVE_VIEWPORT_DISPLAY,
  XRAY_SURFACE_OPACITY,
  XrayMaterialOverride,
  createDefaultViewportDisplayState,
  renderViewportDisplayFrame,
  resolveViewportOverlayVisibility,
  type ViewportOverlayVisibility,
} from './Viewport'
import { paintSampleFromHit } from './paintInteraction'
import { DocumentScene } from './sceneObjects'
import { pickShapeFaceFromIntersections } from './shapePicking'

function vertex(id: string, x: number, y: number, z = 0): MeshVertex {
  return { id, position: { x, y, z } }
}

function solidFace(id: string, vertexIds: string[]): Face {
  return {
    id,
    vertexIds,
    baseColor: [200, 200, 200, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mappedFace(
  id: string,
  vertexIds: string[],
  textureId = 'texture-paint',
): MappedFace {
  return {
    id,
    vertexIds,
    baseColor: [255, 255, 255, 255],
    textureId,
    slot: 0,
    uvs: vertexIds.map((_, index) => ({
      u: index / Math.max(1, vertexIds.length - 1),
      v: index / Math.max(1, vertexIds.length - 1),
    })),
  }
}

function quadMesh(
  offset = 0,
  face: Face = solidFace('face-quad', ['q0', 'q1', 'q2', 'q3']),
): Mesh {
  return {
    vertices: [
      vertex('q0', offset, 0, 0),
      vertex('q1', offset + 1, 0, 0),
      vertex('q2', offset + 1, 1, 0),
      vertex('q3', offset, 1, 0),
    ],
    faces: [face],
  }
}

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function partWith(
  id: string,
  mesh: Mesh = quadMesh(),
  options: {
    readonly parentGroupId?: string | null
    readonly transform?: Transform
  } = {},
): PartRecord {
  return createPart({
    id,
    name: id,
    mesh,
    ...(options.parentGroupId === undefined
      ? {}
      : { parentGroupId: options.parentGroupId }),
    ...(options.transform === undefined ? {} : { transform: options.transform }),
  })
}

function overlayLines(root: THREE.Object3D): LineSegments2[] {
  const lines: LineSegments2[] = []
  root.traverse((object) => {
    if (object instanceof LineSegments2) {
      lines.push(object)
    }
  })
  return lines
}

function findLine(
  root: THREE.Object3D,
  partId: string,
  layer: 'depth' | 'through' = 'depth',
): LineSegments2 {
  const name = `model-edge:${partId}:${layer}`
  const line = overlayLines(root).find((candidate) => candidate.name === name)
  if (line === undefined) {
    throw new Error(`Missing overlay line ${name}`)
  }
  return line
}

function geometryBuffer(line: LineSegments2): Float32Array {
  const attribute = line.geometry.attributes.instanceStart as
    | THREE.InterleavedBufferAttribute
    | undefined
  if (attribute === undefined) {
    throw new Error('Line geometry has no instanceStart attribute')
  }
  return attribute.data.array as Float32Array
}

function texture(): TextureRecord {
  return {
    id: 'texture-paint',
    ownerPartId: 'part-painted',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4),
  }
}

function deepFreeze<T>(value: T): T {
  if (
    value !== null &&
    typeof value === 'object' &&
    !ArrayBuffer.isView(value)
  ) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}

interface FakeRenderCall {
  readonly overrideMaterial: THREE.Material | null
  readonly modelVisible: boolean
  readonly overlayVisible: boolean
  readonly helperVisible: boolean
  readonly autoClear: boolean
}

function fakeRenderer() {
  const calls: FakeRenderCall[] = []
  const renderer = {
    autoClear: true,
    clear: vi.fn(),
    render: (scene: THREE.Scene, _camera: THREE.Camera) => {
      const model = scene.getObjectByName('DocumentRoot')!
      const overlay = scene.getObjectByName(MODEL_DISPLAY_ROOT_NAME)!
      const helper = scene.getObjectByName('EditorHelper')!
      calls.push({
        overrideMaterial: scene.overrideMaterial,
        modelVisible: model.visible,
        overlayVisible: overlay.visible,
        helperVisible: helper.visible,
        autoClear: renderer.autoClear,
      })
    },
  }
  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    raw: renderer,
    calls,
  }
}

function makeDisplayScene(document: ReturnType<typeof createProject>) {
  const documentScene = new DocumentScene()
  documentScene.sync(document)
  const scene = new THREE.Scene()
  documentScene.root.name = 'DocumentRoot'
  const helper = new THREE.Group()
  helper.name = 'EditorHelper'
  scene.add(documentScene.root, helper)
  return { documentScene, scene, helper }
}

describe('model display render plan', () => {
  it('maps Solid, Solid + Wireframe and Wireframe Only to editor passes', () => {
    expect(resolveModelDisplayRenderPlan('solid')).toEqual({
      meshMode: 'solid',
      showSurfaces: true,
      showEdges: false,
      useDepthPrepass: false,
      renderPasses: 1,
    })
    expect(resolveModelDisplayRenderPlan('solid-wireframe')).toEqual({
      meshMode: 'solid-wireframe',
      showSurfaces: true,
      showEdges: true,
      useDepthPrepass: false,
      renderPasses: 1,
    })
    expect(resolveModelDisplayRenderPlan('wireframe')).toEqual({
      meshMode: 'wireframe',
      showSurfaces: false,
      showEdges: true,
      useDepthPrepass: true,
      renderPasses: 2,
    })
    expect(DEFAULT_EFFECTIVE_VIEWPORT_DISPLAY.meshMode).toBe('solid')
  })

  it('creates a disposable editor depth material with no colour writes', () => {
    const material = createModelDisplayDepthMaterial()
    expect(material.name).toBe(MODEL_DISPLAY_DEPTH_MATERIAL_NAME)
    expect(material.colorWrite).toBe(false)
    expect(material.depthWrite).toBe(true)
    expect(material.userData.editorOverlay).toBe(true)
    expect(material.userData.pickable).toBe(false)
    material.dispose()
  })
})

describe('model display edges and viewport modes', () => {
  it('defaults to boundary loops so a painted quad has no diagonal', () => {
    const part = partWith(
      'part-painted',
      quadMesh(0, mappedFace('face-painted', ['q0', 'q1', 'q2', 'q3'])),
    )
    const document = createProject({
      parts: [part],
      textures: [texture()],
    })
    const controller = new ModelDisplayController({ width: 640, height: 480 })
    try {
      expect(controller.topologyMode).toBe('boundary')
      expect(controller.sync(document)).toBe(false)
      expect(controller.mode).toBe('solid')
      expect(controller.root.visible).toBe(false)
      expect(controller.entryCount).toBe(0)
      controller.sync(document, { meshMode: 'solid-wireframe' })
      const boundary = findLine(controller.root, 'part-painted')
      expect(boundary.geometry.instanceCount).toBe(4)
      expect(Array.from(geometryBuffer(boundary))).toEqual(
        Array.from(deriveModelEdgePositions(part, 'boundary').positions),
      )

      controller.sync(document, { modelEdgeMode: 'triangles' })
      const triangles = findLine(controller.root, 'part-painted')
      expect(triangles.geometry.instanceCount).toBe(5)
      expect(triangles.geometry).not.toBe(boundary.geometry)
      expect(triangles.geometry.attributes.instanceStart).toBeDefined()

      controller.sync(document, { modelEdgeMode: 'boundary' })
      expect(findLine(controller.root, 'part-painted').geometry.instanceCount).toBe(4)
    } finally {
      controller.dispose()
    }
  })

  it('keeps shared edges, concave polygons and deformed geometry consistent', () => {
    const vertices = [
      vertex('c0', 0, 0),
      vertex('c1', 2, 0),
      vertex('c2', 2, 0.5),
      vertex('c3', 0.5, 0.5),
      vertex('c4', 0.5, 2),
      vertex('c5', 0, 2),
    ]
    const concave = partWith('part-concave', {
      vertices,
      faces: [solidFace('concave', ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'])],
    })
    const shared = partWith('part-shared', {
      vertices: [
        vertex('g0', 0, 0),
        vertex('g1', 1, 0),
        vertex('g2', 1, 1),
        vertex('g3', 0, 1),
        vertex('g4', 2, 0),
        vertex('g5', 2, 1),
      ],
      faces: [
        solidFace('left', ['g0', 'g1', 'g2', 'g3']),
        solidFace('right', ['g1', 'g4', 'g5', 'g2']),
      ],
    })
    const document = createProject({ parts: [concave, shared] })
    const controller = new ModelDisplayController({
      meshMode: 'solid-wireframe',
      modelEdgeMode: 'boundary',
    })
    try {
      controller.sync(document)
      expect(findLine(controller.root, 'part-concave').geometry.instanceCount).toBe(6)
      expect(findLine(controller.root, 'part-shared').geometry.instanceCount).toBe(7)

      controller.sync(document, { modelEdgeMode: 'triangles' })
      expect(findLine(controller.root, 'part-concave').geometry.instanceCount).toBe(
        deriveModelEdgePositions(concave, 'triangles').segments.length,
      )
      expect(findLine(controller.root, 'part-shared').geometry.instanceCount).toBe(9)

      const deformedMesh: Mesh = {
        vertices: [
          vertex('g0', 0, 0),
          vertex('g1', 1, 0),
          vertex('g2', 1.5, 1.25),
          vertex('g3', 0, 1),
          vertex('g4', 2, 0),
          vertex('g5', 2, 1),
        ],
        faces: shared.mesh.faces,
      }
      const deformed = createProject({
        parts: [concave, { ...shared, mesh: deformedMesh }],
      })
      controller.sync(deformed, { modelEdgeMode: 'boundary' })
      const line = findLine(controller.root, 'part-shared')
      const expected = deriveModelEdgePositions(
        { id: shared.id, mesh: deformedMesh },
        'boundary',
      )
      expect(Array.from(geometryBuffer(line))).toEqual(
        Array.from(expected.positions),
      )
      expect(line.geometry.instanceCount).toBe(7)
    } finally {
      controller.dispose()
    }
  })

  it('follows effective visibility, evaluated poses, selection scope and edge style', () => {
    const group = createGroup({
      id: 'group-pose',
      name: 'Group pose',
      transform: transform(),
    })
    const first = partWith('part-first', quadMesh(), {
      parentGroupId: group.id,
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const second = partWith('part-second', quadMesh(2), {
      parentGroupId: group.id,
    })
    const document = createProject({ groups: [group], parts: [first, second] })
    const controller = new ModelDisplayController({ meshMode: 'solid-wireframe' })
    try {
      controller.sync(document, {
        edgeStyle: { color: '#ff0000', width: 2, scope: 'selection' },
        selectedPartIds: ['part-second'],
      })
      expect(controller.entryCount).toBe(2)
      expect(findLine(controller.root, 'part-first').visible).toBe(false)
      expect(findLine(controller.root, 'part-second').visible).toBe(true)
      const material = findLine(controller.root, 'part-second')
        .material as LineMaterial
      expect(material.color.getHexString()).toBe('ff0000')
      expect(material.linewidth).toBe(2)

      controller.sync(document, {
        hiddenPartIds: new Set(['part-first']),
        edgeStyle: { scope: 'all' },
      })
      expect(controller.entryCount).toBe(1)
      expect(
        overlayLines(controller.root).some((line) =>
          line.name.includes('part-first'),
        ),
      ).toBe(false)

      const pose: PoseOverrideMap = new Map([
        [
          group.id,
          {
            position: { x: 0, y: 3, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      ])
      controller.sync(document, {
        hiddenPartIds: new Set(['part-first']),
        poseOverrides: pose,
      })
      expect(findLine(controller.root, 'part-second').matrix.elements[13]).toBeCloseTo(
        3,
        6,
      )
    } finally {
      controller.dispose()
    }
  })
})

describe('Wireframe Only picking and document isolation', () => {
  const partId = 'part-painted'
  function pickingDocument() {
    const part = partWith(
      partId,
      quadMesh(0, mappedFace('face-painted', ['q0', 'q1', 'q2', 'q3'])),
    )
    return createProject({ id: 'display-project', name: 'Display', parts: [part], textures: [texture()] })
  }

  function pick(document: ReturnType<typeof createProject>, scene: DocumentScene) {
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0.5, 0.5, 3),
      new THREE.Vector3(0, 0, -1),
    )
    const intersections = scene.intersectObjects(raycaster, scene.root.children)
    const read = intersections
      .map((hit) => scene.readHit(hit))
      .find((hit) => hit !== null)
    if (read === undefined || read === null) {
      return null
    }
    const shape = pickShapeFaceFromIntersections(intersections, (id) =>
      scene.getPartObject(id)?.derived,
    )
    const paint = paintSampleFromHit(document, read)
    return { read, shape, paint }
  }

  it('keeps shape and paint hits intact in every mode without mutation', () => {
    const document = pickingDocument()
    const snapshot = JSON.stringify(document)
    deepFreeze(document)
    const { documentScene, scene: displayScene } = makeDisplayScene(document)
    const controller = new ModelDisplayController()
    displayScene.add(controller.root)
    const baselineMaterial = documentScene.getPartObject(partId)!.object
      .material as THREE.Material
    const baselineColorWrite = baselineMaterial.colorWrite
    const baselineVisible = documentScene.getPartObject(partId)!.object.visible
    let state = createViewportDisplayState()
    try {
      const before = pick(document, documentScene)
      expect(before).not.toBeNull()
      expect(before!.shape).toEqual({ partId, faceId: 'face-painted' })
      expect(before!.paint).toMatchObject({
        textureId: 'texture-paint',
        faceId: 'face-painted',
      })
      expect(
        new THREE.Raycaster(
          new THREE.Vector3(0.5, 0.5, 3),
          new THREE.Vector3(0, 0, -1),
        ).intersectObjects([controller.root], true),
      ).toHaveLength(0)

      for (const action of [
        { type: 'toggle-wireframe' },
        { type: 'set-mesh-mode', mode: 'wireframe' },
        { type: 'set-mesh-mode', mode: 'solid-wireframe' },
        { type: 'set-mesh-mode', mode: 'solid' },
      ] as const) {
        state = reduceViewportDisplay(state, action)
        const display = effectiveViewportDisplay(state)
        controller.sync(document, {
          meshMode: display.meshMode,
          edgeStyle: display.edge,
          hiddenPartIds: new Set(),
        })
        const after = pick(document, documentScene)
        expect(after).toEqual(before)
        expect(documentScene.root.visible).toBe(true)
        expect(documentScene.getPartObject(partId)!.object.visible).toBe(
          baselineVisible,
        )
        expect(
          (documentScene.getPartObject(partId)!.object.material as THREE.Material)
            .colorWrite,
        ).toBe(baselineColorWrite)
        expect(controller.root.parent).not.toBe(documentScene.root)
      }
      expect(JSON.stringify(document)).toBe(snapshot)
    } finally {
      controller.dispose()
      documentScene.dispose()
    }
  })

  it('uses an editor-only depth prepass for Wireframe Only and restores all pass state', () => {
    const document = pickingDocument()
    const { documentScene, scene, helper } = makeDisplayScene(document)
    const controller = new ModelDisplayController({ meshMode: 'solid' })
    scene.add(controller.root)
    const { renderer, raw, calls } = fakeRenderer()
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    try {
      controller.sync(document, { meshMode: 'solid' })
      const solid = renderModelDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot: controller.root,
        meshMode: 'solid',
        depthMaterial: controller.depthMaterial,
      })
      expect(solid.passes).toBe(1)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        overrideMaterial: null,
        modelVisible: true,
        overlayVisible: false,
        helperVisible: true,
        autoClear: true,
      })
      expect(raw.clear).not.toHaveBeenCalled()

      controller.sync(document, { meshMode: 'solid-wireframe' })
      calls.length = 0
      const solidWire = renderModelDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot: controller.root,
        meshMode: 'solid-wireframe',
        depthMaterial: controller.depthMaterial,
      })
      expect(solidWire.passes).toBe(1)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        overrideMaterial: null,
        modelVisible: true,
        overlayVisible: true,
        helperVisible: true,
        autoClear: true,
      })

      controller.sync(document, { meshMode: 'wireframe' })
      calls.length = 0
      raw.clear.mockClear()
      const wire = renderModelDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot: controller.root,
        meshMode: 'wireframe',
        depthMaterial: controller.depthMaterial,
      })
      expect(wire.passes).toBe(2)
      expect(raw.clear).toHaveBeenCalledTimes(1)
      expect(calls).toHaveLength(2)
      expect(calls[0]).toEqual({
        overrideMaterial: controller.depthMaterial,
        modelVisible: true,
        overlayVisible: false,
        helperVisible: false,
        autoClear: false,
      })
      expect(calls[1]).toEqual({
        overrideMaterial: null,
        modelVisible: false,
        overlayVisible: true,
        helperVisible: true,
        autoClear: false,
      })
      expect(scene.overrideMaterial).toBeNull()
      expect(raw.autoClear).toBe(true)
      expect(documentScene.root.visible).toBe(true)
      expect(helper.visible).toBe(true)
      expect(controller.root.visible).toBe(true)
      expect(controller.depthMaterial.colorWrite).toBe(false)
      expect(controller.depthMaterial.depthWrite).toBe(true)
      expect(documentScene.getPartObject(partId)!.object.visible).toBe(true)
    } finally {
      controller.dispose()
      documentScene.dispose()
    }
  })
})

describe('model display lifecycle and disposal', () => {
  it('reuses overlay resources across repeated toggles and disposes once', () => {
    const document = createProject({ parts: [partWith('part-stable')] })
    const controller = new ModelDisplayController({ meshMode: 'solid' })
    const { documentScene, scene } = makeDisplayScene(document)
    scene.add(controller.root)
    const { renderer } = fakeRenderer()
    const camera = new THREE.PerspectiveCamera()
    try {
      controller.sync(document)
      const overlay = controller.overlay
      expect(controller.entryCount).toBe(0)
      controller.sync(document, { meshMode: 'solid-wireframe' })
      const line = findLine(controller.root, 'part-stable')
      const geometry = line.geometry
      const material = line.material as LineMaterial
      const geometryDispose = vi.spyOn(geometry, 'dispose')
      const materialDispose = vi.spyOn(material, 'dispose')
      const depthDispose = vi.spyOn(controller.depthMaterial, 'dispose')

      const modes = ['solid', 'solid-wireframe', 'wireframe'] as const
      for (let round = 0; round < 12; round += 1) {
        for (const mode of modes) {
          controller.sync(document, { meshMode: mode })
          renderModelDisplayFrame({
            renderer,
            scene,
            camera,
            modelRoot: documentScene.root,
            overlayRoot: controller.root,
            meshMode: mode,
            depthMaterial: controller.depthMaterial,
          })
        }
      }
      expect(controller.overlay).toBe(overlay)
      expect(findLine(controller.root, 'part-stable').geometry).toBe(geometry)
      expect(controller.entryCount).toBe(1)
      expect(geometryDispose).not.toHaveBeenCalled()
      expect(materialDispose).not.toHaveBeenCalled()
      expect(depthDispose).not.toHaveBeenCalled()

      controller.dispose()
      controller.dispose()
      expect(geometryDispose).toHaveBeenCalledTimes(1)
      expect(materialDispose).toHaveBeenCalledTimes(1)
      expect(depthDispose).toHaveBeenCalledTimes(1)
      expect(controller.entryCount).toBe(0)
      expect(controller.root.parent).toBeNull()
      expect(controller.root.children).toHaveLength(0)
      expect(controller.sync(document)).toBe(false)
      expect(controller.isDisposed).toBe(true)
    } finally {
      controller.dispose()
      documentScene.dispose()
    }
  })

  it('skips edge synchronization in Solid and reconciles the latest pose when revealed', () => {
    const original = createProject({ parts: [partWith('part-moving')] })
    const moved = createProject({
      parts: [
        partWith('part-moving', quadMesh(), {
          transform: transform({ position: { x: 7, y: 2, z: -3 } }),
        }),
      ],
    })
    const controller = new ModelDisplayController({ meshMode: 'solid-wireframe' })
    try {
      controller.sync(original, { meshMode: 'solid-wireframe', projectGeneration: 8 })
      const sync = vi.spyOn(controller.overlay, 'sync')
      controller.sync(moved, { meshMode: 'solid', projectGeneration: 8 })
      controller.sync(moved, { meshMode: 'solid', projectGeneration: 8 })
      expect(sync).not.toHaveBeenCalled()
      expect(controller.entryCount).toBe(1)

      controller.sync(moved, { meshMode: 'solid-wireframe', projectGeneration: 8 })
      expect(sync).toHaveBeenCalledTimes(1)
      expect(findLine(controller.root, 'part-moving').matrix.elements[12]).toBe(7)
      expect(findLine(controller.root, 'part-moving').matrix.elements[13]).toBe(2)
      expect(findLine(controller.root, 'part-moving').matrix.elements[14]).toBe(-3)
    } finally {
      controller.dispose()
    }
  })

  it('disposes and rebuilds overlay buffers on project replacement', () => {
    const firstDocument = createProject({ parts: [partWith('part-old')] })
    const secondDocument = createProject({
      parts: [partWith('part-new', quadMesh(4))],
    })
    const controller = new ModelDisplayController({ meshMode: 'solid-wireframe' })
    try {
      controller.sync(firstDocument, { projectGeneration: 1 })
      const oldOverlay = controller.overlay
      const oldRoot = oldOverlay.root
      const oldLine = findLine(controller.root, 'part-old')
      const oldGeometryDispose = vi.spyOn(oldLine.geometry, 'dispose')
      const oldMaterialDispose = vi.spyOn(
        oldLine.material as LineMaterial,
        'dispose',
      )

      controller.sync(secondDocument, { projectGeneration: 2 })
      expect(controller.overlay).not.toBe(oldOverlay)
      expect(oldRoot.parent).toBeNull()
      expect(oldGeometryDispose).toHaveBeenCalledTimes(1)
      expect(oldMaterialDispose).toHaveBeenCalledTimes(1)
      expect(controller.entryCount).toBe(1)
      expect(
        overlayLines(controller.root).some((line) =>
          line.name.includes('part-old'),
        ),
      ).toBe(false)
      const newLine = findLine(controller.root, 'part-new')
      expect(newLine.geometry.instanceCount).toBe(4)

      // Same generation syncs stay incremental.
      expect(controller.sync(secondDocument, { projectGeneration: 2 })).toBe(
        false,
      )
    } finally {
      controller.dispose()
    }
  })
})

interface CapturedMaterialState {
  readonly transparent: boolean
  readonly opacity: number
  readonly depthWrite: boolean
  readonly alphaTest: number
  readonly side: THREE.Side
  readonly shaderOpacity: number | undefined
  readonly shaderAlphaMode: number | undefined
}

function captureMaterialState(material: THREE.Material): CapturedMaterialState {
  const uniforms = (material as THREE.ShaderMaterial).uniforms
  return {
    transparent: material.transparent,
    opacity: material.opacity,
    depthWrite: material.depthWrite,
    alphaTest: material.alphaTest,
    side: material.side,
    shaderOpacity:
      typeof uniforms?.uOpacity?.value === 'number'
        ? uniforms.uOpacity.value
        : undefined,
    shaderAlphaMode:
      typeof uniforms?.uAlphaMode?.value === 'number'
        ? uniforms.uAlphaMode.value
        : undefined,
  }
}

function captureDocumentMaterials(
  documentScene: DocumentScene,
): Record<string, CapturedMaterialState[]> {
  const result: Record<string, CapturedMaterialState[]> = {}
  for (const partId of [
    'part-opaque',
    'part-blend',
    'part-mask',
    'part-unlit-mask',
  ]) {
    const partObject = documentScene.getPartObject(partId)
    if (partObject !== undefined) {
      result[partId] = partObject.materials.map(captureMaterialState)
    }
  }
  return result
}

function alphaDisplayDocument(): ReturnType<typeof createProject> {
  const quad = (face: MappedFace) =>
    quadMesh(0, face as unknown as Face)
  const opaque = partWith(
    'part-opaque',
    quad(mappedFace('face-opaque', ['q0', 'q1', 'q2', 'q3'])),
  )
  const blend = partWith(
    'part-blend',
    quad({
      ...mappedFace('face-blend', ['q0', 'q1', 'q2', 'q3']),
      baseColor: [255, 255, 255, 128],
      alphaMode: 'BLEND',
    }),
  )
  const mask = partWith(
    'part-mask',
    quad({
      ...mappedFace('face-mask', ['q0', 'q1', 'q2', 'q3']),
      alphaMode: 'MASK',
      alphaCutoff: 0.25,
    }),
  )
  const unlitMask = partWith(
    'part-unlit-mask',
    quad({
      ...mappedFace('face-unlit-mask', ['q0', 'q1', 'q2', 'q3']),
      unlit: true,
      baseColor: [255, 255, 255, 128],
      alphaMode: 'MASK',
      alphaCutoff: 0.25,
    }),
  )
  return createProject({
    parts: [opaque, blend, mask, unlitMask],
    textures: [texture()],
  })
}

function stateCapturingRenderer(
  documentScene: DocumentScene,
  depthMaterial: THREE.Material,
) {
  const during: Array<{
    readonly states: Record<string, CapturedMaterialState[]>
    readonly depthWrite: boolean
  }> = []
  const renderer = {
    autoClear: true,
    clear: vi.fn(),
    render: (_scene: THREE.Scene) => {
      during.push({
        states: captureDocumentMaterials(documentScene),
        depthWrite: depthMaterial.depthWrite,
      })
    },
  }
  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    raw: renderer,
    during,
  }
}

describe('vxdf.3 X-Ray material restoration and display masks', () => {
  it('defaults app preferences with existing overlays visible and legacy fallback intact', () => {
    const state = createDefaultViewportDisplayState()
    expect(state.meshMode).toBe('solid')
    expect(state.grid).toBe(true)
    expect(state.xray).toBe(false)
    expect(state.editorOverrides).toBe(false)
    expect(state.cleanView).toBe(false)
    expect(state.overlays).toEqual({
      helpers: true,
      references: true,
      selection: true,
      rig: true,
      motion: true,
    })
    expect(LEGACY_EFFECTIVE_VIEWPORT_DISPLAY).toMatchObject({
      meshMode: 'solid',
      grid: true,
      xray: false,
      editorOverrides: true,
      cleanView: false,
    })
    expect(resolveViewportOverlayVisibility(LEGACY_EFFECTIVE_VIEWPORT_DISPLAY, true)).toEqual({
      grid: true,
      references: true,
      helpers: true,
      selection: true,
      rig: true,
      motion: true,
      xray: false,
      editorOverrides: true,
    })
  })

  it('applies independent overlay masks and Clean View round trips losslessly', () => {
    let state = createDefaultViewportDisplayState()
    state = reduceViewportDisplay(state, { type: 'set-xray', enabled: true })
    state = reduceViewportDisplay(state, {
      type: 'set-editor-overrides',
      enabled: true,
    })
    state = reduceViewportDisplay(state, {
      type: 'set-edge-style',
      patch: {
        color: '#22cc88',
        opacity: 0.6,
        width: 3,
        scope: 'selection',
        occluded: 'dimmed',
      },
    })
    state = reduceViewportDisplay(state, {
      type: 'toggle-overlay',
      overlay: 'helpers',
    })
    expect(
      resolveViewportOverlayVisibility(effectiveViewportDisplay(state), true),
    ).toEqual({
      grid: true,
      references: true,
      helpers: false,
      selection: true,
      rig: true,
      motion: true,
      xray: true,
      editorOverrides: true,
    })
    expect(
      resolveViewportOverlayVisibility(effectiveViewportDisplay(state), false),
    ).toMatchObject({ references: false, helpers: false, selection: true })
    state = reduceViewportDisplay(state, {
      type: 'toggle-overlay',
      overlay: 'helpers',
    })
    const desired = desiredViewportDisplay(state)
    for (let round = 0; round < 3; round += 1) {
      state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
      expect(desiredViewportDisplay(state)).toEqual(desired)
      const effective = effectiveViewportDisplay(state)
      expect(effective.cleanView).toBe(true)
      expect(effective.edge).toEqual(desired.edge)
      expect(
        resolveViewportOverlayVisibility(effective, true),
      ).toEqual({
        grid: false,
        references: false,
        helpers: false,
        selection: false,
        rig: false,
        motion: false,
        xray: false,
        editorOverrides: false,
      })
      state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
      expect(effectiveViewportDisplay(state)).toEqual({
        ...desired,
        cleanView: false,
      })
      expect(
        resolveViewportOverlayVisibility(
          effectiveViewportDisplay(state),
          true,
        ),
      ).toEqual({
        grid: true,
        references: true,
        helpers: true,
        selection: true,
        rig: true,
        motion: true,
        xray: true,
        editorOverrides: true,
      })
    }

    // Choices changed while Clean View is active are kept, not lost.
    state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
    state = reduceViewportDisplay(state, { type: 'toggle-grid' })
    state = reduceViewportDisplay(state, {
      type: 'set-xray',
      enabled: false,
    })
    state = reduceViewportDisplay(state, {
      type: 'set-overlay',
      overlay: 'motion',
      enabled: false,
    })
    expect(
      resolveViewportOverlayVisibility(effectiveViewportDisplay(state), true),
    ).toMatchObject({
      grid: false,
      xray: false,
      motion: false,
      selection: false,
    })
    state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
    expect(
      resolveViewportOverlayVisibility(effectiveViewportDisplay(state), true),
    ).toMatchObject({
      grid: false,
      xray: false,
      motion: false,
      selection: true,
      references: true,
      helpers: true,
      rig: true,
    })
  })

  it('ghosts materials with X-Ray in Solid and restores alpha assets verbatim', () => {
    const document = alphaDisplayDocument()
    const snapshot = JSON.stringify(document)
    const documentScene = new DocumentScene()
    documentScene.sync(document)
    const scene = new THREE.Scene()
    scene.add(documentScene.root)
    const overlayRoot = new THREE.Group()
    scene.add(overlayRoot)
    const depthMaterial = createModelDisplayDepthMaterial()
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    const before = captureDocumentMaterials(documentScene)
    const { renderer, during } = stateCapturingRenderer(
      documentScene,
      depthMaterial,
    )
    const base = effectiveViewportDisplay(createDefaultViewportDisplayState())
    try {
      expect(before['part-blend']![0]).toMatchObject({
        transparent: true,
        depthWrite: false,
        shaderAlphaMode: 3,
      })
      expect(before['part-mask']![0]).toMatchObject({
        transparent: false,
        depthWrite: true,
        shaderAlphaMode: 2,
      })
      expect(before['part-unlit-mask']![0]!.alphaTest).toBe(0.25)

      const result = renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'solid', xray: true },
        depthMaterial,
      })
      expect(result.passes).toBe(1)
      expect(during).toHaveLength(1)
      const ghost = during[0]!.states
      for (const partId of Object.keys(before)) {
        const original = before[partId]![0]!
        const rendered = ghost[partId]![0]!
        expect(rendered.transparent).toBe(true)
        expect(rendered.depthWrite).toBe(false)
        expect(rendered.alphaTest).toBe(0)
        expect(rendered.side).toBe(original.side)
        expect(rendered.opacity).toBeCloseTo(
          original.opacity * XRAY_SURFACE_OPACITY,
          6,
        )
        if (original.shaderOpacity !== undefined) {
          expect(rendered.shaderOpacity).toBeCloseTo(
            original.shaderOpacity * XRAY_SURFACE_OPACITY,
            6,
          )
          expect(rendered.shaderAlphaMode).toBe(0)
        }
      }
      // Restored after the frame, including translucent BLEND assets.
      expect(captureDocumentMaterials(documentScene)).toEqual(before)
      expect(JSON.stringify(document)).toBe(snapshot)

      // Solid + Wireframe follows the same ghost/restore path.
      renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'solid-wireframe', xray: true },
        depthMaterial,
      })
      expect(during).toHaveLength(2)
      expect(during[1]!.states['part-blend']![0]!.transparent).toBe(true)
      expect(during[1]!.states['part-blend']![0]!.depthWrite).toBe(false)
      expect(captureDocumentMaterials(documentScene)).toEqual(before)

      // Persistent controller restores exactly when X-Ray turns off.
      const persistent = new XrayMaterialOverride()
      renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'solid', xray: true },
        depthMaterial,
        xrayOverride: persistent,
      })
      expect(persistent.active).toBe(true)
      expect(captureDocumentMaterials(documentScene)).not.toEqual(before)
      renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'solid', xray: false },
        depthMaterial,
        xrayOverride: persistent,
      })
      expect(persistent.active).toBe(false)
      expect(captureDocumentMaterials(documentScene)).toEqual(before)
      expect(JSON.stringify(document)).toBe(snapshot)
    } finally {
      depthMaterial.dispose()
      documentScene.dispose()
    }
  })

  it('keeps Wireframe Only X-Ray depth prepass from occluding and restores depth flags', () => {
    const document = alphaDisplayDocument()
    const documentScene = new DocumentScene()
    documentScene.sync(document)
    const scene = new THREE.Scene()
    scene.add(documentScene.root)
    const overlayRoot = new THREE.Group()
    scene.add(overlayRoot)
    const depthMaterial = createModelDisplayDepthMaterial()
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    const before = captureDocumentMaterials(documentScene)
    const { renderer, during } = stateCapturingRenderer(
      documentScene,
      depthMaterial,
    )
    const base = effectiveViewportDisplay(createDefaultViewportDisplayState())
    try {
      const wireXray = renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'wireframe', xray: true },
        depthMaterial,
      })
      expect(wireXray.passes).toBe(2)
      expect(during).toHaveLength(2)
      expect(during[0]!.depthWrite).toBe(false)
      expect(during[1]!.depthWrite).toBe(false)
      expect(depthMaterial.depthWrite).toBe(true)
      // Wireframe Only never ghosts surface materials; alpha assets untouched.
      expect(during[0]!.states).toEqual(before)
      expect(during[1]!.states).toEqual(before)
      expect(captureDocumentMaterials(documentScene)).toEqual(before)

      during.length = 0
      const wirePlain = renderViewportDisplayFrame({
        renderer,
        scene,
        camera,
        modelRoot: documentScene.root,
        overlayRoot,
        display: { ...base, meshMode: 'wireframe', xray: false },
        depthMaterial,
      })
      expect(wirePlain.passes).toBe(2)
      expect(depthMaterial.depthWrite).toBe(true)
      expect(during.every((entry) => entry.depthWrite === true)).toBe(true)
      expect(captureDocumentMaterials(documentScene)).toEqual(before)
    } finally {
      depthMaterial.dispose()
      documentScene.dispose()
    }
  })

  it('applies screen-space edge style and keeps it unchanged under Clean View', () => {
    const document = createProject({
      parts: [
        partWith('edge-a', quadMesh(0)),
        partWith('edge-b', quadMesh(2)),
      ],
    })
    const controller = new ModelDisplayController({
      meshMode: 'solid-wireframe',
      width: 400,
      height: 300,
      pixelRatio: 2,
    })
    try {
      let state = reduceViewportDisplay(createDefaultViewportDisplayState(), {
        type: 'set-mesh-mode',
        mode: 'solid-wireframe',
      })
      state = reduceViewportDisplay(state, {
        type: 'set-edge-style',
        patch: {
          color: '#00aaff',
          opacity: 0.5,
          width: 3,
          scope: 'selection',
          occluded: 'dimmed',
        },
      })
      const sync = (displayState: typeof state) => {
        const display = effectiveViewportDisplay(displayState)
        controller.sync(document, {
          meshMode: display.meshMode,
          edgeStyle: display.edge,
          selectedPartIds: ['edge-b'],
          width: 400,
          height: 300,
          pixelRatio: 2,
        })
      }
      sync(state)
      expect(findLine(controller.root, 'edge-a', 'depth').visible).toBe(false)
      expect(findLine(controller.root, 'edge-a', 'through').visible).toBe(false)
      const depthB = findLine(controller.root, 'edge-b', 'depth')
      const throughB = findLine(controller.root, 'edge-b', 'through')
      expect(depthB.visible).toBe(true)
      expect(throughB.visible).toBe(true)
      const depthMaterial = depthB.material as LineMaterial
      const throughMaterial = throughB.material as LineMaterial
      expect(depthMaterial.color.getHexString()).toBe('00aaff')
      expect(depthMaterial.opacity).toBeCloseTo(0.5, 6)
      expect(depthMaterial.linewidth).toBe(6)
      expect(depthMaterial.resolution.x).toBe(800)
      expect(depthMaterial.resolution.y).toBe(600)
      expect(depthMaterial.depthTest).toBe(true)
      expect(throughMaterial.depthTest).toBe(false)
      expect(throughMaterial.opacity).toBeCloseTo(
        0.5 * EDGE_DIMMED_OPACITY_SCALE,
        6,
      )

      // Clean View masks overlays but keeps the effective edge style/scope.
      state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
      expect(effectiveViewportDisplay(state).cleanView).toBe(true)
      expect(effectiveViewportDisplay(state).edge).toEqual(
        desiredViewportDisplay(state).edge,
      )
      sync(state)
      expect(findLine(controller.root, 'edge-b').visible).toBe(true)
      expect(
        (findLine(controller.root, 'edge-b').material as LineMaterial).opacity,
      ).toBeCloseTo(0.5, 6)
      expect(
        (findLine(controller.root, 'edge-b', 'through').material as LineMaterial)
          .linewidth,
      ).toBe(6)
    } finally {
      controller.dispose()
    }
  })

  it('ignores hidden point-light helper and reference targets after Clean View', () => {
    const light: PointLightRecord = {
      id: 'point-1',
      color: [255, 255, 255],
      position: { x: 0, y: 0, z: 0 },
      intensity: 2,
      range: 4,
    }
    const overlay = new PointLightGizmoOverlay()
    const scene = new THREE.Scene()
    scene.add(overlay.group)
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    camera.position.set(0, 0, 5)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera)
    try {
      overlay.sync({ lights: [light], selectedId: light.id, helpersVisible: true })
      expect(overlay.pickMarker(raycaster)).toBe(light.id)

      let state = createDefaultViewportDisplayState()
      state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
      const cleanMask: ViewportOverlayVisibility = resolveViewportOverlayVisibility(
        effectiveViewportDisplay(state),
        true,
      )
      expect(cleanMask.helpers).toBe(false)
      expect(cleanMask.references).toBe(false)
      overlay.sync({
        lights: [light],
        selectedId: light.id,
        helpersVisible: cleanMask.helpers,
      })
      expect(overlay.pickMarker(raycaster)).toBeNull()

      // Hidden references unmount entirely so their targets are not clickable.
      const hiddenRefs = renderToStaticMarkup(
        createElement(ReferenceLayer, {
          changeView: () => {},
          helpersVisible: cleanMask.references,
          controlsVisible: true,
        }),
      )
      expect(hiddenRefs).toBe('')
      const shownRefs = renderToStaticMarkup(
        createElement(ReferenceLayer, {
          changeView: () => {},
          helpersVisible: true,
          controlsVisible: true,
        }),
      )
      expect(shownRefs).toContain('data-reference-panel')

      // Clean View exit restores the same helper picking target.
      state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
      const restoredMask = resolveViewportOverlayVisibility(
        effectiveViewportDisplay(state),
        true,
      )
      expect(restoredMask.helpers).toBe(true)
      overlay.sync({
        lights: [light],
        selectedId: light.id,
        helpersVisible: restoredMask.helpers,
      })
      expect(overlay.pickMarker(raycaster)).toBe(light.id)
    } finally {
      overlay.dispose()
    }
  })
})
