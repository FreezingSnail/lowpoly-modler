import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type GroupRecord,
  type MappedFace,
  type MaterialRecord,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Transform,
} from '../editor/document'
import {
  createBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
  createTubeMesh,
} from '../editor/primitives'
import { setFaceSmoothShading } from '../editor/faceShading'
import { fillFaceInSession } from '../paint/fillFace'
import { EditorSession } from '../editor/session'
import { appendImportedModel, importModelFiles } from '../import/modelImport'
import type { GltfImportFile } from '../import/gltfImport'
import {
  createNodeLocalMatrix,
  createPartWorldMatrix,
  derivePartGeometry,
  materialIndexStats,
  pickPart,
  type PoseOverrideMap,
} from './meshGeometry'
import { setNodeLocalTransform, setNodeLocalTransformEdit } from './partTransform'
import type { AnimationClip } from '../editor/animationTypes'
import type { TypedLightRecord } from '../editor/typedLights'
import {
  ContactAODepthNormalTarget,
  DocumentScene,
  SeededParticleDepthTarget,
  contactAOCameraParamsFromThree,
  TextureCache,
  coalesceFaceSpans,
  collectOutlineSegments,
  createPartObject,
  createSeededParticleMaterial,
  createSocketGuides,
  instanceGeometryBytesEqual,
  instanceGeometrySignature,
  isSupportedInstanceTransform,
  lightingPreviewStats,
  outlineStats,
  partRenderKey,
  partRenderKeyStats,
  renderBatchingStats,
  textureCacheStats,
  textureContentFingerprint,
  textureStorageKey,
  type PartObject,
} from './sceneObjects'
import {
  CONTACT_AO_CONTACT_READBACK_UNAVAILABLE,
  CONTACT_AO_DEPTH_UNAVAILABLE,
  CONTACT_AO_EMPTY_DEPTH,
  CONTACT_AO_SOURCE_UNAVAILABLE,
  DEFAULT_CONTACT_AO,
  computeContactAOField,
  contactAOScreenAOMirror,
  contactAOEncodeNormal,
  depth01FromMeters,
  resolveContactAO,
} from './contactAO'
import {
  SEEDED_PARTICLE_DEPTH_GLSL,
  SEEDED_PARTICLE_GLSL,
  seededParticleHalfResolution,
} from './seededParticles'
import {
  bayer4x4Threshold,
  resolveLightingRig,
  restGrainCellFromLocal,
  restTransformNormalMatrix,
  type DitheredLightingState,
} from './ditheredLighting'
import { isPointOccluded } from './shapeVisibility'
import { paintSampleFromHit } from './paintInteraction'

function boxPart(id = 'part-box'): PartRecord {
  return createPart({
    id,
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function planePart(id = 'part-plane'): PartRecord {
  return createPart({
    id,
    name: 'Plane',
    mesh: createPlaneMesh({ idPrefix: id }),
  })
}

function mappedPlanePart(id = 'part-plane'): PartRecord {
  const plane = planePart(id)
  const face = plane.mesh.faces[0]
  const mappedFace: MappedFace = {
    id: face.id,
    vertexIds: [...face.vertexIds],
    baseColor: face.baseColor,
    textureId: 'texture-test',
    slot: 0,
    uvs: face.vertexIds.map((_, index) => ({
      u: index / Math.max(1, face.vertexIds.length - 1),
      v: 0,
    })),
  }
  return {
    ...plane,
    mesh: { vertices: plane.mesh.vertices, faces: [mappedFace] },
  }
}

describe('prop socket guide labels', () => {
  it('omits socket text for prop descendants while retaining non-text guides and hit targets', () => {
    const propRoot = createGroup({ id: 'prop-root', name: 'Hand', extras: { modlerProp: 1 } })
    const propSocket = createGroup({
      id: 'prop-socket', name: 'Grip contact', parentGroupId: propRoot.id,
      extras: { socket: { version: 1, name: 'Grip contact', role: 'mount' } },
    })
    const guides = createSocketGuides(createProject({ groups: [propRoot, propSocket] }))
    const propHolder = guides.children.find((child) => child.userData.socketGroupId === propSocket.id)
    expect(propHolder?.children.some((child) => child instanceof THREE.Sprite)).toBe(false)
    expect(propHolder?.children.some((child) => child instanceof THREE.AxesHelper)).toBe(true)
    expect(propHolder?.children.some((child) => child.userData.socketGroupId === propSocket.id && child.name.endsWith('-hit'))).toBe(true)
  })
})

const COLOUR_A: Rgba = [200, 40, 30, 255]
const COLOUR_B: Rgba = [30, 90, 200, 255]

/** Box whose six faces are recoloured from the given 6-entry pattern. */
function colouredBoxPart(id: string, colours: readonly Rgba[]): PartRecord {
  const box = boxPart(id)
  return {
    ...box,
    mesh: {
      ...box.mesh,
      faces: box.mesh.faces.map((face, index) => ({
        ...face,
        baseColor: colours[index] ?? COLOUR_A,
      })),
    },
  }
}

/** Box with every face mapped to one texture, each face a UV seam of its own. */
function mappedBoxPart(
  id = 'part-mapped-box',
  textureId = 'texture-test',
): PartRecord {
  const box = boxPart(id)
  return {
    ...box,
    mesh: {
      ...box.mesh,
      faces: box.mesh.faces.map((face, faceIndex) => {
        const mapped: MappedFace = {
          id: face.id,
          vertexIds: [...face.vertexIds],
          baseColor: face.baseColor,
          textureId,
          slot: 0,
          // Alternating orientation per face: neighbouring faces meet at a
          // deliberately discontinuous UV seam.
          uvs: face.vertexIds.map((_, corner) => {
            const column = corner % 2
            const row = corner < 2 ? 0 : 1
            return faceIndex % 2 === 0
              ? { u: column / 2, v: row }
              : { u: 1 - column / 2, v: 1 - row }
          }),
        }
        return mapped
      }),
    },
  }
}

type DrawRun = { start: number; count: number; materialIndex: number }

function drawRuns(object: PartObject): DrawRun[] {
  return object.derived.geometry.groups.map((group) => ({
    start: group.start,
    count: group.count,
    materialIndex: group.materialIndex ?? -1,
  }))
}

/**
 * l5j.1 coverage contract: runs tile the whole non-indexed vertex buffer in
 * order, stay whole-triangle sized, use a real material index, and every
 * retained face span maps onto one run with its own resolved material.
 */
function expectRunCoverage(object: PartObject): void {
  const geometry = object.derived.geometry
  const groups = geometry.groups
  const index = geometry.index
  const vertices = geometry.getAttribute('position').count
  let cursor = 0
  for (const group of groups) {
    expect(group.start).toBe(cursor)
    expect(group.count % 3).toBe(0)
    expect(group.count).toBeGreaterThan(0)
    expect(group.materialIndex).toBeGreaterThanOrEqual(0)
    expect(group.materialIndex).toBeLessThan(object.materials.length)
    cursor += group.count
  }
  expect(cursor).toBe(index === null ? vertices : index.count)
  const indexByKey = new Map(
    object.derived.materials.map((info, index) => [info.key, index] as const),
  )
  if (index === null) {
    expect(object.derived.renderIndex).toBeNull()
    for (const span of object.derived.faceSpans) {
      const startVertex = span.start * 3
      const group = groups.find(
        (candidate) =>
          startVertex >= candidate.start &&
          startVertex < candidate.start + candidate.count,
      )
      expect(group, span.faceId).toBeDefined()
      expect(group!.materialIndex).toBe(indexByKey.get(span.materialKey))
      expect(startVertex + span.count * 3).toBeLessThanOrEqual(
        group!.start + group!.count,
      )
    }
    return
  }
  const renderIndex = object.derived.renderIndex
  expect(renderIndex, 'indexed geometry carries its inverse map').not.toBeNull()
  expect(index.count).toBe(vertices)
  expect(renderIndex!.renderToCanonical).toHaveLength(
    object.derived.triangles.length,
  )
  const canonicalToRendered = new Uint32Array(
    renderIndex!.renderToCanonical.length,
  )
  for (
    let rendered = 0;
    rendered < renderIndex!.renderToCanonical.length;
    rendered += 1
  ) {
    const canonical = renderIndex!.renderToCanonical[rendered]!
    canonicalToRendered[canonical] = rendered
    expect(index.getX(rendered * 3)).toBe(canonical * 3)
    expect(index.getX(rendered * 3 + 1)).toBe(canonical * 3 + 1)
    expect(index.getX(rendered * 3 + 2)).toBe(canonical * 3 + 2)
  }
  for (const span of object.derived.faceSpans) {
    const expectedMaterial = indexByKey.get(span.materialKey)
    for (
      let triangle = span.start;
      triangle < span.start + span.count;
      triangle += 1
    ) {
      const rendered = canonicalToRendered[triangle]!
      const element = rendered * 3
      const group = groups.find(
        (candidate) =>
          element >= candidate.start &&
          element < candidate.start + candidate.count,
      )
      expect(group, span.faceId).toBeDefined()
      expect(group!.materialIndex).toBe(expectedMaterial)
    }
  }
}

/** Raycast every derived triangle from outside along its own normal. */
function pickEveryTriangle(object: PartObject): string[] {
  object.object.updateMatrixWorld(true)
  const raycaster = new THREE.Raycaster()
  return object.derived.triangles.map((triangle) => {
    const [a, b, c] = triangle.positions
    const centroid = new THREE.Vector3(
      (a.x + b.x + c.x) / 3,
      (a.y + b.y + c.y) / 3,
      (a.z + b.z + c.z) / 3,
    )
    const normal = new THREE.Vector3(
      triangle.geometricNormal.x,
      triangle.geometricNormal.y,
      triangle.geometricNormal.z,
    )
    raycaster.set(centroid.clone().addScaledVector(normal, 4), normal.negate())
    const hit = pickPart(raycaster, object.object, object.derived)
    return hit === null ? '' : hit.faceId
  })
}

/** Face/triangle identity snapshot for paint-history parity checks. */
function pickingSignature(object: PartObject) {
  return {
    spans: object.derived.faceSpans.map((span) => ({
      faceId: span.faceId,
      start: span.start,
      count: span.count,
      materialKey: span.materialKey,
    })),
    triangles: object.derived.triangles.map((triangle) => ({
      faceId: triangle.faceId,
      triangleIndex: triangle.triangleIndex,
      faceTriangleIndex: triangle.faceTriangleIndex,
      imageUvs: triangle.imageUvs,
    })),
    uv: Array.from(object.derived.geometry.getAttribute('uv').array),
    runs: drawRuns(object),
  }
}

function textureRecord(): TextureRecord {
  // Two rows: red then green. Document order is top-row-first.
  return {
    id: 'texture-test',
    ownerPartId: 'part-box',
    width: 1,
    height: 2,
    pixels: Uint8Array.of(
      255,
      0,
      0,
      255,
      0,
      255,
      0,
      255,
    ),
  }
}

describe('createPartObject', () => {
  it('coalesces a solid box into one draw run while every face stays pickable', () => {
    const part = boxPart()
    const document = createProject({ parts: [part] })
    const object = createPartObject(part, { document })

    expect(object.object.matrixAutoUpdate).toBe(false)
    expect(object.transformKey).toBe(
      createPartWorldMatrix(part, document).elements.join(','),
    )
    // Six same-material faces, twelve triangles: one contiguous GPU run.
    expect(drawRuns(object)).toEqual([
      { start: 0, count: 36, materialIndex: 0 },
    ])
    expect(object.derived.triangles).toHaveLength(12)
    expectRunCoverage(object)
    expect(object.object.userData.partId).toBe('part-box')

    // Six distinct faces stay pickable in original triangle order.
    const hitFaceIds = pickEveryTriangle(object)
    expect(new Set(hitFaceIds).size).toBe(6)
    expect(hitFaceIds).toEqual(
      object.derived.triangles.map((triangle) => triangle.faceId),
    )
  })

  it('groups eligible opaque A/B/A triangles into two material runs with identical canonical hits', () => {
    const part = colouredBoxPart('part-aba', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const object = createPartObject(part)

    expect(object.derived.renderFallback).toBeNull()
    expect(object.derived.renderIndex).not.toBeNull()
    expect(object.derived.renderIndex!.index).toBeInstanceOf(Uint16Array)
    expect(object.derived.renderIndex!.usesUint32).toBe(false)
    expect(object.derived.geometry.index).not.toBeNull()
    expect(drawRuns(object)).toEqual([
      { start: 0, count: 30, materialIndex: 0 },
      { start: 30, count: 6, materialIndex: 1 },
    ])
    expect(object.derived.faceSpans).toHaveLength(6)
    expectRunCoverage(object)

    // Canonical hit identity (part/face/triangle/UV/point) is unchanged
    // versus the canonical non-indexed derivation for every triangle.
    const canonical = derivePartGeometry(part)
    const canonicalObject = new THREE.Mesh(canonical.geometry)
    canonicalObject.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster()
    for (const triangle of canonical.triangles) {
      const [a, b, c] = triangle.positions
      const centroid = new THREE.Vector3(
        (a.x + b.x + c.x) / 3,
        (a.y + b.y + c.y) / 3,
        (a.z + b.z + c.z) / 3,
      )
      const normal = new THREE.Vector3(
        triangle.geometricNormal.x,
        triangle.geometricNormal.y,
        triangle.geometricNormal.z,
      )
      raycaster.set(centroid.clone().addScaledVector(normal, 4), normal.negate())
      const expected = pickPart(raycaster, canonicalObject, canonical)
      const grouped = pickPart(raycaster, object.object, object.derived)
      expect(grouped).not.toBeNull()
      expect(expected).not.toBeNull()
      expect(grouped!.partId).toBe(expected!.partId)
      expect(grouped!.faceId).toBe(expected!.faceId)
      expect(grouped!.triangleIndex).toBe(expected!.triangleIndex)
      expect(grouped!.faceTriangleIndex).toBe(expected!.faceTriangleIndex)
      expect(grouped!.uv).toEqual(expected!.uv)
      expect(grouped!.point.x).toBeCloseTo(expected!.point.x, 6)
      expect(grouped!.point.y).toBeCloseTo(expected!.point.y, 6)
      expect(grouped!.point.z).toBeCloseTo(expected!.point.z, 6)
    }
    canonical.geometry.dispose()
  })

  it('keeps canonical order for blended A/B/A fallback runs', () => {
    const box = colouredBoxPart('part-aba-blend', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const part: PartRecord = {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, alphaMode: 'BLEND' as const } : face,
        ),
      },
    }
    const object = createPartObject(part)
    expect(object.derived.renderIndex).toBeNull()
    expect(object.derived.geometry.index).toBeNull()
    expect(object.derived.renderFallback).toBe('transparent')
    expect(drawRuns(object)).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 12, count: 24, materialIndex: 2 },
    ])
    expectRunCoverage(object)
  })

  it('keeps canonical order for cutout and unsupported-shader fallbacks', () => {
    const maskBox = colouredBoxPart('part-aba-mask', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const maskPart: PartRecord = {
      ...maskBox,
      mesh: {
        ...maskBox.mesh,
        faces: maskBox.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, alphaMode: 'MASK' as const } : face,
        ),
      },
    }
    const maskObject = createPartObject(maskPart)
    expect(maskObject.derived.renderIndex).toBeNull()
    expect(maskObject.derived.geometry.index).toBeNull()
    expect(maskObject.derived.renderFallback).toBe('cutout')
    expect(drawRuns(maskObject)).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 12, count: 24, materialIndex: 2 },
    ])

    const unlitBox = colouredBoxPart('part-aba-unlit', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const unlitPart: PartRecord = {
      ...unlitBox,
      mesh: {
        ...unlitBox.mesh,
        faces: unlitBox.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, unlit: true } : face,
        ),
      },
    }
    const unlitObject = createPartObject(unlitPart)
    expect(unlitObject.derived.renderIndex).toBeNull()
    expect(unlitObject.derived.geometry.index).toBeNull()
    expect(unlitObject.derived.renderFallback).toBe('unsupported-material')
    expect(drawRuns(unlitObject)).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 12, count: 24, materialIndex: 2 },
    ])
  })

  it('keeps canonical order for coplanar equal-depth ties', () => {
    const plane = createPlaneMesh({ idPrefix: 'part-tie' })
    const face = plane.faces[0]!
    const part = createPart({
      id: 'part-tie',
      name: 'Tie',
      mesh: {
        vertices: plane.vertices,
        faces: [
          { ...face, id: 'part-tie-face-a', baseColor: COLOUR_A },
          { ...face, id: 'part-tie-face-b', baseColor: COLOUR_B },
        ],
      },
    })
    const object = createPartObject(part)
    expect(object.derived.renderIndex).toBeNull()
    expect(object.derived.geometry.index).toBeNull()
    expect(object.derived.renderFallback).toBe('coplanar-tie')
    expect(drawRuns(object)).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
    ])
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, -1, 0),
    )
    const hit = pickPart(raycaster, object.object, object.derived)
    expect(hit?.faceId).toBe('part-tie-face-a')
    expect(hit?.triangleIndex).toBe(0)
  })

  it('merges adjacent A/A/B faces and flushes only at material changes', () => {
    const part = colouredBoxPart('part-aab', [
      COLOUR_A,
      COLOUR_A,
      COLOUR_B,
      COLOUR_B,
      COLOUR_B,
      COLOUR_B,
    ])
    const object = createPartObject(part)

    expect(object.derived.renderIndex).not.toBeNull()
    expect(drawRuns(object)).toEqual([
      { start: 0, count: 12, materialIndex: 0 },
      { start: 12, count: 24, materialIndex: 1 },
    ])
    expectRunCoverage(object)
  })

  it('groups eligible textured faces across UV seams and preserves image UV hits', () => {
    const base = mappedBoxPart('part-mapped-aba', 'texture-a')
    const part: PartRecord = {
      ...base,
      mesh: {
        ...base.mesh,
        faces: base.mesh.faces.map((face, index) => {
          const mapped = face as MappedFace
          return {
            ...mapped,
            textureId: index === 1 || index === 2 ? 'texture-b' : 'texture-a',
          }
        }),
      },
    }
    const object = createPartObject(part)
    const canonical = derivePartGeometry(part)
    expect(object.derived.renderIndex).not.toBeNull()
    expect(object.derived.renderFallback).toBeNull()
    expect(drawRuns(object)).toHaveLength(2)
    expectRunCoverage(object)
    expect(
      Array.from(object.derived.geometry.getAttribute('uv').array),
    ).toEqual(Array.from(canonical.geometry.getAttribute('uv').array))
    expect(
      object.derived.triangles.map((triangle) => triangle.imageUvs),
    ).toEqual(canonical.triangles.map((triangle) => triangle.imageUvs))

    const canonicalObject = new THREE.Mesh(canonical.geometry)
    canonicalObject.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster()
    for (const triangle of canonical.triangles) {
      const [a, b, c] = triangle.positions
      const centroid = new THREE.Vector3(
        (a.x + b.x + c.x) / 3,
        (a.y + b.y + c.y) / 3,
        (a.z + b.z + c.z) / 3,
      )
      const normal = new THREE.Vector3(
        triangle.geometricNormal.x,
        triangle.geometricNormal.y,
        triangle.geometricNormal.z,
      )
      raycaster.set(centroid.clone().addScaledVector(normal, 4), normal.negate())
      const expected = pickPart(raycaster, canonicalObject, canonical)
      const grouped = pickPart(raycaster, object.object, object.derived)
      expect(grouped).not.toBeNull()
      expect(expected).not.toBeNull()
      expect(grouped!.faceId).toBe(expected!.faceId)
      expect(grouped!.triangleIndex).toBe(expected!.triangleIndex)
      expect(grouped!.uv).toEqual(expected!.uv)
    }
    canonical.geometry.dispose()
  })

  it('flushes runs at span gaps and unresolved material keys', () => {
    const spans = [
      { start: 0, count: 2, materialKey: 'A' },
      { start: 2, count: 1, materialKey: 'A' },
      // Gap at triangle 3: contiguous vertex ranges break.
      { start: 4, count: 2, materialKey: 'A' },
      { start: 6, count: 1, materialKey: 'missing' },
      { start: 7, count: 1, materialKey: 'B' },
    ]
    const runs = coalesceFaceSpans(
      spans,
      new Map([
        ['A', 0],
        ['B', 1],
      ]),
    )

    expect(runs).toEqual([
      { startVertex: 0, vertexCount: 9, materialIndex: 0 },
      { startVertex: 12, vertexCount: 6, materialIndex: 0 },
      { startVertex: 21, vertexCount: 3, materialIndex: 1 },
    ])
    expect(runs.reduce((sum, run) => sum + run.vertexCount, 0)).toBe(18)
  })

  it('merges textured faces across UV seams without touching UVs', () => {
    const part = mappedBoxPart()
    const object = createPartObject(part)

    expect(drawRuns(object)).toEqual([
      { start: 0, count: 36, materialIndex: 0 },
    ])
    expectRunCoverage(object)

    // UV payload is per corner and unchanged by the grouping.
    const derived = derivePartGeometry(part)
    expect(Array.from(object.derived.geometry.getAttribute('uv').array)).toEqual(
      Array.from(derived.geometry.getAttribute('uv').array),
    )
    const seamCount = new Set(
      object.derived.triangles.flatMap((triangle) =>
        (triangle.imageUvs ?? []).map((uv) => `${uv.u},${uv.v}`),
      ),
    ).size
    expect(seamCount).toBe(6)
    // Adjacent faces still meet at a discontinuous UV seam.
    const firstFaceUvs = object.derived.triangles[0]!.imageUvs
    const secondFaceUvs = object.derived.triangles[2]!.imageUvs
    expect(firstFaceUvs).not.toEqual(secondFaceUvs)
  })

  it('splits transparency and sidedness into separate adjacent runs', () => {
    const box = boxPart('part-mixed-alpha')
    const faces = box.mesh.faces.map((face, index) =>
      index === 0
        ? { ...face, alphaMode: 'BLEND' as const }
        : index === 1
          ? { ...face, twoSided: true as const }
          : face,
    )
    const part: PartRecord = { ...box, mesh: { ...box.mesh, faces } }
    const object = createPartObject(part)

    expect(drawRuns(object)).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 12, count: 24, materialIndex: 2 },
    ])
    expect(object.materials[0]!.transparent).toBe(true)
    expect(object.materials[1]!.side).toBe(THREE.DoubleSide)
    expect(object.materials[2]!.side).toBe(THREE.FrontSide)
    expectRunCoverage(object)
  })

  it('keeps smooth normals and run layout unchanged when shading is toggled', () => {
    const makeCylinder = (smoothShading: boolean): PartRecord =>
      createPart({
        id: 'part-smooth',
        name: 'Cylinder',
        mesh: createCylinderMesh({ idPrefix: 'part-smooth', smoothShading }),
      })
    const flatObject = createPartObject(makeCylinder(false))
    const smoothObject = createPartObject(makeCylinder(true))

    expect(smoothObject.derived.faceSpans.some((span) => span.smoothShading)).toBe(
      true,
    )
    // Same material everywhere: one run before and after the shading toggle.
    expect(drawRuns(smoothObject)).toEqual(drawRuns(flatObject))
    expect(drawRuns(smoothObject)).toHaveLength(1)
    expect(smoothObject.derived.triangles.length).toBeGreaterThan(6)
    expect(
      Array.from(smoothObject.derived.geometry.getAttribute('normal').array),
    ).not.toEqual(
      Array.from(flatObject.derived.geometry.getAttribute('normal').array),
    )
    expectRunCoverage(smoothObject)
  })

  it('preserves face IDs, UVs and runs across paint, undo and redo', () => {
    const part = mappedBoxPart('part-parity', 'texture-page')
    const page = new Uint8Array(32 * 32 * 4)
    for (let offset = 0; offset < page.length; offset += 4) {
      page[offset] = 10
      page[offset + 1] = 20
      page[offset + 2] = 30
      page[offset + 3] = 255
    }
    const session = new EditorSession(
      createProject({
        parts: [part],
        textures: [
          {
            id: 'texture-page',
            ownerPartId: part.id,
            width: 32,
            height: 32,
            pixels: page,
          },
        ],
      }),
    )
    const scene = new DocumentScene()
    scene.sync(session.document)
    const before = pickingSignature(scene.getPartObject(part.id)!)

    expect(fillFaceInSession(session, part.mesh.faces[0]!.id, [255, 0, 0, 255])).toBe(true)
    scene.sync(session.document)
    const painted = pickingSignature(scene.getPartObject(part.id)!)
    expect(painted).toEqual(before)

    expect(session.undo()).toBe(true)
    scene.sync(session.document)
    expect(pickingSignature(scene.getPartObject(part.id)!)).toEqual(before)

    expect(session.redo()).toBe(true)
    scene.sync(session.document)
    expect(pickingSignature(scene.getPartObject(part.id)!)).toEqual(before)

    scene.dispose()
  })

  it('renders a single-face plane from both sides while solids remain front-sided', () => {
    const plane = createPartObject(planePart())
    const box = createPartObject(boxPart())

    expect(plane.materials[0].side).toBe(THREE.DoubleSide)
    expect(box.materials[0].side).toBe(THREE.FrontSide)
  })

  it('disposes geometry and materials once when released', () => {
    const object = createPartObject(boxPart())
    const geometryDispose = vi.spyOn(object.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(object.materials[0], 'dispose')

    object.dispose()
    object.dispose()

    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
  })

  it('disposes derived render index and inverse buffers with the mesh', () => {
    const part = colouredBoxPart('part-aba-dispose', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const object = createPartObject(part)
    const geometry = object.derived.geometry
    expect(geometry.index).not.toBeNull()
    expect(object.derived.renderIndex).not.toBeNull()
    const geometryDispose = vi.spyOn(geometry, 'dispose')
    const materialDispose = vi.spyOn(object.materials[0], 'dispose')

    object.dispose()
    object.dispose()

    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
    expect(geometry.index).toBeNull()
    expect(object.derived.renderIndex).toBeNull()
  })

  it('builds a Uint32 render index above 65535 vertex indices', () => {
    const quadsPerMaterial = 5462
    const columns = 100
    const vertices: MeshVertex[] = []
    const faces: Mesh['faces'] = []
    for (let material = 0; material < 2; material += 1) {
      for (let quad = 0; quad < quadsPerMaterial; quad += 1) {
        const column = quad % columns
        const row = Math.floor(quad / columns)
        const x = column * 2
        const y = row * 2
        const z = material
        const prefix = `part-big-${material}-${quad}`
        const ids = [0, 1, 2, 3].map((corner) => `${prefix}-v${corner}`)
        const positions = [
          { x, y, z },
          { x: x + 1, y, z },
          { x: x + 1, y: y + 1, z },
          { x, y: y + 1, z },
        ]
        positions.forEach((position, corner) => {
          vertices.push({
            id: ids[corner]!,
            position,
          })
        })
        faces.push({
          id: `${prefix}-face`,
          vertexIds: ids,
          baseColor: material === 0 ? COLOUR_A : COLOUR_B,
          textureId: null,
          slot: null,
          uvs: null,
        })
      }
    }
    const part = createPart({
      id: 'part-big',
      name: 'Big',
      mesh: { vertices, faces },
    })
    const object = createPartObject(part)
    try {
      expect(object.derived.triangles).toHaveLength(quadsPerMaterial * 4)
      expect(object.derived.renderIndex).not.toBeNull()
      expect(object.derived.renderIndex!.usesUint32).toBe(true)
      expect(object.derived.renderIndex!.index).toBeInstanceOf(Uint32Array)
      expect(object.derived.geometry.index).not.toBeNull()
      expect(object.derived.geometry.index!.array).toBeInstanceOf(Uint32Array)
      expect(object.derived.geometry.index!.count).toBe(
        quadsPerMaterial * 4 * 3,
      )
      expect(drawRuns(object)).toEqual([
        { start: 0, count: quadsPerMaterial * 6, materialIndex: 0 },
        {
          start: quadsPerMaterial * 6,
          count: quadsPerMaterial * 6,
          materialIndex: 1,
        },
      ])
      expectRunCoverage(object)

      const canonical = derivePartGeometry(part)
      const canonicalObject = new THREE.Mesh(canonical.geometry)
      canonicalObject.updateMatrixWorld(true)
      const raycaster = new THREE.Raycaster(
        new THREE.Vector3(0.5, 0.5, 5),
        new THREE.Vector3(0, 0, -1),
      )
      const expected = pickPart(raycaster, canonicalObject, canonical)
      const grouped = pickPart(raycaster, object.object, object.derived)
      expect(grouped).not.toBeNull()
      expect(expected).not.toBeNull()
      expect(grouped!.faceId).toBe(expected!.faceId)
      expect(grouped!.triangleIndex).toBe(expected!.triangleIndex)
      expect(grouped!.faceId).toContain('part-big-1-0-face')
      canonical.geometry.dispose()
    } finally {
      object.dispose()
    }
  })

  it('recreates and disposes grouped render indices across edit, undo and redo', () => {
    const part = colouredBoxPart('part-history', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const session = new EditorSession(createProject({ parts: [part] }))
    const scene = new DocumentScene()
    scene.sync(session.document)
    const first = scene.getPartObject(part.id)!
    expect(first.derived.renderIndex).not.toBeNull()
    const firstGeometry = first.derived.geometry
    const firstDispose = vi.spyOn(firstGeometry, 'dispose')
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, -1, 0),
    )
    first.object.updateMatrixWorld(true)
    const beforeHit = pickPart(raycaster, first.object, first.derived)

    const recoloured: Rgba = [40, 180, 70, 255]
    const edited = createProject({
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            faces: part.mesh.faces.map((face, index) =>
              index === 0 ? { ...face, baseColor: recoloured } : face,
            ),
          },
        },
      ],
    })
    expect(session.apply(() => edited)).toBe(true)
    scene.sync(session.document)
    expect(firstDispose).toHaveBeenCalledTimes(1)
    expect(firstGeometry.index).toBeNull()
    expect(first.derived.renderIndex).toBeNull()
    const second = scene.getPartObject(part.id)!
    expect(second).not.toBe(first)
    expect(second.derived.renderIndex).not.toBeNull()
    expect(second.derived.geometry.index).not.toBeNull()
    const secondDispose = vi.spyOn(second.derived.geometry, 'dispose')

    expect(session.undo()).toBe(true)
    scene.sync(session.document)
    expect(secondDispose).toHaveBeenCalledTimes(1)
    expect(second.derived.renderIndex).toBeNull()
    const undone = scene.getPartObject(part.id)!
    expect(undone.derived.renderIndex).not.toBeNull()
    undone.object.updateMatrixWorld(true)
    const afterUndoHit = pickPart(raycaster, undone.object, undone.derived)
    expect(afterUndoHit?.faceId).toBe(beforeHit?.faceId)
    expect(afterUndoHit?.triangleIndex).toBe(beforeHit?.triangleIndex)
    expect(afterUndoHit?.uv).toEqual(beforeHit?.uv)

    expect(session.redo()).toBe(true)
    scene.sync(session.document)
    const redone = scene.getPartObject(part.id)!
    expect(redone.derived.renderIndex).not.toBeNull()
    expect(redone.derived.geometry.index).not.toBeNull()
    scene.dispose()
  })

  it('reports eligible/fallback counts and root children vs material groups', () => {
    const eligible = colouredBoxPart('part-eligible', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const blendBase = colouredBoxPart('part-fallback', [
      COLOUR_A,
      COLOUR_B,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
      COLOUR_A,
    ])
    const fallback: PartRecord = {
      ...blendBase,
      mesh: {
        ...blendBase.mesh,
        faces: blendBase.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, alphaMode: 'BLEND' as const } : face,
        ),
      },
    }
    const single = boxPart('part-single')
    const scene = new DocumentScene({ instanceBatching: false })
    const statsBefore = {
      groupedParts: renderBatchingStats.groupedParts,
      identityParts: renderBatchingStats.identityParts,
      fallbackParts: renderBatchingStats.fallbackParts,
      transparent: renderBatchingStats.fallbackReasons.transparent,
    }
    scene.sync(createProject({ parts: [eligible, fallback, single] }))
    const report = scene.renderBatchingReport()
    expect(report.rootChildren).toBe(3)
    expect(report.rootGroups).toBe(2 + 3 + 1)
    expect(report.submissions).toBe(6)
    expect(report.groupedParts).toBe(1)
    expect(report.fallbackParts).toBe(1)
    expect(report.identityParts).toBe(1)
    expect(report.fallbackReasons.transparent).toBe(1)
    expect(report.canonicalTriangles).toBe(36)
    expect(report.groupedTriangles).toBe(12)
    expect(
      renderBatchingStats.groupedParts - statsBefore.groupedParts,
    ).toBe(1)
    expect(
      renderBatchingStats.identityParts - statsBefore.identityParts,
    ).toBe(1)
    expect(
      renderBatchingStats.fallbackParts - statsBefore.fallbackParts,
    ).toBe(1)
    expect(
      renderBatchingStats.fallbackReasons.transparent -
        statsBefore.transparent,
    ).toBe(1)
    scene.dispose()
  })
})

