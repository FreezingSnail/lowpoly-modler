import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type SolidFace,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { PAINT_SLOT_SIZE, paintSlotLocation } from '../paint/allocateUv'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_GENERATED_PARTS_PER_BATCH,
  MAX_SCATTER_ATTEMPTS_PER_COMMAND,
  MAX_SCATTER_ATTEMPTS_PER_COPY,
  MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
  MAX_SCATTER_ROTATION_DEGREES,
  MAX_SCATTER_SEED,
  validateEditBatch,
  type ChangesInspectionResult,
} from './editDsl'

interface BoxOptions {
  position?: Vec3
  rotation?: Quaternion
  parentGroupId?: string | null
  name?: string
  scale?: Vec3
  pivot?: Vec3
  faceCount?: number
  vertexCount?: number
}

function boxPart(id = 'panel', options: BoxOptions = {}): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const vertexCount = options.vertexCount ?? 8
  for (let index = 8; index < vertexCount; index += 1) {
    mesh.vertices.push({ id: `${id}-extra-vertex-${index}`, position: { x: index, y: 0, z: 0 } })
  }
  const faceCount = options.faceCount ?? 6
  for (let index = 6; index < faceCount; index += 1) {
    const face: SolidFace = {
      id: `${id}-extra-face-${index}`,
      vertexIds: [mesh.vertices[0].id, mesh.vertices[1].id, mesh.vertices[2].id],
      baseColor: [9, 9, 9, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    mesh.faces.push(face)
  }
  return createPart({
    id,
    name: options.name ?? 'Fragment',
    parentGroupId: options.parentGroupId ?? null,
    transform: {
      position: options.position ?? { x: 0, y: 0, z: 0 },
      rotation: options.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
      scale: options.scale ?? { x: 1, y: 1, z: 1 },
      pivot: options.pivot ?? { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findTexture(document: ProjectDocument, textureId: string): TextureRecord {
  const texture = document.textures.find((c) => c.id === textureId)
  if (texture === undefined) throw new Error(`missing texture ${textureId}`)
  return texture
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({ lockedPartIds }) })
  return { session, api }
}

type Api = ReturnType<typeof setup>['api']

function batch(baseRevision: number, commands: unknown[], extra: object = {}) {
  return { dslVersion: 1, baseRevision, ...extra, commands }
}

/**
 * Scatter defaults: mulberry32 seed 42, unit-cube bounds, 3 copies,
 * rotation +/-90deg, scale 0.5..2. Copies-only: `count` new copies are
 * created (ids debris-1..debris-3) and the source is never moved.
 */
function scatter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'scatter-parts',
    partId: 'panel',
    idPrefix: 'debris',
    seed: 42,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    count: 3,
    rotationDegrees: { min: -90, max: 90 },
    scaleRange: { min: 0.5, max: 2 },
    ...overrides,
  }
}

function expectRejected(api: Api, session: EditorSession, doc: ProjectDocument, value: unknown) {
  const result = api.execute(value)
  expect(result.ok).toBe(false)
  expect(session.document).toBe(doc)
  return result
}

function issuesOf(result: ReturnType<Api['execute']>) {
  return result.ok ? [] : result.issues
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-12) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

function expectQuatClose(actual: Quaternion, expected: Quaternion, eps = 1e-12) {
  // Quaternion sign is free; compare up to sign.
  const sign = Math.sign(actual.x * expected.x + actual.y * expected.y + actual.z * expected.z + actual.w * expected.w) || 1
  expect(Math.abs(sign * actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.z - expected.z)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.w - expected.w)).toBeLessThan(eps)
}

const START = () => createProject({ parts: [boxPart('panel', { position: { x: 7, y: 8, z: 9 } })] })

describe('scatter-parts validation', () => {
  const wrap = (command: unknown) => batch(0, [command])

  it('accepts minimal, explicit options and boundary values', () => {
    const ok = (command: unknown) => expect(validateEditBatch(wrap(command))).toEqual([])
    ok(scatter())
    // Optional fields may be omitted entirely (defaults apply at planning).
    const minimal = scatter()
    delete minimal.rotationDegrees
    delete minimal.scaleRange
    ok(minimal)
    ok(scatter({ seed: 0 }))
    ok(scatter({ seed: MAX_SCATTER_SEED }))
    ok(scatter({ count: 1 }))
    ok(scatter({ count: MAX_EXPANSION_STEPS_PER_COMMAND }))
    // Degenerate bounds (point / plane) and degenerate ranges are legal.
    ok(scatter({ bounds: { min: { x: 1, y: 2, z: 3 }, max: { x: 1, y: 2, z: 3 } } }))
    ok(scatter({ rotationDegrees: { min: 0, max: 0 } }))
    ok(scatter({ rotationDegrees: { min: -MAX_SCATTER_ROTATION_DEGREES, max: MAX_SCATTER_ROTATION_DEGREES } }))
    ok(scatter({ scaleRange: { min: 1, max: 1 } }))
    ok(scatter({ exclusions: [] }))
    ok(scatter({
      exclusions: Array.from({ length: MAX_SCATTER_EXCLUSIONS_PER_COMMAND }, () => ({
        min: { x: 0, y: 0, z: 0 },
        max: { x: 0, y: 0, z: 0 },
      })),
    }))
  })

  it('requires partId, idPrefix, seed, bounds and count', () => {
    for (const field of ['partId', 'idPrefix', 'seed', 'bounds', 'count']) {
      const command = scatter()
      delete command[field]
      expect(validateEditBatch(wrap(command))).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects invalid seeds with invalid-seed (uint32 integer range)', () => {
    for (const seed of [-1, MAX_SCATTER_SEED + 1, 1.5, NaN, Infinity, '42', null, true]) {
      expect(validateEditBatch(wrap(scatter({ seed })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-seed', path: 'commands[0].seed', field: 'seed' }),
      )
    }
  })

  it('rejects bounds with min > max on any axis, malformed or non-finite, with invalid-bounds', () => {
    const inverted = [
      { min: { x: 1, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      { min: { x: 0, y: 1, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      { min: { x: 0, y: 0, z: 1 }, max: { x: 0, y: 0, z: 0 } },
    ]
    for (const bounds of inverted) {
      expect(validateEditBatch(wrap(scatter({ bounds })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-bounds', path: 'commands[0].bounds', field: 'bounds' }),
      )
    }
    for (const bounds of [
      { max: { x: 1, y: 1, z: 1 } },
      { min: { x: 0, y: 0 }, max: { x: 1, y: 1, z: 1 } },
      { min: { x: 0, y: NaN, z: 0 }, max: { x: 1, y: 1, z: 1 } },
      { min: { x: 0, y: 0, z: 0 }, max: { x: Infinity, y: 1, z: 1 } },
      { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 }, w: 1 },
      'unit-cube',
      null,
      7,
    ]) {
      const codes = validateEditBatch(wrap(scatter({ bounds }))).map((i) => i.code)
      expect(codes.some((c) => c === 'invalid-bounds' || c === 'unknown-field')).toBe(true)
    }
  })

  it('rejects invalid counts with invalid-count', () => {
    for (const count of [0, -1, 1.5, MAX_EXPANSION_STEPS_PER_COMMAND + 1, NaN, Infinity, '3', null]) {
      expect(validateEditBatch(wrap(scatter({ count })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count', field: 'count' }),
      )
    }
  })

  it('rejects invalid rotationDegrees with invalid-rotation-range', () => {
    for (const rotationDegrees of [
      { min: 90, max: -90 },
      { min: -361, max: 0 },
      { min: 0, max: 361 },
      { min: -720, max: 720 },
      { min: NaN, max: 0 },
      { min: 0, max: Infinity },
      { min: 0 },
      { min: 0, max: 90, axis: 'y' },
      'random',
      null,
    ]) {
      const codes = validateEditBatch(wrap(scatter({ rotationDegrees }))).map((i) => i.code)
      expect(codes.some((c) => c === 'invalid-rotation-range' || c === 'unknown-field')).toBe(true)
    }
    expect(validateEditBatch(wrap(scatter({ rotationDegrees: { min: 10, max: -10 } })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-rotation-range', path: 'commands[0].rotationDegrees', field: 'rotationDegrees' }),
    )
  })

  it('rejects invalid scaleRange with invalid-scale-range', () => {
    for (const scaleRange of [
      { min: 2, max: 1 },
      { min: 0, max: 1 },
      { min: -1, max: 1 },
      { min: 0.5, max: 0 },
      { min: NaN, max: 1 },
      { min: 0.5, max: Infinity },
      { max: 2 },
      { min: 0.5, max: 2, uniform: true },
      'any',
      null,
    ]) {
      const codes = validateEditBatch(wrap(scatter({ scaleRange }))).map((i) => i.code)
      expect(codes.some((c) => c === 'invalid-scale-range' || c === 'unknown-field')).toBe(true)
    }
    expect(validateEditBatch(wrap(scatter({ scaleRange: { min: 0, max: 1 } })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-scale-range', path: 'commands[0].scaleRange', field: 'scaleRange' }),
    )
  })

  it('rejects invalid exclusions with invalid-bounds', () => {
    for (const exclusions of ['none', 3, null, {}]) {
      expect(validateEditBatch(wrap(scatter({ exclusions })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-bounds', path: 'commands[0].exclusions', field: 'exclusions' }),
      )
    }
    expect(validateEditBatch(wrap(scatter({
      exclusions: Array.from({ length: MAX_SCATTER_EXCLUSIONS_PER_COMMAND + 1 }, () => ({
        min: { x: 0, y: 0, z: 0 },
        max: { x: 1, y: 1, z: 1 },
      })),
    })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-bounds', path: 'commands[0].exclusions', field: 'exclusions' }),
    )
    expect(validateEditBatch(wrap(scatter({
      exclusions: [{ min: { x: 1, y: 0, z: 0 }, max: { x: 0, y: 1, z: 1 } }],
    })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-bounds', path: 'commands[0].exclusions[0]', field: 'exclusions' }),
    )
    const codes = validateEditBatch(wrap(scatter({ exclusions: [{ min: { x: 0, y: 0 }, max: { x: 1, y: 1, z: 1 } }] }))).map((i) => i.code)
    expect(codes.some((c) => c === 'invalid-bounds' || c === 'unknown-field')).toBe(true)
  })

  it('rejects blank/overlong idPrefix, unknown fields (incl. includeSource: copies-only) and blank partId', () => {
    for (const idPrefix of ['', ' ', '-debris', 'debris field', 7]) {
      expect(validateEditBatch(wrap(scatter({ idPrefix })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
      )
    }
    const tooLong = validateEditBatch(wrap(scatter({ idPrefix: 'a'.repeat(126), count: 256 })))
    expect(tooLong).toContainEqual(expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix' }))
    // Copies-only divergence from the arrays: there is no includeSource.
    expect(validateEditBatch(wrap(scatter({ includeSource: true })))).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].includeSource', field: 'includeSource' }),
    )
    expect(validateEditBatch(wrap(scatter({ parentGroupId: 'group-a' })))).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].parentGroupId', field: 'parentGroupId' }),
    )
    expect(validateEditBatch(wrap(scatter({ partId: '  ' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId', field: 'partId' }),
    )
  })

  it('counts as one command toward the 64-command envelope', () => {
    const fillers = Array.from({ length: 63 }, () => ({
      type: 'transform-part',
      partId: 'panel',
      position: { x: 0, y: 0, z: 0 },
    }))
    expect(validateEditBatch(batch(0, [...fillers, scatter()]))).toEqual([])
    const codes = validateEditBatch(batch(0, [...fillers, scatter(), scatter()])).map((i) => i.code)
    expect(codes).toContain('batch-too-large')
  })
})

describe('scatter-parts golden placements (mulberry32 stream pinned)', () => {
  // Reference stream (mulberry32, seed 42; each sample is nextUint32()/4294967295):
  // covered by the literal expectations below, computed from the documented
  // stream order: per accepted copy draw x, y, z, axis triple, angle, scale.
  it('seed 42 unit cube: exact positions, rotations and scales for copies 1..3', () => {
    const source = boxPart('panel', { position: { x: 7, y: 8, z: 9 }, scale: { x: 2, y: 3, z: 4 } })
    const start = createProject({ parts: [source] })
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [scatter()], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['debris-1', 'debris-2', 'debris-3'])
    if (result.compact) {
      expect(result.compact.added.partCount).toBe(3)
      expect(result.compact.totals.partCount).toBe(4)
    }

    const copy1 = findPart(session.document, 'debris-1')
    expectVecClose(copy1.position, { x: 0.601103752060119, y: 0.44829055910191745, z: 0.85246579368889 })
    expectQuatClose(copy1.rotation, { x: -0.16094055279690514, y: 0.308339036761608, z: -0.025214850356229238, w: 0.9372242998321497 })
    expectVecClose(copy1.scale, { x: 2.874233962240218, y: 4.311350943360327, z: 5.748467924480436 })

    const copy2 = findPart(session.document, 'debris-2')
    expectVecClose(copy2.position, { x: 0.8654746485095179, y: 0.47231705521054496, z: 0.24992373428538528 })
    expectQuatClose(copy2.rotation, { x: -0.35439841995138305, y: -0.22794658082144809, z: 0.1790257223118082, w: 0.8890398792959231 })
    expectVecClose(copy2.scale, { x: 2.502188463579442, y: 3.7532826953691627, z: 5.004376927158884 })

    const copy3 = findPart(session.document, 'debris-3')
    expectVecClose(copy3.position, { x: 0.6866120180782425, y: 0.610620898569613, z: 0.003842951963619085 })
    expectQuatClose(copy3.rotation, { x: -0.007510616946291052, y: 0.08671386082552067, z: -0.11536335493626901, w: 0.9895027000022116 })
    expectVecClose(copy3.scale, { x: 1.0946138669025651, y: 1.6419208003538477, z: 2.1892277338051302 })

    // Source untouched: id, transform, scale and object identity preserved.
    expect(findPart(session.document, 'panel')).toBe(source)
    for (const copy of [copy1, copy2, copy3]) {
      expect(copy.name).toBe(`Fragment ${copy.id.slice('debris-'.length)}`)
      expect(Math.hypot(copy.rotation.x, copy.rotation.y, copy.rotation.z, copy.rotation.w)).toBeCloseTo(1, 12)
    }
  })

  it('excluded first sample consumes exactly its 3 position draws (golden)', () => {
    // Seed 42's first unit-cube sample is (0.6011..., 0.44829..., 0.85246...),
    // inside this exclusion; the accepted first copy therefore starts its
    // axis draws at stream position 6 (0-based draw 3), pinning the rule
    // that an excluded attempt consumes only its position draws.
    const { session, api } = setup(START())
    const result = api.execute(batch(0, [scatter({
      count: 2,
      exclusions: [{ min: { x: 0.6, y: 0.44, z: 0.85 }, max: { x: 0.605, y: 0.45, z: 0.855 } }],
    })]))
    expect(result.ok).toBe(true)
    const copy1 = findPart(session.document, 'debris-1')
    expectVecClose(copy1.position, { x: 0.6697340415953039, y: 0.17481389878662626, z: 0.5265925423071237 })
    expectQuatClose(copy1.rotation, { x: 0.022012238207107265, y: -0.012108677318146025, z: -0.03547578547072608, w: 0.9990547081856697 })
    expectVecClose(copy1.scale, { x: 0.8748856014280779, y: 0.8748856014280779, z: 0.8748856014280779 })
    const copy2 = findPart(session.document, 'debris-2')
    expectVecClose(copy2.position, { x: 0.8820588336982901, y: 0.7457375651564769, z: 0.30700151350046545 })
    expectQuatClose(copy2.rotation, { x: -0.14717613948199298, y: 0.00035463110843488493, z: 0.09071902421411696, w: 0.9849411743092032 })
    expectVecClose(copy2.scale, { x: 0.5057644279454286, y: 0.5057644279454286, z: 0.5057644279454286 })
  })

  it('rotation is axisRotation * sourceRotation (premultiplied, radial convention)', () => {
    const s = Math.SQRT1_2
    const sourceRotation: Quaternion = { x: s, y: 0, z: 0, w: s } // +90deg about x
    const start = createProject({ parts: [boxPart('panel', { rotation: sourceRotation })] })
    const { session, api } = setup(start)
    // Seed 42, unit cube, count 1, fixed 90deg angle: the drawn axis triple
    // (stream draws 4..6) normalizes to the axis below.
    expect(api.execute(batch(0, [scatter({ count: 1, rotationDegrees: { min: 90, max: 90 } })])).ok).toBe(true)
    const axis = { x: 0.4615085508140598, y: -0.8841842502854211, z: 0.07230538757737204 }
    const halfSin = Math.sin(Math.PI / 4)
    const axisQuat: Quaternion = { x: axis.x * halfSin, y: axis.y * halfSin, z: axis.z * halfSin, w: Math.cos(Math.PI / 4) }
    // axisQuat * sourceRotation, hand-expanded.
    const expected: Quaternion = {
      x: axisQuat.x * sourceRotation.w + axisQuat.w * sourceRotation.x + axisQuat.y * sourceRotation.z - axisQuat.z * sourceRotation.y,
      y: axisQuat.y * sourceRotation.w + axisQuat.w * sourceRotation.y + axisQuat.z * sourceRotation.x - axisQuat.x * sourceRotation.z,
      z: axisQuat.z * sourceRotation.w + axisQuat.w * sourceRotation.z + axisQuat.x * sourceRotation.y - axisQuat.y * sourceRotation.x,
      w: axisQuat.w * sourceRotation.w - axisQuat.x * sourceRotation.x - axisQuat.y * sourceRotation.y - axisQuat.z * sourceRotation.z,
    }
    expectQuatClose(findPart(session.document, 'debris-1').rotation, expected)
  })
})

describe('scatter-parts repeatability and containment', () => {
  it('same seed and starting document reproduce identical ids and transforms; different seed differs', () => {
    const run = (seed: number) => {
      const { session, api } = setup(START())
      expect(api.execute(batch(0, [scatter({ seed, count: 8 })])).ok).toBe(true)
      return ['panel', ...Array.from({ length: 8 }, (_, i) => `debris-${i + 1}`)]
        .map((id) => {
          const part = findPart(session.document, id)
          return { id, position: part.position, rotation: part.rotation, scale: part.scale }
        })
    }
    const first = run(42)
    const second = run(42)
    expect(second).toEqual(first)
    const different = run(43)
    expect(different.map((row) => row.position)).not.toEqual(first.map((row) => row.position))
    expect(different[1].position).not.toEqual(first[1].position)
  })

  it('every copy origin is contained in bounds (inclusive), incl. degenerate point/plane bounds', () => {
    const bounds = { min: { x: -3, y: 2, z: 10 }, max: { x: 5, y: 2, z: 10 } }
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [scatter({ bounds, count: 20, seed: 7 })])).ok).toBe(true)
    for (let k = 1; k <= 20; k += 1) {
      const p = findPart(session.document, `debris-${k}`).position
      expect(p.x).toBeGreaterThanOrEqual(-3)
      expect(p.x).toBeLessThanOrEqual(5)
      expect(p.y).toBe(2)
      expect(p.z).toBe(10)
    }
  })

  it('does not check overlaps: degenerate point bounds stack all copies at the point', () => {
    const bounds = { min: { x: 4, y: 5, z: 6 }, max: { x: 4, y: 5, z: 6 } }
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [scatter({ bounds, count: 5 })])).ok).toBe(true)
    for (let k = 1; k <= 5; k += 1) {
      expect(findPart(session.document, `debris-${k}`).position).toEqual({ x: 4, y: 5, z: 6 })
    }
  })

  it('copies keep source parent/scale base/pivot with parent-local bounds under a transformed parent', () => {
    const inner = createGroup({
      id: 'group-inner',
      name: 'Inner',
      transform: {
        position: { x: 100, y: 0, z: 0 },
        rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const source = boxPart('panel', {
      position: { x: 50, y: 50, z: 50 },
      parentGroupId: 'group-inner',
      scale: { x: 2, y: 1, z: 3 },
      pivot: { x: 0.25, y: 0, z: 0 },
    })
    const start = createProject({ groups: [inner], parts: [source] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [scatter({ count: 4 })])).ok).toBe(true)
    const copy = findPart(session.document, 'debris-1')
    expect(copy.parentGroupId).toBe('group-inner')
    // Bounds are parent-local: the copy lands in the unit cube, not offset by the parent.
    expect(copy.position.x).toBeGreaterThanOrEqual(0)
    expect(copy.position.x).toBeLessThanOrEqual(1)
    expectVecClose(copy.position, { x: 0.601103752060119, y: 0.44829055910191745, z: 0.85246579368889 })
    expect(copy.pivot).toEqual(source.pivot)
    expect(copy.name).toBe('Fragment 1')
    // Scale is a uniform scalar (0.5..2) times the source scale on every axis.
    expect(copy.scale.y / source.scale.y).toBeCloseTo(copy.scale.x / source.scale.x, 12)
    expect(copy.scale.z / source.scale.z).toBeCloseTo(copy.scale.x / source.scale.x, 12)
    const scalar = copy.scale.x / source.scale.x
    expect(scalar).toBeGreaterThanOrEqual(0.5)
    expect(scalar).toBeLessThanOrEqual(2)
  })

  it('defaults: omitted rotationDegrees is a full 0..360 random orientation; omitted scaleRange keeps source scale', () => {
    const s = Math.SQRT1_2
    const sourceRotation: Quaternion = { x: s, y: 0, z: 0, w: s }
    const start = createProject({
      parts: [boxPart('panel', { rotation: sourceRotation, scale: { x: 2, y: 1, z: 1 } })],
    })
    const { session, api } = setup(start)
    const command = scatter({ count: 4 })
    delete command.rotationDegrees
    delete command.scaleRange
    expect(api.execute(batch(0, [command])).ok).toBe(true)
    for (let k = 1; k <= 4; k += 1) {
      const copy = findPart(session.document, `debris-${k}`)
      expect(copy.scale).toEqual({ x: 2, y: 1, z: 1 })
      expect(Math.hypot(copy.rotation.x, copy.rotation.y, copy.rotation.z, copy.rotation.w)).toBeCloseTo(1, 12)
    }
    // Explicit degenerate ranges pin the neutral defaults: angle 0 keeps the
    // (normalized) source rotation, scalar 1 keeps the source scale.
    const run2 = setup(createProject({
      parts: [boxPart('panel', { rotation: sourceRotation, scale: { x: 2, y: 1, z: 1 } })],
    }))
    expect(run2.api.execute(batch(0, [scatter({
      count: 3,
      rotationDegrees: { min: 0, max: 0 },
      scaleRange: { min: 1, max: 1 },
    })])).ok).toBe(true)
    for (let k = 1; k <= 3; k += 1) {
      const copy = findPart(run2.session.document, `debris-${k}`)
      expectQuatClose(copy.rotation, sourceRotation)
      expect(copy.scale).toEqual({ x: 2, y: 1, z: 1 })
    }
  })
})

describe('scatter-parts exclusions and impossible placements', () => {
  it('rejects the whole command when an exclusion equals the bounds (scatter-placement-failed, untouched)', () => {
    const start = START()
    const { session, api } = setup(start)
    const before = session.document
    const result = expectRejected(api, session, before, batch(0, [scatter({
      count: 3,
      exclusions: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }],
    })]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'scatter-placement-failed',
      path: 'commands[0].count',
      field: 'count',
    }))
    expect(issuesOf(result)[0].message).toContain(String(MAX_SCATTER_ATTEMPTS_PER_COPY))
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('exclusion boundary is inclusive: a point on the exclusion face is rejected, just outside is accepted', () => {
    const bounds = { min: { x: 5, y: 0, z: 0 }, max: { x: 5, y: 0, z: 0 } }
    const onFace = setup(START())
    const failed = expectRejected(onFace.api, onFace.session, onFace.session.document, batch(0, [scatter({
      bounds,
      count: 1,
      exclusions: [{ min: { x: 0, y: -1, z: -1 }, max: { x: 5, y: 1, z: 1 } }],
    })]))
    expect(issuesOf(failed)).toContainEqual(expect.objectContaining({ code: 'scatter-placement-failed' }))

    const outside = setup(START())
    expect(outside.api.execute(batch(0, [scatter({
      bounds,
      count: 2,
      exclusions: [{ min: { x: 0, y: -1, z: -1 }, max: { x: 4.999999, y: 1, z: 1 } }],
    })])).ok).toBe(true)
    expect(findPart(outside.session.document, 'debris-1').position).toEqual({ x: 5, y: 0, z: 0 })
  })

  it('total per-command attempt cap fails before any copy is created', () => {
    // Seed 1, unit cube, exclusion [0,0.98]^3: acceptance is ~5.9% per
    // sample, so copies place slowly and the 4096-attempt command cap is
    // exhausted (at copy 224) before the per-copy cap ever binds.
    const start = START()
    const { session, api } = setup(start)
    const result = expectRejected(api, session, start, batch(0, [scatter({
      seed: 1,
      count: 256,
      exclusions: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 0.98, y: 0.98, z: 0.98 } }],
    })]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'scatter-placement-failed',
      path: 'commands[0].count',
      field: 'count',
    }))
    expect(issuesOf(result)[0].message).toContain(String(MAX_SCATTER_ATTEMPTS_PER_COMMAND))
    expect(session.document.parts.map((p) => p.id)).toEqual(['panel'])
    expect(session.canUndo).toBe(false)
  })

  it('no copy origin lands inside any exclusion across many samples', () => {
    const exclusions = [
      { min: { x: 0.4, y: 0.4, z: 0.4 }, max: { x: 0.6, y: 0.6, z: 0.6 } },
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0.1, y: 1, z: 1 } },
    ]
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [scatter({ count: 60, seed: 99, exclusions })])).ok).toBe(true)
    for (let k = 1; k <= 60; k += 1) {
      const p = findPart(session.document, `debris-${k}`).position
      for (const box of exclusions) {
        const inside = p.x >= box.min.x && p.x <= box.max.x && p.y >= box.min.y && p.y <= box.max.y && p.z >= box.min.z && p.z <= box.max.z
        expect(inside).toBe(false)
      }
    }
  })
})

describe('scatter-parts planning: rejection paths', () => {
  it('rejects locked source and locked ancestor group', () => {
    const inner = createGroup({ id: 'group-inner', name: 'Inner' })
    const source = boxPart('panel', { parentGroupId: 'group-inner' })
    const start = createProject({ groups: [inner], parts: [source] })

    const lockedSource = setup(start, ['panel'])
    const r1 = expectRejected(lockedSource.api, lockedSource.session, start, batch(0, [scatter()]))
    expect(issuesOf(r1)).toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }))

    const lockedAncestor = setup(start, ['group-inner'])
    const r2 = expectRejected(lockedAncestor.api, lockedAncestor.session, start, batch(0, [scatter()]))
    expect(issuesOf(r2)).toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }))
    expect(issuesOf(r2)[0].message).toContain('group-inner')
  })

  it('rejects unknown and group sources as unknown-part', () => {
    const group = createGroup({ id: 'group-a', name: 'A' })
    const start = createProject({ groups: [group], parts: [boxPart('panel')] })
    const { session, api } = setup(start)
    for (const partId of ['missing', 'group-a']) {
      const result = expectRejected(api, session, start, batch(0, [scatter({ partId })]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', path: 'commands[0].partId', field: 'partId' }),
      )
    }
  })

  it('rejects generated ids colliding with existing parts/groups and with earlier batch commands', () => {
    const group = createGroup({ id: 'debris-2', name: 'Taken' })
    const start = createProject({ groups: [group], parts: [boxPart('panel'), boxPart('debris-1')] })
    const run = setup(start)
    const r1 = expectRejected(run.api, run.session, start, batch(0, [scatter()]))
    expect(issuesOf(r1)).toContainEqual(expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix', field: 'idPrefix' }))

    const run2 = setup(START())
    const r2 = expectRejected(
      run2.api,
      run2.session,
      run2.session.document,
      batch(0, [
        { type: 'duplicate-part', partId: 'panel', newPartId: 'debris-1' },
        scatter(),
      ]),
    )
    expect(issuesOf(r2)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[1].idPrefix', commandIndex: 1, field: 'idPrefix' }),
    )
    expect(run2.session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('sequential semantics: deleted-earlier source unknown; created-earlier source scatterable', () => {
    const run = setup(START())
    const r = expectRejected(run.api, run.session, run.session.document, batch(0, [{ type: 'delete-part', partId: 'panel' }, scatter()]))
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'unknown-part', path: 'commands[1].partId', commandIndex: 1 }))

    const run2 = setup(START())
    const ok = run2.api.execute(
      batch(0, [
        { type: 'duplicate-part', partId: 'panel', newPartId: 'panel-copy' },
        scatter({ partId: 'panel-copy', count: 2, idPrefix: 'copy-debris' }),
      ]),
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.affected.partIds).toEqual(['panel-copy', 'copy-debris-1', 'copy-debris-2'])
    expectVecClose(findPart(run2.session.document, 'copy-debris-1').position, { x: 0.601103752060119, y: 0.44829055910191745, z: 0.85246579368889 })
  })

  it('rolls back whole batch when a sibling fails after the scatter', () => {
    const { session, api } = setup(START())
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [scatter({ count: 5 }), { type: 'transform-part', partId: 'missing', position: { x: 0, y: 0, z: 0 } }]),
    )
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'unknown-part', commandIndex: 1 }))
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('rolls back when a sibling scatter fails placement after an earlier scatter', () => {
    const { session, api } = setup(START())
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [
        scatter({ count: 2 }),
        scatter({
          idPrefix: 'other',
          count: 1,
          exclusions: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }],
        }),
      ]),
    )
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'scatter-placement-failed', commandIndex: 1 }))
    expect(session.revision).toBe(0)
    expect(session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('rejects a scaled copy overflowing to a non-finite scale with invalid-transform on scaleRange', () => {
    const start = createProject({ parts: [boxPart('panel', { scale: { x: 1e308, y: 1, z: 1 } })] })
    const { session, api } = setup(start)
    const r = expectRejected(api, session, start, batch(0, [scatter({
      count: 1,
      scaleRange: { min: 2, max: 2 },
    })]))
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({
      code: 'invalid-transform',
      path: 'commands[0].scaleRange',
      field: 'scaleRange',
    }))
    expect(session.canUndo).toBe(false)
  })

  it('matches duplicate-part geometry/paint inheritance with degenerate ranges', () => {
    const makeStart = () =>
      createProject({ parts: [boxPart('panel', { scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0.25, y: 0, z: 0 } })] })
    const scatterRun = setup(makeStart())
    expect(scatterRun.api.execute(batch(0, [scatter({
      count: 3,
      rotationDegrees: { min: 0, max: 0 },
      scaleRange: { min: 1, max: 1 },
    })])).ok).toBe(true)
    const dupRun = setup(makeStart())
    const dupCommands: unknown[] = []
    for (let step = 1; step <= 3; step += 1) {
      dupCommands.push({ type: 'duplicate-part', partId: 'panel', newPartId: `debris-${step}`, name: `Fragment ${step}` })
    }
    expect(dupRun.api.execute(batch(0, dupCommands)).ok).toBe(true)
    for (let step = 1; step <= 3; step += 1) {
      const fromScatter = findPart(scatterRun.session.document, `debris-${step}`)
      const fromDup = findPart(dupRun.session.document, `debris-${step}`)
      expectQuatClose(fromScatter.rotation, fromDup.rotation)
      expect(fromScatter.scale).toEqual(fromDup.scale)
      expect(fromScatter.pivot).toEqual(fromDup.pivot)
      expect(fromScatter.name).toBe(fromDup.name)
      expect(fromScatter.mesh.vertices.map((v) => v.position)).toEqual(fromDup.mesh.vertices.map((v) => v.position))
      expect(fromScatter.mesh.faces.map((f) => f.baseColor)).toEqual(fromDup.mesh.faces.map((f) => f.baseColor))
      expect(fromScatter.mesh.faces.map((f) => f.id)).not.toEqual(findPart(scatterRun.session.document, 'panel').mesh.faces.map((f) => f.id))
    }
  })

  it('starts copies without animation tracks while source keeps its track', () => {
    const start = createProject({
      parts: [boxPart('panel')],
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [{ nodeId: 'panel', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
        },
      ],
    })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [scatter()])).ok).toBe(true)
    expect(session.document.clips.flatMap((c) => c.tracks.map((t) => t.nodeId))).toEqual(['panel'])
  })

  it('runs through asynchronous path', async () => {
    const { session, api } = setup(START())
    const result = await api.executeAsync(batch(0, [scatter()]))
    expect(result.ok).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toContain('debris-2')
  })
})

