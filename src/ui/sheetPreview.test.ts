import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createProject,
  sheetLayoutDigest,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { setSheetLayoutDocument } from '../paint/sheetOps'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { DocumentScene } from '../viewport/sceneObjects'
import {
  SheetPreviewController,
  type DecodedPng,
} from './sheetPreview'
import SheetUvPanel from './SheetUvPanel'

function sheetTexture(): TextureRecord {
  const pixels = new Uint8Array(1024 * 512 * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 200
    pixels[i + 1] = 210
    pixels[i + 2] = 220
    pixels[i + 3] = 255
  }
  return {
    id: 'sheet-main',
    ownerPartId: 'part-panel',
    width: 1024,
    height: 512,
    pixels,
    kind: 'imported',
    source: {
      name: 'Main Sheet',
      uri: null,
      mimeType: 'image/png',
      width: 1024,
      height: 512,
      wrap: 'clamp',
    },
  }
}

function panelPart() {
  return createPrimitivePart({
    id: 'part-panel',
    name: 'Panel',
    kind: 'box',
    transform: createIdentityTransform(),
  })
}

function shellDocument(locked: boolean): ProjectDocument {
  const panel = panelPart()
  const mapped = {
    ...panel,
    mesh: {
      ...panel.mesh,
      faces: panel.mesh.faces.map((face) =>
        face.id === 'part-panel-face-front'
          ? {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              textureId: 'sheet-main',
              slot: 0,
              uvs: [
                { u: 0.1, v: 0.1 },
                { u: 0.9, v: 0.1 },
                { u: 0.9, v: 0.9 },
                { u: 0.1, v: 0.9 },
              ],
            }
          : face,
      ),
    },
  }
  const doc = createProject({
    parts: [mapped],
    textures: [sheetTexture()],
  })
  if (!locked) return doc
  return setSheetLayoutDocument(doc, {
    textureId: 'sheet-main',
    regions: [{ name: 'front', x: 0, y: 0, width: 100, height: 80 }],
    locked: true,
  }).document
}

function solidPng(width: number, height: number, rgb: [number, number, number]): DecodedPng {
  const pixels = new Uint8Array(width * height * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = rgb[0]
    pixels[i + 1] = rgb[1]
    pixels[i + 2] = rgb[2]
    pixels[i + 3] = 255
  }
  return { width, height, pixels }
}

// Canvas stubs for the GLB exporter (pattern from loftProfile.test.ts).
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width; this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1; height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length); copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => { this.result = buffer; this.onloadend?.() })
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})
afterAll(() => { vi.unstubAllGlobals() })

describe('SheetPreviewController', () => {
  it('wrong dimensions reject without state change', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    await expect(
      controller.start(
        doc,
        'sheet-main',
        () => Promise.resolve(solidPng(512, 512, [255, 240, 220])),
      ),
    ).rejects.toThrow(/dimension/i)
    expect(controller.preview).toBeNull()
    controller.dispose()
  })

  it('unlocked/no-layout texture cannot start a preview', async () => {
    const doc = shellDocument(false)
    const controller = new SheetPreviewController()
    await expect(
      controller.start(
        doc,
        'sheet-main',
        () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
      ),
    ).rejects.toThrow(/lock/i)
    expect(controller.preview).toBeNull()
    controller.dispose()
  })

  it('start pins digest; cancel resets and disposes', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    const disposeSpy = vi.spyOn(THREE.Texture.prototype, 'dispose')
    const state = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(state).not.toBeNull()
    expect(state!.textureId).toBe('sheet-main')
    expect(state!.digest).toBe(sheetLayoutDigest(doc, 'sheet-main'))
    const firstTexture = state!.texture
    controller.cancel()
    expect(controller.preview).toBeNull()
    expect(disposeSpy).toHaveBeenCalled()
    disposeSpy.mockRestore()
    void firstTexture
    controller.dispose()
  })

  it('stale decode race: slow A then fast B — only B applies, A ignored', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    let resolveA: (v: DecodedPng) => void = () => {}
    const promiseA = new Promise<DecodedPng>((resolve) => {
      resolveA = resolve
    })
    const startedA = controller.start(doc, 'sheet-main', () => promiseA)
    const stateB = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [170, 200, 160])),
    )
    expect(stateB).not.toBeNull()
    resolveA(solidPng(1024, 512, [255, 240, 220]))
    const resultA = await startedA
    expect(resultA).toBeNull()
    // B still active (sage), A completion did not replace it.
    expect(controller.preview).toBe(stateB)
    expect(controller.preview!.label).toContain('sage')
    controller.dispose()
  })

  it('switching previews replaces override and disposes the old texture', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    const disposeSpy = vi.spyOn(THREE.Texture.prototype, 'dispose')
    const cream = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    const sage = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [170, 200, 160])),
    )
    expect(cream).not.toBeNull()
    expect(sage).not.toBeNull()
    expect(controller.preview).toBe(sage)
    expect(disposeSpy).toHaveBeenCalled()
    disposeSpy.mockRestore()
    controller.dispose()
  })

  it('layout drift resets with notice; generation/link reset triggers work', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    const state = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(state).not.toBeNull()

    // Same doc: no drift.
    expect(controller.checkDrift(doc)).toBe(false)
    expect(controller.preview).not.toBeNull()

    // Drifted doc (uv moved): reset + notice.
    const drifted: ProjectDocument = {
      ...doc,
      parts: doc.parts.map((part) =>
        part.id === 'part-panel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === 'part-panel-face-front' && face.textureId !== null
                    ? {
                        ...face,
                        uvs: face.uvs.map((uv) => ({ u: uv.u + 0.01, v: uv.v })),
                      }
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    expect(controller.checkDrift(drifted)).toBe(true)
    expect(controller.preview).toBeNull()
    expect(controller.notice).toMatch(/layout changed/i)

    // Restart, then generation reset.
    const again = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(again).not.toBeNull()
    controller.resetForReplacement()
    expect(controller.preview).toBeNull()

    // Restart, then link-change reset for the previewed texture only.
    const third = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(third).not.toBeNull()
    controller.resetForLinkChange('other-texture')
    expect(controller.preview).not.toBeNull()
    controller.resetForLinkChange('sheet-main')
    expect(controller.preview).toBeNull()
    controller.dispose()
  })
})