describe('TextureCache', () => {
  it('flips rows so lower-left UVs sample the document top row', () => {
    const cache = new TextureCache()
    cache.sync([textureRecord()])
    const texture = cache.get('texture-test')

    expect(texture).not.toBeNull()
    const data = texture!.image.data as Uint8Array
    // GL row 0 is document bottom (green); GL row 1 is document top (red).
    expect([...data.slice(0, 4)]).toEqual([0, 255, 0, 255])
    expect([...data.slice(4, 8)]).toEqual([255, 0, 0, 255])

    cache.dispose()
  })

  it('updates same-size pixels in place without replacing the GPU texture', () => {
    const cache = new TextureCache()
    const first = textureRecord()
    cache.sync([first])
    const firstTexture = cache.get('texture-test')!
    const dispose = vi.spyOn(firstTexture, 'dispose')

    const second: TextureRecord = {
      ...first,
      pixels: Uint8Array.of(
        1,
        2,
        3,
        255,
        4,
        5,
        6,
        255,
      ),
    }
    expect(cache.sync([second])).toBe(false)
    expect(dispose).not.toHaveBeenCalled()
    expect(cache.get('texture-test')).toBe(firstTexture)

    const data = firstTexture.image.data as Uint8Array
    // GL row 0 is document bottom, row 1 is document top after the row flip.
    expect([...data.slice(0, 4)]).toEqual([4, 5, 6, 255])
    expect([...data.slice(4, 8)]).toEqual([1, 2, 3, 255])

    cache.dispose()
  })

  it('replaces and disposes a texture when its dimensions change', () => {
    const cache = new TextureCache()
    const first = textureRecord()
    cache.sync([first])
    const firstTexture = cache.get('texture-test')!
    const dispose = vi.spyOn(firstTexture, 'dispose')

    const second: TextureRecord = {
      ...first,
      width: 2,
      height: 1,
      pixels: Uint8Array.of(9, 8, 7, 255, 6, 5, 4, 255),
    }
    expect(cache.sync([second])).toBe(true)
    expect(dispose).toHaveBeenCalled()
    expect(cache.get('texture-test')).not.toBe(firstTexture)

    cache.dispose()
  })
})

describe('TextureCache shared storage (l5j.3)', () => {
  function pageTexture(
    id: string,
    options: {
      width?: number
      height?: number
      seed?: number
      ownerPartId?: string
    } = {},
  ): TextureRecord {
    const {
      width = 2,
      height = 2,
      seed = 1,
      ownerPartId = 'part-a',
    } = options
    const pixels = new Uint8Array(width * height * 4)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = index % 4 === 3 ? 255 : (seed * 41 + index * 17) % 256
    }
    return { id, ownerPartId, width, height, pixels }
  }

  /** Document rows flipped for upload, matching the cache convention. */
  function flipped(record: TextureRecord): number[] {
    const rowBytes = record.width * 4
    const out: number[] = []
    for (let row = record.height - 1; row >= 0; row -= 1) {
      out.push(
        ...record.pixels.subarray(row * rowBytes, (row + 1) * rowBytes),
      )
    }
    return out
  }

  const dataOf = (texture: THREE.DataTexture): number[] => [
    ...(texture.image.data as Uint8Array),
  ]

  it('binds identical pages to one shared GPU texture and counts allocations', () => {
    const cache = new TextureCache()
    const statsBefore = { ...textureCacheStats }
    const a = pageTexture('page-a')
    const b = pageTexture('page-b', { ownerPartId: 'part-b' })
    try {
      expect(cache.sync([a, b])).toBe(true)
      expect(cache.get('page-a')).not.toBeNull()
      // Same dimensions, sampling state and pixels: one allocation.
      expect(cache.get('page-a')).toBe(cache.get('page-b'))
      expect(dataOf(cache.get('page-a')!)).toEqual(flipped(a))
      expect(textureCacheStats.created - statsBefore.created).toBe(1)
      expect(new Set(cache.changedTextureIds())).toEqual(
        new Set(['page-a', 'page-b']),
      )
      // Estimated per-id bytes stay separate from the actual allocation.
      expect(cache.allocations()).toEqual({
        logicalIds: 2,
        distinctTextures: 1,
        sharedIds: 2,
        logicalBytes: 2 * a.width * a.height * 4,
        allocatedBytes: a.width * a.height * 4,
      })
    } finally {
      cache.dispose()
    }
  })

  it('keeps unequal dimensions and sampling settings in separate storage', () => {
    const cache = new TextureCache()
    // Equal byte counts, different dimensions: never share.
    const square = pageTexture('square', { width: 2, height: 2 })
    const wide = pageTexture('wide', { width: 4, height: 1 })
    try {
      cache.sync([square, wide])
      expect(cache.get('square')).not.toBe(cache.get('wide'))
      expect(dataOf(cache.get('square')!)).toEqual(flipped(square))
      expect(dataOf(cache.get('wide')!)).toEqual(flipped(wide))
      expect(cache.allocations().distinctTextures).toBe(2)

      // The sharing key carries the sampler identity, so a different
      // sampling state can never reuse the document storage entry.
      const fingerprint = textureContentFingerprint(square)
      expect(textureContentFingerprint({ ...square })).toBe(fingerprint)
      expect(textureContentFingerprint(wide)).not.toBe(fingerprint)
      const documentKey = textureStorageKey(square, fingerprint)
      expect(textureStorageKey(square, fingerprint, 'rgba8:linear')).not.toBe(
        documentKey,
      )
      expect(textureStorageKey(square, fingerprint)).toBe(documentKey)
    } finally {
      cache.dispose()
    }
  })

  it('never merges unequal payloads that collide on the fingerprint', () => {
    // Forced collision: every page fingerprints identically, so only the
    // byte comparison inside the bucket decides sharing.
    const cache = new TextureCache({ fingerprint: () => 'forced-collision' })
    const a = pageTexture('page-a', { seed: 1 })
    const b = pageTexture('page-b', { seed: 2, ownerPartId: 'part-b' })
    const twin = pageTexture('page-c', { seed: 1, ownerPartId: 'part-c' })
    try {
      cache.sync([a, b, twin])
      expect(cache.get('page-a')).not.toBe(cache.get('page-b'))
      expect(cache.get('page-a')).toBe(cache.get('page-c'))
      expect(dataOf(cache.get('page-a')!)).toEqual(flipped(a))
      expect(dataOf(cache.get('page-b')!)).toEqual(flipped(b))
      expect(cache.allocations().distinctTextures).toBe(2)
    } finally {
      cache.dispose()
    }
  })

  it('detaches an edited shared copy without bleeding into its sibling', () => {
    const cache = new TextureCache()
    const a = pageTexture('page-a')
    const b = pageTexture('page-b', { ownerPartId: 'part-b' })
    try {
      cache.sync([a, b])
      cache.clearChangedTextureIds()
      const shared = cache.get('page-a')!
      const dispose = vi.spyOn(shared, 'dispose')
      const statsBefore = { ...textureCacheStats }

      const painted: TextureRecord = {
        ...a,
        pixels: pageTexture('page-a', { seed: 9 }).pixels,
      }
      expect(cache.sync([painted, b])).toBe(true)

      // The edited id owns a fresh allocation; the sibling keeps the old
      // storage and its pixels (copy-on-write, no cross-copy bleed).
      const detached = cache.get('page-a')!
      expect(detached).not.toBe(shared)
      expect(dataOf(detached)).toEqual(flipped(painted))
      expect(cache.get('page-b')).toBe(shared)
      expect(dataOf(shared)).toEqual(flipped(b))
      expect(dispose).not.toHaveBeenCalled()
      expect(new Set(cache.changedTextureIds())).toEqual(new Set(['page-a']))
      expect(
        textureCacheStats.inPlaceUpdates - statsBefore.inPlaceUpdates,
      ).toBe(0)
      expect(cache.allocations().distinctTextures).toBe(2)

      // Undo (original record object): re-dedupes onto the sibling's
      // surviving storage and reports the rebind.
      cache.clearChangedTextureIds()
      expect(cache.sync([a, b])).toBe(true)
      expect(cache.get('page-a')).toBe(shared)
      expect(cache.get('page-b')).toBe(shared)
      expect(new Set(cache.changedTextureIds())).toEqual(new Set(['page-a']))
      expect(cache.allocations().distinctTextures).toBe(1)
    } finally {
      cache.dispose()
    }
  })

  it('updates a unique same-size page in place with a stable binding', () => {
    const cache = new TextureCache()
    const page = pageTexture('unique')
    try {
      cache.sync([page])
      cache.clearChangedTextureIds()
      const texture = cache.get('unique')!
      const dispose = vi.spyOn(texture, 'dispose')
      const statsBefore = { ...textureCacheStats }

      const edit: TextureRecord = {
        ...page,
        pixels: pageTexture('unique', { seed: 4 }).pixels,
      }
      expect(cache.sync([edit])).toBe(false)
      expect(cache.get('unique')).toBe(texture)
      expect(dataOf(texture)).toEqual(flipped(edit))
      expect(cache.changedTextureIds().size).toBe(0)
      expect(dispose).not.toHaveBeenCalled()
      expect(textureCacheStats.created - statsBefore.created).toBe(0)
      expect(
        textureCacheStats.inPlaceUpdates - statsBefore.inPlaceUpdates,
      ).toBe(1)
      expect(cache.allocations().distinctTextures).toBe(1)
    } finally {
      cache.dispose()
    }
  })

  it('leaves unchanged and byte-identical resyncs without allocations or changes', () => {
    const cache = new TextureCache()
    const a = pageTexture('page-a')
    const b = pageTexture('page-b', { seed: 2 })
    try {
      cache.sync([a, b])
      cache.clearChangedTextureIds()
      const shared = cache.get('page-a')
      const statsBefore = { ...textureCacheStats }

      // New record objects with identical bytes: no hash-driven rebuild.
      expect(cache.sync([{ ...a }, { ...b }])).toBe(false)
      expect(cache.get('page-a')).toBe(shared)
      expect(cache.changedTextureIds().size).toBe(0)
      expect(textureCacheStats.created).toBe(statsBefore.created)
      expect(textureCacheStats.inPlaceUpdates).toBe(
        statsBefore.inPlaceUpdates,
      )
      expect(textureCacheStats.disposed).toBe(statsBefore.disposed)
    } finally {
      cache.dispose()
    }
  })

  it('refcounts shared storage and disposes it exactly once on final release', () => {
    const cache = new TextureCache()
    const a = pageTexture('page-a')
    const b = pageTexture('page-b', { ownerPartId: 'part-b' })
    try {
      cache.sync([a, b])
      const shared = cache.get('page-a')!
      expect(cache.get('page-b')).toBe(shared)
      const dispose = vi.spyOn(shared, 'dispose')

      // One consumer leaves: storage survives, only the removed id is
      // reported as a changed binding.
      cache.clearChangedTextureIds()
      expect(cache.sync([a])).toBe(true)
      expect(dispose).not.toHaveBeenCalled()
      expect(new Set(cache.changedTextureIds())).toEqual(new Set(['page-b']))
      expect(cache.allocations()).toEqual({
        logicalIds: 1,
        distinctTextures: 1,
        sharedIds: 0,
        logicalBytes: a.width * a.height * 4,
        allocatedBytes: a.width * a.height * 4,
      })

      // Re-adding the id reuses the live storage instead of reallocating.
      const statsBefore = { ...textureCacheStats }
      expect(cache.sync([a, b])).toBe(true)
      expect(cache.get('page-b')).toBe(shared)
      expect(textureCacheStats.created).toBe(statsBefore.created)

      // Final release disposes once; cache disposal never double-releases.
      expect(cache.sync([])).toBe(true)
      expect(dispose).toHaveBeenCalledTimes(1)
      cache.dispose()
      cache.dispose()
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(cache.get('page-a')).toBeNull()
    } finally {
      cache.dispose()
    }
  })

  it('detaches its own binding on resize and re-dedupes when reverted', () => {
    const cache = new TextureCache()
    const a = pageTexture('page-a')
    const b = pageTexture('page-b', { ownerPartId: 'part-b' })
    try {
      cache.sync([a, b])
      const shared = cache.get('page-b')!
      const dispose = vi.spyOn(shared, 'dispose')
      const resized: TextureRecord = {
        id: 'page-b',
        ownerPartId: 'part-b',
        width: 4,
        height: 1,
        pixels: pageTexture('resized', { width: 4, height: 1, seed: 6 })
          .pixels,
      }
      expect(cache.sync([a, resized])).toBe(true)
      expect(cache.get('page-b')).not.toBe(shared)
      expect(dataOf(cache.get('page-b')!)).toEqual(flipped(resized))
      expect(cache.get('page-a')).toBe(shared)
      expect(dispose).not.toHaveBeenCalled()

      // Reverting the resize restores the byte-equal shared allocation.
      expect(cache.sync([a, b])).toBe(true)
      expect(cache.get('page-b')).toBe(shared)
      expect(cache.allocations().distinctTextures).toBe(1)
    } finally {
      cache.dispose()
    }
  })
})

describe('DocumentScene', () => {
  it('reuses unchanged parts and disposes removed part resources', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    const plane = planePart()
    scene.sync(createProject({ parts: [box, plane] }))

    const boxObject = scene.getPartObject(box.id)!
    const planeObject = scene.getPartObject(plane.id)!
    const geometryDispose = vi.spyOn(planeObject.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(planeObject.materials[0], 'dispose')

    expect(scene.root.children).toHaveLength(2)

    scene.sync(createProject({ parts: [box] }))

    expect(scene.getPartObject(box.id)).toBe(boxObject)
    expect(scene.getPartObject(plane.id)).toBeUndefined()
    expect(scene.root.children).not.toContain(planeObject.object)
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)

    scene.dispose()
  })

  it('reuses geometry and materials when only the part transform changes', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    const document = createProject({ parts: [box] })
    scene.sync(document)
    const first = scene.getPartObject(box.id)!
    const geometry = first.derived.geometry
    const materials = first.materials
    const geometryDispose = vi.spyOn(geometry, 'dispose')
    const materialDispose = vi.spyOn(materials[0], 'dispose')

    const moved: PartRecord = {
      ...box,
      position: { x: 3, y: 0, z: 0 },
    }
    const movedDocument = createProject({ parts: [moved] })
    scene.sync(movedDocument)

    expect(scene.getPartObject(box.id)).toBe(first)
    expect(first.derived.geometry).toBe(geometry)
    expect(first.materials).toBe(materials)
    expect(first.part).toBe(moved)
    expect(first.object.matrix.elements).toEqual(
      createPartWorldMatrix(moved, movedDocument).elements,
    )
    expect(first.transformKey).toBe(
      createPartWorldMatrix(moved, movedDocument).elements.join(','),
    )
    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    // A pivot-only change is likewise matrix-only: same mesh, new matrix.
    const pivoted: PartRecord = {
      ...moved,
      pivot: { x: 1, y: 0, z: 0 },
    }
    scene.sync(createProject({ parts: [pivoted] }))
    expect(scene.getPartObject(box.id)).toBe(first)
    expect(first.derived.geometry).toBe(geometry)
    expect(first.object.matrix.elements[12]).toBeCloseTo(2)
    expect(geometryDispose).not.toHaveBeenCalled()

    scene.dispose()
  })

  it('reuses descendants when only an ancestor group transform changes', () => {
    const scene = new DocumentScene()
    const group = createGroup({ id: 'group-parent', name: 'Parent' })
    const box: PartRecord = { ...boxPart(), parentGroupId: group.id }
    scene.sync(createProject({ groups: [group], parts: [box] }))
    const first = scene.getPartObject(box.id)!
    const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(first.materials[0], 'dispose')

    const movedGroup = {
      ...group,
      position: { x: 5, y: 1, z: 0 },
    }
    const movedDocument = createProject({
      groups: [movedGroup],
      parts: [box],
    })
    scene.sync(movedDocument)

    expect(scene.getPartObject(box.id)).toBe(first)
    expect(first.part).toBe(box)
    expect(first.object.matrix.elements).toEqual(
      createPartWorldMatrix(box, movedDocument).elements,
    )
    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    scene.dispose()
  })

  it('refreshes rename metadata on the reused render object', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    scene.sync(createProject({ parts: [box] }))
    const first = scene.getPartObject(box.id)!
    const geometry = first.derived.geometry

    const renamed: PartRecord = { ...box, name: 'Renamed box' }
    scene.sync(createProject({ parts: [renamed] }))

    expect(scene.getPartObject(box.id)).toBe(first)
    expect(first.derived.geometry).toBe(geometry)
    expect(first.part).toBe(renamed)
    expect(first.object.name).toBe('Renamed box')
    expect(first.object.userData.partId).toBe(box.id)

    scene.dispose()
  })

  it('preserves identity across preview cancel, commit, undo and redo', () => {
    const box = boxPart()
    const session = new EditorSession(createProject({ parts: [box] }))
    const scene = new DocumentScene()
    scene.sync(session.document)
    const first = scene.getPartObject(box.id)!
    const geometry = first.derived.geometry
    const materials = first.materials
    const geometryDispose = vi.spyOn(geometry, 'dispose')
    const materialDispose = vi.spyOn(materials[0], 'dispose')
    const moveTo = (x: number) => (document: typeof session.document) =>
      setNodeLocalTransform(document, box.id, {
        position: { x, y: 0, z: 0 },
        rotation: box.rotation,
        scale: box.scale,
      })
    const expectAt = (x: number) => {
      expect(scene.getPartObject(box.id)).toBe(first)
      expect(first.derived.geometry).toBe(geometry)
      expect(first.materials).toBe(materials)
      expect(first.object.matrix.elements[12]).toBeCloseTo(x)
    }

    session.begin()
    for (const x of [1, 2, 3]) {
      session.preview(moveTo(x))
      scene.sync(session.document)
      expectAt(x)
    }
    expect(session.cancel()).toBe(true)
    scene.sync(session.document)
    expectAt(0)

    session.begin()
    session.preview(moveTo(4))
    expect(session.commit()).toBe(true)
    scene.sync(session.document)
    expectAt(4)

    expect(session.undo()).toBe(true)
    scene.sync(session.document)
    expectAt(0)

    expect(session.redo()).toBe(true)
    scene.sync(session.document)
    expectAt(4)

    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    scene.dispose()
  })

  it('picks at the new world position after a part or ancestor move', () => {
    const scene = new DocumentScene()
    const group = createGroup({ id: 'group-parent', name: 'Parent' })
    const box: PartRecord = { ...boxPart(), parentGroupId: group.id }
    scene.sync(createProject({ groups: [group], parts: [box] }))
    const first = scene.getPartObject(box.id)!

    const pickAt = (x: number) => {
      first.object.updateMatrixWorld(true)
      const raycaster = new THREE.Raycaster()
      raycaster.set(
        new THREE.Vector3(x, 0, 5),
        new THREE.Vector3(0, 0, -1),
      )
      return pickPart(raycaster, first.object, first.derived)
    }

    expect(pickAt(0)?.faceId).toBe('part-box-face-front')

    const movedGroup = { ...group, position: { x: 5, y: 0, z: 0 } }
    scene.sync(
      createProject({ groups: [movedGroup], parts: [box] }),
    )
    expect(scene.getPartObject(box.id)).toBe(first)
    const groupHit = pickAt(5)
    expect(groupHit?.partId).toBe(box.id)
    expect(groupHit?.faceId).toBe('part-box-face-front')
    expect(groupHit?.point.x).toBeCloseTo(5)
    expect(groupHit?.localPoint.x).toBeCloseTo(0)

    const movedBox: PartRecord = {
      ...box,
      position: { x: -2, y: 0, z: 0 },
    }
    scene.sync(
      createProject({ groups: [movedGroup], parts: [movedBox] }),
    )
    expect(scene.getPartObject(box.id)).toBe(first)
    const partHit = pickAt(3)
    expect(partHit?.partId).toBe(box.id)
    expect(partHit?.point.x).toBeCloseTo(3)

    scene.dispose()
  })

  it('rebuilds and disposes only when geometry actually changes', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    scene.sync(createProject({ parts: [box] }))
    const first = scene.getPartObject(box.id)!
    const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(first.materials[0], 'dispose')

    const reshaped: PartRecord = {
      ...box,
      mesh: {
        vertices: box.mesh.vertices.map((vertex, index) =>
          index === 0
            ? {
                ...vertex,
                position: { ...vertex.position, x: vertex.position.x + 1 },
              }
            : vertex,
        ),
        faces: box.mesh.faces,
      },
    }
    scene.sync(createProject({ parts: [reshaped] }))

    const next = scene.getPartObject(box.id)!
    expect(next).not.toBe(first)
    expect(next.derived.geometry).not.toBe(first.derived.geometry)
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)

    scene.dispose()
  })

  it('rebuilds and disposes when a face material or texture binding changes', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    scene.sync(createProject({ parts: [box] }))
    const first = scene.getPartObject(box.id)!
    const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(first.materials[0], 'dispose')

    const recoloured: PartRecord = {
      ...box,
      mesh: {
        vertices: box.mesh.vertices,
        faces: box.mesh.faces.map((face, index) =>
          index === 0
            ? { ...face, baseColor: [255, 0, 0, 255] as const }
            : face,
        ),
      },
    }
    scene.sync(createProject({ parts: [recoloured] }))

    const second = scene.getPartObject(box.id)!
    expect(second).not.toBe(first)
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
    scene.dispose()

    // Texture binding: same plane, face gains a texture mapping.
    const bindingScene = new DocumentScene()
    const plane = planePart()
    const texture = { ...textureRecord(), ownerPartId: plane.id }
    bindingScene.sync(
      createProject({ parts: [plane], textures: [texture] }),
    )
    const planeFirst = bindingScene.getPartObject(plane.id)!
    const planeGeometryDispose = vi.spyOn(
      planeFirst.derived.geometry,
      'dispose',
    )
    const mapped = mappedPlanePart(plane.id)
    bindingScene.sync(
      createProject({ parts: [mapped], textures: [texture] }),
    )
    const planeSecond = bindingScene.getPartObject(plane.id)!
    expect(planeSecond).not.toBe(planeFirst)
    expect(planeSecond.derived.materials[0].textureId).toBe('texture-test')
    expect(planeGeometryDispose).toHaveBeenCalledTimes(1)

    bindingScene.dispose()
  })

  it('reuses render objects across renamed or shallow-copied meshes', () => {
    const box = boxPart()
    const moved: PartRecord = {
      ...box,
      name: 'Elsewhere',
      position: { x: 9, y: 0, z: 0 },
      mesh: { ...box.mesh },
    }
    expect(partRenderKey(moved)).toBe(partRenderKey(box))

    const recoloured: PartRecord = {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face, index) =>
          index === 0
            ? { ...face, baseColor: [0, 255, 0, 255] as const }
            : face,
        ),
      },
    }
    expect(partRenderKey(recoloured)).not.toBe(partRenderKey(box))
  })

  it('changes the render key when authored face flags change, and only then', () => {
    const tube = createPart({
      id: 'part-tube',
      name: 'Tube',
      mesh: createTubeMesh({ idPrefix: 'part-tube', segments: 32 }),
    })
    const document = createProject({ parts: [tube] })
    const smooth = setFaceSmoothShading(
      document,
      'part-tube',
      ['part-tube-face-outer-side-0'],
      true,
    ).parts[0]
    expect(partRenderKey(smooth)).not.toBe(partRenderKey(tube))

    const twoSided: PartRecord = {
      ...tube,
      mesh: {
        ...tube.mesh,
        faces: tube.mesh.faces.map((face) =>
          face.id === 'part-tube-face-outer-side-0'
            ? { ...face, twoSided: true as const }
            : face,
        ),
      },
    }
    expect(partRenderKey(twoSided)).not.toBe(partRenderKey(tube))

    // A transform-only copy of the smoothed part keeps the same key.
    const movedSmooth: PartRecord = {
      ...smooth,
      name: 'Moved',
      position: { x: 3, y: 0, z: 0 },
      mesh: { ...smooth.mesh },
    }
    expect(partRenderKey(movedSmooth)).toBe(partRenderKey(smooth))

    // The DocumentScene rebuilds (and disposes) the cached object on a
    // shading toggle, but reuses it for a pure transform change.
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const first = scene.getPartObject('part-tube')!
      const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')
      scene.sync(
        createProject({
          parts: [smooth],
        }),
      )
      const second = scene.getPartObject('part-tube')!
      expect(second).not.toBe(first)
      expect(geometryDispose).toHaveBeenCalledTimes(1)
      const secondDispose = vi.spyOn(second.derived.geometry, 'dispose')
      scene.sync(
        createProject({
          parts: [movedSmooth],
        }),
      )
      expect(scene.getPartObject('part-tube')).toBe(second)
      expect(secondDispose).not.toHaveBeenCalled()
    } finally {
      scene.dispose()
    }
  })

  it('applies explicit two-sidedness per material, not per part', () => {
    const source = createTubeMesh({ idPrefix: 'part-tube', segments: 8 })
    const part = createPart({
      id: 'part-tube',
      name: 'Tube',
      mesh: {
        vertices: source.vertices,
        faces: source.faces.map((face) =>
          face.id === 'part-tube-face-outer-side-0'
            ? { ...face, twoSided: true as const }
            : face,
        ),
      },
    })
    const object = createPartObject(part)
    const span = object.derived.faceSpans.find(
      (candidate) => candidate.faceId === 'part-tube-face-outer-side-0',
    )!
    const plainSpan = object.derived.faceSpans.find(
      (candidate) => candidate.faceId === 'part-tube-face-outer-side-1',
    )!
    const materialIndex = object.derived.materials.findIndex(
      (info) => info.key === span.materialKey,
    )
    const plainIndex = object.derived.materials.findIndex(
      (info) => info.key === plainSpan.materialKey,
    )
    expect(materialIndex).not.toBe(plainIndex)
    expect(object.materials[materialIndex].side).toBe(THREE.DoubleSide)
    expect(object.materials[plainIndex].side).toBe(THREE.FrontSide)
    object.dispose()
  })

  it('reuses a mapped part across a same-size paint stroke', () => {
    const scene = new DocumentScene()
    const mapped = mappedPlanePart()
    const texture = { ...textureRecord(), ownerPartId: mapped.id }
    scene.sync(createProject({ parts: [mapped], textures: [texture] }))
    const first = scene.getPartObject(mapped.id)!
    const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(first.materials[0], 'dispose')

    const stroked: TextureRecord = {
      ...texture,
      pixels: Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 255),
    }
    scene.sync(createProject({ parts: [mapped], textures: [stroked] }))

    expect(scene.getPartObject(mapped.id)).toBe(first)
    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    scene.dispose()
  })

  it('reuses geometry and material identity across repeated pose scrubs', () => {
    const scene = new DocumentScene()
    const group = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: { ...createIdentityTransform() },
    })
    const box = {
      ...boxPart(),
      parentGroupId: group.id,
    }
    const document = createProject({ groups: [group], parts: [box] })
    scene.sync(document)

    const boxObject = scene.getPartObject(box.id)!
    const geometry = boxObject.derived.geometry
    const materials = boxObject.materials
    const materialDispose = vi.spyOn(materials[0], 'dispose')
    const geometryDispose = vi.spyOn(geometry, 'dispose')

    for (let frame = 0; frame <= 24; frame += 1) {
      const overrides = new Map([
        [
          group.id,
          {
            position: { x: frame / 4, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      ])
      scene.applyPose(document, overrides)
      expect(scene.getPartObject(box.id)).toBe(boxObject)
      expect(boxObject.derived.geometry).toBe(geometry)
      expect(boxObject.materials).toBe(materials)
      expect(boxObject.object.matrix.elements[12]).toBeCloseTo(frame / 4)
    }

    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    scene.dispose()
  })

  it('removes hidden parts from the scene and restores them on show', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    const plane = planePart()
    const document = createProject({ parts: [box, plane] })
    scene.sync(document)
    const boxObject = scene.getPartObject(box.id)!

    scene.setHiddenPartIds(new Set([plane.id]))
    scene.sync(document)
    expect(scene.getPartObject(plane.id)).toBeUndefined()
    expect(scene.getPartObject(box.id)).toBe(boxObject)
    expect(scene.root.children).toHaveLength(1)

    scene.setHiddenPartIds(new Set())
    scene.sync(document)
    expect(scene.getPartObject(plane.id)).toBeDefined()
    expect(scene.root.children).toHaveLength(2)

    scene.dispose()
  })
})