function slotBytes(texture: TextureRecord, slot: number): number[] {
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const bytes: number[] = []
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const offset = ((location.y + row) * texture.width + location.x) * 4
    bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
  }
  return bytes
}

describe('scatter-parts paint independence', () => {
  it('fresh atlas region per copy; repainting one leaves others intact', () => {
    const { session, api } = setup(START())
    const BG = [10, 20, 30, 255] as const
    const FILL = [200, 100, 50, 255] as const
    expect(api.execute(batch(0, [{ type: 'make-face-paintable', faceId: 'panel-face-front' }])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'fill-face', faceId: 'panel-face-front', color: [...BG] }])).ok).toBe(true)

    const sourceFace = findPart(session.document, 'panel').mesh.faces[2] as MappedFace
    expect(sourceFace.id).toBe('panel-face-front')
    const atlasId = sourceFace.textureId
    const sourceBytes = slotBytes(findTexture(session.document, atlasId), sourceFace.slot)

    expect(api.execute(batch(2, [scatter({ count: 2 })])).ok).toBe(true)

    const copy1Face = findPart(session.document, 'debris-1').mesh.faces[2] as MappedFace
    const copy2Face = findPart(session.document, 'debris-2').mesh.faces[2] as MappedFace
    expect(copy1Face.slot).not.toBe(sourceFace.slot)
    expect(copy2Face.slot).not.toBe(sourceFace.slot)
    expect(copy1Face.slot).not.toBe(copy2Face.slot)
    expect(copy1Face.textureId).toBe(atlasId)
    const atlasNow = findTexture(session.document, atlasId)
    expect(slotBytes(atlasNow, copy1Face.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlasNow, copy2Face.slot)).toEqual(sourceBytes)

    expect(api.execute(batch(3, [{ type: 'fill-face', faceId: copy1Face.id, color: [...FILL] }])).ok).toBe(true)
    const atlasAfter = findTexture(session.document, atlasId)
    expect(slotBytes(atlasAfter, copy1Face.slot)).not.toEqual(sourceBytes)
    expect(slotBytes(atlasAfter, sourceFace.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlasAfter, copy2Face.slot)).toEqual(sourceBytes)
  })
})

