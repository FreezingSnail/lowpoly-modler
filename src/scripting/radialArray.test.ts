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
    name: options.name ?? 'Panel',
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

/** Radial defaults: source at (2,0,0), pivot origin, +z axis, 90deg sweep, count 2 (one copy at 90deg). */
function radial(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'radial-array',
    partId: 'panel',
    axis: 'z',
    pivot: { x: 0, y: 0, z: 0 },
    sweepDegrees: 90,
    count: 2,
    idPrefix: 'ring',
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

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-9) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

function expectQuatClose(actual: Quaternion, expected: Quaternion, eps = 1e-9) {
  // Quaternion sign is free; compare up to sign.
  const sign = Math.sign(actual.x * expected.x + actual.y * expected.y + actual.z * expected.z + actual.w * expected.w) || 1
  expect(Math.abs(sign * actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.z - expected.z)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.w - expected.w)).toBeLessThan(eps)
}

const START = () => createProject({ parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 } })] })

describe('radial-array validation', () => {
  const wrap = (command: unknown) => batch(0, [command])

  it('accepts minimal, explicit options and step cap', () => {
    const ok = (command: unknown) => expect(validateEditBatch(wrap(command))).toEqual([])
    ok(radial())
    ok(radial({ includeSource: false }))
    ok(radial({ count: MAX_EXPANSION_STEPS_PER_COMMAND }))
    ok(radial({ count: 1 }))
    ok(radial({ sweepDegrees: -360 }))
    ok(radial({ sweepDegrees: 0 }))
    ok(radial({ phaseDegrees: -45.5, alignRotation: false }))
  })

  it('requires partId, axis, pivot, sweepDegrees, count and idPrefix', () => {
    for (const field of ['partId', 'axis', 'pivot', 'sweepDegrees', 'count', 'idPrefix']) {
      const command = radial()
      delete command[field]
      expect(validateEditBatch(wrap(command))).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects invalid axis with invalid-axis', () => {
    for (const axis of ['w', 'Y', '', 3, null]) {
      expect(validateEditBatch(wrap(radial({ axis })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-axis', path: 'commands[0].axis', field: 'axis' }),
      )
    }
  })

  it('rejects malformed pivot with invalid-transform/unknown-field', () => {
    for (const pivot of [{ x: NaN, y: 0, z: 0 }, { x: 0, y: Infinity, z: 0 }, { x: 0, y: 0 }, { x: 0, y: 0, z: 0, w: 1 }, 'origin', null]) {
      const codes = validateEditBatch(wrap(radial({ pivot }))).map((i) => i.code)
      expect(codes.some((c) => c === 'invalid-transform' || c === 'unknown-field')).toBe(true)
    }
  })

  it('rejects |sweep| > 360 and non-finite/non-number sweeps with invalid-sweep', () => {
    for (const sweepDegrees of [361, -361, 360.5, -720, NaN, Infinity, -Infinity, '90', null]) {
      expect(validateEditBatch(wrap(radial({ sweepDegrees })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-sweep', path: 'commands[0].sweepDegrees', field: 'sweepDegrees' }),
      )
    }
  })

  it('rejects non-finite/non-number phaseDegrees with invalid-phase', () => {
    for (const phaseDegrees of [NaN, Infinity, -Infinity, '45', null]) {
      expect(validateEditBatch(wrap(radial({ phaseDegrees })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-phase', path: 'commands[0].phaseDegrees', field: 'phaseDegrees' }),
      )
    }
  })

  it('rejects non-boolean alignRotation with invalid-rotation-alignment', () => {
    for (const alignRotation of ['yes', 1, 0, null]) {
      expect(validateEditBatch(wrap(radial({ alignRotation })))).toContainEqual(
        expect.objectContaining({
          code: 'invalid-rotation-alignment',
          path: 'commands[0].alignRotation',
          field: 'alignRotation',
        }),
      )
    }
  })

  it('rejects invalid counts with invalid-count and non-boolean includeSource', () => {
    for (const count of [0, -1, 1.5, MAX_EXPANSION_STEPS_PER_COMMAND + 1, NaN, Infinity, '4', null]) {
      expect(validateEditBatch(wrap(radial({ count })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count', field: 'count' }),
      )
    }
    for (const includeSource of ['yes', 1, 0, null]) {
      expect(validateEditBatch(wrap(radial({ includeSource })))).toContainEqual(
        expect.objectContaining({
          code: 'invalid-source-inclusion',
          path: 'commands[0].includeSource',
          field: 'includeSource',
        }),
      )
    }
  })

  it('rejects blank/overlong idPrefix and unknown fields', () => {
    for (const idPrefix of ['', ' ', '-ring', 'ring ring', 7]) {
      expect(validateEditBatch(wrap(radial({ idPrefix })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
      )
    }
    const tooLong = validateEditBatch(wrap(radial({ idPrefix: 'a'.repeat(125), count: 256, includeSource: false })))
    expect(tooLong).toContainEqual(expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix' }))
    expect(validateEditBatch(wrap(radial({ stepRotation: 3 })))).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].stepRotation', field: 'stepRotation' }),
    )
    expect(validateEditBatch(wrap(radial({ partId: '  ' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId', field: 'partId' }),
    )
  })

  it('counts as one command toward the 64-command envelope', () => {
    const fillers = Array.from({ length: 63 }, () => ({
      type: 'transform-part',
      partId: 'panel',
      position: { x: 0, y: 0, z: 0 },
    }))
    expect(validateEditBatch(batch(0, [...fillers, radial()]))).toEqual([])
    const codes = validateEditBatch(batch(0, [...fillers, radial(), radial()])).map((i) => i.code)
    expect(codes).toContain('batch-too-large')
  })
})

describe('radial-array planning: axes, pivot, radius', () => {
  it('z axis: partial arc endpoints exact, radius preserved', () => {
    const { session, api } = setup(START())
    const result = api.execute(batch(0, [radial({ count: 5 })])) // angles 0,22.5,45,67.5,90
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['ring-1', 'ring-2', 'ring-3', 'ring-4'])
    expectVecClose(findPart(session.document, 'ring-4').position, { x: 0, y: 2, z: 0 })
    expectVecClose(findPart(session.document, 'ring-2').position, { x: Math.SQRT2, y: Math.SQRT2, z: 0 })
    for (const id of result.affected.partIds) {
      const p = findPart(session.document, id).position
      expect(Math.hypot(p.x, p.y, p.z)).toBeCloseTo(2, 9)
    }
    expect(findPart(session.document, 'panel').position).toEqual({ x: 2, y: 0, z: 0 })
  })

  it('y axis: rotates in xz plane (x -> -z at +90)', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ axis: 'y' })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 0, y: 0, z: -2 })
  })

  it('x axis: rotates in yz plane (y -> z at +90)', () => {
    const start = createProject({ parts: [boxPart('panel', { position: { x: 0, y: 2, z: 0 } })] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radial({ axis: 'x' })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 0, y: 0, z: 2 })
  })

  it('nonzero pivot: positions rotate about pivot, radius from pivot preserved', () => {
    const start = createProject({ parts: [boxPart('panel', { position: { x: 3, y: 1, z: 0 } })] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radial({ pivot: { x: 1, y: 1, z: 0 } })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 1, y: 3, z: 0 })
  })

  it('negative sweep mirrors angles', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ sweepDegrees: -90 })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 0, y: -2, z: 0 })
  })

  it('copies keep parent, scale, pivot, name; parent-local coords under transformed parent', () => {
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
      position: { x: 2, y: 0, z: 0 },
      parentGroupId: 'group-inner',
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0.25, y: 0, z: 0 },
    })
    const start = createProject({ groups: [inner], parts: [source] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radial()])).ok).toBe(true)
    const copy = findPart(session.document, 'ring-1')
    expect(copy.parentGroupId).toBe('group-inner')
    // Local (parent-space) coords: pivot-relative rotation only, parent transform not baked in.
    expectVecClose(copy.position, { x: 0, y: 2, z: 0 })
    expect(copy.scale).toEqual(source.scale)
    expect(copy.pivot).toEqual(source.pivot)
    expect(copy.name).toBe('Panel 1')
    expect(findPart(session.document, 'panel')).toBe(source)
  })
})