describe('imported camper drag', () => {
  const fixtureRoot = new URL(
    '../import/fixtures/bosozoku-camper/',
    import.meta.url,
  )

  function fixtureFile(name: string): GltfImportFile {
    const bytes = new Uint8Array(readFileSync(new URL(name, fixtureRoot)))
    return {
      name,
      size: bytes.byteLength,
      type: name.endsWith('.png') ? 'image/png' : undefined,
      arrayBuffer: async () => bytes.slice().buffer,
    }
  }

  beforeAll(() => {
    // GLTFLoader's image path reads `self`; Node has no browser globals.
    vi.stubGlobal('self', globalThis)
    vi.stubGlobal(
      'createImageBitmap',
      async () => ({ width: 2, height: 2, close: () => {} }),
    )
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('keeps every geometry/material across repeated part and group preview drags and cancels', async () => {
    const imported = await importModelFiles(
      [
        fixtureFile('bosozoku-camper.gltf'),
        fixtureFile('bosozoku-camper.bin'),
        fixtureFile('bosozoku-camper-side.png'),
        fixtureFile('bosozoku-camper-front.png'),
      ],
      { idPrefix: 'scene-camper' },
    )
    expect(imported.ok).toBe(true)
    if (!imported.ok) return

    const session = new EditorSession(
      appendImportedModel(
        createProject({ id: 'project-camper-drag', name: 'Camper drag' }),
        imported.model,
      ),
    )
    expect(session.document.parts).toHaveLength(48)

    const scene = new DocumentScene()
    scene.sync(session.document)

    const initial = new Map(
      session.document.parts.map((part) => {
        const partObject = scene.getPartObject(part.id)!
        return [
          part.id,
          {
            partObject,
            geometry: partObject.derived.geometry,
            materials: partObject.materials,
            matrix: [...partObject.object.matrix.elements],
          },
        ] as const
      }),
    )
    const geometryDisposes = [...initial.values()].map((entry) =>
      vi.spyOn(entry.geometry, 'dispose'),
    )
    const materialDisposes = [...initial.values()].flatMap((entry) =>
      entry.materials.map((material) => vi.spyOn(material, 'dispose')),
    )
    const seenGeometries = new Set(
      [...initial.values()].map((entry) => entry.geometry),
    )

    const expectInitialIdentity = () => {
      for (const [partId, entry] of initial) {
        const partObject = scene.getPartObject(partId)!
        expect(partObject).toBe(entry.partObject)
        expect(partObject.derived.geometry).toBe(entry.geometry)
        expect(partObject.materials).toBe(entry.materials)
        seenGeometries.add(partObject.derived.geometry)
      }
      // No new geometry was built for any part during the drags.
      expect(seenGeometries.size).toBe(initial.size)
    }

    const firstPart = session.document.parts[0]
    session.begin()
    for (let step = 1; step <= 20; step += 1) {
      session.preview((document) =>
        setNodeLocalTransform(document, firstPart.id, {
          position: {
            x: firstPart.position.x + step * 0.1,
            y: firstPart.position.y,
            z: firstPart.position.z,
          },
          rotation: firstPart.rotation,
          scale: firstPart.scale,
        }),
      )
      scene.sync(session.document)
      expectInitialIdentity()
    }
    expect(session.cancel()).toBe(true)
    scene.sync(session.document)
    expectInitialIdentity()

    const firstGroup = session.document.groups[0]
    expect(firstGroup).toBeDefined()
    session.begin()
    for (let step = 1; step <= 10; step += 1) {
      session.preview((document) =>
        setNodeLocalTransform(document, firstGroup.id, {
          position: {
            x: firstGroup.position.x + step * 0.1,
            y: firstGroup.position.y,
            z: firstGroup.position.z,
          },
          rotation: firstGroup.rotation,
          scale: firstGroup.scale,
        }),
      )
      scene.sync(session.document)
      expectInitialIdentity()
    }
    expect(session.cancel()).toBe(true)
    scene.sync(session.document)
    expectInitialIdentity()

    for (const [partId, entry] of initial) {
      expect(
        [...scene.getPartObject(partId)!.object.matrix.elements],
      ).toEqual(entry.matrix)
    }
    for (const dispose of geometryDisposes) {
      expect(dispose).not.toHaveBeenCalled()
    }
    for (const dispose of materialDisposes) {
      expect(dispose).not.toHaveBeenCalled()
    }

    scene.dispose()
  }, 60_000)
})

describe('DocumentScene outlines overlay (R13)', () => {
  it('builds world-space outline segments when enabled and none when disabled', () => {
    const document = createProject({ parts: [boxPart()] })
    const enabled = new DocumentScene({ outlines: true })
    enabled.sync(document)
    expect(enabled.outlineRoot.children).toHaveLength(1)
    const lines = enabled.outlineRoot.children[0] as THREE.LineSegments
    const position = lines.geometry.getAttribute('position')
    expect(position.count).toBeGreaterThan(0)
    enabled.dispose()

    const disabled = new DocumentScene()
    disabled.sync(document)
    expect(disabled.outlineRoot.children).toHaveLength(0)
    disabled.dispose()
  })

  it('toggling outlines off clears the overlay on next sync', () => {
    const document = createProject({ parts: [boxPart()] })
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    expect(scene.outlineRoot.children).toHaveLength(1)
    scene.setOutlinesEnabled(false)
    scene.sync(document)
    expect(scene.outlineRoot.children).toHaveLength(0)
    scene.dispose()
  })

  const outlinePositions = (scene: DocumentScene): number[] => {
    const lines = scene.outlineRoot.children[0] as THREE.LineSegments | undefined
    return lines === undefined
      ? []
      : Array.from(lines.geometry.getAttribute('position').array as ArrayLike<number>)
  }

  const flatPoints = (points: readonly { x: number; y: number; z: number }[]): number[] =>
    points.flatMap((point) => [point.x, point.y, point.z])

  const expectCloseToFlat = (actual: readonly number[], expected: readonly number[]) => {
    expect(actual.length).toBe(expected.length)
    actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 6))
  }

  it('indexes vertices once per mesh instead of scanning per corner/endpoint', () => {
    const mesh = createCylinderMesh({ segments: 32, idPrefix: 'outline-cyl' })
    const part = createPart({ id: 'outline-cyl-part', name: 'Cylinder', mesh })
    const document = createProject({ parts: [part] })
    let finds = 0
    let checks = 0
    const originalFind = mesh.vertices.find.bind(mesh.vertices)
    mesh.vertices.find = ((predicate: (vertex: MeshVertex) => unknown) => {
      finds += 1
      return originalFind((vertex) => {
        checks += 1
        return predicate(vertex)
      })
    }) as MeshVertex[]['find']
    try {
      const buildsBefore = outlineStats.topologyBuilds
      const points = collectOutlineSegments(document, new Set())
      expect(points).toHaveLength(128)
      expect(finds).toBe(0)
      expect(checks).toBe(0)
      expect(outlineStats.topologyBuilds).toBe(buildsBefore + 1)

      // Same immutable mesh object: local topology is reused, not rebuilt.
      const warm = collectOutlineSegments(document, new Set())
      expect(warm).toEqual(points)
      expect(finds).toBe(0)
      expect(outlineStats.topologyBuilds).toBe(buildsBefore + 1)

      // A new mesh object (even sharing the same arrays) is a new identity
      // and rebuilds topology once, producing identical points.
      const replaced = createProject({
        parts: [createPart({ id: part.id, name: part.name, mesh: { ...mesh } })],
      })
      expect(collectOutlineSegments(replaced, new Set())).toEqual(points)
      expect(outlineStats.topologyBuilds).toBe(buildsBefore + 2)
      expect(finds).toBe(0)
    } finally {
      mesh.vertices.find = originalFind
    }
  })

  it('refreshes the overlay on a same-transform mesh edit to match cold construction', () => {
    const part = boxPart('outline-edit-part')
    const document = createProject({ parts: [part] })
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    const before = outlinePositions(scene)
    expect(before.length).toBeGreaterThan(0)
    expectCloseToFlat(before, flatPoints(collectOutlineSegments(document, new Set())))

    // Same part id and unchanged transforms, doubled local X positions.
    const editedPart: PartRecord = {
      ...part,
      mesh: {
        ...part.mesh,
        vertices: part.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: { ...vertex.position, x: vertex.position.x * 2 },
        })),
      },
    }
    const edited = createProject({ parts: [editedPart] })
    const buildsBefore = outlineStats.topologyBuilds
    scene.sync(edited)
    const after = outlinePositions(scene)
    expect(outlineStats.topologyBuilds).toBe(buildsBefore + 1)
    expect(after).not.toEqual(before)
    // Capture extractor and a cold scene agree with the refreshed overlay.
    expectCloseToFlat(after, flatPoints(collectOutlineSegments(edited, new Set())))
    const cold = new DocumentScene({ outlines: true })
    cold.sync(edited)
    expect(outlinePositions(cold)).toEqual(after)
    cold.dispose()

    // Undo-style return to the original mesh object restores its outline.
    scene.sync(document)
    expect(outlinePositions(scene)).toEqual(before)
    scene.dispose()
  })

  it('keeps the overlay object on unchanged sync and reuses topology on pose-only changes', () => {
    const part = boxPart('outline-pose-part')
    const document = createProject({ parts: [part] })
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    const lines = scene.outlineRoot.children[0]
    const before = outlinePositions(scene)
    scene.sync(document)
    expect(scene.outlineRoot.children[0]).toBe(lines)
    expect(outlinePositions(scene)).toEqual(before)

    let finds = 0
    const originalFind = part.mesh.vertices.find.bind(part.mesh.vertices)
    part.mesh.vertices.find = ((predicate: (vertex: MeshVertex) => unknown) => {
      finds += 1
      return originalFind(predicate)
    }) as MeshVertex[]['find']
    try {
      const buildsBefore = outlineStats.topologyBuilds
      scene.applyPose(
        document,
        new Map([
          [
            part.id,
            {
              position: { x: 100, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        ]),
      )
      expect(outlineStats.topologyBuilds).toBe(buildsBefore)
      expect(finds).toBe(0)
      const moved = outlinePositions(scene)
      expect(moved.length).toBe(before.length)
      expect(Math.min(...moved.filter((_, index) => index % 3 === 0))).toBeGreaterThan(90)
    } finally {
      part.mesh.vertices.find = originalFind
    }
    scene.dispose()
  })

  it('tracks hidden membership and rebuilds after disposal', () => {
    const a = boxPart('outline-visible-a')
    const b = boxPart('outline-visible-b')
    b.position = { x: 10, y: 0, z: 0 }
    const document = createProject({ parts: [a, b] })
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    const all = outlinePositions(scene)
    expectCloseToFlat(all, flatPoints(collectOutlineSegments(document, new Set())))

    scene.setHiddenPartIds(new Set([b.id]))
    scene.sync(document)
    const visibleOnly = outlinePositions(scene)
    expect(visibleOnly.length).toBeLessThan(all.length)
    expectCloseToFlat(
      visibleOnly,
      flatPoints(collectOutlineSegments(document, new Set([b.id]))),
    )

    scene.setHiddenPartIds(new Set())
    scene.sync(document)
    expect(outlinePositions(scene)).toEqual(all)

    scene.dispose()
    expect(scene.outlineRoot.children).toHaveLength(0)
    scene.sync(document)
    expect(outlinePositions(scene)).toEqual(all)
    scene.dispose()
  })

  it('preserves missing-vertex and null-normal crease behavior', () => {
    const base = boxPart('outline-manual-part').mesh
    const [v0, v1, v2, v3] = base.vertices
    const meshWithFaces = (cornerLists: readonly string[][]): Mesh => ({
      vertices: base.vertices,
      faces: cornerLists.map((vertexIds, index) => ({
        ...base.faces[0],
        id: `outline-face-${index}`,
        vertexIds: [...vertexIds],
      })),
    })
    const partWithMesh = (mesh: Mesh): PartRecord =>
      createPart({ id: 'outline-manual-part', name: 'Manual', mesh })

    // Boundary edge of a face with a missing corner: only the resolvable
    // endpoint pair is emitted, matching the sorted edge endpoint order.
    const missing = meshWithFaces([[v0.id, v1.id, 'missing-vertex']])
    const [first, second] = v0.id < v1.id ? [v0, v1] : [v1, v0]
    expect(collectOutlineSegments(createProject({ parts: [partWithMesh(missing)] }), new Set())).toEqual([
      first.position, second.position,
    ])

    // A null normal beside a real normal across a shared edge counts as a
    // crease: faces [a,b,c] and [a,b,missing] emit shared edge a-b plus the
    // two resolvable boundary edges of the first face, nothing via missing.
    const shared = meshWithFaces([
      [v0.id, v1.id, v2.id],
      [v0.id, v1.id, 'missing-vertex'],
    ])
    const points = collectOutlineSegments(
      createProject({ parts: [partWithMesh(shared)] }),
      new Set(),
    )
    const sortedPair = (left: typeof v0, right: typeof v0) =>
      left.id < right.id ? [left.position, right.position] : [right.position, left.position]
    expect(points).toEqual([
      ...sortedPair(v0, v1),
      ...sortedPair(v1, v2),
      ...sortedPair(v2, v0),
    ])
    expect(v3.id).toBeTruthy()
  })
})

describe('DocumentScene visible bounds cache (4yi.1)', () => {
  it('unions visible part world bounds and excludes hidden parts', () => {
    const scene = new DocumentScene()
    const a = boxPart('part-a')
    const b = boxPart('part-b')
    b.position = { x: 10, y: 0, z: 0 }
    const document = createProject({ parts: [a, b] })
    scene.sync(document)
    const union = scene.visibleBounds()!
    expect(union).not.toBeNull()
    expect(union.min.x).toBeLessThanOrEqual(-0.5)
    expect(union.max.x).toBeGreaterThanOrEqual(10.5)

    scene.setHiddenPartIds(new Set(['part-b']))
    scene.sync(document)
    const visibleOnly = scene.visibleBounds()!
    expect(visibleOnly.max.x).toBeLessThan(10)
    scene.dispose()
  })

  it('pose overrides move the cached union; repeat reads do not recompute', () => {
    const scene = new DocumentScene()
    const part = boxPart('part-a')
    const document = createProject({ parts: [part] })
    scene.sync(document)
    const before = scene.visibleBounds()!
    const version = scene.boundsVersion
    expect(scene.visibleBounds()).toEqual(before)
    expect(scene.boundsVersion).toBe(version)

    scene.applyPose(document, new Map([
      [part.id, {
        position: { x: 100, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
      }],
    ]))
    const moved = scene.visibleBounds()!
    expect(moved.min.x).toBeGreaterThan(90)
    expect(scene.boundsVersion).toBeGreaterThan(version)
    scene.dispose()
  })

  it('returns null for an empty scene and per-part bounds only for synced parts', () => {
    const scene = new DocumentScene()
    scene.sync(createProject({ parts: [] }))
    expect(scene.visibleBounds()).toBeNull()

    const part = boxPart('part-a')
    scene.sync(createProject({ parts: [part] }))
    expect(scene.getPartWorldBounds('part-a')).not.toBeNull()
    expect(scene.getPartWorldBounds('missing')).toBeNull()
    scene.dispose()
  })
})

describe('Frame Scene composition over cached bounds (4yi.2)', () => {
  it('fits visible posed geometry incl. locked parts, skips hidden, preserves view mode', async () => {
    const { ViewportCamera } = await import('./cameraControls')
    const nearPart = boxPart('part-near')
    const farPart = boxPart('part-far')
    farPart.position = { x: 4000, y: 0, z: 0 }
    const hiddenPart = boxPart('part-hidden')
    hiddenPart.position = { x: -9000, y: 0, z: 0 }
    const document = createProject({ parts: [nearPart, farPart, hiddenPart] })

    const scene = new DocumentScene()
    const rig = new ViewportCamera()
    rig.setViewportSize(320, 800)
    scene.setHiddenPartIds(new Set(['part-hidden']))
    scene.sync(document)
    rig.setSceneBounds(scene.visibleBounds())

    // Perspective mode preserved; target lands on the visible union center.
    rig.frame(scene.visibleBounds())
    expect(rig.view).toBe('perspective')
    expect(rig.target.x).toBeGreaterThan(1000)
    expect(rig.target.x).toBeLessThan(3000)

    // Named view preserved across a scene fit at portrait aspect.
    rig.setNamedView('front')
    rig.frame(scene.visibleBounds())
    expect(rig.view).toBe('front')
    expect(rig.isOrthographic).toBe(true)

    // All hidden: no bounds to fit.
    scene.setHiddenPartIds(new Set(['part-near', 'part-far', 'part-hidden']))
    scene.sync(document)
    expect(scene.visibleBounds()).toBeNull()
    scene.dispose()
  })
})

describe('record double-sided resolution (M04)', () => {
  function boundPlane(materialId: string | null) {
    const plane = planePart('part-plane')
    return {
      ...plane,
      mesh: {
        ...plane.mesh,
        faces: plane.mesh.faces.map((f) => ({
          ...f,
          ...(materialId === null ? {} : { materialId }),
        })),
      },
    }
  }

  it('material doubleSided true renders DoubleSide; explicit false overrides the single-face legacy rule', () => {
    const document = createProject({
      parts: [boundPlane('mat-double'), boundPlane('mat-front'), boundPlane(null)],
      materials: [
        { id: 'mat-double', name: 'Double', color: [1, 2, 3, 255], doubleSided: true },
        { id: 'mat-front', name: 'Front', color: [1, 2, 3, 255], doubleSided: false },
      ],
    })
    // Distinct ids per part for lookup clarity.
    document.parts[1].id = 'part-front'
    document.parts[2].id = 'part-legacy'
    const scene = new DocumentScene()
    scene.sync(document)
    const sideOf = (partId: string) =>
      scene.getPartObject(partId)!.materials[0].side
    expect(sideOf('part-plane')).toBe(THREE.DoubleSide)
    expect(sideOf('part-front')).toBe(THREE.FrontSide)
    // Legacy single-face rule survives when no record binds.
    expect(sideOf('part-legacy')).toBe(THREE.DoubleSide)
    scene.dispose()
  })

  it('flipping record doubleSided changes the render key', () => {
    const part = boundPlane('mat-x')
    const base = { id: 'mat-x', name: 'X', color: [1, 2, 3, 255] as [number, number, number, number] }
    const open = partRenderKey(part, [base])
    const flipped = partRenderKey(part, [{ ...base, doubleSided: true }])
    const closed = partRenderKey(part, [{ ...base, doubleSided: false }])
    // Absent on this single-face plane already resolves two-sided under
    // the legacy rule, so explicit true changes nothing; explicit false
    // overrides that rule and must bust the key.
    expect(flipped).toBe(open)
    expect(closed).not.toBe(open)
    expect(closed).not.toBe(flipped)
  })
})

describe('partRenderKey mesh-only cache (F01)', () => {
  function boundBoxPart(materialId = 'steel'): PartRecord {
    const box = boxPart('part-bound')
    return {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face) => ({ ...face, materialId })),
      },
    }
  }

  const steel = (color: [number, number, number, number]) => ({
    id: 'steel',
    name: 'Steel',
    color,
  })

  it('treats [] and omitted materials identically on cold keys', () => {
    const part = boundBoxPart()
    // Fresh shallow mesh clones force a full compute on each call, so
    // equality proves [] and undefined resolve to the same fingerprint
    // (dangling 'steel' falls back to face baseColor in both).
    const coldEmpty = partRenderKey({ ...part, mesh: { ...part.mesh } }, [])
    const coldOmitted = partRenderKey({ ...part, mesh: { ...part.mesh } })
    expect(coldEmpty).toBe(coldOmitted)

    const plain = boxPart('part-plain-f01')
    expect(partRenderKey({ ...plain, mesh: { ...plain.mesh } }, [])).toBe(
      partRenderKey({ ...plain, mesh: { ...plain.mesh } }),
    )
  })

  it('second [] pass performs zero full fingerprints; replacing one mesh computes one', () => {
    const part = boxPart('part-f01-cache')
    const first = partRenderKey(part, [])
    // Mutation detector (test-only): documents are immutable snapshots,
    // so a cached key ignores an in-place vertex edit, while a full
    // fingerprint would fold the new coordinate into the key. A stable
    // key therefore proves no full fingerprint ran on the second pass.
    part.mesh.vertices[0]!.position.x += 100
    expect(partRenderKey(part, [])).toBe(first)
    expect(partRenderKey(part)).toBe(first)

    // A replaced mesh (new identity, cloned vertices) is fingerprinted
    // anew and differs; a cold undefined compute agrees with [].
    const replaced: PartRecord = {
      ...part,
      mesh: {
        ...part.mesh,
        vertices: part.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: { ...vertex.position },
        })),
      },
    }
    const replacedKey = partRenderKey(replaced, [])
    expect(replacedKey).not.toBe(first)
    expect(partRenderKey({ ...replaced, mesh: { ...replaced.mesh } })).toBe(
      replacedKey,
    )
  })

  it('never caches a material-bound key under mesh alone; unresolved ids fall back', () => {
    const part = boundBoxPart('steel')
    const empty = partRenderKey(part, [])
    const bound = partRenderKey(part, [steel([255, 0, 0, 255])])
    const edited = partRenderKey(part, [steel([0, 0, 255, 255])])
    expect(bound).not.toBe(empty)
    expect(edited).not.toBe(bound)
    expect(edited).not.toBe(empty)

    // Unresolved-ID fallback retained: a nonempty list without 'steel'
    // resolves exactly like the empty list (face baseColor/flags win).
    expect(
      partRenderKey(part, [
        { id: 'other', name: 'Other', color: [0, 255, 0, 255] },
      ]),
    ).toBe(empty)

    // Bound/edited calls must not pollute the mesh-only cache:
    // empty -> bound -> edited -> empty returns the original mesh key.
    expect(partRenderKey(part, [])).toBe(empty)
    expect(partRenderKey(part)).toBe(empty)

    // Cold references (fresh mesh clones) match the bound/edited keys,
    // proving bound results were computed, not served stale.
    expect(
      partRenderKey({ ...part, mesh: { ...part.mesh } }, [
        steel([255, 0, 0, 255]),
      ]),
    ).toBe(bound)
    expect(
      partRenderKey({ ...part, mesh: { ...part.mesh } }, [
        steel([0, 0, 255, 255]),
      ]),
    ).toBe(edited)

    // The nonempty path itself stays uncached: mutating the mesh in
    // place (detector, as above) changes the next bound key.
    const fresh = boundBoxPart('steel')
    const boundFirst = partRenderKey(fresh, [steel([255, 0, 0, 255])])
    fresh.mesh.vertices[0]!.position.x += 50
    const boundSecond = partRenderKey(fresh, [steel([255, 0, 0, 255])])
    expect(boundSecond).not.toBe(boundFirst)
    // First [] pass caches the mutated mesh-only key (differs from bound
    // by the resolved-colour segment); a further mutation is then ignored.
    const emptyMutated = partRenderKey(fresh, [])
    expect(emptyMutated).not.toBe(boundSecond)
    fresh.mesh.vertices[0]!.position.x += 50
    expect(partRenderKey(fresh, [])).toBe(emptyMutated)
  })

  it('DocumentScene empty→bound→edited→empty (undo), transform, rename and face edit preserve colors, picking and disposal', () => {
    const part = boundBoxPart('steel')
    const baseColor = part.mesh.faces[0]!.baseColor
    const scene = new DocumentScene()
    try {
      const emptyDoc = createProject({ parts: [part] })
      expect(emptyDoc.materials).toEqual([])
      scene.sync(emptyDoc)
      const emptyObject = scene.getPartObject(part.id)!
      expect(emptyObject.derived.materials[0]!.baseColor).toEqual(baseColor)
      const emptyDispose = vi.spyOn(emptyObject.derived.geometry, 'dispose')

      // Warm second sync with []: same object, no disposal.
      scene.sync(emptyDoc)
      expect(scene.getPartObject(part.id)).toBe(emptyObject)
      expect(emptyDispose).not.toHaveBeenCalled()

      // empty -> bound (red): rebuild with bound colour, dispose empty.
      scene.sync(
        createProject({
          parts: [part],
          materials: [steel([255, 0, 0, 255])],
        }),
      )
      const boundObject = scene.getPartObject(part.id)!
      expect(boundObject).not.toBe(emptyObject)
      expect(boundObject.derived.materials[0]!.baseColor).toEqual([
        255, 0, 0, 255,
      ])
      expect(emptyDispose).toHaveBeenCalledTimes(1)
      const boundDispose = vi.spyOn(boundObject.derived.geometry, 'dispose')

      // bound -> edited (blue): rebuild again, dispose bound.
      scene.sync(
        createProject({
          parts: [part],
          materials: [steel([0, 0, 255, 255])],
        }),
      )
      const editedObject = scene.getPartObject(part.id)!
      expect(editedObject).not.toBe(boundObject)
      expect(editedObject.derived.materials[0]!.baseColor).toEqual([
        0, 0, 255, 255,
      ])
      expect(boundDispose).toHaveBeenCalledTimes(1)
      const editedDispose = vi.spyOn(editedObject.derived.geometry, 'dispose')

      // Undo back to the empty-materials document: bound colour must not
      // stick (bound results were never cached under the mesh alone).
      scene.sync(emptyDoc)
      const undoneObject = scene.getPartObject(part.id)!
      expect(undoneObject).not.toBe(editedObject)
      expect(undoneObject.derived.materials[0]!.baseColor).toEqual(baseColor)
      expect(editedDispose).toHaveBeenCalledTimes(1)
      // Picking metadata survives the rebuild.
      expect(undoneObject.object.userData.partId).toBe(part.id)
      expect(undoneObject.derived.triangles[0]!.partId).toBe(part.id)
      expect(undoneObject.derived.faceSpans.map((span) => span.faceId)).toEqual(
        part.mesh.faces.map((face) => face.id),
      )

      // Transform + rename with the same mesh: reuse in place, no disposal.
      const undoneDispose = vi.spyOn(undoneObject.derived.geometry, 'dispose')
      const moved: PartRecord = {
        ...part,
        name: 'Renamed F01',
        position: { x: 5, y: 0, z: 0 },
      }
      scene.sync(createProject({ parts: [moved] }))
      expect(scene.getPartObject(part.id)).toBe(undoneObject)
      expect(undoneObject.part.name).toBe('Renamed F01')
      expect(undoneObject.object.name).toBe('Renamed F01')
      expect(undoneObject.object.matrix.elements[12]).toBeCloseTo(5)
      expect(undoneObject.derived.materials[0]!.baseColor).toEqual(baseColor)
      expect(undoneDispose).not.toHaveBeenCalled()

      // One-face edit on a replaced mesh: rebuild, dispose previous,
      // edited face carries the new colour, picking ids intact.
      const faceEdited: PartRecord = {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face, index) =>
            index === 0
              ? { ...face, baseColor: [0, 255, 0, 255] as [number, number, number, number] }
              : face,
          ),
        },
      }
      scene.sync(createProject({ parts: [faceEdited] }))
      const faceObject = scene.getPartObject(part.id)!
      expect(faceObject).not.toBe(undoneObject)
      expect(undoneDispose).toHaveBeenCalledTimes(1)
      expect(
        faceObject.derived.faceSpans.find(
          (span) => span.faceId === part.mesh.faces[0]!.id,
        )!.baseColor,
      ).toEqual([0, 255, 0, 255])
      expect(faceObject.object.userData.partId).toBe(part.id)
      expect(faceObject.derived.triangles[0]!.faceId).toBe(
        part.mesh.faces[0]!.id,
      )
    } finally {
      scene.dispose()
    }
  })
})

