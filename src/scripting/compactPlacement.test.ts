import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Transform,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createClip, setKey } from '../editor/animationEdits'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

type Axis = 'x' | 'y' | 'z'

type CompactSide =
  | 'on-top'
  | 'on-bottom'
  | 'on-front'
  | 'on-back'
  | 'on-left'
  | 'on-right'

interface CompactPlacement {
  relativeTo: string
  face?: string
  side?: CompactSide
  align?: Axis[]
  gap?: number
  axis?: Vec3
}

const SIDE_FACE: Record<CompactSide, string> = {
  'on-top': 'top',
  'on-bottom': 'bottom',
  'on-front': 'front',
  'on-back': 'back',
  'on-left': 'left',
  'on-right': 'right',
}

const FACE_NORMAL_AXIS: Record<string, Axis> = {
  top: 'y',
  bottom: 'y',
  front: 'z',
  back: 'z',
  left: 'x',
  right: 'x',
}

const LATERAL_AXES: Record<Axis, Axis[]> = {
  x: ['y', 'z'],
  y: ['x', 'z'],
  z: ['x', 'y'],
}

/** Mirror the compact Rust compiler's native placement command output. */
function placementCommands(nodeId: string, placement: CompactPlacement): unknown[] {
  const face = placement.face ?? (placement.side ? SIDE_FACE[placement.side] : undefined)
  const normalAxis = face ? FACE_NORMAL_AXIS[face] : undefined
  const align =
    placement.align ??
    (normalAxis ? LATERAL_AXES[normalAxis] : undefined) ??
    []
  const commands: unknown[] = []
  if (face !== undefined) {
    commands.push({
      type: 'place-on-face',
      nodeId,
      faceRef: { partId: placement.relativeTo, name: face },
      ...(placement.gap === undefined ? {} : { gap: placement.gap }),
      ...(placement.axis === undefined ? {} : { axis: placement.axis }),
    })
  }
  for (const axis of align) {
    commands.push({
      type: 'align-parts',
      partIds: [nodeId, placement.relativeTo],
      anchorId: placement.relativeTo,
      axis,
    })
  }
  return commands
}

function createPartBatch(
  baseRevision: number,
  options: {
    partId: string
    primitive?: 'box'
    dimensions: { x?: number; y?: number; z?: number }
    position?: Vec3
    parentGroupId?: string
    color?: number[]
    placement?: CompactPlacement
  },
) {
  const addPart = {
    type: 'add-part',
    primitive: options.primitive ?? 'box',
    position: options.position ?? { x: 0, y: 0, z: 0 },
    partId: options.partId,
    ...(options.color === undefined ? {} : { baseColor: options.color }),
    ...(options.parentGroupId === undefined
      ? {}
      : { parentGroupId: options.parentGroupId }),
  }
  const commands: unknown[] = [
    addPart,
    {
      type: 'set-dimensions',
      partId: options.partId,
      dimensions: options.dimensions,
    },
  ]
  if (options.placement !== undefined) {
    commands.push(...placementCommands(options.partId, options.placement))
  }
  return { dslVersion: 1, baseRevision, commands }
}

function assembleBatch(
  baseRevision: number,
  partId: string,
  placement: CompactPlacement,
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: placementCommands(partId, placement),
  }
}

function setup(document: ProjectDocument, viewState?: ReturnType<typeof createPartViewState>) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    ...(viewState === undefined ? {} : { getPartViewState: () => viewState }),
  })
  return { session, api }
}

function boundsOf(document: ProjectDocument, nodeId: string) {
  const bounds = computeWorldVertexBounds(document, [nodeId])
  if (bounds === null) throw new Error(`missing bounds for ${nodeId}`)
  return bounds
}

function hasPart(document: ProjectDocument, partId: string): boolean {
  return document.parts.some((part) => part.id === partId)
}

function issuesOf(result: EditBatchResult) {
  return result.ok ? [] : result.issues
}