describe('radial-array endpoint and seam rules', () => {
  it('full circle includeSource: sweep divides by count, last copy short of seam, no duplicate positions', () => {
    const start = createProject({ parts: [boxPart('panel', { position: { x: 5, y: 0, z: 0 } })] })
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [radial({ sweepDegrees: 360, count: 16 })]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toHaveLength(15)
    const positions = session.document.parts.map((p) => p.position)
    for (let i = 0; i < positions.length; i += 1) {
      expect(Math.hypot(positions[i].x, positions[i].y)).toBeCloseTo(5, 9)
      for (let j = i + 1; j < positions.length; j += 1) {
        const d = Math.hypot(positions[i].x - positions[j].x, positions[i].y - positions[j].y, positions[i].z - positions[j].z)
        expect(d).toBeGreaterThan(1e-6)
      }
    }
    // Step 15 at 15*22.5 = 337.5deg: (5cos337.5, 5sin337.5)
    const a = (337.5 * Math.PI) / 180
    expectVecClose(findPart(session.document, 'ring-15').position, { x: 5 * Math.cos(a), y: 5 * Math.sin(a), z: 0 }, 1e-9)
  })

  it('full circle includeSource false: divisor is count+1 slots, copies never land on source angle or seam', () => {
    const { session, api } = setup(START())
    const result = api.execute(batch(0, [radial({ sweepDegrees: 360, count: 3, includeSource: false })]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['ring-1', 'ring-2', 'ring-3'])
    // total slots 4 -> angles 90,180,270
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 0, y: 2, z: 0 })
    expectVecClose(findPart(session.document, 'ring-2').position, { x: -2, y: 0, z: 0 })
    expectVecClose(findPart(session.document, 'ring-3').position, { x: 0, y: -2, z: 0 })
  })

  it('partial includeSource false: divisor is count, last copy lands exactly on sweep endpoint', () => {
    const { session, api } = setup(START())
    // slots 0..3, divisor 3 -> copies at 30,60,90
    expect(api.execute(batch(0, [radial({ count: 3, includeSource: false })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-3').position, { x: 0, y: 2, z: 0 })
    const a30 = Math.PI / 6
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 2 * Math.cos(a30), y: 2 * Math.sin(a30), z: 0 })
  })

  it('negative full circle also divides by count (seam-free, mirrored)', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ sweepDegrees: -360, count: 4 })])).ok).toBe(true)
    // step1 at -90, step2 at -180, step3 at -270 (== +90); none at 0/-360 duplicate
    expectVecClose(findPart(session.document, 'ring-1').position, { x: 0, y: -2, z: 0 })
    expectVecClose(findPart(session.document, 'ring-3').position, { x: 0, y: 2, z: 0 })
  })

  it('count 1 includeSource is a no-op; count 1 excludeSource makes one step-1 copy', () => {
    const s1 = START()
    const run1 = setup(s1)
    const r1 = run1.api.execute(batch(0, [radial({ count: 1 })]))
    expect(r1.ok).toBe(true)
    if (r1.ok) expect(r1.affected).toEqual({ partIds: [], faceIds: [] })
    expect(run1.session.document).toBe(s1)
    expect(run1.session.canUndo).toBe(false)

    const run2 = setup(START())
    const r2 = run2.api.execute(batch(0, [radial({ count: 1, includeSource: false })]))
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.affected.partIds).toEqual(['ring-1'])
    // partial: total slots 2, divisor 1 -> copy at full 90deg sweep
    expectVecClose(findPart(run2.session.document, 'ring-1').position, { x: 0, y: 2, z: 0 })
  })

  it('count 1 excludeSource full circle: copy at 180deg (divisor = 2 slots)', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ count: 1, includeSource: false, sweepDegrees: 360 })])).ok).toBe(true)
    expectVecClose(findPart(session.document, 'ring-1').position, { x: -2, y: 0, z: 0 })
  })

  it('zero sweep stacks copies at the phase angle; phase 0 stacks on source', () => {
    const a = setup(START())
    expect(a.api.execute(batch(0, [radial({ sweepDegrees: 0, count: 3 })])).ok).toBe(true)
    expectVecClose(findPart(a.session.document, 'ring-2').position, { x: 2, y: 0, z: 0 })

    const b = setup(START())
    expect(b.api.execute(batch(0, [radial({ sweepDegrees: 0, count: 3, phaseDegrees: 90 })])).ok).toBe(true)
    expectVecClose(findPart(b.session.document, 'ring-1').position, { x: 0, y: 2, z: 0 })
    expectVecClose(findPart(b.session.document, 'ring-2').position, { x: 0, y: 2, z: 0 })
  })

  it('phase offsets every copy but never moves the included source', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ count: 3, phaseDegrees: 90 })])).ok).toBe(true)
    // delta 45; copies at 135 and 180
    expectVecClose(findPart(session.document, 'ring-1').position, { x: -Math.SQRT2, y: Math.SQRT2, z: 0 })
    expectVecClose(findPart(session.document, 'ring-2').position, { x: -2, y: 0, z: 0 })
    expect(findPart(session.document, 'panel').position).toEqual({ x: 2, y: 0, z: 0 })
  })

  it('source at pivot (radius 0): copies stack at pivot, alignment still rotates them', () => {
    const start = createProject({
      parts: [boxPart('panel', { position: { x: 1, y: 2, z: 3 } })],
    })
    const { session, api } = setup(start)
    const s = Math.SQRT1_2
    expect(
      api.execute(batch(0, [radial({ axis: 'x', pivot: { x: 1, y: 2, z: 3 }, sweepDegrees: 180, count: 3 })])).ok,
    ).toBe(true)
    expect(findPart(session.document, 'ring-1').position).toEqual({ x: 1, y: 2, z: 3 })
    expect(findPart(session.document, 'ring-2').position).toEqual({ x: 1, y: 2, z: 3 })
    // alignRotation default true: step1 rotated 90deg about x, step2 180deg about x
    expectQuatClose(findPart(session.document, 'ring-1').rotation, { x: s, y: 0, z: 0, w: s })
    expectQuatClose(findPart(session.document, 'ring-2').rotation, { x: 1, y: 0, z: 0, w: 0 })
  })
})