describe('material-bound render keys (F02)', () => {
  function boundBoxPart(materialId = 'steel'): PartRecord {
    const box = boxPart('part-f02')
    return {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face) => ({ ...face, materialId })),
      },
    }
  }

  const steelBase: MaterialRecord = {
    id: 'steel',
    name: 'Steel',
    color: [100, 110, 120, 255],
    emissive: [1, 0.5, 0.25],
  }
  const copperBase: MaterialRecord = {
    id: 'copper',
    name: 'Copper',
    color: [180, 90, 40, 255],
  }

  it('busts the key independently for metallic, roughness and emissiveStrength', () => {
    const part = boundBoxPart()
    const base = partRenderKey(part, [steelBase])
    // Explicit defaults resolve to the same values as absent fields.
    expect(
      partRenderKey(part, [{ ...steelBase, metallic: 0, roughness: 1, emissiveStrength: 1 }]),
    ).toBe(base)
    expect(partRenderKey(part, [{ ...steelBase, metallic: 0.7 }])).not.toBe(base)
    expect(partRenderKey(part, [{ ...steelBase, roughness: 0.3 }])).not.toBe(base)
    expect(partRenderKey(part, [{ ...steelBase, emissiveStrength: 2 }])).not.toBe(base)
    expect(partRenderKey(part, [{ ...steelBase, emissiveStrength: 0 }])).not.toBe(base)
    // The research failing case: all three physical fields together.
    expect(
      partRenderKey(part, [
        { ...steelBase, metallic: 0.7, roughness: 0.3, emissiveStrength: 2 },
      ]),
    ).not.toBe(base)
    // Each field is independent: reverting it restores the base key.
    const metallicOnly = [{ ...steelBase, metallic: 0.7 }]
    expect(partRenderKey(part, metallicOnly)).not.toBe(base)
    expect(partRenderKey(part, [{ ...metallicOnly[0], metallic: 0 }])).toBe(base)
    // Name-only edits and unrelated-material edits keep the key.
    expect(partRenderKey(part, [{ ...steelBase, name: 'Renamed' }])).toBe(base)
    expect(
      partRenderKey(part, [steelBase, { ...copperBase, roughness: 0.2 }]),
    ).toBe(base)
    expect(partRenderKey(part, [{ ...copperBase, roughness: 0.2 }, steelBase])).toBe(
      base,
    )
  })

  it('matches a linear-resolver oracle across many named materials', () => {
    const part = boundBoxPart('target')
    const fillers: MaterialRecord[] = Array.from({ length: 64 }, (_, index) => ({
      id: `filler-${index}`,
      name: `Filler ${index}`,
      color: [index, 0, 0, 255],
    }))
    const target: MaterialRecord = {
      id: 'target',
      name: 'Target',
      color: [10, 20, 30, 255],
      emissive: [0.5, 0.25, 0],
    }
    // Oracle: expected derived physical values resolved by a plain
    // linear scan (first matching id wins), independent of any index.
    const oracle = (materials: readonly MaterialRecord[]) => {
      const record = materials.find((m) => m.id === 'target')
      return {
        metallic: record?.metallic ?? 0,
        roughness: record?.roughness ?? 1,
        emissiveStrength: record?.emissiveStrength ?? 1,
      }
    }
    const variants: MaterialRecord[][] = [
      [...fillers, target],
      [target, ...fillers],
      [...fillers.slice(0, 32), { ...target, metallic: 1 }, ...fillers.slice(32)],
      [...fillers, { ...target, roughness: 0 }],
      [...fillers, { ...target, emissiveStrength: 32 }],
      // Duplicate id: the first record wins (existing precedence).
      [{ ...target, metallic: 0.25 }, ...fillers, { ...target, metallic: 0.75 }],
    ]
    const keys = variants.map((materials) => partRenderKey(part, materials))
    const infos = variants.map(
      (materials) => derivePartGeometry(part, materials).materials[0]!,
    )
    variants.forEach((materials, index) => {
      const info = infos[index]!
      expect({
        metallic: info.metallic,
        roughness: info.roughness,
        emissiveStrength: info.emissiveStrength,
      }).toEqual(oracle(materials))
    })
    // Keys differ exactly where the oracle-resolved values differ.
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
    expect(keys[3]).not.toBe(keys[0])
    expect(keys[4]).not.toBe(keys[0])
    expect(keys[5]).not.toBe(keys[0])
    expect(new Set([keys[2], keys[3], keys[4], keys[5]]).size).toBe(4)
  })

  it('DocumentScene refreshes only the affected part per physical field, incl. deletion/rebind/undo', () => {
    const steelPart = boundBoxPart('steel')
    const box = boxPart('part-f02-copper')
    const copperPart: PartRecord = {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face) => ({ ...face, materialId: 'copper' })),
      },
    }
    const scene = new DocumentScene()
    try {
      const doc = (materials: MaterialRecord[]) =>
        createProject({ parts: [steelPart, copperPart], materials })
      scene.sync(doc([steelBase, copperBase]))
      let copperObject = scene.getPartObject(copperPart.id)!
      let steelObject = scene.getPartObject(steelPart.id)!
      const expectSteel = (expected: Partial<MaterialRecord>) => {
        const info = steelObject.derived.materials[0]!
        expect(info.metallic).toBe(expected.metallic ?? 0)
        expect(info.roughness).toBe(expected.roughness ?? 1)
        expect(info.emissiveStrength).toBe(expected.emissiveStrength ?? 1)
        expect(scene.getPartObject(copperPart.id)).toBe(copperObject)
      }
      expectSteel({})

      // Roughness only.
      let prior = steelObject
      const priorDispose = vi.spyOn(prior.derived.geometry, 'dispose')
      scene.sync(doc([{ ...steelBase, roughness: 0.3 }, copperBase]))
      steelObject = scene.getPartObject(steelPart.id)!
      expect(steelObject).not.toBe(prior)
      expect(priorDispose).toHaveBeenCalledTimes(1)
      expectSteel({ roughness: 0.3 })

      // Emission strength only (steel carries an emissive triple).
      prior = steelObject
      scene.sync(doc([{ ...steelBase, roughness: 0.3, emissiveStrength: 2 }, copperBase]))
      steelObject = scene.getPartObject(steelPart.id)!
      expect(steelObject).not.toBe(prior)
      expectSteel({ roughness: 0.3, emissiveStrength: 2 })

      // Metallic only.
      prior = steelObject
      scene.sync(
        doc([{ ...steelBase, roughness: 0.3, emissiveStrength: 2, metallic: 0.7 }, copperBase]),
      )
      steelObject = scene.getPartObject(steelPart.id)!
      expect(steelObject).not.toBe(prior)
      expectSteel({ roughness: 0.3, emissiveStrength: 2, metallic: 0.7 })

      // Editing only the copper record refreshes copper only; steel's
      // equal-valued clone still resolves to the same render key.
      const copperEdited: MaterialRecord = { ...copperBase, roughness: 0.9 }
      prior = steelObject
      scene.sync(
        doc([
          { ...steelBase, roughness: 0.3, emissiveStrength: 2, metallic: 0.7 },
          copperEdited,
        ]),
      )
      expect(scene.getPartObject(steelPart.id)).toBe(prior)
      expect(scene.getPartObject(copperPart.id)).not.toBe(copperObject)
      copperObject = scene.getPartObject(copperPart.id)!

      // Deleting steel: dangling id falls back to face baseColor/defaults.
      prior = scene.getPartObject(steelPart.id)!
      scene.sync(doc([copperEdited]))
      steelObject = scene.getPartObject(steelPart.id)!
      expect(steelObject).not.toBe(prior)
      expectSteel({})
      expect(steelObject.derived.materials[0]!.baseColor).toEqual(
        steelPart.mesh.faces[0]!.baseColor,
      )

      // Undo-style restore of the original steel record object: steel
      // values return (no stale fallback), and the sibling built from
      // the still-current copper record object is untouched.
      scene.sync(doc([steelBase, copperEdited]))
      expectSteel({})
      expect(scene.getPartObject(copperPart.id)).toBe(copperObject)
    } finally {
      scene.dispose()
    }
  })

  it('rebinding faces to another material and back resolves each binding', () => {
    const box = boxPart('part-f02-rebind')
    const withMaterial = (materialId: string): PartRecord => ({
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face) => ({ ...face, materialId })),
      },
    })
    const materials = [steelBase, copperBase]
    const steelKey = partRenderKey(withMaterial('steel'), materials)
    const copperKey = partRenderKey(withMaterial('copper'), materials)
    expect(copperKey).not.toBe(steelKey)
    expect(
      derivePartGeometry(withMaterial('copper'), materials).materials[0]!.baseColor,
    ).toEqual(copperBase.color)
    // Back to steel on a fresh mesh object: the steel key returns.
    expect(partRenderKey(withMaterial('steel'), materials)).toBe(steelKey)
  })

  it('unchanged bound keys perform zero full fingerprints, incl. replaced arrays', () => {
    const part = boundBoxPart('steel')
    const fillers: MaterialRecord[] = Array.from({ length: 64 }, (_, index) => ({
      id: `filler-${index}`,
      name: `Filler ${index}`,
      color: [index, 0, 0, 255],
    }))
    const materials = [...fillers, steelBase]
    const fingerprints = () => partRenderKeyStats.fullFingerprints
    const builds = () => materialIndexStats.builds

    const f0 = fingerprints()
    const baseKey = partRenderKey(part, materials)
    expect(fingerprints() - f0).toBe(1)

    // Same list identity: cache hit, no fingerprint, no index rebuild.
    const hits0 = partRenderKeyStats.boundCacheHits
    const builds0 = builds()
    expect(partRenderKey(part, materials)).toBe(baseKey)
    expect(fingerprints() - f0).toBe(1)
    expect(partRenderKeyStats.boundCacheHits - hits0).toBe(1)
    expect(builds() - builds0).toBe(0)

    // Replaced array holding the same record objects: one index build
    // for the new list, still zero fingerprints.
    expect(partRenderKey(part, [...materials])).toBe(baseKey)
    expect(fingerprints() - f0).toBe(1)
    expect(builds() - builds0).toBe(1)

    // Reordered list / unrelated record replaced: bound record identity
    // unchanged, so no fingerprint for this part.
    expect(partRenderKey(part, [steelBase, ...fillers])).toBe(baseKey)
    expect(
      partRenderKey(part, [
        { ...fillers[0]!, roughness: 0.1 },
        ...fillers.slice(1),
        steelBase,
      ]),
    ).toBe(baseKey)
    expect(fingerprints() - f0).toBe(1)

    // A bound edit recomputes exactly once; returning to the original
    // record objects hits the retained entry (undo without stale data).
    const edited = [...fillers, { ...steelBase, roughness: 0.3 }]
    const editedKey = partRenderKey(part, edited)
    expect(editedKey).not.toBe(baseKey)
    expect(fingerprints() - f0).toBe(2)
    expect(partRenderKey(part, materials)).toBe(baseKey)
    expect(fingerprints() - f0).toBe(2)

    // The per-mesh bound cache is bounded: cycling through more than
    // four distinct bound records evicts the oldest, which then
    // recomputes once — with the correct key.
    for (const roughness of [0.2, 0.4, 0.6, 0.8]) {
      partRenderKey(part, [...fillers, { ...steelBase, roughness }])
    }
    const fEvict = fingerprints()
    expect(partRenderKey(part, materials)).toBe(baseKey)
    expect(fingerprints() - fEvict).toBe(1)
  })
})

describe('texture replacement and preview invalidation (F03)', () => {
  function mappedPlaneFor(id: string, textureId: string): PartRecord {
    const plane = createPart({
      id,
      name: id,
      mesh: createPlaneMesh({ idPrefix: id }),
    })
    const face = plane.mesh.faces[0]!
    const mappedFace: MappedFace = {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: face.baseColor,
      textureId,
      slot: 0,
      uvs: face.vertexIds.map((_, index) => ({
        u: face.vertexIds.length > 1 ? index / (face.vertexIds.length - 1) : 0,
        v: 0,
      })),
    }
    return {
      ...plane,
      mesh: { vertices: plane.mesh.vertices, faces: [mappedFace] },
    }
  }

  function pageRecord(
    id: string,
    width = 2,
    height = 2,
    seed = 1,
  ): TextureRecord {
    const pixels = new Uint8Array(width * height * 4)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] =
        index % 4 === 3 ? 255 : (seed * 37 + index * 13) % 256
    }
    return { id, ownerPartId: 'a-0', width, height, pixels }
  }

  function previewTexture(seed = 9, width = 2, height = 2): THREE.DataTexture {
    const pixels = new Uint8Array(width * height * 4)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] =
        index % 4 === 3 ? 255 : (seed * 53 + index * 7) % 256
    }
    const texture = new THREE.DataTexture(
      pixels,
      width,
      height,
      THREE.RGBAFormat,
    )
    texture.needsUpdate = true
    return texture
  }

  function makeFixture() {
    const pageA = pageRecord('page-a', 2, 2, 1)
    const pageB = pageRecord('page-b', 2, 2, 2)
    const pageLate = pageRecord('page-late', 2, 2, 3)
    const a = Array.from({ length: 8 }, (_, i) =>
      mappedPlaneFor(`a-${i}`, 'page-a'),
    )
    const b = [mappedPlaneFor('b-0', 'page-b'), mappedPlaneFor('b-1', 'page-b')]
    const late = mappedPlaneFor('late-0', 'page-late')
    const solids = [boxPart('solid-0'), boxPart('solid-1')]
    const parts = [...a, ...b, late, ...solids]
    const doc = (
      textures: TextureRecord[] = [pageA, pageB],
      docParts: PartRecord[] = parts,
    ) => createProject({ parts: docParts, textures })
    return {
      pageA,
      pageB,
      pageLate,
      a,
      b,
      late,
      solids,
      parts,
      doc,
      aIds: a.map((part) => part.id),
      bIds: b.map((part) => part.id),
      solidIds: solids.map((part) => part.id),
    }
  }

  const mapOf = (partObject: PartObject): THREE.Texture | null =>
    ((partObject.materials[0] as THREE.ShaderMaterial).uniforms?.uMap
      ?.value as THREE.Texture | undefined) ??
    (partObject.materials[0] as THREE.MeshBasicMaterial).map ??
    (partObject.materials[0] as THREE.MeshLambertMaterial).map ??
    null

  const snapshotOf = (scene: DocumentScene, parts: PartRecord[]) =>
    new Map(parts.map((part) => [part.id, scene.getPartObject(part.id)]))

  const replacedIds = (
    scene: DocumentScene,
    before: ReadonlyMap<string, PartObject | undefined>,
    parts: PartRecord[],
  ) =>
    parts
      .filter(
        (part) =>
          before.get(part.id) !== undefined &&
          scene.getPartObject(part.id) !== before.get(part.id),
      )
      .map((part) => part.id)

  function spyDisposes(scene: DocumentScene, ids: readonly string[]) {
    const spies = new Map<
      string,
      { geometry: ReturnType<typeof vi.spyOn>; material: ReturnType<typeof vi.spyOn> }
    >()
    for (const id of ids) {
      const partObject = scene.getPartObject(id)
      if (partObject !== undefined) {
        spies.set(id, {
          geometry: vi.spyOn(partObject.derived.geometry, 'dispose'),
          material: vi.spyOn(partObject.materials[0]!, 'dispose'),
        })
      }
    }
    return spies
  }

  const expectDisposeTimes = (
    spies: ReturnType<typeof spyDisposes>,
    ids: readonly string[],
    times: number,
  ) => {
    for (const id of ids) {
      expect(spies.get(id)?.geometry, `geometry ${id}`).toHaveBeenCalledTimes(
        times,
      )
      expect(spies.get(id)?.material, `material ${id}`).toHaveBeenCalledTimes(
        times,
      )
    }
  }

  it('ship probe: one page-a override rebuilds only its 8 consumers, disposes nothing else', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const preview = previewTexture(11)
    try {
      scene.sync(fixture.doc())
      const before = snapshotOf(scene, fixture.parts)
      const docBTexture = mapOf(scene.getPartObject('b-0')!)
      const docBDispose = vi.spyOn(docBTexture!, 'dispose')
      const spies = spyDisposes(
        scene,
        fixture.parts.map((part) => part.id),
      )
      const previewDispose = vi.spyOn(preview, 'dispose')
      const createdBefore = textureCacheStats.created

      scene.setPreviewOverrides(new Map([['page-a', preview]]))
      scene.sync(fixture.doc())

      // Preview rebuilds create no document GPU textures.
      expect(textureCacheStats.created).toBe(createdBefore)

      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expectDisposeTimes(spies, fixture.aIds, 1)
      expectDisposeTimes(
        spies,
        [...fixture.bIds, fixture.late.id, ...fixture.solidIds],
        0,
      )
      for (const id of fixture.aIds) {
        expect(mapOf(scene.getPartObject(id)!)).toBe(preview)
      }
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(docBTexture)
      expect(mapOf(scene.getPartObject('solid-0')!)).toBeNull()
      expect(previewDispose).not.toHaveBeenCalled()
      expect(docBDispose).not.toHaveBeenCalled()
    } finally {
      scene.dispose()
      preview.dispose()
    }
  })

  it('preview start/replacement/clear rebuilds consumers only and restores the document image', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const preview1 = previewTexture(21)
    const preview2 = previewTexture(22)
    try {
      scene.sync(fixture.doc())
      const docATexture = mapOf(scene.getPartObject('a-0')!)!
      const docAData = [...((docATexture.image as { data: Uint8Array }).data)]
      const preview1Dispose = vi.spyOn(preview1, 'dispose')
      const preview2Dispose = vi.spyOn(preview2, 'dispose')
      const others = [...fixture.bIds, fixture.late.id, ...fixture.solidIds]

      // Start.
      let before = snapshotOf(scene, fixture.parts)
      let spies = spyDisposes(scene, fixture.aIds)
      scene.setPreviewOverrides(new Map([['page-a', preview1]]))
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expectDisposeTimes(spies, fixture.aIds, 1)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview1)

      // Replacement.
      before = snapshotOf(scene, fixture.parts)
      spies = spyDisposes(scene, fixture.aIds)
      scene.setPreviewOverrides(new Map([['page-a', preview2]]))
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expectDisposeTimes(spies, fixture.aIds, 1)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview2)
      expect(preview1Dispose).not.toHaveBeenCalled()

      // Clear restores the original document texture instance and pixels.
      before = snapshotOf(scene, fixture.parts)
      spies = spyDisposes(scene, fixture.aIds)
      const otherBefore = new Map(others.map((id) => [id, scene.getPartObject(id)]))
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expectDisposeTimes(spies, fixture.aIds, 1)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(docATexture)
      expect([...((docATexture.image as { data: Uint8Array }).data)]).toEqual(docAData)
      for (const id of others) {
        expect(scene.getPartObject(id)).toBe(otherBefore.get(id))
      }
      expect(preview1Dispose).not.toHaveBeenCalled()
      expect(preview2Dispose).not.toHaveBeenCalled()

      // Scene disposal releases current parts once, never caller previews.
      const currentSpies = spyDisposes(scene, fixture.aIds)
      scene.dispose()
      expectDisposeTimes(currentSpies, fixture.aIds, 1)
      expect(preview1Dispose).not.toHaveBeenCalled()
      expect(preview2Dispose).not.toHaveBeenCalled()
    } finally {
      preview1.dispose()
      preview2.dispose()
    }
  })

  it('multiple preview changes before one sync coalesce to their net effect', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const preview1 = previewTexture(31)
    const preview2 = previewTexture(32)
    const preview3 = previewTexture(33)
    try {
      scene.sync(fixture.doc())

      // Start then replace before any sync: one rebuild, latest wins.
      let before = snapshotOf(scene, fixture.parts)
      let spies = spyDisposes(scene, fixture.aIds)
      scene.setPreviewOverrides(new Map([['page-a', preview1]]))
      scene.setPreviewOverrides(new Map([['page-a', preview2]]))
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expectDisposeTimes(spies, fixture.aIds, 1)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview2)

      // Replace then return to the synced instance: net no change.
      before = snapshotOf(scene, fixture.parts)
      spies = spyDisposes(scene, fixture.aIds)
      scene.setPreviewOverrides(new Map([['page-a', preview3]]))
      scene.setPreviewOverrides(new Map([['page-a', preview2]]))
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])
      expectDisposeTimes(spies, fixture.aIds, 0)

      // Clear then restore the synced instance: net no change.
      scene.setPreviewOverrides(new Map())
      scene.setPreviewOverrides(new Map([['page-a', preview2]]))
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])

      // Clear for real, sync, then start+cancel before sync: net no change.
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc())
      before = snapshotOf(scene, fixture.parts)
      spies = spyDisposes(scene, fixture.aIds)
      scene.setPreviewOverrides(new Map([['page-a', preview1]]))
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc())
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])
      expectDisposeTimes(spies, fixture.aIds, 0)
    } finally {
      scene.dispose()
      preview1.dispose()
      preview2.dispose()
      preview3.dispose()
    }
  })

  it('same-size pixel updates rebuild none, including under an active preview', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const preview = previewTexture(41)
    try {
      scene.sync(fixture.doc())
      const docATexture = mapOf(scene.getPartObject('a-0')!)!
      const beforeData = [...((docATexture.image as { data: Uint8Array }).data)]
      const strokedA: TextureRecord = {
        ...fixture.pageA,
        pixels: pageRecord('page-a', 2, 2, 77).pixels,
      }
      const strokedB: TextureRecord = {
        ...fixture.pageB,
        pixels: pageRecord('page-b', 2, 2, 78).pixels,
      }

      const statsBefore = { ...textureCacheStats }
      let before = snapshotOf(scene, fixture.parts)
      scene.sync(fixture.doc([strokedA, strokedB]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])
      // Two same-size rewrites uploaded in place; no texture created.
      expect(textureCacheStats.created).toBe(statsBefore.created)
      expect(textureCacheStats.inPlaceUpdates).toBe(
        statsBefore.inPlaceUpdates + 2,
      )
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(docATexture)
      expect([...((docATexture.image as { data: Uint8Array }).data)]).not.toEqual(beforeData)

      // Under an active preview the document stroke is shadowed: still none.
      scene.setPreviewOverrides(new Map([['page-a', preview]]))
      scene.sync(fixture.doc([strokedA, strokedB]))
      before = snapshotOf(scene, fixture.parts)
      const strokedAgain: TextureRecord = {
        ...strokedA,
        pixels: pageRecord('page-a', 2, 2, 79).pixels,
      }
      scene.sync(fixture.doc([strokedAgain, strokedB]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])
      expect(textureCacheStats.inPlaceUpdates).toBe(
        statsBefore.inPlaceUpdates + 3,
      )
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview)
    } finally {
      scene.dispose()
      preview.dispose()
    }
  })

  it('page resize, removal and late addition rebuild only their consumers', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const previewA = previewTexture(51)
    try {
      scene.sync(fixture.doc())
      expect(mapOf(scene.getPartObject('late-0')!)).toBeNull()

      // Resize page-b: only b consumers rebuild; old GPU texture disposed.
      const oldBTexture = mapOf(scene.getPartObject('b-0')!)!
      const oldBDispose = vi.spyOn(oldBTexture, 'dispose')
      const resizedB = pageRecord('page-b', 3, 1, 52)
      let before = snapshotOf(scene, fixture.parts)
      scene.sync(fixture.doc([fixture.pageA, resizedB]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.bIds)
      expect(oldBDispose).toHaveBeenCalledTimes(1)
      const resizedTexture = mapOf(scene.getPartObject('b-0')!)!
      expect(resizedTexture).not.toBe(oldBTexture)
      expect((resizedTexture.image as { width: number }).width).toBe(3)
      const resizedDispose = vi.spyOn(resizedTexture, 'dispose')

      // Removal of page-b: consumers rebuild with no map; texture disposed.
      before = snapshotOf(scene, fixture.parts)
      scene.sync(fixture.doc([fixture.pageA]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.bIds)
      expect(mapOf(scene.getPartObject('b-0')!)).toBeNull()
      expect(resizedDispose).toHaveBeenCalledTimes(1)

      // Late addition of page-late: only its consumer rebuilds.
      before = snapshotOf(scene, fixture.parts)
      scene.sync(fixture.doc([fixture.pageA, fixture.pageLate]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual([fixture.late.id])
      expect(mapOf(scene.getPartObject('late-0')!)).not.toBeNull()

      // Resize under an active preview is shadowed (no rebuild); clearing
      // the preview then binds the resized document texture once.
      scene.setPreviewOverrides(new Map([['page-a', previewA]]))
      scene.sync(fixture.doc([fixture.pageA, fixture.pageLate]))
      before = snapshotOf(scene, fixture.parts)
      const resizedA = pageRecord('page-a', 4, 4, 53)
      scene.sync(fixture.doc([resizedA, fixture.pageLate]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual([])
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(previewA)
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc([resizedA, fixture.pageLate]))
      expect(replacedIds(scene, before, fixture.parts)).toEqual(fixture.aIds)
      expect((mapOf(scene.getPartObject('a-0')!)!.image as { width: number }).width).toBe(4)
    } finally {
      scene.dispose()
      previewA.dispose()
    }
  })

  it('hidden consumers adopt preview/resize on reveal without rebuilding visible siblings', () => {
    const fixture = makeFixture()
    const scene = new DocumentScene()
    const preview = previewTexture(61)
    try {
      scene.sync(fixture.doc())
      const originalA0 = scene.getPartObject('a-0')!
      const originalA0Dispose = vi.spyOn(originalA0.derived.geometry, 'dispose')

      scene.setHiddenPartIds(new Set(['a-0', 'b-0']))
      scene.sync(fixture.doc())
      expect(scene.getPartObject('a-0')).toBeUndefined()
      expect(scene.getPartObject('b-0')).toBeUndefined()
      expect(originalA0Dispose).toHaveBeenCalledTimes(1)

      // Preview page-a and resize page-b while a-0/b-0 are hidden.
      const resizedB = pageRecord('page-b', 3, 1, 62)
      scene.setPreviewOverrides(new Map([['page-a', preview]]))
      const visibleBefore = snapshotOf(scene, fixture.parts)
      scene.sync(fixture.doc([fixture.pageA, resizedB]))
      expect(scene.getPartObject('a-0')).toBeUndefined()
      expect(mapOf(scene.getPartObject('a-1')!)).toBe(preview)
      expect(
        (mapOf(scene.getPartObject('b-1')!)!.image as { width: number }).width,
      ).toBe(3)
      expect(scene.getPartObject('solid-0')).toBe(visibleBefore.get('solid-0'))

      // Reveal: fresh objects bind current textures; siblings untouched.
      const beforeReveal = snapshotOf(scene, fixture.parts)
      scene.setHiddenPartIds(new Set())
      scene.sync(fixture.doc([fixture.pageA, resizedB]))
      expect(scene.getPartObject('a-0')).toBeDefined()
      expect(scene.getPartObject('a-0')).not.toBe(originalA0)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview)
      expect(
        (mapOf(scene.getPartObject('b-0')!)!.image as { width: number }).width,
      ).toBe(3)
      for (const part of fixture.parts) {
        if (part.id === 'a-0' || part.id === 'b-0') continue
        expect(
          scene.getPartObject(part.id),
          `unchanged on reveal: ${part.id}`,
        ).toBe(beforeReveal.get(part.id))
      }
      expect(originalA0Dispose).toHaveBeenCalledTimes(1)
    } finally {
      scene.dispose()
      preview.dispose()
    }
  })

  it('TextureCache tracks added/resized/removed ids since last clear, preserving its boolean', () => {
    const cache = new TextureCache()
    const a = pageRecord('page-a', 2, 2, 71)
    const b = pageRecord('page-b', 2, 2, 72)
    const statsBefore = { ...textureCacheStats }
    try {
      expect(cache.sync([a, b])).toBe(true)
      expect(textureCacheStats.created - statsBefore.created).toBe(2)
      expect(new Set(cache.changedTextureIds())).toEqual(
        new Set(['page-a', 'page-b']),
      )
      cache.clearChangedTextureIds()

      // Unchanged record objects: no replacement, nothing pending.
      expect(cache.sync([a, b])).toBe(false)
      expect(cache.changedTextureIds().size).toBe(0)

      // Same-size stroke: in place, still nothing pending.
      const textureA = cache.get('page-a')!
      const strokedA: TextureRecord = {
        ...a,
        pixels: pageRecord('page-a', 2, 2, 73).pixels,
      }
      expect(cache.sync([strokedA, b])).toBe(false)
      expect(cache.get('page-a')).toBe(textureA)
      expect(cache.changedTextureIds().size).toBe(0)
      expect(textureCacheStats.inPlaceUpdates - statsBefore.inPlaceUpdates).toBe(1)
      expect(textureCacheStats.created - statsBefore.created).toBe(2)

      // Resize then removal accumulate until cleared.
      const resizedA = pageRecord('page-a', 3, 1, 74)
      expect(cache.sync([resizedA, b])).toBe(true)
      expect(textureCacheStats.created - statsBefore.created).toBe(3)
      expect(textureCacheStats.disposed - statsBefore.disposed).toBe(1)
      expect(cache.sync([resizedA])).toBe(true)
      expect(textureCacheStats.disposed - statsBefore.disposed).toBe(2)
      expect(new Set(cache.changedTextureIds())).toEqual(
        new Set(['page-a', 'page-b']),
      )
      cache.clearChangedTextureIds()
      expect(cache.sync([])).toBe(true)
      expect(new Set(cache.changedTextureIds())).toEqual(new Set(['page-a']))

      cache.dispose()
      expect(cache.changedTextureIds().size).toBe(0)
      expect(cache.get('page-a')).toBeNull()
    } finally {
      cache.dispose()
    }
  })
})

describe('DocumentScene shared texture consumers (l5j.3)', () => {
  function pageTexture(
    id: string,
    options: {
      width?: number
      height?: number
      seed?: number
      ownerPartId?: string
    } = {},
  ): TextureRecord {
    const {
      width = 2,
      height = 2,
      seed = 1,
      ownerPartId = 'a-0',
    } = options
    const pixels = new Uint8Array(width * height * 4)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = index % 4 === 3 ? 255 : (seed * 41 + index * 17) % 256
    }
    return { id, ownerPartId, width, height, pixels }
  }

  function mappedPlaneFor(id: string, textureId: string): PartRecord {
    const plane = createPart({
      id,
      name: id,
      mesh: createPlaneMesh({ idPrefix: id }),
    })
    const face = plane.mesh.faces[0]!
    const mappedFace: MappedFace = {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: face.baseColor,
      textureId,
      slot: 0,
      uvs: face.vertexIds.map((_, index) => ({
        u: face.vertexIds.length > 1 ? index / (face.vertexIds.length - 1) : 0,
        v: 0,
      })),
    }
    return {
      ...plane,
      mesh: { vertices: plane.mesh.vertices, faces: [mappedFace] },
    }
  }

  function previewTexture(seed: number): THREE.DataTexture {
    const pixels = new Uint8Array(2 * 2 * 4)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = index % 4 === 3 ? 255 : (seed * 53 + index * 7) % 256
    }
    const texture = new THREE.DataTexture(pixels, 2, 2, THREE.RGBAFormat)
    texture.needsUpdate = true
    return texture
  }

  const mapOf = (partObject: PartObject): THREE.Texture | null =>
    ((partObject.materials[0] as THREE.ShaderMaterial).uniforms?.uMap
      ?.value as THREE.Texture | undefined) ??
    (partObject.materials[0] as THREE.MeshBasicMaterial).map ??
    (partObject.materials[0] as THREE.MeshLambertMaterial).map ??
    null

  const dataOf = (texture: THREE.Texture): number[] => [
    ...((texture as THREE.DataTexture).image.data as Uint8Array),
  ]

  function sharedFixture() {
    // page-a and page-b carry identical bytes under different ids and
    // owners: independent editable records, one compatible payload.
    const pageA = pageTexture('page-a')
    const pageB = pageTexture('page-b', { ownerPartId: 'b-0' })
    const a = mappedPlaneFor('a-0', 'page-a')
    const b = mappedPlaneFor('b-0', 'page-b')
    const solid = boxPart('solid-0')
    const doc = (
      textures: TextureRecord[] = [pageA, pageB],
      parts: PartRecord[] = [a, b, solid],
    ) => createProject({ parts, textures })
    return { pageA, pageB, a, b, solid, doc }
  }

  it('rebinds only preview consumers and restores the shared allocation on cancel', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    const preview1 = previewTexture(11)
    const preview2 = previewTexture(12)
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)
      expect(scene.textureAllocations().distinctTextures).toBe(1)
      const statsBefore = { ...textureCacheStats }
      const a0 = scene.getPartObject('a-0')!
      const b0 = scene.getPartObject('b-0')!

      // Start: only the previewed page's consumer rebuilds, no document
      // allocation is created or detached for the sibling.
      scene.setPreviewOverrides(new Map([['page-a', preview1]]))
      scene.sync(fixture.doc())
      expect(scene.getPartObject('a-0')).not.toBe(a0)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview1)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)
      expect(textureCacheStats.created).toBe(statsBefore.created)

      // Replacement keeps the document storage untouched.
      const a1 = scene.getPartObject('a-0')!
      scene.setPreviewOverrides(new Map([['page-a', preview2]]))
      scene.sync(fixture.doc())
      expect(scene.getPartObject('a-0')).not.toBe(a1)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview2)
      expect(scene.getPartObject('b-0')).toBe(b0)

      // Cancellation returns to the same shared instance and pixels.
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc())
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(shared)
      expect(dataOf(shared)).not.toHaveLength(0)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(textureCacheStats.created).toBe(statsBefore.created)
      expect(textureCacheStats.disposed).toBe(statsBefore.disposed)
      expect(scene.textureAllocations().distinctTextures).toBe(1)
    } finally {
      scene.dispose()
      preview1.dispose()
      preview2.dispose()
    }
  })

  it('adopts the current shared binding when a hidden consumer is revealed', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      const a0 = scene.getPartObject('a-0')!

      // Hide b-0, then edit page-b: copy-on-write detaches it from the
      // shared allocation while the visible a-0 keeps the original.
      scene.setHiddenPartIds(new Set(['b-0']))
      scene.sync(fixture.doc())
      expect(scene.getPartObject('b-0')).toBeUndefined()
      const editedB: TextureRecord = {
        ...fixture.pageB,
        pixels: pageTexture('page-b', { seed: 6 }).pixels,
      }
      scene.sync(fixture.doc([fixture.pageA, editedB]))
      expect(scene.getPartObject('a-0')).toBe(a0)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(shared)

      // Reveal: the fresh object binds the edited page's own storage.
      scene.setHiddenPartIds(new Set())
      scene.sync(fixture.doc([fixture.pageA, editedB]))
      const revealed = mapOf(scene.getPartObject('b-0')!)!
      expect(revealed).not.toBe(shared)
      expect(dataOf(revealed)).not.toEqual(dataOf(shared))
      expect(dataOf(revealed)).toHaveLength(editedB.pixels.length)
      expect(scene.getPartObject('a-0')).toBe(a0)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(shared)
    } finally {
      scene.dispose()
    }
  })

  it('re-dedupes a painted shared page across undo and redo', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      const a0 = scene.getPartObject('a-0')!
      const b0 = scene.getPartObject('b-0')!

      const painted: TextureRecord = {
        ...fixture.pageA,
        pixels: pageTexture('page-a', { seed: 9 }).pixels,
      }
      scene.sync(fixture.doc([painted, fixture.pageB]))
      const afterPaint = scene.getPartObject('a-0')!
      expect(afterPaint).not.toBe(a0)
      expect(mapOf(afterPaint)).not.toBe(shared)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)

      // Undo restores the original record object: the byte-equal storage
      // is shared again without touching the sibling.
      scene.sync(fixture.doc([fixture.pageA, fixture.pageB]))
      expect(scene.getPartObject('a-0')).not.toBe(afterPaint)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(shared)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(scene.textureAllocations().distinctTextures).toBe(1)

      // Redo detaches again, sibling still untouched.
      const undone = scene.getPartObject('a-0')!
      scene.sync(fixture.doc([painted, fixture.pageB]))
      expect(scene.getPartObject('a-0')).not.toBe(undone)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)
    } finally {
      scene.dispose()
    }
  })

  it('keeps pending binding changes through a failed sync and retries them', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      const a0 = scene.getPartObject('a-0')!
      const b0 = scene.getPartObject('b-0')!

      // A part whose mesh getter throws exactly once, placed before the
      // changed page's consumer so the sync aborts mid-scene.
      const solid = boxPart('bomb-0')
      let armed = true
      const bomb: PartRecord = {
        ...solid,
        get mesh(): Mesh {
          if (armed) {
            armed = false
            throw new Error('sync boom')
          }
          return solid.mesh
        },
      }
      const painted: TextureRecord = {
        ...fixture.pageA,
        pixels: pageTexture('page-a', { seed: 9 }).pixels,
      }
      const failing = fixture.doc(
        [painted, fixture.pageB],
        [fixture.b, bomb, fixture.a, fixture.solid],
      )
      expect(() => scene.sync(failing)).toThrow('sync boom')
      // The cache already detached page-a, but a-0 was never rebuilt.
      expect(scene.getPartObject('a-0')).toBe(a0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)

      // Retry completes the pending rebind; the unchanged sibling stays.
      scene.sync(failing)
      expect(scene.getPartObject('a-0')).not.toBe(a0)
      expect(mapOf(scene.getPartObject('a-0')!)).not.toBe(shared)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)
    } finally {
      scene.dispose()
    }
  })

  it('masks a shared page edit under a preview, then binds it once on cancel', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    const preview = previewTexture(31)
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      const b0 = scene.getPartObject('b-0')!
      scene.setPreviewOverrides(new Map([['page-a', preview]]))
      scene.sync(fixture.doc())
      const previewedA0 = scene.getPartObject('a-0')!
      expect(mapOf(previewedA0)).toBe(preview)

      // Edit the previewed shared page: the document allocation detaches,
      // but the preview masks it, so no consumer rebuilds and the sibling
      // keeps the untouched original allocation.
      const editedA: TextureRecord = {
        ...fixture.pageA,
        pixels: pageTexture('page-a', { seed: 7 }).pixels,
      }
      scene.sync(fixture.doc([editedA, fixture.pageB]))
      expect(scene.getPartObject('a-0')).toBe(previewedA0)
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview)
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)

      // Cancelling reveals the edited document allocation exactly once;
      // the sibling binds the original allocation unchanged.
      scene.setPreviewOverrides(new Map())
      scene.sync(fixture.doc([editedA, fixture.pageB]))
      const restored = mapOf(scene.getPartObject('a-0')!)!
      expect(restored).not.toBe(preview)
      expect(restored).not.toBe(shared)
      expect(dataOf(restored)).not.toEqual(dataOf(shared))
      expect(scene.getPartObject('b-0')).toBe(b0)
      expect(mapOf(scene.getPartObject('b-0')!)).toBe(shared)
      expect(scene.textureAllocations().distinctTextures).toBe(2)
    } finally {
      scene.dispose()
      preview.dispose()
    }
  })

  it('disposes owned storage once on scene disposal, never external previews', () => {
    const fixture = sharedFixture()
    const scene = new DocumentScene()
    const preview = previewTexture(21)
    try {
      scene.sync(fixture.doc())
      const shared = mapOf(scene.getPartObject('a-0')!)!
      const sharedDispose = vi.spyOn(shared, 'dispose')
      const previewDispose = vi.spyOn(preview, 'dispose')
      scene.setPreviewOverrides(new Map([['page-a', preview]]))
      scene.sync(fixture.doc())
      expect(mapOf(scene.getPartObject('a-0')!)).toBe(preview)
      expect(sharedDispose).not.toHaveBeenCalled()

      scene.dispose()
      expect(sharedDispose).toHaveBeenCalledTimes(1)
      expect(previewDispose).not.toHaveBeenCalled()
      expect(scene.textureAllocations()).toEqual({
        logicalIds: 0,
        distinctTextures: 0,
        sharedIds: 0,
        logicalBytes: 0,
        allocatedBytes: 0,
      })
    } finally {
      preview.dispose()
    }
  })
})

