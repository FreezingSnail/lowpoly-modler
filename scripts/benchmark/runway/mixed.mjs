import { createGroup, createPart, createProject } from '../../../src/editor/document.ts'
import {
  createBoxMesh, createCylinderMesh, createPyramidMesh, createSphereMesh, createWedgeMesh,
} from '../../../src/editor/primitives.ts'

// G1 (lowpoly-modler-ncvw.7): equal-scale mixed counterpart to the repeat-heavy
// runway control. Same totals (305 parts / 19,840 faces / 27 groups / same clip
// shape) but most parts are instance-ineligible on purpose: distinct geometries,
// UV-mapped texture pages, named multi-material faces, transparency, distinct
// singleton colours and mirrored (negative-determinant) transforms. A seeded
// subset (40 sphere8 + 9 box) stays eligible so both paths are exercised.
// Deterministic: mulberry32 PRNG from a fixed seed; no clock/Math.random.

export const MIXED_SEED = 0x9e3779b9

export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function quat(axis, degrees) {
  const half = (degrees * Math.PI) / 360
  const s = Math.sin(half)
  const n = Math.hypot(axis.x, axis.y, axis.z) || 1
  return { x: (axis.x / n) * s, y: (axis.y / n) * s, z: (axis.z / n) * s, w: Math.cos(half) }
}

export const MIXED_CATEGORIES = {
  texturedSphere16: 117,
  cylinder16MultiMaterial: 15,
  cylinder32DistinctColor: 20,
  boxEligible: 9,
  boxMirrored: 8,
  wedgeTextured: 10,
  pyramidTransparent: 10,
  sphere8Eligible: 40,
  sphere8DistinctColor: 53,
  sphere8Transparent: 23,
}
export const MIXED_PARTS = 305
export const MIXED_FACES = 19840
export const MIXED_TEXTURE_PAGES = 8
export const MIXED_TRANSPARENT_PARTS = 33 // pyramidTransparent + sphere8Transparent

const ELIGIBLE_COLOR = [196, 150, 60, 255]
const distinctColor = (i) => [
  (37 + i * 53) % 256,
  (91 + i * 97) % 256,
  (149 + i * 131) % 256,
  255,
]

