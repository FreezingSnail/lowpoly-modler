/**
 * Acceptance fixture for the animated exhaust-flame workflow.
 *
 * This module is fixture/test code, not a production editor path. It authors a
 * self-contained low-poly exhaust flame through the same live editor API the
 * MCP bridge exposes: inspect, build groups and parts, make solid faces
 * paintable, draw hot/cool colours, move pivots before any key, create a loop
 * clip, and key position/rotation/scale at staggered phase frames.
 *
 * The model uses four tapered pyramid tongues plus two vertical cross cards.
 * The cards are deliberately single-face planes so the export path exercises
 * the dependency bead's double-sided material rule. No new primitive is used.
 */

import type { Quaternion, Rgba, Vec3 } from '../editor/document'
import { createProject } from '../editor/document'
import type { EditCommand, SceneInspection } from './editDsl'
import type { LiveEditorApi } from './liveEditorApi'

export const FLAME_FIXTURE_NAME = 'Exhaust Flame Fixture'

export const FLAME_FIXTURE_NAMES = {
  exhaustRig: 'Exhaust Rig',
  flameRig: 'Flame Rig',
  nozzle: 'Exhaust Nozzle',
  cardA: 'Flame Cross A',
  cardB: 'Flame Cross B',
  tongues: ['Flame A', 'Flame B', 'Flame C', 'Flame D'] as const,
  clip: 'Exhaust Flame Flicker',
} as const

export const FLAME_FIXTURE_IDS = {
  exhaustRig: 'group-exhaust-rig',
  flameRig: 'group-flame-rig',
  clip: 'clip-exhaust-flame',
} as const

/** Tongue rest scale; keyed scale is absolute and multiplies the pulse factors. */
export const FLAME_TONGUE_REST_SCALE: Vec3 = { x: 0.18, y: 1, z: 0.18 }

/** Rig-local base positions for the four staggered tongues. */
export const FLAME_TONGUE_POSITIONS: readonly Vec3[] = [
  { x: -0.09, y: 0, z: -0.09 },
  { x: 0.09, y: 0, z: -0.09 },
  { x: -0.09, y: 0, z: 0.09 },
  { x: 0.09, y: 0, z: 0.09 },
]

/** Keys are authored at these phase frames inside the 24-frame loop. */
export const FLAME_PHASE_FRAMES = [0, 6, 12, 18, 24] as const
export const FLAME_CLIP_END_FRAME = 24 as const
export const FLAME_FPS = 24 as const

/** Approximate squash-stretch pulse, shared by every tongue with a phase shift. */
export const FLAME_SCALE_Y = [0.75, 1.25, 0.95, 1.18, 0.75] as const
/** Inverse-ish X/Z pulse so the tongues keep a roughly constant volume. */
export const FLAME_SCALE_XZ = [1.15, 0.86, 1.03, 0.9, 1.15] as const
/** Small rotation sway in degrees; the sign alternates across the phase. */
export const FLAME_SWAY_DEGREES = [0, 4, -1, 3, 0] as const

export const FLAME_COLORS = {
  nozzle: [58, 60, 66, 255] as Rgba,
  card: [196, 45, 24, 255] as Rgba,
  hot: [255, 214, 68, 255] as Rgba,
  mid: [255, 128, 28, 255] as Rgba,
  cool: [176, 36, 18, 255] as Rgba,
} as const

