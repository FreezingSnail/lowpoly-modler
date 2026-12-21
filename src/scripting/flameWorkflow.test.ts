import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'

import type { ProjectDocument, Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { ANIMATION_FPS } from '../editor/animationTypes'
import { createLiveEditorApi } from './liveEditorApi'
import type {
  ClipsInspectionResult,
  IntersectionsInspectionResult,
  KeysInspectionResult,
} from './editDsl'
import {
  FLAME_CLIP_END_FRAME,
  FLAME_COLORS,
  FLAME_FIXTURE_NAMES,
  FLAME_PHASE_FRAMES,
  FLAME_SCALE_XZ,
  FLAME_SCALE_Y,
  createFlameProject,
  authorFlameFixture,
  flamePoseAt,
  type FlameFixtureAuthored,
} from './flameFixture'
import { exportProjectGlb } from '../export/exportGlb'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data =
      data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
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
    if (this.image === null) {
      throw new Error('test canvas has no image data')
    }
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

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): GlbChunks {
  const view = new DataView(buffer)
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB')
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(bytes).replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = bytes
    }
    offset = start + length
  }
  if (json === null || bin === null) throw new Error('GLB chunks missing')
  return { json, bin }
}

function countColor(pixels: Uint8Array, color: readonly number[]): number {
  let count = 0
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (
      pixels[offset] === color[0] &&
      pixels[offset + 1] === color[1] &&
      pixels[offset + 2] === color[2] &&
      pixels[offset + 3] === color[3]
    ) {
      count += 1
    }
  }
  return count
}

function sampleAt(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  frame: number,
) {
  const clip = document.clips.find((candidate) => candidate.id === clipId)!
  const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)!
  return track.keys.find((key) => key.frame === frame)!
}

function expectVecClose(
  actual: Vec3,
  expected: Vec3,
  digits = 9,
): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

/** Sample a loaded GLB carrier with loop repeat and return its local transform. */
function sampleCarrier(
  gltf: { scene: THREE.Object3D; animations: THREE.AnimationClip[] },
  clip: THREE.AnimationClip,
  name: string,
  time: number,
  loops: boolean,
) {
  const mixer = new THREE.AnimationMixer(gltf.scene)
  const action = mixer.clipAction(clip)
  action.setLoop(loops ? THREE.LoopRepeat : THREE.LoopOnce, loops ? Infinity : 1)
  action.play()
  mixer.setTime(time)
  gltf.scene.updateMatrixWorld(true)
  const carrier = gltf.scene.getObjectByName(name.replace(/\s+/gu, '_'))
  if (carrier === undefined) throw new Error(`missing carrier ${name}`)
  const sample = {
    position: carrier.position.toArray(),
    rotation: carrier.quaternion.toArray(),
    scale: carrier.scale.toArray(),
  }
  mixer.stopAllAction()
  mixer.uncacheRoot(gltf.scene)
  return sample
}