function expectRejected(
  result: EditBatchResult,
  code: string,
  path?: string,
): void {
  expect(result.ok).toBe(false)
  expect(issuesOf(result)).toContainEqual(
    expect.objectContaining({
      code,
      ...(path === undefined ? {} : { path }),
    }),
  )
}

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function rotateY(degrees: number) {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

describe('compact placement native batches', () => {
  it('creates a roof centered and flush on a building and Undo restores the previous state', () => {
    const start = createProject()
    const { session, api } = setup(start)

    const buildingBatch = createPartBatch(0, {
      partId: 'building-1',
      primitive: 'box',
      dimensions: { x: 4, y: 2, z: 4 },
      position: { x: 0, y: 1, z: 0 },
      color: [119, 136, 153, 255],
    })
    expect(validateEditBatch(buildingBatch)).toEqual([])
    expect(api.execute(buildingBatch)).toMatchObject({ ok: true, revision: 1 })
    const afterBuilding = session.document

    const roofBatch = createPartBatch(1, {
      partId: 'roof-1',
      primitive: 'box',
      dimensions: { x: 2, y: 1, z: 2 },
      placement: { relativeTo: 'building-1', face: 'top' },
    })
    expect(validateEditBatch(roofBatch)).toEqual([])
    expect(api.execute(roofBatch)).toMatchObject({ ok: true, revision: 2 })

    const building = boundsOf(session.document, 'building-1')
    const roof = boundsOf(session.document, 'roof-1')
    expect(roof.min.y).toBeCloseTo(building.max.y, 9)
    expect(roof.center.x).toBeCloseTo(building.center.x, 9)
    expect(roof.center.z).toBeCloseTo(building.center.z, 9)
    expect(roof.size.x).toBeCloseTo(2, 9)
    expect(roof.size.y).toBeCloseTo(1, 9)
    expect(roof.size.z).toBeCloseTo(2, 9)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterBuilding)
    expect(hasPart(session.document, 'roof-1')).toBe(false)
  })

  it('resolves placement on a nested rotated target using world geometry', () => {
    const outer = createGroup({
      id: 'group-outer',
      name: 'Outer',
      transform: transform({
        position: { x: 0.5, y: 0, z: -0.25 },
        rotation: rotateY(30),
      }),
    })
    const inner = createGroup({
      id: 'group-inner',
      name: 'Inner',
      parentGroupId: outer.id,
      transform: transform({
        position: { x: 1, y: 0.5, z: 2 },
        rotation: rotateY(45),
      }),
    })
    const start = createProject({ groups: [outer, inner] })
    const { session, api } = setup(start)

    const buildingBatch = createPartBatch(0, {
      partId: 'building-1',
      primitive: 'box',
      dimensions: { x: 4, y: 2, z: 4 },
      position: { x: 1.5, y: 1, z: -0.5 },
      parentGroupId: 'group-inner',
    })
    expect(validateEditBatch(buildingBatch)).toEqual([])
    expect(api.execute(buildingBatch)).toMatchObject({ ok: true })

    const rootBatch = createPartBatch(1, {
      partId: 'roof-1',
      primitive: 'box',
      dimensions: { x: 2, y: 1, z: 2 },
      placement: { relativeTo: 'building-1', face: 'top' },
    })
    expect(validateEditBatch(rootBatch)).toEqual([])
    expect(api.execute(rootBatch)).toMatchObject({ ok: true })

    const building = boundsOf(session.document, 'building-1')
    const roof = boundsOf(session.document, 'roof-1')
    // The target sits under two rotated groups, so its world centre differs
    // from its local position; the roof must match the world geometry.
    expect(building.center.x).not.toBeCloseTo(1.5, 3)
    expect(building.center.z).not.toBeCloseTo(-0.5, 3)
    expect(roof.min.y).toBeCloseTo(building.max.y, 9)
    expect(roof.center.x).toBeCloseTo(building.center.x, 9)
    expect(roof.center.z).toBeCloseTo(building.center.z, 9)
  })

  it('moves an existing cap to a specified clearance on a nested rotated target', () => {
    const start = createProject({
      groups: [
        createGroup({
          id: 'group-rotated',
          name: 'Rotated',
          transform: transform({
            position: { x: -1.25, y: 0, z: 0.75 },
            rotation: rotateY(60),
          }),
        }),
      ],
    })
    const { session, api } = setup(start)

    expect(
      api.execute(
        createPartBatch(0, {
          partId: 'building-1',
          primitive: 'box',
          dimensions: { x: 4, y: 2, z: 3 },
          position: { x: 1, y: 1, z: -2 },
          parentGroupId: 'group-rotated',
        }),
      ).ok,
    ).toBe(true)
    expect(
      api.execute(
        createPartBatch(1, {
          partId: 'cap-1',
          primitive: 'box',
          dimensions: { x: 1.5, y: 0.4, z: 1.5 },
          position: { x: 10, y: 5, z: -8 },
        }),
      ).ok,
    ).toBe(true)

    const before = session.document
    const beforeCap = boundsOf(before, 'cap-1')
    const batch = assembleBatch(2, 'cap-1', {
      relativeTo: 'building-1',
      side: 'on-top',
      gap: 0.25,
    })
    expect(validateEditBatch(batch)).toEqual([])
    expect(api.execute(batch)).toMatchObject({ ok: true, revision: 3 })

    const building = boundsOf(session.document, 'building-1')
    const cap = boundsOf(session.document, 'cap-1')
    expect(cap.min.y).toBeCloseTo(building.max.y + 0.25, 9)
    expect(cap.center.x).toBeCloseTo(building.center.x, 9)
    expect(cap.center.z).toBeCloseTo(building.center.z, 9)
    expect(cap.size.y).toBeCloseTo(beforeCap.size.y, 9)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.document.parts.find((part) => part.id === 'cap-1')?.position).toEqual({
      x: 10,
      y: 5,
      z: -8,
    })
  })

  it('fails missing references, unsupported faces and locked targets without orphan parts', () => {
    const start = createProject()
    const { session, api } = setup(start)
    expect(
      api.execute(
        createPartBatch(0, {
          partId: 'building-1',
          primitive: 'box',
          dimensions: { x: 4, y: 2, z: 4 },
          position: { x: 0, y: 1, z: 0 },
        }),
      ).ok,
    ).toBe(true)
    const createdAt = session.document

    const missing = createPartBatch(1, {
      partId: 'roof-missing',
      primitive: 'box',
      dimensions: { x: 2, y: 1, z: 2 },
      placement: { relativeTo: 'ghost-building', face: 'top' },
    })
    expect(validateEditBatch(missing)).toEqual([])
    const missingResult = api.execute(missing)
    expectRejected(missingResult, 'unknown-part')
    expect(hasPart(session.document, 'roof-missing')).toBe(false)
    expect(session.document).toBe(createdAt)
    expect(session.revision).toBe(1)

    const unsupported = createPartBatch(1, {
      partId: 'roof-unsupported',
      primitive: 'box',
      dimensions: { x: 2, y: 1, z: 2 },
      placement: { relativeTo: 'building-1', face: 'flat-top' },
    })
    expect(validateEditBatch(unsupported)).toEqual([])
    const unsupportedResult = api.execute(unsupported)
    expectRejected(unsupportedResult, 'unknown-face')
    expect(issuesOf(unsupportedResult)[0].path).toBe(
      'commands[2].faceRef.name',
    )
    expect(hasPart(session.document, 'roof-unsupported')).toBe(false)
    expect(session.document).toBe(createdAt)

    const lockedSetup = setup(
      session.document,
      createPartViewState({ lockedPartIds: ['building-1'] }),
    )
    const locked = lockedSetup.api.execute(
      createPartBatch(0, {
        partId: 'roof-locked',
        primitive: 'box',
        dimensions: { x: 2, y: 1, z: 2 },
        placement: { relativeTo: 'building-1', face: 'top' },
      }),
    )
    expectRejected(locked, 'part-locked')
    expect(hasPart(lockedSetup.session.document, 'roof-locked')).toBe(false)
    expect(lockedSetup.session.document).toBe(createdAt)
    expect(lockedSetup.session.revision).toBe(0)
  })

  it('fails keyed and locked moving nodes atomically', () => {
    const { session, api } = setup(createProject())
    expect(
      api.execute(
        createPartBatch(0, {
          partId: 'building-1',
          primitive: 'box',
          dimensions: { x: 4, y: 2, z: 4 },
          position: { x: 0, y: 1, z: 0 },
        }),
      ).ok,
    ).toBe(true)
    expect(
      api.execute(
        createPartBatch(1, {
          partId: 'cap-1',
          primitive: 'box',
          dimensions: { x: 1.5, y: 0.4, z: 1.5 },
          position: { x: 8, y: 4, z: -6 },
        }),
      ).ok,
    ).toBe(true)
    const base = session.document
    const cap = base.parts.find((part) => part.id === 'cap-1')!
    const keyedDocument = setKey(
      createClip(base, { id: 'clip-cap', name: 'Cap', endFrame: 24 }),
      'clip-cap',
      'cap-1',
      {
        frame: 0,
        position: { ...cap.position },
        rotation: { ...cap.rotation },
      },
    )

    const keyed = setup(keyedDocument)
    const keyedResult = keyed.api.execute(
      assembleBatch(0, 'cap-1', {
        relativeTo: 'building-1',
        face: 'top',
        gap: 0.25,
      }),
    )
    expectRejected(keyedResult, 'keyed-target', 'commands[0].nodeId')
    expect(keyed.session.document).toBe(keyedDocument)
    expect(keyed.session.canUndo).toBe(false)

    const locked = setup(
      base,
      createPartViewState({ lockedPartIds: ['cap-1'] }),
    )
    const lockedResult = locked.api.execute(
      assembleBatch(0, 'cap-1', {
        relativeTo: 'building-1',
        face: 'top',
        gap: 0.25,
      }),
    )
    expectRejected(lockedResult, 'part-locked', 'commands[0].nodeId')
    expect(locked.session.document).toBe(base)
    expect(locked.session.canUndo).toBe(false)
  })
})
