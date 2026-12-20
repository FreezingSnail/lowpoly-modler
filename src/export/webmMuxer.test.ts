import { describe, expect, it } from 'vitest'
import {
  WEBM_CODEC_IDS,
  WEBM_TIMESTAMP_SCALE_NS,
  WebmMuxer,
  muxWebmVideo,
  type WebmMuxFrame,
} from './webmVideoEncoder'

interface ParsedElement {
  readonly id: number
  readonly start: number
  readonly dataStart: number
  readonly dataEnd: number
  readonly end: number
  readonly data: Uint8Array
  readonly children: readonly ParsedElement[]
}

const MASTER_IDS = new Set([
  0x1a45dfa3, // EBML
  0x18538067, // Segment
  0x114d9b74, // SeekHead
  0x4dbb, // Seek
  0x1549a966, // Info
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0xe0, // Video
  0x1f43b675, // Cluster
  0x1c53bb6b, // Cues
  0xbb, // CuePoint
  0xb7, // CueTrackPositions
])

function readVint(
  bytes: Uint8Array,
  offset: number,
  forId: boolean,
): { value: number; length: number } {
  const first = bytes[offset]
  if (first === undefined || first === 0) {
    throw new Error(`invalid VINT at ${offset}`)
  }
  let length = 1
  let mask = 0x80
  while ((first & mask) === 0) {
    mask >>= 1
    length += 1
    if (length > 8) {
      throw new Error('VINT too long')
    }
  }
  let value = forId ? first : first & (mask - 1)
  let allOnes = (first & (mask - 1)) === mask - 1
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index]
    if (byte === undefined) {
      throw new Error('truncated VINT')
    }
    value = value * 256 + byte
    allOnes = allOnes && byte === 0xff
  }
  if (!forId && allOnes) {
    throw new Error('unknown-size element is not expected in this muxer output')
  }
  return { value, length }
}

function parseElement(
  bytes: Uint8Array,
  offset: number,
  limit: number,
): ParsedElement {
  const id = readVint(bytes, offset, true)
  const size = readVint(bytes, offset + id.length, false)
  const dataStart = offset + id.length + size.length
  const dataEnd = dataStart + size.value
  if (dataEnd > limit) {
    throw new Error(
      `element 0x${id.value.toString(16)} overruns parent (${dataEnd} > ${limit})`,
    )
  }
  const children: ParsedElement[] = []
  if (MASTER_IDS.has(id.value)) {
    let cursor = dataStart
    while (cursor < dataEnd) {
      const child = parseElement(bytes, cursor, dataEnd)
      children.push(child)
      cursor = child.end
    }
    if (cursor !== dataEnd) {
      throw new Error('master element children do not cover its payload')
    }
  }
  return {
    id: id.value,
    start: offset,
    dataStart,
    dataEnd,
    end: dataEnd,
    data: bytes.subarray(dataStart, dataEnd),
    children,
  }
}

function parseEbml(bytes: Uint8Array): readonly ParsedElement[] {
  const elements: ParsedElement[] = []
  let offset = 0
  while (offset < bytes.length) {
    const element = parseElement(bytes, offset, bytes.length)
    elements.push(element)
    offset = element.end
  }
  if (offset !== bytes.length) {
    throw new Error('trailing bytes after top-level elements')
  }
  return elements
}

function child(element: ParsedElement, id: number): ParsedElement {
  const found = element.children.find((candidate) => candidate.id === id)
  if (found === undefined) {
    throw new Error(
      `missing child 0x${id.toString(16)} under 0x${element.id.toString(16)}`,
    )
  }
  return found
}

function childrenById(element: ParsedElement, id: number): ParsedElement[] {
  return element.children.filter((candidate) => candidate.id === id)
}

function readUint(data: Uint8Array): number {
  let value = 0
  for (const byte of data) {
    value = value * 256 + byte
  }
  return value
}

function readFloat64(data: Uint8Array): number {
  if (data.length !== 8) {
    throw new Error(`expected 8-byte float, got ${data.length}`)
  }
  return new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  ).getFloat64(0, false)
}

