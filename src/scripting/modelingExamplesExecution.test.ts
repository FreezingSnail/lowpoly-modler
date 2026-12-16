import { describe, expect, it } from 'vitest'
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
  'fit-brace-between-posts': ({ api, document }) => {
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
}

describe('published modeling examples execute on disposable projects', () => {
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
})