describe('scatter-parts expansion budgets (shared ledger)', () => {
  it('per-command face cap: passes at cap, fails over it untouched', () => {
    const atCap = setup(createProject({ parts: [boxPart('panel', { faceCount: 16 })] }))
    expect(atCap.api.execute(batch(0, [scatter({ count: 256 })])).ok).toBe(true)
    expect(atCap.session.document.parts).toHaveLength(257)
    const generatedFaces = atCap.session.document.parts
      .filter((p) => p.id !== 'panel')
      .reduce((sum, p) => sum + p.mesh.faces.length, 0)
    expect(generatedFaces).toBe(MAX_EXPANSION_FACES_PER_COMMAND)

    const over = setup(createProject({ parts: [boxPart('panel', { faceCount: 17 })] }))
    expect(
      over.api.execute(batch(0, [{ type: 'transform-part', partId: 'panel', position: { x: 3, y: 0, z: 0 } }])).ok,
    ).toBe(true)
    const seededDoc = over.session.document
    const r = expectRejected(over.api, over.session, seededDoc, batch(1, [scatter({ count: 256 })]))
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].count', field: 'count' }),
    )
    expect(over.session.revision).toBe(1)
    expect(over.session.canUndo).toBe(true)
    expect(over.session.undo()).toBe(true)
    expect(over.session.document.parts.map((p) => p.id)).toEqual(['panel'])
  }, 30_000)

  it('mixed scatter + linear batch passes at generated-parts cap (shared ledger)', () => {
    const { session, api } = setup(START())
    const result = api.execute(
      batch(0, [
        scatter({ count: 256, idPrefix: 'a' }),
        {
          type: 'linear-array',
          partId: 'panel',
          offset: { x: 1, y: 0, z: 0 },
          count: 256,
          includeSource: false,
          idPrefix: 'b',
        },
      ]),
    )
    expect(result.ok).toBe(true)
    expect(session.document.parts).toHaveLength(1 + MAX_GENERATED_PARTS_PER_BATCH)
  }, 30_000)

  it('ordinary add-part sums into batch budget: add + two max scatters fails on second scatter', () => {
    const { session, api } = setup(START())
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [
        { type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
        scatter({ count: 256, idPrefix: 'a' }),
        scatter({ count: 256, idPrefix: 'b' }),
      ]),
    )
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[2].count', commandIndex: 2, field: 'count' }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  }, 30_000)

  it('work cap: vertex-heavy source fails over budget pre-copy', () => {
    const { session, api } = setup(createProject({ parts: [boxPart('panel', { vertexCount: 122 })] }))
    const r = expectRejected(api, session, session.document, batch(0, [scatter({ count: 256 })]))
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].count', field: 'count' }),
    )
    expect(session.canUndo).toBe(false)
  }, 30_000)

  it('rejects over-cap count at validation', () => {
    const { session, api } = setup(START())
    const r = expectRejected(api, session, session.document, batch(0, [scatter({ count: MAX_EXPANSION_STEPS_PER_COMMAND + 1 })]))
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count' }))
  })
})

