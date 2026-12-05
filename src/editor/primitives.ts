/**
 * Canonical editable meshes for the Add menu.
 *
 * Primitives are modelled in local space with +Y up. Basic solids fit within
 * a unit cube; presets can use different proportions. The plane lies on the
 * local ground plane. A part's transform supplies scaling, rotation and
 * placement. Face loops wind counter-clockwise as seen from outside the solid.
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
  'wedge',
  'pyramid',
  'car-body',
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
  /** Overrides the primitive's default face colours. */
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

const unitBase = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [0.5, -0.5, 0.5],
  [-0.5, -0.5, 0.5],
] as const

function createIndexedMesh(
  options: PrimitiveMeshOptions,
  corners: ReadonlyArray<readonly [number, number, number]>,
  loops: ReadonlyArray<readonly [string, readonly number[]]>,
): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  return {
    vertices: corners.map(([x, y, z], index) =>
      makeVertex(vertexId(index), x, y, z),
    ),
    faces: loops.map(([name, indices]) =>
      makeFace(`${idPrefix}-face-${name}`, indices.map(vertexId), baseColor),
    ),
  }
}

/** A triangular prism with its slope facing +Z. */
export function createWedgeMesh(options: PrimitiveMeshOptions): Mesh {
  const corners = [...unitBase, [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] as const
  return createIndexedMesh(options, corners, [
    ['bottom', [0, 1, 2, 3]],
    ['slope', [3, 2, 5, 4]],
    ['back', [1, 0, 4, 5]],
    ['left', [0, 3, 4]],
    ['right', [2, 1, 5]],
  ])
}

/** A square-based pyramid with a single editable tip. */
export function createPyramidMesh(options: PrimitiveMeshOptions): Mesh {
  return createIndexedMesh(options, [...unitBase, [0, 0.5, 0]], [
    ['bottom', [0, 1, 2, 3]],
    ['front', [3, 2, 4]],
    ['back', [1, 0, 4]],
    ['left', [0, 3, 4]],
    ['right', [2, 1, 4]],
  ])
}

/** A closed car shell with a hood, trunk and sloped cabin. +Z is forward. */
export function createCarBodyMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor } = options
  const bodyColor: Rgba = baseColor ?? [199, 79, 54, 255]
  const windowColor: Rgba = baseColor ?? [73, 107, 132, 255]
  const vertices: MeshVertex[] = []
  const addVertex = (name: string, x: number, y: number, z: number): string => {
    const id = `${idPrefix}-vertex-${name}`
    vertices.push(makeVertex(id, x, y, z))
    return id
  }

  const crossSection = (name: string, z: number) => ({
    floorLeft: addVertex(`${name}-floor-left`, -0.34, -0.32, z),
    floorRight: addVertex(`${name}-floor-right`, 0.34, -0.32, z),
    beltLeft: addVertex(`${name}-belt-left`, -0.4, 0.06, z),
    beltRight: addVertex(`${name}-belt-right`, 0.4, 0.06, z),
  })

  const rear = crossSection('rear', -0.73)
  const rearWindow = crossSection('rear-window', -0.5)
  const windshield = crossSection('windshield', 0.16)
  const front = crossSection('front', 0.73)
  const roofRearLeft = addVertex('roof-rear-left', -0.27, 0.35, -0.36)
  const roofRearRight = addVertex('roof-rear-right', 0.27, 0.35, -0.36)
  const roofFrontLeft = addVertex('roof-front-left', -0.27, 0.35, -0.055)
  const roofFrontRight = addVertex('roof-front-right', 0.27, 0.35, -0.055)

  const face = (name: string, ids: string[], color = bodyColor): SolidFace =>
    makeFace(`${idPrefix}-face-${name}`, ids, color)

  const faces = [
    face('front', [
      front.floorLeft, front.floorRight, front.beltRight, front.beltLeft,
    ]),
    face('rear', [rear.floorRight, rear.floorLeft, rear.beltLeft, rear.beltRight]),
    face('hood', [
      windshield.beltLeft, front.beltLeft, front.beltRight, windshield.beltRight,
    ]),
    face('trunk', [
      rear.beltLeft, rearWindow.beltLeft, rearWindow.beltRight, rear.beltRight,
    ]),
    face('roof', [roofRearLeft, roofFrontLeft, roofFrontRight, roofRearRight]),
    face('windshield', [
      windshield.beltLeft, windshield.beltRight, roofFrontRight, roofFrontLeft,
    ], windowColor),
    face('rear-window', [
      rearWindow.beltRight, rearWindow.beltLeft, roofRearLeft, roofRearRight,
    ], windowColor),
    face('left-window', [
      rearWindow.beltLeft, windshield.beltLeft, roofFrontLeft, roofRearLeft,
    ], windowColor),
    face('right-window', [
      windshield.beltRight, rearWindow.beltRight, roofRearRight, roofFrontRight,
    ], windowColor),
  ]

  const bodySections = [
    { name: 'rear', back: rear, ahead: rearWindow },
    { name: 'middle', back: rearWindow, ahead: windshield },
    { name: 'front', back: windshield, ahead: front },
  ]
  for (const { name, back, ahead } of bodySections) {
    faces.push(
      face(`${name}-bottom`, [
        back.floorLeft, back.floorRight, ahead.floorRight, ahead.floorLeft,
      ]),
      face(`${name}-left`, [
        back.floorLeft, ahead.floorLeft, ahead.beltLeft, back.beltLeft,
      ]),
      face(`${name}-right`, [
        ahead.floorRight, back.floorRight, back.beltRight, ahead.beltRight,
      ]),
    )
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
    case 'wedge':
      return createWedgeMesh(options)
    case 'pyramid':
      return createPyramidMesh(options)
    case 'car-body':
      return createCarBodyMesh(options)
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
