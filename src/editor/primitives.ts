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
  'chamfered-box',
  'plane',
  'cylinder',
  'tube',
  'sphere',
  'wedge',
  'pyramid',
  'car-body',
] as const

export type PrimitiveKind = (typeof PRIMITIVE_KINDS)[number]

/** Fixed narrow chamfer for the Chamfered Box preset, in model units. */
export const CHAMFER_BEVEL = 0.08

/**
 * Radial segment presets for the round primitives. Omission means the
 * default of 8, which preserves the original low-sided geometry exactly.
 */
export const ROUND_PRIMITIVE_SEGMENT_VALUES = [8, 16, 32] as const

export type RoundPrimitiveSegments =
  (typeof ROUND_PRIMITIVE_SEGMENT_VALUES)[number]

/** Default radial segments for cylinder, tube and sphere creation. */
export const DEFAULT_ROUND_PRIMITIVE_SEGMENTS: RoundPrimitiveSegments = 8

/** The only primitive kinds that accept a `segments` preset. */
export const ROUND_PRIMITIVE_KINDS = ['cylinder', 'tube', 'sphere'] as const

export type RoundPrimitiveKind = (typeof ROUND_PRIMITIVE_KINDS)[number]

export function isRoundPrimitiveKind(
  kind: PrimitiveKind,
): kind is RoundPrimitiveKind {
  return (ROUND_PRIMITIVE_KINDS as readonly string[]).includes(kind)
}

export function isRoundPrimitiveSegments(
  value: unknown,
): value is RoundPrimitiveSegments {
  return (
    typeof value === 'number' &&
    (ROUND_PRIMITIVE_SEGMENT_VALUES as readonly number[]).includes(value)
  )
}

function resolveSmoothShading(options: PrimitiveMeshOptions): boolean {
  if (options.smoothShading === undefined) {
    return false
  }
  if (typeof options.smoothShading !== 'boolean') {
    throw new Error(
      `smoothShading must be a boolean; got ${JSON.stringify(options.smoothShading)}`,
    )
  }
  return options.smoothShading
}

function resolveRoundSegments(options: PrimitiveMeshOptions): number {
  const segments = options.segments ?? DEFAULT_ROUND_PRIMITIVE_SEGMENTS
  if (!isRoundPrimitiveSegments(segments)) {
    throw new Error(
      `segments must be one of ${ROUND_PRIMITIVE_SEGMENT_VALUES.join(', ')}; got ${JSON.stringify(segments)}`,
    )
  }
  return segments
}

/** Low-sided cylinder, matching the Add menu's eight-sided description. */
export const CYLINDER_SEGMENTS = 8

/** Low-sided tube, matching the cylinder's eight-sided outer silhouette. */
export const TUBE_SEGMENTS = 8

/** Practical fixed wall thickness for the editable tube, in model units. */
export const TUBE_WALL_THICKNESS = 0.12

/** Outer radius of the unit-sized tube primitive. */
export const TUBE_OUTER_RADIUS = 0.5

/** Inner bore radius derived from the outer radius and wall thickness. */
export const TUBE_INNER_RADIUS = TUBE_OUTER_RADIUS - TUBE_WALL_THICKNESS

/** Longitudinal divisions of the low-resolution sphere. */
export const SPHERE_SEGMENTS = 8

/** Neutral base colour for a newly added primitive with no texture. */
export const DEFAULT_PRIMITIVE_BASE_COLOR: Rgba = [200, 200, 200, 255]

/**
 * `create-arc` geometry budgets (lowpoly-modler-1p3.9). Mirrored in
 * `editBatchDeclarations.ts` (kept dependency-free for the schema
 * generator); `createArc.test.ts` pins the two sets equal. The hard
 * per-axis caps keep a single command's topology sane; the shared
 * expansion budgets (faces per command / per batch) still apply on top.
 */
export const MIN_ARC_SEGMENTS = 1
export const MAX_ARC_SEGMENTS = 256
/** Smallest closed cross-section polygon is a triangle. */
export const MIN_ARC_TUBE_SEGMENTS = 3
export const MAX_ARC_TUBE_SEGMENTS = 64
/** Largest accepted absolute arc span, in degrees. */
export const MAX_ARC_SPAN_DEGREES = 360

