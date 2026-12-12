import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  createGroup,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { exportProjectGlb } from '../export/exportGlb'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  MAX_ANIMATE_ROTATION_KEYS,
  MAX_ANIMATE_ROTATION_TURNS,
  MAX_ROTATION_STEP_DEGREES,
} from './editBatchDeclarations'

// Minimal canvas/FileReader stubs so the THREE GLTF exporter can run in
// Node, following animatedExport.test.ts.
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
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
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
    callback(new Blob([new Uint8Array(bytes)], { type: mimeType }))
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const png = decodePng(new Uint8Array(await blob.arrayBuffer()))
    return { width: png.width, height: png.height, close: () => {} }
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const S = Math.SQRT1_2
const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const REST_POS: Vec3 = { x: 1, y: 2, z: 3 }
const REST_SCALE: Vec3 = { x: 2, y: 1, z: 0.5 }

function spinPart(
  over: { rotation?: Partial<Quaternion>; position?: Vec3; scale?: Vec3 } = {},
): PartRecord {
  return createPrimitivePart({
    id: 'part-spin',
    name: 'Spin',
    kind: 'box',
    transform: {
      position: over.position ?? REST_POS,
      rotation: { ...IDENTITY, ...over.rotation },
      scale: over.scale ?? REST_SCALE,
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

function spinDoc(over: {
  rotation?: Partial<Quaternion>
  position?: Vec3
  scale?: Vec3
  endFrame?: number
  tracks?: ProjectDocument['clips'][number]['tracks']
} = {}): ProjectDocument {
  return createProject({
    parts: [spinPart(over)],
    clips: [
      {
        id: 'clip-spin',
        name: 'Spin',
        endFrame: over.endFrame ?? 288,
        loop: true,
        tracks: over.tracks ?? [],
      },
    ],
  })
}

function setup(
  document: ProjectDocument,
  lockedPartIds: string[] = [],
): { session: EditorSession; api: LiveEditorApi } {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const spin = (over: Record<string, unknown> = {}) => ({
  type: 'animate-rotation',
  clipId: 'clip-spin',
  nodeId: 'part-spin',
  axis: 'y',
  turns: 1,
  startFrame: 0,
  endFrame: 288,
  ...over,
})

function trackOf(document: ProjectDocument, nodeId = 'part-spin') {
  for (const clip of document.clips) {
    const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)
    if (track !== undefined) return track
  }
  return undefined
}

function keyAt(document: ProjectDocument, frame: number, nodeId = 'part-spin') {
  const key = trackOf(document, nodeId)?.keys.find((candidate) => candidate.frame === frame)
  if (!key) throw new Error(`missing key at frame ${frame}`)
  return key
}

function expectQuat(actual: Quaternion, expected: Quaternion, digits = 9): void {
  expect(actual.x, 'x').toBeCloseTo(expected.x, digits)
  expect(actual.y, 'y').toBeCloseTo(expected.y, digits)
  expect(actual.z, 'z').toBeCloseTo(expected.z, digits)
  expect(actual.w, 'w').toBeCloseTo(expected.w, digits)
}

function absDot(a: Quaternion, b: Quaternion): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

function expectRestEverywhere(document: ProjectDocument): void {
  for (const key of trackOf(document)!.keys) {
    expect(key.position).toEqual(REST_POS)
    expect('scale' in key).toBe(false)
  }
  expect(document.parts[0].scale).toEqual(REST_SCALE)
  expect(document.parts[0].position).toEqual(REST_POS)
}

// --- GLB helpers (float32 accessors only, following animatedExport.test) ----

function parseGlb(buffer: ArrayBuffer): { json: Record<string, any>; bin: Uint8Array } {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const bytes = new Uint8Array(buffer, offset + 8, length)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(bytes).replace(/\0+$/u, ''))
    else if (type === 0x004e4942) bin = bytes
    offset += 8 + length
  }
  if (json === null || bin === null) throw new Error('GLB missing chunks')
  return { json, bin }
}

function readFloats(json: Record<string, any>, bin: Uint8Array, index: number): number[] {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const width = { SCALAR: 1, VEC3: 3, VEC4: 4 }[accessor.type as string]!
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const values: number[] = []
  for (let i = 0; i < accessor.count * width; i += 1) {
    values.push(view.getFloat32(start + i * 4, true))
  }
  return values
}

/** Rotation quaternion (sign-sensitive components) at an exact sampler time. */
function glbRotationAt(
  glb: { json: Record<string, any>; bin: Uint8Array },
  nodeName: string,
  timeSeconds: number,
): Quaternion {
  const animation = glb.json.animations[0]
  const channel = animation.channels.find(
    (candidate: Record<string, any>) =>
      candidate.target.path === 'rotation' &&
      glb.json.nodes[candidate.target.node].name === nodeName,
  )
  expect(channel, `rotation channel for "${nodeName}"`).toBeDefined()
  const sampler = animation.samplers[channel.sampler]
  const times = readFloats(glb.json, glb.bin, sampler.input)
  const index = times.findIndex((time) => Math.abs(time - timeSeconds) < 1e-6)
  expect(index, `sampler time ${timeSeconds}`).toBeGreaterThanOrEqual(0)
  const values = readFloats(glb.json, glb.bin, sampler.output)
  return { x: values[index * 4], y: values[index * 4 + 1], z: values[index * 4 + 2], w: values[index * 4 + 3] }
}

describe('animate-rotation sampling', () => {
  it('positive turn: 90-degree-capped samples with exact quarter/half quaternions', () => {
    expect(MAX_ROTATION_STEP_DEGREES).toBe(90)
    const { session, api } = setup(spinDoc())
    const result = api.execute(batch(0, [spin()]))
    expect(result.ok).toBe(true)

    const keys = trackOf(session.document)!.keys
    // ceil(360/90) = 4 steps -> frames 0,72,144,216,288 over the 288 range.
    expect(keys.map((key) => key.frame)).toEqual([0, 72, 144, 216, 288])
    expectQuat(keys[0].rotation, IDENTITY)
    expectQuat(keyAt(session.document, 72).rotation, { x: 0, y: S, z: 0, w: S })
    expectQuat(keyAt(session.document, 144).rotation, { x: 0, y: 1, z: 0, w: 0 })
    expectQuat(keyAt(session.document, 216).rotation, { x: 0, y: S, z: 0, w: -S })
    expectQuat(keyAt(session.document, 288).rotation, { x: 0, y: 0, z: 0, w: -1 })
    expectRestEverywhere(session.document)
  })

  it('negative turn: intermediate keys keep the signed (counterclockwise-about-Y) direction', () => {
    const { session, api } = setup(spinDoc())
    expect(api.execute(batch(0, [spin({ turns: -1 })])).ok).toBe(true)
    expect(trackOf(session.document)!.keys.map((key) => key.frame)).toEqual([0, 72, 144, 216, 288])
    // Quarter frame: -90 degrees about Y, not the +90 shortest-arc spelling.
    expectQuat(keyAt(session.document, 72).rotation, { x: 0, y: -S, z: 0, w: S })
    expectQuat(keyAt(session.document, 144).rotation, { x: 0, y: -1, z: 0, w: 0 })
    expectQuat(keyAt(session.document, 216).rotation, { x: 0, y: -S, z: 0, w: -S })
    expectRestEverywhere(session.document)
  })

  it('half turn: midpoint and endpoints pinned (0.5 turns over 0..100)', () => {
    const { session, api } = setup(spinDoc({ endFrame: 100 }))
    expect(api.execute(batch(0, [spin({ turns: 0.5, endFrame: 100 })])).ok).toBe(true)
    // ceil(180/90) = 2 steps -> frames 0,50,100 at 0,90,180 degrees.
    expect(trackOf(session.document)!.keys.map((key) => key.frame)).toEqual([0, 50, 100])
    expectQuat(keyAt(session.document, 0).rotation, IDENTITY)
    expectQuat(keyAt(session.document, 50).rotation, { x: 0, y: S, z: 0, w: S })
    expectQuat(keyAt(session.document, 100).rotation, { x: 0, y: 1, z: 0, w: 0 })
  })

  it('phaseDegrees offsets every sample including both endpoints', () => {
    const { session, api } = setup(spinDoc({ endFrame: 100 }))
    expect(
      api.execute(batch(0, [spin({ turns: 0.5, endFrame: 100, phaseDegrees: 90 })])).ok,
    ).toBe(true)
    expectQuat(keyAt(session.document, 0).rotation, { x: 0, y: S, z: 0, w: S })
    expectQuat(keyAt(session.document, 50).rotation, { x: 0, y: 1, z: 0, w: 0 })
    expectQuat(keyAt(session.document, 100).rotation, { x: 0, y: S, z: 0, w: -S })
  })

  it('axes x and z rotate about their own local axes', () => {
    const { session, api } = setup(spinDoc({ endFrame: 96 }))
    expect(api.execute(batch(0, [spin({ axis: 'x', endFrame: 96 })])).ok).toBe(true)
    expectQuat(keyAt(session.document, 24).rotation, { x: S, y: 0, z: 0, w: S })

    const other = setup(spinDoc({ endFrame: 96 }))
    expect(other.api.execute(batch(0, [spin({ axis: 'z', endFrame: 96 })])).ok).toBe(true)
    expectQuat(keyAt(other.session.document, 24).rotation, { x: 0, y: 0, z: S, w: S })
  })

  it('nonidentity rest: phase-0 start key is the rest rotation verbatim, premultiplied samples compose', () => {
    const restX90: Quaternion = { x: S, y: 0, z: 0, w: S }
    const { session, api } = setup(spinDoc({ rotation: restX90 }))
    expect(api.execute(batch(0, [spin()])).ok).toBe(true)
    // Start key == rest exactly; integer-turn end == rest as a rotation.
    expectQuat(keyAt(session.document, 0).rotation, restX90)
    expect(absDot(keyAt(session.document, 288).rotation, restX90)).toBeCloseTo(1, 9)
    // Mid: (0,1,0,0) * (S,0,0,S) = (0, S, -S, 0).
    expectQuat(keyAt(session.document, 144).rotation, { x: 0, y: S, z: -S, w: 0 })
    expectRestEverywhere(session.document)
  })

  it('negative turn against a nonidentity rest keeps the signed premultiply', () => {
    const restX90: Quaternion = { x: S, y: 0, z: 0, w: S }
    const { session, api } = setup(spinDoc({ rotation: restX90 }))
    expect(api.execute(batch(0, [spin({ turns: -1 })])).ok).toBe(true)
    // Quarter: (0,-S,0,S) * (S,0,0,S) = (0.5, -0.5, 0.5, 0.5).
    expectQuat(keyAt(session.document, 72).rotation, { x: 0.5, y: -0.5, z: 0.5, w: 0.5 })
  })

  it('rest pose is the working-document pose: an earlier transform-part in the batch counts', () => {
    const { session, api } = setup(spinDoc())
    const result = api.execute(
      batch(0, [
        {
          type: 'transform-part',
          partId: 'part-spin',
          position: { x: 9, y: 8, z: 7 },
          rotation: { x: S, y: 0, z: 0, w: S },
        },
        spin({ turns: 0.5, endFrame: 100 }),
      ]),
    )
    // Clip ends at 288 so endFrame 100 is in range; rest is the moved pose.
    expect(result.ok).toBe(true)
    expectQuat(keyAt(session.document, 0).rotation, { x: S, y: 0, z: 0, w: S })
    for (const key of trackOf(session.document)!.keys) {
      expect(key.position).toEqual({ x: 9, y: 8, z: 7 })
    }
  })

  it('works on a group node as on set-key', () => {
    const doc = createProject({
      groups: [createGroup({ id: 'group-spin', name: 'Rig' })],
      clips: [{ id: 'clip-spin', name: 'Spin', endFrame: 96, loop: true, tracks: [] }],
    })
    const { session, api } = setup(doc)
    expect(
      api.execute(batch(0, [spin({ nodeId: 'group-spin', endFrame: 96 })])).ok,
    ).toBe(true)
    expectQuat(keyAt(session.document, 24, 'group-spin').rotation, { x: 0, y: S, z: 0, w: S })
  })
})

describe('animate-rotation conflicts', () => {
  const seeded = () =>
    spinDoc({
      endFrame: 288,
      tracks: [
        {
          nodeId: 'part-spin',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 50, position: { x: 5, y: 0, z: 0 }, rotation: { x: 0, y: 1, z: 0, w: 0 } },
            { frame: 100, position: { x: 6, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 200, position: { x: 7, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        },
      ],
    })

  it('default (no onConflict) rejects overlapping keys atomically, count and first frame in the message', () => {
    const start = seeded()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [spin({ endFrame: 100 })]))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: 'animate-rotation-conflict',
        path: 'commands[0].startFrame',
        field: 'startFrame',
        message: expect.stringMatching(/3 existing keys.*first at frame 0/u),
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('default reject rolls back an earlier valid sibling command', () => {
    const start = seeded()
    const { session, api } = setup(start)
    const result = api.execute(
      batch(0, [
        { type: 'transform-part', partId: 'part-spin', position: { x: 42, y: 0, z: 0 } },
        spin({ endFrame: 100 }),
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(findPartPos(session.document)).toEqual(REST_POS)
  })

  it('overwrite replaces in-range keys only and preserves out-of-range keys and the track', () => {
    const { session, api } = setup(seeded())
    const result = api.execute(
      batch(0, [spin({ endFrame: 100, onConflict: 'overwrite' })]),
    )
    expect(result.ok).toBe(true)
    const keys = trackOf(session.document)!.keys
    // Generated frames 0,25,50,75,100 plus the untouched out-of-range 200.
    expect(keys.map((key) => key.frame)).toEqual([0, 25, 50, 75, 100, 200])
    expectQuat(keyAt(session.document, 50).rotation, { x: 0, y: 1, z: 0, w: 0 })
    expect(keyAt(session.document, 50).position).toEqual(REST_POS)
    expect(keyAt(session.document, 200)).toEqual({
      frame: 200,
      position: { x: 7, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    // Baked (in-range) keys carry the rest position and no scale.
    for (const key of keys.filter((candidate) => candidate.frame <= 100)) {
      expect(key.position).toEqual(REST_POS)
      expect('scale' in key).toBe(false)
    }
    expect(session.document.parts[0].scale).toEqual(REST_SCALE)
  })

  it('overwrite with no existing track simply creates one', () => {
    const { session, api } = setup(spinDoc({ endFrame: 96 }))
    expect(
      api.execute(batch(0, [spin({ endFrame: 96, onConflict: 'overwrite' })])).ok,
    ).toBe(true)
    expect(trackOf(session.document)?.keys).toHaveLength(5)
  })
})

function findPartPos(document: ProjectDocument): Vec3 {
  return document.parts.find((part) => part.id === 'part-spin')!.position
}

describe('animate-rotation loop closure', () => {
  it('integer turns close the loop as rotations (abs dot 1, sign may flip)', () => {
    const { session, api } = setup(spinDoc())
    expect(api.execute(batch(0, [spin()])).ok).toBe(true)
    const start = keyAt(session.document, 0).rotation
    const end = keyAt(session.document, 288).rotation
    expect(absDot(start, end)).toBeCloseTo(1, 9)
    // One odd turn flips the stored sign; two turns keep it.
    expect(end.w).toBeCloseTo(-1, 9)

    const two = setup(spinDoc())
    expect(two.api.execute(batch(0, [spin({ turns: 2 })])).ok).toBe(true)
    expect(absDot(keyAt(two.session.document, 0).rotation, keyAt(two.session.document, 288).rotation)).toBeCloseTo(1, 9)
    expect(keyAt(two.session.document, 288).rotation.w).toBeCloseTo(1, 9)
  })

  it('fractional turns end elsewhere (documented loop jump)', () => {
    const { session, api } = setup(spinDoc({ endFrame: 100 }))
    expect(api.execute(batch(0, [spin({ turns: 0.5, endFrame: 100 })])).ok).toBe(true)
    const start = keyAt(session.document, 0).rotation
    const end = keyAt(session.document, 100).rotation
    expect(absDot(start, end)).toBeLessThan(1e-6)
  })
})

describe('animate-rotation validation and planner rejections', () => {
  it('validator rejects bad axis, zero/non-finite turns, end<=start, bad onConflict and bad phase', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ axis: 'w' }, 'invalid-axis', 'axis'],
      [{ turns: 0 }, 'invalid-turns', 'turns'],
      [{ turns: Number.NaN }, 'invalid-turns', 'turns'],
      [{ turns: Number.POSITIVE_INFINITY }, 'invalid-turns', 'turns'],
      [{ turns: MAX_ANIMATE_ROTATION_TURNS + 1 }, 'invalid-turns', 'turns'],
      [{ startFrame: 10, endFrame: 10 }, 'invalid-animate-range', 'endFrame'],
      [{ startFrame: 10, endFrame: 9 }, 'invalid-animate-range', 'endFrame'],
      [{ startFrame: -1 }, 'invalid-frame', 'startFrame'],
      [{ endFrame: 1.5 }, 'invalid-frame', 'endFrame'],
      [{ onConflict: 'merge' }, 'invalid-rotation-conflict', 'onConflict'],
      [{ phaseDegrees: Number.NaN }, 'invalid-phase', 'phaseDegrees'],
      [{ bogus: 1 }, 'unknown-field', 'bogus'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batch(0, [spin({ endFrame: 288, ...over })]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}` }),
      )
    }
    // end<=start shape cases above need their own endFrame, so re-check cleanly:
    expect(
      validateEditBatch(batch(0, [spin({ startFrame: 10, endFrame: 10 })])),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-animate-range', path: 'commands[0].endFrame' }),
    )
    // Missing-required cases.
    for (const field of ['clipId', 'nodeId', 'axis', 'turns', 'startFrame', 'endFrame']) {
      const command = spin() as Record<string, unknown>
      delete command[field]
      expect(validateEditBatch(batch(0, [command]))).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    // A clean command validates.
    expect(validateEditBatch(batch(0, [spin({ phaseDegrees: 45, onConflict: 'overwrite' })]))).toEqual([])
  })

  it('planner rejects unknown clip and unknown node like set-key', () => {
    const { api } = setup(spinDoc())
    const badClip = api.execute(batch(0, [spin({ clipId: 'clip-missing' })]))
    expect(badClip.ok).toBe(false)
    if (!badClip.ok) {
      expect(badClip.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-clip', path: 'commands[0].clipId', field: 'clipId' }),
      )
    }
    const badNode = api.execute(batch(0, [spin({ nodeId: 'node-missing' })]))
    expect(badNode.ok).toBe(false)
    if (!badNode.ok) {
      expect(badNode.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-node', path: 'commands[0].nodeId', field: 'nodeId' }),
      )
    }
  })

  it('planner rejects endFrame beyond the clip end (incl. an earlier update-clip shrink)', () => {
    const { session, api } = setup(spinDoc({ endFrame: 24 }))
    const result = api.execute(batch(0, [spin({ endFrame: 25 })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'frame-out-of-range', path: 'commands[0].endFrame', field: 'endFrame' }),
      )
    }
    expect(session.revision).toBe(0)

    // Sequential semantics: shrink the clip first, then the same range is out.
    const other = setup(spinDoc({ endFrame: 288 }))
    const shrunk = other.api.execute(
      batch(0, [
        { type: 'update-clip', clipId: 'clip-spin', endFrame: 96 },
        spin({ endFrame: 288 }),
      ]),
    )
    expect(shrunk.ok).toBe(false)
    expect(other.session.revision).toBe(0)
  })

  it('rejects a range too short to sample at the 90-degree cap', () => {
    // 1 turn needs 4 steps but 0..3 offers only 3 intervals.
    const { session, api } = setup(spinDoc({ endFrame: 24 }))
    const result = api.execute(batch(0, [spin({ startFrame: 0, endFrame: 3 })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'animate-rotation-range-too-short',
          path: 'commands[0].endFrame',
          field: 'endFrame',
          message: expect.stringMatching(/4 steps/u),
        }),
      )
    }
    expect(session.revision).toBe(0)
    // Exactly enough frames (0..4 for 4 steps) succeeds.
    expect(api.execute(batch(0, [spin({ startFrame: 0, endFrame: 4 })])).ok).toBe(true)
    expect(trackOf(session.document)!.keys.map((key) => key.frame)).toEqual([0, 1, 2, 3, 4])
  })

  it('enforces the key-count cap', () => {
    expect(MAX_ANIMATE_ROTATION_KEYS).toBe(2048)
    expect(MAX_ANIMATE_ROTATION_TURNS).toBe(512)
    // 512 turns -> 2048 steps -> 2049 keys > cap, over a long enough range.
    const { session, api } = setup(spinDoc({ endFrame: 4096 }))
    const result = api.execute(batch(0, [spin({ turns: 512, endFrame: 4096 })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'animate-rotation-key-cap',
          path: 'commands[0].turns',
          field: 'turns',
          message: expect.stringMatching(/2049/u),
        }),
      )
    }
    expect(session.revision).toBe(0)
  })

  it('locked nodes follow set-key exactly: animation authoring bypasses the part lock', () => {
    const { session, api } = setup(spinDoc({ endFrame: 96 }), ['part-spin'])
    // set-key on the locked part succeeds today (no lock gate in its applier).
    const viaSetKey = api.execute(
      batch(0, [
        {
          type: 'set-key',
          clipId: 'clip-spin',
          nodeId: 'part-spin',
          frame: 0,
          position: REST_POS,
          rotation: IDENTITY,
        },
      ]),
    )
    expect(viaSetKey.ok).toBe(true)
    // animate-rotation mirrors that: same bypass, no part-locked issue.
    const viaAnimate = api.execute(
      batch(1, [spin({ endFrame: 96, startFrame: 4, onConflict: 'overwrite' })]),
    )
    expect(viaAnimate.ok).toBe(true)
    expect(trackOf(session.document)!.keys.length).toBeGreaterThan(1)
  })
})

describe('animate-rotation ordinary keys, undo, async, journal', () => {
  it('produced keys are ordinary set-key-shaped keys readable via the keys query', () => {
    const { session, api } = setup(spinDoc({ endFrame: 96 }))
    expect(api.execute(batch(0, [spin({ endFrame: 96 })])).ok).toBe(true)
    for (const key of trackOf(session.document)!.keys) {
      expect(Object.keys(key).sort()).toEqual(['frame', 'position', 'rotation'])
    }
    const result = api.inspectDetails({ kind: 'keys', clipId: 'clip-spin' }) as unknown as {
      items: Array<{ frame: number; nodeId: string; position: Vec3; rotation: Quaternion }>
    }
    expect(result.items.map((row) => row.frame)).toEqual([0, 24, 48, 72, 96])
    expect(result.items.map((row) => row.nodeId)).toEqual([
      'part-spin', 'part-spin', 'part-spin', 'part-spin', 'part-spin',
    ])
    expectQuat(result.items[1].rotation, { x: 0, y: S, z: 0, w: S })
  })

  it('one undo step removes the whole bake; redo restores it', () => {
    const { session, api } = setup(spinDoc({ endFrame: 96 }))
    expect(api.execute(batch(0, [spin({ endFrame: 96 })])).ok).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(trackOf(session.document)).toBeUndefined()
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(trackOf(session.document)?.keys).toHaveLength(5)
  })

  it('executeAsync parity with execute', async () => {
    const sync = setup(spinDoc({ endFrame: 96 }))
    const asyncSide = setup(spinDoc({ endFrame: 96 }))
    const command = spin({ endFrame: 96 })
    const rs = sync.api.execute(batch(0, [command]))
    const ra = await asyncSide.api.executeAsync(batch(0, [command]))
    expect(ra).toEqual(rs)
    expect(asyncSide.session.document).toEqual(sync.session.document)
  })

  it('changes journal reports keyChanges for the baked node', () => {
    const { api } = setup(spinDoc({ endFrame: 96 }))
    expect(api.execute(batch(0, [spin({ endFrame: 96 })])).ok).toBe(true)
    const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as unknown as {
      keyChanges: Array<{ clipId: string; nodeId: string; frames: number[] }>
      modifiedClipIds: string[]
    }
    expect(delta.modifiedClipIds).toEqual(['clip-spin'])
    expect(delta.keyChanges).toEqual([
      { clipId: 'clip-spin', nodeId: 'part-spin', frames: [0, 24, 48, 72, 96] },
    ])
  })

  it('exported GLB sampler carries the baked mid/quaternion values', async () => {
    const { session, api } = setup(spinDoc())
    expect(api.execute(batch(0, [spin()])).ok).toBe(true)
    const glb = parseGlb(await exportProjectGlb(session.document))
    // Frame 72 = 3s: +90 about Y. Frame 144 = 6s: 180 about Y.
    expectQuat(glbRotationAt(glb, 'Spin', 3), { x: 0, y: S, z: 0, w: S }, 5)
    expectQuat(glbRotationAt(glb, 'Spin', 6), { x: 0, y: 1, z: 0, w: 0 }, 5)
    expect(absDot(glbRotationAt(glb, 'Spin', 0), glbRotationAt(glb, 'Spin', 12))).toBeCloseTo(1, 4)
  })
})

describe('animate-rotation demo: three counter-rotating arcs over 288 frames', () => {
  const arc = (name: string) => ({
    type: 'create-arc',
    position: { x: 0, y: 0, z: 0 },
    name,
    radius: 2,
    tubeRadius: 0.5,
    spanDegrees: 270,
    arcSegments: 6,
    tubeSegments: 8,
  })

  function demoSetup() {
    const session = new EditorSession(createProject())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const created = api.execute(
      batch(0, [
        arc('Arc A'),
        arc('Arc B'),
        arc('Arc C'),
        { type: 'create-clip', clipId: 'clip-demo', name: 'Counter-rotate', endFrame: 288, loop: true },
      ]),
    )
    expect(created.ok).toBe(true)
    const spun = api.execute(
      batch(1, [
        { type: 'animate-rotation', clipId: 'clip-demo', nodeId: 'part-arc-r0-0', axis: 'y', turns: 1, startFrame: 0, endFrame: 288 },
        { type: 'animate-rotation', clipId: 'clip-demo', nodeId: 'part-arc-r0-1', axis: 'y', turns: -1, startFrame: 0, endFrame: 288 },
        { type: 'animate-rotation', clipId: 'clip-demo', nodeId: 'part-arc-r0-2', axis: 'y', turns: 2, startFrame: 0, endFrame: 288 },
      ]),
    )
    expect(spun.ok).toBe(true)
    return { session, api }
  }

  it('mid orientations and endpoint closure in the editor', () => {
    const { session } = demoSetup()
    const doc = session.document
    const midA = keyAt(doc, 144, 'part-arc-r0-0').rotation
    const midB = keyAt(doc, 144, 'part-arc-r0-1').rotation
    const midC = keyAt(doc, 144, 'part-arc-r0-2').rotation
    // A (+1) and B (-1) are both flipped 180 at the midpoint; C (+2) is back home.
    expectQuat(midA, { x: 0, y: 1, z: 0, w: 0 })
    expectQuat(midB, { x: 0, y: -1, z: 0, w: 0 })
    expect(absDot(midC, IDENTITY)).toBeCloseTo(1, 9)
    // Quarter frame separates the signs: A +90, B -90, C 180.
    expectQuat(keyAt(doc, 72, 'part-arc-r0-0').rotation, { x: 0, y: S, z: 0, w: S })
    expectQuat(keyAt(doc, 72, 'part-arc-r0-1').rotation, { x: 0, y: -S, z: 0, w: S })
    expectQuat(keyAt(doc, 72, 'part-arc-r0-2').rotation, { x: 0, y: 1, z: 0, w: 0 })
    // Endpoint closure for all three.
    for (const nodeId of ['part-arc-r0-0', 'part-arc-r0-1', 'part-arc-r0-2']) {
      expect(absDot(keyAt(doc, 0, nodeId).rotation, keyAt(doc, 288, nodeId).rotation)).toBeCloseTo(1, 9)
    }
    // Key counts follow the 90-degree cap: 4/4/8 steps + endpoints.
    expect(trackOf(doc, 'part-arc-r0-0')!.keys).toHaveLength(5)
    expect(trackOf(doc, 'part-arc-r0-1')!.keys).toHaveLength(5)
    expect(trackOf(doc, 'part-arc-r0-2')!.keys).toHaveLength(9)
  })

  it('same orientations in the exported GLB playback samplers', async () => {
    const { session } = demoSetup()
    const glb = parseGlb(await exportProjectGlb(session.document))
    // t=3s is frame 72; t=1.5s is frame 36 (C's first 90-degree step).
    expectQuat(glbRotationAt(glb, 'Arc A', 3), { x: 0, y: S, z: 0, w: S }, 5)
    expectQuat(glbRotationAt(glb, 'Arc B', 3), { x: 0, y: -S, z: 0, w: S }, 5)
    expectQuat(glbRotationAt(glb, 'Arc C', 1.5), { x: 0, y: S, z: 0, w: S }, 5)
    expectQuat(glbRotationAt(glb, 'Arc C', 3), { x: 0, y: 1, z: 0, w: 0 }, 5)
    expectQuat(glbRotationAt(glb, 'Arc A', 6), { x: 0, y: 1, z: 0, w: 0 }, 5)
    expect(absDot(glbRotationAt(glb, 'Arc B', 0), glbRotationAt(glb, 'Arc B', 12))).toBeCloseTo(1, 4)
  })
})