export function mixedFixture({ camera = true } = {}) {
  const rand = mulberry32(MIXED_SEED)
  const groups = Array.from({ length: 27 }, (_, i) => createGroup({
    id: 'g' + i, name: 'Group ' + i,
    parentGroupId: i ? 'g' + Math.floor((i - 1) / 4) : null,
  }))

  // Category deck, shuffled deterministically so kinds interleave spatially.
  const deck = Object.entries(MIXED_CATEGORIES).flatMap(([kind, n]) => Array(n).fill(kind))
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[deck[i], deck[j]] = [deck[j], deck[i]]
  }

  const counters = { textured: 0, distinct: 0 }
  let slotCounter = 0
  const mapFaces = (mesh, page) => ({
    vertices: mesh.vertices,
    faces: mesh.faces.map((face) => {
      const cell = (slotCounter++) % 64
      const ox = (cell % 8) * 0.125
      const oy = Math.floor(cell / 8) * 0.125
      return {
        ...face,
        textureId: `g1-page-${page}`,
        slot: cell,
        uvs: face.vertexIds.map((_, k) => ({
          u: ox + 0.03 + 0.02 * k,
          v: oy + 0.03 + 0.015 * k,
        })),
      }
    }),
  })

  const parts = deck.map((kind, i) => {
    const id = 'm' + i
    let mesh
    let transform
    const mirrored = kind === 'boxMirrored'
    const scale = {
      x: (mirrored ? -1 : 1) * (0.7 + rand() * 0.7),
      y: 0.7 + rand() * 0.7,
      z: 0.7 + rand() * 0.7,
    }
    transform = {
      position: { x: 0, y: 0, z: 0 },
      rotation: quat({ x: rand() - 0.5, y: rand() - 0.5, z: rand() - 0.5 }, rand() * 90),
      scale,
      pivot: { x: 0, y: 0, z: 0 },
    }
    switch (kind) {
      case 'texturedSphere16': {
        const page = counters.textured++ % MIXED_TEXTURE_PAGES
        mesh = mapFaces(createSphereMesh({ idPrefix: id, segments: 16 }), page)
        break
      }
      case 'wedgeTextured':
        mesh = mapFaces(createWedgeMesh({ idPrefix: id }), counters.textured++ % MIXED_TEXTURE_PAGES)
        break
      case 'cylinder16MultiMaterial': {
        const source = createCylinderMesh({ idPrefix: id, segments: 16 })
        mesh = {
          vertices: source.vertices,
          faces: source.faces.map((face, f) => ({
            ...face, materialId: f % 2 ? 'g1-mat-b' : 'g1-mat-a',
          })),
        }
        break
      }
      case 'cylinder32DistinctColor':
        mesh = createCylinderMesh({ idPrefix: id, segments: 32, baseColor: distinctColor(counters.distinct++) })
        break
      case 'boxEligible':
        mesh = createBoxMesh({ idPrefix: id, baseColor: ELIGIBLE_COLOR })
        break
      case 'boxMirrored':
        mesh = createBoxMesh({ idPrefix: id, baseColor: distinctColor(100 + counters.distinct++) })
        break
      case 'pyramidTransparent':
        mesh = createPyramidMesh({ idPrefix: id, baseColor: [220, 180, 90, 140] })
        break
      case 'sphere8Eligible':
        mesh = createSphereMesh({ idPrefix: id, segments: 8, baseColor: ELIGIBLE_COLOR })
        break
      case 'sphere8DistinctColor':
        mesh = createSphereMesh({ idPrefix: id, segments: 8, baseColor: distinctColor(counters.distinct++) })
        break
      case 'sphere8Transparent':
        mesh = createSphereMesh({ idPrefix: id, segments: 8, baseColor: [90, 160, 220, 128] })
        break
      default:
        throw new Error('unknown mixed category ' + kind)
    }
    const part = createPart({
      id, name: 'Mixed ' + i + ' ' + kind, parentGroupId: 'g' + (1 + i % 26), mesh, transform,
    })
    part.position = {
      x: (i % 20) * 1.5 + (rand() - 0.5) * 0.4,
      y: Math.floor(i / 20) * 1.5 + (rand() - 0.5) * 0.4,
      z: (rand() - 0.5) * 0.4,
    }
    part.userDataCategory = kind
    return part
  })

  const firstTextured = parts.find((p) => p.mesh.faces.some((f) => f.textureId !== null))
  const textures = Array.from({ length: MIXED_TEXTURE_PAGES }, (_, page) => {
    const pixels = new Uint8Array(16 * 16 * 4)
    const pageRand = mulberry32(MIXED_SEED + page * 7919)
    for (let k = 0; k < pixels.length; k++) pixels[k] = Math.floor(pageRand() * 256)
    for (let k = 3; k < pixels.length; k += 4) pixels[k] = 255
    return { id: `g1-page-${page}`, ownerPartId: firstTextured.id, width: 16, height: 16, pixels }
  })
  const materials = [
    { id: 'g1-mat-a', name: 'G1 Material A', color: [200, 80, 60, 255] },
    { id: 'g1-mat-b', name: 'G1 Material B', color: [60, 120, 200, 255], unlit: true },
  ]

  // Same clip shape as the control (40 tracks / 2,326 keys / 1 camera key).
  const targets = [...groups.slice(1, 24), ...parts.slice(0, 17)]
  const counts = [[18, 97], [5, 33], [3, 97], [12, 9], [2, 8]]
    .flatMap(([count, size]) => Array(count).fill(size))
  const clip = {
    id: 'probe', name: 'Runway scale', endFrame: 96, loop: true,
    tracks: targets.map((target, i) => ({
      nodeId: target.id,
      keys: Array.from({ length: counts[i] }, (_, j) => {
        const frame = Math.round(96 * j / (counts[i] - 1))
        const shift = 0.05 * Math.sin((frame % 96) * Math.PI / 12 + i)
        return {
          frame,
          position: { ...target.position, y: target.position.y + shift },
          rotation: { w: Math.cos(shift), x: Math.sin(shift), y: 0, z: 0 },
        }
      }),
    })),
  }
  const position = { x: 14, y: 11, z: 40 }
  const cameras = camera ? [{
    id: 'front', name: 'Front', position, target: { ...position, z: 0 }, fovDegrees: 45,
  }] : []
  if (camera) {
    clip.cameraTracks = [{ cameraId: 'front', keys: [{
      frame: 0, eye: position, focus: 40, rotation: { x: 0, y: 0, z: 0, w: 1 }, fovDegrees: 45,
    }] }]
  }
  const doc = createProject({
    id: 'g1-mixed-bench', name: 'G1 mixed fixture', groups, parts, textures, materials, clips: [clip], cameras,
  })
  return doc
}

/** Deterministic authoring counts (independent of renderer state). */
export function mixedSummary(doc) {
  const faces = doc.parts.reduce((n, p) => n + p.mesh.faces.length, 0)
  const texturedFaces = doc.parts.reduce(
    (n, p) => n + p.mesh.faces.filter((f) => f.textureId !== null).length, 0)
  const transparentParts = doc.parts.filter((p) =>
    p.mesh.faces.some((f) => f.baseColor[3] < 255)).length
  const mirroredParts = doc.parts.filter((p) => {
    const s = p.scale ?? p.transform?.scale
    return s !== undefined && s.x * s.y * s.z < 0
  }).length
  const materialIds = new Set(doc.parts.flatMap((p) =>
    p.mesh.faces.map((f) => f.materialId ?? null).filter((v) => v !== null)))
  const byKind = {}
  for (const p of doc.parts) {
    const kind = p.userDataCategory ?? p.name.replace(/^Mixed \d+ /, '')
    byKind[kind] = (byKind[kind] ?? 0) + 1
  }
  return {
    parts: doc.parts.length, faces, texturedFaces, transparentParts, mirroredParts,
    distinctMaterialIds: materialIds.size, textures: doc.textures.length,
    groups: doc.groups.length,
    keys: doc.clips[0].tracks.flatMap((t) => t.keys).length,
    cameraKeys: doc.clips[0].cameraTracks[0].keys.length,
    byKind,
  }
}
