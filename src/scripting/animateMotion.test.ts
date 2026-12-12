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
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { validateProjectDocument } from '../editor/document'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  MAX_ANIMATE_KEYS_PER_COMMAND,
  MAX_ANIMATE_TARGET_NODES,
  SAMPLES_PER_CYCLE,
} from './editBatchDeclarations'

// Minimal canvas/FileReader stubs so the THREE GLTF exporter can run in
// Node, following animateRotation.test.ts.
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
const X90: Quaternion = { x: S, y: 0, z: 0, w: S }

function motionPart(
  id: string,
  over: { position?: Vec3; rotation?: Quaternion; scale?: Vec3; parentGroupId?: string | null } = {},
): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    parentGroupId: over.parentGroupId ?? null,
    transform: {
      position: over.position ?? { x: 2, y: 0, z: 0 },
      rotation: over.rotation ?? IDENTITY,
      scale: over.scale ?? { x: 2, y: 1, z: 0.5 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

function motionDoc(over: {
  parts?: PartRecord[]
  groups?: ProjectDocument['groups']
  endFrame?: number
  tracks?: ProjectDocument['clips'][number]['tracks']
} = {}): ProjectDocument {
  return createProject({
    parts: over.parts ?? [motionPart('part-a'), motionPart('part-b'), motionPart('part-c')],
    groups: over.groups ?? [],
    clips: [
      {
        id: 'clip-motion',
        name: 'Motion',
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

const orbit = (over: Record<string, unknown> = {}) => ({
  type: 'animate-orbit',
  clipId: 'clip-motion',
  nodeIds: ['part-a'],
  axis: 'y',
  pivot: { x: 0, y: 0, z: 0 },
  cycles: 1,
  startFrame: 0,
  endFrame: 96,
  ...over,
})

const oscillate = (over: Record<string, unknown> = {}) => ({
  type: 'animate-oscillate',
  clipId: 'clip-motion',
  nodeIds: ['part-a'],
  direction: { x: 0, y: 1, z: 0 },
  amplitude: 2,
  cycles: 1,
  startFrame: 0,
  endFrame: 96,
  ...over,
})

const pulse = (over: Record<string, unknown> = {}) => ({
  type: 'animate-pulse',
  clipId: 'clip-motion',
  nodeIds: ['part-a'],
  amplitude: 0.5,
  cycles: 1,
  startFrame: 0,
  endFrame: 96,
  ...over,
})

function trackOf(document: ProjectDocument, nodeId: string) {
  for (const clip of document.clips) {
    const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)
    if (track !== undefined) return track
  }
  return undefined
}

function keyAt(document: ProjectDocument, frame: number, nodeId = 'part-a') {
  const key = trackOf(document, nodeId)?.keys.find((candidate) => candidate.frame === frame)
  if (!key) throw new Error(`missing key at frame ${frame} for ${nodeId}`)
  return key
}

function expectVec(actual: Vec3, expected: Vec3, digits = 9): void {
  expect(actual.x, 'x').toBeCloseTo(expected.x, digits)
  expect(actual.y, 'y').toBeCloseTo(expected.y, digits)
  expect(actual.z, 'z').toBeCloseTo(expected.z, digits)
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

function glbChannelAt(
  glb: { json: Record<string, any>; bin: Uint8Array },
  nodeName: string,
  path: string,
  timeSeconds: number,
): number[] {
  const animation = glb.json.animations[0]
  const channel = animation.channels.find(
    (candidate: Record<string, any>) =>
      candidate.target.path === path &&
      glb.json.nodes[candidate.target.node].name === nodeName,
  )
  expect(channel, `${path} channel for "${nodeName}"`).toBeDefined()
  const sampler = animation.samplers[channel.sampler]
  const times = readFloats(glb.json, glb.bin, sampler.input)
  const index = times.findIndex((time) => Math.abs(time - timeSeconds) < 1e-6)
  expect(index, `sampler time ${timeSeconds}`).toBeGreaterThanOrEqual(0)
  const values = readFloats(glb.json, glb.bin, sampler.output)
  const width = path === 'rotation' ? 4 : 3
  return values.slice(index * width, (index + 1) * width)
}

describe('animate-orbit phase, alignment and direction', () => {
  it('stagger 0/0.25/0.5 puts start angles at 0/90/180 on the circle', () => {
    const { session, api } = setup(motionDoc())
    const result = api.execute(
      batch(0, [orbit({ nodeIds: ['part-a', 'part-b', 'part-c'], staggerCycles: 0.25 })]),
    )
    expect(result.ok).toBe(true)
    // Rest (2,0,0) about Y at the origin: 0deg -> (2,0,0), 90deg -> (0,0,-2),
    // 180deg -> (-2,0,0). alignRotation defaults true (axisQuat * restRot).
    expectVec(keyAt(session.document, 0, 'part-a').position, { x: 2, y: 0, z: 0 })
    expectQuat(keyAt(session.document, 0, 'part-a').rotation, IDENTITY)
    expectVec(keyAt(session.document, 0, 'part-b').position, { x: 0, y: 0, z: -2 })
    expectQuat(keyAt(session.document, 0, 'part-b').rotation, { x: 0, y: S, z: 0, w: S })
    expectVec(keyAt(session.document, 0, 'part-c').position, { x: -2, y: 0, z: 0 })
    expectQuat(keyAt(session.document, 0, 'part-c').rotation, { x: 0, y: 1, z: 0, w: 0 })
    // Midframe (p=0.5): a at 180, b at 270, c at 360 (home).
    expectVec(keyAt(session.document, 48, 'part-a').position, { x: -2, y: 0, z: 0 })
    expectVec(keyAt(session.document, 48, 'part-b').position, { x: 0, y: 0, z: 2 })
    expectVec(keyAt(session.document, 48, 'part-c').position, { x: 2, y: 0, z: 0 })
    // Orbit keys carry no scale (rest scale inherited).
    for (const nodeId of ['part-a', 'part-b', 'part-c']) {
      for (const key of trackOf(session.document, nodeId)!.keys) {
        expect('scale' in key).toBe(false)
      }
    }
  })

  it('alignRotation false keeps the rest rotation while the position orbits', () => {
    const doc = motionDoc({
      parts: [motionPart('part-a', { rotation: X90 })],
    })
    const { session, api } = setup(doc)
    expect(api.execute(batch(0, [orbit({ alignRotation: false })])).ok).toBe(true)
    for (const key of trackOf(session.document, 'part-a')!.keys) {
      expectQuat(key.rotation, X90)
    }
    expectVec(keyAt(session.document, 24).position, { x: 0, y: 0, z: -2 })
  })

  it('negative cycles orbit the opposite way', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [orbit({ cycles: -1 })])).ok).toBe(true)
    // p=0.25 -> -90deg about Y: (2,0,0) -> (0,0,2).
    expectVec(keyAt(session.document, 24).position, { x: 0, y: 0, z: 2 })
    expectQuat(keyAt(session.document, 24).rotation, { x: 0, y: -S, z: 0, w: S })
  })

  it('phaseCycles rotates every target by the same offset', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [orbit({ phaseCycles: 0.5 })])).ok).toBe(true)
    expectVec(keyAt(session.document, 0).position, { x: -2, y: 0, z: 0 })
  })
})

