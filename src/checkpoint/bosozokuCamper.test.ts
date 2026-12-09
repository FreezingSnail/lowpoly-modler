/**
 * End-to-end checkpoint for the real Bosozoku Camper sheet workflow.
 *
 * The fixture is the actual ComfyRV export (glTF + BIN + two source PNGs). The
 * test imports it through the production intake, exercises Paint discovery,
 * Simplify Model with hidden/locked scope, overflow/retry atomicity, one-step
 * undo, archive save/reopen, editable sheet UVs, and one-image GLB export.
 *
 * Deterministic and headless: no browser, network, or temp files.
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { fillFaceInDocument } from '../paint/fillFace'
import { PACK_SHEET_SOURCE_NAME } from '../paint/packTextureSheet'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import {
  appendImportedModel,
  importModelFiles,
  type ImportedModel,
} from '../import/modelImport'
import type { GltfImportFile } from '../import/gltfImport'
import { planImportedModel } from '../import/simplifyImport'
import { runSimplifyModelAction } from '../editor/simplifyModelAction'
import {
  texturePageLabels,
  texturePagesForPart,
} from '../ui/textureCanvasGeometry'

const FIXTURE_ROOT = new URL(
  '../import/fixtures/bosozoku-camper/',
  import.meta.url,
)
const SIDE_NAME = 'bosozoku-camper-side'
const FRONT_NAME = 'bosozoku-camper-front'
const SIDE_SIZE = { width: 512, height: 256 }
const FRONT_SIZE = { width: 256, height: 128 }
const NEUTRAL: Rgba = [200, 200, 200, 255]

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(name, FIXTURE_ROOT)))
}

function fixtureFile(name: string): GltfImportFile {
  const bytes = fixtureBytes(name)
  return {
    name,
    size: bytes.byteLength,
    type: name.endsWith('.png') ? 'image/png' : undefined,
    arrayBuffer: async () => bytes.slice().buffer,
  }
}

function camperFiles(): GltfImportFile[] {
  return [
    fixtureFile('bosozoku-camper.gltf'),
    fixtureFile('bosozoku-camper.bin'),
    fixtureFile('bosozoku-camper-side.png'),
    fixtureFile('bosozoku-camper-front.png'),
  ]
}

async function importCamper(prefix: string): Promise<ImportedModel> {
  const result = await importModelFiles(camperFiles(), { idPrefix: prefix })
  if (!result.ok) {
    throw new Error(
      `camper import failed: ${result.errors
        .map((error) => `${error.code}: ${error.message}`)
        .join('; ')}`,
    )
  }
  return result.model
}

function emptyProject(name: string): ProjectDocument {
  return createProject({ id: 'project-checkpoint', name })
}

function withCamper(model: ImportedModel): ProjectDocument {
  return appendImportedModel(emptyProject('Bosozoku checkpoint'), model)
}

function faceCount(document: ProjectDocument): number {
  return document.parts.reduce(
    (total, part) => total + part.mesh.faces.length,
    0,
  )
}

function mappedFaces(document: ProjectDocument): MappedFace[] {
  const faces: MappedFace[] = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) {
        faces.push(face as MappedFace)
      }
    }
  }
  return faces
}

function textureById(
  document: ProjectDocument,
  id: string,
): TextureRecord {
  const texture = document.textures.find((candidate) => candidate.id === id)
  if (texture === undefined) {
    throw new Error(`missing texture ${id}`)
  }
  return texture
}

function solidPart(document: ProjectDocument): PartRecord {
  const part = document.parts.find((candidate) =>
    candidate.mesh.faces.every((face) => face.textureId === null),
  )
  if (part === undefined) {
    throw new Error('camper has no all-solid part')
  }
  return part
}

function mappedPart(document: ProjectDocument): PartRecord {
  const part = document.parts.find((candidate) =>
    candidate.mesh.faces.some((face) => face.textureId !== null),
  )
  if (part === undefined) {
    throw new Error('camper has no mapped part')
  }
  return part
}

function pixelAt(
  texture: TextureRecord,
  x: number,
  y: number,
): number[] {
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

function clampPixel(texture: TextureRecord, x: number, y: number): number[] {
  const clampedX = Math.min(texture.width - 1, Math.max(0, x))
  const clampedY = Math.min(texture.height - 1, Math.max(0, y))
  return pixelAt(texture, clampedX, clampedY)
}

function sampleTexture(
  texture: TextureRecord,
  sourceX: number,
  sourceY: number,
): number[] {
  return clampPixel(texture, sourceX, sourceY)
}

function sha256(bytes: Uint8Array | ArrayBuffer): string {
  return createHash('sha256')
    .update(
      bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes,
    )
    .digest('hex')
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Deterministic document identity: records in order plus texture pixel hashes. */
function documentFingerprint(document: ProjectDocument): string {
  return sha256(
    new TextEncoder().encode(
      canonicalJson({
        id: document.id,
        name: document.name,
        groups: document.groups,
        parts: document.parts,
        textures: document.textures.map((texture) => ({
          ...texture,
          pixels: sha256(texture.pixels),
        })),
      }),
    ),
  )
}

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): GlbChunks {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(bytes).replace(/\0+$/u, ''),
      ) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = bytes
    }
    offset = start + length
  }
  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }
  return { json, bin }
}