export interface ArcMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** Centreline radius from the +Y axis. Finite and > 0. */
  radius: number
  /** Tube cross-section radius. Finite, > 0 and < `radius`. */
  tubeRadius: number
  /**
   * Signed sweep in degrees, finite, non-zero, |span| <= 360. Angle 0 is
   * +X and increasing angle goes toward +Z (the XZ plane about +Y).
   * Negative spans sweep the other way. |span| = 360 is a complete,
   * seam-welded loop.
   */
  spanDegrees: number
  /** Arc intervals along the sweep: integer 1..256. */
  arcSegments: number
  /** Cross-section sides: integer 3..64. Index 0 sits at outward radial. */
  tubeSegments: number
  /**
   * Fan caps (centre vertex + one triangle per cross-section edge) at
   * each open end of a partial arc. Defaults to true. A complete 360
   * loop has no open ends, so caps are ignored there (no cap faces or
   * centre vertices are emitted).
   */
  caps?: boolean
  /**
   * When true, side quads are tagged smooth (caps stay flat), matching
   * the cylinder/tube convention. Defaults to flat.
   */
  smoothShading?: boolean
}

export interface CreateArcPartOptions extends Omit<ArcMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/**
 * Exact topology counts for an arc. Partial (|span| < 360): rings =
 * arcSegments+1, side quads = arcSegments*tubeSegments, plus (caps ?
 * 2*tubeSegments fan triangles : 0) and 2 cap-centre vertices when capped.
 * Complete (|span| = 360): rings = arcSegments (seam welded, wrap quads),
 * side faces = arcSegments*tubeSegments, no caps regardless of `caps`.
 */
export function countArcGeometry(options: {
  spanDegrees: number
  arcSegments: number
  tubeSegments: number
  caps?: boolean
}): { vertices: number; faces: number } {
  const complete = Math.abs(options.spanDegrees) === 360
  const rings = complete ? options.arcSegments : options.arcSegments + 1
  const capped = !complete && (options.caps ?? true)
  return {
    vertices: rings * options.tubeSegments + (capped ? 2 : 0),
    faces:
      options.arcSegments * options.tubeSegments +
      (capped ? 2 * options.tubeSegments : 0),
  }
}

function resolveArcOptions(options: ArcMeshOptions): {
  caps: boolean
  smooth: boolean
  complete: boolean
} {
  const { radius, tubeRadius, spanDegrees, arcSegments, tubeSegments } = options
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) {
    throw new Error(`arc radius must be a finite number greater than 0; got ${JSON.stringify(radius)}`)
  }
  if (typeof tubeRadius !== 'number' || !Number.isFinite(tubeRadius) || tubeRadius <= 0) {
    throw new Error(`arc tubeRadius must be a finite number greater than 0; got ${JSON.stringify(tubeRadius)}`)
  }
  if (tubeRadius >= radius) {
    throw new Error(
      `arc tubeRadius (${tubeRadius}) must be less than radius (${radius}); at or past the radius the tube hole closes and the swept ring self-intersects`,
    )
  }
  if (
    typeof spanDegrees !== 'number' ||
    !Number.isFinite(spanDegrees) ||
    spanDegrees === 0 ||
    Math.abs(spanDegrees) > MAX_ARC_SPAN_DEGREES
  ) {
    throw new Error(
      `arc spanDegrees must be finite, non-zero and within ±${MAX_ARC_SPAN_DEGREES}; got ${JSON.stringify(spanDegrees)}`,
    )
  }
  if (
    !Number.isSafeInteger(arcSegments) ||
    arcSegments < MIN_ARC_SEGMENTS ||
    arcSegments > MAX_ARC_SEGMENTS
  ) {
    throw new Error(
      `arc arcSegments must be an integer in ${MIN_ARC_SEGMENTS}-${MAX_ARC_SEGMENTS}; got ${JSON.stringify(arcSegments)}`,
    )
  }
  if (
    !Number.isSafeInteger(tubeSegments) ||
    tubeSegments < MIN_ARC_TUBE_SEGMENTS ||
    tubeSegments > MAX_ARC_TUBE_SEGMENTS
  ) {
    throw new Error(
      `arc tubeSegments must be an integer in ${MIN_ARC_TUBE_SEGMENTS}-${MAX_ARC_TUBE_SEGMENTS}; got ${JSON.stringify(tubeSegments)}`,
    )
  }
  if (options.caps !== undefined && typeof options.caps !== 'boolean') {
    throw new Error(`arc caps must be a boolean; got ${JSON.stringify(options.caps)}`)
  }
  const smooth =
    options.smoothShading !== undefined &&
    resolveSmoothShading({ idPrefix: options.idPrefix, smoothShading: options.smoothShading })
  return {
    caps: options.caps ?? true,
    smooth,
    complete: Math.abs(spanDegrees) === MAX_ARC_SPAN_DEGREES,
  }
}