function readString(data: Uint8Array): string {
  return new TextDecoder().decode(data)
}

function readBytes(data: Uint8Array): number[] {
  return Array.from(data)
}

interface BlockView {
  readonly clusterStart: number
  readonly clusterPosition: number
  readonly timestampMs: number
  readonly relativeMs: number
  readonly keyframe: boolean
  readonly payload: Uint8Array
}

interface ParsedWebm {
  readonly elements: readonly ParsedElement[]
  readonly segment: ParsedElement
  readonly seekHead: ParsedElement
  readonly info: ParsedElement
  readonly tracks: ParsedElement
  readonly trackEntry: ParsedElement
  readonly video: ParsedElement
  readonly clusters: readonly ParsedElement[]
  readonly cues: ParsedElement
  readonly blocks: readonly BlockView[]
  readonly cuePoints: readonly {
    readonly cueTime: number
    readonly cueTrack: number
    readonly clusterPosition: number
  }[]
  readonly seekEntries: readonly {
    readonly seekId: readonly number[]
    readonly seekPosition: number
  }[]
}

function parseWebm(bytes: Uint8Array): ParsedWebm {
  const elements = parseEbml(bytes)
  const magic = elements[0]
  expect(magic.id).toBe(0x1a45dfa3)
  expect(elements[1].id).toBe(0x18538067)
  const segment = elements[1]
  const seekHead = child(segment, 0x114d9b74)
  const info = child(segment, 0x1549a966)
  const tracks = child(segment, 0x1654ae6b)
  const clusters = childrenById(segment, 0x1f43b675)
  const cues = child(segment, 0x1c53bb6b)
  const trackEntry = child(tracks, 0xae)
  const video = child(trackEntry, 0xe0)

  const blocks: BlockView[] = []
  clusters.forEach((cluster, clusterIndex) => {
    const clusterStart = readUint(child(cluster, 0xe7).data)
    const clusterPosition = cluster.start - segment.dataStart
    for (const block of childrenById(cluster, 0xa3)) {
      const data = block.data
      expect(data[0]).toBe(0x81)
      const relativeRaw = (data[1] << 8) | data[2]
      const relativeMs =
        relativeRaw >= 0x8000 ? relativeRaw - 0x10000 : relativeRaw
      const flags = data[3]
      expect(flags & 0x06).toBe(0)
      blocks.push({
        clusterStart,
        clusterPosition,
        timestampMs: clusterStart + relativeMs,
        relativeMs,
        keyframe: (flags & 0x80) !== 0,
        payload: data.subarray(4),
      })
    }
    void clusterIndex
  })

  const cuePoints: Array<{
    cueTime: number
    cueTrack: number
    clusterPosition: number
  }> = []
  for (const point of childrenById(cues, 0xbb)) {
    const positions = child(point, 0xb7)
    cuePoints.push({
      cueTime: readUint(child(point, 0xb3).data),
      cueTrack: readUint(child(positions, 0xf7).data),
      clusterPosition: readUint(child(positions, 0xf1).data),
    })
  }

  const seekEntries: Array<{
    seekId: number[]
    seekPosition: number
  }> = []
  for (const seek of childrenById(seekHead, 0x4dbb)) {
    seekEntries.push({
      seekId: readBytes(child(seek, 0x53ab).data),
      seekPosition: readUint(child(seek, 0x53ac).data),
    })
  }

  return {
    elements,
    segment,
    seekHead,
    info,
    tracks,
    trackEntry,
    video,
    clusters,
    cues,
    blocks,
    cuePoints,
    seekEntries,
  }
}

function syntheticFrames(
  timestamps: readonly number[],
  keyframes: readonly number[],
): WebmMuxFrame[] {
  return timestamps.map((timestampMs, index) => ({
    timestampMs,
    keyframe: keyframes.includes(timestampMs),
    data: Uint8Array.from([0x90 + index, 0x00, index, timestampMs & 0xff]),
  }))
}