describe('flame fixture live-API workflow', () => {
  it('authors, validates, loops and round-trips the acceptance fixture', async () => {
    const session = new EditorSession(createFlameProject())
    const api = createLiveEditorApi({ session })
    const fixture: FlameFixtureAuthored = authorFlameFixture(api)

    expect(fixture.revision).toBe(5)
    expect(session.revision).toBe(5)

    const inspection = api.inspect()
    expect(inspection.revision).toBe(5)
    const groupNames = inspection.groups.map((group) => group.name)
    expect(groupNames).toContain(FLAME_FIXTURE_NAMES.exhaustRig)
    expect(groupNames).toContain(FLAME_FIXTURE_NAMES.flameRig)
    const tongueNames = inspection.parts
      .filter((part) => fixture.tongueIds.includes(part.id))
      .map((part) => part.name)
    expect(tongueNames).toEqual([...FLAME_FIXTURE_NAMES.tongues])
    const cardNames = inspection.parts
      .filter((part) => fixture.cardIds.includes(part.id))
      .map((part) => part.name)
    expect(cardNames).toEqual([
      FLAME_FIXTURE_NAMES.cardA,
      FLAME_FIXTURE_NAMES.cardB,
    ])

    for (const partId of fixture.tongueIds) {
      const node = inspection.parts.find((part) => part.id === partId)!
      expect(node.pivot).toEqual({ x: 0, y: -0.5, z: 0 })
      expect(node.position.y).toBeCloseTo(0, 9)
      expect(node.scale).toEqual({ x: 0.18, y: 1, z: 0.18 })
    }

    const flameFaces = inspection.faces.filter((face) =>
      fixture.paintableFaceIds.includes(face.id),
    )
    expect(flameFaces).toHaveLength(22)
    expect(flameFaces.every((face) => face.paintable)).toBe(true)
    expect(
      flameFaces.every((face) => face.textureId !== null),
    ).toBe(true)

    const pixels = inspection.faces.flatMap((face) => {
      if (face.textureId === null) return []
      const paint = api.inspectDetails({
        kind: 'face-paint',
        faceId: face.id,
      })
      expect(paint.kind).toBe('face-paint')
      const texture = session.document.textures.find(
        (candidate) => candidate.id === face.textureId,
      )
      return texture === undefined ? [] : [texture.pixels]
    })
    const allPixels = new Uint8Array(pixels.reduce((sum, item) => sum + item.length, 0))
    let cursor = 0
    for (const item of pixels) {
      allPixels.set(item, cursor)
      cursor += item.length
    }
    expect(countColor(allPixels, FLAME_COLORS.hot)).toBeGreaterThan(0)
    expect(countColor(allPixels, FLAME_COLORS.mid)).toBeGreaterThan(0)
    expect(countColor(allPixels, FLAME_COLORS.cool)).toBeGreaterThan(0)

    const clips = api.inspectDetails({ kind: 'clips' }) as ClipsInspectionResult
    expect(clips.items).toHaveLength(1)
    expect(clips.items[0]).toMatchObject({
      clipId: fixture.clipId,
      name: FLAME_FIXTURE_NAMES.clip,
      endFrame: FLAME_CLIP_END_FRAME,
      loop: true,
      trackCount: 4,
      loopClosed: true,
      loopMismatches: [],
    })

    const keys = api.inspectDetails({
      kind: 'keys',
      clipId: fixture.clipId,
    }) as KeysInspectionResult
    expect(keys.items).toHaveLength(20)
    for (let tongueIndex = 0; tongueIndex < fixture.tongueIds.length; tongueIndex += 1) {
      const nodeId = fixture.tongueIds[tongueIndex]
      const nodeKeys = keys.items.filter((key) => key.nodeId === nodeId)
      expect(nodeKeys.map((key) => key.frame)).toEqual([
        ...FLAME_PHASE_FRAMES,
      ])
      for (let phaseStep = 0; phaseStep < FLAME_PHASE_FRAMES.length; phaseStep += 1) {
        const expected = flamePoseAt(tongueIndex, FLAME_PHASE_FRAMES[phaseStep])
        const key = nodeKeys.find(
          (candidate) => candidate.frame === FLAME_PHASE_FRAMES[phaseStep],
        )!
        expectVecClose(key.position!, expected.position)
        expectVecClose(key.scale!, expected.scale)
        expect(key.rotation!.x).toBeCloseTo(expected.rotation.x, 9)
        expect(key.rotation!.y).toBeCloseTo(expected.rotation.y, 9)
        expect(key.rotation!.z).toBeCloseTo(expected.rotation.z, 9)
        expect(key.rotation!.w).toBeCloseTo(expected.rotation.w, 9)
      }
      const start = sampleAt(
        session.document,
        fixture.clipId,
        nodeId,
        0,
      )
      const end = sampleAt(
        session.document,
        fixture.clipId,
        nodeId,
        24,
      )
      expectVecClose(end.position, start.position, 12)
      expectVecClose(end.scale!, start.scale!, 12)
      expect(end.rotation).toEqual(start.rotation)
    }

    const intersections = api.inspectDetails({
      kind: 'intersections',
      nodeIds: [...fixture.tongueIds, ...fixture.cardIds, fixture.nozzleId],
    }) as IntersectionsInspectionResult
    for (const pair of intersections.items) {
      const touchesExhaust = pair.partIds.includes(fixture.nozzleId)
      if (!touchesExhaust) continue
      expect(pair.status).toBe('aabb-only')
    }

    const buffer = await exportProjectGlb(session.document)
    const bytes = new Uint8Array(buffer)
    const validation = await validator.validateBytes(bytes, {
      maxIssues: 0,
    })
    expect(validation.issues.numErrors).toBe(0)

    const glb = parseGlb(buffer)
    expect(glb.json.animations).toHaveLength(1)
    const animation = glb.json.animations[0]
    expect(animation.name).toBe(FLAME_FIXTURE_NAMES.clip)
    const channelsByPath = new Map<string, any[]>()
    for (const channel of animation.channels) {
      const list = channelsByPath.get(channel.target.path) ?? []
      list.push(channel)
      channelsByPath.set(channel.target.path, list)
    }
    expect(channelsByPath.get('translation')).toHaveLength(4)
    expect(channelsByPath.get('rotation')).toHaveLength(4)
    expect(channelsByPath.get('scale')).toHaveLength(4)

    const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
    const clip = gltf.animations.find(
      (candidate) => candidate.name === FLAME_FIXTURE_NAMES.clip,
    )!
    expect(clip.duration).toBeCloseTo(1, 6)

    for (let tongueIndex = 0; tongueIndex < fixture.tongueIds.length; tongueIndex += 1) {
      const name = FLAME_FIXTURE_NAMES.tongues[tongueIndex]
      for (let phaseStep = 0; phaseStep < FLAME_PHASE_FRAMES.length - 1; phaseStep += 1) {
        const frame = FLAME_PHASE_FRAMES[phaseStep]
        const time = frame / ANIMATION_FPS
        const expected = flamePoseAt(tongueIndex, frame)
        const sampled = sampleCarrier(gltf, clip, name, time, false)
        expect(sampled.position[0]).toBeCloseTo(expected.position.x, 5)
        expect(sampled.position[1]).toBeCloseTo(expected.position.y, 5)
        expect(sampled.position[2]).toBeCloseTo(expected.position.z, 5)
        expect(sampled.scale[0]).toBeCloseTo(expected.scale.x, 5)
        expect(sampled.scale[1]).toBeCloseTo(expected.scale.y, 5)
        expect(sampled.scale[2]).toBeCloseTo(expected.scale.z, 5)
        const rotation = new THREE.Quaternion(...sampled.rotation)
        const authored = new THREE.Quaternion(
          expected.rotation.x,
          expected.rotation.y,
          expected.rotation.z,
          expected.rotation.w,
        )
        expect(rotation.angleTo(authored)).toBeLessThan(1e-3)
      }

      const start = sampleCarrier(gltf, clip, name, 0, true)
      const wrapped = sampleCarrier(gltf, clip, name, 1, true)
      expect(wrapped.position).toEqual(start.position)
      expect(wrapped.rotation).toEqual(start.rotation)
      expect(wrapped.scale).toEqual(start.scale)

      const quarter = sampleCarrier(
        gltf,
        clip,
        name,
        1 + 0.25,
        true,
      )
      const expectedQuarter = flamePoseAt(tongueIndex, 6)
      expect(quarter.scale[1]).toBeCloseTo(expectedQuarter.scale.y, 5)
      expect(quarter.scale[0]).toBeCloseTo(expectedQuarter.scale.x, 5)
    }

    for (const cardName of [
      FLAME_FIXTURE_NAMES.cardA,
      FLAME_FIXTURE_NAMES.cardB,
    ]) {
      const body = glb.json.nodes.find(
        (node: { name?: string }) => node.name === `${cardName} body`,
      )
      expect(body).toBeDefined()
      const mesh = glb.json.meshes[body.mesh]
      expect(mesh.primitives).toHaveLength(1)
      const material = glb.json.materials[mesh.primitives[0].material]
      expect(material.doubleSided).toBe(true)
    }

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.clips).toEqual(session.document.clips)
    expect(reopened.clips[0].loop).toBe(true)
    expect(
      reopened.clips[0].tracks.every((track) =>
        track.keys.some((key) => key.scale !== undefined),
      ),
    ).toBe(true)
    expect(reopened.textures.map((texture) => texture.pixels)).toEqual(
      session.document.textures.map((texture) => texture.pixels),
    )

    const scaleSamples = FLAME_SCALE_Y
    expect(scaleSamples).toHaveLength(5)
    expect(FLAME_SCALE_XZ).toHaveLength(5)
  })
})