export interface PrimitiveMeshOptions {
  /** Unique id prefix; use the owning part id to keep ids document-wide unique. */
  idPrefix: string
  /** Overrides the primitive's default face colours. */
  baseColor?: Rgba
  /**
   * Radial segments for cylinder, tube and sphere only (8, 16 or 32).
   * Omission means 8, preserving the original default geometry exactly.
   */
  segments?: RoundPrimitiveSegments
  /**
   * Smooth-shading opt-in for cylinder, tube and sphere only. When true,
   * cylinder walls, tube inner/outer walls, and the whole sphere surface
   * are tagged smooth; cylinder caps and tube rims stay flat. Omission
   * (or false) preserves the original flat shading exactly.
   */
  smoothShading?: boolean
}

export interface CreatePrimitivePartOptions {
  id: string
  name: string
  kind: PrimitiveKind
  parentGroupId?: string | null
  baseColor?: Rgba
  /** Radial segments for cylinder, tube and sphere only; defaults to 8. */
  segments?: RoundPrimitiveSegments
  /** Smooth-shading opt-in for cylinder, tube and sphere only; defaults to flat. */
  smoothShading?: boolean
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
  smooth = false,
): SolidFace {
  return {
    id,
    vertexIds,
    baseColor,
    textureId: null,
    slot: null,
    uvs: null,
    ...(smooth ? { smoothShading: true as const } : {}),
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

/**
 * Unit cube with a fixed narrow chamfer along every edge.
 *
 * Each cube corner becomes three inset vertices, one on each adjoining major
 * face. The six major faces stay convex quads, the twelve edges become bevel
 * quads, and each of the eight corners becomes a triangle. Every vertex is
 * shared between the major, bevel and corner faces.
 */
export function createChamferedBoxMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const half = 0.5
  const inset = half - CHAMFER_BEVEL
  const signs = [-1, 1] as const
  const axes = ['x', 'y', 'z'] as const
  type Axis = (typeof axes)[number]
  type Signs = Record<Axis, number>

  const signLabel = (sign: number): string => (sign > 0 ? 'p' : 'n')
  const vertexId = (corner: Signs, axis: Axis): string =>
    `${idPrefix}-vertex-${signLabel(corner.x)}${signLabel(corner.y)}${signLabel(corner.z)}-${axis}`

  const cornerSigns = (
    fixed: ReadonlyArray<readonly [Axis, number]>,
  ): Signs => {
    const corner: Signs = { x: 0, y: 0, z: 0 }
    for (const [axis, value] of fixed) {
      corner[axis] = value
    }
    return corner
  }

  const positionFor = (corner: Signs, axis: Axis): Vec3 => ({
    x: corner.x * (axis === 'x' ? half : inset),
    y: corner.y * (axis === 'y' ? half : inset),
    z: corner.z * (axis === 'z' ? half : inset),
  })

  const vertices: MeshVertex[] = []
  for (const x of signs) {
    for (const y of signs) {
      for (const z of signs) {
        const corner: Signs = { x, y, z }
        for (const axis of axes) {
          const position = positionFor(corner, axis)
          vertices.push(
            makeVertex(vertexId(corner, axis), position.x, position.y, position.z),
          )
        }
      }
    }
  }

  const positions = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position]),
  )

  const faces: SolidFace[] = []
  const addFace = (name: string, ids: string[]): void => {
    const points = ids.map((id) => {
      const position = positions.get(id)
      if (position === undefined) {
        throw new Error(`chamfered box face references unknown vertex ${id}`)
      }
      return position
    })
    const [first, second, third] = points
    const edgeA = {
      x: second.x - first.x,
      y: second.y - first.y,
      z: second.z - first.z,
    }
    const edgeB = {
      x: third.x - first.x,
      y: third.y - first.y,
      z: third.z - first.z,
    }
    const normal = {
      x: edgeA.y * edgeB.z - edgeA.z * edgeB.y,
      y: edgeA.z * edgeB.x - edgeA.x * edgeB.z,
      z: edgeA.x * edgeB.y - edgeA.y * edgeB.x,
    }
    const centroid = points.reduce(
      (sum, point) => ({
        x: sum.x + point.x / points.length,
        y: sum.y + point.y / points.length,
        z: sum.z + point.z / points.length,
      }),
      { x: 0, y: 0, z: 0 },
    )
    const outward =
      normal.x * centroid.x + normal.y * centroid.y + normal.z * centroid.z
    faces.push(
      makeFace(
        `${idPrefix}-face-${name}`,
        outward < 0 ? [...ids].reverse() : ids,
        baseColor,
      ),
    )
  }

  const majorName = (axis: Axis, sign: number): string => {
    if (axis === 'x') {
      return sign > 0 ? 'right' : 'left'
    }
    if (axis === 'y') {
      return sign > 0 ? 'top' : 'bottom'
    }
    return sign > 0 ? 'front' : 'back'
  }

  for (const axis of axes) {
    const [u, v] = axes.filter((candidate) => candidate !== axis) as [
      Axis,
      Axis,
    ]
    for (const sign of signs) {
      const faceSigns = [
        cornerSigns([[axis, sign], [u, -1], [v, -1]]),
        cornerSigns([[axis, sign], [u, 1], [v, -1]]),
        cornerSigns([[axis, sign], [u, 1], [v, 1]]),
        cornerSigns([[axis, sign], [u, -1], [v, 1]]),
      ]
      addFace(
        majorName(axis, sign),
        faceSigns.map((corner) => vertexId(corner, axis)),
      )
    }
  }

  const edgePairs: ReadonlyArray<readonly [Axis, Axis]> = [
    ['x', 'y'],
    ['x', 'z'],
    ['y', 'z'],
  ]
  for (const [a, b] of edgePairs) {
    const along = axes.find((axis) => axis !== a && axis !== b) as Axis
    for (const signA of signs) {
      for (const signB of signs) {
        const start = cornerSigns([[a, signA], [b, signB], [along, -1]])
        const end = cornerSigns([[a, signA], [b, signB], [along, 1]])
        addFace(`bevel-${a}${b}-${signLabel(signA)}${signLabel(signB)}`, [
          vertexId(start, a),
          vertexId(end, a),
          vertexId(end, b),
          vertexId(start, b),
        ])
      }
    }
  }

  for (const x of signs) {
    for (const y of signs) {
      for (const z of signs) {
        const corner: Signs = { x, y, z }
        addFace(`corner-${signLabel(x)}${signLabel(y)}${signLabel(z)}`, [
          vertexId(corner, 'x'),
          vertexId(corner, 'y'),
          vertexId(corner, 'z'),
        ])
      }
    }
  }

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
 * Cylinder with single editable top and bottom caps. Side faces are quads so
 * a later cap resize or pull keeps the ring topology. Defaults to eight
 * segments; 16 and 32 give finer silhouettes through the same topology.
 */