describe('WebmMuxer container structure', () => {
  it('emits EBML, Info, Tracks, Clusters, Cues, SeekHead and SimpleBlocks', () => {
    const config = {
      codec: 'vp8' as const,
      width: 64,
      height: 36,
      effectiveFps: 24,
      durationSeconds: 1,
    }
    const frames = syntheticFrames(
      [0, 42, 83, 125, 167, 208, 250, 292],
      [0, 167],
    )
    const bytes = muxWebmVideo(config, frames)

    expect(Array.from(bytes.subarray(0, 4))).toEqual([
      0x1a, 0x45, 0xdf, 0xa3,
    ])
    const parsed = parseWebm(bytes)

    const ebml = parsed.elements[0]
    expect(readUint(child(ebml, 0x4286).data)).toBe(1)
    expect(readUint(child(ebml, 0x42f7).data)).toBe(1)
    expect(readUint(child(ebml, 0x42f2).data)).toBe(4)
    expect(readUint(child(ebml, 0x42f3).data)).toBe(8)
    expect(readString(child(ebml, 0x4282).data)).toBe('webm')
    expect(readUint(child(ebml, 0x4287).data)).toBe(4)
    expect(readUint(child(ebml, 0x4285).data)).toBe(2)

    expect(readUint(child(parsed.info, 0x2ad7b1).data)).toBe(
      WEBM_TIMESTAMP_SCALE_NS,
    )
    expect(readUint(child(parsed.info, 0x2ad7b1).data)).toBe(1_000_000)
    expect(readFloat64(child(parsed.info, 0x4489).data)).toBe(1000)
    expect(readString(child(parsed.info, 0x4d80).data)).toBe('Lowpoly Modler')
    expect(readString(child(parsed.info, 0x5741).data)).toBe('Lowpoly Modler')

    expect(readUint(child(parsed.trackEntry, 0xd7).data)).toBe(1)
    expect(readUint(child(parsed.trackEntry, 0x73c5).data)).toBe(1)
    expect(readUint(child(parsed.trackEntry, 0x83).data)).toBe(1)
    expect(readUint(child(parsed.trackEntry, 0x9c).data)).toBe(0)
    expect(readString(child(parsed.trackEntry, 0x86).data)).toBe(
      WEBM_CODEC_IDS.vp8,
    )
    expect(readUint(child(parsed.trackEntry, 0x23e383).data)).toBe(
      Math.round(1e9 / 24),
    )
    expect(readUint(child(parsed.video, 0xb0).data)).toBe(64)
    expect(readUint(child(parsed.video, 0xba).data)).toBe(36)

    expect(parsed.clusters).toHaveLength(2)
    expect(readUint(child(parsed.clusters[0], 0xe7).data)).toBe(0)
    expect(readUint(child(parsed.clusters[1], 0xe7).data)).toBe(167)
    expect(parsed.blocks).toHaveLength(8)
    parsed.blocks.forEach((block, index) => {
      expect(block.timestampMs).toBe(frames[index].timestampMs)
      expect(block.keyframe).toBe(frames[index].keyframe)
      expect(Array.from(block.payload)).toEqual(
        Array.from(frames[index].data),
      )
      expect(block.relativeMs).toBeGreaterThanOrEqual(0)
      expect(block.relativeMs).toBeLessThanOrEqual(32767)
    })
    expect(parsed.blocks.map((block) => block.keyframe)).toEqual([
      true, false, false, false, true, false, false, false,
    ])

    expect(parsed.cuePoints).toHaveLength(2)
    expect(parsed.cuePoints[0]).toEqual({
      cueTime: 0,
      cueTrack: 1,
      clusterPosition: parsed.clusters[0].start - parsed.segment.dataStart,
    })
    expect(parsed.cuePoints[1]).toEqual({
      cueTime: 167,
      cueTrack: 1,
      clusterPosition: parsed.clusters[1].start - parsed.segment.dataStart,
    })

    expect(parsed.seekEntries).toHaveLength(3)
    const seekTargets: Record<string, number> = {
      '21,73,169,102': parsed.info.start - parsed.segment.dataStart,
      '22,84,174,107': parsed.tracks.start - parsed.segment.dataStart,
      '28,83,187,107':
        parsed.cues.start - parsed.segment.dataStart,
    }
    expect(
      parsed.seekEntries.map((entry) => entry.seekId.join(',')).sort(),
    ).toEqual(Object.keys(seekTargets).sort())
    for (const entry of parsed.seekEntries) {
      expect(entry.seekPosition).toBe(
        seekTargets[entry.seekId.join(',')],
      )
    }
    expect(parsed.segment.dataEnd).toBe(bytes.length)
  })

  it('writes VP9 CodecID V_VP9 and splits clusters on keyframes and timecode overflow', () => {
    const vp9 = parseWebm(
      muxWebmVideo(
        {
          codec: 'vp9',
          width: 160,
          height: 90,
          effectiveFps: 30,
          durationSeconds: 2,
        },
        syntheticFrames([0, 33, 66], [0, 66]),
      ),
    )
    expect(readString(child(vp9.trackEntry, 0x86).data)).toBe(
      WEBM_CODEC_IDS.vp9,
    )
    expect(readUint(child(vp9.trackEntry, 0x23e383).data)).toBe(
      Math.round(1e9 / 30),
    )
    expect(vp9.clusters).toHaveLength(2)
    expect(vp9.cuePoints.map((point) => point.cueTime)).toEqual([0, 66])

    const long = parseWebm(
      muxWebmVideo(
        {
          codec: 'vp8',
          width: 32,
          height: 32,
          effectiveFps: 24,
          durationSeconds: 70,
        },
        syntheticFrames([0, 32767, 32768, 32769], [0]),
      ),
    )
    expect(long.clusters).toHaveLength(2)
    expect(long.blocks.map((block) => block.timestampMs)).toEqual([
      0, 32767, 32768, 32769,
    ])
    expect(long.blocks.map((block) => block.relativeMs)).toEqual([
      0, 32767, 0, 1,
    ])
    expect(long.blocks.map((block) => block.keyframe)).toEqual([
      true, false, false, false,
    ])
    // Cues cover only keyframe-starting clusters; the overflow split starts
    // on a delta frame and is not cued.
    expect(long.cuePoints).toHaveLength(1)
    const keyframeClusterPositions = long.blocks
      .filter((block) => block.keyframe)
      .map((block) => block.clusterPosition)
    expect(long.cuePoints.map((point) => point.clusterPosition)).toEqual(
      keyframeClusterPositions,
    )
  })

  it('includes Cues even when only the first frame is a keyframe', () => {
    const parsed = parseWebm(
      muxWebmVideo(
        {
          codec: 'vp8',
          width: 16,
          height: 16,
          effectiveFps: 24,
          durationSeconds: 1,
        },
        syntheticFrames([0, 42, 83], [0]),
      ),
    )
    expect(parsed.clusters).toHaveLength(1)
    expect(parsed.cuePoints).toHaveLength(1)
    expect(parsed.cuePoints[0].cueTime).toBe(0)
  })
})