describe('animate-oscillate motion', () => {
  it('stagger phases sine offsets 0/+amp/0 at the start frame', () => {
    const doc = motionDoc({
      parts: [
        motionPart('part-a', { position: { x: 1, y: 1, z: 1 }, rotation: X90 }),
        motionPart('part-b', { position: { x: 1, y: 1, z: 1 } }),
        motionPart('part-c', { position: { x: 1, y: 1, z: 1 } }),
      ],
    })
    const { session, api } = setup(doc)
    const result = api.execute(
      batch(0, [
        oscillate({ nodeIds: ['part-a', 'part-b', 'part-c'], staggerCycles: 0.25 }),
      ]),
    )
    expect(result.ok).toBe(true)
    // sin(2*pi*phase): 0, +1, ~0 times amplitude 2 along +Y.
    expectVec(keyAt(session.document, 0, 'part-a').position, { x: 1, y: 1, z: 1 })
    expectVec(keyAt(session.document, 0, 'part-b').position, { x: 1, y: 3, z: 1 })
    expectVec(keyAt(session.document, 0, 'part-c').position, { x: 1, y: 1, z: 1 })
    // Quarter frame: a reaches its peak; rotation stays the rest rotation.
    expectVec(keyAt(session.document, 24, 'part-a').position, { x: 1, y: 3, z: 1 })
    expectQuat(keyAt(session.document, 24, 'part-a').rotation, X90)
    for (const key of trackOf(session.document, 'part-a')!.keys) {
      expect('scale' in key).toBe(false)
    }
  })

  it('direction is normalized: (2,0,0) behaves exactly like (1,0,0)', () => {
    const run = (direction: Vec3) => {
      const doc = motionDoc({
        parts: [motionPart('part-a', { position: { x: 0, y: 0, z: 0 } })],
      })
      const { session, api } = setup(doc)
      expect(api.execute(batch(0, [oscillate({ direction, amplitude: 3 })])).ok).toBe(true)
      return trackOf(session.document, 'part-a')!.keys.map((key) => ({ ...key.position }))
    }
    expect(run({ x: 2, y: 0, z: 0 })).toEqual(run({ x: 1, y: 0, z: 0 }))
    // Frame 24 (4th step of 16, p=0.25) is the sine peak: x = 0 + 3.
    expect(run({ x: 1, y: 0, z: 0 })[4]).toEqual({ x: 3, y: 0, z: 0 })
  })

  it('zero amplitude bakes rest poses everywhere', () => {
    const doc = motionDoc({
      parts: [motionPart('part-a', { position: { x: 1, y: 2, z: 3 }, rotation: X90 })],
    })
    const { session, api } = setup(doc)
    expect(api.execute(batch(0, [oscillate({ amplitude: 0 })])).ok).toBe(true)
    for (const key of trackOf(session.document, 'part-a')!.keys) {
      expectVec(key.position, { x: 1, y: 2, z: 3 })
      expectQuat(key.rotation, X90)
    }
  })
})