describe('preview override in viewport materials', () => {
  it('DocumentScene uses the override texture instance; export path ignores it', async () => {
    const doc = shellDocument(true)
    const controller = new SheetPreviewController()
    const state = await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(state).not.toBeNull()

    const scene = new DocumentScene()
    scene.setPreviewOverrides(new Map([['sheet-main', state!.texture]]))
    scene.sync(doc)
    const partObject = scene.getPartObject('part-panel')!
    const mapOf = (material: THREE.Material) =>
      (material as THREE.ShaderMaterial).uniforms?.uMap?.value ??
      (material as THREE.MeshLambertMaterial).map
    const withMap = partObject.materials.filter(
      (m) => mapOf(m) === state!.texture,
    )
    expect(withMap.length).toBeGreaterThan(0)

    // Clearing overrides restores the document texture on resync.
    scene.setPreviewOverrides(new Map())
    scene.sync(doc)
    const restored = scene.getPartObject('part-panel')!
    expect(restored.materials.some((m) => mapOf(m) === state!.texture)).toBe(
      false,
    )
    scene.dispose()
    controller.dispose()
  })

  it('export bytes unchanged while preview active (GLB image = committed paint)', async () => {
    const doc = shellDocument(true)
    const before = await exportProjectGlb(doc)
    const controller = new SheetPreviewController()
    await controller.start(
      doc,
      'sheet-main',
      () => Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    const during = await exportProjectGlb(doc)
    expect(new Uint8Array(during)).toEqual(new Uint8Array(before))
    // Archive bytes likewise identical (documents deep-equal + bytes equal).
    const archiveA = encodeProjectArchive(doc)
    const archiveB = encodeProjectArchive(doc)
    expect(archiveB).toEqual(archiveA)
    expect(decodeProjectArchive(archiveB)).toEqual(doc)
    controller.dispose()
  })

  it('no dirty/undo: revision, history and selection unchanged across lifecycle', async () => {
    const doc = shellDocument(true)
    const session = new EditorSession(doc)
    const controller = new SheetPreviewController()
    const revisionBefore = session.revision
    const canUndoBefore = session.canUndo
    await controller.start(doc, 'sheet-main', () =>
      Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    await controller.start(doc, 'sheet-main', () =>
      Promise.resolve(solidPng(1024, 512, [170, 200, 160])),
    )
    controller.cancel()
    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(canUndoBefore)
    expect(session.document).toBe(doc)
    controller.dispose()
  })
})

describe('demo: cream -> sage -> original pixels', () => {
  it('document pixels sha-stable across the whole lifecycle', async () => {
    const doc = shellDocument(true)
    const originalPixels = doc.textures[0].pixels
    const sha = (bytes: Uint8Array) => {
      let h = 0xcbf29ce4
      for (let i = 0; i < bytes.length; i += 1) {
        h ^= bytes[i]
        h = Math.imul(h, 0x01000193) >>> 0
      }
      return h.toString(16)
    }
    const originalSha = sha(originalPixels)
    const controller = new SheetPreviewController()

    const cream = await controller.start(doc, 'sheet-main', () =>
      Promise.resolve(solidPng(1024, 512, [255, 240, 220])),
    )
    expect(cream).not.toBeNull()
    expect(sha(doc.textures[0].pixels)).toBe(originalSha)
    expect(doc.textures[0].pixels).toBe(originalPixels)

    const sage = await controller.start(doc, 'sheet-main', () =>
      Promise.resolve(solidPng(1024, 512, [170, 200, 160])),
    )
    expect(sage).not.toBeNull()
    expect(sage!.label).toContain('sage')
    expect(sha(doc.textures[0].pixels)).toBe(originalSha)

    controller.cancel()
    expect(controller.preview).toBeNull()
    expect(sha(doc.textures[0].pixels)).toBe(originalSha)
    expect(doc.textures[0].pixels).toBe(originalPixels)
    controller.dispose()
  })
})

describe('panel SSR with preview controls', () => {
  it('locked sheet shows preview control + banner state; unlocked disables it', () => {
    const lockedDoc = shellDocument(true)
    const lockedMarkup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: lockedDoc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        viewState: createPartViewState({ lockedPartIds: [], hiddenPartIds: [] }),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(lockedMarkup).toContain('data-sheet-png-preview=""')
    expect(lockedMarkup).toContain('data-sheet-lock-toggle=""')

    const unlockedDoc = shellDocument(false)
    const unlockedMarkup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: unlockedDoc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        viewState: createPartViewState({ lockedPartIds: [], hiddenPartIds: [] }),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(unlockedMarkup).toMatch(/data-sheet-png-preview[^>]*disabled/)
  })
})
