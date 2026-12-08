import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Transform,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { shotAngles } from './turntableLayout'
import {
  planTurntableFraming,
  projectedTurntableBounds,
  turntableEdgeMargin,
  visiblePosedBounds,
} from './turntableFraming'

function transform(
  position: { x: number; y: number; z: number },
  scale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 },
): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    scale: { ...scale },
  }
}

/**
 * Offset root group with a tall branch and a separate wide part. The union is
 * deliberately asymmetric so a bounds centre is not the document origin.
 */
function createOffsetFixture() {
  const root = createGroup({
    id: 'group-root',
    name: 'Root',
    transform: transform({ x: 2, y: 0, z: 0 }),
  })
  const branch = createGroup({
    id: 'group-branch',
    name: 'Branch',
    parentGroupId: root.id,
    transform: transform({ x: 0, y: 1, z: 0 }),
  })
  const tall = createPart({
    id: 'part-tall',
    name: 'Tall',
    parentGroupId: branch.id,
    transform: transform(
      { x: 0, y: 3, z: 0 },
      { x: 0.5, y: 6, z: 0.5 },
    ),
    mesh: createBoxMesh({ idPrefix: 'tall' }),
  })
  const wide = createPart({
    id: 'part-wide',
    name: 'Wide',
    parentGroupId: root.id,
    transform: transform(
      { x: 4, y: 0.5, z: 0 },
      { x: 6, y: 1, z: 1 },
    ),
    mesh: createBoxMesh({ idPrefix: 'wide' }),
  })

  const document = createProject({
    groups: [root, branch],
    parts: [tall, wide],
  })

  return { document, tall, wide }
}

function expectInsideCell(
  framing: ReturnType<typeof planTurntableFraming>,
): void {
  const usableWidth =
    framing.cellWidth - framing.marginPixels * 2
  const usableHeight =
    framing.cellHeight - framing.marginPixels * 2

  expect(framing.projected.width * framing.pixelsPerUnit).toBeLessThanOrEqual(
    usableWidth + 1e-9,
  )
  expect(framing.projected.height * framing.pixelsPerUnit).toBeLessThanOrEqual(
    usableHeight + 1e-9,
  )
  expect(framing.halfWidth * 2 * framing.pixelsPerUnit).toBeCloseTo(
    framing.cellWidth,
  )
  expect(framing.halfHeight * 2 * framing.pixelsPerUnit).toBeCloseTo(
    framing.cellHeight,
  )
}