describe('animate-pulse scale motion', () => {
  it('peak/trough scale equals rest*(1+/-amplitude) exactly', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse()])).ok).toBe(true)
    // steps = 16 over 96 frames -> keys every 6 frames; p=0.25 peak, p=0.75 trough.
    expectVec(keyAt(session.document, 24).scale!, { x: 3, y: 1.5, z: 0.75 })
    expectVec(keyAt(session.document, 72).scale!, { x: 1, y: 0.5, z: 0.25 })
    expectVec(keyAt(session.document, 0).scale!, { x: 2, y: 1, z: 0.5 })
    // Position and rotation stay at rest verbatim.
    for (const key of trackOf(session.document, 'part-a')!.keys) {
      expectVec(key.position, { x: 2, y: 0, z: 0 })
      expectQuat(key.rotation, IDENTITY)
    }
  })

  it('amplitude 0.9 keeps the minimum factor at 0.1 of rest (strictly positive)', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse({ amplitude: 0.9 })])).ok).toBe(true)
    const trough = keyAt(session.document, 72).scale!
    expectVec(trough, { x: 0.2, y: 0.1, z: 0.05 })
    expect(trough.x).toBeGreaterThan(0)
    expectVec(keyAt(session.document, 24).scale!, { x: 3.8, y: 1.9, z: 0.95 })
  })

  it('zero amplitude writes the rest scale on every key', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse({ amplitude: 0 })])).ok).toBe(true)
    for (const key of trackOf(session.document, 'part-a')!.keys) {
      expect(key.scale).toEqual({ x: 2, y: 1, z: 0.5 })
    }
  })

  it('amplitude >= 1 is rejected at shape validation', () => {
    for (const amplitude of [1, 1.5, -0.1]) {
      const issues = validateEditBatch(batch(0, [pulse({ amplitude })]))
      expect(issues.map((issue) => issue.code)).toContain('invalid-pulse-amplitude')
    }
  })

  it('document sampler interpolates pulse scale and resolves absent-scale keys to rest', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse()])).ok).toBe(true)
    const clip = session.document.clips[0]
    const resolved = resolveClipTracks(session.document, clip)
    expectVec(sampleClipPose(resolved, 24).get('part-a')!.scale!, { x: 3, y: 1.5, z: 0.75 })
    expectVec(sampleClipPose(resolved, 72).get('part-a')!.scale!, { x: 1, y: 0.5, z: 0.25 })

    // Mixing rule pin: a track mixing scale-bearing and bare keys resolves the
    // bare keys to the node rest scale, so scale interpolates linearly
    // between the explicit value and rest.
    const mixed = motionDoc({
      parts: [motionPart('part-a', { scale: { x: 1, y: 1, z: 1 } })],
      tracks: [
        {
          nodeId: 'part-a',
          keys: [
            { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: IDENTITY, scale: { x: 2, y: 2, z: 2 } },
            { frame: 48, position: { x: 2, y: 0, z: 0 }, rotation: IDENTITY },
          ],
        },
      ],
    })
    const mixedResolved = resolveClipTracks(mixed, mixed.clips[0])
    expectVec(sampleClipPose(mixedResolved, 48).get('part-a')!.scale!, { x: 1, y: 1, z: 1 })
    expectVec(sampleClipPose(mixedResolved, 24).get('part-a')!.scale!, { x: 1.5, y: 1.5, z: 1.5 })
  })
})

