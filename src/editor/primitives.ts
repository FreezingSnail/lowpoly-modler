/**
 * Canonical editable meshes for the Add menu.
 *
 * Every primitive is modelled at unit size in local space with +Y up. Box,
 * cylinder and sphere are centred on the origin; the plane lies on the local
 * ground plane. A part's document transform supplies sizing, rotation and
 * placement, while the generator only produces vertices and ordered face
 * loops. Loops wind counter-clockwise as seen from outside the solid.
 *
 * Face and vertex ids derive from the caller's prefix. Callers must use a
 * prefix that is unique per part so generated ids remain unique across a
 * document and survive a save/reopen round trip.
 */

import {
  createIdentityTransform,
  createPart,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type Rgba,
  type SolidFace,
  type Transform,
  type Vec3,
} from './document'

export const PRIMITIVE_KINDS = [
  'box',
  'plane',
  'cylinder',
  'sphere',
] as const

export type PrimitiveKind = (typeof PRIMITIVE_KINDS)[number]

/** Low-sided cylinder, matching the Add menu's eight-sided description. */
export const CYLINDER_SEGMENTS = 8

/** Longitudinal divisions of the low-resolution sphere. */
export const SPHERE_SEGMENTS = 8

/** Neutral base colour for a newly added primitive with no texture. */
export const DEFAULT_PRIMITIVE_BASE_COLOR: Rgba = [200, 200, 200, 255]

export interface PrimitiveMeshOptions {
  /** Unique id prefix; use the owning part id to keep ids document-wide unique. */
  idPrefix: string
  /** Solid colour for every generated face. */
  baseColor?: Rgba
}

export interface CreatePrimitivePartOptions {
  id: string
  name: string
  kind: PrimitiveKind
  parentGroupId?: string | null
  baseColor?: Rgba
  /** Override the default placement that rests the part on the ground grid. */
  transform?: Transform
}

function makeVertex(id: string, x: number, y: number, z: number): MeshVertex {
  return { id, position: { x, y, z } }
}

function makeFace(
  id: string,
  vertexIds: string[],
  baseColor: Rgba,
): SolidFace {
  return {
    id,
    vertexIds,
    baseColor,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function ringPosition(
  index: number,
  segments: number,
  radius: number,
  y: number,
): Vec3 {
  const angle = (index / segments) * Math.PI * 2
  return {
    x: Math.sin(angle) * radius,
    y,
    z: Math.cos(angle) * radius,
  }
}

/** Unit cube: 8 vertices and 6 outward quads, centred on the origin. */
export function createBoxMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  const vertices: MeshVertex[] = [
    makeVertex(vertexId(0), -0.5, -0.5, -0.5),
    makeVertex(vertexId(1), 0.5, -0.5, -0.5),
    makeVertex(vertexId(2), 0.5, -0.5, 0.5),
    makeVertex(vertexId(3), -0.5, -0.5, 0.5),
    makeVertex(vertexId(4), -0.5, 0.5, -0.5),
    makeVertex(vertexId(5), 0.5, 0.5, -0.5),
    makeVertex(vertexId(6), 0.5, 0.5, 0.5),
    makeVertex(vertexId(7), -0.5, 0.5, 0.5),
  ]

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-bottom`, [0, 1, 2, 3].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-top`, [4, 7, 6, 5].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-front`, [3, 2, 6, 7].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-back`, [1, 0, 4, 5].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-right`, [2, 1, 5, 6].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-left`, [0, 3, 7, 4].map(vertexId), baseColor),
  ]

  return { vertices, faces }
}

/** Unit horizontal plane, one outward +Y quad on the local ground plane. */
export function createPlaneMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  const vertices: MeshVertex[] = [
    makeVertex(vertexId(0), -0.5, 0, 0.5),
    makeVertex(vertexId(1), 0.5, 0, 0.5),
    makeVertex(vertexId(2), 0.5, 0, -0.5),
    makeVertex(vertexId(3), -0.5, 0, -0.5),
  ]

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-top`, [0, 1, 2, 3].map(vertexId), baseColor),
  ]

  return { vertices, faces }
}

/**
 * Eight-sided cylinder with single editable top and bottom caps. Side faces
 * are quads so a later cap resize or pull keeps the ring topology.
 */
export function createCylinderMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options

  const bottomIds: string[] = []
  const topIds: string[] = []
  const vertices: MeshVertex[] = []

  for (let index = 0; index < CYLINDER_SEGMENTS; index += 1) {
    const bottomId = `${idPrefix}-vertex-bottom-${index}`
    const topId = `${idPrefix}-vertex-top-${index}`
    const bottom = ringPosition(index, CYLINDER_SEGMENTS, 0.5, -0.5)
    const top = ringPosition(index, CYLINDER_SEGMENTS, 0.5, 0.5)

    bottomIds.push(bottomId)
    topIds.push(topId)
    vertices.push(
      makeVertex(bottomId, bottom.x, bottom.y, bottom.z),
      makeVertex(topId, top.x, top.y, top.z),
    )
  }

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-bottom-cap`, [...bottomIds].reverse(), baseColor),
    makeFace(`${idPrefix}-face-top-cap`, [...topIds], baseColor),
  ]

  for (let index = 0; index < CYLINDER_SEGMENTS; index += 1) {
    const next = (index + 1) % CYLINDER_SEGMENTS
    faces.push(
      makeFace(
        `${idPrefix}-face-side-${index}`,
        [bottomIds[index], bottomIds[next], topIds[next], topIds[index]],
        baseColor,
      ),
    )
  }

  return { vertices, faces }
}

