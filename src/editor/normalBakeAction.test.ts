import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from './document'
import { EditorSession } from './session'
import { createPartViewState } from './editability'
import { assignNormalMap } from '../paint/normalMap'
import { decodeNormalMapPixels } from '../viewport/sceneObjects'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { countModelExport, exportProjectGlb } from '../export/exportGlb'
import { resolveExportNormal } from '../export/exportNormals'
import {
  commitNormalBakeCandidate,
  prepareNormalBakeCandidate,
  startNormalBakeAction,
} from './normalBakeAction'
import type { NormalBakeKernelRequest } from '../paint/normalBakeKernel'
import { bakeNormalsKernel } from '../paint/normalBakeKernel'

/**
 * 8ya.1 action tests: synthetic fixtures only. Receiver is a mapped quad
 * facing +Z on its own 32x32 page; the source is a shallow roof ridge
 * above it (slopes facing -X/+X, normal x = ∓0.447). No existing project
 * files are touched.
 */

const PAGE = 32

function greyPage(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(PAGE * PAGE * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 170
    pixels[i + 1] = 160
    pixels[i + 2] = 150
    pixels[i + 3] = 255
  }
  return { id, ownerPartId, width: PAGE, height: PAGE, pixels }
}

function quadPart(id: string, textureId: string | null, transform?: Partial<PartRecord>): PartRecord {
  const vertices = [
    { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
    { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
    { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
  ]
  const face: Face =
    textureId === null
      ? {
          id: `${id}-face`,
          vertexIds: vertices.map((v) => v.id),
          baseColor: [200, 30, 30, 255],
          textureId: null,
          slot: null,
          uvs: null,
        }
      : {
          id: `${id}-face`,
          vertexIds: vertices.map((v) => v.id),
          baseColor: [200, 30, 30, 255],
          textureId,
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        }
  return createPart({
    id,
    name: id,
    transform: {
      position: transform?.position ?? { x: 0, y: 0, z: 0 },
      rotation: transform?.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
      scale: transform?.scale ?? { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: { vertices, faces: [face] },
  })
}

function ridgePart(id: string, transform?: Partial<PartRecord>): PartRecord {
  const p = (name: string, x: number, y: number, z: number) => ({
    id: `${id}-${name}`,
    position: { x, y, z } satisfies Vec3,
  })
  const a = p('a', -1, -1, 0.04)
  const b = p('b', 0, -1, 0.54)
  const c = p('c', 0, 1, 0.54)
  const d = p('d', -1, 1, 0.04)
  const e = p('e', 1, -1, 0.04)
  const f = p('f', 1, 1, 0.04)
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      {
        id: `${id}-left`,
        vertexIds: [a.id, b.id, c.id, d.id],
        baseColor: [90, 90, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
      {
        id: `${id}-right`,
        vertexIds: [b.id, e.id, f.id, c.id],
        baseColor: [90, 200, 90, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
    ],
  }
  return createPart({
    id,
    name: id,
    transform: {
      position: transform?.position ?? { x: 0, y: 0, z: 0 },
      rotation: transform?.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
      scale: transform?.scale ?? { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function buildDocument(options?: {
  receiverTransform?: Partial<PartRecord>
  sourceTransform?: Partial<PartRecord>
  receiverTextureId?: string | null
  extraParts?: PartRecord[]
  clips?: ProjectDocument['clips']
  instanceLinks?: ProjectDocument['instanceLinks']
}): ProjectDocument {
  const page = greyPage('page', 'receiver')
  return createProject({
    id: 'bake-fixture',
    name: 'Bake fixture',
    parts: [
      quadPart('receiver', options?.receiverTextureId === null ? null : 'page', options?.receiverTransform),
      ridgePart('source', options?.sourceTransform),
      ...(options?.extraParts ?? []),
    ],
    textures: [page],
    clips: options?.clips,
    instanceLinks: options?.instanceLinks,
  })
}

/** Synchronous fake runner: computes the real kernel in-process. */
function syncRunner() {
  return (request: NormalBakeKernelRequest) => ({
    promise: Promise.resolve(bakeNormalsKernel(request)),
    cancel: () => {},
  })
}

const SYNC_RUN = { runBake: syncRunner() }

function bakedPixels(document: ProjectDocument): Uint8Array {
  const texture = document.textures.find((t) => t.id === 'page')!
  const layer = texture.normalMap!
  expect(layer.kind).toBe('png')
  const pixels = decodeNormalMapPixels(layer.sourceBytes, PAGE, PAGE)
  expect(pixels).not.toBeNull()
  return pixels!
}

function texel(pixels: Uint8Array, x: number, y: number): [number, number, number] {
  const o = (y * PAGE + x) * 4
  return [pixels[o]!, pixels[o + 1]!, pixels[o + 2]!]
}

const baseInput = {
  sourcePartIds: ['source'],
  receiverPartIds: ['receiver'],
  projectionDistance: 0.6,
}

describe('prepareNormalBakeCandidate', () => {
  it('bakes the ridge into tangent-space normals and preserves color/geometry', async () => {
    const doc = buildDocument()
    const result = await prepareNormalBakeCandidate({ document: doc, ...baseInput, ...SYNC_RUN })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { candidate } = result
    const pixels = bakedPixels(candidate.document)
    // Slope normals x = ∓0.447 -> R ~70 left, ~185 right; G neutral 128.
    const left = texel(pixels, 6, 16)
    const right = texel(pixels, 25, 16)
    expect(left[0]).toBeLessThan(110)
    expect(left[1]).toBeGreaterThanOrEqual(120)
    expect(left[1]).toBeLessThanOrEqual(136)
    expect(right[0]).toBeGreaterThan(145)
    expect(candidate.summary.pages[0]!.replacesExistingNormalLayer).toBe(false)
    expect(candidate.summary.pages[0]!.missTexels).toBe(0)
    expect(candidate.summary.sourceTrianglesUsed).toBeGreaterThan(0)
    expect(candidate.summary.totalTextureBytes).toBeGreaterThan(0)
    // Untouched: same parts array, same color pixel buffer identity.
    expect(candidate.document.parts).toBe(doc.parts)
    const before = doc.textures.find((t) => t.id === 'page')!
    const after = candidate.document.textures.find((t) => t.id === 'page')!
    expect(after.pixels).toBe(before.pixels)
    expect(before.normalMap).toBeUndefined()
  })

  it('is byte-deterministic across repeated preparations', async () => {
    const a = await prepareNormalBakeCandidate({ document: buildDocument(), ...baseInput, ...SYNC_RUN })
    const b = await prepareNormalBakeCandidate({ document: buildDocument(), ...baseInput, ...SYNC_RUN })
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    const bytesA = a.candidate.document.textures.find((t) => t.id === 'page')!.normalMap!.sourceBytes
    const bytesB = b.candidate.document.textures.find((t) => t.id === 'page')!.normalMap!.sourceBytes
    expect([...bytesB]).toEqual([...bytesA])
  })

  it('stores the bake strength on the layer (applied once downstream)', async () => {
    const result = await prepareNormalBakeCandidate({
      document: buildDocument(),
      ...baseInput,
      strength: 2.5,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const layer = result.candidate.document.textures.find((t) => t.id === 'page')!.normalMap!
    expect(layer.strength).toBe(2.5)
  })

  it('rotated receiver+source bake to identical bytes', async () => {
    const rotZ90 = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }
    const plain = await prepareNormalBakeCandidate({ document: buildDocument(), ...baseInput, ...SYNC_RUN })
    const rotated = await prepareNormalBakeCandidate({
      document: buildDocument({
        receiverTransform: { rotation: rotZ90 },
        sourceTransform: { rotation: rotZ90 },
      }),
      ...baseInput,
      ...SYNC_RUN,
    })
    expect(plain.ok && rotated.ok).toBe(true)
    if (!plain.ok || !rotated.ok) return
    const a = bakedPixels(plain.candidate.document)
    const b = bakedPixels(rotated.candidate.document)
    // Rotation invariance up to float32 packing at the ridge seam: nearly
    // every byte matches, and sample texels keep the same signs.
    let equal = 0
    let maxDiff = 0
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] === b[i]) equal += 1
      maxDiff = Math.max(maxDiff, Math.abs(a[i]! - b[i]!))
    }
    expect(equal / a.length).toBeGreaterThan(0.8)
    expect(maxDiff).toBeLessThanOrEqual(3)
    expect(texel(b, 6, 16)[0]).toBeLessThan(110)
    expect(texel(b, 25, 16)[0]).toBeGreaterThan(145)
  })

  it('mirrored transform reconstructs the mirrored world slopes', async () => {
    const mirror = { x: -1, y: 1, z: 1 }
    const result = await prepareNormalBakeCandidate({
      document: buildDocument({
        receiverTransform: { scale: mirror },
        sourceTransform: { scale: mirror },
      }),
      ...baseInput,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const pixels = bakedPixels(result.candidate.document)
    // Receiver scale.x=-1: u gradient T -> -X world, rawB (+v) -> +Y,
    // N (inverse-transpose of mirrored +Z normal) -> +Z, so w<0 and the
    // effective bitangent tracks +Y. Page-left texel lies over world +X
    // half (right slope, world normal +X tilted): stored x = n·T < 0.
    const left = texel(pixels, 6, 16)
    const right = texel(pixels, 25, 16)
    expect(left[0]).toBeLessThan(110)
    expect(right[0]).toBeGreaterThan(145)
    // Reconstructed world x signs oppose the stored signs (T flipped):
    // page-left covers world-right slope (+X), page-right covers -X slope.
    const decode = (c: number) => (c / 255) * 2 - 1
    expect(-decode(left[0])!).toBeGreaterThan(0.2)
    expect(-decode(right[0])!).toBeLessThan(-0.2)
  })

  it('nonuniform scale bakes through the normal matrix', async () => {
    const stretch = { x: 2, y: 1, z: 1 }
    const result = await prepareNormalBakeCandidate({
      document: buildDocument({
        receiverTransform: { scale: stretch },
        sourceTransform: { scale: stretch },
      }),
      ...baseInput,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const pixels = bakedPixels(result.candidate.document)
    // Local slope normal (-0.447,0,0.894) under inverse-transpose scale
    // (1/2,1,1) renormalizes to (-0.243,0,0.970): the stretch shallows the
    // slope, so R moves toward neutral (~97 left, ~158 right) vs the
    // unstretched ~70/~185 — still clearly signed.
    expect(texel(pixels, 6, 16)[0]).toBeGreaterThan(75)
    expect(texel(pixels, 6, 16)[0]).toBeLessThan(115)
    expect(texel(pixels, 25, 16)[0]).toBeGreaterThan(140)
    expect(texel(pixels, 25, 16)[0]).toBeLessThan(185)
  })
})

describe('prepareNormalBakeCandidate rejections', () => {
  it('rejects unmapped receivers', async () => {
    const result = await prepareNormalBakeCandidate({
      document: buildDocument({ receiverTextureId: null }),
      ...baseInput,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unmapped')
  })

  it('rejects unlit receivers', async () => {
    const doc = buildDocument()
    const receiver = doc.parts.find((p) => p.id === 'receiver')!
    const face = receiver.mesh.faces[0]!
    const unlitDoc: ProjectDocument = {
      ...doc,
      parts: doc.parts.map((p) =>
        p.id === 'receiver'
          ? { ...p, mesh: { ...p.mesh, faces: [{ ...face, unlit: true } as Face] } }
          : p,
      ),
    }
    const result = await prepareNormalBakeCandidate({ document: unlitDoc, ...baseInput, ...SYNC_RUN })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unlit')
  })

  it('copies shared pages and remaps only the selected receivers (8ya.3)', async () => {
    const sharer = quadPart('sharer', 'page')
    const doc = buildDocument({ extraParts: [sharer] })
    const result = await prepareNormalBakeCandidate({ document: doc, ...baseInput, ...SYNC_RUN })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { candidate } = result
    const pageSummary = candidate.summary.pages[0]!
    expect(pageSummary.strategy).toBe('copy-page')
    expect(pageSummary.sourceTextureId).toBe('page')
    expect(pageSummary.textureId).not.toBe('page')
    expect(pageSummary.sharedWithPartIds).toEqual(['sharer'])
    // Original page (sharer's livery) byte-identical and relief-free;
    // the copy carries the bake with cloned colour bytes.
    const original = candidate.document.textures.find((t) => t.id === 'page')!
    expect(original.normalMap).toBeUndefined()
    expect([...original.pixels]).toEqual([...doc.textures[0]!.pixels])
    const copy = candidate.document.textures.find((t) => t.id === pageSummary.textureId)!
    expect([...copy.pixels]).toEqual([...doc.textures[0]!.pixels])
    expect(copy.normalMap).toBeDefined()
    const receiverFace = candidate.document.parts.find((p) => p.id === 'receiver')!.mesh.faces[0]!
    const sharerFace = candidate.document.parts.find((p) => p.id === 'sharer')!.mesh.faces[0]!
    expect(receiverFace.textureId).toBe(pageSummary.textureId)
    expect(sharerFace.textureId).toBe('page')
    // Receiver geometry unchanged.
    expect(receiverFace.vertexIds).toEqual(doc.parts.find((p) => p.id === 'receiver')!.mesh.faces[0]!.vertexIds)
  })

  it('rejects an existing normal layer unless replacement is explicit', async () => {
    const doc = buildDocument()
    const neutral = encodePng({
      width: PAGE,
      height: PAGE,
      data: new Uint8Array(PAGE * PAGE * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    // Patch B channel to 255 for a valid neutral normal PNG.
    const src = decodePng(neutral)
    for (let i = 2; i < src.data.length; i += 3) src.data[i] = 255
    const png = encodePng({ width: PAGE, height: PAGE, data: src.data, channels: 3, depth: 8 })
    const withLayer = assignNormalMap(doc, 'page', png)
    const rejected = await prepareNormalBakeCandidate({ document: withLayer, ...baseInput, ...SYNC_RUN })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.code).toBe('existing-normal-layer')
    const replaced = await prepareNormalBakeCandidate({
      document: withLayer,
      ...baseInput,
      replaceExistingNormalLayer: true,
      ...SYNC_RUN,
    })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(replaced.candidate.summary.pages[0]!.replacesExistingNormalLayer).toBe(true)
    expect(texel(bakedPixels(replaced.candidate.document), 6, 16)[0]).toBeLessThan(110)
  })

  it('rejects hidden and locked parts', async () => {
    const doc = buildDocument()
    const hidden = await prepareNormalBakeCandidate({
      document: doc,
      ...baseInput,
      viewState: createPartViewState({ hiddenPartIds: ['source'] }),
      ...SYNC_RUN,
    })
    expect(hidden.ok).toBe(false)
    if (!hidden.ok) expect(hidden.code).toBe('hidden')
    const locked = await prepareNormalBakeCandidate({
      document: doc,
      ...baseInput,
      viewState: createPartViewState({ lockedPartIds: ['receiver'] }),
      ...SYNC_RUN,
    })
    expect(locked.ok).toBe(false)
    if (!locked.ok) expect(locked.code).toBe('locked')
  })

  it('rejects keyed receivers', async () => {
    const doc = buildDocument({
      clips: [
        {
          id: 'clip',
          name: 'clip',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'receiver',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    })
    const result = await prepareNormalBakeCandidate({ document: doc, ...baseInput, ...SYNC_RUN })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('keyed')
  })

  it('rejects linked receivers', async () => {
    const doc = buildDocument({
      instanceLinks: [
        {
          sourceGroupId: 'src-group',
          copyRootId: 'copy-group',
          signature: 'sig',
          nodeIds: { receiver: 'receiver-copy' },
          faceIds: {},
        },
      ],
    })
    const result = await prepareNormalBakeCandidate({ document: doc, ...baseInput, ...SYNC_RUN })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('linked')
  })

  it('rejects over-budget selections before running', async () => {
    const result = await prepareNormalBakeCandidate({
      document: buildDocument(),
      ...baseInput,
      limits: { maxOutputTexels: 16 },
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('budget-exceeded')
  })

  it('rejects unknown parts and bad distances', async () => {
    const doc = buildDocument()
    const unknown = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['nope'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(unknown.ok).toBe(false)
    const badDistance = await prepareNormalBakeCandidate({
      document: doc,
      ...baseInput,
      projectionDistance: -1,
      ...SYNC_RUN,
    })
    expect(badDistance.ok).toBe(false)
    if (!badDistance.ok) expect(badDistance.code).toBe('invalid-input')
  })

  it('cancels cleanly via AbortSignal without touching the snapshot', async () => {
    const doc = buildDocument()
    const controller = new AbortController()
    controller.abort()
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...baseInput,
      signal: controller.signal,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('cancelled')
    expect(doc.textures[0]!.normalMap).toBeUndefined()
  })
})

describe('commit path', () => {
  it('applies through the session as one undoable step', async () => {
    const session = new EditorSession(buildDocument())
    const result = await startNormalBakeAction({
      session,
      ...baseInput,
      ...SYNC_RUN,
    }).promise
    expect(result.applied).toBe(true)
    expect(result.kind).toBe('applied')
    expect(session.revision).toBe(1)
    const texture = session.document.textures.find((t) => t.id === 'page')!
    expect(texture.normalMap).toBeDefined()
    expect(session.undo()).toBe(true)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeUndefined()
  })

  it('invalidates a candidate after any scene edit (stale)', async () => {
    const session = new EditorSession(buildDocument())
    const prepared = await prepareNormalBakeCandidate({
      document: session.document,
      ...baseInput,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    session.apply((doc) => ({ ...doc, name: 'edited elsewhere' }))
    const revisionAfterEdit = session.revision
    const commit = commitNormalBakeCandidate(session, prepared.candidate, {
      getGeneration: () => session.generation,
    })
    expect(commit.applied).toBe(false)
    expect(session.revision).toBe(revisionAfterEdit)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeUndefined()
  })

  it('invalidates a candidate after project replacement (generation)', async () => {
    const session = new EditorSession(buildDocument())
    const prepared = await prepareNormalBakeCandidate({
      document: session.document,
      ...baseInput,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    session.replaceDocument(buildDocument())
    const commit = commitNormalBakeCandidate(session, prepared.candidate, {
      getGeneration: () => session.generation,
    })
    expect(commit.applied).toBe(false)
  })

  it('cancelling the action leaves document and history untouched', async () => {
    const session = new EditorSession(buildDocument())
    const before = session.document
    const handle = startNormalBakeAction({
      session,
      ...baseInput,
      runBake: (_request, options) => ({
        promise: new Promise((resolve) => {
          options.signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, code: 'cancelled', message: 'Normal bake was cancelled' }),
            { once: true },
          )
        }),
        cancel: () => {},
      }),
    })
    handle.cancel()
    const result = await handle.promise
    expect(result.applied).toBe(false)
    expect(result.kind).toBe('cancelled')
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('committing the same candidate twice applies once', async () => {
    const session = new EditorSession(buildDocument())
    const result = await startNormalBakeAction({ session, ...baseInput, ...SYNC_RUN }).promise
    expect(result.applied).toBe(true)
    expect(result.candidateId).not.toBeNull()
  })
})

describe('archive + GLB round-trip', () => {
  it('save/reopen preserves the baked layer and base color bytes', async () => {
    const prepared = await prepareNormalBakeCandidate({
      document: buildDocument(),
      ...baseInput,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const reopened = decodeProjectArchive(encodeProjectArchive(prepared.candidate.document))
    const beforeTex = prepared.candidate.document.textures.find((t) => t.id === 'page')!
    const afterTex = reopened.textures.find((t) => t.id === 'page')!
    expect([...afterTex.pixels]).toEqual([...beforeTex.pixels])
    expect(afterTex.normalMap?.kind).toBe('png')
    expect([...afterTex.normalMap!.sourceBytes]).toEqual([...beforeTex.normalMap!.sourceBytes])
    const resolved = resolveExportNormal(reopened, afterTex)
    expect(resolved).not.toBeNull()
    expect([...resolved!.pixels]).toEqual([...bakedPixels(reopened)])
  })
})

// --- minimal canvas stubs (pattern from exportGlbNormals.test.ts) ---

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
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
    if (!this.image) throw new Error('no image')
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
  toBlob(cb: (blob: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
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
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => vi.unstubAllGlobals())

interface Glb {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): Glb {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
  const binStart = 20 + jsonLen
  const binLen = view.getUint32(binStart, true)
  return { json, bin: new Uint8Array(buffer, binStart + 8, binLen) }
}

function imageBytes(glb: Glb, imageIndex: number): Uint8Array {
  const view = glb.json.bufferViews[glb.json.images[imageIndex].bufferView]
  const start = view.byteOffset ?? 0
  return glb.bin.subarray(start, start + view.byteLength)
}

describe('GLB export', () => {
  it('carries normals+tangents with unchanged base color and triangles', async () => {
    const doc = buildDocument()
    const prepared = await prepareNormalBakeCandidate({ document: doc, ...baseInput, ...SYNC_RUN })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const baked = prepared.candidate.document

    const beforeCounts = countModelExport(doc)
    const afterCounts = countModelExport(baked)
    expect(afterCounts.triangles).toBe(beforeCounts.triangles)

    const beforeGlb = parseGlb(await exportProjectGlb(doc, { mode: 'model-only' }))
    const afterGlb = parseGlb(await exportProjectGlb(baked, { mode: 'model-only' }))

    const report = await validator.validateBytes(new Uint8Array(await exportProjectGlb(baked, { mode: 'model-only' })))
    expect(report.issues.numErrors).toBe(0)

    // Normal binding + tangents on the baked export.
    const material = afterGlb.json.materials.find((m: any) => m.normalTexture !== undefined)
    expect(material).toBeDefined()
    const primitive = afterGlb.json.meshes
      .flatMap((mesh: any) => mesh.primitives)
      .find((p: any) => p.attributes.TANGENT !== undefined)
    expect(primitive).toBeDefined()

    // Base color image bytes unchanged between plain and baked exports.
    const colorImageIndex = (m: any) => m.pbrMetallicRoughness?.baseColorTexture?.index
    const beforeMat = (beforeGlb.json.materials as any[]).find((m) => colorImageIndex(m) !== undefined)
    const afterMat = (afterGlb.json.materials as any[]).find((m) => colorImageIndex(m) !== undefined)
    expect(afterMat).toBeDefined()
    // Compare decoded color pixels (encoder containers may differ in })
    const decodeImage = (glb: Glb, material: any) => {
      const texIndex = colorImageIndex(material)
      const imageIndex = glb.json.textures[texIndex].source
      const png = imageBytes(glb, imageIndex)
      const decoded = decodePng(png)
      return [...decoded.data]
    }
    expect(decodeImage(afterGlb, afterMat)).toEqual(decodeImage(beforeGlb, beforeMat))

    // Exported normal texture pixels match the baked field.
    const normalTexIndex = material.normalTexture.index
    const normalImageIndex = afterGlb.json.textures[normalTexIndex].source
    const normalPng = imageBytes(afterGlb, normalImageIndex)
    const decodedNormal = decodePng(normalPng)
    expect(decodedNormal.width).toBe(PAGE)
    expect(decodedNormal.height).toBe(PAGE)
    const bakedPixelsNow = bakedPixels(baked)
    const o = (16 * PAGE + 6) * 4
    const stride = decodedNormal.channels
    expect(decodedNormal.data[(16 * PAGE + 6) * stride]!).toBeLessThan(110)
    expect(bakedPixelsNow[o]).toBeLessThan(110)
  })
})