describe('frame rounding and caps', () => {
  it('SAMPLES_PER_CYCLE=16 with steps=3 over range 10 gives frames [5,8,12,15]', () => {
    expect(SAMPLES_PER_CYCLE).toBe(16)
    const { session, api } = setup(motionDoc())
    // cycles 3/16 -> steps = ceil(16 * 3/16) = 3; frames = 5 + round(k*10/3).
    expect(
      api.execute(
        batch(0, [oscillate({ cycles: 0.1875, startFrame: 5, endFrame: 15 })]),
      ).ok,
    ).toBe(true)
    expect(trackOf(session.document, 'part-a')!.keys.map((key) => key.frame)).toEqual([
      5, 8, 12, 15,
    ])
  })

  it('range shorter than the required steps rejects with the range code', () => {
    const { session, api } = setup(motionDoc())
    const result = api.execute(batch(0, [oscillate({ cycles: 1, startFrame: 0, endFrame: 10 })]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('animate-oscillate-range-too-short')
    expect(session.revision).toBe(0)
    expect(trackOf(session.document, 'part-a')).toBeUndefined()
  })

  it('total keys across targets beyond the per-command cap reject atomically', () => {
    expect(MAX_ANIMATE_KEYS_PER_COMMAND).toBe(8192)
    const parts = Array.from({ length: 17 }, (_, index) => motionPart(`part-${index}`))
    const doc = motionDoc({ parts, endFrame: 10000 })
    const { session, api } = setup(doc)
    // cycles 32 -> 512 steps -> 513 keys per target; 17 * 513 = 8721 > 8192.
    const result = api.execute(
      batch(0, [
        oscillate({
          nodeIds: parts.map((part) => part.id),
          cycles: 32,
          startFrame: 0,
          endFrame: 10000,
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('animate-total-key-cap')
    expect(session.revision).toBe(0)
    expect(session.document.clips[0].tracks).toHaveLength(0)
  })

  it('nodeIds bounds are validator-level (empty and >64 reject)', () => {
    expect(MAX_ANIMATE_TARGET_NODES).toBe(64)
    const empty = validateEditBatch(batch(0, [oscillate({ nodeIds: [] })]))
    expect(empty.map((issue) => issue.code)).toContain('invalid-node-ids')
    const many = Array.from({ length: 65 }, (_, index) => `part-${index}`)
    const tooMany = validateEditBatch(batch(0, [oscillate({ nodeIds: many })]))
    expect(tooMany.map((issue) => issue.code)).toContain('invalid-node-ids')
    const dup = validateEditBatch(batch(0, [oscillate({ nodeIds: ['part-a', 'part-a'] })]))
    expect(dup.map((issue) => issue.code)).toContain('invalid-node-ids')
  })

  it('shape validation rejects zero cycles, zero direction and negative amplitude', () => {
    expect(validateEditBatch(batch(0, [oscillate({ cycles: 0 })])).map((i) => i.code)).toContain(
      'invalid-cycles',
    )
    expect(
      validateEditBatch(batch(0, [oscillate({ direction: { x: 0, y: 0, z: 0 } })])).map(
        (i) => i.code,
      ),
    ).toContain('invalid-direction')
    expect(
      validateEditBatch(batch(0, [oscillate({ amplitude: -1 })])).map((i) => i.code),
    ).toContain('invalid-amplitude')
    expect(validateEditBatch(batch(0, [orbit({ cycles: 0 })])).map((i) => i.code)).toContain(
      'invalid-cycles',
    )
  })
})

describe('loop closure', () => {
  it('integer cycles close the loop for any phase (all three commands)', () => {
    const { session, api } = setup(motionDoc())
    const result = api.execute(
      batch(0, [
        orbit({ nodeIds: ['part-a'], phaseCycles: 0.25 }),
        oscillate({ nodeIds: ['part-b'], cycles: 2, phaseCycles: 0.3 }),
        pulse({ nodeIds: ['part-c'], cycles: 3, phaseCycles: 0.7 }),
      ]),
    )
    expect(result.ok).toBe(true)
    const doc = session.document
    // Orbit: position and rotation (up to sign) match at both ends.
    expectVec(keyAt(doc, 96, 'part-a').position, keyAt(doc, 0, 'part-a').position)
    expect(absDot(keyAt(doc, 96, 'part-a').rotation, keyAt(doc, 0, 'part-a').rotation)).toBeCloseTo(1, 9)
    // Oscillate: sin is periodic in the phase.
    expectVec(keyAt(doc, 96, 'part-b').position, keyAt(doc, 0, 'part-b').position)
    // Pulse: scale matches at both ends.
    expectVec(keyAt(doc, 96, 'part-c').scale!, keyAt(doc, 0, 'part-c').scale!)
  })

  it('fractional cycles end away from the start pose', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [oscillate({ cycles: 0.25 })])).ok).toBe(true)
    // End offset = amp * sin(2*pi*0.25) = +2 along Y; start offset is 0.
    expectVec(keyAt(session.document, 96).position, { x: 2, y: 2, z: 0 })
    expectVec(keyAt(session.document, 0).position, { x: 2, y: 0, z: 0 })
  })
})

describe('conflicts, repeated edits and rollback', () => {
  it('re-baking the same range rejects by default; overwrite replaces it', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [orbit()])).ok).toBe(true)
    const revision = session.revision
    const rejected = api.execute(batch(revision, [orbit({ cycles: 2 })]))
    expect(rejected.ok).toBe(false)
    expect(JSON.stringify(rejected)).toContain('animate-orbit-conflict')
    expect(session.revision).toBe(revision)
    expect(session.document.clips[0].tracks).toHaveLength(1)

    const overwritten = api.execute(
      batch(revision, [orbit({ cycles: 2, onConflict: 'overwrite' })]),
    )
    expect(overwritten.ok).toBe(true)
    // cycles=2 -> 8 steps over 96 frames -> 9 keys.
    expect(trackOf(session.document, 'part-a')!.keys).toHaveLength(9)
  })

  it('a disjoint range merges into one sorted track', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [oscillate({ startFrame: 0, endFrame: 48 })])).ok).toBe(true)
    expect(api.execute(batch(1, [oscillate({ startFrame: 96, endFrame: 144 })])).ok).toBe(true)
    const frames = trackOf(session.document, 'part-a')!.keys.map((key) => key.frame)
    expect(frames).toEqual([...frames].sort((a, b) => a - b))
    expect(frames[0]).toBe(0)
    expect(frames[frames.length - 1]).toBe(144)
    // 17 keys per bake (16 steps + endpoints), no overlap.
    expect(frames).toHaveLength(34)
  })

  it('an unknown target rolls back every other target', () => {
    const { session, api } = setup(motionDoc())
    const result = api.execute(batch(0, [oscillate({ nodeIds: ['part-a', 'part-missing'] })]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('unknown-node')
    expect(session.revision).toBe(0)
    expect(trackOf(session.document, 'part-a')).toBeUndefined()
  })

  it('a conflict on the second target leaves the first untouched', () => {
    const { session, api } = setup(motionDoc())
    expect(
      api.execute(
        batch(0, [
          {
            type: 'set-key',
            clipId: 'clip-motion',
            nodeId: 'part-b',
            frame: 10,
            position: { x: 2, y: 0, z: 0 },
            rotation: IDENTITY,
          },
        ]),
      ).ok,
    ).toBe(true)
    const revision = session.revision
    const result = api.execute(batch(revision, [orbit({ nodeIds: ['part-a', 'part-b'] })]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('animate-orbit-conflict')
    expect(session.revision).toBe(revision)
    expect(trackOf(session.document, 'part-a')).toBeUndefined()
    expect(trackOf(session.document, 'part-b')!.keys.map((key) => key.frame)).toEqual([10])
  })

  it('locked targets bake anyway, mirroring set-key', () => {
    const { session, api } = setup(motionDoc(), ['part-a'])
    expect(api.execute(batch(0, [oscillate()])).ok).toBe(true)
    expect(trackOf(session.document, 'part-a')!.keys.length).toBeGreaterThan(1)
  })
})

describe('nested targets', () => {
  it('group and child part each get a track from their own rest poses', () => {
    const group = createGroup({
      id: 'group-g',
      name: 'group-g',
      transform: {
        position: { x: 0, y: 1, z: 0 },
        rotation: IDENTITY,
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const child = motionPart('part-child', {
      position: { x: 2, y: 0, z: 0 },
      parentGroupId: 'group-g',
    })
    const doc = motionDoc({ parts: [child], groups: [group] })
    const { session, api } = setup(doc)
    expect(
      api.execute(
        batch(0, [
          oscillate({
            nodeIds: ['group-g', 'part-child'],
            direction: { x: 1, y: 0, z: 0 },
            amplitude: 1,
          }),
        ]),
      ).ok,
    ).toBe(true)
    // Peak at p=0.25: group rest (0,1,0)->(1,1,0); child local (2,0,0)->(3,0,0).
    expectVec(keyAt(session.document, 24, 'group-g').position, { x: 1, y: 1, z: 0 })
    expectVec(keyAt(session.document, 24, 'part-child').position, { x: 3, y: 0, z: 0 })
  })
})

describe('ordinary keys, undo, async, journal', () => {
  it('multi-target bake is one undo step and journals keyChanges per node', async () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [oscillate({ nodeIds: ['part-a', 'part-b'] })])).ok).toBe(true)
    const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as unknown as {
      keyChanges: Array<{ clipId: string; nodeId: string; frames: number[] }>
      modifiedClipIds: string[]
    }
    expect(delta.modifiedClipIds).toContain('clip-motion')
    expect(delta.keyChanges.map((entry) => entry.nodeId).sort()).toEqual(['part-a', 'part-b'])

    expect(session.undo()).toBe(true)
    expect(trackOf(session.document, 'part-a')).toBeUndefined()
    expect(trackOf(session.document, 'part-b')).toBeUndefined()
    expect(session.canUndo).toBe(false)
  })

  it('keys read back through the keys query with pulse scale intact', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse({ nodeIds: ['part-a', 'part-b'] })])).ok).toBe(true)
    void session
    const result = api.inspectDetails({ kind: 'keys', clipId: 'clip-motion' }) as unknown as {
      items: Array<{ frame: number; nodeId: string; scale?: Vec3 }>
    }
    expect(result.items).toHaveLength(34)
    const peak = result.items.find((row) => row.nodeId === 'part-b' && row.frame === 24)
    expect(peak?.scale).toEqual({ x: 3, y: 1.5, z: 0.75 })
  })

  it('executeAsync parity with execute for a multi-target orbit', async () => {
    const command = orbit({ nodeIds: ['part-a', 'part-b'] })
    const sync = setup(motionDoc())
    const asyncSide = setup(motionDoc())
    const rs = sync.api.execute(batch(0, [command]))
    const ra = await asyncSide.api.executeAsync(batch(0, [command]))
    expect(ra).toEqual(rs)
    expect(asyncSide.session.document).toEqual(sync.session.document)
  })
})