describe('DocumentScene lighting previews (P03)', () => {
  it('previewLightingRig updates uniforms only: no rebuild, no re-fingerprint', () => {
    const scene = new DocumentScene()
    const part = boxPart()
    const committed = baseCommittedPresentation()
    try {
      scene.sync(createProject({ parts: [part], presentation: committed }))
      const partObject = scene.getPartObject(part.id)!
      const material = partObject.materials[0] as THREE.ShaderMaterial
      const geometry = partObject.object.geometry
      expect(material.uniforms.uDirectionalIntensity.value).toBe(2.5)

      const boundsBefore = scene.visibleBounds()
      const boundsVersionBefore = scene.boundsVersion
      const fingerprintsBefore = partRenderKeyStats.fullFingerprints
      const applicationsBefore = lightingPreviewStats.uniformApplications

      scene.previewLightingRig(
        resolveLightingRig({
          directional: {
            color: [255, 255, 255],
            intensity: 0.25,
            direction: { x: 0, y: 1, z: 0 },
          },
          ambient: { color: [255, 255, 255], intensity: 0.5 },
        }),
      )

      expect(material.uniforms.uDirectionalIntensity.value).toBe(0.25)
      expect(material.uniforms.uAmbientIntensity.value).toBe(0.5)
      expect(lightingPreviewStats.uniformApplications).toBe(
        applicationsBefore + 1,
      )
      // Same objects, same geometry, no render-key work, same bounds.
      expect(scene.getPartObject(part.id)).toBe(partObject)
      expect(partObject.object.geometry).toBe(geometry)
      expect(partRenderKeyStats.fullFingerprints).toBe(fingerprintsBefore)
      expect(scene.boundsVersion).toBe(boundsVersionBefore)
      expect(scene.visibleBounds()).toEqual(boundsBefore)

      // Restoring the committed rig is the same uniform-only call.
      scene.previewLightingRig(resolveLightingRig(committed))
      expect(material.uniforms.uDirectionalIntensity.value).toBe(2.5)
      expect(material.uniforms.uAmbientIntensity.value).toBe(0)
    } finally {
      scene.dispose()
    }
  })
})