export function createCylinderMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)

  const bottomIds: string[] = []
  const topIds: string[] = []
  const vertices: MeshVertex[] = []

  for (let index = 0; index < segments; index += 1) {
    const bottomId = `${idPrefix}-vertex-bottom-${index}`
    const topId = `${idPrefix}-vertex-top-${index}`
    const bottom = ringPosition(index, segments, 0.5, -0.5)
    const top = ringPosition(index, segments, 0.5, 0.5)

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

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments
    faces.push(
      makeFace(
        `${idPrefix}-face-side-${index}`,
        [bottomIds[index], bottomIds[next], topIds[next], topIds[index]],
        baseColor,
        smooth,
      ),
    )
  }

  return { vertices, faces }
}

/**
 * Upright open tube with a practical fixed wall thickness. Defaults to
 * eight segments; 16 and 32 apply the same count to both walls.
 *
 * Outer and inner side quads share top and bottom rings, and each end gets a
 * ring of annular cap quads. The bore stays open at both ends: no face covers
 * the centre, so the inner wall is visible through either opening. Outer
 * faces wind outward; inner faces and caps wind according to the solid, which
 * points the inner wall normals toward the bore axis.
 */
export function createTubeMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)

  const outerBottomIds: string[] = []
  const outerTopIds: string[] = []
  const innerBottomIds: string[] = []
  const innerTopIds: string[] = []
  const vertices: MeshVertex[] = []

  for (let index = 0; index < segments; index += 1) {
    const ids = {
      outerBottom: `${idPrefix}-vertex-outer-bottom-${index}`,
      outerTop: `${idPrefix}-vertex-outer-top-${index}`,
      innerBottom: `${idPrefix}-vertex-inner-bottom-${index}`,
      innerTop: `${idPrefix}-vertex-inner-top-${index}`,
    }
    const outerBottom = ringPosition(
      index,
      segments,
      TUBE_OUTER_RADIUS,
      -0.5,
    )
    const outerTop = ringPosition(
      index,
      segments,
      TUBE_OUTER_RADIUS,
      0.5,
    )
    const innerBottom = ringPosition(
      index,
      segments,
      TUBE_INNER_RADIUS,
      -0.5,
    )
    const innerTop = ringPosition(index, segments, TUBE_INNER_RADIUS, 0.5)

    outerBottomIds.push(ids.outerBottom)
    outerTopIds.push(ids.outerTop)
    innerBottomIds.push(ids.innerBottom)
    innerTopIds.push(ids.innerTop)
    vertices.push(
      makeVertex(ids.outerBottom, outerBottom.x, outerBottom.y, outerBottom.z),
      makeVertex(ids.outerTop, outerTop.x, outerTop.y, outerTop.z),
      makeVertex(ids.innerBottom, innerBottom.x, innerBottom.y, innerBottom.z),
      makeVertex(ids.innerTop, innerTop.x, innerTop.y, innerTop.z),
    )
  }

  const faces: SolidFace[] = []

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments
    faces.push(
      makeFace(
        `${idPrefix}-face-outer-side-${index}`,
        [
          outerBottomIds[index],
          outerBottomIds[next],
          outerTopIds[next],
          outerTopIds[index],
        ],
        baseColor,
        smooth,
      ),
      makeFace(
        `${idPrefix}-face-inner-side-${index}`,
        [
          innerBottomIds[index],
          innerTopIds[index],
          innerTopIds[next],
          innerBottomIds[next],
        ],
        baseColor,
        smooth,
      ),
      makeFace(
        `${idPrefix}-face-bottom-cap-${index}`,
        [
          outerBottomIds[index],
          innerBottomIds[index],
          innerBottomIds[next],
          outerBottomIds[next],
        ],
        baseColor,
      ),
      makeFace(
        `${idPrefix}-face-top-cap-${index}`,
        [
          outerTopIds[index],
          outerTopIds[next],
          innerTopIds[next],
          innerTopIds[index],
        ],
        baseColor,
      ),
    )
  }

  return { vertices, faces }
}