/** Deterministic pose for one tongue at one authored phase frame. */
export interface FlameTonguePose {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

function multiplyQuaternion(left: Quaternion, right: Quaternion): Quaternion {
  return {
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  }
}

function axisQuaternion(axis: 'x' | 'y' | 'z', degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  const sine = Math.sin(half)
  return {
    x: axis === 'x' ? sine : 0,
    y: axis === 'y' ? sine : 0,
    z: axis === 'z' ? sine : 0,
    w: Math.cos(half),
  }
}

/**
 * Phase index for a tongue at an absolute clip frame. Each tongue is offset by
 * one six-frame step; frame 0 and frame 24 resolve to the same index.
 */
export function flamePhaseIndex(tongueIndex: number, frame: number): number {
  const local = ((((frame + tongueIndex * 6) % 24) + 24) % 24) / 6
  return Math.round(local) % 4
}

/**
 * Pose at one absolute clip frame. Position stays above the nozzle mouth and
 * the sway is intentionally small. Frame 0 and 24 are identical for every
 * tongue because the phase wraps on the 24-frame loop.
 */
export function flamePoseAt(
  tongueIndex: number,
  frame: number,
): FlameTonguePose {
  const phase = flamePhaseIndex(tongueIndex, frame)
  const base = FLAME_TONGUE_POSITIONS[tongueIndex]
  const vertical = FLAME_SCALE_Y[phase]
  const lateral = FLAME_SCALE_XZ[phase]
  const sway = FLAME_SWAY_DEGREES[phase]
  const rotation = axisQuaternion('y', sway)

  return {
    position: {
      x: base.x,
      y: 0.01 * (vertical - FLAME_SCALE_Y[0]),
      z: base.z,
    },
    rotation,
    scale: {
      x: FLAME_TONGUE_REST_SCALE.x * lateral,
      y: vertical,
      z: FLAME_TONGUE_REST_SCALE.z * lateral,
    },
  }
}

export interface FlameFixtureModel {
  inspection: SceneInspection
  revision: number
  rigId: string
  nozzleId: string
  tongueIds: string[]
  cardIds: string[]
  paintableFaceIds: string[]
}

export interface FlameFixtureAuthored extends FlameFixtureModel {
  clipId: string
  revision: number
}

function requireOk(
  result: ReturnType<LiveEditorApi['execute']>,
): asserts result is Extract<typeof result, { ok: true }> {
  if (!result.ok) {
    throw new Error(
      `Flame fixture batch was rejected (${result.code}): ${JSON.stringify(
        result.issues,
      )}`,
    )
  }
}

function executeBatch(
  api: LiveEditorApi,
  revision: number,
  label: string,
  commands: EditCommand[],
): number {
  const result = api.execute({
    dslVersion: 1,
    baseRevision: revision,
    label,
    commands,
  })
  requireOk(result)
  return result.revision
}

function findNodeId(inspection: SceneInspection, name: string): string {
  const node =
    inspection.groups.find((candidate) => candidate.name === name) ??
    inspection.parts.find((candidate) => candidate.name === name)
  if (node === undefined) {
    throw new Error(`flame fixture is missing node "${name}"`)
  }
  return node.id
}

function facesOfPart(inspection: SceneInspection, partId: string): string[] {
  return inspection.faces
    .filter((face) => face.partId === partId)
    .map((face) => face.id)
}

/** Create an empty project suitable for the fixture. */
export function createFlameProject() {
  return createProject({
    id: 'project-flame-fixture',
    name: FLAME_FIXTURE_NAME,
  })
}

/**
 * Build only the static model: exhaust, rigs, four tongues and two cross
 * cards. Faces are not allocated or painted yet, and no clip exists. This is
 * the starting point for the human Animate-mode path.
 */
export function authorFlameModel(api: LiveEditorApi): FlameFixtureModel {
  const initial = api.inspect()
  const cardRotation = multiplyQuaternion(
    axisQuaternion('y', 90),
    axisQuaternion('x', 90),
  )
  const py = FLAME_TONGUE_REST_SCALE.y * 0.5

  const modelCommands: EditCommand[] = [
    {
      type: 'create-group',
      groupId: FLAME_FIXTURE_IDS.exhaustRig,
      name: FLAME_FIXTURE_NAMES.exhaustRig,
    },
    {
      type: 'create-group',
      groupId: FLAME_FIXTURE_IDS.flameRig,
      name: FLAME_FIXTURE_NAMES.flameRig,
      parentGroupId: FLAME_FIXTURE_IDS.exhaustRig,
    },
    {
      type: 'add-part',
      primitive: 'tube',
      name: FLAME_FIXTURE_NAMES.nozzle,
      parentGroupId: FLAME_FIXTURE_IDS.exhaustRig,
      position: { x: 0, y: -0.4, z: 0 },
      scale: { x: 0.8, y: 0.8, z: 0.8 },
      baseColor: FLAME_COLORS.nozzle,
    },
    ...FLAME_FIXTURE_NAMES.tongues.map(
      (name, index): EditCommand => ({
        type: 'add-part',
        primitive: 'pyramid',
        name,
        parentGroupId: FLAME_FIXTURE_IDS.flameRig,
        position: {
          x: FLAME_TONGUE_POSITIONS[index].x,
          y: py,
          z: FLAME_TONGUE_POSITIONS[index].z,
        },
        scale: { ...FLAME_TONGUE_REST_SCALE },
        baseColor: FLAME_COLORS.mid,
      }),
    ),
    {
      type: 'add-part',
      primitive: 'plane',
      name: FLAME_FIXTURE_NAMES.cardA,
      parentGroupId: FLAME_FIXTURE_IDS.flameRig,
      position: { x: 0, y: 0.5, z: 0 },
      rotation: axisQuaternion('x', 90),
      scale: { x: 0.28, y: 0.28, z: 1 },
      baseColor: FLAME_COLORS.card,
    },
    {
      type: 'add-part',
      primitive: 'plane',
      name: FLAME_FIXTURE_NAMES.cardB,
      parentGroupId: FLAME_FIXTURE_IDS.flameRig,
      position: { x: 0, y: 0.5, z: 0 },
      rotation: cardRotation,
      scale: { x: 0.28, y: 0.28, z: 1 },
      baseColor: FLAME_COLORS.card,
    },
  ]

  const revision = executeBatch(api, initial.revision, 'Flame model', modelCommands)
  const afterModel = api.inspect()
  const tongueIds = FLAME_FIXTURE_NAMES.tongues.map((name) =>
    findNodeId(afterModel, name),
  )
  const cardIds = [
    findNodeId(afterModel, FLAME_FIXTURE_NAMES.cardA),
    findNodeId(afterModel, FLAME_FIXTURE_NAMES.cardB),
  ]
  const nozzleId = findNodeId(afterModel, FLAME_FIXTURE_NAMES.nozzle)
  const paintableFaceIds = [
    ...tongueIds.flatMap((partId) => facesOfPart(afterModel, partId)),
    ...cardIds.flatMap((partId) => facesOfPart(afterModel, partId)),
  ]

  return {
    inspection: afterModel,
    revision,
    rigId: FLAME_FIXTURE_IDS.flameRig,
    nozzleId,
    tongueIds,
    cardIds,
    paintableFaceIds,
  }
}

/**
 * The agent path from the model onward: allocate paint regions, draw hot/cool
 * face colours, set the tongue pivots at their bases, then create a loop clip
 * and key every tongue at the staggered phase frames.
 */
export function authorFlameAnimation(
  api: LiveEditorApi,
  model: FlameFixtureModel,
): FlameFixtureAuthored {
  const pivotAndPaintCommands: EditCommand[] = [
    ...model.tongueIds.map(
      (partId): EditCommand => ({
        type: 'set-pivot',
        partId,
        pivot: { x: 0, y: -0.5, z: 0 },
      }),
    ),
    ...model.paintableFaceIds.map(
      (faceId): EditCommand => ({
        type: 'make-face-paintable',
        faceId,
      }),
    ),
  ]
  const paintedRevision = executeBatch(
    api,
    model.revision,
    'Flame pivots and paint allocation',
    pivotAndPaintCommands,
  )
  const basePaintCommands: EditCommand[] = []
  const corePaintCommands: EditCommand[] = []
  for (const faceId of model.paintableFaceIds) {
    basePaintCommands.push({
      type: 'draw-face-shape',
      faceId,
      kind: 'filled-rectangle',
      start: { x: 0, y: 0 },
      end: { x: 1, y: 1 },
      color: FLAME_COLORS.cool,
      space: 'face',
    })
    basePaintCommands.push({
      type: 'draw-face-shape',
      faceId,
      kind: 'filled-ellipse',
      start: { x: 0.18, y: 0.12 },
      end: { x: 0.82, y: 0.72 },
      color: FLAME_COLORS.mid,
      space: 'face',
    })
    corePaintCommands.push({
      type: 'draw-face-shape',
      faceId,
      kind: 'filled-ellipse',
      start: { x: 0.34, y: 0.36 },
      end: { x: 0.66, y: 0.86 },
      color: FLAME_COLORS.hot,
      space: 'face',
    })
  }
  const painted = executeBatch(
    api,
    paintedRevision,
    'Flame cool and mid paint',
    basePaintCommands,
  )
  const cored = executeBatch(
    api,
    painted,
    'Flame hot core paint',
    corePaintCommands,
  )
  const afterPaint = api.inspect()

  const clipCommands: EditCommand[] = [
    {
      type: 'create-clip',
      clipId: FLAME_FIXTURE_IDS.clip,
      name: FLAME_FIXTURE_NAMES.clip,
      endFrame: FLAME_CLIP_END_FRAME,
      loop: true,
    },
  ]
  model.tongueIds.forEach((nodeId, tongueIndex) => {
    FLAME_PHASE_FRAMES.forEach((frame) => {
      const pose = flamePoseAt(tongueIndex, frame)
      clipCommands.push({
        type: 'set-key',
        clipId: FLAME_FIXTURE_IDS.clip,
        nodeId,
        frame,
        position: pose.position,
        rotation: pose.rotation,
        scale: pose.scale,
      })
    })
  })
  const revision = executeBatch(
    api,
    cored,
    'Flame loop clip and phase keys',
    clipCommands,
  )

  return {
    ...model,
    inspection: afterPaint,
    clipId: FLAME_FIXTURE_IDS.clip,
    revision,
  }
}

/** Full agent path from an empty project. */
export function authorFlameFixture(api: LiveEditorApi): FlameFixtureAuthored {
  return authorFlameAnimation(api, authorFlameModel(api))
}
