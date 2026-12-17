import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  validateProjectDocument,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import { validateEditBatch, type SpatialInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

/**
 * Executable modeling-recipe acceptance: every published fixture example is
 * validated and applied once to a fresh disposable project through the live
 * editor API, then checked against one expected geometry, placement, colour
 * or motion outcome. New examples must be added to both the registry and the
 * outcome table so the recipe stays self-testing.
 */

type ExampleEntry = {
  name: string
  title: string
  description: string
  commands: Array<Record<string, any>>
}

const registry = modelingExamples as unknown as {
  usage?: string
  examples: ExampleEntry[]
}

interface ExecutionContext {
  session: EditorSession
  api: LiveEditorApi
  document: ProjectDocument
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findFace(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function spatial(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
  return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
}

function expectVecClose(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x, 'x').toBeCloseTo(expected.x, digits)
  expect(actual.y, 'y').toBeCloseTo(expected.y, digits)
  expect(actual.z, 'z').toBeCloseTo(expected.z, digits)
}

function expectQuatClose(
  actual: Quaternion,
  expected: Quaternion,
  digits = 6,
): void {
  expect(actual.x, 'x').toBeCloseTo(expected.x, digits)
  expect(actual.y, 'y').toBeCloseTo(expected.y, digits)
  expect(actual.z, 'z').toBeCloseTo(expected.z, digits)
  expect(actual.w, 'w').toBeCloseTo(expected.w, digits)
}

function extents(part: PartRecord): Vec3 {
  const values = (axis: 'x' | 'y' | 'z') =>
    part.mesh.vertices.map((vertex) => vertex.position[axis])
  const span = (axis: 'x' | 'y' | 'z') => {
    const samples = values(axis)
    return Math.max(...samples) - Math.min(...samples)
  }
  return { x: span('x'), y: span('y'), z: span('z') }
}

function localLength(part: PartRecord, axis: 'x' | 'y' | 'z'): number {
  return extents(part)[axis] * Math.abs(part.scale[axis])
}

function expectWorldBox(
  api: LiveEditorApi,
  nodeId: string,
  min: Vec3,
  max: Vec3,
  digits = 5,
): void {
  const bounds = spatial(api, nodeId).bounds
  if (bounds === null) throw new Error(`missing bounds for ${nodeId}`)
  expectVecClose(bounds.world.min, min, digits)
  expectVecClose(bounds.world.max, max, digits)
}

function pixelColorCount(
  document: ProjectDocument,
  color: readonly number[],
): number {
  let count = 0
  for (const texture of document.textures) {
    const pixels = texture.pixels
    for (let index = 0; index < pixels.length; index += 4) {
      if (
        pixels[index] === color[0] &&
        pixels[index + 1] === color[1] &&
        pixels[index + 2] === color[2] &&
        pixels[index + 3] === color[3]
      ) {
        count += 1
      }
    }
  }
  return count
}

function signedVolume(part: PartRecord): number {
  const positions = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  let volume = 0
  for (const face of part.mesh.faces) {
    const corners = face.vertexIds.map((id) => positions.get(id)!)
    for (let index = 1; index + 1 < corners.length; index += 1) {
      const a = corners[0]
      const b = corners[index]
      const c = corners[index + 1]
      volume +=
        (a.x * (b.y * c.z - b.z * c.y) -
          a.y * (b.x * c.z - b.z * c.x) +
          a.z * (b.x * c.y - b.y * c.x)) /
        6
    }
  }
  return volume
}

function galleryCase(
  name: string,
  options: {
    label: string
    vertices: number
    faces: number
    position: Vec3
    size?: Vec3
    radial?: { min: number; max: number }
    height?: { min: number; max: number }
    extentsY?: { min: number; max: number }
  },
): (context: ExecutionContext) => void {
  return ({ document }) => {
    const part = findPart(document, name)
    expect(part.name, name).toBe(options.label)
    expectVecClose(part.position, options.position)
    expect(part.mesh.vertices, name).toHaveLength(options.vertices)
    expect(part.mesh.faces, name).toHaveLength(options.faces)
    expect(signedVolume(part), name).toBeGreaterThan(0)
    if (options.size !== undefined) {
      const sizes = extents(part)
      expect(sizes.x, `${name} x`).toBeCloseTo(options.size.x, 6)
      expect(sizes.y, `${name} y`).toBeCloseTo(options.size.y, 6)
      expect(sizes.z, `${name} z`).toBeCloseTo(options.size.z, 6)
    }
    if (options.radial !== undefined) {
      const radii = part.mesh.vertices.map((vertex) =>
        Math.hypot(vertex.position.x, vertex.position.z),
      )
      expect(Math.min(...radii), `${name} min radius`).toBeCloseTo(
        options.radial.min,
        5,
      )
      expect(Math.max(...radii), `${name} max radius`).toBeCloseTo(
        options.radial.max,
        5,
      )
    }
    if (options.height !== undefined) {
      const ys = part.mesh.vertices.map((vertex) => vertex.position.y)
      expect(Math.min(...ys), `${name} min y`).toBeCloseTo(options.height.min, 6)
      expect(Math.max(...ys), `${name} max y`).toBeCloseTo(options.height.max, 6)
    }
    if (options.extentsY !== undefined) {
      const ys = part.mesh.vertices.map((vertex) => vertex.position.y)
      expect(Math.min(...ys), `${name} min y`).toBeCloseTo(
        options.extentsY.min,
        6,
      )
      expect(Math.max(...ys), `${name} max y`).toBeCloseTo(
        options.extentsY.max,
        6,
      )
    }
  }
}

function viewKioskCase(blocked: boolean): (context: ExecutionContext) => void {
  return ({ api, document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-view-root')?.name,
    ).toBe('View check kiosk')
    expectWorldBox(api, 'example-view-body', { x: -1.2, y: 0, z: -0.5 }, {
      x: 1.2,
      y: 2.2,
      z: 0.5,
    })
    expectWorldBox(api, 'example-view-plinth', { x: -1.3, y: 0, z: -0.6 }, {
      x: 1.3,
      y: 0.1,
      z: 0.6,
    })
    expectWorldBox(api, 'example-view-window', { x: -0.5, y: 0.8, z: 0.5 }, {
      x: 0.5,
      y: 1.7,
      z: 0.6,
    })
    const guard = spatial(api, 'example-view-guard').bounds!.world
    const window = spatial(api, 'example-view-window').bounds!.world
    const overlapX = guard.min.x < window.max.x && guard.max.x > window.min.x
    const overlapY = guard.min.y < window.max.y && guard.max.y > window.min.y
    if (blocked) {
      expect(overlapX).toBe(true)
      expect(overlapY).toBe(true)
      expect(guard.min.z).toBeGreaterThan(window.max.z)
      expect(guard.min.y).toBeLessThanOrEqual(1.25)
      expect(guard.max.y).toBeGreaterThanOrEqual(1.25)
    } else {
      expect(overlapX).toBe(true)
      expect(overlapY).toBe(false)
      expect(guard.max.y).toBeLessThan(window.min.y)
    }
    const guardPart = findPart(document, 'example-view-guard')
    expect(guardPart.mesh.vertices).toHaveLength(44)
    expect(guardPart.mesh.faces).toHaveLength(42)
    expect(signedVolume(guardPart)).toBeGreaterThan(0)
    for (const face of guardPart.mesh.faces) {
      expect(face.materialId).toBe('example-view-metal')
    }
    expectWorldBox(api, 'example-view-badge', { x: -0.2, y: 0.26, z: 0.51 }, {
      x: 0.2,
      y: 0.38,
      z: 0.59,
    })
    const front = findFace(document, 'example-view-window-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [70, 190, 230, 255])).toBeGreaterThan(0)
    expect(
      document.materials!.find((material) => material.id === 'example-view-metal'),
    ).toMatchObject({
      name: 'View kiosk trim',
      color: [196, 150, 82, 255],
      metallic: 0.5,
      roughness: 0.35,
    })
  }
}

const expectations: Record<
  string,
  (context: ExecutionContext) => void
> = {
  'rotate-child-group': ({ document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-forearm')
        ?.parentGroupId,
    ).toBe('example-arm')
    expect(findPart(document, 'example-tip').parentGroupId).toBe(
      'example-forearm',
    )
    const clip = document.clips.find((candidate) => candidate.id === 'example-spin')
    expect(clip).toMatchObject({ name: 'Example spin', endFrame: 48, loop: true })
    const track = clip!.tracks.find(
      (candidate) => candidate.nodeId === 'example-forearm',
    )
    expect(track, 'rotation track on example-forearm').toBeDefined()
    expect(track!.keys.map((key) => key.frame)).toEqual([0, 12, 24, 36, 48])
    expectQuatClose(track!.keys[0].rotation, { x: 0, y: 0, z: 0, w: 1 })
    expectQuatClose(track!.keys[2].rotation, { x: 0, y: 1, z: 0, w: 0 })
  },
  'linear-array-row': ({ document }) => {
    expect(document.parts).toHaveLength(4)
    expectVecClose(findPart(document, 'example-post').position, {
      x: 0,
      y: 0.5,
      z: 0,
    })
    for (const [step, x] of [
      [1, 1.5],
      [2, 3],
      [3, 4.5],
    ] as const) {
      expectVecClose(findPart(document, `example-post-row-${step}`).position, {
        x,
        y: 0.5,
        z: 0,
      })
    }
  },
  'loft-rail': ({ document }) => {
    const part = findPart(document, 'part-loft-r0-0')
    expect(part.name).toBe('Example rail')
    expect(part.mesh.vertices).toHaveLength(12)
    expect(part.mesh.faces).toHaveLength(10)
    expectVecClose(extents(part), { x: 1.5, y: 0.5, z: 2 })
    expect(signedVolume(part)).toBeGreaterThan(0)
  },
  'sweep-beam': ({ document }) => {
    const part = findPart(document, 'part-sweep-r0-0')
    expect(part.name).toBe('Example beam')
    expect(part.mesh.vertices).toHaveLength(12)
    expect(part.mesh.faces).toHaveLength(10)
    expectVecClose(part.position, { x: 0, y: 0, z: 0 })
    expect(signedVolume(part)).toBeGreaterThan(0)
  },
  'orbit-part': ({ document }) => {
    expect(findPart(document, 'example-satellite').parentGroupId).toBe(
      'example-orbit-root',
    )
    const clip = document.clips.find((candidate) => candidate.id === 'example-orbit')
    expect(clip).toMatchObject({ name: 'Example orbit', endFrame: 48, loop: true })
    const track = clip!.tracks.find(
      (candidate) => candidate.nodeId === 'example-satellite',
    )
    expect(track, 'orbit track on example-satellite').toBeDefined()
    expectVecClose(
      track!.keys.find((key) => key.frame === 0)!.position,
      { x: 2, y: 0, z: 0 },
    )
    expectVecClose(
      track!.keys.find((key) => key.frame === 24)!.position,
      { x: -2, y: 0, z: 0 },
    )
  },
  'named-material': ({ document }) => {
    const material = document.materials!.find(
      (candidate) => candidate.id === 'example-red',
    )
    expect(material).toMatchObject({
      name: 'Example red',
      color: [200, 60, 40, 255],
    })
    const panel = findPart(document, 'example-panel')
    expect(panel.mesh.faces).toHaveLength(6)
    for (const face of panel.mesh.faces) {
      expect(face.materialId).toBe('example-red')
    }
  },
  'painted-face': ({ document }) => {
    const face = findFace(document, 'example-sign-face-front')
    expect(face.textureId).not.toBeNull()
    expect(face.uvs).not.toBeNull()
    expect(pixelColorCount(document, [240, 200, 60, 255])).toBeGreaterThan(0)
  },
  'stable-id-part': ({ document }) => {
    const part = findPart(document, 'example-crate')
    expect(part.name).toBe('Example crate')
    expectVecClose(part.position, { x: 1, y: 0.5, z: 0 })
    expect(part.mesh.vertices.length).toBeGreaterThan(0)
    expect(part.mesh.faces.length).toBeGreaterThan(6)
  },
  'paint-cylinder-side': ({ document }) => {
    const face = findFace(document, 'example-drum-face-side-0')
    expect(face.textureId).not.toBeNull()
    expect(face.uvs).not.toBeNull()
    expect(pixelColorCount(document, [220, 120, 20, 255])).toBeGreaterThan(0)
  },
  'emissive-engine': ({ document }) => {
    const material = document.materials!.find(
      (candidate) => candidate.id === 'example-engine-glow',
    )
    expect(material).toMatchObject({
      name: 'Example engine glow',
      color: [255, 140, 40, 255],
      emissive: [1, 0.45, 0.1],
    })
    for (const face of findPart(document, 'example-engine').mesh.faces) {
      expect(face.materialId).toBe('example-engine-glow')
    }
  },
  'unlit-bolts': ({ document }) => {
    const material = document.materials!.find(
      (candidate) => candidate.id === 'example-bolt-metal',
    )
    expect(material).toMatchObject({
      name: 'Example bolt metal',
      color: [255, 220, 120, 255],
      unlit: true,
    })
    expect(material!.emissive).toBeUndefined()
    for (const face of findPart(document, 'example-bolt').mesh.faces) {
      expect(face.materialId).toBe('example-bolt-metal')
    }
  },
  'translucent-glass': ({ document }) => {
    const material = document.materials!.find(
      (candidate) => candidate.id === 'example-glass',
    )
    expect(material).toMatchObject({
      name: 'Example glass',
      color: [120, 200, 255, 128],
      alphaMode: 'BLEND',
    })
    for (const face of findPart(document, 'example-canopy').mesh.faces) {
      expect(face.materialId).toBe('example-glass')
    }
  },
  'indexed-shell-panel': ({ document }) => {
    const part = findPart(document, 'part-mesh-r0-0')
    expect(part.mesh.vertices).toHaveLength(4)
    expect(part.mesh.faces).toHaveLength(2)
    expect(findFace(document, 'part-mesh-r0-0-f0').baseColor).toEqual([
      112, 128, 144, 255,
    ])
    expect(findFace(document, 'part-mesh-r0-0-f1').baseColor).toEqual([
      200, 90, 60, 255,
    ])
  },
  'subdivide-bend-rail': ({ document }) => {
    const part = findPart(document, 'example-rail')
    expect(part.mesh.vertices).toHaveLength(36)
    expect(part.mesh.faces).toHaveLength(34)
    // Nine subdivided rings follow the analytic 60-degree circular bend.
    const theta = Math.PI / 3
    const radius = 1 / theta
    let matched = 0
    for (let ring = 0; ring <= 8; ring += 1) {
      const phi = theta * (-0.5 + ring / 8)
      for (const dv of [-0.5, 0.5]) {
        for (const z of [-0.5, 0.5]) {
          const expected = {
            x: (radius + dv) * Math.sin(phi),
            y: -radius + (radius + dv) * Math.cos(phi),
            z,
          }
          if (
            part.mesh.vertices.some(
              (vertex) =>
                Math.abs(vertex.position.x - expected.x) < 1e-9 &&
                Math.abs(vertex.position.y - expected.y) < 1e-9 &&
                Math.abs(vertex.position.z - expected.z) < 1e-9,
            )
          ) {
            matched += 1
          }
        }
      }
    }
    expect(matched).toBe(36)
  },
  'native-hull-conduit': ({ document }) => {
    const hull = findPart(document, 'hull')
    const conduit = findPart(document, 'conduit')
    expect(hull.mesh.vertices).toHaveLength(1176)
    expect(conduit.mesh.vertices).toHaveLength(150)
    expectVecClose(conduit.position, { x: 0, y: 7, z: 0 })
    expect(signedVolume(hull)).toBeGreaterThan(0)
    expect(signedVolume(conduit)).toBeGreaterThan(0)
  },
  'gallery-superellipsoid': galleryCase('gallery-superellipsoid', {
    label: 'Superellipsoid',
    vertices: 26,
    faces: 32,
    position: { x: -30, y: 0, z: 0 },
    size: { x: 4, y: 2, z: 6 },
  }),
  'gallery-capsule': galleryCase('gallery-capsule', {
    label: 'Capsule',
    vertices: 50,
    faces: 54,
    position: { x: -24, y: 0, z: 0 },
    radial: { min: 0, max: 2 },
    height: { min: -4, max: 4 },
  }),
  'gallery-dome': galleryCase('gallery-dome', {
    label: 'Dome',
    vertices: 26,
    faces: 30,
    position: { x: -18, y: 0, z: 0 },
    radial: { min: 0, max: 3 },
    height: { min: -1, max: 1 },
  }),
  'gallery-ogive': galleryCase('gallery-ogive', {
    label: 'Ogive',
    vertices: 26,
    faces: 30,
    position: { x: -12, y: 0, z: 0 },
    radial: { min: 0, max: 2 },
    height: { min: -2.5, max: 2.5 },
  }),
  'gallery-frustum': galleryCase('gallery-frustum', {
    label: 'Frustum',
    vertices: 12,
    faces: 15,
    position: { x: -6, y: 0, z: 0 },
    radial: { min: 0, max: 2.5 },
    height: { min: -1.5, max: 1.5 },
  }),
  'gallery-rounded-box': galleryCase('gallery-rounded-box', {
    label: 'Rounded Box',
    vertices: 26,
    faces: 15,
    position: { x: 0, y: 0, z: 0 },
    size: { x: 6, y: 4, z: 2 },
  }),
  'gallery-corner-wedge': galleryCase('gallery-corner-wedge', {
    label: 'Corner Wedge',
    vertices: 8,
    faces: 7,
    position: { x: 6, y: 0, z: 0 },
    size: { x: 6, y: 4, z: 4 },
    extentsY: { min: 0, max: 4 },
  }),
  'gallery-airfoil': galleryCase('gallery-airfoil', {
    label: 'Airfoil',
    vertices: 32,
    faces: 18,
    position: { x: 12, y: 0, z: 0 },
    extentsY: { min: -0.15, max: 0.35 },
  }),
  'gallery-helix': galleryCase('gallery-helix', {
    label: 'Helix',
    vertices: 102,
    faces: 194,
    position: { x: 18, y: 0, z: 0 },
  }),
  'gallery-annular-sector': galleryCase('gallery-annular-sector', {
    label: 'Annular Sector',
    vertices: 20,
    faces: 18,
    position: { x: 24, y: 0, z: 0 },
    radial: { min: 1, max: 3 },
    height: { min: -1, max: 1 },
  }),
  'gallery-torus': galleryCase('gallery-torus', {
    label: 'Arc',
    vertices: 72,
    faces: 72,
    position: { x: 30, y: 0, z: 0 },
    radial: { min: 2.5, max: 3.5 },
    height: { min: -Math.sqrt(3) / 4, max: Math.sqrt(3) / 4 },
  }),
  'dimensioned-cabinet': ({ document }) => {
    const part = findPart(document, 'example-cabinet')
    expect(part.name).toBe('Example cabinet')
    expectVecClose(part.position, { x: 0, y: 0.5, z: 0 })
    expect(localLength(part, 'x')).toBeCloseTo(2, 9)
    expect(localLength(part, 'y')).toBeCloseTo(1, 9)
    expect(localLength(part, 'z')).toBeCloseTo(1, 9)
  },
  'lamp-on-table-face': ({ api, document }) => {
    expectVecClose(findPart(document, 'example-table').scale, {
      x: 2,
      y: 1,
      z: 2,
    })
    const lamp = spatial(api, 'example-lamp')
    expectVecClose(lamp.worldPivot, { x: 0, y: 1.25, z: 0 })
    expect(lamp.bounds!.world.min.y).toBeCloseTo(1, 9)
    expect(lamp.bounds!.world.max.y).toBeCloseTo(1.5, 9)
  },
  'fit-brace-between-posts': ({ api }) => {
    const brace = spatial(api, 'example-brace')
    expectVecClose(brace.worldPivot, { x: 0, y: 0.5, z: 0 })
    expect(brace.bounds!.world.min.x).toBeCloseTo(-2, 9)
    expect(brace.bounds!.world.max.x).toBeCloseTo(2, 9)
    expect(brace.bounds!.world.size.y).toBeCloseTo(0.25, 9)
    expect(brace.bounds!.world.size.z).toBeCloseTo(0.25, 9)
    expectVecClose(spatial(api, 'example-post-a').worldPivot, {
      x: -2,
      y: 0.5,
      z: 0,
    })
  },
  'mirror-wing-detail': ({ api, document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-wing')?.name,
    ).toBe('Example wing')
    const mirroredRoot = document.groups.find(
      (group) => group.id === 'example-mirror-example-wing',
    )
    expect(mirroredRoot).toMatchObject({
      name: 'Example mirrored wing',
      parentGroupId: null,
    })
    expectVecClose(spatial(api, 'example-winglet').worldPivot, {
      x: 1.5,
      y: 0.5,
      z: 0,
    })
    expect(
      findPart(document, 'example-mirror-example-winglet'),
    ).toMatchObject({
      name: 'Example winglet mirror',
      parentGroupId: 'example-mirror-example-wing',
    })
    expectVecClose(
      spatial(api, 'example-mirror-example-winglet').worldPivot,
      { x: -1.5, y: 0.5, z: 0 },
    )
  },
  'radial-bolts-ring': ({ api, document }) => {
    expect(document.parts).toHaveLength(4)
    expectVecClose(spatial(api, 'example-bolt').worldPivot, {
      x: 2,
      y: 0.5,
      z: 0,
    })
    expectVecClose(spatial(api, 'example-bolt-ring-1').worldPivot, {
      x: 0,
      y: 0.5,
      z: -2,
    })
    expectVecClose(spatial(api, 'example-bolt-ring-2').worldPivot, {
      x: -2,
      y: 0.5,
      z: 0,
    })
    expectVecClose(spatial(api, 'example-bolt-ring-3').worldPivot, {
      x: 0,
      y: 0.5,
      z: 2,
    })
  },
  'painted-panel-fill': ({ document }) => {
    const front = findFace(document, 'example-panel-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [220, 50, 50, 255])).toBeGreaterThan(0)
    const back = findFace(document, 'example-panel-face-back')
    expect(back.textureId).toBeNull()
  },
  'window-pattern-wall': ({ document }) => {
    const front = findFace(document, 'example-wall-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [200, 40, 40, 255])).toBeGreaterThan(0)
    const back = findFace(document, 'example-wall-face-back')
    expect(back.textureId).toBeNull()
  },
  'gradient-and-stripes-panels': ({ document }) => {
    expect(findFace(document, 'example-gradient-box-face-left').baseColor).toEqual([
      20, 20, 20, 255,
    ])
    expect(findFace(document, 'example-gradient-box-face-right').baseColor).toEqual([
      240, 240, 240, 255,
    ])
    expect(findFace(document, 'example-gradient-box-face-front').baseColor).toEqual([
      130, 130, 130, 255,
    ])
    expect(findFace(document, 'example-stripe-box-face-left').baseColor).toEqual([
      230, 180, 20, 255,
    ])
    expect(findFace(document, 'example-stripe-box-face-right').baseColor).toEqual([
      230, 180, 20, 255,
    ])
    expect(findFace(document, 'example-stripe-box-face-front').baseColor).toEqual([
      40, 40, 40, 255,
    ])
    expect(document.textures).toHaveLength(0)
  },
  'material-coat-update': ({ document }) => {
    const material = document.materials!.find(
      (candidate) => candidate.id === 'example-coat',
    )
    expect(material).toMatchObject({
      name: 'Example coat patched',
      color: [40, 120, 220, 255],
      metallic: 0.6,
      roughness: 0.3,
    })
    for (const face of findPart(document, 'example-crate').mesh.faces) {
      expect(face.materialId).toBe('example-coat')
    }
  },
  'pose-world-rotate-lookat': ({ api, document }) => {
    const arm = findPart(document, 'example-arm')
    expectVecClose(arm.position, { x: 5, y: 2, z: -3 })
    expectVecClose(arm.scale, { x: 2, y: 1, z: 1 })
    expectVecClose(spatial(api, 'example-arm').worldPivot, {
      x: 10,
      y: 2,
      z: -3,
    })
    const turret = findPart(document, 'example-turret')
    expectVecClose(turret.position, { x: 0, y: 1, z: 0 })
    expectQuatClose(turret.rotation, {
      x: 0,
      y: Math.SQRT1_2,
      z: 0,
      w: Math.SQRT1_2,
    })
    const pointer = findPart(document, 'example-pointer')
    expectVecClose(pointer.position, { x: 0, y: 1, z: 0 })
    expectVecClose(spatial(api, 'example-pointer').basis.x!, {
      x: 0,
      y: 0,
      z: -1,
    })
  },
  'tapered-enclosure': ({ api, document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-taper-root')?.name,
    ).toBe('Tapered enclosure')
    const body = findPart(document, 'example-taper-body')
    expect(body.parentGroupId).toBe('example-taper-root')
    expectVecClose(body.scale, { x: 2, y: 3, z: 1.6 })
    expectWorldBox(api, 'example-taper-body', { x: -1, y: 0, z: -0.8 }, {
      x: 1,
      y: 3,
      z: 0.8,
    })
    const topX = body.mesh.vertices
      .filter((vertex) => vertex.position.y === 0.5)
      .map((vertex) => Math.abs(vertex.position.x))
    const bottomX = body.mesh.vertices
      .filter((vertex) => vertex.position.y === -0.5)
      .map((vertex) => Math.abs(vertex.position.x))
    expect(topX).toHaveLength(4)
    expect(bottomX).toHaveLength(4)
    expect(Math.max(...topX)).toBeCloseTo(0.31, 6)
    expect(Math.max(...bottomX)).toBeCloseTo(0.5, 6)
    expectWorldBox(api, 'example-taper-plinth', { x: -1.1, y: 0, z: -0.9 }, {
      x: 1.1,
      y: 0.2,
      z: 0.9,
    })
    expectWorldBox(api, 'example-taper-cap', { x: -0.7, y: 3, z: -0.86 }, {
      x: 0.7,
      y: 3.16,
      z: 0.86,
    })
    expectWorldBox(
      api,
      'example-taper-panel',
      { x: -0.525, y: 0.925, z: 0.82 },
      { x: 0.525, y: 2.075, z: 0.9 },
    )
    expectWorldBox(
      api,
      'example-taper-foot',
      { x: -0.99, y: 0, z: 0.9 },
      { x: -0.81, y: 0.1, z: 0.96 },
    )
    for (const [step, x] of [
      [1, -0.3],
      [2, 0.3],
      [3, 0.9],
    ] as const) {
      expectVecClose(findPart(document, `example-taper-foot-copy-${step}`).position, {
        x,
        y: 0.05,
        z: 0.93,
      })
    }
    expect(
      document.materials!.find((material) => material.id === 'example-taper-trim'),
    ).toMatchObject({
      name: 'Tapered trim metal',
      color: [206, 170, 96, 255],
      metallic: 0.55,
      roughness: 0.35,
    })
    for (const partId of ['example-taper-cap', 'example-taper-plinth']) {
      for (const face of findPart(document, partId).mesh.faces) {
        expect(face.materialId).toBe('example-taper-trim')
      }
    }
    const front = findFace(document, 'example-taper-panel-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [70, 190, 230, 255])).toBeGreaterThan(0)
  },
  'lofted-shell': ({ api, document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-shell-root')?.name,
    ).toBe('Lofted shell')
    const body = findPart(document, 'example-shell-body')
    expect(body.parentGroupId).toBe('example-shell-root')
    expectVecClose(body.position, { x: 0, y: 0.85, z: 0 })
    expectWorldBox(api, 'example-shell-body', { x: -1.2, y: 0.15, z: -2.85 }, {
      x: 1.2,
      y: 1.55,
      z: 2.2,
    })
    expect(body.mesh.vertices.length).toBeGreaterThan(0)
    expect(body.mesh.faces.length).toBeGreaterThan(0)
    expect(signedVolume(body)).toBeGreaterThan(0)
    expectWorldBox(api, 'example-shell-skid', { x: -1.05, y: 0, z: -2.1 }, {
      x: 1.05,
      y: 0.16,
      z: 2.1,
    })
    expectWorldBox(api, 'example-shell-hatch', { x: -0.45, y: 1.38, z: -0.95 }, {
      x: 0.45,
      y: 1.66,
      z: -0.05,
    })
    expectWorldBox(api, 'example-shell-panel', { x: -0.5, y: 0.59, z: 2.2 }, {
      x: 0.5,
      y: 1.11,
      z: 2.28,
    })
    expectVecClose(findPart(document, 'example-shell-rivet').position, {
      x: -0.45,
      y: 0.66,
      z: 2.3,
    })
    for (const [step, x] of [
      [1, -0.15],
      [2, 0.15],
      [3, 0.45],
    ] as const) {
      expectVecClose(findPart(document, `example-shell-rivet-copy-${step}`).position, {
        x,
        y: 0.66,
        z: 2.3,
      })
    }
    expect(
      document.materials!.find((material) => material.id === 'example-shell-trim'),
    ).toMatchObject({
      name: 'Shell trim',
      color: [196, 150, 82, 255],
      metallic: 0.5,
      roughness: 0.4,
    })
    for (const partId of ['example-shell-hatch', 'example-shell-skid']) {
      for (const face of findPart(document, partId).mesh.faces) {
        expect(face.materialId).toBe('example-shell-trim')
      }
    }
    const front = findFace(document, 'example-shell-panel-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [70, 200, 240, 255])).toBeGreaterThan(0)
  },
  'swept-trim': ({ api, document }) => {
    expect(
      document.groups.find((group) => group.id === 'example-trim-root')?.name,
    ).toBe('Swept trim console')
    expectWorldBox(api, 'example-trim-body', { x: -1.2, y: 0.1, z: -0.5 }, {
      x: 1.2,
      y: 2.1,
      z: 0.5,
    })
    expectWorldBox(api, 'example-trim-plinth', { x: -1.3, y: 0, z: -0.6 }, {
      x: 1.3,
      y: 0.1,
      z: 0.6,
    })
    const rail = findPart(document, 'example-trim-rail')
    expect(rail.parentGroupId).toBe('example-trim-root')
    expect(rail.mesh.vertices).toHaveLength(52)
    expect(rail.mesh.faces).toHaveLength(50)
    expect(signedVolume(rail)).toBeGreaterThan(0)
    expectWorldBox(api, 'example-trim-rail', { x: -1.12, y: 1.65, z: 0.5 }, {
      x: 1.12,
      y: 1.95,
      z: 0.68,
    }, 2)
    expect(
      document.materials!.find((material) => material.id === 'example-trim-metal'),
    ).toMatchObject({
      name: 'Swept trim metal',
      color: [196, 150, 82, 255],
      metallic: 0.55,
      roughness: 0.3,
    })
    for (const face of rail.mesh.faces) {
      expect(face.materialId).toBe('example-trim-metal')
    }
    expectWorldBox(api, 'example-trim-panel', { x: -0.65, y: 0.7, z: 0.5 }, {
      x: 0.65,
      y: 1.5,
      z: 0.58,
    })
    expectVecClose(findPart(document, 'example-trim-rivet').position, {
      x: -0.5,
      y: 1.44,
      z: 0.6,
    })
    for (const [step, x] of [
      [1, 0],
      [2, 0.5],
    ] as const) {
      expectVecClose(findPart(document, `example-trim-rivet-copy-${step}`).position, {
        x,
        y: 1.44,
        z: 0.6,
      })
    }
    const front = findFace(document, 'example-trim-panel-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(pixelColorCount(document, [64, 200, 230, 255])).toBeGreaterThan(0)
  },
  'swept-trim-blocked-view': viewKioskCase(true),
  'swept-trim-corrected-view': viewKioskCase(false),
}

class StubRenderer {
  readonly partIds = new Set<string>()
  outputColorSpace = ''
  signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    let signature = 0
    scene.traverse((object) => {
      if (
        object instanceof THREE.Mesh &&
        typeof object.userData.partId === 'string'
      ) {
        this.partIds.add(object.userData.partId)
      }
      if (!(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material]
      for (const candidate of materials) {
        const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor
          ?.value as THREE.Color | undefined
        signature =
          (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
      }
    })
    this.signature = signature
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    _width: number,
    _height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < _width * _height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.signature
      out[offset + 1] = 40
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

const formDevelopmentRecipes: Array<{
  name: string
  parts: string[]
}> = [
  { name: 'tapered-enclosure', parts: ['example-taper-body', 'example-taper-panel'] },
  { name: 'lofted-shell', parts: ['example-shell-body', 'example-shell-panel'] },
  { name: 'swept-trim', parts: ['example-trim-rail', 'example-trim-panel'] },
  {
    name: 'swept-trim-blocked-view',
    parts: ['example-view-window', 'example-view-guard'],
  },
  {
    name: 'swept-trim-corrected-view',
    parts: ['example-view-window', 'example-view-guard'],
  },
]

describe('published modeling examples execute on disposable projects', () => {
  beforeAll(() => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('explains which stable ids and baseRevision to substitute', () => {
    expect(registry.usage).toContain('baseRevision')
    expect(registry.usage).toContain('example-')
    expect(registry.usage).toContain('Existing named example lookups')
  })

  it('has one expected outcome assertion per registered example', () => {
    expect(Object.keys(expectations).sort()).toEqual(
      registry.examples.map((example) => example.name).sort(),
    )
  })

  for (const example of registry.examples) {
    it(`${example.name}: applies, matches its expected outcome, and undoes as one batch`, () => {
      expect(registry.examples.filter((entry) => entry.name === example.name)).toHaveLength(1)
      expect(example.title.trim()).not.toBe('')
      expect(example.description.trim()).not.toBe('')
      const session = new EditorSession(
        createProject({
          id: `project-example-${example.name}`,
          name: `Example ${example.name}`,
        }),
      )
      const api = createLiveEditorApi({ session })
      expect(session.revision).toBe(0)

      const commands = clone(example.commands)
      const batch = { dslVersion: 1, baseRevision: 0, commands }
      expect(validateEditBatch(batch), example.name).toEqual([])
      const result = api.execute(batch)
      expect(result, example.name).toMatchObject({ ok: true, revision: 1 })
      expect(session.revision).toBe(1)
      expect(validateProjectDocument(session.document), example.name).toEqual([])

      expectations[example.name]({ session, api, document: session.document })

      // Every recipe is one undo step back to the blank disposable project.
      expect(session.undo(), example.name).toBe(true)
      expect(session.document.parts, example.name).toHaveLength(0)
      expect(session.document.groups, example.name).toHaveLength(0)
      expect(session.document.clips, example.name).toHaveLength(0)
      expect(session.canUndo, example.name).toBe(false)
    })
  }

  for (const recipe of formDevelopmentRecipes) {
    it(`${recipe.name}: renders front and three-quarter views read-only`, async () => {
      const example = registry.examples.find(
        (candidate) => candidate.name === recipe.name,
      )
      if (example === undefined) throw new Error(`missing recipe ${recipe.name}`)
      const session = new EditorSession(
        createProject({
          id: `project-render-${recipe.name}`,
          name: `Render ${recipe.name}`,
        }),
      )
      const renderer = new StubRenderer()
      const api = createLiveEditorApi({
        session,
        renderOptions: {
          rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
        },
      })
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: clone(example.commands),
      })
      expect(result.ok, recipe.name).toBe(true)
      expect(session.revision).toBe(1)
      const documentBeforeRender = session.document
      for (const view of [
        { name: 'front', yawDegrees: 0, tiltDegrees: -20 },
        { name: 'three-quarter', yawDegrees: 45, tiltDegrees: -35 },
      ]) {
        renderer.partIds.clear()
        const render = await api.renderScene({
          baseRevision: 1,
          width: 96,
          height: 96,
          yawDegrees: view.yawDegrees,
          tiltDegrees: view.tiltDegrees,
        })
        expect(
          render.ok,
          `${recipe.name} ${view.name}: ${render.ok ? '' : `${render.code}: ${render.message}`}`,
        ).toBe(true)
        if (!render.ok) continue
        expect(render.revision).toBe(1)
        expect(render.width).toBe(96)
        expect(render.height).toBe(96)
        expect(render.png.length).toBeGreaterThan(0)
        for (const partId of recipe.parts) {
          expect(
            renderer.partIds.has(partId),
            `${recipe.name} ${view.name} missing ${partId}`,
          ).toBe(true)
        }
      }
      expect(session.document).toBe(documentBeforeRender)
      expect(session.revision).toBe(1)
      expect(session.undo()).toBe(true)
      expect(session.document.parts).toHaveLength(0)
    })
  }
})