describe('rest grain transforms (D02)', () => {
  type Vec = { x: number; y: number; z: number }

  function quatYRecord(degrees: number): Transform['rotation'] {
    const quat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      (degrees * Math.PI) / 180,
    )
    return { x: quat.x, y: quat.y, z: quat.z, w: quat.w }
  }

  function nodeTransform(
    position: Vec,
    scale: Vec = { x: 1, y: 1, z: 1 },
    pivot: Vec = { x: 0, y: 0, z: 0 },
  ): Transform {
    return {
      position: { ...position },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { ...scale },
      pivot: { ...pivot },
    }
  }

  /**
   * Part records flatten their transform (position/rotation/scale/pivot are
   * top-level fields, see `createGroup`), so placement overrides those
   * fields directly rather than attaching a nested `transform`.
   */
  function placed(
    part: PartRecord,
    transform: Transform,
    parentGroupId?: string | null,
  ): PartRecord {
    return {
      ...part,
      position: { ...transform.position },
      rotation: { ...transform.rotation },
      scale: { ...transform.scale },
      pivot: { ...transform.pivot },
      ...(parentGroupId === undefined ? {} : { parentGroupId }),
    }
  }

  function mappedBoxPart(
    id: string,
    span: { u0: number; v0: number; u1: number; v1: number },
  ): PartRecord {
    const base = boxPart(id)
    const front = base.mesh.faces.find((face) => face.id === `${id}-face-front`)!
    const mapped: MappedFace = {
      id: front.id,
      vertexIds: [...front.vertexIds],
      baseColor: front.baseColor,
      textureId: 'texture-test',
      slot: 0,
      uvs: [
        { u: span.u0, v: span.v0 },
        { u: span.u1, v: span.v0 },
        { u: span.u1, v: span.v1 },
        { u: span.u0, v: span.v1 },
      ],
    }
    return {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face) =>
          face.id === front.id ? mapped : face,
        ),
      },
    }
  }

  function grainDocument(
    parts: PartRecord[],
    groups: GroupRecord[] = [],
    grain: { cellPx: number; strength: number; bands: number } | null = {
      cellPx: 2,
      strength: 1,
      bands: 3,
    },
  ) {
    return createProject({
      id: 'grain-rest',
      name: 'Grain rest',
      parts,
      groups,
      textures: [textureRecord()],
      presentation: grain === null ? {} : { grain },
    })
  }

  function litMaterial(partObject: PartObject): THREE.ShaderMaterial {
    const material = partObject.materials.find(
      (entry): entry is THREE.ShaderMaterial =>
        entry instanceof THREE.ShaderMaterial,
    )
    expect(material).toBeDefined()
    return material!
  }

  const PANEL_SCALE: Vec = { x: 2, y: 2, z: 0.24 }
  const FRONT_NORMAL: Vec = { x: 0, y: 0, z: 1 }

  it('binds the unposed world matrix (shared lookup) as the rest transform, isolated per part', () => {
    const group = createGroup({
      id: 'grp-rotated',
      name: 'Rotated parent',
      transform: {
        ...nodeTransform({ x: 2, y: 1, z: 0 }, { x: 2, y: 1, z: 2 }),
        rotation: quatYRecord(30),
      },
    })
    const child: PartRecord = placed(
      boxPart('part-child'),
      nodeTransform(
        { x: 0.5, y: 0, z: 0 },
        { x: 1, y: 2, z: 1 },
        { x: 0.25, y: 0, z: 0 },
      ),
      'grp-rotated',
    )
    const document = grainDocument([child], [group])
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const partObject = scene.getPartObject(child.id)!
      const expected = createPartWorldMatrix(child, document)
      expect(partObject.restMatrix.elements).toEqual(expected.elements)

      const uniforms = litMaterial(partObject).uniforms
      expect(uniforms.uRestMatrix.value.elements).toEqual(expected.elements)
      expect(uniforms.uRestNormalMatrix.value.elements).toEqual(
        restTransformNormalMatrix(expected).elements,
      )
      // The part's own uniform objects, not a shared scene-wide matrix.
      expect(uniforms.uRestMatrix.value).toBe(
        partObject.restTransform.uRestMatrix.value,
      )
      expect(uniforms.uGrainProfileActive.value).toBe(1)
    } finally {
      scene.dispose()
    }
  })

  it('aligns phase across a coplanar join regardless of pivot or UV origin', () => {
    const solid: PartRecord = placed(
      boxPart('part-solid'),
      nodeTransform({ x: -1, y: 0, z: 0 }, PANEL_SCALE),
    )
    // Same rest placement as position(1,0,0)/pivot(0) but authored through
    // position(2,0,0) with pivot x=0.5, and painted into a coarse UV span.
    const mapped: PartRecord = placed(
      mappedBoxPart('part-mapped', { u0: 0, v0: 0, u1: 0.125, v1: 0.125 }),
      nodeTransform({ x: 2, y: 0, z: 0 }, PANEL_SCALE, {
        x: 0.5,
        y: 0,
        z: 0,
      }),
    )
    const scene = new DocumentScene()
    try {
      scene.sync(grainDocument([solid, mapped]))
      const solidObject = scene.getPartObject(solid.id)!
      const mappedObject = scene.getPartObject(mapped.id)!

      // Different pivots -> different rest matrices...
      expect(solidObject.restMatrix.elements).not.toEqual(
        mappedObject.restMatrix.elements,
      )
      // ...and isolated per-part uniform objects.
      expect(solidObject.restTransform).not.toBe(mappedObject.restTransform)
      expect(litMaterial(solidObject).uniforms.uRestMatrix.value).not.toBe(
        litMaterial(mappedObject).uniforms.uRestMatrix.value,
      )

      // The shared join edge (rest x=0, front z=0.12) is the same rest
      // point from both parts, at every sampled height.
      for (const localY of [-0.5, -0.25, 0, 0.25, 0.5]) {
        const solidCell = restGrainCellFromLocal(
          solidObject.restMatrix,
          { x: 0.5, y: localY, z: 0.5 },
          FRONT_NORMAL,
        )
        const mappedCell = restGrainCellFromLocal(
          mappedObject.restMatrix,
          { x: -0.5, y: localY, z: 0.5 },
          FRONT_NORMAL,
        )
        expect(mappedCell).toEqual(solidCell)
        expect(solidCell).toEqual({ x: 0, y: Math.floor(localY * 2 * 64) })
        expect(bayer4x4Threshold(mappedCell.x, mappedCell.y)).toBe(
          bayer4x4Threshold(solidCell.x, solidCell.y),
        )
      }

      // Phase is continuous across the join: one local step (1/64) inside
      // either panel moves exactly two world cells (scale 2) from the edge.
      const edge = restGrainCellFromLocal(
        solidObject.restMatrix,
        { x: 0.5, y: 0, z: 0.5 },
        FRONT_NORMAL,
      )
      const solidNear = restGrainCellFromLocal(
        solidObject.restMatrix,
        { x: 0.5 - 1 / 64, y: 0, z: 0.5 },
        FRONT_NORMAL,
      )
      const mappedNear = restGrainCellFromLocal(
        mappedObject.restMatrix,
        { x: -0.5 + 1 / 64, y: 0, z: 0.5 },
        FRONT_NORMAL,
      )
      expect(edge.x - solidNear.x).toBe(2)
      expect(mappedNear.x - edge.x).toBe(2)
    } finally {
      scene.dispose()
    }
  })

  it('repainting/repacking UVs rebuilds the part but not its rest lattice', () => {
    const solid: PartRecord = placed(
      boxPart('part-solid'),
      nodeTransform({ x: -1, y: 0, z: 0 }, PANEL_SCALE),
    )
    const coarse: PartRecord = placed(
      mappedBoxPart('part-mapped', { u0: 0, v0: 0, u1: 0.125, v1: 0.125 }),
      nodeTransform({ x: 1, y: 0, z: 0 }, PANEL_SCALE),
    )
    const repacked: PartRecord = placed(
      mappedBoxPart('part-mapped', {
        u0: 0.4,
        v0: 0.3,
        u1: 0.97,
        v1: 0.9,
      }),
      nodeTransform({ x: 1, y: 0, z: 0 }, PANEL_SCALE),
    )
    const sampleCells = (partObject: PartObject) =>
      [-0.5, -0.25, 0, 0.25, 0.5].map((localY) =>
        restGrainCellFromLocal(
          partObject.restMatrix,
          { x: 0.125, y: localY, z: 0.5 },
          FRONT_NORMAL,
        ),
      )

    const scene = new DocumentScene()
    try {
      scene.sync(grainDocument([solid, coarse]))
      const solidBefore = scene.getPartObject(solid.id)!
      const mappedBefore = scene.getPartObject(coarse.id)!
      const restBefore = mappedBefore.restMatrix.elements.slice()
      const cellsBefore = sampleCells(mappedBefore)

      scene.sync(grainDocument([solid, repacked]))
      const mappedAfter = scene.getPartObject(repacked.id)!

      // UV edit forces a mesh/material rebuild of the mapped part only...
      expect(mappedAfter).not.toBe(mappedBefore)
      expect(scene.getPartObject(solid.id)).toBe(solidBefore)
      // ...while its rest matrix and lattice cells are bit-identical.
      expect(mappedAfter.restMatrix.elements).toEqual(restBefore)
      expect(sampleCells(mappedAfter)).toEqual(cellsBefore)
      expect(litMaterial(mappedAfter).uniforms.uRestMatrix.value.elements).toEqual(
        restBefore,
      )
    } finally {
      scene.dispose()
    }
  })

  it('retains rest through pose, parent (turntable) pivots and lighting previews; refreshes on committed moves', () => {
    const group = createGroup({
      id: 'grp-turn',
      name: 'Turntable parent',
      transform: {
        ...nodeTransform({ x: 3, y: 0, z: 0 }),
        rotation: quatYRecord(10),
      },
    })
    const child: PartRecord = placed(
      boxPart('part-child'),
      nodeTransform({ x: 0.5, y: 0, z: 0 }),
      'grp-turn',
    )
    const mover: PartRecord = placed(
      boxPart('part-mover'),
      nodeTransform({ x: -2, y: 0, z: 0 }),
    )
    const document = grainDocument([child, mover], [group])
    const overrides: PoseOverrideMap = new Map([
      [
        mover.id,
        {
          position: { x: -1, y: 0.5, z: 0 },
          rotation: quatYRecord(35),
        },
      ],
      [
        group.id,
        {
          position: { x: 3, y: 0, z: 0 },
          rotation: quatYRecord(80),
        },
      ],
    ])

    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const moverObject = scene.getPartObject(mover.id)!
      const childObject = scene.getPartObject(child.id)!
      const moverRest = moverObject.restMatrix.elements.slice()
      const childRest = childObject.restMatrix.elements.slice()
      const moverRestUniform = moverObject.restTransform.uRestMatrix
      const moverMaterial = litMaterial(moverObject)
      const posedKey = createPartWorldMatrix(
        mover,
        document,
        overrides,
      ).elements.join(',')

      // Pose playback: posed matrices move, rest anchors stay put.
      scene.applyPose(document, overrides)
      expect(moverObject.transformKey).toBe(posedKey)
      expect(moverObject.restMatrix.elements).toEqual(moverRest)
      expect(childObject.restMatrix.elements).toEqual(childRest)
      expect(moverObject.restTransform.uRestMatrix).toBe(moverRestUniform)
      expect(moverObject.restTransform.uRestMatrix.value.elements).toEqual(
        moverRest,
      )

      // A pose-carrying sync is also rest-retaining.
      scene.sync(document, overrides)
      expect(moverObject.restMatrix.elements).toEqual(moverRest)
      expect(childObject.restMatrix.elements).toEqual(childRest)

      // Lighting previews (P03) change profile uniforms only.
      scene.previewLightingRig(
        resolveLightingRig({
          grain: { cellPx: 2, strength: 0.5, bands: 4 },
        }),
      )
      expect(moverObject.restMatrix.elements).toEqual(moverRest)
      expect(moverObject.restTransform.uRestMatrix.value.elements).toEqual(
        moverRest,
      )
      expect(moverMaterial.uniforms.uGrainProfileActive.value).toBe(1)
      expect(moverMaterial.uniforms.uGrainBands.value).toBe(4)
      expect(moverMaterial.uniforms.uGrainStrength.value).toBe(0.5)

      // Committed reposition: same reused part object/materials, rest
      // refreshed in place to the new committed placement.
      const movedMover: PartRecord = placed(
        mover,
        nodeTransform({ x: 1, y: 0, z: 0 }),
      )
      const movedDocument = grainDocument([child, movedMover], [group])
      scene.sync(movedDocument)
      expect(scene.getPartObject(mover.id)).toBe(moverObject)
      expect(litMaterial(moverObject)).toBe(moverMaterial)
      const expectedRest = createPartWorldMatrix(movedMover, movedDocument)
      expect(moverObject.restMatrix.elements).toEqual(expectedRest.elements)
      expect(moverObject.restMatrix.elements).not.toEqual(moverRest)
      expect(moverObject.restTransform.uRestMatrix).toBe(moverRestUniform)
      expect(moverMaterial.uniforms.uRestMatrix.value.elements).toEqual(
        expectedRest.elements,
      )
      // The unmoved child keeps its rest anchor.
      expect(childObject.restMatrix.elements).toEqual(childRest)
    } finally {
      scene.dispose()
    }
  })

  it('legacy (no grain) and disabled results remain available', () => {
    const part: PartRecord = placed(
      boxPart('part-box'),
      nodeTransform({ x: 0, y: 0, z: 0 }),
    )
    const scene = new DocumentScene()
    try {
      scene.sync(grainDocument([part]))
      const partObject = scene.getPartObject(part.id)!
      const material = litMaterial(partObject)
      const rest = partObject.restMatrix.elements.slice()
      expect(material.uniforms.uGrainProfileActive.value).toBe(1)
      expect(material.uniforms.uDitherEnabled.value).toBe(1)

      // Same transforms, absent profile: legacy path, rest unchanged.
      scene.sync(grainDocument([part], [], null))
      expect(material.uniforms.uGrainProfileActive.value).toBe(0)
      expect(partObject.restMatrix.elements).toEqual(rest)

      // Off toggle wins over an authored profile; re-enabling restores it.
      scene.sync(grainDocument([part]))
      scene.setDitheredLightingEnabled(false)
      expect(material.uniforms.uGrainProfileActive.value).toBe(1)
      expect(material.uniforms.uDitherEnabled.value).toBe(0)
      scene.setDitheredLightingEnabled(true)
      expect(material.uniforms.uDitherEnabled.value).toBe(1)
    } finally {
      scene.dispose()
    }
  })

  it('standalone createPartObject derives rest without poses (document, explicit, or local)', () => {
    const part: PartRecord = placed(
      boxPart('part-box'),
      nodeTransform({ x: 1, y: 2, z: 3 }, { x: 2, y: 1, z: 1 }),
    )
    const document = grainDocument([part])
    const overrides: PoseOverrideMap = new Map([
      [
        part.id,
        {
          position: { x: 9, y: 9, z: 9 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])

    const posed = createPartObject(part, { document, poseOverrides: overrides })
    try {
      expect(posed.object.matrix.elements).toEqual(
        createPartWorldMatrix(part, document, overrides).elements,
      )
      expect(posed.restMatrix.elements).toEqual(
        createPartWorldMatrix(part, document).elements,
      )
    } finally {
      posed.dispose()
    }

    const custom = new THREE.Matrix4().makeTranslation(7, 8, 9)
    const explicit = createPartObject(part, { document, restMatrix: custom })
    try {
      custom.setPosition(0, 0, 0)
      expect(explicit.restMatrix.elements[12]).toBe(7)
      expect(
        litMaterial(explicit).uniforms.uRestMatrix.value.elements[12],
      ).toBe(7)
    } finally {
      explicit.dispose()
    }

    const local = createPartObject(part)
    try {
      expect(local.restMatrix.elements).toEqual(
        createNodeLocalMatrix(part).elements,
      )
    } finally {
      local.dispose()
    }
  })

  it('negative-scale parent mirrors rest positions but keeps plane selection', () => {
    const group = createGroup({
      id: 'grp-mirror',
      name: 'Mirrored parent',
      transform: nodeTransform({ x: 0, y: 0, z: 0 }, { x: -2, y: 1, z: 1 }),
    })
    const child: PartRecord = placed(
      boxPart('part-child'),
      nodeTransform({ x: 1, y: 0, z: 0 }),
      'grp-mirror',
    )
    const scene = new DocumentScene()
    try {
      scene.sync(grainDocument([child], [group]))
      const partObject = scene.getPartObject(child.id)!
      const point = { x: 0.5, y: 0.25, z: 0.5 }
      // Rest point (-3, 0.25, 0.5): front face reads the XY plane...
      expect(
        restGrainCellFromLocal(partObject.restMatrix, point, FRONT_NORMAL),
      ).toEqual({ x: -192, y: 16 })
      // ...and the right face stays X-dominant (ZY) despite the mirror.
      expect(
        restGrainCellFromLocal(partObject.restMatrix, point, {
          x: 1,
          y: 0,
          z: 0,
        }),
      ).toEqual({ x: 32, y: 16 })
    } finally {
      scene.dispose()
    }
  })
})

function baseCommittedPresentation() {
  return {
    directional: {
      color: [255, 255, 255] as [number, number, number],
      intensity: 2.5,
      direction: { x: 6, y: 10, z: 8 },
    },
  }
}

/**
 * l5j.2 instance batching. A homogeneous repeated mesh becomes one
 * InstancedMesh submission while every authored part keeps its own mesh,
 * triangle map, bounds, selection box and transform matrix.
 */
describe('instance batches (l5j.2)', () => {
  /** A grid of unit boxes with distinct ids, positions and equal geometry. */
  function repeatedBoxes(count: number): PartRecord[] {
    const perRow = Math.ceil(Math.sqrt(count))
    return Array.from({ length: count }, (_, index) => {
      const column = index % perRow
      const row = Math.floor(index / perRow)
      return createPart({
        id: `part-${index}`,
        name: `Box ${index}`,
        transform: {
          ...createIdentityTransform(),
          position: { x: column * 2, y: 0, z: row * 2 },
        },
        mesh: createBoxMesh({ idPrefix: `part-${index}` }),
      })
    })
  }

  function boxesInGroup(count: number): {
    document: ReturnType<typeof createProject>
    parts: PartRecord[]
    group: GroupRecord
  } {
    const group = createGroup({
      id: 'group-boxes',
      name: 'Boxes',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 2, z: 3 },
      },
    })
    const parts = repeatedBoxes(count).map((part, index) => ({
      ...part,
      parentGroupId: group.id,
      position: { x: index * 2, y: 0, z: 0 },
    }))
    return { document: createProject({ parts, groups: [group] }), parts, group }
  }

  function topRay(x: number, z: number): THREE.Raycaster {
    return new THREE.Raycaster(
      new THREE.Vector3(x, 6, z),
      new THREE.Vector3(0, -1, 0),
    )
  }

  function readInstanceMatrix(
    view: ReturnType<DocumentScene['instanceBatchViews']>[number],
    slot: number,
  ): THREE.Matrix4 {
    const matrix = new THREE.Matrix4()
    view.object.getMatrixAt(slot, matrix)
    return matrix
  }

  it('shortlists equal layouts by hash and rejects byte-different geometry', () => {
    const first = createPartObject(boxPart('part-a'))
    const second = createPartObject(boxPart('part-b'))
    expect(instanceGeometrySignature(first.derived)).toBe(
      instanceGeometrySignature(second.derived),
    )
    expect(instanceGeometryBytesEqual(first.derived, second.derived)).toBe(true)

    const shifted = boxPart('part-c')
    const moved: Mesh = {
      ...shifted.mesh,
      vertices: shifted.mesh.vertices.map((vertex, index) =>
        index === 0
          ? { ...vertex, position: { ...vertex.position, x: vertex.position.x + 0.25 } }
          : vertex,
      ),
    }
    const third = createPartObject({ ...shifted, mesh: moved })
    expect(instanceGeometryBytesEqual(first.derived, third.derived)).toBe(false)
    first.dispose()
    second.dispose()
    third.dispose()
  })

  it('draws 100 compatible boxes as one instanced submission of 1,200 triangles', () => {
    const parts = repeatedBoxes(100)
    const document = createProject({ parts })
    const scene = new DocumentScene()
    scene.sync(document)
    try {
      const views = scene.instanceBatchViews()
      expect(views).toHaveLength(1)
      const batch = views[0]!
      expect(batch.instanceCount).toBe(100)
      expect(batch.triangleCount).toBe(12)
      expect(batch.triangleCount * batch.instanceCount).toBe(1200)
      // Exactly one renderable in the root and exactly one draw submission.
      expect(scene.root.children).toHaveLength(1)
      expect(scene.root.children[0]).toBe(batch.object)
      expect(scene.renderSubmissionCount()).toBe(1)
      expect(batch.object.count).toBe(100)
      expect(batch.partIds).toHaveLength(100)
      // Slot maps are consistent in both directions.
      batch.partIds.forEach((partId, slot) => {
        expect(batch.partIdToSlot.get(partId)).toBe(slot)
        expect(scene.instanceSlotForPart(partId)).toBe(slot)
      })
      // Every canonical part still exists with its own mesh and triangle map.
      for (const part of parts) {
        const object = scene.getPartObject(part.id)!
        expect(object.object).not.toBe(batch.object)
        expect(object.derived.triangles).toHaveLength(12)
        expect(object.object.parent).not.toBe(scene.root)
      }
    } finally {
      scene.dispose()
    }
  })

  it('keeps every instance separately selectable with exact face and UV hits', () => {
    const parts = repeatedBoxes(100)
    const document = createProject({ parts })
    const scene = new DocumentScene()
    scene.sync(document)
    try {
      const batch = scene.instanceBatchViews()[0]!
      expect(batch).toBeDefined()
      const seen = new Set<string>()
      parts.forEach((part, index) => {
        const column = index % 10
        const row = Math.floor(index / 10)
        const ray = topRay(column * 2, row * 2)
        const intersections = ray.intersectObjects(scene.root.children, false)
        const resolved = intersections
          .map((intersection) => scene.readHit(intersection))
          .find((hit) => hit !== null)
        expect(resolved).not.toBeNull()
        expect(resolved!.partId).toBe(part.id)
        seen.add(resolved!.partId)

        // The same ray against the part's own canonical mesh resolves the
        // identical triangle, face, image UV and local point.
        const canonical = scene.getPartObject(part.id)!
        canonical.object.updateMatrixWorld(true)
        expect(canonical.derived.renderIndex).toBeNull()
        expect(canonical.derived.geometry.index).toBeNull()
        const canonicalRay = topRay(column * 2, row * 2)
        const canonicalHit = pickPart(canonicalRay, canonical.object, canonical.derived)
        expect(canonicalHit).not.toBeNull()
        expect(resolved!.faceId).toBe(canonicalHit!.faceId)
        expect(resolved!.triangleIndex).toBe(canonicalHit!.triangleIndex)
        expect(resolved!.faceTriangleIndex).toBe(canonicalHit!.faceTriangleIndex)
        expect(resolved!.uv).toEqual(canonicalHit!.uv)
        expect(resolved!.localPoint.x).toBeCloseTo(canonicalHit!.localPoint.x, 6)
        expect(resolved!.localPoint.y).toBeCloseTo(canonicalHit!.localPoint.y, 6)
        expect(resolved!.localPoint.z).toBeCloseTo(canonicalHit!.localPoint.z, 6)
      })
      expect(seen.size).toBe(100)
    } finally {
      scene.dispose()
    }
  })

  it('resolves paint and eyedropper samples through the shared hit path', () => {
    const solidParts = repeatedBoxes(2)
    const textured: PartRecord = {
      ...mappedBoxPart('part-textured', 'texture-page'),
      position: { x: 12, y: 0, z: 0.5 },
    }
    const page = new Uint8Array(8 * 8 * 4)
    page.fill(200)
    for (let index = 3; index < page.length; index += 4) {
      page[index] = 255
    }
    const document = createProject({
      parts: [...solidParts, textured],
      textures: [
        {
          id: 'texture-page',
          ownerPartId: textured.id,
          width: 8,
          height: 8,
          pixels: page,
        },
      ],
    })
    const scene = new DocumentScene()
    scene.sync(document)
    try {
      // Solid copies batch; the textured face stays an ordinary mesh.
      expect(scene.instanceBatchViews()).toHaveLength(1)
      expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(2)
      const ray = new THREE.Raycaster(
        new THREE.Vector3(12, 4, 0.5),
        new THREE.Vector3(0, -1, 0),
      )
      const hit = ray
        .intersectObjects(scene.root.children, false)
        .map((intersection) => scene.readHit(intersection))
        .find((candidate) => candidate !== null)
      expect(hit).not.toBeNull()
      expect(hit!.partId).toBe(textured.id)
      const sample = paintSampleFromHit(document, hit!)
      expect(sample).not.toBeNull()
      expect(sample!.textureId).toBe('texture-page')
      expect(sample!.x).toBeGreaterThanOrEqual(0)
      expect(sample!.y).toBeGreaterThanOrEqual(0)
      expect(sample!.x).toBeLessThanOrEqual(8)
      expect(sample!.y).toBeLessThanOrEqual(8)
    } finally {
      scene.dispose()
    }
  })

  it('keeps occlusion, selection bounds and transform matrices per copy', () => {
    const parts = repeatedBoxes(2).map((part, index) => ({
      ...part,
      position: { x: 0, y: 0, z: index === 0 ? 0 : -2 },
    }))
    const document = createProject({ parts })
    const scene = new DocumentScene()
    scene.sync(document)
    try {
      const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.set(0, 0, 6)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld(true)
      camera.updateProjectionMatrix()
      const raycaster = new THREE.Raycaster()
      const viewport = { viewportWidth: 512, viewportHeight: 512 }

      // Front face of the near box is visible.
      expect(
        isPointOccluded(
          new THREE.Vector3(0, 0, 0.5),
          camera,
          raycaster,
          scene.root.children,
          viewport,
        ),
      ).toBe(false)
      // The far box front face is behind the near box.
      expect(
        isPointOccluded(
          new THREE.Vector3(0, 0, -1.5),
          camera,
          raycaster,
          scene.root.children,
          viewport,
        ),
      ).toBe(true)

      for (const part of parts) {
        const object = scene.getPartObject(part.id)!
        object.object.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(object.object)
        const center = box.getCenter(new THREE.Vector3())
        expect(center.x).toBeCloseTo(part.position.x, 6)
        expect(center.y).toBeCloseTo(part.position.y, 6)
        expect(center.z).toBeCloseTo(part.position.z, 6)
        // The selection outline helper still builds real line geometry.
        const helper = new THREE.BoxHelper(object.object, 0xffc857)
        expect(
          helper.geometry.getAttribute('position').count,
        ).toBeGreaterThan(0)
        helper.geometry.dispose()
        ;(helper.material as THREE.Material).dispose()
        // Transform-handle source matrix is the authored world matrix.
        const expected = createPartWorldMatrix(part, document)
        for (let index = 0; index < 16; index += 1) {
          expect(object.object.matrix.elements[index]).toBe(expected.elements[index])
        }
      }
    } finally {
      scene.dispose()
    }
  })

  it('rebuilds membership on hide/reveal and removes batches below two members', () => {
    const parts = repeatedBoxes(4)
    const document = createProject({ parts })
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(4)

      scene.setHiddenPartIds(new Set([parts[0]!.id, parts[1]!.id]))
      scene.sync(document)
      const hiddenView = scene.instanceBatchViews()
      expect(hiddenView).toHaveLength(1)
      expect(hiddenView[0]!.instanceCount).toBe(2)
      expect(scene.instanceSlotForPart(parts[0]!.id)).toBeNull()

      // One visible member is no longer an instance: it returns to the root.
      scene.setHiddenPartIds(new Set([parts[0]!.id, parts[1]!.id, parts[2]!.id]))
      scene.sync(document)
      expect(scene.instanceBatchViews()).toHaveLength(0)
      expect(scene.instanceSlotForPart(parts[3]!.id)).toBeNull()
      expect(scene.root.children).toContain(scene.getPartObject(parts[3]!.id)!.object)
      expect(scene.renderSubmissionCount()).toBe(1)

      scene.setHiddenPartIds(new Set())
      scene.sync(document)
      expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(4)
    } finally {
      scene.dispose()
    }
  })

  it('splits on material overrides and rejoins when restored', () => {
    const parts = repeatedBoxes(3)
    const project = createProject({ parts })
    const scene = new DocumentScene()
    try {
      scene.sync(project)
      expect(scene.instanceBatchViews()).toHaveLength(1)
      expect(scene.renderSubmissionCount()).toBe(1)

      const override = parts.map((part, index) =>
        index === 0
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) => ({
                  ...face,
                  baseColor: COLOUR_B,
                })),
              },
            }
          : part,
      )
      scene.sync(createProject({ parts: override }))
      expect(scene.instanceBatchViews()).toHaveLength(1)
      expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(2)
      expect(scene.instanceSlotForPart(parts[0]!.id)).toBeNull()
      expect(scene.renderSubmissionCount()).toBe(2)

      scene.sync(project)
      expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(3)
      expect(scene.renderSubmissionCount()).toBe(1)
    } finally {
      scene.dispose()
    }
  })

  it('follows group link refresh, detach, removal and disposal', () => {
    const { document, parts, group } = boxesInGroup(3)
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const batch = scene.instanceBatchViews()[0]!
      expect(batch.instanceCount).toBe(3)

      // Move the shared parent: every instance matrix follows the link refresh.
      const movedGroup: GroupRecord = {
        ...group,
        position: { x: -4, y: 1, z: 2 },
      }
      const moved = createProject({
        parts,
        groups: [movedGroup],
      })
      scene.sync(moved)
      const movedView = scene.instanceBatchViews()[0]!
      for (const [slot, partId] of movedView.partIds.entries()) {
        const part = parts.find((candidate) => candidate.id === partId)!
        const expected = createPartWorldMatrix(part, moved)
        const instance = readInstanceMatrix(movedView, slot)
        for (let index = 0; index < 16; index += 1) {
          expect(instance.elements[index]).toBeCloseTo(expected.elements[index], 6)
        }
      }

      // Detach one part to the root: it stays batched at its new world matrix.
      const detachedParts = parts.map((part, index) =>
        index === 0
          ? {
              ...part,
              parentGroupId: null,
              position: { x: 8, y: 0, z: 0 },
            }
          : part,
      )
      const detached = createProject({ parts: detachedParts, groups: [movedGroup] })
      scene.sync(detached)
      const detachedView = scene.instanceBatchViews()[0]!
      expect(detachedView.instanceCount).toBe(3)
      const detachedSlot = detachedView.partIdToSlot.get(parts[0]!.id)!
      const detachedMatrix = readInstanceMatrix(detachedView, detachedSlot)
      expect(detachedMatrix.elements[12]).toBeCloseTo(8, 6)

      // Removal below two members drops the batch and restores ordinary meshes.
      scene.sync(createProject({ parts: detachedParts.slice(0, 1) }))
      expect(scene.instanceBatchViews()).toHaveLength(0)
      expect(scene.root.children).toHaveLength(1)
    } finally {
      scene.dispose()
    }
  })

  it('updates instance matrices on pose playback and undo/redo', () => {
    const { document, parts, group } = boxesInGroup(3)
    const session = new EditorSession(document)
    const scene = new DocumentScene()
    try {
      scene.sync(session.document)
      const pivot = new THREE.Vector3(1, 2, 3)
      const overrides: PoseOverrideMap = new Map([
        [
          group.id,
          {
            position: { x: pivot.x, y: pivot.y, z: pivot.z },
            rotation: {
              x: 0,
              y: Math.sin(Math.PI / 8),
              z: 0,
              w: Math.cos(Math.PI / 8),
            },
          },
        ],
      ])
      scene.applyPose(session.document, overrides)
      const posed = scene.instanceBatchViews()[0]!
      for (const [slot, partId] of posed.partIds.entries()) {
        const part = parts.find((candidate) => candidate.id === partId)!
        const expected = createPartWorldMatrix(part, session.document, overrides)
        const instance = readInstanceMatrix(posed, slot)
        for (let index = 0; index < 16; index += 1) {
          expect(instance.elements[index]).toBeCloseTo(expected.elements[index], 6)
        }
        // Rest matrices stay anchored to the committed pose.
        const restArray = posed.geometry.getAttribute('instanceRestMatrix')
          .array as Float32Array
        const restMatrix = new THREE.Matrix4().fromArray(restArray, slot * 16)
        const expectedRest = createPartWorldMatrix(part, session.document)
        for (let index = 0; index < 16; index += 1) {
          expect(restMatrix.elements[index]).toBeCloseTo(
            expectedRest.elements[index],
            10,
          )
        }
      }

      // Undoable transform edit moves exactly one slot; undo restores it.
      expect(
        session.apply(
          setNodeLocalTransformEdit(parts[0]!.id, {
            position: { x: 10, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          }),
        ),
      ).toBe(true)
      scene.sync(session.document)
      const edited = scene.instanceBatchViews()[0]!
      const slot0 = edited.partIdToSlot.get(parts[0]!.id)!
      expect(edited.partIdToSlot.size).toBe(3)
      // Local x=10 under the group at x=1.
      expect(readInstanceMatrix(edited, slot0).elements[12]).toBeCloseTo(11, 6)
      expect(session.undo()).toBe(true)
      scene.sync(session.document)
      const undone = scene.instanceBatchViews()[0]!
      expect(
        readInstanceMatrix(undone, undone.partIdToSlot.get(parts[0]!.id)!)
          .elements[12],
      ).toBeCloseTo(1, 6)
      expect(session.redo()).toBe(true)
      scene.sync(session.document)
      const redone = scene.instanceBatchViews()[0]!
      expect(
        readInstanceMatrix(redone, redone.partIdToSlot.get(parts[0]!.id)!)
          .elements[12],
      ).toBeCloseTo(11, 6)
      scene.dispose()
      expect(scene.instanceBatchViews()).toHaveLength(0)
    } finally {
      scene.dispose()
    }
  })

  it('instances nonuniform scale but falls back for mirrored transforms', () => {
    const build = (scale: { x: number; y: number; z: number }): PartRecord[] =>
      repeatedBoxes(2).map((part, index) => ({
        ...part,
        position: { x: index * 2, y: 0, z: 0 },
        scale,
      }))

    // Nonuniform scale is orthogonal (R * S) and instanced exactly.
    const nonuniformScene = new DocumentScene()
    try {
      const parts = build({ x: 2, y: 1, z: 0.5 })
      const document = createProject({ parts })
      nonuniformScene.sync(document)
      const view = nonuniformScene.instanceBatchViews()
      expect(view).toHaveLength(1)
      expect(view[0]!.instanceCount).toBe(2)
      for (const part of parts) {
        expect(
          isSupportedInstanceTransform(createPartWorldMatrix(part, document)),
        ).toBe(true)
        expect(nonuniformScene.instanceSlotForPart(part.id)).not.toBeNull()
      }
    } finally {
      nonuniformScene.dispose()
    }

    // A mirrored transform keeps the ordinary mesh path.
    const mirrorScene = new DocumentScene()
    try {
      const parts = build({ x: -1, y: 1, z: 1 })
      const document = createProject({ parts })
      mirrorScene.sync(document)
      expect(mirrorScene.instanceBatchViews()).toHaveLength(0)
      expect(mirrorScene.root.children).toHaveLength(2)
      for (const part of parts) {
        expect(
          isSupportedInstanceTransform(createPartWorldMatrix(part, document)),
        ).toBe(false)
        expect(mirrorScene.getPartObject(part.id)!.object.parent).toBe(
          mirrorScene.root,
        )
      }
    } finally {
      mirrorScene.dispose()
    }
  })

  it('matches rest grain, lighting and snapping with ordinary meshes at rest and in motion', () => {
    const batched = repeatedBoxes(2)
    const mirror = {
      ...repeatedBoxes(1)[0]!,
      id: 'part-mirror',
      name: 'Mirror',
      position: { x: 10, y: 0, z: 0 },
      scale: { x: -1, y: 1, z: 1 },
      mesh: createBoxMesh({ idPrefix: 'part-mirror' }),
    }
    const parts = [...batched, mirror]
    const document = createProject({ parts })
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      const view = scene.instanceBatchViews()[0]!
      expect(view.instanceCount).toBe(2)
      const mirrorObject = scene.getPartObject(mirror.id)!
      const mirrorMaterial = mirrorObject.materials[0] as THREE.ShaderMaterial
      const batchMaterial = view.object.material as THREE.ShaderMaterial
      // Shared lighting/snap uniform objects are the same live state.
      expect(batchMaterial.uniforms.uLightDirection).toBe(
        mirrorMaterial.uniforms.uLightDirection,
      )
      expect(batchMaterial.uniforms.uDitherEnabled).toBe(
        mirrorMaterial.uniforms.uDitherEnabled,
      )
      expect(batchMaterial.uniforms.uVertexSnapEnabled).toBe(
        mirrorMaterial.uniforms.uVertexSnapEnabled,
      )
      expect(batchMaterial.uniforms.uGrainProfileActive).toBe(
        mirrorMaterial.uniforms.uGrainProfileActive,
      )

      const restArray = view.geometry.getAttribute('instanceRestMatrix')
        .array as Float32Array
      const point = { x: 0.25, y: 0.5, z: -0.25 }
      const normal = { x: 0, y: 1, z: 0 }
      for (let slot = 0; slot < view.instanceCount; slot += 1) {
        const partId = view.partIds[slot]!
        const part = parts.find((candidate) => candidate.id === partId)!
        const partObject = scene.getPartObject(partId)!
        const instanceRest = new THREE.Matrix4().fromArray(restArray, slot * 16)
        expect(restGrainCellFromLocal(instanceRest, point, normal)).toEqual(
          restGrainCellFromLocal(partObject.restMatrix, point, normal),
        )
        const expectedRest = createPartWorldMatrix(part, document)
        for (let index = 0; index < 16; index += 1) {
          expect(instanceRest.elements[index]).toBeCloseTo(
            expectedRest.elements[index],
            10,
          )
        }
      }

      // Motion updates posed matrices but never the rest grain lattice.
      const pose = new Map([
        [
          batched[0]!.id,
          {
            position: { x: 1, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      ]) as PoseOverrideMap
      scene.applyPose(document, pose)
      const posedView = scene.instanceBatchViews()[0]!
      const posedSlot = posedView.partIdToSlot.get(batched[0]!.id)!
      expect(readInstanceMatrix(posedView, posedSlot).elements[12]).toBeCloseTo(1, 6)
      const posedRestArray = posedView.geometry.getAttribute('instanceRestMatrix')
        .array as Float32Array
      const posedRest = new THREE.Matrix4().fromArray(posedRestArray, posedSlot * 16)
      expect(restGrainCellFromLocal(posedRest, point, normal)).toEqual(
        restGrainCellFromLocal(scene.getPartObject(batched[0]!.id)!.restMatrix, point, normal),
      )
    } finally {
      scene.dispose()
    }
  })

  it('disposes batch GPU resources once when the scene closes', () => {
    const parts = repeatedBoxes(3)
    const document = createProject({ parts })
    const scene = new DocumentScene()
    scene.sync(document)
    const view = scene.instanceBatchViews()[0]!
    const geometryDispose = vi.spyOn(view.geometry, 'dispose')
    const materialDispose = vi.spyOn(view.object.material as THREE.Material, 'dispose')
    scene.dispose()
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
  })
})

/**
 * A8 conservative raycast bounds: accelerated and exhaustive queries must
 * return identical hits, ordering, canonical face/UV reads and hit filtering
 * across poses, hidden membership, moved parents, mirrored transforms and
 * instance slot changes.
 */
describe('conservative raycast bounds query (A8)', () => {
  type QueryCounters = {
    queries: number
    rootObjects: number
    boundsChecks: number
    rootObjectTests: number
    skippedRootObjects: number
    instanceTests: number
    skippedInstances: number
    triangleTests: number
    skippedTriangleTests: number
    accelerated: boolean
  }

  function emptyCounters(): QueryCounters {
    return {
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
    }
  }

  function hitSnapshot(scene: DocumentScene, hits: readonly THREE.Intersection[]) {
    return hits.map((hit) => {
      const partId = scene.partIdForIntersection(hit)
      const read = scene.readHit(hit)
      return {
        partId,
        instanceId: hit.instanceId ?? null,
        distance: hit.distance,
        point: hit.point
          ? [hit.point.x, hit.point.y, hit.point.z]
          : null,
        read:
          read === null
            ? null
            : {
                partId: read.partId,
                faceId: read.faceId,
                triangleIndex: read.triangleIndex,
                faceTriangleIndex: read.faceTriangleIndex,
                distance: read.distance,
                uv: read.uv,
                localPoint: read.localPoint,
                point: read.point,
              },
      }
    })
  }

  function assertRayParity(
    scene: DocumentScene,
    raycaster: THREE.Raycaster,
    options: { label?: string } = {},
  ) {
    const root = scene.root.children
    const nearBefore = raycaster.near
    const farBefore = raycaster.far
    const originBefore = raycaster.ray.origin.clone()
    const directionBefore = raycaster.ray.direction.clone()
    const layersMask = raycaster.layers.mask
    const referenceHits = raycaster.intersectObjects(root, false)
    const exhaustiveCounters = emptyCounters()
    const exhaustiveHits = scene.intersectObjects(raycaster, root, {
      acceleration: 'off',
      counters: exhaustiveCounters,
    })
    const acceleratedCounters = emptyCounters()
    const acceleratedHits = scene.intersectObjects(raycaster, root, {
      acceleration: 'on',
      counters: acceleratedCounters,
    })
    const autoCounters = emptyCounters()
    const autoHits = scene.intersectObjects(raycaster, root, {
      counters: autoCounters,
    })
    const reference = hitSnapshot(scene, referenceHits)
    const message = options.label ?? 'ray parity'
    expect(hitSnapshot(scene, exhaustiveHits), `${message}: off`).toEqual(
      reference,
    )
    expect(hitSnapshot(scene, acceleratedHits), `${message}: on`).toEqual(
      reference,
    )
    expect(hitSnapshot(scene, autoHits), `${message}: auto`).toEqual(
      reference,
    )
    expect(exhaustiveCounters.accelerated, `${message}: off mode`).toBe(false)
    expect(acceleratedCounters.accelerated, `${message}: on mode`).toBe(true)
    expect(raycaster.near, `${message}: near restored`).toBe(nearBefore)
    expect(raycaster.far, `${message}: far restored`).toBe(farBefore)
    expect(raycaster.ray.origin.equals(originBefore)).toBe(true)
    expect(raycaster.ray.direction.equals(directionBefore)).toBe(true)
    expect(raycaster.layers.mask).toBe(layersMask)
    return {
      reference,
      exhaustiveCounters,
      acceleratedCounters,
      autoCounters,
    }
  }

  function sampleRays(
    camera: THREE.Camera,
    coords: ReadonlyArray<readonly [number, number]>,
  ): THREE.Raycaster[] {
    return coords.map(([x, y]) => {
      const raycaster = new THREE.Raycaster()
      raycaster.setFromCamera(new THREE.Vector2(x, y), camera)
      return raycaster
    })
  }

  function gridCoords(
    count: number,
    span = 0.88,
  ): Array<[number, number]> {
    const coords: Array<[number, number]> = []
    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) {
        coords.push([
          -span + (2 * span * column) / Math.max(1, count - 1),
          -span + (2 * span * row) / Math.max(1, count - 1),
        ])
      }
    }
    return coords
  }

  function orthoCamera(
    position = new THREE.Vector3(0, 0, 20),
    up = new THREE.Vector3(0, 1, 0),
    half = 6.5,
  ): THREE.OrthographicCamera {
    const camera = new THREE.OrthographicCamera(
      -half,
      half,
      half,
      -half,
      0.1,
      100,
    )
    camera.position.copy(position)
    camera.up.copy(up)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    return camera
  }

  function repeatedGridParts(count: number): PartRecord[] {
    const perRow = Math.ceil(Math.sqrt(count))
    return Array.from({ length: count }, (_, index) => {
      const column = index % perRow
      const row = Math.floor(index / perRow)
      return createPart({
        id: `ray-part-${index}`,
        name: `Ray part ${index}`,
        transform: {
          ...createIdentityTransform(),
          position: {
            x: column * 2 - 5,
            y: row * 2 - 4,
            z: 0,
          },
        },
        mesh: createBoxMesh({ idPrefix: `ray-part-${index}` }),
      })
    })
  }

  function mixedFixture() {
    const rig = createGroup({
      id: 'ray-rig',
      name: 'Ray rig',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 1, z: 0 },
      },
    })
    const grid = repeatedGridParts(16)
    const hidden = createPart({
      id: 'ray-hidden',
      name: 'Ray hidden',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 1.5 },
      },
      mesh: createPlaneMesh({ idPrefix: 'ray-hidden' }),
    })
    const cylinder = createPart({
      id: 'ray-cylinder',
      name: 'Ray cylinder',
      transform: {
        ...createIdentityTransform(),
        position: { x: 4.5, y: 2.5, z: 0 },
      },
      mesh: createCylinderMesh({ idPrefix: 'ray-cylinder' }),
    })
    const groupedPlane = createPart({
      id: 'ray-group-plane',
      name: 'Grouped plane',
      parentGroupId: rig.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: -4.5, y: -2.5, z: 0.5 },
      },
      mesh: createPlaneMesh({ idPrefix: 'ray-group-plane' }),
    })
    const groupedCylinder = createPart({
      id: 'ray-group-cylinder',
      name: 'Grouped cylinder',
      parentGroupId: rig.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: -5.5, y: 3, z: 0 },
      },
      mesh: createCylinderMesh({
        idPrefix: 'ray-group-cylinder',
        segments: 16,
      }),
    })
    const mirrored = createPart({
      id: 'ray-mirrored',
      name: 'Mirrored box',
      transform: {
        ...createIdentityTransform(),
        position: { x: 5, y: -3.5, z: 1 },
        scale: { x: -1.25, y: 0.8, z: 1 },
      },
      mesh: createBoxMesh({ idPrefix: 'ray-mirrored' }),
    })
    const parts = [
      ...grid,
      hidden,
      cylinder,
      groupedPlane,
      groupedCylinder,
      mirrored,
    ]
    return {
      document: createProject({ groups: [rig], parts }),
      parts,
      grid,
      rig,
      hidden,
    }
  }

  it('matches exhaustive hits across mixed geometry, silhouettes, hidden parts and near/far', () => {
    const fixture = mixedFixture()
    const scene = new DocumentScene()
    try {
      scene.sync(fixture.document)
      scene.setHiddenPartIds(new Set([fixture.hidden.id]))
      scene.sync(fixture.document)
      expect(scene.instanceBatchViews().length).toBeGreaterThan(0)
      const reportAfterSync = scene.raycastBoundsReport()
      expect(reportAfterSync.constructions).toBeGreaterThanOrEqual(2)
      expect(reportAfterSync.rootEntries).toBe(scene.root.children.length)

      const camera = orthoCamera()
      const rays = [
        ...sampleRays(camera, gridCoords(7)),
        // Silhouette and empty-gap rays around the cylinder and grid edges.
        ...sampleRays(camera, [
          [0.72, 0.3],
          [0.72, 0.32],
          [-0.7, -0.4],
          [0.98, 0.98],
          [-0.98, 0.98],
        ]),
      ]
      for (let index = 0; index < rays.length; index += 1) {
        assertRayParity(scene, rays[index]!, {
          label: `ortho ray ${index}`,
        })
      }
      // Angled view exercises silhouettes and the cylinder side faces.
      const angled = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
      angled.position.set(8, 7, 12)
      angled.lookAt(0, 0, 0)
      angled.updateMatrixWorld(true)
      angled.updateProjectionMatrix()
      for (let index = 0; index < 16; index += 1) {
        const [x, y] = gridCoords(5)[index]!
        assertRayParity(scene, sampleRays(angled, [[x, y]])[0]!, {
          label: `angled ray ${index}`,
        })
      }

      // Custom near/far values are preserved and filter hits identically.
      const nearFarRay = sampleRays(camera, [[0, 0]])[0]!
      nearFarRay.near = 10
      nearFarRay.far = 30
      assertRayParity(scene, nearFarRay, { label: 'finite near/far' })
      const emptyRay = sampleRays(camera, [[0, 0]])[0]!
      emptyRay.near = 25
      emptyRay.far = 30
      assertRayParity(scene, emptyRay, { label: 'clipped near/far' })
      expect(emptyRay.near).toBe(25)
      expect(emptyRay.far).toBe(30)
    } finally {
      scene.dispose()
    }
  })

  it('refits after pose moves, moved parents and mirrored structural syncs without stale bounds', () => {
    const fixture = mixedFixture()
    const scene = new DocumentScene()
    try {
      scene.sync(fixture.document)
      const camera = orthoCamera()
      const shiftedCamera = orthoCamera(
        new THREE.Vector3(2, 0, 20),
        new THREE.Vector3(0, 1, 0),
        7,
      )
      const movedSlotPart = fixture.grid[0]!
      const pose = new Map([
        [
          fixture.rig.id,
          {
            position: { x: 3.5, y: -1.25, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          },
        ],
        [
          movedSlotPart.id,
          {
            position: { x: -7.5, y: 4, z: 0.75 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          },
        ],
      ]) as PoseOverrideMap
      const beforeRefits = scene.raycastBoundsReport().refits
      scene.applyPose(fixture.document, pose)
      const afterPose = scene.raycastBoundsReport()
      expect(afterPose.refits).toBeGreaterThan(beforeRefits)
      expect(afterPose.lastRefitMs).toBeGreaterThanOrEqual(0)
      for (const [x, y] of gridCoords(7)) {
        assertRayParity(scene, sampleRays(shiftedCamera, [[x, y]])[0]!, {
          label: `posed ${x},${y}`,
        })
        assertRayParity(scene, sampleRays(camera, [[x, y]])[0]!, {
          label: `old view ${x},${y}`,
        })
      }
      // At the old moved-slot location there is no phantom hit; the new
      // location resolves through the refitted instance box.
      const oldRay = new THREE.Raycaster(
        new THREE.Vector3(-5, -4, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const newRay = new THREE.Raycaster(
        new THREE.Vector3(-7.5, 4, 10),
        new THREE.Vector3(0, 0, -1),
      )
      expect(assertRayParity(scene, oldRay).reference).toEqual([])
      expect(assertRayParity(scene, newRay).reference.length).toBeGreaterThan(0)

      // Structural sync after moving and mirroring the shared parent.
      const movedDocument = createProject({
        groups: [
          {
            ...fixture.rig,
            position: { x: -2, y: 2.5, z: 0.5 },
            scale: { x: -1, y: 1, z: 1 },
          },
        ],
        parts: fixture.parts,
      })
      const beforeMoveRebuilds = scene.raycastBoundsReport().constructions
      scene.sync(movedDocument)
      const afterMove = scene.raycastBoundsReport()
      expect(afterMove.constructions).toBeGreaterThan(beforeMoveRebuilds)
      expect(
        assertRayParity(scene, sampleRays(camera, [[0, 0]])[0]!).reference,
      ).toBeDefined()
      expect(
        assertRayParity(
          scene,
          sampleRays(orthoCamera(new THREE.Vector3(-2, 2, 20)), [[0, 0]])[0]!,
        ).reference,
      ).toBeDefined()
      // Selected rays across the mirrored parent's new location.
      for (const [x, y] of gridCoords(5)) {
        assertRayParity(scene, sampleRays(camera, [[x, y]])[0]!, {
          label: `mirrored parent ${x},${y}`,
        })
      }
    } finally {
      scene.dispose()
    }
  })

  it('rebuilds on hide/show and instance slot changes while preserving exact instance hits', () => {
    const parts = repeatedGridParts(9)
    const document = createProject({ parts })
    const scene = new DocumentScene()
    try {
      scene.sync(document)
      expect(scene.instanceBatchViews()).toHaveLength(1)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(9)
      const camera = orthoCamera(new THREE.Vector3(0, 0, 20), undefined, 8)
      const rays = sampleRays(camera, gridCoords(7))
      for (const ray of rays) assertRayParity(scene, ray)

      const batchView = scene.instanceBatchViews()[0]!
      const targetPart = parts[4]!
      const slotBefore = batchView.partIdToSlot.get(targetPart.id)!
      const targetPosition = {
        x: targetPart.position.x,
        y: targetPart.position.y,
      }
      const targetRay = new THREE.Raycaster(
        new THREE.Vector3(targetPosition.x, targetPosition.y, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const before = assertRayParity(scene, targetRay)
      expect(before.reference.some((hit) => hit.partId === targetPart.id)).toBe(
        true,
      )
      expect(
        before.reference.every(
          (hit) =>
            hit.partId === targetPart.id &&
            hit.instanceId === slotBefore,
        ),
      ).toBe(true)

      // Hide a lower slot: surviving members shift slot ids and the batch
      // rebuilds its bounds/bindings; hits still resolve through the new slot.
      scene.setHiddenPartIds(new Set([parts[0]!.id]))
      scene.sync(document)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(8)
      const shiftedView = scene.instanceBatchViews()[0]!
      const shiftedSlot = shiftedView.partIdToSlot.get(targetPart.id)!
      expect(shiftedSlot).toBe(slotBefore - 1)
      const afterHide = assertRayParity(scene, targetRay)
      expect(
        afterHide.reference.every(
          (hit) =>
            hit.partId === targetPart.id && hit.instanceId === shiftedSlot,
        ),
      ).toBe(true)
      for (const ray of rays) assertRayParity(scene, ray)

      // Drop the batch below two members: root child returns to ordinary mesh.
      scene.setHiddenPartIds(
        new Set(parts.slice(0, parts.length - 1).map((part) => part.id)),
      )
      scene.sync(document)
      expect(scene.instanceBatchViews()).toHaveLength(0)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(0)
      for (const ray of rays) assertRayParity(scene, ray)
      assertRayParity(scene, targetRay)

      // Reveal every part again; hidden parts return and the rebuilt batch's
      // current slot mapping is used consistently by every query path.
      scene.setHiddenPartIds(new Set())
      scene.sync(document)
      expect(scene.raycastBoundsReport().instanceEntries).toBe(9)
      for (const ray of rays) assertRayParity(scene, ray)
      const revealedSlot = scene
        .instanceBatchViews()[0]!
        .partIdToSlot.get(targetPart.id)!
      const revealed = assertRayParity(scene, targetRay)
      expect(
        revealed.reference.every(
          (hit) =>
            hit.partId === targetPart.id && hit.instanceId === revealedSlot,
        ),
      ).toBe(true)
    } finally {
      scene.dispose()
    }
  })

  it('preserves equal-depth tie order for batched and ordinary root meshes', () => {
    for (const instanceBatching of [false, true]) {
      const first = createPart({
        id: 'tie-a',
        name: 'Tie A',
        mesh: createBoxMesh({ idPrefix: 'tie-a' }),
      })
      const second = createPart({
        id: 'tie-b',
        name: 'Tie B',
        mesh: createBoxMesh({ idPrefix: 'tie-b' }),
      })
      const scene = new DocumentScene({ instanceBatching })
      try {
        scene.sync(createProject({ parts: [first, second] }))
        const ray = new THREE.Raycaster(
          new THREE.Vector3(0, 0, 5),
          new THREE.Vector3(0, 0, -1),
        )
        const parity = assertRayParity(scene, ray, {
          label: `tie batching=${instanceBatching}`,
        })
        expect(parity.reference.map((hit) => hit.partId)).toEqual([
          'tie-a',
          'tie-a',
          'tie-b',
          'tie-b',
        ])
        expect(parity.reference[0]!.distance).toBe(
          parity.reference[2]!.distance,
        )
      } finally {
        scene.dispose()
      }
    }
  })

  it('uses the exhaustive fallback on tiny inputs and reduces exact tests on sparse views', () => {
    const tinyParts = Array.from({ length: 4 }, (_, index) =>
      createPart({
        id: `tiny-${index}`,
        name: `Tiny ${index}`,
        transform: {
          ...createIdentityTransform(),
          position: { x: index * 2, y: 0, z: 0 },
        },
        mesh: createBoxMesh({ idPrefix: `tiny-${index}` }),
      }),
    )
    const tinyScene = new DocumentScene({ instanceBatching: false })
    try {
      tinyScene.sync(createProject({ parts: tinyParts }))
      const ray = new THREE.Raycaster(
        new THREE.Vector3(0, 0, 5),
        new THREE.Vector3(0, 0, -1),
      )
      const root = tinyScene.root.children
      const referenceHits = ray.intersectObjects(root, false)
      const autoCounters = emptyCounters()
      const autoHits = tinyScene.intersectObjects(ray, root, {
        counters: autoCounters,
      })
      expect(hitSnapshot(tinyScene, autoHits)).toEqual(
        hitSnapshot(tinyScene, referenceHits),
      )
      expect(autoCounters.accelerated).toBe(false)
      expect(autoCounters.boundsChecks).toBe(0)
      expect(autoCounters.rootObjectTests).toBe(4)
      const report = tinyScene.raycastBoundsReport()
      expect(report.fallbackQueries).toBe(1)
      expect(report.acceleratedQueries).toBe(0)
      expect(report.lastQueryAccelerated).toBe(false)
    } finally {
      tinyScene.dispose()
    }

    // Sparse view on a 100-part scene: acceleration prunes most root objects.
    const denseParts = repeatedGridParts(100)
    const denseScene = new DocumentScene({ instanceBatching: false })
    try {
      denseScene.sync(createProject({ parts: denseParts }))
      const target = denseParts[57]!
      const ray = new THREE.Raycaster(
        new THREE.Vector3(target.position.x, target.position.y, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const parity = assertRayParity(denseScene, ray, { label: 'sparse root' })
      expect(parity.autoCounters.accelerated).toBe(true)
      expect(parity.reference.length).toBeGreaterThan(0)
      expect(parity.acceleratedCounters.rootObjectTests).toBeLessThan(
        parity.exhaustiveCounters.rootObjectTests,
      )
      expect(parity.acceleratedCounters.skippedRootObjects).toBeGreaterThan(90)
      expect(parity.acceleratedCounters.triangleTests).toBeLessThan(
        parity.exhaustiveCounters.triangleTests / 10,
      )
      expect(parity.acceleratedCounters.triangleTests).toBe(
        parity.exhaustiveCounters.triangleTests -
          parity.acceleratedCounters.skippedTriangleTests,
      )
    } finally {
      denseScene.dispose()
    }

    // Instance batches prune exact per-instance tests on the same sparse ray.
    const batchScene = new DocumentScene()
    try {
      batchScene.sync(createProject({ parts: repeatedGridParts(100) }))
      expect(batchScene.instanceBatchViews()).toHaveLength(1)
      const target = repeatedGridParts(100)[57]!
      const ray = new THREE.Raycaster(
        new THREE.Vector3(target.position.x, target.position.y, 10),
        new THREE.Vector3(0, 0, -1),
      )
      const parity = assertRayParity(batchScene, ray, {
        label: 'sparse instance',
      })
      expect(parity.autoCounters.accelerated).toBe(true)
      expect(parity.reference.length).toBeGreaterThan(0)
      expect(parity.exhaustiveCounters.instanceTests).toBe(100)
      expect(parity.acceleratedCounters.instanceTests).toBeLessThan(5)
      expect(parity.acceleratedCounters.skippedInstances).toBeGreaterThan(95)
      expect(parity.acceleratedCounters.triangleTests).toBeLessThan(
        parity.exhaustiveCounters.triangleTests / 10,
      )
    } finally {
      batchScene.dispose()
    }
  })
})

describe('DocumentScene mixed light + local-fog lanes (R07 wiring repair B1)', () => {
  const spotRecord = (): TypedLightRecord =>
    ({
      id: 'beam',
      kind: 'spot',
      parentNodeId: null,
      position: { x: 0, y: 0, z: 10 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      enabled: true,
      intensity: 2,
      color: [255, 204, 128],
      range: 30,
      innerAngleDegrees: 15,
      outerAngleDegrees: 30,
    }) as TypedLightRecord

  function mixedDocument(clip: AnimationClip) {
    return createProject({
      parts: [boxPart()],
      lights: [spotRecord()],
      presentation: {
        localFogVolumes: {
          volumes: [
            {
              id: 'shaft-1',
              kind: 'cone',
              lightId: 'beam',
              density: 0.1,
              softness: 0,
              noiseAmount: 0,
              range: 20,
            },
          ],
          maxSamplesPerRay: 8,
          tier: 'marched',
        },
      },
      clips: [clip],
    })
  }

  const mixedClip = (lightTargetId = 'beam'): AnimationClip =>
    ({
      id: 'clip-mixed',
      name: 'Mixed',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'light',
          targetId: lightTargetId,
          property: 'intensity',
          keys: [
            { frame: 0, value: 2 },
            { frame: 24, value: 5 },
          ],
        },
        {
          targetKind: 'light',
          targetId: 'beam',
          property: 'range',
          keys: [
            { frame: 0, value: 30 },
            { frame: 24, value: 12 },
          ],
        },
        {
          targetKind: 'vfx',
          targetId: 'shaft-1',
          property: 'localFogDensity',
          keys: [
            { frame: 0, value: 0.1 },
            { frame: 24, value: 0.45 },
          ],
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'localFogTier',
          keys: [{ frame: 24, value: 'analytic' }],
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'localFogMaxSamples',
          keys: [{ frame: 24, value: 3 }],
        },
      ],
    }) as AnimationClip

  function localFogUniforms(scene: DocumentScene) {
    const material = scene.getPartObject('part-box')!
      .materials[0] as THREE.ShaderMaterial
    return material.uniforms
  }

  it('sync with one mixed clip applies light lanes AND merged local-fog lanes (no rest degradation)', () => {
    const scene = new DocumentScene()
    try {
      const clip = mixedClip()
      const document = mixedDocument(clip)
      scene.sync(document, undefined, { clip, frame: 24 })

      const evaluated = scene.evaluatedLightRig()
      expect(evaluated).not.toBeNull()
      const beam = evaluated!.lights.find((light) => light.id === 'beam')
      const beamRecord = beam?.record as
        | { intensity?: number; range?: number }
        | undefined
      expect(beamRecord?.intensity).toBe(5)
      expect(beamRecord?.range).toBe(12)

      const uniforms = localFogUniforms(scene)
      expect(uniforms.uLocalFogActive.value).toBe(1)
      // vfx density lane merged onto the authored shaft config.
      expect(uniforms.uLocalFogCenterDensity.value[0].w).toBeCloseTo(0.45, 12)
      // Project tier/max-samples lanes merged.
      expect(uniforms.uLocalFogParamsA.value.x).toBe(3)
      expect(uniforms.uLocalFogParamsA.value.y).toBe(1)
      // Shaft range re-resolved against the keyed lamp range (12),
      // not the authored rest clamp (min(20, 30) = 20).
      expect(uniforms.uLocalFogShape.value[0].x).toBe(12)
      // Typed slot carries the keyed intensity/range too.
      expect(uniforms.uTypedParams.value[0]!.x).toBe(5)
      expect(uniforms.uTypedParams.value[0]!.y).toBe(12)
    } finally {
      scene.dispose()
    }
  })

  it('applyPose re-resolves the same mixed clip per frame', () => {
    const scene = new DocumentScene()
    try {
      const clip = mixedClip()
      const document = mixedDocument(clip)
      scene.sync(document)
      // Rest pose first: authored values reach the rig.
      let uniforms = localFogUniforms(scene)
      expect(uniforms.uLocalFogCenterDensity.value[0].w).toBeCloseTo(0.1, 12)
      expect(uniforms.uLocalFogShape.value[0].x).toBe(20)
      expect(uniforms.uTypedParams.value[0]!.x).toBe(2)

      scene.applyPose(document, undefined, { clip, frame: 24 })
      const beam = scene
        .evaluatedLightRig()!
        .lights.find((light) => light.id === 'beam')
      const beamRecord = beam?.record as
        | { intensity?: number; range?: number }
        | undefined
      expect(beamRecord?.intensity).toBe(5)
      expect(beamRecord?.range).toBe(12)

      uniforms = localFogUniforms(scene)
      expect(uniforms.uLocalFogCenterDensity.value[0].w).toBeCloseTo(0.45, 12)
      expect(uniforms.uLocalFogParamsA.value.x).toBe(3)
      expect(uniforms.uLocalFogParamsA.value.y).toBe(1)
      expect(uniforms.uLocalFogShape.value[0].x).toBe(12)
    } finally {
      scene.dispose()
    }
  })

  it('layered light lanes reach the evaluated rig (M06 repair)', () => {
    const scene = new DocumentScene()
    try {
      const clip: AnimationClip = {
        id: 'clip-layered-light',
        name: 'LayeredLight',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'light',
            targetId: 'beam',
            property: 'intensity',
            keys: [
              { frame: 0, value: 2 },
              { frame: 24, value: 2 },
            ],
          },
        ],
        layers: [
          {
            id: 'layer-boost',
            name: 'Boost',
            mode: 'override',
            weight: 1,
            propertyTracks: [
              {
                targetKind: 'light',
                targetId: 'beam',
                property: 'intensity',
                keys: [
                  { frame: 0, value: 7 },
                  { frame: 24, value: 7 },
                ],
              },
            ],
          },
        ],
      }
      const document = mixedDocument(clip)
      scene.sync(document, undefined, { clip, frame: 24 })
      const beam = scene
        .evaluatedLightRig()!
        .lights.find((light) => light.id === 'beam')
      const beamRecord = beam?.record as { intensity?: number } | undefined
      // Layer override (7) wins over the constant base lane (2); the
      // pre-repair base-only evaluator would have reported 2.
      expect(beamRecord?.intensity).toBe(7)
    } finally {
      scene.dispose()
    }
  })

  it('unknown light id still degrades safely to rest (no throw leak, authored fog kept)', () => {
    const scene = new DocumentScene()
    try {
      const clip = mixedClip('ghost-lamp')
      const document = mixedDocument(clip)
      expect(() =>
        scene.sync(document, undefined, { clip, frame: 24 }),
      ).not.toThrow()

      const beam = scene
        .evaluatedLightRig()!
        .lights.find((light) => light.id === 'beam')
      const beamRecord = beam?.record as
        | { intensity?: number; range?: number }
        | undefined
      // Rest evaluation: keyed light lanes AND local-fog lanes are
      // dropped together (existing catch semantics), authored
      // values reach the rig instead.
      expect(beamRecord?.intensity).toBe(2)
      expect(beamRecord?.range).toBe(30)

      const uniforms = localFogUniforms(scene)
      expect(uniforms.uLocalFogActive.value).toBe(1)
      expect(uniforms.uLocalFogCenterDensity.value[0].w).toBeCloseTo(0.1, 12)
      expect(uniforms.uLocalFogParamsA.value.x).toBe(8)
      expect(uniforms.uLocalFogParamsA.value.y).toBe(0)
      expect(uniforms.uLocalFogShape.value[0].x).toBe(20)
    } finally {
      scene.dispose()
    }
  })
})

describe('seeded particles in DocumentScene (R10 wiring)', () => {
  const emitter = {
    id: 'dust-1',
    shape: 'point' as const,
    spawnRate: 5,
    lifetimeSeconds: 2,
    lifetimeJitter: 0,
    velocity: { x: 0, y: 0, z: 0 },
    velocityJitter: 0,
    drag: 0,
    acceleration: { x: 0, y: 0, z: 0 },
    wobbleAmplitude: 0,
    startSize: 0.05,
    endSize: 0.05,
    sizeJitter: 0,
    peakAlpha: 1,
    alphaFadeIn: 0,
    alphaFadeOut: 0,
    softDistance: 0.5,
    seed: 3,
  }

  function seededDocument(extra?: Partial<ProjectDocument>): ProjectDocument {
    return createProject({
      parts: [boxPart()],
      presentation: { seededParticles: { emitters: [emitter] } },
      ...extra,
    })
  }

  it('committed config resolves, evaluates a bounded pool and shows the instanced mesh', () => {
    const scene = new DocumentScene()
    try {
      const document = seededDocument()
      scene.setSeededParticlesTime(0.5)
      scene.sync(document)
      expect(scene.seededParticlePlan()?.emitters).toHaveLength(1)
      expect(scene.seededParticlesConfig()?.emitters?.[0]?.id).toBe('dust-1')
      const pool = scene.seededParticlePool()!
      expect(pool.liveCount).toBeGreaterThan(0)
      expect(pool.liveCount).toBeLessThanOrEqual(1024)
      expect(scene.particleRoot.children).toHaveLength(1)
      expect((scene.particleRoot.children[0] as THREE.Mesh).visible).toBe(true)
      // Particles never enter the document root (picking/bounds/export).
      expect(scene.root.children).not.toContain(scene.particleRoot.children[0])
    } finally {
      scene.dispose()
    }
  })

  it('absent config keeps the mesh hidden and plan null', () => {
    const scene = new DocumentScene()
    try {
      scene.sync(createProject({ parts: [boxPart()] }))
      expect(scene.seededParticlePlan()).toBeNull()
      expect(scene.seededParticlePool()).toBeNull()
      expect(scene.particleRoot.children).toHaveLength(0)
    } finally {
      scene.dispose()
    }
  })

  it('clip seeded lanes merge onto the committed config for the sampled frame', () => {
    const scene = new DocumentScene()
    try {
      const clip = {
        id: 'clip-dust',
        name: 'Dust',
        endFrame: 24,
        loop: false,
        tracks: [],
        fps: 24,
        propertyTracks: [
          {
            targetKind: 'vfx',
            targetId: 'dust-1',
            property: 'seededParticleSpawnRate',
            keys: [
              { frame: 0, value: 5 },
              { frame: 24, value: 20 },
            ],
          },
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'seededParticlesMaxLive',
            keys: [{ frame: 24, value: 64 }],
          },
        ],
      } as unknown as AnimationClip
      const document = { ...seededDocument(), clips: [clip] }
      scene.sync(document, undefined, { clip, frame: 24 })
      expect(scene.seededParticlesConfig()?.emitters?.[0]?.spawnRate).toBe(20)
      expect(scene.seededParticlesConfig()?.maxLiveParticles).toBe(64)
      expect(scene.seededParticlePlan()?.emitters[0]?.spawnRate).toBe(20)
      // Base document untouched.
      expect(document.presentation?.seededParticles?.emitters?.[0]?.spawnRate).toBe(5)
    } finally {
      scene.dispose()
    }
  })

  it('pose-at-birth: a moving parent leaves early particles at their birth pose', () => {
    const scene = new DocumentScene()
    try {
      const rig = createGroup({
        id: 'rig-1',
        name: 'Rig',
        transform: { ...createIdentityTransform(), position: { x: 0, y: 0, z: 0 } },
      })
      const clip = {
        id: 'clip-move',
        name: 'Move',
        endFrame: 24,
        loop: false,
        fps: 24,
        tracks: [
          {
            nodeId: 'rig-1',
            keys: [
              { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              { frame: 24, position: { x: 20, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            ],
          },
        ],
        propertyTracks: [],
      } as unknown as AnimationClip
      const document = createProject({
        groups: [rig],
        parts: [boxPart()],
        clips: [clip],
        presentation: {
          seededParticles: { emitters: [{ ...emitter, parentId: 'rig-1' }] },
        },
      })
      scene.sync(document, undefined, { clip, frame: 24 })
      const pool = scene.seededParticlePool()!
      const byBirth = new Map(pool.particles.map((p) => [p.birthIndex, p]))
      // Birth k=0 at t=0: rig was at x=0 then (sample-time-only sampling
      // would wrongly place it near x=20).
      expect(byBirth.get(0)?.worldPosition[0]).toBeCloseTo(0, 6)
      // Latest birth at t=1: rig at x=20.
      const last = pool.particles[pool.particles.length - 1]!
      expect(last.worldPosition[0]).toBeCloseTo(20, 6)
    } finally {
      scene.dispose()
    }
  })

  it('reverse seek reproduces the identical pool (per-frame invalidation)', () => {
    const scene = new DocumentScene()
    try {
      const document = seededDocument()
      scene.sync(document)
      scene.setSeededParticlesTime(0.5)
      const forward = JSON.parse(JSON.stringify(scene.seededParticlePool())) as unknown
      scene.setSeededParticlesTime(0.1)
      expect(scene.seededParticlePool()).not.toEqual(forward)
      scene.setSeededParticlesTime(0.5)
      expect(scene.seededParticlePool()).toEqual(forward)
    } finally {
      scene.dispose()
    }
  })

  it('host depth provider at the centre fades particles behind a near surface', () => {
    const scene = new DocumentScene()
    try {
      const document = seededDocument()
      const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
      camera.position.set(0, 0, 10)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld(true)
      scene.setSeededParticlesCamera(camera)
      scene.setSeededParticleDepthProvider(() => 0.01)
      scene.setSeededParticlesTime(0.5)
      scene.sync(document)
      const pool = scene.seededParticlePool()!
      expect(pool.liveCount).toBeGreaterThan(0)
      for (const particle of pool.particles) {
        expect(particle.alphaContinuous).toBe(0)
        expect(particle.depthFade).toBe(0)
      }
      // Empty depth (provider null) restores full fade factor 1.
      scene.setSeededParticleDepthProvider(() => null)
      for (const particle of scene.seededParticlePool()!.particles) {
        expect(particle.depthFade).toBe(1)
        expect(particle.alphaContinuous).toBeGreaterThan(0)
      }
    } finally {
      scene.dispose()
    }
  })

  it('preview config evaluates against the live context; next sync clears it', () => {
    const scene = new DocumentScene()
    try {
      const document = seededDocument()
      scene.setSeededParticlesTime(0.5)
      scene.sync(document)
      scene.previewSeededParticles({ emitters: [{ ...emitter, id: 'preview-1', spawnRate: 40 }] })
      expect(scene.seededParticlePlan()?.emitters[0]?.id).toBe('preview-1')
      scene.sync(document)
      expect(scene.seededParticlePlan()?.emitters[0]?.id).toBe('dust-1')
    } finally {
      scene.dispose()
    }
  })

  // B1 regression (3.20 reviewer hazard mirrored in the seeded branch):
  // a mixed light+particle clip must apply BOTH lane sets through
  // sync and applyPose; an unknown light id still degrades safely.
  describe('mixed light+particle clips (B1)', () => {
    const spot = {
      id: 'beam',
      kind: 'spot',
      parentNodeId: null,
      position: { x: 0, y: 0, z: 10 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      enabled: true,
      intensity: 2,
      color: [255, 204, 128],
      range: 30,
      innerAngleDegrees: 15,
      outerAngleDegrees: 30,
    } as unknown as TypedLightRecord

    const mixedClip = (lightTargetId = 'beam'): AnimationClip =>
      ({
        id: 'clip-mixed-particles',
        name: 'Mixed',
        endFrame: 24,
        loop: false,
        fps: 24,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'light',
            targetId: lightTargetId,
            property: 'intensity',
            keys: [
              { frame: 0, value: 2 },
              { frame: 24, value: 5 },
            ],
          },
          {
            targetKind: 'vfx',
            targetId: 'dust-1',
            property: 'seededParticleSpawnRate',
            keys: [
              { frame: 0, value: 5 },
              { frame: 24, value: 20 },
            ],
          },
        ],
      }) as AnimationClip

    function mixedDocument(lightTargetId = 'beam') {
      const clip = mixedClip(lightTargetId)
      return {
        clip,
        document: createProject({
          parts: [boxPart()],
          lights: [spot],
          clips: [clip],
          presentation: { seededParticles: { emitters: [emitter] } },
        }),
      }
    }

    function beamIntensity(scene: DocumentScene): number | undefined {
      const beam = scene.evaluatedLightRig()?.lights.find((l) => l.id === 'beam')
      return (beam?.record as { intensity?: number } | undefined)?.intensity
    }

    it('sync applies light lanes AND seeded lanes (no rest degradation)', () => {
      const scene = new DocumentScene()
      try {
        const { clip, document } = mixedDocument()
        scene.sync(document, undefined, { clip, frame: 24 })
        expect(beamIntensity(scene)).toBe(5)
        expect(scene.seededParticlesConfig()?.emitters?.[0]?.spawnRate).toBe(20)
        expect(scene.seededParticlePlan()?.emitters[0]?.spawnRate).toBe(20)
        expect(document.presentation?.seededParticles?.emitters?.[0]?.spawnRate).toBe(5)
      } finally {
        scene.dispose()
      }
    })

    it('applyPose applies light lanes AND seeded lanes', () => {
      const scene = new DocumentScene()
      try {
        const { clip, document } = mixedDocument()
        scene.sync(document)
        scene.applyPose(document, undefined, { clip, frame: 24 })
        expect(beamIntensity(scene)).toBe(5)
        expect(scene.seededParticlesConfig()?.emitters?.[0]?.spawnRate).toBe(20)
      } finally {
        scene.dispose()
      }
    })

    it('unknown light id still degrades safely to rest without throwing', () => {
      const scene = new DocumentScene()
      try {
        const { clip, document } = mixedDocument('ghost-lamp')
        expect(() => scene.sync(document, undefined, { clip, frame: 24 })).not.toThrow()
        expect(beamIntensity(scene)).toBe(2)
        // Seeded sampler falls back to authored config (rest), never throws.
        expect(scene.seededParticlesConfig()?.emitters?.[0]?.spawnRate).toBe(5)
        expect(() =>
          scene.applyPose(document, undefined, { clip, frame: 24 }),
        ).not.toThrow()
        expect(beamIntensity(scene)).toBe(2)
      } finally {
        scene.dispose()
      }
    })
  })
})

describe('contact AO in DocumentScene (R09 wiring, CPU field)', () => {
  const W = 33
  const H = 33
  function grooveGrid(cx: number) {
    const depthMeters = new Float64Array(W * H)
    const normalsViewForward = new Float64Array(W * H * 3)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        depthMeters[y * W + x] = 5 + Math.max(0, 8 - Math.abs(x - cx)) * 0.04
        const base = (y * W + x) * 3
        normalsViewForward[base + 2] = -1
      }
    }
    return { width: W, height: H, depthMeters, normalsViewForward }
  }
  const orthoParams = {
    nearMeters: 0.1,
    farMeters: 100,
    projection: 'orthographic' as const,
    orthoPixelsPerMeter: 32,
  }
  function contactDocument() {
    return createProject({
      parts: [boxPart()],
      presentation: { contactAO: { radiusMeters: 0.25, contactRadiusMeters: 0.25 } },
    })
  }
  it('no provider: named fallback tier, no field, diagnostics name depth+source', () => {
    const scene = new DocumentScene()
    try {
      const document = contactDocument()
      scene.sync(document)
      expect(scene.contactAOPlan()?.tier).toBe('contact-ao-unavailable')
      expect(scene.contactAODiagnostics()).toContain('contact-ao-depth-unavailable')
      expect(scene.contactAODiagnostics()).toContain('contact-ao-source-unavailable')
      expect(scene.contactAOFieldFactors()).toBeNull()
      expect(scene.contactAOConfig()?.radiusMeters).toBe(0.25)
    } finally {
      scene.dispose()
    }
  })

  it('provider grid computes the CPU field; reverse seek A/B/A is identical', () => {
    const scene = new DocumentScene()
    try {
      const document = contactDocument()
      let cx = 16
      scene.setContactAODepthGridProvider(() => ({
        grid: grooveGrid(cx),
        camera: orthoParams,
      }))
      scene.sync(document)
      expect(scene.contactAOPlan()?.tier).toBe('contact-ao-half-res')
      const a1 = Array.from(scene.contactAOFieldFactors()!)
      expect(a1[H * W * 0 + 16]).toBeLessThan(1) // groove center row pixel darkened below 1
      expect(a1[16 * W + 16]).toBeLessThan(0.95)
      cx = 21
      scene.sync(document)
      const b = Array.from(scene.contactAOFieldFactors()!)
      expect(b).not.toEqual(a1)
      cx = 16
      scene.sync(document)
      expect(Array.from(scene.contactAOFieldFactors()!)).toEqual(a1)
    } finally {
      scene.dispose()
    }
  })

  it('clip contactAO lanes merge onto the authored record for the sampled frame', () => {
    const scene = new DocumentScene()
    try {
      const document = contactDocument()
      scene.setContactAODepthGridProvider(() => ({
        grid: grooveGrid(16),
        camera: orthoParams,
      }))
      const clip = {
        id: 'clip-ao',
        name: 'AO',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            id: 'lane-1',
            targetKind: 'project' as const,
            targetId: 'project',
            property: 'contactAORadiusMeters',
            keys: [
              { frame: 0, value: 0.25 },
              { frame: 24, value: 0.9 },
            ],
          },
        ],
      }
      scene.sync(document, undefined, { clip: clip as never, frame: 24 })
      expect(scene.contactAOConfig()?.radiusMeters).toBeCloseTo(0.9, 12)
      // Base document never mutated.
      expect(document.presentation?.contactAO?.radiusMeters).toBe(0.25)
    } finally {
      scene.dispose()
    }
  })

  // R09 repair B1: three.js view (−Z forward) → library view-forward
  // (+Z away) conversion for contact light directions, exercised
  // through provider + camera + rig (previously untested path).
  function flatGrid() {
    const depthMeters = new Float64Array(W * H).fill(5)
    const normalsViewForward = new Float64Array(W * H * 3)
    for (let i = 0; i < W * H; i++) normalsViewForward[i * 3 + 2] = -1
    return { width: W, height: H, depthMeters, normalsViewForward }
  }
  function rampGrid() {
    // Depth decreases (closer) to the left of centre: occluder side.
    const depthMeters = new Float64Array(W * H)
    const normalsViewForward = new Float64Array(W * H * 3)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        depthMeters[y * W + x] = 5 - Math.max(0, 16 - x) * 0.04
        normalsViewForward[(y * W + x) * 3 + 2] = -1
      }
    }
    return { width: W, height: H, depthMeters, normalsViewForward }
  }
  function identityCamera(): THREE.PerspectiveCamera {
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    camera.position.set(0, 0, 0)
    camera.lookAt(0, 0, -5)
    camera.updateMatrixWorld(true)
    return camera
  }
  function contactUniforms(scene: DocumentScene) {
    const partObject = scene.getPartObject('part-box')!
    const material = partObject.materials.find(
      (entry): entry is THREE.ShaderMaterial =>
        entry instanceof THREE.ShaderMaterial,
    )!
    return material.uniforms
  }

  it('B1: flat grid + canonical legacy directional reads ≈1, not fully darkened', () => {
    const scene = new DocumentScene()
    try {
      // No authored directional: the canonical legacy rig direction.
      const document = contactDocument()
      scene.setContactAODepthGridProvider(() => ({
        grid: flatGrid(),
        camera: orthoParams,
      }))
      scene.setContactAOCamera(identityCamera())
      scene.sync(document)
      const uniforms = contactUniforms(scene)
      expect(uniforms.uContactAODirectionalContact.value).toBeCloseTo(1, 6)
    } finally {
      scene.dispose()
    }
  })

  it('B1: occluder-side directional is contact-darkened below the open side', () => {
    const scene = new DocumentScene()
    try {
      let grid = rampGrid()
      scene.setContactAODepthGridProvider(() => ({ grid, camera: orthoParams }))
      scene.setContactAOCamera(identityCamera())
      const withDirectional = (x: number) =>
        createProject({
          parts: [boxPart()],
          presentation: {
            contactAO: { radiusMeters: 0.25, contactRadiusMeters: 0.25 },
            directional: {
              color: [255, 255, 255],
              intensity: 1,
              // World direction toward the light; three-view z +0.3 is
              // toward the camera => library z −0.3 after the flip.
              direction: { x, y: 0, z: 0.3 },
            },
          },
        })
      scene.sync(withDirectional(-1))
      const occluded = contactUniforms(scene).uContactAODirectionalContact.value as number
      scene.sync(withDirectional(1))
      const open = contactUniforms(scene).uContactAODirectionalContact.value as number
      grid = flatGrid()
      expect(open).toBeCloseTo(1, 6)
      expect(occluded).toBeLessThan(open - 0.05)
      expect(occluded).toBeLessThan(0.9)
    } finally {
      scene.dispose()
    }
  })

  it('B1: point lights use frame-centre surface→light (flat behind-camera ≈1; ramp occluder < open)', () => {
    const scene = new DocumentScene()
    try {
      let grid = flatGrid()
      scene.setContactAODepthGridProvider(() => ({ grid, camera: orthoParams }))
      scene.setContactAOCamera(identityCamera())
      const withPoint = (position: { x: number; y: number; z: number }) =>
        createProject({
          parts: [boxPart()],
          presentation: {
            contactAO: { radiusMeters: 0.25, contactRadiusMeters: 0.25 },
            pointLights: [
              { id: 'pt-1', color: [255, 255, 255], position, intensity: 1, range: 20 },
            ],
          },
        })
      const pointFactor = () =>
        (contactUniforms(scene).uContactAOPointContactFactors.value as number[])[0]!
      // Light behind the camera (world +Z, three-view behind): the
      // centre surface faces it, so the correct factor is exactly 1
      // on a flat grid (the camera→light proxy read 0 here).
      scene.sync(withPoint({ x: 0, y: 0, z: 2 }))
      expect(pointFactor()).toBeCloseTo(1, 6)
      // Ramp grid: light left of centre (closer, between camera and
      // surface) is occluded by the ramp; the mirrored light is open.
      grid = rampGrid()
      scene.sync(withPoint({ x: -3, y: 0, z: -3 }))
      const occluded = pointFactor()
      scene.sync(withPoint({ x: 3, y: 0, z: -3 }))
      const open = pointFactor()
      expect(open).toBeCloseTo(1, 6)
      expect(occluded).toBeLessThan(open - 0.05)
      expect(occluded).toBeLessThan(0.9)
    } finally {
      scene.dispose()
    }
  })

  it('preview path evaluates without a committed sync; next sync clears it', () => {
    const scene = new DocumentScene()
    try {
      const document = contactDocument()
      scene.setContactAODepthGridProvider(() => ({
        grid: grooveGrid(16),
        camera: orthoParams,
      }))
      scene.sync(document)
      scene.previewContactAO({ radiusMeters: 0.9 })
      expect(scene.contactAOConfig()?.radiusMeters).toBe(0.9)
      scene.sync(document)
      expect(scene.contactAOConfig()?.radiusMeters).toBe(0.25)
    } finally {
      scene.dispose()
    }
  })
})

