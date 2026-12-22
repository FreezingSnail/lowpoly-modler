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
  type GroupRecord,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type Transform,
} from '../editor/document'
import {
  createPartWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  DEFAULT_EDGE_DISPLAY_STYLE,
  EDGE_WIDTH_MAX,
  EDGE_WIDTH_MIN,
} from '../ui/viewportDisplay'
import { deriveModelEdgePositions, type ModelEdgeMode } from './modelEdges'
import {
  EDGE_DIMMED_OPACITY_SCALE,
  MODEL_EDGE_DEPTH_ROOT_NAME,
  MODEL_EDGE_OVERLAY_NAME,
  MODEL_EDGE_THROUGH_ROOT_NAME,
  ModelEdgeOverlay,
} from './modelEdgeOverlay'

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

function quadMesh(offset = 0): Mesh {
  return {
    vertices: [
      vertex('q0', offset, 0, 0),
      vertex('q1', offset + 1, 0, 0),
      vertex('q2', offset + 1, 1, 0),
      vertex('q3', offset, 1, 0),
    ],
    faces: [solidFace('face-quad', ['q0', 'q1', 'q2', 'q3'])],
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

function groupWith(id: string, transformValue: Transform): GroupRecord {
  return createGroup({ id, name: id, transform: transformValue })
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
  overlay: ModelEdgeOverlay,
  partId: string,
  layer: 'depth' | 'through',
): LineSegments2 {
  const name = `model-edge:${partId}:${layer}`
  const line = overlayLines(overlay.root).find((candidate) => candidate.name === name)
  if (line === undefined) {
    throw new Error(`Missing overlay line ${name}`)
  }
  return line
}

function findOptionalLine(
  overlay: ModelEdgeOverlay,
  partId: string,
  layer: 'depth' | 'through',
): LineSegments2 | undefined {
  const name = `model-edge:${partId}:${layer}`
  return overlayLines(overlay.root).find((candidate) => candidate.name === name)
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

function expectMatrixClose(
  actual: THREE.Matrix4,
  expected: THREE.Matrix4,
): void {
  expect(actual.elements.length).toBe(16)
  for (let index = 0; index < 16; index += 1) {
    expect(actual.elements[index]).toBeCloseTo(expected.elements[index]!, 6)
  }
}

function expectWorldSegmentMatches(
  line: LineSegments2,
  local: Float32Array,
  expectedWorld: THREE.Matrix4,
  segmentIndex: number,
): void {
  for (const offset of [0, 3]) {
    const base = segmentIndex * 6 + offset
    const localPoint = new THREE.Vector3(
      local[base]!,
      local[base + 1]!,
      local[base + 2]!,
    )
    const worldPoint = localPoint.clone().applyMatrix4(line.matrixWorld)
    const expectedPoint = localPoint.clone().applyMatrix4(expectedWorld)
    expect(worldPoint.x).toBeCloseTo(expectedPoint.x, 6)
    expect(worldPoint.y).toBeCloseTo(expectedPoint.y, 6)
    expect(worldPoint.z).toBeCloseTo(expectedPoint.z, 6)
  }
}

describe('ModelEdgeOverlay geometry and isolation', () => {
  it('renders local edge buffers through evaluated part matrices and stays non-pickable', () => {
    const part = partWith(
      'part-quad',
      quadMesh(),
      { transform: transform({ position: { x: 2, y: 0, z: 0 } }) },
    )
    const document = createProject({ parts: [part] })
    const overlay = new ModelEdgeOverlay()

    expect(overlay.root.name).toBe(MODEL_EDGE_OVERLAY_NAME)
    expect(overlay.root.parent).toBeNull()
    expect(overlay.sync(document)).toBe(true)

    const depth = findLine(overlay, 'part-quad', 'depth')
    const through = findLine(overlay, 'part-quad', 'through')
    expect(depth.parent?.name).toBe(MODEL_EDGE_DEPTH_ROOT_NAME)
    expect(through.parent?.name).toBe(MODEL_EDGE_THROUGH_ROOT_NAME)
    expect(depth.geometry).toBe(through.geometry)
    expect(depth.userData.editorOverlay).toBe(true)
    expect(depth.userData.pickable).toBe(false)

    const expected = deriveModelEdgePositions(part, 'boundary')
    expect(expected.positions.length).toBe(24)
    expect(Array.from(geometryBuffer(depth))).toEqual(Array.from(expected.positions))
    expect(depth.geometry.instanceCount).toBe(4)
    expectMatrixClose(
      depth.matrix,
      createPartWorldMatrix(part, document),
    )
    expectWorldSegmentMatches(depth, expected.positions, depth.matrix, 0)

    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(1.2, 0.5, -4),
      new THREE.Vector3(0, 0, 1),
    )
    const hits: THREE.Intersection[] = []
    depth.raycast(raycaster, hits)
    expect(hits).toHaveLength(0)
    expect(raycaster.intersectObjects([overlay.root], true)).toHaveLength(0)

    // The source document record is untouched by overlay sync.
    expect(document.parts[0]).toBe(part)
    expect(part.mesh).toBe(part.mesh)
    expect(overlay.root.parent).toBeNull()
  })
})

describe('ModelEdgeOverlay caching and buffer updates', () => {
  it('caches by mesh identity and topology mode, replacing buffers only when needed', () => {
    const part = partWith('part-cache')
    const document = createProject({ parts: [part] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)

    const boundaryLine = findLine(overlay, 'part-cache', 'depth')
    const boundaryGeometry = boundaryLine.geometry
    const boundaryBuffer = geometryBuffer(boundaryLine)
    expect(boundaryBuffer.length).toBe(24)

    // Unchanged geometry sync reuses objects and reports no change.
    expect(overlay.sync(document)).toBe(false)
    expect(findLine(overlay, 'part-cache', 'depth').geometry).toBe(boundaryGeometry)

    // Triangles include the rendered diagonal (5 segments).
    expect(overlay.sync(document, { mode: 'triangles' })).toBe(true)
    const triangleLine = findLine(overlay, 'part-cache', 'depth')
    expect(triangleLine.geometry).not.toBe(boundaryGeometry)
    expect(triangleLine.geometry.instanceCount).toBe(5)
    expect(geometryBuffer(triangleLine).length).toBe(30)

    // Returning to boundary reuses the cached .12 buffer array.
    expect(overlay.sync(document, { mode: 'boundary' })).toBe(true)
    const restoredLine = findLine(overlay, 'part-cache', 'depth')
    expect(geometryBuffer(restoredLine)).toBe(boundaryBuffer)
    expect(restoredLine.geometry.instanceCount).toBe(4)
  })

  it('updates matrices for a moved ancestor while reusing local edge geometry', () => {
    const part = partWith('part-child', quadMesh(), { parentGroupId: 'group-root' })
    const firstGroup = groupWith(
      'group-root',
      transform({ position: { x: 1, y: 2, z: 3 } }),
    )
    const firstDocument = createProject({
      groups: [firstGroup],
      parts: [part],
    })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(firstDocument)).toBe(true)

    const line = findLine(overlay, 'part-child', 'depth')
    const geometry = line.geometry
    const buffer = geometryBuffer(line)
    const firstExpected = createPartWorldMatrix(part, firstDocument)
    expectMatrixClose(line.matrix, firstExpected)
    expectMatrixClose(line.matrixWorld, firstExpected)

    const movedGroup = groupWith(
      'group-root',
      transform({
        position: { x: 4, y: -1, z: 2 },
        rotation: { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 },
        scale: { x: 2, y: 2, z: 2 },
      }),
    )
    const secondDocument = createProject({
      groups: [movedGroup],
      parts: [part],
    })
    expect(overlay.sync(secondDocument)).toBe(true)

    const movedLine = findLine(overlay, 'part-child', 'depth')
    expect(movedLine.geometry).toBe(geometry)
    expect(geometryBuffer(movedLine)).toBe(buffer)
    const secondExpected = createPartWorldMatrix(part, secondDocument)
    expectMatrixClose(movedLine.matrix, secondExpected)
    expectMatrixClose(movedLine.matrixWorld, secondExpected)
    expectWorldSegmentMatches(movedLine, buffer, secondExpected, 0)
    expect(overlay.sync(secondDocument)).toBe(false)
  })

  it('reuses geometry on pose-only frames and compares matrices numerically', () => {
    const part = partWith('part-posed', quadMesh(), { parentGroupId: 'group-pose' })
    const group = groupWith('group-pose', transform())
    const document = createProject({ groups: [group], parts: [part] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)

    const line = findLine(overlay, 'part-posed', 'depth')
    const geometry = line.geometry
    const buffer = geometryBuffer(line)
    const disposeSpy = vi.spyOn(geometry, 'dispose')

    const pose: PoseOverrideMap = new Map([
      [
        'group-pose',
        {
          position: { x: 0, y: 3, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    expect(overlay.sync(document, { poseOverrides: pose })).toBe(true)
    const posedLine = findLine(overlay, 'part-posed', 'depth')
    expect(posedLine.geometry).toBe(geometry)
    expect(geometryBuffer(posedLine)).toBe(buffer)
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(posedLine.matrix.elements[13]).toBeCloseTo(3, 6)

    // A distinct override map with numerically identical values is a no-op.
    expect(
      overlay.sync(document, {
        poseOverrides: new Map([
          [
            'group-pose',
            {
              position: { x: 0, y: 3, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        ]),
      }),
    ).toBe(false)
  })

  it('replaces buffers and disposes old geometry when a mesh snapshot updates', () => {
    const originalPart = partWith('part-mesh')
    const originalDocument = createProject({ parts: [originalPart] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(originalDocument)).toBe(true)

    const originalLine = findLine(overlay, 'part-mesh', 'depth')
    const originalGeometry = originalLine.geometry
    const originalBuffer = geometryBuffer(originalLine)
    const disposeSpy = vi.spyOn(originalGeometry, 'dispose')

    const updatedMesh: Mesh = {
      vertices: [
        vertex('q0', 5, 0, 0),
        vertex('q1', 6, 0, 0),
        vertex('q2', 6, 1, 0),
        vertex('q3', 5, 1, 0),
      ],
      faces: [solidFace('face-quad', ['q0', 'q1', 'q2', 'q3'])],
    }
    const updatedPart = partWith('part-mesh', updatedMesh)
    const updatedDocument = createProject({ parts: [updatedPart] })
    expect(overlay.sync(updatedDocument)).toBe(true)

    expect(disposeSpy).toHaveBeenCalledTimes(1)
    const updatedLine = findLine(overlay, 'part-mesh', 'depth')
    expect(updatedLine.geometry).not.toBe(originalGeometry)
    expect(geometryBuffer(updatedLine)).not.toBe(originalBuffer)
    expect(geometryBuffer(updatedLine)[0]).toBeCloseTo(5, 5)
    expect(geometryBuffer(updatedLine)[3]).toBeCloseTo(6, 5)
    expect(geometryBuffer(updatedLine).length).toBe(24)
  })

  it('hiding removes and disposes only that part while shared meshes stay independent', () => {
    const sharedMesh = quadMesh()
    const first = partWith('part-a', sharedMesh)
    const second = partWith('part-b', sharedMesh)
    const document = createProject({ parts: [first, second] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)
    expect(overlay.entryCount).toBe(2)

    const firstGeometry = findLine(overlay, 'part-a', 'depth').geometry
    const secondGeometry = findLine(overlay, 'part-b', 'depth').geometry
    expect(firstGeometry).not.toBe(secondGeometry)
    expect(geometryBuffer(findLine(overlay, 'part-a', 'depth'))).toBe(
      geometryBuffer(findLine(overlay, 'part-b', 'depth')),
    )
    const firstDispose = vi.spyOn(firstGeometry, 'dispose')
    const secondDispose = vi.spyOn(secondGeometry, 'dispose')

    expect(overlay.sync(document, { hiddenPartIds: new Set(['part-a']) })).toBe(
      true,
    )
    expect(firstDispose).toHaveBeenCalledTimes(1)
    expect(secondDispose).not.toHaveBeenCalled()
    expect(findOptionalLine(overlay, 'part-a', 'depth')).toBeUndefined()
    expect(findOptionalLine(overlay, 'part-a', 'through')).toBeUndefined()
    expect(findLine(overlay, 'part-b', 'depth').geometry).toBe(secondGeometry)
    expect(overlay.entryCount).toBe(1)

    // Showing it again rebuilds from the cached local edge buffer.
    expect(overlay.sync(document)).toBe(true)
    const shownLine = findLine(overlay, 'part-a', 'depth')
    expect(shownLine.geometry).not.toBe(firstGeometry)
    expect(overlay.entryCount).toBe(2)
  })

  it('replaces the document set and disposes only prior overlay geometry', () => {
    const firstDocument = createProject({ parts: [partWith('part-old')] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(firstDocument)).toBe(true)

    const oldLine = findLine(overlay, 'part-old', 'depth')
    const oldGeometry = oldLine.geometry
    const material = oldLine.material as LineMaterial
    const geometryDispose = vi.spyOn(oldGeometry, 'dispose')
    const materialDispose = vi.spyOn(material, 'dispose')

    const secondDocument = createProject({
      parts: [partWith('part-new', quadMesh(10))],
    })
    expect(overlay.sync(secondDocument)).toBe(true)

    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).not.toHaveBeenCalled()
    expect(findOptionalLine(overlay, 'part-old', 'depth')).toBeUndefined()
    const newLine = findLine(overlay, 'part-new', 'depth')
    expect(newLine.geometry).not.toBe(oldGeometry)
    expect(newLine.material).toBe(material)
    expect(overlay.entryCount).toBe(1)
  })
})

describe('ModelEdgeOverlay style, scope and resize', () => {
  it('applies color, opacity, clamped width and occluded modes to both layers', () => {
    const document = createProject({ parts: [partWith('part-style')] })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)

    const depth = findLine(overlay, 'part-style', 'depth')
    const through = findLine(overlay, 'part-style', 'through')
    const depthMaterial = depth.material as LineMaterial
    const throughMaterial = through.material as LineMaterial

    expect(overlay.style).toEqual(DEFAULT_EDGE_DISPLAY_STYLE)
    expect(depthMaterial.color.getHexString()).toBe('1f2933')
    expect(depthMaterial.opacity).toBe(1)
    expect(depthMaterial.linewidth).toBe(1)
    expect(depthMaterial.depthTest).toBe(true)
    expect(depthMaterial.depthWrite).toBe(false)
    expect(depthMaterial.transparent).toBe(true)
    expect(throughMaterial.depthTest).toBe(false)
    expect(depth.visible).toBe(true)
    expect(through.visible).toBe(false)

    expect(
      overlay.setStyle({
        color: '#ff0000',
        opacity: 0.5,
        width: 2,
        occluded: 'visible',
      }),
    ).toBe(true)
    expect(overlay.setStyle({ color: '#ff0000' })).toBe(false)
    expect(depthMaterial.color.getHexString()).toBe('ff0000')
    expect(throughMaterial.color.getHexString()).toBe('ff0000')
    expect(depthMaterial.opacity).toBe(0.5)
    expect(throughMaterial.opacity).toBe(0.5)
    expect(depthMaterial.linewidth).toBe(2)
    expect(throughMaterial.linewidth).toBe(2)
    expect(depth.visible).toBe(false)
    expect(through.visible).toBe(true)

    expect(overlay.setStyle({ occluded: 'dimmed' })).toBe(true)
    expect(depth.visible).toBe(true)
    expect(through.visible).toBe(true)
    expect(throughMaterial.opacity).toBeCloseTo(
      0.5 * EDGE_DIMMED_OPACITY_SCALE,
      6,
    )

    expect(overlay.setStyle({ occluded: 'hidden', width: 100, opacity: 4 })).toBe(
      true,
    )
    expect(overlay.style.width).toBe(EDGE_WIDTH_MAX)
    expect(overlay.style.opacity).toBe(1)
    expect(depthMaterial.linewidth).toBe(EDGE_WIDTH_MAX)
    expect(throughMaterial.opacity).toBe(1)
    expect(depth.visible).toBe(true)
    expect(through.visible).toBe(false)

    expect(overlay.setStyle({ width: -5, opacity: -2 })).toBe(true)
    expect(overlay.style.width).toBe(EDGE_WIDTH_MIN)
    expect(overlay.style.opacity).toBe(0)
    expect(depthMaterial.linewidth).toBe(EDGE_WIDTH_MIN)
  })

  it('limits visible lines to selected parts under selection scope without rebuilding', () => {
    const document = createProject({
      parts: [partWith('part-one'), partWith('part-two')],
    })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)
    const oneDepth = findLine(overlay, 'part-one', 'depth')
    const twoGeometry = findLine(overlay, 'part-two', 'depth').geometry

    expect(overlay.setStyle({ scope: 'selection' })).toBe(true)
    expect(oneDepth.visible).toBe(false)
    expect(findLine(overlay, 'part-two', 'depth').visible).toBe(false)

    expect(
      overlay.sync(document, { selectedPartIds: ['part-two'] }),
    ).toBe(true)
    expect(findLine(overlay, 'part-one', 'depth').visible).toBe(false)
    expect(findLine(overlay, 'part-two', 'depth').visible).toBe(true)
    expect(findLine(overlay, 'part-two', 'through').visible).toBe(false)
    expect(findLine(overlay, 'part-two', 'depth').geometry).toBe(twoGeometry)

    expect(overlay.setStyle({ scope: 'all' })).toBe(true)
    expect(findLine(overlay, 'part-one', 'depth').visible).toBe(true)
    expect(findLine(overlay, 'part-two', 'depth').visible).toBe(true)
    expect(overlay.entryCount).toBe(2)
  })

  it('tracks viewport resolution, pixel ratio and line widths', () => {
    const document = createProject({ parts: [partWith('part-resize')] })
    const overlay = new ModelEdgeOverlay({ width: 640, height: 480, pixelRatio: 1 })
    expect(overlay.sync(document)).toBe(true)
    const depthMaterial = findLine(overlay, 'part-resize', 'depth').material as LineMaterial
    const throughMaterial = findLine(overlay, 'part-resize', 'through').material as LineMaterial

    expect(depthMaterial.resolution.x).toBe(640)
    expect(depthMaterial.resolution.y).toBe(480)
    expect(depthMaterial.linewidth).toBe(1)

    expect(overlay.resize(800, 600, 2)).toBe(true)
    expect(depthMaterial.resolution.x).toBe(1600)
    expect(depthMaterial.resolution.y).toBe(1200)
    expect(throughMaterial.resolution.x).toBe(1600)
    expect(throughMaterial.resolution.y).toBe(1200)
    expect(depthMaterial.linewidth).toBe(2)
    expect(throughMaterial.linewidth).toBe(2)

    // Omitted pixelRatio preserves the existing ratio.
    expect(overlay.resize(400, 300)).toBe(true)
    expect(depthMaterial.resolution.x).toBe(800)
    expect(depthMaterial.resolution.y).toBe(600)
    expect(overlay.resize(400, 300)).toBe(false)

    // Width changes scale by the current pixel ratio and clamp.
    expect(overlay.setStyle({ width: 3 })).toBe(true)
    expect(depthMaterial.linewidth).toBe(6)
    expect(throughMaterial.linewidth).toBe(6)
  })
})

describe('ModelEdgeOverlay disposal and lifecycle', () => {
  it('disposes repeatedly without leaking geometry/materials or leaving ray targets', () => {
    const document = createProject({
      parts: [partWith('part-d1'), partWith('part-d2', quadMesh(3))],
    })
    const overlay = new ModelEdgeOverlay()
    expect(overlay.sync(document)).toBe(true)
    const lines = overlayLines(overlay.root)
    expect(lines).toHaveLength(4)

    const geometries = [...new Set(lines.map((line) => line.geometry))]
    const materials = [
      ...new Set(lines.map((line) => line.material as LineMaterial)),
    ]
    expect(geometries).toHaveLength(2)
    expect(materials).toHaveLength(2)
    const geometryDispose = geometries.map((geometry) =>
      vi.spyOn(geometry, 'dispose'),
    )
    const materialDispose = materials.map((material) =>
      vi.spyOn(material, 'dispose'),
    )

    const parent = new THREE.Scene()
    parent.add(overlay.root)
    overlay.dispose()
    overlay.dispose()

    for (const spy of geometryDispose) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
    for (const spy of materialDispose) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
    expect(overlay.root.parent).toBeNull()
    expect(overlay.root.children).toHaveLength(0)
    expect(overlay.entryCount).toBe(0)

    // Disposed overlays are inert and never repopulate or leak stale targets.
    expect(overlay.sync(document)).toBe(false)
    expect(overlay.setStyle({ color: '#00ff00' })).toBe(false)
    expect(overlay.resize(500, 500, 2)).toBe(false)
    expect(overlay.entryCount).toBe(0)
    expect(overlay.root.children).toHaveLength(0)

    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0.5, 0.5, -5),
      new THREE.Vector3(0, 0, 1),
    )
    const hits: THREE.Intersection[] = []
    lines[0]!.raycast(raycaster, hits)
    expect(hits).toHaveLength(0)
    expect(raycaster.intersectObjects([overlay.root], true)).toHaveLength(0)
    for (const spy of geometryDispose) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
    for (const spy of materialDispose) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
  })

  it('omits parts with no retained edges and handles mode changes through sync', () => {
    const emptyPart = partWith('part-empty', { vertices: [], faces: [] })
    const document = createProject({ parts: [emptyPart] })
    const overlay = new ModelEdgeOverlay({ mode: 'triangles' satisfies ModelEdgeMode })
    expect(overlay.sync(document)).toBe(false)
    expect(overlay.entryCount).toBe(0)
    expect(overlayLines(overlay.root)).toHaveLength(0)
    expect(overlay.mode).toBe('triangles')

    const quadDocument = createProject({ parts: [partWith('part-quad')] })
    expect(overlay.sync(quadDocument)).toBe(true)
    expect(overlay.mode).toBe('triangles')
    expect(findLine(overlay, 'part-quad', 'depth').geometry.instanceCount).toBe(5)
  })
})
