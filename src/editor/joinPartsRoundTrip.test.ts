import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import { validateProjectDocument } from './document'
import { createSampleDocument } from './document.fixtures'
import { joinParts } from './joinParts'
import { exportProjectGlb } from '../export/exportGlb'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'

const WALL_ID = 'part-wall'
const SIGN_ID = 'part-sign'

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
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected test DOM element "${tag}"`)
      }
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function parseGlb(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(buffer.byteLength)

  let offset = 12
  let json: Record<string, any> | null = null

  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)

    if (type === 0x4e4f534a) {
      const text = new TextDecoder().decode(bytes).replace(/\0+$/u, '')
      json = JSON.parse(text) as Record<string, any>
    }

    offset = start + length
  }

  if (json === null) {
    throw new Error('GLB is missing its JSON chunk')
  }
  return json
}

function worldVertexPositions(
  document: ReturnType<typeof createSampleDocument>,
  partId: string,
): Map<string, THREE.Vector3> {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  const world = createNodeWorldMatrix(part, document)
  return new Map(
    part.mesh.vertices.map((vertex) => [
      vertex.id,
      new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(world),
    ]),
  )
}

function nodeTranslation(node: Record<string, any>): [number, number, number] {
  if (Array.isArray(node.translation)) {
    return node.translation as [number, number, number]
  }
  if (Array.isArray(node.matrix)) {
    return [node.matrix[12], node.matrix[13], node.matrix[14]]
  }
  return [0, 0, 0]
}

describe('Join Parts round-trips', () => {
  it('keeps the joined document valid through save and reopen', () => {
    const start = createSampleDocument()
    const source = start.parts.find((part) => part.id === WALL_ID)!
    const destination = start.parts.find((part) => part.id === SIGN_ID)!
    const pixels = start.textures[0].pixels
    const worldBefore = new Map([
      ...worldVertexPositions(start, WALL_ID),
      ...worldVertexPositions(start, SIGN_ID),
    ])
    const joined = joinParts(start, [WALL_ID, SIGN_ID], SIGN_ID)

    const reopened = decodeProjectArchive(encodeProjectArchive(joined))

    expect(validateProjectDocument(reopened)).toEqual([])
    expect(reopened.parts).toHaveLength(1)
    expect(reopened.parts[0].id).toBe(SIGN_ID)
    expect(reopened.parts[0].mesh.vertices).toHaveLength(
      source.mesh.vertices.length + destination.mesh.vertices.length,
    )
    expect(reopened.parts[0].mesh.faces).toHaveLength(
      source.mesh.faces.length + destination.mesh.faces.length,
    )
    expect(reopened.textures).toHaveLength(1)
    expect(reopened.textures[0].ownerPartId).toBe(SIGN_ID)
    expect([...reopened.textures[0].pixels]).toEqual([...pixels])

    const worldAfter = worldVertexPositions(reopened, SIGN_ID)
    for (const [vertexId, expected] of worldBefore) {
      const actual = worldAfter.get(vertexId)
      expect(actual).toBeDefined()
      expect(actual!.x).toBeCloseTo(expected.x, 9)
      expect(actual!.y).toBeCloseTo(expected.y, 9)
      expect(actual!.z).toBeCloseTo(expected.z, 9)
    }

    const painted = reopened.parts[0].mesh.faces.find(
      (face) => face.id === 'face-wall-front',
    )
    const paintedBefore = source.mesh.faces.find(
      (face) => face.id === 'face-wall-front',
    )
    expect(painted).toEqual(paintedBefore)
  })

  it('exports the joined solid and textured mesh with placement intact', async () => {
    const start = createSampleDocument()
    const moved = {
      ...start,
      groups: start.groups.map((group) => ({
        ...group,
        position: { x: 1.5, y: -0.5, z: 2 },
      })),
      parts: start.parts.map((part) =>
        part.id === SIGN_ID
          ? {
              ...part,
              position: { x: 0.75, y: 0.25, z: -1.5 },
            }
          : part,
      ),
    }
    const joined = joinParts(moved, [WALL_ID, SIGN_ID], SIGN_ID)

    const json = parseGlb(await exportProjectGlb(joined))

    expect(json.asset.version).toBe('2.0')
    expect(json.meshes).toHaveLength(1)
    expect(json.images).toHaveLength(1)
    expect(
      json.nodes.map((node: Record<string, any>) => node.name),
    ).toContain('Sign')

    const groupNode = json.nodes.find(
      (node: Record<string, any>) => node.name === 'Building',
    )
    const signNode = json.nodes.find(
      (node: Record<string, any>) => node.name === 'Sign',
    )
    expect(nodeTranslation(groupNode)[0]).toBeCloseTo(1.5, 5)
    expect(nodeTranslation(groupNode)[1]).toBeCloseTo(-0.5, 5)
    expect(nodeTranslation(groupNode)[2]).toBeCloseTo(2, 5)
    expect(nodeTranslation(signNode)[0]).toBeCloseTo(0.75, 5)
    expect(nodeTranslation(signNode)[1]).toBeCloseTo(0.25, 5)
    expect(nodeTranslation(signNode)[2]).toBeCloseTo(-1.5, 5)
  })
})