describe('R10 half-res opaque depth target (3.23, headless)', () => {
  const pointEmitter = {
    id: 'dust-depth',
    shape: 'point' as const,
    spawnRate: 5,
    lifetimeSeconds: 2,
    lifetimeJitter: 0,
    velocity: { x: 0, y: 0, z: 0 },
    velocityJitter: 0,
    drag: 0,
    acceleration: { x: 0, y: 0, z: 0 },
    wobbleAmplitude: 0,
    startSize: 0.05,
    endSize: 0.05,
    sizeJitter: 0,
    peakAlpha: 1,
    alphaFadeIn: 0,
    alphaFadeOut: 0,
    softDistance: 0.5,
    seed: 3,
  }

  function depthDocument(): ProjectDocument {
    return createProject({
      parts: [boxPart()],
      presentation: { seededParticles: { emitters: [pointEmitter] } },
    })
  }

  function depthCamera(): THREE.PerspectiveCamera {
    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    return camera
  }

  function depthRenderer() {
    let current: THREE.WebGLRenderTarget | null = null
    const calls: Array<{
      target: THREE.WebGLRenderTarget | null
      visible: string[]
    }> = []
    const renderer = {
      getRenderTarget: () => current,
      setRenderTarget: (target: THREE.WebGLRenderTarget | null) => {
        current = target
      },
      clear: vi.fn(),
      render: (scene: THREE.Scene, _camera: THREE.Camera) => {
        const visible: string[] = []
        scene.traverse((object) => {
          if (object.visible && object.name.length > 0) visible.push(object.name)
        })
        calls.push({ target: current, visible })
      },
    }
    return { renderer, calls, currentTarget: () => current }
  }

  it('creates a half-res NearestFilter DepthTexture target and disposes on resize', () => {
    const target = new SeededParticleDepthTarget()
    const initial = target.state()
    expect(initial.created).toBe(false)
    expect(initial.valid).toBe(false)
    expect(initial.resolutionScale).toBe(0.5)
    expect(seededParticleHalfResolution(801, 501)).toEqual({ width: 400, height: 250 })

    target.resize(800, 600)
    const first = target.renderTarget!
    expect([first.width, first.height]).toEqual([400, 300])
    expect(first.texture.minFilter).toBe(THREE.NearestFilter)
    expect(first.texture.magFilter).toBe(THREE.NearestFilter)
    expect(target.depthTexture).not.toBeNull()
    expect(target.depthTexture!.minFilter).toBe(THREE.NearestFilter)
    expect(target.depthTexture!.magFilter).toBe(THREE.NearestFilter)
    expect(target.depthTexture!.format).toBe(THREE.DepthFormat)
    expect(target.depthTexture!.type).toBe(THREE.UnsignedIntType)
    expect(target.state()).toMatchObject({
      created: true,
      valid: false,
      minFilter: THREE.NearestFilter,
      hasDepthTexture: true,
    })

    const disposeSpy = vi.spyOn(first, 'dispose')
    expect(target.resize(800, 600)).toBe(false)
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(target.resize(400, 300)).toBe(true)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect([target.renderTarget!.width, target.renderTarget!.height]).toEqual([200, 150])

    const beforeInvalidations = target.state().invalidationCount
    target.captureFrame('frame-3')
    expect(target.state().frameKey).toBe('frame-3')
    expect(target.state().invalidationCount).toBe(beforeInvalidations + 1)
    target.dispose()
    expect(target.state().created).toBe(false)
    expect(target.state().valid).toBe(false)
  })

  it('renders opaque depth only, excluding particles, transparents and sky passes', () => {
    const target = new SeededParticleDepthTarget()
    const { renderer, calls, currentTarget } = depthRenderer()
    const scene = new THREE.Scene()
    const opaque = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial(),
    )
    opaque.name = 'opaque'
    const transparent = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ transparent: true }),
    )
    transparent.name = 'transparent'
    const noDepthWrite = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ depthWrite: false }),
    )
    noDepthWrite.name = 'no-depth-write'
    const sky = new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.MeshBasicMaterial(),
    )
    sky.name = 'sky'
    sky.userData.seededParticleDepthExclude = true
    const particleRoot = new THREE.Group()
    particleRoot.name = 'particles'
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.MeshBasicMaterial(),
    )
    quad.name = 'quad'
    particleRoot.add(quad)
    scene.add(opaque, transparent, noDepthWrite, sky, particleRoot)
    const material = createSeededParticleMaterial()

    const rendered = target.renderOpaqueDepth(renderer, scene, depthCamera(), {
      frameKey: 'frame-1',
      width: 800,
      height: 600,
      excludeRoot: particleRoot,
      particleMaterial: material,
    })
    expect(rendered).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.visible).toEqual(['opaque'])
    expect(calls[0]!.target).toBe(target.renderTarget)
    expect(currentTarget()).toBeNull()
    expect(renderer.clear).toHaveBeenCalledWith(true, true, false)
    expect(target.state()).toMatchObject({
      valid: true,
      frameKey: 'frame-1',
      renderCount: 1,
      width: 400,
      height: 300,
    })
    expect(material.uniforms.uSeededDepthTexture!.value).toBe(target.depthTexture)
    expect(
      (material.uniforms.uSeededDepthParams!.value as THREE.Vector4).w,
    ).toBe(0)
    // Visibility restored after the pass.
    expect(transparent.visible).toBe(true)
    expect(noDepthWrite.visible).toBe(true)
    expect(sky.visible).toBe(true)
    expect(quad.visible).toBe(true)
    target.dispose()
  })

  it('matches the CPU centre/min-footprint raycast provider on synthetic depth', () => {
    const scene = new DocumentScene()
    const target = new SeededParticleDepthTarget()
    try {
      const document = depthDocument()
      const camera = depthCamera()
      scene.setSeededParticlesCamera(camera)
      scene.setSeededParticlesTime(0.5)
      scene.sync(document)
      const cpuPool = scene.seededParticlePool()!
      expect(cpuPool.liveCount).toBeGreaterThan(0)

      // Measure the flat document front face distance from the CPU raycast
      // along the first particle centre ray, then encode its view-Z into a
      // synthetic half-res raw depth01 buffer (constant across the plane).
      scene.root.updateMatrixWorld(true)
      const firstParticle = cpuPool.particles[0]!
      const centre = new THREE.Vector3(...firstParticle.worldPosition)
      const rayDir = centre.clone().sub(camera.position).normalize()
      const hit = new THREE.Raycaster(camera.position, rayDir).intersectObjects(
        scene.root.children,
        true,
      )[0]!
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize()
      const viewZ = hit.point.clone().sub(camera.position).dot(forward)
      expect(viewZ).toBeGreaterThan(0)
      const raw = depth01FromMeters(viewZ, camera.near, camera.far, 'perspective')
      const width = 400
      const height = 300
      target.setSyntheticDepth(new Float64Array(width * height).fill(raw), width, height, {
        near: camera.near,
        far: camera.far,
        projection: 'perspective',
      })
      expect(target.state().valid).toBe(true)
      expect(target.state().syntheticDepthLoaded).toBe(true)

      const cameraPosition = { x: camera.position.x, y: camera.position.y, z: camera.position.z }
      const sampled = target.sampleCentreMinFootprint(firstParticle, camera, cameraPosition)!
      expect(sampled).toBeCloseTo(hit.distance, 6)

      scene.attachSeededParticleDepthTarget(target)
      const gpuPool = scene.seededParticlePool()!
      expect(gpuPool.particles).toHaveLength(cpuPool.particles.length)
      for (let i = 0; i < gpuPool.particles.length; i++) {
        expect(gpuPool.particles[i]!.depthFade).toBeCloseTo(cpuPool.particles[i]!.depthFade, 6)
        expect(gpuPool.particles[i]!.alphaContinuous).toBeCloseTo(
          cpuPool.particles[i]!.alphaContinuous,
          6,
        )
      }
      // Detach restores the CPU fallback bit-for-bit; invalidating a bound
      // target also prevents any stale depth from being sampled.
      scene.attachSeededParticleDepthTarget(null)
      expect(scene.seededParticlePool()).toEqual(cpuPool)
      scene.attachSeededParticleDepthTarget(target)
      target.invalidate()
      scene.setSeededParticlesTime(0.5)
      expect(scene.seededParticlePool()).toEqual(cpuPool)
    } finally {
      target.dispose()
      scene.dispose()
    }
  })

  it('min-footprint reduces a single near rib into a uniform particle fade', () => {
    const scene = new DocumentScene()
    const target = new SeededParticleDepthTarget()
    try {
      const camera = depthCamera()
      scene.setSeededParticlesCamera(camera)
      scene.setSeededParticlesTime(0.5)
      scene.sync(depthDocument())
      const particle = scene.seededParticlePool()!.particles[0]!
      const width = 400
      const height = 300
      const empty = new Float64Array(width * height).fill(1)
      const centre = new THREE.Vector3(...particle.worldPosition).project(camera)
      const tx = Math.floor((centre.x * 0.5 + 0.5) * width)
      const ty = Math.floor((centre.y * 0.5 + 0.5) * height)
      // One nearby opaque texel (empty everywhere else).
      empty[ty * width + tx] = depth01FromMeters(1, camera.near, camera.far, 'perspective')
      target.setSyntheticDepth(empty, width, height, {
        near: camera.near,
        far: camera.far,
        projection: 'perspective',
      })
      scene.attachSeededParticleDepthTarget(target)
      for (const p of scene.seededParticlePool()!.particles) {
        expect(p.depthFade).toBe(0)
        expect(p.alphaContinuous).toBe(0)
      }
    } finally {
      target.dispose()
      scene.dispose()
    }
  })

  it('invalidates per sampled frame including reverse seeks and binds shader uniforms', () => {
    const scene = new DocumentScene()
    try {
      const document = depthDocument()
      const camera = depthCamera()
      scene.setSeededParticlesCamera(camera)
      scene.sync(document)
      const { renderer, calls } = depthRenderer()
      const hostScene = new THREE.Scene()
      hostScene.add(scene.root)

      expect(scene.renderSeededParticleDepth(renderer, hostScene, camera, 'f-1', 800, 600)).toBe(true)
      const state1 = scene.seededParticleDepthTarget()!.state()
      expect(state1.frameKey).toBe('f-1')
      expect(state1.invalidationCount).toBeGreaterThan(0)
      expect(state1.renderCount).toBe(1)

      expect(scene.renderSeededParticleDepth(renderer, hostScene, camera, 'f-0', 800, 600)).toBe(true)
      const state2 = scene.seededParticleDepthTarget()!.state()
      expect(state2.frameKey).toBe('f-0')
      expect(state2.invalidationCount).toBe(state1.invalidationCount + 1)
      expect(state2.renderCount).toBe(2)

      expect(scene.renderSeededParticleDepth(renderer, hostScene, camera, 'f-1', 800, 600)).toBe(true)
      const state3 = scene.seededParticleDepthTarget()!.state()
      expect(state3.frameKey).toBe('f-1')
      expect(state3.invalidationCount).toBe(state2.invalidationCount + 1)
      expect(calls).toHaveLength(3)
      // A subsequent seek invalidates the target via the DocumentScene setter.
      scene.setSeededParticlesTime(0.25)
      expect(scene.seededParticleDepthTarget()!.state().valid).toBe(false)
      expect(scene.seededParticleDepthTarget()!.state().frameKey).toBeNull()

      const material = (scene.particleRoot.children[0] as THREE.Mesh).material as THREE.ShaderMaterial
      expect(material.uniforms.uSeededDepthTexture).toBeDefined()
      expect(material.uniforms.uSeededDepthParams).toBeDefined()
      expect(material.uniforms.uSeededDepthRayScale).toBeDefined()
      expect(material.uniforms.uSeededDepthResolution).toBeDefined()
      expect(
        (scene.particleRoot.children[0] as THREE.Mesh).geometry.getAttribute('instanceDepthParams'),
      ).toBeDefined()
      expect(material.fragmentShader).toContain('seededParticleLinearizeViewDepth')
      expect(material.fragmentShader).toContain('seededParticleSoftFade')
      expect(SEEDED_PARTICLE_GLSL).toContain('seededParticleSoftFade')
      expect(SEEDED_PARTICLE_DEPTH_GLSL).toContain('seededParticleLinearizeViewDepth')

      const target = scene.seededParticleDepthTarget()!
      target.setShaderDepthEnabled(true)
      expect(scene.renderSeededParticleDepth(renderer, hostScene, camera, 'f-2', 800, 600)).toBe(true)
      expect((material.uniforms.uSeededDepthParams!.value as THREE.Vector4).w).toBe(1)
      scene.invalidateSeededParticleDepth()
      expect((material.uniforms.uSeededDepthParams!.value as THREE.Vector4).w).toBe(0)
    } finally {
      scene.dispose()
    }
  })
})