describe('scatter-parts demo: 80 fragments, clear centre, same seed recreates', () => {
  const demoCommand = () => scatter({
    idPrefix: 'debris-field',
    seed: 7,
    bounds: { min: { x: -20, y: -20, z: -20 }, max: { x: 20, y: 20, z: 20 } },
    count: 80,
    rotationDegrees: { min: 0, max: 360 },
    scaleRange: { min: 0.5, max: 1.5 },
    // Central exclusion box (the box approximation of a clear central sphere).
    exclusions: [{ min: { x: -5, y: -5, z: -5 }, max: { x: 5, y: 5, z: 5 } }],
  })

  it('80 fragments in one command, centre clear, one undo, same seed recreates identically', () => {
    const start = createProject({ parts: [boxPart('panel', { name: 'Shard' })] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [demoCommand()], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(session.document.parts).toHaveLength(81)
    expect(result.affected.partIds).toHaveLength(80)
    expect(result.affected.partIds[0]).toBe('debris-field-1')
    expect(result.affected.partIds[79]).toBe('debris-field-80')
    if (result.compact) {
      expect(result.compact.added.partCount).toBe(80)
      expect(result.compact.totals.partCount).toBe(81)
    }

    const transforms1 = result.affected.partIds.map((id) => {
      const part = findPart(session.document, id)
      return { id, position: part.position, rotation: part.rotation, scale: part.scale, name: part.name }
    })
    for (const row of transforms1) {
      // Containment in the scatter bounds.
      expect(row.position.x).toBeGreaterThanOrEqual(-20)
      expect(row.position.x).toBeLessThanOrEqual(20)
      expect(row.position.y).toBeGreaterThanOrEqual(-20)
      expect(row.position.y).toBeLessThanOrEqual(20)
      expect(row.position.z).toBeGreaterThanOrEqual(-20)
      expect(row.position.z).toBeLessThanOrEqual(20)
      // Central region clear: no origin inside the exclusion box.
      const inside = row.position.x >= -5 && row.position.x <= 5 && row.position.y >= -5 && row.position.y <= 5 && row.position.z >= -5 && row.position.z <= 5
      expect(inside).toBe(false)
      expect(Math.hypot(row.rotation.x, row.rotation.y, row.rotation.z, row.rotation.w)).toBeCloseTo(1, 12)
    }

    const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as ChangesInspectionResult
    expect(delta.resyncRequired).toBe(false)
    expect(delta.totals.createdPartCount).toBe(80)
    expect(delta.totals.createdFaceCount).toBe(480)

    // One undo step removes the whole field...
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)

    // ...and re-executing the same request from the same starting document
    // recreates it identically (undo returns the start document; the
    // session revision has advanced past it, so pin the current revision).
    const again = api.execute(batch(session.revision, [demoCommand()]))
    expect(again.ok).toBe(true)
    const transforms2 = (again.ok ? again.affected.partIds : []).map((id) => {
      const part = findPart(session.document, id)
      return { id, position: part.position, rotation: part.rotation, scale: part.scale, name: part.name }
    })
    expect(transforms2).toEqual(transforms1)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(81)
  }, 30_000)

  it('a second fresh run from an identical snapshot also recreates the field', () => {
    const makeStart = () => createProject({ parts: [boxPart('panel', { name: 'Shard' })] })
    const snapshot = (run: ReturnType<typeof setup>) =>
      run.session.document.parts
        .filter((p) => p.id !== 'panel')
        .map((p) => ({ id: p.id, position: p.position, rotation: p.rotation, scale: p.scale }))
    const runA = setup(makeStart())
    expect(runA.api.execute(batch(0, [demoCommand()])).ok).toBe(true)
    const runB = setup(makeStart())
    expect(runB.api.execute(batch(0, [demoCommand()])).ok).toBe(true)
    expect(snapshot(runB)).toEqual(snapshot(runA))
  }, 30_000)
})

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function glbNodeNames(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const length = view.getUint32(12, true)
  const text = new TextDecoder().decode(bytes.subarray(20, 20 + length)).replace(/\0+$/u, '')
  const json = JSON.parse(text) as { nodes?: Array<{ name?: unknown }> }
  return (json.nodes ?? []).map((n) => n.name).filter((n): n is string => typeof n === 'string')
}

describe('scatter-parts export', () => {
  it('exports every scattered copy to GLB', async () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [scatter({ count: 3 })])).ok).toBe(true)
    const exported = await api.exportScene({ baseRevision: 1 })
    expect(exported.ok).toBe(true)
    if (!exported.ok || !('glb' in exported)) return
    const names = glbNodeNames(decodeBase64(exported.glb))
    expect(names).toContain('Fragment')
    expect(names).toContain('Fragment 1')
    expect(names).toContain('Fragment 3')
    expect(session.revision).toBe(1)
  })
})