/**
 * Low-resolution sphere with a single vertex at each pole. Eight longitude
 * segments and three latitude rings produce triangle caps at the poles and
 * quad bands between the rings; no face repeats a pole vertex.
 */
export function createSphereMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const topPoleId = `${idPrefix}-vertex-top-pole`
  const bottomPoleId = `${idPrefix}-vertex-bottom-pole`
  const latitudes = [-Math.PI / 4, 0, Math.PI / 4]
  const vertices: MeshVertex[] = [
    makeVertex(topPoleId, 0, 0.5, 0),
  ]
  const ringIds: string[][] = []

  latitudes.forEach((latitude, ringIndex) => {
    const y = Math.sin(latitude) * 0.5
    const radius = Math.cos(latitude) * 0.5
    const ids: string[] = []

    for (let index = 0; index < SPHERE_SEGMENTS; index += 1) {
      const id = `${idPrefix}-vertex-ring-${ringIndex}-${index}`
      const position = ringPosition(index, SPHERE_SEGMENTS, radius, y)
      ids.push(id)
      vertices.push(makeVertex(id, position.x, position.y, position.z))
    }

    ringIds.push(ids)
  })

  vertices.push(makeVertex(bottomPoleId, 0, -0.5, 0))

  const lowerRing = ringIds[0]
  const upperRing = ringIds[ringIds.length - 1]
  const faces: SolidFace[] = []

  for (let index = 0; index < SPHERE_SEGMENTS; index += 1) {
    const next = (index + 1) % SPHERE_SEGMENTS

    faces.push(
      makeFace(
        `${idPrefix}-face-top-${index}`,
        [topPoleId, upperRing[index], upperRing[next]],
        baseColor,
      ),
    )
    faces.push(
      makeFace(
        `${idPrefix}-face-bottom-${index}`,
        [bottomPoleId, lowerRing[next], lowerRing[index]],
        baseColor,
      ),
    )
  }

  for (let band = 0; band < ringIds.length - 1; band += 1) {
    const lower = ringIds[band]
    const upper = ringIds[band + 1]

    for (let index = 0; index < SPHERE_SEGMENTS; index += 1) {
      const next = (index + 1) % SPHERE_SEGMENTS
      faces.push(
        makeFace(
          `${idPrefix}-face-band-${band}-${index}`,
          [lower[index], lower[next], upper[next], upper[index]],
          baseColor,
        ),
      )
    }
  }

  return { vertices, faces }
}

export function createPrimitiveMesh(
  kind: PrimitiveKind,
  options: PrimitiveMeshOptions,
): Mesh {
  switch (kind) {
    case 'box':
      return createBoxMesh(options)
    case 'plane':
      return createPlaneMesh(options)
    case 'cylinder':
      return createCylinderMesh(options)
    case 'sphere':
      return createSphereMesh(options)
  }
}

function groundTransform(mesh: Mesh): Transform {
  const transform = createIdentityTransform()
  const minY = mesh.vertices.reduce(
    (minimum, vertex) => Math.min(minimum, vertex.position.y),
    Number.POSITIVE_INFINITY,
  )

  if (Number.isFinite(minY)) {
    transform.position = { x: 0, y: minY === 0 ? 0 : -minY, z: 0 }
  }

  return transform
}

/**
 * Build a document part whose mesh is the requested primitive. The default
 * transform rests the part on the ground grid; pass `transform` to override
 * it. Sizing stays in the part's scale and placement in its position.
 */
export function createPrimitivePart(
  options: CreatePrimitivePartOptions,
): PartRecord {
  const mesh = createPrimitiveMesh(options.kind, {
    idPrefix: options.id,
    baseColor: options.baseColor,
  })

  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}