describe('contact AO half-res GPU depth/normal target (3.26)', () => {
  const W = 8
  const H = 6
  const near = 0.1
  const far = 100
  const cameraParams = {
    nearMeters: near,
    farMeters: far,
    projection: 'orthographic' as const,
    orthoPixelsPerMeter: 32,
    principalPointX: (W - 1) / 2,
    principalPointY: (H - 1) / 2,
  }
  const resolved = {
    ...DEFAULT_CONTACT_AO,
    radiusMeters: 0.08,
    contactRadiusMeters: 0.08,
  }

  function contactDocument() {
    return createProject({
      parts: [boxPart()],
      presentation: {
        contactAO: { radiusMeters: 0.08, contactRadiusMeters: 0.08 },
      },
    })
  }

  function contactCamera(): THREE.PerspectiveCamera {
    const camera = new THREE.PerspectiveCamera(45, 800 / 600, near, far)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    return camera
  }

  function lightingOf(scene: DocumentScene): DitheredLightingState {
    return (scene as unknown as { lighting: DitheredLightingState }).lighting
  }

  function gpuContactRenderer() {
    let current: THREE.WebGLRenderTarget | null = null
    let clearColor = new THREE.Color(0, 0, 0)
    let clearAlpha = 1
    const calls: Array<{
      target: THREE.WebGLRenderTarget | null
      clearColor: [number, number, number] | null
      overrideMaterial: THREE.Material | null
      visible: string[]
    }> = []
    const renderer = {
      autoClear: true,
      getRenderTarget: () => current,
      setRenderTarget: (target: THREE.WebGLRenderTarget | null) => {
        current = target
      },
      getClearColor: (target: THREE.Color) => target.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (color: THREE.ColorRepresentation, alpha = 1) => {
        clearColor = new THREE.Color(color)
        clearAlpha = alpha
      },
      clear: vi.fn(() => {
        calls.push({
          target: current,
          clearColor: [clearColor.r, clearColor.g, clearColor.b],
          overrideMaterial: null,
          visible: [],
        })
      }),
      render: (scene: THREE.Scene, _camera: THREE.Camera) => {
        const visible: string[] = []
        scene.traverse((object) => {
          if (object.visible && object.name.length > 0) visible.push(object.name)
        })
        const last = calls[calls.length - 1]
        if (last !== undefined) {
          last.overrideMaterial = scene.overrideMaterial
          last.visible = visible
        } else {
          calls.push({
            target: current,
            clearColor: null,
            overrideMaterial: scene.overrideMaterial,
            visible,
          })
        }
      },
    }
    return { renderer, calls, currentTarget: () => current }
  }

  // Top-left linear meters + view-forward normals -> GL bottom-up GPU buffers.
  function encodeGpuBuffers(depthTop: Float64Array, normalsTop?: Float32Array) {
    const raw = new Float64Array(W * H).fill(1)
    const encoded =
      normalsTop !== undefined && normalsTop.length >= W * H * 3
        ? new Float32Array(W * H * 3)
        : undefined
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const src = y * W + x
        const dst = (H - 1 - y) * W + x
        const d = depthTop[src] ?? Number.NaN
        raw[dst] =
          Number.isFinite(d) && d >= 0
            ? depth01FromMeters(d, near, far, 'orthographic')
            : 1
        if (encoded !== undefined && normalsTop !== undefined) {
          const packed = contactAOEncodeNormal(
            normalsTop[src * 3]!,
            normalsTop[src * 3 + 1]!,
            normalsTop[src * 3 + 2]!,
          )
          encoded[dst * 3] = packed[0]
          encoded[dst * 3 + 1] = packed[1]
          encoded[dst * 3 + 2] = packed[2]
        }
      }
    }
    return { raw, encoded }
  }

  function flipBottomUp(factors: Float32Array): Float32Array {
    const out = new Float32Array(factors.length)
    for (let y = 0; y < H; y++) {
      out.set(factors.subarray((H - 1 - y) * W, (H - y) * W), y * W)
    }
    return out
  }

  function flatGrooveBuffers() {
    const depth = new Float64Array(W * H).fill(2)
    const normals = new Float32Array(W * H * 3)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        depth[y * W + x] = 2 - 0.06 * Math.min(Math.abs(y - 2), 3)
        normals[(y * W + x) * 3 + 2] = -1
      }
    }
    return encodeGpuBuffers(depth, normals)
  }

  it('creates NearestFilter half-res depth+normal targets and disposes on resize', () => {
    const target = new ContactAODepthNormalTarget()
    expect(target.state()).toMatchObject({
      created: false,
      valid: false,
      resolutionScale: 0.5,
      gpuWalkEnabled: false,
    })
    expect(target.resize(800, 600)).toBe(true)
    expect([target.state().width, target.state().height]).toEqual([400, 300])
    expect(target.depthRenderTarget!.texture.minFilter).toBe(THREE.NearestFilter)
    expect(target.depthRenderTarget!.texture.magFilter).toBe(THREE.NearestFilter)
    expect(target.depthRenderTarget!.texture.type).toBe(THREE.HalfFloatType)
    expect(target.normalRenderTarget!.texture.minFilter).toBe(THREE.NearestFilter)
    expect(target.normalRenderTarget!.texture.magFilter).toBe(THREE.NearestFilter)
    expect(target.depthTexture).not.toBeNull()
    expect(target.depthTexture!.format).toBe(THREE.DepthFormat)
    expect(target.depthTexture!.type).toBe(THREE.UnsignedIntType)
    expect(target.depthTexture!.minFilter).toBe(THREE.NearestFilter)
    expect(target.depthTexture!.magFilter).toBe(THREE.NearestFilter)
    expect(target.state()).toMatchObject({
      created: true,
      valid: false,
      depthMinFilter: THREE.NearestFilter,
      normalMinFilter: THREE.NearestFilter,
      hasDepthTexture: true,
    })

    const depthDispose = vi.spyOn(target.depthRenderTarget!, 'dispose')
    const normalDispose = vi.spyOn(target.normalRenderTarget!, 'dispose')
    expect(target.resize(800, 600)).toBe(false)
    expect(depthDispose).not.toHaveBeenCalled()
    expect(target.resize(400, 300)).toBe(true)
    expect(depthDispose).toHaveBeenCalledTimes(1)
    expect(normalDispose).toHaveBeenCalledTimes(1)
    expect([target.state().width, target.state().height]).toEqual([200, 150])
    target.dispose()
    expect(target.state().created).toBe(false)
    expect(target.state().valid).toBe(false)
  })

  it('renders linear depth + encoded normals with default clear and excludes helpers', () => {
    const target = new ContactAODepthNormalTarget()
    const { renderer, calls, currentTarget } = gpuContactRenderer()
    const scene = new THREE.Scene()
    const opaque = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial())
    opaque.name = 'opaque'
    const transparent = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ transparent: true }),
    )
    transparent.name = 'transparent'
    const noDepth = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ depthWrite: false }),
    )
    noDepth.name = 'no-depth'
    const sky = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial())
    sky.name = 'sky'
    sky.userData.contactAODepthExclude = true
    const guides = new THREE.Group()
    guides.name = 'guides'
    const outline = new THREE.Group()
    outline.name = 'outline'
    const particles = new THREE.Group()
    particles.name = 'particles'
    scene.add(opaque, transparent, noDepth, sky, guides, outline, particles)
    const camera = contactCamera()

    try {
      expect(
        target.render(renderer, scene, camera, {
          frameKey: 'frame-1',
          width: 800,
          height: 600,
          excludeRoots: [guides, outline, particles],
        }),
      ).toBe(true)
      expect(calls).toHaveLength(2)
      expect(calls[0]!.target).toBe(target.depthRenderTarget)
      expect(calls[1]!.target).toBe(target.normalRenderTarget)
      expect(calls[0]!.clearColor).toEqual([CONTACT_AO_EMPTY_DEPTH, 0, 0])
      expect(calls[1]!.clearColor![0]).toBeCloseTo(0.5, 6)
      expect(calls[1]!.clearColor![1]).toBeCloseTo(0.5, 6)
      expect(calls[1]!.clearColor![2]).toBe(0)
      expect(calls[0]!.visible).toEqual(['opaque'])
      expect(calls[1]!.visible).toEqual(['opaque'])
      expect(calls[0]!.overrideMaterial).not.toBe(calls[1]!.overrideMaterial)
      expect(currentTarget()).toBeNull()
      expect(renderer.autoClear).toBe(true)
      expect(scene.overrideMaterial).toBeNull()
      expect(transparent.visible).toBe(true)
      expect(noDepth.visible).toBe(true)
      expect(sky.visible).toBe(true)
      expect(target.state()).toMatchObject({
        valid: true,
        frameKey: 'frame-1',
        renderCount: 1,
        width: 400,
        height: 300,
        gpuWalkEnabled: true,
        syntheticLoaded: false,
      })
      // Camera unprojection matches the target resolution (half-res focal).
      const params = contactAOCameraParamsFromThree(camera, 400, 300)
      expect(params.projection).toBe('perspective')
      expect(params.focalPixelsY).toBeCloseTo(target.state().cameraParams!.focalPixelsY!, 6)
    } finally {
      target.dispose()
    }
  })

  it('matches CPU↔GLSL field parity on synthetic buffers and gates GPU walk without double darkening', () => {
    const scene = new DocumentScene()
    const target = new ContactAODepthNormalTarget()
    try {
      scene.sync(contactDocument())
      scene.setContactAOCamera(contactCamera())
      const { raw, encoded } = flatGrooveBuffers()
      target.setSyntheticDepthNormal(raw, encoded, W, H, cameraParams)
      scene.attachContactAODepthNormalTarget(target)

      const gridSample = target.gridSample()!
      const cpu = computeContactAOField(gridSample.grid, resolved, cameraParams)
      const gpu = flipBottomUp(
        contactAOScreenAOMirror({
          ...cameraParams,
          rawDepth01: raw,
          encodedNormals: encoded,
          width: W,
          height: H,
          resolved,
        }).factors,
      )
      expect(Array.from(scene.contactAOFieldFactors()!)).toEqual(Array.from(cpu.factors))
      expect(cpu.factors[2 * W + 4]!).toBeLessThan(0.95)
      for (let i = 0; i < cpu.factors.length; i++) {
        expect(gpu[i]).toBeCloseTo(cpu.factors[i]!, 5)
      }
      expect(scene.contactAOPlan()?.tier).toBe('contact-ao-half-res')

      // Default GPU walk state (inactive): CPU field path owns screen AO.
      const lighting = lightingOf(scene)
      expect(lighting.uContactAOGpuActive.value).toBe(0)
      expect(lighting.uContactAOFieldTex.value).not.toBeNull()

      // Enable the compile-able GPU walk: CPU field is cleared (one screen factor).
      target.setSyntheticDepthNormal(raw, encoded, W, H, cameraParams, true)
      scene.attachContactAODepthNormalTarget(target)
      expect(lighting.uContactAOGpuActive.value).toBe(1)
      expect(lighting.uContactAOFieldTex.value).toBeNull()
      expect(lighting.uContactAOFieldSize.value.toArray()).toEqual([0, 0])
      expect(lighting.uContactAODepthTex.value).toBe(target.linearDepthTexture)
      expect(lighting.uContactAONormalTex.value).toBe(target.normalTexture)
      expect(lighting.uContactAOGpuSize.value.toArray()).toEqual([W, H])
      scene.setContactAOViewportSize(800, 600)
      expect(lighting.uContactAOViewportSize.value.toArray()).toEqual([800, 600])
      expect(scene.contactAOFieldFactors()).toBeNull()
      // Z-negation bridge stays intact: flat grid + canonical directional ~ 1
      // (three-view +Z toward viewer negated to library view-forward).
      const flatDepth = new Float64Array(W * H).fill(2)
      const flatNormals = new Float32Array(W * H * 3)
      for (let i = 0; i < W * H; i++) flatNormals[i * 3 + 2] = -1
      const flat = encodeGpuBuffers(flatDepth, flatNormals)
      target.setSyntheticDepthNormal(flat.raw, flat.encoded, W, H, cameraParams, true)
      scene.attachContactAODepthNormalTarget(target)
      expect(lighting.uContactAODirectionalContact.value).toBeCloseTo(1, 2)

      // Default clear / all-empty rawDepth01 (1) -> factor exactly 1 on both paths.
      const empty = new Float64Array(W * H).fill(1)
      target.setSyntheticDepthNormal(empty, encoded, W, H, cameraParams, true)
      scene.attachContactAODepthNormalTarget(target)
      expect(Array.from(target.gridSample()!.grid.depthMeters).every((d) => Number.isNaN(d))).toBe(true)
      for (const f of Array.from(scene.contactAOFieldFactors() ?? [])) expect(f).toBe(1)
      for (const f of contactAOScreenAOMirror({
        ...cameraParams,
        rawDepth01: empty,
        encodedNormals: encoded,
        width: W,
        height: H,
        resolved,
      }).factors) {
        expect(f).toBe(1)
      }
    } finally {
      target.dispose()
      scene.dispose()
    }
  })

  it('invalidates per sampled frame including reverse seeks and named fallbacks', () => {
    const scene = new DocumentScene()
    try {
      const document = contactDocument()
      scene.sync(document)
      scene.setContactAOCamera(contactCamera())
      const { renderer, calls } = gpuContactRenderer()
      const hostScene = new THREE.Scene()
      hostScene.add(scene.root)
      const lighting = lightingOf(scene)

      expect(
        scene.renderContactAODepthNormal(renderer, hostScene, contactCamera(), 'f-1', 800, 600),
      ).toBe(true)
      const target = scene.contactAODepthNormalTarget()!
      const s1 = target.state()
      expect(s1.frameKey).toBe('f-1')
      expect(s1.renderCount).toBe(1)
      expect(s1.invalidationCount).toBeGreaterThan(0)
      expect(lighting.uContactAOGpuActive.value).toBe(1)
      expect(scene.contactAOPlan()?.tier).toBe('contact-ao-half-res')
      // Real GPU render without CPU readback: named diagnostic, contact = 1.
      expect(scene.contactAODiagnostics()).toContain(CONTACT_AO_CONTACT_READBACK_UNAVAILABLE)
      expect(lighting.uContactAODirectionalContact.value).toBe(1)

      expect(
        scene.renderContactAODepthNormal(renderer, hostScene, contactCamera(), 'f-0', 800, 600),
      ).toBe(true)
      const s2 = target.state()
      expect(s2.frameKey).toBe('f-0')
      expect(s2.invalidationCount).toBe(s1.invalidationCount + 1)
      expect(s2.renderCount).toBe(2)

      expect(
        scene.renderContactAODepthNormal(renderer, hostScene, contactCamera(), 'f-1', 800, 600),
      ).toBe(true)
      const s3 = target.state()
      expect(s3.frameKey).toBe('f-1')
      expect(s3.invalidationCount).toBe(s2.invalidationCount + 1)
      expect(calls).toHaveLength(6)

      // A subsequent sync (seek/pose change) invalidates and restores named fallback.
      scene.sync(document)
      expect(target.state().valid).toBe(false)
      expect(target.state().frameKey).toBeNull()
      expect(target.state().gpuWalkEnabled).toBe(false)
      expect(lighting.uContactAOGpuActive.value).toBe(0)
      expect(lighting.uContactAOActive.value).toBe(0)
      expect(scene.contactAOPlan()?.tier).toBe('contact-ao-unavailable')
      expect(scene.contactAODiagnostics()).toContain(CONTACT_AO_DEPTH_UNAVAILABLE)
      expect(scene.contactAODiagnostics()).toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
      expect(resolveContactAO(null).plan).toBeNull()
    } finally {
      scene.dispose()
    }
    expect(scene.contactAODepthNormalTarget()).toBeNull()
  })
})

describe('contact AO material lanes on per-frame applyPose (3.32)', () => {
  function materialBoundPart(id: string, materialId: string): PartRecord {
    const part = boxPart(id)
    return {
      ...part,
      mesh: {
        ...part.mesh,
        faces: part.mesh.faces.map((face) => ({ ...face, materialId })),
      },
    }
  }
  const steel: MaterialRecord = {
    id: 'steel',
    name: 'Steel',
    color: [200, 200, 200, 255],
  }
  const copper: MaterialRecord = {
    id: 'copper',
    name: 'Copper',
    color: [210, 120, 60, 255],
  }
  const ambientWeight = (
    scene: DocumentScene,
    partId: string,
  ): number | undefined => {
    const material = scene.getPartObject(partId)?.materials[0] as
      | THREE.ShaderMaterial
      | undefined
    return material?.uniforms?.uContactAOMaterialAmbientWeight?.value as
      | number
      | undefined
  }
  const materialOf = (
    scene: DocumentScene,
    partId: string,
  ): THREE.Material | undefined => scene.getPartObject(partId)?.materials[0]

  it('sampled animated contactAOMaterialAmbientWeight changes the shader uniform across applyPose frames', () => {
    const scene = new DocumentScene()
    try {
      const clip = {
        id: 'clip-ao-material',
        name: 'AO material',
        endFrame: 24,
        loop: false,
        fps: 24,
        tracks: [],
        propertyTracks: [
          {
            id: 'lane-ambient',
            targetKind: 'material',
            targetId: 'steel',
            property: 'contactAOMaterialAmbientWeight',
            keys: [
              { frame: 0, value: 0.2 },
              { frame: 24, value: 0.9 },
            ],
          },
        ],
      } as unknown as AnimationClip
      const document = createProject({
        parts: [
          materialBoundPart('part-steel', 'steel'),
          materialBoundPart('part-copper', 'copper'),
        ],
        materials: [steel, copper],
        clips: [clip],
        presentation: {
          contactAO: { radiusMeters: 0.25, contactRadiusMeters: 0.25 },
        },
      })
      const builtBefore = renderBatchingStats.partsBuilt
      scene.sync(document)
      expect(ambientWeight(scene, 'part-steel')).toBe(1)
      expect(ambientWeight(scene, 'part-copper')).toBe(1)
      const steelMaterialRest = materialOf(scene, 'part-steel')
      const copperMaterialRest = materialOf(scene, 'part-copper')
      expect(renderBatchingStats.partsBuilt - builtBefore).toBe(2)

      scene.applyPose(document, undefined, { clip, frame: 0 })
      expect(ambientWeight(scene, 'part-steel')).toBeCloseTo(0.2, 12)
      const steelMaterial0 = materialOf(scene, 'part-steel')
      expect(steelMaterial0).not.toBe(steelMaterialRest)
      // Pose-only rebuild: only the part consuming the overridden material
      // is rebuilt, not the whole scene.
      expect(renderBatchingStats.partsBuilt - builtBefore).toBe(3)
      expect(materialOf(scene, 'part-copper')).toBe(copperMaterialRest)
      expect(ambientWeight(scene, 'part-copper')).toBe(1)

      scene.applyPose(document, undefined, { clip, frame: 24 })
      expect(ambientWeight(scene, 'part-steel')).toBeCloseTo(0.9, 12)
      const steelMaterial24 = materialOf(scene, 'part-steel')
      expect(steelMaterial24).not.toBe(steelMaterial0)
      expect(renderBatchingStats.partsBuilt - builtBefore).toBe(4)
      expect(materialOf(scene, 'part-copper')).toBe(copperMaterialRest)

      // Repeating the same sampled frame performs zero material rebuilds.
      scene.applyPose(document, undefined, { clip, frame: 24 })
      expect(materialOf(scene, 'part-steel')).toBe(steelMaterial24)
      expect(renderBatchingStats.partsBuilt - builtBefore).toBe(4)

      // A rest applyPose clears the stale overlay back to shader defaults.
      scene.applyPose(document)
      expect(ambientWeight(scene, 'part-steel')).toBe(1)
      expect(materialOf(scene, 'part-copper')).toBe(copperMaterialRest)
      // Committed material records are never mutated.
      expect(document.materials?.[0]).toEqual(steel)
    } finally {
      scene.dispose()
    }
  })

  it('keeps material uniforms and part identities untouched when sampled lanes have no material override', () => {
    const scene = new DocumentScene()
    try {
      const clip = {
        id: 'clip-ao-project',
        name: 'AO project',
        endFrame: 24,
        loop: false,
        fps: 24,
        tracks: [],
        propertyTracks: [
          {
            id: 'lane-radius',
            targetKind: 'project',
            targetId: 'project',
            property: 'contactAORadiusMeters',
            keys: [
              { frame: 0, value: 0.25 },
              { frame: 24, value: 0.9 },
            ],
          },
        ],
      } as unknown as AnimationClip
      const document = createProject({
        parts: [materialBoundPart('part-steel', 'steel')],
        materials: [steel],
        clips: [clip],
        presentation: {
          contactAO: { radiusMeters: 0.25, contactRadiusMeters: 0.25 },
        },
      })
      scene.sync(document)
      const materialRest = materialOf(scene, 'part-steel')
      const built = renderBatchingStats.partsBuilt
      scene.applyPose(document, undefined, { clip, frame: 0 })
      expect(ambientWeight(scene, 'part-steel')).toBe(1)
      expect(materialOf(scene, 'part-steel')).toBe(materialRest)
      scene.applyPose(document, undefined, { clip, frame: 24 })
      expect(ambientWeight(scene, 'part-steel')).toBe(1)
      expect(materialOf(scene, 'part-steel')).toBe(materialRest)
      expect(renderBatchingStats.partsBuilt).toBe(built)
      expect(scene.contactAOConfig()?.radiusMeters).toBeCloseTo(0.9, 12)
    } finally {
      scene.dispose()
    }
  })
})