describe('radial-array rotation alignment', () => {
  const sourceRotX90: Quaternion = { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }

  it('alignRotation true (default): copy rotation = axisRotation(angle) * sourceRotation', () => {
    const start = createProject({
      parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 }, rotation: sourceRotX90 })],
    })
    const { session, api } = setup(start)
    // axis y, sweep 180, count 3: step1 angle 90 about y. qy90 * qx90 = (0.5,0.5,-0.5,0.5) (hand-computed).
    expect(api.execute(batch(0, [radial({ axis: 'y', sweepDegrees: 180, count: 3 })])).ok).toBe(true)
    expectQuatClose(findPart(session.document, 'ring-1').rotation, { x: 0.5, y: 0.5, z: -0.5, w: 0.5 })
    // step2 angle 180 about y: qy180 * qx90. qy180=(0,1,0,0): product = (0*... ) hand: w=0* c -1*0... compute: w=-y1*y2? q1=(0,1,0,0), q2=(s,0,0,c): w=0*c-0*s-1*0-0*c=0; x=0*s+0*c+1*0-0*0=0; y=0*0+1*c+0*s-0*0=c; z=0*0+0*c+0*0-1*s=-s => (0,c,-s,0)
    const s = Math.SQRT1_2
    expectQuatClose(findPart(session.document, 'ring-2').rotation, { x: 0, y: s, z: -s, w: 0 })
  })

  it('alignRotation false: source rotation kept verbatim at every step', () => {
    const start = createProject({
      parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 }, rotation: sourceRotX90 })],
    })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radial({ axis: 'y', sweepDegrees: 180, count: 3, alignRotation: false })])).ok).toBe(true)
    expect(findPart(session.document, 'ring-1').rotation).toEqual(sourceRotX90)
    expect(findPart(session.document, 'ring-2').rotation).toEqual(sourceRotX90)
  })

  it('alignRotation with identity source gives pure axis rotations; phase included', () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ count: 2, phaseDegrees: 90 })])).ok).toBe(true)
    // copy angle = phase 90 + delta 90 = 180 about z
    expectQuatClose(findPart(session.document, 'ring-1').rotation, { x: 0, y: 0, z: 1, w: 0 })
    expectVecClose(findPart(session.document, 'ring-1').position, { x: -2, y: 0, z: 0 })
  })
})

