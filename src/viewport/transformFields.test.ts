import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  describeTransformField,
  formatTransformFieldValue,
  parseTransformValue,
  quaternionToEulerDegrees,
  readTransformField,
  setNodeTransformField,
  splitTransformField,
  type TransformField,
} from './transformFields'

function quaternionFromEulerDegrees(euler: Vec3): Quaternion {
  const rotation = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(euler.x),
      THREE.MathUtils.degToRad(euler.y),
      THREE.MathUtils.degToRad(euler.z),
      'XYZ',
    ),
  )
  return { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w }
}

function partWithTransform(): ReturnType<typeof createPart> {
  return createPart({
    id: 'part-wheel',
    name: 'Wheel',
    transform: {
      ...createIdentityTransform(),
      position: { x: 2, y: 0.5, z: -1 },
      rotation: quaternionFromEulerDegrees({ x: 10, y: 20, z: 30 }),
      scale: { x: 2, y: 3, z: 0.5 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    },
  })
}

function expectQuaternionClose(
  actual: Quaternion,
  expected: Quaternion,
): void {
  expect(actual.x).toBeCloseTo(expected.x, 10)
  expect(actual.y).toBeCloseTo(expected.y, 10)
  expect(actual.z).toBeCloseTo(expected.z, 10)
  expect(actual.w).toBeCloseTo(expected.w, 10)
}

describe('transform field parsing and formatting', () => {
  it('parses finite decimal, negative and exponent input', () => {
    expect(parseTransformValue('90')).toBe(90)
    expect(parseTransformValue(' -1.25 ')).toBe(-1.25)
    expect(parseTransformValue('1e3')).toBe(1000)
  })

  it('rejects empty, non-numeric and nonfinite input', () => {
    expect(parseTransformValue('')).toBeNull()
    expect(parseTransformValue('   ')).toBeNull()
    expect(parseTransformValue('ninety')).toBeNull()
    expect(parseTransformValue('Infinity')).toBeNull()
    expect(parseTransformValue('NaN')).toBeNull()
    expect(parseTransformValue('1e999')).toBeNull()
  })

  it('normalises a typed value without trailing zeroes', () => {
    expect(formatTransformFieldValue('position-x', 1.2)).toBe('1.2')
    expect(formatTransformFieldValue('position-y', 1.23456)).toBe('1.235')
    expect(formatTransformFieldValue('rotation-z', 90)).toBe('90')
    expect(formatTransformFieldValue('rotation-x', 30.006)).toBe('30.01')
  })

  it('splits and describes every field id', () => {
    expect(splitTransformField('position-x')).toEqual({
      kind: 'position',
      axis: 'x',
    })
    expect(splitTransformField('rotation-z')).toEqual({
      kind: 'rotation',
      axis: 'z',
    })
    expect(describeTransformField('position-y')).toBe('position Y')
    expect(describeTransformField('rotation-z')).toBe('rotation Z')
  })
})

describe('fixed XYZ Euler display', () => {
  it('shows the authored XYZ angles in degrees', () => {
    const euler = quaternionToEulerDegrees(
      quaternionFromEulerDegrees({ x: 10, y: 20, z: 30 }),
    )
    expect(euler.x).toBeCloseTo(10, 8)
    expect(euler.y).toBeCloseTo(20, 8)
    expect(euler.z).toBeCloseTo(30, 8)
  })

  it('reads one field from the part at display precision', () => {
    const part = partWithTransform()

    expect(readTransformField(part, 'position-x')).toBe('2')
    expect(readTransformField(part, 'position-z')).toBe('-1')
    expect(readTransformField(part, 'rotation-x')).toBe('10')
    expect(readTransformField(part, 'rotation-y')).toBe('20')
    expect(readTransformField(part, 'rotation-z')).toBe('30')
  })
})

describe('committing one transform field', () => {
  it('changes only position X while preserving rotation, scale and pivot', () => {
    const part = partWithTransform()
    const next = setNodeTransformField(part, 'position-x', -3.5)

    expect(next.position).toEqual({ x: -3.5, y: 0.5, z: -1 })
    expect(next.rotation).toEqual(part.rotation)
    expect(next.scale).toEqual(part.scale)
    expect(next.pivot).toEqual(part.pivot)
  })

  it('turns a wheel 90 degrees while keeping quaternion document data', () => {
    const part = createPart({ id: 'part-wheel', name: 'Wheel' })
    const next = setNodeTransformField(part, 'rotation-x', 90)

    expectQuaternionClose(
      next.rotation,
      quaternionFromEulerDegrees({ x: 90, y: 0, z: 0 }),
    )
    expect(next.position).toEqual(part.position)
    expect(next.scale).toEqual(part.scale)
    expect(next.pivot).toEqual(part.pivot)
  })

  it('keeps the other Euler axes when one rotation field changes', () => {
    const part = partWithTransform()
    const next = setNodeTransformField(part, 'rotation-y', 65)
    const euler = quaternionToEulerDegrees(next.rotation)

    expect(euler.x).toBeCloseTo(10, 8)
    expect(euler.y).toBeCloseTo(65, 8)
    expect(euler.z).toBeCloseTo(30, 8)
  })

  it('returns the node unchanged for a nonfinite value', () => {
    const part = partWithTransform()
    expect(setNodeTransformField(part, 'position-x', Number.NaN)).toBe(part)
    expect(
      setNodeTransformField(part, 'rotation-z', Number.POSITIVE_INFINITY),
    ).toBe(part)
  })

  it('records one Undo for one committed field', () => {
    const part = partWithTransform()
    const session = new EditorSession(createProject({ parts: [part] }))
    const start = session.document

    const field: TransformField = 'rotation-x'
    const applied = session.apply((current) => ({
      ...current,
      parts: current.parts.map((candidate) =>
        candidate.id === part.id
          ? setNodeTransformField(candidate, field, 90)
          : candidate,
      ),
    }))

    expect(applied).toBe(true)
    expect(session.document.parts[0].rotation).not.toEqual(part.rotation)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})