function imageBytes(
  json: Record<string, any>,
  bin: Uint8Array,
  index: number,
): Uint8Array {
  const view = json.bufferViews[json.images[index].bufferView]
  const start = view.byteOffset ?? 0
  return bin.subarray(start, start + view.byteLength)
}

/** Minimal image surface used only by GLTFExporter's DataTexture path. */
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

function stubLoaderGlobals(): void {
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal(
    'createImageBitmap',
    async () => ({ width: 1, height: 1, close: () => {} }),
  )
}

beforeAll(stubLoaderGlobals)

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('Bosozoku Camper sheet checkpoint', () => {
  it('imports the real 48-part model and exposes both source images in Paint', async () => {
    const model = await importCamper('checkpoint-import')
    const document = withCamper(model)

    expect(model.sceneStats.nodeCount).toBeGreaterThanOrEqual(48)
    expect(model.parts).toHaveLength(48)
    expect(model.groups).toHaveLength(4)
    expect(faceCount(document)).toBe(1136)
    expect(mappedFaces(document)).toHaveLength(14)

    const side = document.textures.find(
      (texture) => texture.source?.name === SIDE_NAME,
    )
    const front = document.textures.find(
      (texture) => texture.source?.name === FRONT_NAME,
    )
    expect(side).toMatchObject({
      width: SIDE_SIZE.width,
      height: SIDE_SIZE.height,
      kind: 'imported',
      source: { wrap: 'clamp' },
    })
    expect(front).toMatchObject({
      width: FRONT_SIZE.width,
      height: FRONT_SIZE.height,
      kind: 'imported',
      source: { wrap: 'clamp' },
    })
    const decodedSide = decodePng(fixtureBytes('bosozoku-camper-side.png'))
    const decodedFront = decodePng(fixtureBytes('bosozoku-camper-front.png'))
    expect(side!.pixels).toEqual(new Uint8Array(decodedSide.data))
    expect(front!.pixels).toEqual(new Uint8Array(decodedFront.data))

    // Select an unrelated all-solid part: both imported images stay visible.
    const unrelated = solidPart(document)
    const pages = texturePagesForPart(document, unrelated.id)
    const labels = texturePageLabels(pages)
    expect(labels).toContain(SIDE_NAME)
    expect(labels).toContain(FRONT_NAME)
    expect(pages.map((page) => page.id)).toEqual(
      expect.arrayContaining([side!.id, front!.id]),
    )
  })

  it('simplifies the whole camper onto one exact sheet and keeps islands independent', async () => {
    const model = await importCamper('checkpoint-simplify')
    const start = withCamper(model)
    const side = textureById(
      start,
      start.textures.find(
        (texture) => texture.source?.name === SIDE_NAME,
      )!.id,
    )
    const front = textureById(
      start,
      start.textures.find(
        (texture) => texture.source?.name === FRONT_NAME,
      )!.id,
    )
    const beforeFaces = new Map(
      mappedFaces(start).map((face) => [face.id, face]),
    )
    const startFingerprint = documentFingerprint(start)

    const session = new EditorSession(start)
    const action = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })

    expect(action.applied).toBe(true)
    expect(action.failure).toBeNull()
    expect(action.scopePartIds).toHaveLength(48)
    expect(action.result?.removedFaces).toBeGreaterThan(0)
    const report = action.report!
    const mergedDocument = action.result!.document
    expect(faceCount(start)).toBe(1136)
    expect(faceCount(mergedDocument)).toBeLessThan(faceCount(start))
    expect(report.inScopeFaces).toBe(faceCount(mergedDocument))
    expect(report.solidIslands).toBe(
      mergedDocument.parts.reduce(
        (total, part) =>
          total +
          part.mesh.faces.filter((face) => face.textureId === null).length,
        0,
      ),
    )
    expect(report.mappedFaces).toBe(mappedFaces(mergedDocument).length)
    expect(report.width).toBeGreaterThanOrEqual(SIDE_SIZE.width)
    expect(report.height).toBeGreaterThanOrEqual(SIDE_SIZE.height)
    expect([512, 1024, 2048, 4096]).toContain(report.width)
    expect([256, 512, 1024, 2048, 4096]).toContain(report.height)
    expect(report.removedTextureIds).toEqual(
      expect.arrayContaining([side.id, front.id]),
    )

    const simplified = session.document
    const sheet = textureById(simplified, report.sheetTextureId)
    expect(sheet).toMatchObject({
      kind: 'imported',
      width: report.width,
      height: report.height,
      source: {
        name: PACK_SHEET_SOURCE_NAME,
        width: report.width,
        height: report.height,
        wrap: 'clamp',
      },
    })
    expect(simplified.textures).toHaveLength(1)
    expect(mappedFaces(simplified)).toHaveLength(report.inScopeFaces)

    const sourceTextures = new Map([
      [side.id, side],
      [front.id, front],
    ])

    // Exact 1:1 source pixels, including clamp-to-edge replication outside
    // the source image, and exact translated UV pixel coordinates.
    for (const region of report.regions) {
      if (region.kind === 'source') {
        const source = sourceTextures.get(region.textureId!)
        expect(source).toBeDefined()
        const sourceRect = region.sourceRect!
        const sheetRect = region.sheetRect
        expect(sheetRect.width).toBe(sourceRect.width)
        expect(sheetRect.height).toBe(sourceRect.height)
        for (let y = 0; y < sheetRect.height; y += 1) {
          for (let x = 0; x < sheetRect.width; x += 1) {
            const expected = sampleTexture(
              source!,
              sourceRect.x + x,
              sourceRect.y + y,
            )
            expect(
              pixelAt(sheet, sheetRect.x + x, sheetRect.y + y),
            ).toEqual(expected)
          }
        }

        for (const faceId of region.faceIds) {
          const after = mappedFaces(simplified).find(
            (face) => face.id === faceId,
          )!
          const before = beforeFaces.get(faceId)
          const afterPixels = after.uvs.map((uv) => ({
            x: uv.u * sheet.width,
            y: uv.v * sheet.height,
          }))
          for (const point of afterPixels) {
            expect(point.x).toBeGreaterThanOrEqual(sheetRect.x)
            expect(point.x).toBeLessThanOrEqual(
              sheetRect.x + sheetRect.width,
            )
            expect(point.y).toBeGreaterThanOrEqual(sheetRect.y)
            expect(point.y).toBeLessThanOrEqual(
              sheetRect.y + sheetRect.height,
            )
          }
          if (before !== undefined) {
            const sourcePixels = before.uvs.map((uv) => ({
              x: uv.u * source!.width,
              y: uv.v * source!.height,
            }))
            const afterById = new Map(
              after.uvs.map((uv, index) => [
                after.vertexIds[index],
                {
                  x: uv.u * sheet.width,
                  y: uv.v * sheet.height,
                },
              ]),
            )
            before.vertexIds.forEach((vertexId, index) => {
              const mapped = afterById.get(vertexId)
              if (mapped === undefined) {
                return
              }
              expect(mapped.x).toBeCloseTo(
                sourcePixels[index].x +
                  sheetRect.x -
                  region.sourceRect!.x,
                9,
              )
              expect(mapped.y).toBeCloseTo(
                sourcePixels[index].y +
                  sheetRect.y -
                  region.sourceRect!.y,
                9,
              )
            })
          }
        }
      } else {
        // One independent 32 px interior island per formerly solid face.
        expect(region.sheetRect.width).toBe(32)
        expect(region.sheetRect.height).toBe(32)
        const face = mappedFaces(simplified).find(
          (candidate) => candidate.id === region.faceIds[0],
        )!
        const faceRect = region.sheetRect
        for (const uv of face.uvs) {
          const x = uv.u * sheet.width
          const y = uv.v * sheet.height
          expect(x).toBeGreaterThanOrEqual(faceRect.x)
          expect(x).toBeLessThanOrEqual(faceRect.x + faceRect.width)
          expect(y).toBeGreaterThanOrEqual(faceRect.y)
          expect(y).toBeLessThanOrEqual(faceRect.y + faceRect.height)
        }
        // Gutter is the base colour and cannot bleed from a neighbour.
        for (let x = faceRect.x - 1; x <= faceRect.x + faceRect.width; x += 1) {
          expect(pixelAt(sheet, x, faceRect.y - 1)).toEqual(
            Array.from(face.baseColor),
          )
          expect(pixelAt(sheet, x, faceRect.y + faceRect.height)).toEqual(
            Array.from(face.baseColor),
          )
        }
      }
    }

    // Solid interiors and their gutters do not overlap each other.
    const solidRects = report.regions
      .filter((region) => region.kind === 'solid')
      .map((region) => region.sheetRect)
    for (let a = 0; a < solidRects.length; a += 1) {
      for (let b = a + 1; b < solidRects.length; b += 1) {
        const left = solidRects[a]
        const right = solidRects[b]
        const overlaps =
          left.x < right.x + right.width &&
          right.x < left.x + left.width &&
          left.y < right.y + right.height &&
          right.y < left.y + left.height
        expect(overlaps).toBe(false)
      }
    }

    // Painting one former solid island cannot touch its neighbours.
    const solidReport = report.regions.find(
      (region) => region.kind === 'solid',
    )!
    const neighbourReport = report.regions.find(
      (region) =>
        region.kind === 'solid' && region !== solidReport,
    )!
    const painted = fillFaceInDocument(
      simplified,
      solidReport.faceIds[0],
      [255, 0, 0, 255],
    )
    const paintedSheet = textureById(painted, report.sheetTextureId)
    expect(painted).not.toBe(simplified)
    expect(
      pixelAt(paintedSheet, neighbourReport.sheetRect.x + 16, neighbourReport.sheetRect.y + 16),
    ).toEqual(
      pixelAt(sheet, neighbourReport.sheetRect.x + 16, neighbourReport.sheetRect.y + 16),
    )
    let changedOutside = 0
    for (let offset = 0; offset < sheet.pixels.length; offset += 4) {
      if (
        paintedSheet.pixels[offset] === sheet.pixels[offset] &&
        paintedSheet.pixels[offset + 1] === sheet.pixels[offset + 1] &&
        paintedSheet.pixels[offset + 2] === sheet.pixels[offset + 2] &&
        paintedSheet.pixels[offset + 3] === sheet.pixels[offset + 3]
      ) {
        continue
      }
      const pixel = offset / 4
      const x = pixel % sheet.width
      const y = Math.floor(pixel / sheet.width)
      const inside =
        x >= solidReport.sheetRect.x &&
        x < solidReport.sheetRect.x + solidReport.sheetRect.width &&
        y >= solidReport.sheetRect.y &&
        y < solidReport.sheetRect.y + solidReport.sheetRect.height
      if (!inside) {
        changedOutside += 1
      }
    }
    expect(changedOutside).toBe(0)

    // Exactly one undo restores the imported document byte-for-byte.
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(documentFingerprint(session.document)).toBe(startFingerprint)
    expect(session.document.textures).toEqual(start.textures)
    expect(sha256(session.document.textures[0].pixels)).toBe(
      sha256(side.pixels),
    )
    expect(sha256(session.document.textures[1].pixels)).toBe(
      sha256(front.pixels),
    )
  })

  it('scopes out hidden and locked parts and leaves their textures untouched', async () => {
    const model = await importCamper('checkpoint-scope')
    const start = withCamper(model)
    const hidden = mappedPart(start)
    const locked = solidPart(start)
    const hiddenBefore = start.parts.find(
      (part) => part.id === hidden.id,
    )!
    const lockedBefore = start.parts.find(
      (part) => part.id === locked.id,
    )!
    const hiddenTextures = new Set(
      hiddenBefore.mesh.faces
        .map((face) => face.textureId)
        .filter((id): id is string => id !== null),
    )
    const session = new EditorSession(start)

    const action = runSimplifyModelAction({
      session,
      viewState: createPartViewState({
        hiddenPartIds: [hidden.id],
        lockedPartIds: [locked.id],
      }),
    })

    expect(action.applied).toBe(true)
    expect(action.scopePartIds).not.toContain(hidden.id)
    expect(action.scopePartIds).not.toContain(locked.id)
    const after = session.document
    expect(after.parts.find((part) => part.id === hidden.id)).toBe(
      hiddenBefore,
    )
    expect(after.parts.find((part) => part.id === locked.id)).toBe(
      lockedBefore,
    )
    for (const textureId of hiddenTextures) {
      expect(textureById(after, textureId)).toBe(
        textureById(start, textureId),
      )
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('fails overflow without any change and succeeds on a smaller-island retry', async () => {
    const model = await importCamper('checkpoint-overflow')
    const start = withCamper(model)
    const session = new EditorSession(start)
    const revision = session.revision
    const fingerprint = documentFingerprint(start)

    const overflow = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options: { maxPixels: 1_000_000 },
    })

    expect(overflow.applied).toBe(false)
    expect(overflow.failure?.code).toBe('overflow')
    expect(overflow.failure).toMatchObject({
      required: expect.objectContaining({
        width: expect.any(Number),
        height: expect.any(Number),
      }),
      limits: { maxPixels: 1_000_000 },
    })
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)
    expect(documentFingerprint(session.document)).toBe(fingerprint)

    const retry = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options: { maxPixels: 1_000_000, solidIslandSize: 16 },
    })
    expect(retry.applied).toBe(true)
    expect(retry.failure).toBeNull()
    expect(retry.report!.width * retry.report!.height).toBeLessThanOrEqual(
      1_000_000,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('simplifies only incoming parts with Simplify on Import as one undo step', async () => {
    const model = await importCamper('checkpoint-import-simplify')
    const basePart = createPart({
      id: 'base-part',
      name: 'Base painted panel',
      mesh: {
        vertices: [
          { id: 'base-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'base-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'base-c', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: 'base-face',
            vertexIds: ['base-a', 'base-b', 'base-c'],
            baseColor: NEUTRAL,
            textureId: 'base-texture',
            slot: 0,
            uvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 0, v: 1 },
            ],
          },
        ],
      },
    })
    const baseTexture: TextureRecord = {
      id: 'base-texture',
      ownerPartId: basePart.id,
      width: 2,
      height: 2,
      pixels: new Uint8Array([
        10, 20, 30, 255,
        40, 50, 60, 255,
        70, 80, 90, 255,
        100, 110, 120, 255,
      ]),
    }
    const baseProject = createProject({
      id: 'project-import-scope',
      name: 'Import scope',
      parts: [basePart],
      textures: [baseTexture],
    })
    const session = new EditorSession(baseProject)
    const baseNode = session.document.parts[0]

    const plan = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: true,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(true)
    expect(plan.merge?.removedFaces).toBeGreaterThan(0)
    const mergedScopeFaces = plan
      .merge!.document.parts.filter((part) =>
        plan.scopePartIds.includes(part.id),
      )
      .reduce((total, part) => total + part.mesh.faces.length, 0)
    expect(plan.report?.inScopeFaces).toBe(mergedScopeFaces)

    expect(session.apply(() => plan.document)).toBe(true)
    const after = session.document
    expect(after.parts[0]).toBe(baseNode)
    expect(after.textures.find((texture) => texture.id === 'base-texture')).toBe(
      baseTexture,
    )
    const importedParts = after.parts.filter((part) =>
      plan.scopePartIds.includes(part.id),
    )
    expect(importedParts).toHaveLength(48)
    const sheetId = plan.report!.sheetTextureId
    for (const part of importedParts) {
      for (const face of part.mesh.faces) {
        expect(face.textureId).toBe(sheetId)
      }
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseProject)
  })

  it('saves, reopens and keeps the packed sheet editable with exact pixels and UVs', async () => {
    const model = await importCamper('checkpoint-archive')
    const start = withCamper(model)
    const session = new EditorSession(start)
    const action = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(action.applied).toBe(true)
    const saved = session.document
    const archive = encodeProjectArchive(saved)
    const reopened = decodeProjectArchive(archive)

    expect(documentFingerprint(reopened)).toBe(documentFingerprint(saved))
    expect(reopened.parts).toEqual(saved.parts)
    expect(reopened.textures).toHaveLength(1)
    const savedSheet = textureById(
      saved,
      action.report!.sheetTextureId,
    )
    const reopenedSheet = textureById(
      reopened,
      action.report!.sheetTextureId,
    )
    expect(reopenedSheet.width).toBe(savedSheet.width)
    expect(reopenedSheet.height).toBe(savedSheet.height)
    expect(reopenedSheet.pixels).toEqual(savedSheet.pixels)
    expect(reopenedSheet.source).toEqual(savedSheet.source)
    expect(sha256(reopenedSheet.pixels)).toBe(sha256(savedSheet.pixels))

    const pages = texturePagesForPart(
      reopened,
      reopened.parts.find((part) =>
        part.mesh.faces.every((face) => face.textureId !== null),
      )!.id,
    )
    expect(texturePageLabels(pages)).toContain(PACK_SHEET_SOURCE_NAME)
    const editable = fillFaceInDocument(
      reopened,
      mappedFaces(reopened)[0].id,
      [0, 255, 0, 255],
    )
    expect(editable).not.toBe(reopened)
    expect(sha256(editable.textures[0].pixels)).not.toBe(
      sha256(reopenedSheet.pixels),
    )
  }, 60_000)

  it('exports a simplified GLB that embeds exactly one image', async () => {
    const model = await importCamper('checkpoint-glb')
    const start = withCamper(model)
    const session = new EditorSession(start)
    const action = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(action.applied).toBe(true)
    const sheet = textureById(
      session.document,
      action.report!.sheetTextureId,
    )

    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') {
          throw new Error(`unexpected DOM element "${tag}"`)
        }
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    try {
      const glb = await exportProjectGlb(session.document)
      const { json, bin } = parseGlb(glb)
      expect(json.images).toHaveLength(1)
      expect(json.textures).toHaveLength(1)
      expect(json.images[0].mimeType).toBe('image/png')
      expect(json.textures[0].source).toBe(0)
      const textured = (json.materials as Record<string, any>[])
        .map((material) => material.pbrMetallicRoughness?.baseColorTexture)
        .filter((texture) => texture !== undefined)
      expect(textured.length).toBeGreaterThan(0)
      for (const texture of textured) {
        expect(texture.index).toBe(0)
      }

      const decoded = decodePng(imageBytes(json, bin, 0))
      expect(decoded.width).toBe(sheet.width)
      expect(decoded.height).toBe(sheet.height)
      expect(new Uint8Array(decoded.data)).toEqual(sheet.pixels)
    } finally {
      vi.unstubAllGlobals()
      stubLoaderGlobals()
    }
  }, 60_000)
})