describe('WebmMuxer validation and output ownership', () => {
  const base = {
    codec: 'vp8' as const,
    width: 16,
    height: 16,
    effectiveFps: 24,
    durationSeconds: 1,
  }

  it('rejects unsupported codecs, dimensions, frame rates and duration', () => {
    expect(
      () =>
        new WebmMuxer({
          ...base,
          codec: 'av1' as unknown as 'vp8',
        }),
    ).toThrow(/Unsupported WebM video codec/)
    expect(() => new WebmMuxer({ ...base, width: 3 })).toThrow(/even/i)
    expect(() => new WebmMuxer({ ...base, height: 0 })).toThrow()
    expect(() => new WebmMuxer({ ...base, width: 1026 })).toThrow()
    expect(() => new WebmMuxer({ ...base, effectiveFps: 0 })).toThrow()
    expect(() => new WebmMuxer({ ...base, effectiveFps: 241 })).toThrow()
    expect(() => new WebmMuxer({ ...base, durationSeconds: 0 })).toThrow()
    expect(() => new WebmMuxer({ ...base, durationSeconds: 601 })).toThrow()
    expect(() => new WebmMuxer({ ...base, appName: '   ' })).toThrow()
  })

  it('rejects empty output and invalid frames', () => {
    const empty = new WebmMuxer(base)
    expect(() => empty.finalize()).toThrow(/empty WebM video/i)

    const deltaFirst = new WebmMuxer(base)
    expect(() =>
      deltaFirst.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 0,
        keyframe: false,
      }),
    ).toThrow(/keyframe/i)

    const muxer = new WebmMuxer(base)
    muxer.addFrame({
      data: new Uint8Array([1, 2]),
      timestampMs: 0,
      keyframe: true,
    })
    expect(() =>
      muxer.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 0,
        keyframe: false,
      }),
    ).toThrow(/strictly ascend/i)
    expect(() =>
      muxer.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 1000,
        keyframe: false,
      }),
    ).toThrow(/must precede/i)
    expect(() =>
      muxer.addFrame({
        data: new Uint8Array(0),
        timestampMs: 10,
        keyframe: false,
      }),
    ).toThrow(/must not be empty/i)
    expect(() =>
      muxer.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 10,
        keyframe: 'yes' as unknown as boolean,
      }),
    ).toThrow(/boolean/i)
    expect(() =>
      muxer.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 10.5,
        keyframe: false,
      }),
    ).toThrow(/timestamp/i)
  })

  it('enforces bounded job limits and finalization state', () => {
    const frameLimited = new WebmMuxer({ ...base, maxFrames: 1 })
    frameLimited.addFrame({
      data: new Uint8Array([1]),
      timestampMs: 0,
      keyframe: true,
    })
    expect(() =>
      frameLimited.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 10,
        keyframe: false,
      }),
    ).toThrow(/1-frame limit/i)

    const byteLimited = new WebmMuxer({ ...base, maxEncodedBytes: 3 })
    byteLimited.addFrame({
      data: new Uint8Array([1, 2]),
      timestampMs: 0,
      keyframe: true,
    })
    expect(() =>
      byteLimited.addFrame({
        data: new Uint8Array([1, 2]),
        timestampMs: 10,
        keyframe: false,
      }),
    ).toThrow(/3-byte encoded limit/i)

    const done = new WebmMuxer(base)
    done.addFrame({
      data: new Uint8Array([1, 2, 3]),
      timestampMs: 0,
      keyframe: true,
    })
    const bytes = done.finalize()
    expect(bytes[0]).toBe(0x1a)
    expect(() => done.finalize()).toThrow(/already finalized/i)
    expect(() =>
      done.addFrame({
        data: new Uint8Array([1]),
        timestampMs: 10,
        keyframe: false,
      }),
    ).toThrow(/already finalized/i)
    // Stored payload copies are released after muxing.
    expect(done.frameCount).toBe(0)
  })

  it('copies frame payloads on addFrame and never returns raw chunks alone', () => {
    const muxer = new WebmMuxer(base)
    const payload = new Uint8Array([0xaa, 0xbb, 0xcc])
    muxer.addFrame({ data: payload, timestampMs: 0, keyframe: true })
    payload.fill(0)
    const bytes = muxer.finalize()
    const parsed = parseWebm(bytes)
    expect(Array.from(parsed.blocks[0].payload)).toEqual([
      0xaa, 0xbb, 0xcc,
    ])
    expect(containsSequence(bytes, [0xaa, 0xbb, 0xcc])).toBe(true)
    // The output is a WebM container (EBML magic), not just the payload.
    expect(Array.from(bytes.subarray(0, 4))).toEqual([
      0x1a, 0x45, 0xdf, 0xa3,
    ])
    expect(bytes.length).toBeGreaterThan(payload.length)
  })
})

function containsSequence(bytes: Uint8Array, sequence: number[]): boolean {
  outer: for (let start = 0; start <= bytes.length - sequence.length; start += 1) {
    for (let index = 0; index < sequence.length; index += 1) {
      if (bytes[start + index] !== sequence[index]) {
        continue outer
      }
    }
    return true
  }
  return false
}