describe('visible posed bounds', () => {
  it('composes an offset asymmetric hierarchy from rendered geometry', () => {
    const { document } = createOffsetFixture()
    const bounds = visiblePosedBounds(document)

    expect(bounds).not.toBeNull()
    expect(bounds!.min.x).toBeCloseTo(1.75)
    expect(bounds!.max.x).toBeCloseTo(9)
    expect(bounds!.min.y).toBeCloseTo(0)
    expect(bounds!.max.y).toBeCloseTo(7)
    expect(bounds!.min.z).toBeCloseTo(-0.5)
    expect(bounds!.max.z).toBeCloseTo(0.5)
  })

  it('applies sampled pose overrides and skips hidden parts', () => {
    const { document, tall, wide } = createOffsetFixture()
    const posed = visiblePosedBounds(document, new Set(), new Map([
      [tall.id, {
        position: { x: 0, y: 4, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      }],
    ]))

    expect(posed!.max.y).toBeCloseTo(8)

    const withoutWide = visiblePosedBounds(
      document,
      new Set([wide.id]),
      new Map(),
    )
    expect(withoutWide!.max.x).toBeCloseTo(2.25)
    expect(withoutWide!.min.x).toBeCloseTo(1.75)
  })

  it('returns null for an empty or all-hidden document', () => {
    const { document, tall, wide } = createOffsetFixture()
    expect(
      visiblePosedBounds(document, new Set([tall.id, wide.id])),
    ).toBeNull()
    expect(visiblePosedBounds(createProject())).toBeNull()
  })

  it('matches the world matrix used by the renderer', () => {
    const { document, tall } = createOffsetFixture()
    const world = createPartWorldMatrix(tall, document)
    const point = new THREE.Vector3(0, 0, 0).applyMatrix4(world)

    const bounds = visiblePosedBounds(document)!
    expect(point.x).toBeGreaterThanOrEqual(bounds.min.x)
    expect(point.y).toBeGreaterThanOrEqual(bounds.min.y)
    expect(point.x).toBeLessThanOrEqual(bounds.max.x)
    expect(point.y).toBeLessThanOrEqual(bounds.max.y)
  })
})

describe('turntable framing', () => {
  it('puts the pivot at the X/Z centre and bounds bottom', () => {
    const { document } = createOffsetFixture()
    const bounds = visiblePosedBounds(document)!
    const angles = shotAngles({ shotCount: 8, startAngleDegrees: 0 })

    const framing = planTurntableFraming({
      bounds,
      tiltDegrees: -20,
      anglesDegrees: angles,
      cellWidth: 64,
      cellHeight: 64,
    })

    expect(framing.pivot.x).toBeCloseTo(5.375)
    expect(framing.pivot.y).toBeCloseTo(0)
    expect(framing.pivot.z).toBeCloseTo(0)
    expect(framing.marginPixels).toBe(2)
    expect(framing.anglesDegrees).toEqual(angles)
    expectInsideCell(framing)
  })

  it('projects the same union the fit used for every angle', () => {
    const { document } = createOffsetFixture()
    const bounds = visiblePosedBounds(document)!
    const angles = shotAngles({ shotCount: 12, startAngleDegrees: 17 })

    const framing = planTurntableFraming({
      bounds,
      tiltDegrees: -35,
      anglesDegrees: angles,
      cellWidth: 96,
      cellHeight: 48,
    })
    const projected = projectedTurntableBounds(
      bounds,
      framing.pivot,
      -35,
      angles,
    )

    expect(framing.projected).toEqual(projected)
    expect(framing.projectedCenterX).toBeCloseTo(
      (projected.minX + projected.maxX) / 2,
    )
    expect(framing.projectedCenterY).toBeCloseTo(
      (projected.minY + projected.maxY) / 2,
    )
    expectInsideCell(framing)
  })

  it('reserves the same edge margin for tall and wide cells', () => {
    const { document } = createOffsetFixture()
    const bounds = visiblePosedBounds(document)!
    const angles = shotAngles({ shotCount: 8, startAngleDegrees: 0 })

    const tall = planTurntableFraming({
      bounds,
      tiltDegrees: 0,
      anglesDegrees: angles,
      cellWidth: 32,
      cellHeight: 96,
    })
    const wide = planTurntableFraming({
      bounds,
      tiltDegrees: 0,
      anglesDegrees: angles,
      cellWidth: 96,
      cellHeight: 32,
    })

    expect(tall.marginPixels).toBe(1)
    expect(wide.marginPixels).toBe(1)
    expectInsideCell(tall)
    expectInsideCell(wide)
    expect(tall.pixelsPerUnit).not.toBe(wide.pixelsPerUnit)
  })

  it('keeps every angle inside one shared orthographic view', () => {
    const { document } = createOffsetFixture()
    const bounds = visiblePosedBounds(document)!
    const angles = shotAngles({ shotCount: 8, startAngleDegrees: 0 })
    const framing = planTurntableFraming({
      bounds,
      tiltDegrees: -20,
      anglesDegrees: angles,
      cellWidth: 64,
      cellHeight: 64,
    })
    const halfUsableX =
      framing.cellWidth / 2 - framing.marginPixels
    const halfUsableY =
      framing.cellHeight / 2 - framing.marginPixels

    for (const angle of angles) {
      const single = projectedTurntableBounds(
        bounds,
        framing.pivot,
        -20,
        [angle],
      )
      expect(
        Math.max(
          Math.abs(single.minX - framing.projectedCenterX),
          Math.abs(single.maxX - framing.projectedCenterX),
        ) * framing.pixelsPerUnit,
      ).toBeLessThanOrEqual(halfUsableX + 1e-9)
      expect(
        Math.max(
          Math.abs(single.minY - framing.projectedCenterY),
          Math.abs(single.maxY - framing.projectedCenterY),
        ) * framing.pixelsPerUnit,
      ).toBeLessThanOrEqual(halfUsableY + 1e-9)
    }
  })

  it('reports cell margins only where pixels allow one', () => {
    expect(turntableEdgeMargin(64, 64)).toBe(2)
    expect(turntableEdgeMargin(32, 16)).toBe(1)
    expect(turntableEdgeMargin(8, 8)).toBe(1)
    expect(turntableEdgeMargin(3, 3)).toBe(0)
    expect(turntableEdgeMargin(1, 1024)).toBe(0)
  })

  it('rejects empty bounds and degenerate framing', () => {
    const angles = shotAngles({ shotCount: 4, startAngleDegrees: 0 })
    expect(() =>
      planTurntableFraming({
        bounds: new THREE.Box3(),
        tiltDegrees: 0,
        anglesDegrees: angles,
        cellWidth: 64,
        cellHeight: 64,
      }),
    ).toThrow(RangeError)

    expect(() =>
      planTurntableFraming({
        bounds: new THREE.Box3(
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, 0, 0),
        ),
        tiltDegrees: 0,
        anglesDegrees: angles,
        cellWidth: 64,
        cellHeight: 64,
      }),
    ).toThrow(RangeError)
  })
})