describe('radial-array planning: rejection paths', () => {
  it('rejects locked source and locked ancestor group', () => {
    const inner = createGroup({ id: 'group-inner', name: 'Inner' })
    const source = boxPart('panel', { parentGroupId: 'group-inner', position: { x: 2, y: 0, z: 0 } })
    const start = createProject({ groups: [inner], parts: [source] })

    const lockedSource = setup(start, ['panel'])
    const r1 = expectRejected(lockedSource.api, lockedSource.session, start, batch(0, [radial()]))
    expect(issuesOf(r1)).toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }))

    const lockedAncestor = setup(start, ['group-inner'])
    const r2 = expectRejected(lockedAncestor.api, lockedAncestor.session, start, batch(0, [radial()]))
    expect(issuesOf(r2)).toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }))
    expect(issuesOf(r2)[0].message).toContain('group-inner')
  })

  it('rejects unknown and group sources as unknown-part', () => {
    const group = createGroup({ id: 'group-a', name: 'A' })
    const start = createProject({ groups: [group], parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 } })] })
    const { session, api } = setup(start)
    for (const partId of ['missing', 'group-a']) {
      const result = expectRejected(api, session, start, batch(0, [radial({ partId })]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', path: 'commands[0].partId', field: 'partId' }),
      )
    }
  })

  it('rejects generated ids colliding with existing parts/groups and with earlier batch commands', () => {
    const group = createGroup({ id: 'ring-2', name: 'Taken' })
    const start = createProject({ groups: [group], parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 } }), boxPart('ring-1')] })
    const run = setup(start)
    const r1 = expectRejected(run.api, run.session, start, batch(0, [radial({ count: 4 })]))
    expect(issuesOf(r1)).toContainEqual(expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix', field: 'idPrefix' }))

    const run2 = setup(START())
    const r2 = expectRejected(
      run2.api,
      run2.session,
      run2.session.document,
      batch(0, [
        { type: 'duplicate-part', partId: 'panel', newPartId: 'ring-1' },
        radial({ count: 3 }),
      ]),
    )
    expect(issuesOf(r2)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[1].idPrefix', commandIndex: 1, field: 'idPrefix' }),
    )
    expect(run2.session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('sequential semantics: deleted-earlier source unknown; created-earlier source arrayable', () => {
    const run = setup(START())
    const r = expectRejected(run.api, run.session, run.session.document, batch(0, [{ type: 'delete-part', partId: 'panel' }, radial()]))
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'unknown-part', path: 'commands[1].partId', commandIndex: 1 }))

    const run2 = setup(START())
    const ok = run2.api.execute(
      batch(0, [
        { type: 'duplicate-part', partId: 'panel', newPartId: 'panel-copy' },
        { type: 'transform-part', partId: 'panel-copy', position: { x: 0, y: 3, z: 0 } },
        radial({ partId: 'panel-copy', count: 3, idPrefix: 'copy-ring' }),
      ]),
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.affected.partIds).toEqual(['panel-copy', 'copy-ring-1', 'copy-ring-2'])
    // copy-ring-2 at angle 90 about z from (0,3,0) -> (-3,0,0)
    expectVecClose(findPart(run2.session.document, 'copy-ring-2').position, { x: -3, y: 0, z: 0 })
  })

  it('rolls back whole batch when a sibling fails after the array', () => {
    const { session, api } = setup(START())
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [radial({ count: 5 }), { type: 'transform-part', partId: 'missing', position: { x: 0, y: 0, z: 0 } }]),
    )
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'unknown-part', commandIndex: 1 }))
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((p) => p.id)).toEqual(['panel'])
  })

  it('rejects computed positions overflowing to non-finite with invalid-transform on pivot', () => {
    const start = createProject({ parts: [boxPart('panel', { position: { x: 1e308, y: 0, z: 0 } })] })
    const { session, api } = setup(start)
    const r = expectRejected(
      api,
      session,
      start,
      batch(0, [radial({ pivot: { x: -1e308, y: 0, z: 0 } })]),
    )
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'invalid-transform', path: 'commands[0].pivot', field: 'pivot' }),
    )
    expect(session.canUndo).toBe(false)
  })

  it('matches duplicate-part geometry/paint inheritance with alignRotation false', () => {
    const makeStart = () =>
      createProject({ parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 }, scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0.25, y: 0, z: 0 } })] })
    const arrayRun = setup(makeStart())
    expect(arrayRun.api.execute(batch(0, [radial({ count: 4, alignRotation: false })])).ok).toBe(true)
    const dupRun = setup(makeStart())
    const dupCommands: unknown[] = []
    for (let step = 1; step <= 3; step += 1) {
      dupCommands.push({ type: 'duplicate-part', partId: 'panel', newPartId: `ring-${step}`, name: `Panel ${step}` })
    }
    expect(dupRun.api.execute(batch(0, dupCommands)).ok).toBe(true)
    for (let step = 1; step <= 3; step += 1) {
      const fromArray = findPart(arrayRun.session.document, `ring-${step}`)
      const fromDup = findPart(dupRun.session.document, `ring-${step}`)
      expect(fromArray.rotation).toEqual(fromDup.rotation)
      expect(fromArray.scale).toEqual(fromDup.scale)
      expect(fromArray.pivot).toEqual(fromDup.pivot)
      expect(fromArray.name).toBe(fromDup.name)
      expect(fromArray.mesh.vertices.map((v) => v.position)).toEqual(fromDup.mesh.vertices.map((v) => v.position))
      expect(fromArray.mesh.faces.map((f) => f.baseColor)).toEqual(fromDup.mesh.faces.map((f) => f.baseColor))
      expect(fromArray.mesh.faces.map((f) => f.id)).not.toEqual(findPart(arrayRun.session.document, 'panel').mesh.faces.map((f) => f.id))
    }
  })

  it('starts copies without animation tracks while source keeps its track', () => {
    const start = createProject({
      parts: [boxPart('panel', { position: { x: 2, y: 0, z: 0 } })],
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [{ nodeId: 'panel', keys: [{ frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
        },
      ],
    })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radial({ count: 3 })])).ok).toBe(true)
    expect(session.document.clips.flatMap((c) => c.tracks.map((t) => t.nodeId))).toEqual(['panel'])
  })

  it('runs through asynchronous path', async () => {
    const { session, api } = setup(START())
    const result = await api.executeAsync(batch(0, [radial({ count: 3 })]))
    expect(result.ok).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toContain('ring-2')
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

describe('radial-array paint independence', () => {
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

    expect(api.execute(batch(2, [radial({ count: 3 })])).ok).toBe(true)

    const copy1Face = findPart(session.document, 'ring-1').mesh.faces[2] as MappedFace
    const copy2Face = findPart(session.document, 'ring-2').mesh.faces[2] as MappedFace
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

describe('radial-array expansion budgets (shared ledger)', () => {
  it('per-command face cap: passes at cap, fails over it untouched', () => {
    const atCap = setup(createProject({ parts: [boxPart('panel', { faceCount: 16 })] }))
    expect(atCap.api.execute(batch(0, [radial({ count: 256, includeSource: false })])).ok).toBe(true)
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
    const r = expectRejected(over.api, over.session, seededDoc, batch(1, [radial({ count: 256, includeSource: false })]))
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].count', field: 'count' }),
    )
    expect(over.session.revision).toBe(1)
    expect(over.session.canUndo).toBe(true)
    expect(over.session.undo()).toBe(true)
    expect(over.session.document.parts.map((p) => p.id)).toEqual(['panel'])
  }, 30_000)

  it('mixed radial + linear batch passes at generated-parts cap (shared ledger)', () => {
    const { session, api } = setup(START())
    const result = api.execute(
      batch(0, [
        radial({ count: 256, includeSource: false, idPrefix: 'a' }),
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

  it('ordinary add-part sums into batch budget: add + two max radials fails on second radial', () => {
    const { session, api } = setup(START())
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [
        { type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
        radial({ count: 256, includeSource: false, idPrefix: 'a' }),
        radial({ count: 256, includeSource: false, idPrefix: 'b' }),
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
    const r = expectRejected(api, session, session.document, batch(0, [radial({ count: 256, includeSource: false })]))
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].count', field: 'count' }),
    )
    expect(session.canUndo).toBe(false)
  }, 30_000)

  it('rejects over-cap count at validation', () => {
    const { session, api } = setup(START())
    const r = expectRejected(api, session, session.document, batch(0, [radial({ count: MAX_EXPANSION_STEPS_PER_COMMAND + 1 })]))
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count' }))
  })
})

describe('radial-array demo: 16 panels, partial arc, compact, journal, undo/redo', () => {
  it('16 panels full circle in one command; partial arc batch; both one-step undoable', () => {
    const start = createProject({ parts: [boxPart('panel', { position: { x: 5, y: 0, z: 0 } })] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [radial({ axis: 'y', sweepDegrees: 360, count: 16, idPrefix: 'panel-ring' })], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(session.document.parts).toHaveLength(16)
    expect(result.affected.partIds).toHaveLength(15)
    expect(result.compact?.added.partCount).toBe(15)
    expect(result.compact?.totals.partCount).toBe(16)
    expect(result.compact?.totals.faceCount).toBe(96)

    // No overlapping endpoint: all 16 positions pairwise distinct.
    const positions = session.document.parts.map((p) => p.position)
    for (let i = 0; i < positions.length; i += 1) {
      for (let j = i + 1; j < positions.length; j += 1) {
        expect(Math.hypot(positions[i].x - positions[j].x, positions[i].z - positions[j].z)).toBeGreaterThan(1e-6)
      }
    }

    const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as ChangesInspectionResult
    expect(delta.resyncRequired).toBe(false)
    expect(delta.totals.createdPartCount).toBe(15)
    expect(delta.totals.createdFaceCount).toBe(90)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(16)
    expect(session.undo()).toBe(true)

    // Partial arc demo in a fresh run from the same start.
    const arc = setup(start)
    expect(arc.api.execute(batch(0, [radial({ axis: 'y', sweepDegrees: 90, count: 5, idPrefix: 'arc' })])).ok).toBe(true)
    expect(arc.session.document.parts).toHaveLength(5)
    // Last copy at exactly 90deg about y: (5,0,0) -> (0,0,-5)
    expectVecClose(findPart(arc.session.document, 'arc-4').position, { x: 0, y: 0, z: -5 })
    expect(arc.session.undo()).toBe(true)
    expect(arc.session.document).toBe(start)
    expect(arc.session.redo()).toBe(true)
    expect(arc.session.document.parts).toHaveLength(5)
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

describe('radial-array export', () => {
  it('exports every generated copy to GLB', async () => {
    const { session, api } = setup(START())
    expect(api.execute(batch(0, [radial({ axis: 'y', sweepDegrees: 360, count: 4 })])).ok).toBe(true)
    const exported = await api.exportScene({ baseRevision: 1 })
    expect(exported.ok).toBe(true)
    if (!exported.ok || !('glb' in exported)) return
    const names = glbNodeNames(decodeBase64(exported.glb))
    expect(names).toContain('Panel')
    expect(names).toContain('Panel 1')
    expect(names).toContain('Panel 2')
    expect(names).toContain('Panel 3')
    expect(session.revision).toBe(1)
  })
})
