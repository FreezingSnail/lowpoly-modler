/**
 * Editable transform fields for the selected node.
 *
 * The document stores rotations as quaternions, but people place parts with
 * X/Y/Z angles. Display uses a fixed XYZ Euler order so the three numbers are
 * predictable, while every committed edit converts back to the document
 * quaternion. Position values are already parent-relative on the node record.
 *
 * Kept free of React and the DOM so parsing, formatting and one-axis commits
 * are testable without a browser.
 */

import * as THREE from 'three'
import type { NodeRecord, Quaternion, Vec3 } from '../editor/document'

export const TRANSFORM_AXES = ['x', 'y', 'z'] as const
export type TransformAxis = (typeof TRANSFORM_AXES)[number]

export type TransformField =
  | `position-${TransformAxis}`
  | `rotation-${TransformAxis}`

export interface TransformFieldParts {
  kind: 'position' | 'rotation'
  axis: TransformAxis
}

const POSITION_PRECISION = 3
const ROTATION_PRECISION = 2

export function splitTransformField(field: TransformField): TransformFieldParts {
  const dash = field.indexOf('-')
  return {
    kind: field.slice(0, dash) as TransformFieldParts['kind'],
    axis: field.slice(dash + 1) as TransformAxis,
  }
}

/** Descriptions used in status messages and accessible labels. */
export function describeTransformField(field: TransformField): string {
  const { kind, axis } = splitTransformField(field)
  return kind === 'position'
    ? `position ${axis.toUpperCase()}`
    : `rotation ${axis.toUpperCase()}`
}

/** Fixed XYZ Euler angles in degrees for display. */
export function quaternionToEulerDegrees(rotation: Quaternion): Vec3 {
  const euler = new THREE.Euler().setFromQuaternion(
    new THREE.Quaternion(
      rotation.x,
      rotation.y,
      rotation.z,
      rotation.w,
    ),
    'XYZ',
  )

  return {
    x: THREE.MathUtils.radToDeg(euler.x),
    y: THREE.MathUtils.radToDeg(euler.y),
    z: THREE.MathUtils.radToDeg(euler.z),
  }
}

function formatNumber(value: number, precision: number): string {
  return String(Number(value.toFixed(precision)))
}

/**
 * Unrounded current field value: raw position, or fixed-XYZ Euler degrees
 * straight from the quaternion. Recorder/executor pairs must share this
 * source so a recorded delta equals typed − actual without display
 * rounding (3dp position / 2dp rotation) drifting the repeat.
 */
export function readRawTransformField(
  node: NodeRecord,
  field: TransformField,
): number {
  const { kind, axis } = splitTransformField(field)
  return kind === 'position'
    ? node.position[axis]
    : quaternionToEulerDegrees(node.rotation)[axis]
}

/** Text shown in one field, with the unit-appropriate precision. */
export function readTransformField(
  node: NodeRecord,
  field: TransformField,
): string {
  const { kind } = splitTransformField(field)
  return formatNumber(
    readRawTransformField(node, field),
    kind === 'position' ? POSITION_PRECISION : ROTATION_PRECISION,
  )
}

/** Parse a typed field value. Empty, non-numeric and nonfinite text is null. */
export function parseTransformValue(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return null
  }

  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

/** Format a freshly typed value so Enter normalises the field immediately. */
export function formatTransformFieldValue(
  field: TransformField,
  value: number,
): string {
  const { kind } = splitTransformField(field)
  return formatNumber(
    value,
    kind === 'position' ? POSITION_PRECISION : ROTATION_PRECISION,
  )
}

/**
 * Replace one position or rotation axis on a node. Position edits leave the
 * quaternion, scale and pivot untouched. Rotation edits read the current
 * fixed-XYZ Euler angles, replace one axis and convert back to a quaternion,
 * so the document keeps its quaternion representation.
 */
export function setNodeTransformField<T extends NodeRecord>(
  node: T,
  field: TransformField,
  value: number,
): T {
  if (!Number.isFinite(value)) {
    return node
  }

  const { kind, axis } = splitTransformField(field)

  if (kind === 'position') {
    return {
      ...node,
      position: { ...node.position, [axis]: value },
    }
  }

  const euler = new THREE.Euler().setFromQuaternion(
    new THREE.Quaternion(
      node.rotation.x,
      node.rotation.y,
      node.rotation.z,
      node.rotation.w,
    ),
    'XYZ',
  )
  euler[axis] = THREE.MathUtils.degToRad(value)
  const rotation = new THREE.Quaternion().setFromEuler(euler)

  return {
    ...node,
    rotation: {
      x: rotation.x,
      y: rotation.y,
      z: rotation.z,
      w: rotation.w,
    },
  }
}