describe('key scale persistence', () => {
  it('pulse key scale survives an archive round trip; bare keys load unchanged', () => {
    const { session, api } = setup(motionDoc())
    expect(api.execute(batch(0, [pulse()])).ok).toBe(true)
    const decoded = decodeProjectArchive(
      encodeProjectArchive(session.document),
    )
    expect(decoded.clips).toEqual(session.document.clips)
    expect(keyAt(decoded, 24).scale).toEqual({ x: 3, y: 1.5, z: 0.75 })

    // Old-shape archive: same track with every key scale stripped.
    const legacy: ProjectDocument = {
      ...session.document,
      clips: session.document.clips.map((clip) => ({
        ...clip,
        tracks: clip.tracks.map((track) => ({
          ...track,
          keys: track.keys.map(({ scale: _scale, ...key }) => key),
        })),
      })),
    }
    const legacyDecoded = decodeProjectArchive(
      encodeProjectArchive(legacy),
    )
    for (const key of trackOf(legacyDecoded, 'part-a')!.keys) {
      expect('scale' in key).toBe(false)
    }
    expect(validateProjectDocument(legacyDecoded)).toEqual([])
  })
})

describe('GLB export of baked motion', () => {
  it('pulse peak scale and orbit midpoint translation appear in the samplers', async () => {
    const { session, api } = setup(motionDoc())
    expect(
      api.execute(batch(0, [pulse({ nodeIds: ['part-a'] }), orbit({ nodeIds: ['part-b'] })])).ok,
    ).toBe(true)
    const glb = parseGlb(await exportProjectGlb(session.document))
    // Pulse peak at frame 24 = 1s: rest scale (2,1,0.5) * 1.5. GLB may flip
    // axes/signs per node pivot handling; compare magnitudes per component.
    const peakScale = glbChannelAt(glb, 'part-a', 'scale', 1)
    expect(peakScale.map(Math.abs)).toEqual([
      expect.closeTo(3, 5),
      expect.closeTo(1.5, 5),
      expect.closeTo(0.75, 5),
    ])
    // Orbit midpoint at frame 48 = 2s: (2,0,0) -> (-2,0,0) parent-local.
    const midPos = glbChannelAt(glb, 'part-b', 'translation', 2)
    expect(Math.abs(midPos[0])).toBeCloseTo(2, 5)
    expect(Math.abs(midPos[0])).toBeGreaterThan(1.9)
    expect(midPos[1]).toBeCloseTo(0, 5)
    expect(midPos[2]).toBeCloseTo(0, 5)
  })
})