/**
 * Sphere with a single vertex at each pole. The default eight longitude
 * segments use three latitude rings evenly spaced from -45° to +45°; 16 and
 * 32 segments use 7 and 15 rings at the same endpoints, so the default mesh
 * is unchanged. Triangle caps at the poles and quad bands between the rings
 * keep every face free of a repeated pole vertex.
 */
export function createSphereMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)
  const topPoleId = `${idPrefix}-vertex-top-pole`
  const bottomPoleId = `${idPrefix}-vertex-bottom-pole`
  const ringCount = segments / 2 - 1
  const latitudes = Array.from({ length: ringCount }, (_, ringIndex) =>
    ringCount === 1
      ? 0
      : -Math.PI / 4 + (ringIndex * (Math.PI / 2)) / (ringCount - 1),
  )
  const vertices: MeshVertex[] = [
    makeVertex(topPoleId, 0, 0.5, 0),
  ]
  const ringIds: string[][] = []

  latitudes.forEach((latitude, ringIndex) => {
    const y = Math.sin(latitude) * 0.5
    const radius = Math.cos(latitude) * 0.5
    const ids: string[] = []

    for (let index = 0; index < segments; index += 1) {
      const id = `${idPrefix}-vertex-ring-${ringIndex}-${index}`
      const position = ringPosition(index, segments, radius, y)
      ids.push(id)
      vertices.push(makeVertex(id, position.x, position.y, position.z))
    }

    ringIds.push(ids)
  })

  vertices.push(makeVertex(bottomPoleId, 0, -0.5, 0))

  const lowerRing = ringIds[0]
  const upperRing = ringIds[ringIds.length - 1]
  const faces: SolidFace[] = []

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments

    faces.push(
      makeFace(
        `${idPrefix}-face-top-${index}`,
        [topPoleId, upperRing[index], upperRing[next]],
        baseColor,
        smooth,
      ),
    )
    faces.push(
      makeFace(
        `${idPrefix}-face-bottom-${index}`,
        [bottomPoleId, lowerRing[next], lowerRing[index]],
        baseColor,
        smooth,
      ),
    )
  }

  for (let band = 0; band < ringIds.length - 1; band += 1) {
    const lower = ringIds[band]
    const upper = ringIds[band + 1]

    for (let index = 0; index < segments; index += 1) {
      const next = (index + 1) % segments
      faces.push(
        makeFace(
          `${idPrefix}-face-band-${band}-${index}`,
          [lower[index], lower[next], upper[next], upper[index]],
          baseColor,
          smooth,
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

/**
 * One open tubular arc: a circular tube cross-section swept along an arc
 * of `radius` in the XZ plane about +Y.
 *
 * Convention: ring angle θ starts at +X and increases toward +Z
 * (`centre = radius*(cos θ, 0, sin θ)`); ring i sits at
 * θi = spanDegrees * i / arcSegments. A tube vertex j sits at
 * centre + tubeRadius*(cos φj * radial + sin φj * +Y), φj = 2πj/tubeSegments,
 * radial = (cos θ, 0, sin θ) — so j=0 is the outermost point, and the
 * cross-section lies in the plane spanned by the radial direction and +Y.
 * A negative span sweeps θ decreasing; face loops are reversed so faces
 * still wind outward (positive signed volume when capped/complete).
 *
 * Partial arcs have arcSegments+1 rings including both endpoints.
 * Complete (±360) arcs weld the seam: arcSegments rings, wrap quads from
 * the last ring back to the first, and no caps (there are no open ends).
 * Partial caps are fans — a centre vertex on the centreline at each end
 * plus one triangle per cross-section edge — rather than the cylinder's
 * single ngon cap: a fan keeps every face a triangle whose normal is the
 * axial end direction, stays valid for tubeSegments=3, and matches the
 * sphere's pole-fan convention; side quads remain single quad faces.
 *
 * Counts (see {@link countArcGeometry}): side faces arcSegments *
 * tubeSegments; capped partial adds 2*tubeSegments triangles and 2
 * centre vertices. Vertex ids are `${idPrefix}-vertex-ring-${i}-${j}`
 * (cap centres `-vertex-cap-start` / `-vertex-cap-end`); face ids are
 * `-face-side-${i}-${j}`, `-face-cap-start-${j}`, `-face-cap-end-${j}`.
 */
export function createArcMesh(options: ArcMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const { radius, tubeRadius, spanDegrees, arcSegments, tubeSegments } = options
  const { caps, smooth, complete } = resolveArcOptions(options)
  const negative = spanDegrees < 0
  const capped = !complete && caps
  const ringCount = complete ? arcSegments : arcSegments + 1
  const vertexId = (ring: number, j: number): string =>
    `${idPrefix}-vertex-ring-${ring}-${j}`

  const vertices: MeshVertex[] = []
  const ringIds: string[][] = []
  for (let ring = 0; ring < ringCount; ring += 1) {
    const theta = ((spanDegrees * ring) / arcSegments) * (Math.PI / 180)
    const cosT = Math.cos(theta)
    const sinT = Math.sin(theta)
    const ids: string[] = []
    for (let j = 0; j < tubeSegments; j += 1) {
      const phi = (j / tubeSegments) * Math.PI * 2
      const radial = Math.cos(phi) * tubeRadius
      const id = vertexId(ring, j)
      ids.push(id)
      vertices.push(
        makeVertex(
          id,
          radius * cosT + radial * cosT,
          Math.sin(phi) * tubeRadius,
          radius * sinT + radial * sinT,
        ),
      )
    }
    ringIds.push(ids)
  }

  const flip = (ids: string[]): string[] => (negative ? [...ids].reverse() : ids)
  const faces: SolidFace[] = []
  for (let i = 0; i < arcSegments; i += 1) {
    const nextRing = complete ? (i + 1) % arcSegments : i + 1
    for (let j = 0; j < tubeSegments; j += 1) {
      const nextJ = (j + 1) % tubeSegments
      faces.push(
        makeFace(
          `${idPrefix}-face-side-${i}-${j}`,
          flip([
            ringIds[i][j],
            ringIds[i][nextJ],
            ringIds[nextRing][nextJ],
            ringIds[nextRing][j],
          ]),
          baseColor,
          smooth,
        ),
      )
    }
  }

  if (capped) {
    const startTheta = 0
    const endTheta = spanDegrees * (Math.PI / 180)
    const startId = `${idPrefix}-vertex-cap-start`
    const endId = `${idPrefix}-vertex-cap-end`
    vertices.push(
      makeVertex(startId, radius * Math.cos(startTheta), 0, radius * Math.sin(startTheta)),
      makeVertex(endId, radius * Math.cos(endTheta), 0, radius * Math.sin(endTheta)),
    )
    const first = ringIds[0]
    const last = ringIds[ringCount - 1]
    for (let j = 0; j < tubeSegments; j += 1) {
      const nextJ = (j + 1) % tubeSegments
      // Positive sweep: start cap faces -tangent, end cap faces +tangent.
      faces.push(
        makeFace(
          `${idPrefix}-face-cap-start-${j}`,
          flip([startId, first[nextJ], first[j]]),
          baseColor,
        ),
        makeFace(
          `${idPrefix}-face-cap-end-${j}`,
          flip([endId, last[j], last[nextJ]]),
          baseColor,
        ),
      )
    }
  }

  return { vertices, faces }
}

/** Build a document part whose mesh is one tubular arc. See {@link createArcMesh}. */
export function createArcPart(options: CreateArcPartOptions): PartRecord {
  const mesh = createArcMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    radius: options.radius,
    tubeRadius: options.tubeRadius,
    spanDegrees: options.spanDegrees,
    arcSegments: options.arcSegments,
    tubeSegments: options.tubeSegments,
    caps: options.caps,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

export function createPrimitiveMesh(
  kind: PrimitiveKind,
  options: PrimitiveMeshOptions,
): Mesh {
  if (options.smoothShading !== undefined) {
    if (typeof options.smoothShading !== 'boolean') {
      throw new Error(
        `smoothShading must be a boolean; got ${JSON.stringify(options.smoothShading)}`,
      )
    }
    if (!isRoundPrimitiveKind(kind)) {
      throw new Error(
        `smoothShading is only supported for cylinder, tube and sphere primitives; got kind ${JSON.stringify(kind)}`,
      )
    }
  }
  if (options.segments !== undefined) {
    if (!isRoundPrimitiveKind(kind)) {
      throw new Error(
        `segments is only supported for cylinder, tube and sphere primitives; got kind ${JSON.stringify(kind)}`,
      )
    }
    // Validate the preset value even for untyped JS callers.
    resolveRoundSegments(options)
  }
  switch (kind) {
    case 'box':
      return createBoxMesh(options)
    case 'chamfered-box':
      return createChamferedBoxMesh(options)
    case 'plane':
      return createPlaneMesh(options)
    case 'cylinder':
      return createCylinderMesh(options)
    case 'tube':
      return createTubeMesh(options)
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
    segments: options.segments,
    smoothShading: options.smoothShading,
  })

  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}