describe('demo: ten-track 12s loop from three animate commands', () => {
  function demoDoc(): ProjectDocument {
    const orbitParts = ['demo-orbit-0', 'demo-orbit-1', 'demo-orbit-2'].map((id) =>
      motionPart(id, { position: { x: 2, y: 0, z: 0 } }),
    )
    const oscParts = ['demo-osc-0', 'demo-osc-1', 'demo-osc-2', 'demo-osc-3'].map((id) =>
      motionPart(id, { position: { x: 0, y: 1, z: 0 } }),
    )
    const pulseParts = ['demo-pulse-0', 'demo-pulse-1', 'demo-pulse-2'].map((id) =>
      motionPart(id, { position: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 2, z: 1 } }),
    )
    return motionDoc({ parts: [...orbitParts, ...oscParts, ...pulseParts] })
  }

  const demoCommands = [
    {
      type: 'animate-orbit',
      clipId: 'clip-motion',
      nodeIds: ['demo-orbit-0', 'demo-orbit-1', 'demo-orbit-2'],
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      cycles: 1,
      staggerCycles: 0.25,
      startFrame: 0,
      endFrame: 288,
    },
    {
      type: 'animate-oscillate',
      clipId: 'clip-motion',
      nodeIds: ['demo-osc-0', 'demo-osc-1', 'demo-osc-2', 'demo-osc-3'],
      direction: { x: 0, y: 1, z: 0 },
      amplitude: 0.5,
      cycles: 2,
      staggerCycles: 0.125,
      startFrame: 0,
      endFrame: 288,
    },
    {
      type: 'animate-pulse',
      clipId: 'clip-motion',
      nodeIds: ['demo-pulse-0', 'demo-pulse-1', 'demo-pulse-2'],
      amplitude: 0.3,
      cycles: 4,
      staggerCycles: 0.125,
      startFrame: 0,
      endFrame: 288,
    },
  ]

  it('three commands author ten tracks with closed endpoints and analytic motion', async () => {
    const { session, api } = setup(demoDoc())
    const animateCount = demoCommands.filter((command) =>
      command.type.startsWith('animate-'),
    ).length
    expect(animateCount).toBeLessThanOrEqual(15)
    expect(animateCount).toBe(3)
    expect(api.execute(batch(0, demoCommands)).ok).toBe(true)

    const doc = session.document
    expect(doc.clips[0].tracks).toHaveLength(10)
    expect(doc.clips[0].loop).toBe(true)
    expect(doc.clips[0].endFrame).toBe(288)

    // Analytic spot-checks.
    // Orbit target 1 (phase 0.25): frame 0 at 90deg; frame 144 at 270deg.
    expectVec(keyAt(doc, 0, 'demo-orbit-1').position, { x: 0, y: 0, z: -2 })
    expectVec(keyAt(doc, 144, 'demo-orbit-1').position, { x: 0, y: 0, z: 2 })
    // Oscillate target 2 (phase 0.25, cycles 2): frame 72 -> sin(2*pi*0.75) = -1.
    expectVec(keyAt(doc, 72, 'demo-osc-2').position, { x: 0, y: 0.5, z: 0 })
    // Pulse target 0 (cycles 4, amp 0.3): frame 18 -> sin(pi/2) peak *1.3.
    expectVec(keyAt(doc, 18, 'demo-pulse-0').scale!, { x: 1.3, y: 2.6, z: 1.3 })

    // Closed endpoints on all ten tracks.
    for (const track of doc.clips[0].tracks) {
      const first = track.keys[0]
      const last = track.keys[track.keys.length - 1]
      expect(first.frame).toBe(0)
      expect(last.frame).toBe(288)
      expectVec(last.position, first.position, 6)
      expect(absDot(last.rotation, first.rotation)).toBeCloseTo(1, 6)
      expectVec(last.scale ?? { x: 1, y: 1, z: 1 }, first.scale ?? { x: 1, y: 1, z: 1 }, 6)
    }

    // GLB spot-checks: orbit midpoint translation and pulse peak scale.
    const glb = parseGlb(await exportProjectGlb(doc))
    const orbitMid = glbChannelAt(glb, 'demo-orbit-0', 'translation', 6)
    expect(Math.abs(orbitMid[0])).toBeCloseTo(2, 4)
    expect(orbitMid[1]).toBeCloseTo(0, 4)
    expect(orbitMid[2]).toBeCloseTo(0, 4)
    const pulsePeak = glbChannelAt(glb, 'demo-pulse-0', 'scale', 0.75)
    expect(pulsePeak.map(Math.abs)).toEqual([
      expect.closeTo(1.3, 4),
      expect.closeTo(2.6, 4),
      expect.closeTo(1.3, 4),
    ])
  })
})
