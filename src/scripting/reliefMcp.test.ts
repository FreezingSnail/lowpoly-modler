/**
 * Bounded relief edits + inspection through the MCP/live-editor path
 * (7t3.8): revision-pinned DSL commands for generating height from
 * paint, bounded height shapes, strength/enable/remove, and the
 * compact `relief-pages` inspection query. Synthetic fixtures only;
 * rejected batches must leave document, revision and history intact
 * and a fresh summary must succeed afterwards.
 */
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureNormalMap,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  encodeHeightMapPng,
  heightPixelsOf,
  sampleDocumentHeight,
} from '../paint/heightMap'
import {
  MAX_RELIEF_TEXELS_PER_COMMAND,
  validateEditBatch,
  validateInspectionQuery,
  type ReliefPagesInspectionResult,
  type SummaryInspectionResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const SIZE = 16

function quadPart(
  id: string,
  faceId: string,
  vertexPrefix: string,
): ProjectDocument['parts'][number] {
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        { id: `${vertexPrefix}0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${vertexPrefix}1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${vertexPrefix}2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${vertexPrefix}3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: faceId,
          vertexIds: [
            `${vertexPrefix}0`,
            `${vertexPrefix}1`,
            `${vertexPrefix}2`,
            `${vertexPrefix}3`,
          ],
          baseColor: [180, 170, 160, 255] as const,
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
}

function gradientPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (x * 16) % 256
      pixels[offset + 1] = (y * 16) % 256
      pixels[offset + 2] = 128
      pixels[offset + 3] = 255
    }
  }
  return pixels
}

function heightLayer(
  width: number,
  height: number,
  strength = 1.5,
): TextureNormalMap {
  return {
    kind: 'height',
    enabled: true,
    strength,
    sourceBytes: encodeHeightMapPng(
      new Uint8Array(width * height).fill(128),
      width,
      height,
    ),
    width,
    height,
  }
}

function pngLayer(width: number, height: number): TextureNormalMap {
  const data = new Uint8Array(width * height * 3).fill(128)
  return {
    kind: 'png',
    enabled: true,
    strength: 2,
    sourceBytes: encodePng({ width, height, data, channels: 3, depth: 8 }),
    width,
    height,
  }
}

/** Two parts sharing page `page` (shared-page lock fixture). */
function makeDocument(options?: {
  width?: number
  height?: number
  layer?: TextureNormalMap
  secondPart?: boolean
}): ProjectDocument {
  const width = options?.width ?? SIZE
  const height = options?.height ?? SIZE
  const parts = [quadPart('part-a', 'face-a', 'a')]
  if (options?.secondPart !== false) {
    parts.push(quadPart('part-b', 'face-b', 'b'))
  }
  return createProject({
    id: 'relief-mcp-fixture',
    name: 'Relief MCP fixture',
    parts,
    textures: [
      {
        id: 'page',
        ownerPartId: 'part-a',
        width,
        height,
        pixels: gradientPixels(width, height),
        ...(options?.layer === undefined ? {} : { normalMap: options.layer }),
      },
    ],
  })
}

function batch(baseRevision: number, commands: unknown[]): unknown {
  return { dslVersion: 1, baseRevision, commands }
}

function textureOf(document: ProjectDocument) {
  return document.textures.find((candidate) => candidate.id === 'page')!
}

describe('relief DSL shape validation (7t3.8)', () => {
  it('accepts the five bounded relief commands', () => {
    const valid: unknown[] = [
      batch(0, [
        { type: 'generate-height-from-paint', textureId: 'page', scope: 'page' },
      ]),
      batch(0, [
        {
          type: 'generate-height-from-paint',
          textureId: 'page',
          scope: 'face',
          faceId: 'face-a',
          invert: true,
          strength: 2.5,
        },
      ]),
      batch(0, [
        {
          type: 'generate-height-from-paint',
          textureId: 'page',
          scope: 'rect',
          rect: { x: 2, y: 3, width: 4, height: 5 },
        },
      ]),
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 1, y: 1 },
          end: { x: 4, y: 3 },
          value: 200,
        },
      ]),
      batch(0, [
        {
          type: 'draw-height-shape',
          faceRef: { partId: 'part-a', name: 'front' },
          kind: 'line',
          start: { x: 0.1, y: 0.1 },
          end: { x: 0.9, y: 0.9 },
          value: 0,
          space: 'face',
        },
      ]),
      batch(0, [
        { type: 'set-relief-strength', textureId: 'page', strength: 0 },
      ]),
      batch(0, [
        { type: 'set-relief-enabled', textureId: 'page', enabled: false },
      ]),
      batch(0, [{ type: 'remove-relief', textureId: 'page' }]),
    ]
    for (const value of valid) {
      expect(validateEditBatch(value)).toEqual([])
    }
  })

  it('rejects malformed relief commands with field-scoped issues', () => {
    const cases: Array<{ value: unknown; code: string; path: string }> = [
      {
        value: batch(0, [
          { type: 'set-relief-strength', textureId: 'page', strength: 4.5 },
        ]),
        code: 'invalid-relief-strength',
        path: 'commands[0].strength',
      },
      {
        value: batch(0, [
          { type: 'set-relief-strength', textureId: 'page', strength: Number.NaN },
        ]),
        code: 'invalid-relief-strength',
        path: 'commands[0].strength',
      },
      {
        value: batch(0, [
          {
            type: 'set-relief-strength',
            textureId: 'page',
            strength: 2,
            sourceBytes: [1, 2, 3],
          },
        ]),
        code: 'unknown-field',
        path: 'commands[0].sourceBytes',
      },
      {
        value: batch(0, [
          {
            type: 'draw-height-shape',
            faceId: 'face-a',
            kind: 'line',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            value: 256,
          },
        ]),
        code: 'invalid-height-value',
        path: 'commands[0].value',
      },
      {
        value: batch(0, [
          {
            type: 'generate-height-from-paint',
            textureId: 'page',
            scope: 'face',
          },
        ]),
        code: 'missing-field',
        path: 'commands[0].faceId',
      },
      {
        value: batch(0, [
          {
            type: 'generate-height-from-paint',
            textureId: 'page',
            scope: 'rect',
            faceId: 'face-a',
            rect: { x: 0, y: 0, width: 2, height: 2 },
          },
        ]),
        code: 'invalid-relief-scope',
        path: 'commands[0].faceId',
      },
      {
        value: batch(0, [
          { type: 'set-relief-enabled', textureId: 'page', enabled: 'yes' },
        ]),
        code: 'invalid-relief-scope',
        path: 'commands[0].enabled',
      },
      {
        value: batch(0, [{ type: 'remove-relief' }]),
        code: 'missing-field',
        path: 'commands[0].textureId',
      },
    ]
    for (const { value, code, path } of cases) {
      expect(validateEditBatch(value)).toContainEqual(
        expect.objectContaining({ code, path }),
      )
    }
  })

  it('validates the relief-pages inspection query', () => {
    expect(validateInspectionQuery({ kind: 'relief-pages' })).toEqual([])
    expect(
      validateInspectionQuery({
        kind: 'relief-pages',
        cursor: { revision: 3, offset: 64 },
      }),
    ).toEqual([])
    expect(
      validateInspectionQuery({ kind: 'relief-pages', textureId: 'page' }),
    ).toHaveLength(1)
  })
})

describe('relief-pages inspection (7t3.8)', () => {
  it('summarizes a flat page with zero relief costs and no payloads', () => {
    const session = new EditorSession(makeDocument())
    const api = createLiveEditorApi({ session })

    const result = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(result.kind).toBe('relief-pages')
    expect(result.revision).toBe(0)
    expect(result.totalPageCount).toBe(1)
    expect(result.reliefPageCount).toBe(0)
    expect(result.pages).toEqual([
      {
        textureId: 'page',
        name: 'page',
        width: SIZE,
        height: SIZE,
        sourceKind: 'none',
        enabled: null,
        strength: null,
        referencedPartCount: 2,
        referencedFaceCount: 2,
        authoredBytes: 0,
        runtimeNormalBytes: 0,
        colorBytes: SIZE * SIZE * 4,
      },
    ])
    expect(result.nextCursor).toBeNull()
    expect(JSON.stringify(result)).not.toContain('sourceBytes')

    // Backward compatible summary: no relief field leaks into it.
    const summary = api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
    expect(summary.totals.partCount).toBe(2)
    expect(Object.keys(summary)).not.toContain('reliefPages')
  })

  it('distinguishes authored bytes from runtime normal bytes', () => {
    const layer = heightLayer(SIZE, SIZE, 2)
    const session = new EditorSession(makeDocument({ layer }))
    const api = createLiveEditorApi({ session })

    const result = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    const row = result.pages[0]!
    expect(row.sourceKind).toBe('height')
    expect(row.enabled).toBe(true)
    expect(row.strength).toBe(2)
    expect(row.authoredBytes).toBe(layer.sourceBytes.length)
    expect(row.runtimeNormalBytes).toBe(SIZE * SIZE * 4)
    expect(result.reliefPageCount).toBe(1)
  })

  it('pages many pages and rejects stale cursors', () => {
    const textures = Array.from({ length: 70 }, (_, index) => ({
      id: index === 0 ? 'page' : `page-${index}`,
      ownerPartId: 'part-a',
      width: 1,
      height: 1,
      pixels: Uint8Array.of(1, 2, 3, 255),
    }))
    const document = createProject({
      id: 'relief-pages-paging',
      name: 'Paging',
      parts: [quadPart('part-a', 'face-a', 'a')],
      textures,
    })
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const first = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(first.pages.length).toBeGreaterThan(0)
    expect(first.pages.length).toBeLessThanOrEqual(64)
    expect(first.totalPageCount).toBe(70)
    expect(first.nextCursor).toEqual({ revision: 0, offset: first.pages.length })

    // Page to completion through cursors; every page appears once.
    const seen = [...first.pages.map((row) => row.textureId)]
    let cursor = first.nextCursor
    while (cursor !== null) {
      const page = api.inspectDetails({
        kind: 'relief-pages',
        cursor,
      }) as ReliefPagesInspectionResult
      expect(page.totalPageCount).toBe(70)
      seen.push(...page.pages.map((row) => row.textureId))
      cursor = page.nextCursor
    }
    expect(seen).toHaveLength(70)
    expect(new Set(seen).size).toBe(70)

    expect(() =>
      api.inspectDetails({
        kind: 'relief-pages',
        cursor: { revision: 9, offset: 64 },
      }),
    ).toThrow(expect.objectContaining({ code: 'stale-revision' }))
  })
})

describe('relief commands through the live editor (7t3.8)', () => {
  it('draws a small height shape, creating a layer, as one undo step', () => {
    const start = makeDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const colorBefore = textureOf(start).pixels

    const result = api.execute(
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 2, y: 2 },
          end: { x: 5, y: 4 },
          value: 200,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('draw-height-shape rejected')
    expect(result.revision).toBe(1)
    expect(result.affected.textureIds).toEqual(['page'])
    expect(result.affected.faceIds).toEqual(['face-a'])

    const layer = textureOf(session.document).normalMap
    expect(layer?.kind).toBe('height')
    expect(sampleDocumentHeight(session.document, { textureId: 'page', x: 3, y: 3 })).toBe(200)
    expect(sampleDocumentHeight(session.document, { textureId: 'page', x: 0, y: 0 })).toBe(128)
    // Colour bytes untouched (same buffer).
    expect(textureOf(session.document).pixels).toBe(colorBefore)

    expect(session.undo()).toBe(true)
    expect(textureOf(session.document).normalMap).toBeUndefined()
    expect(session.canUndo).toBe(false)
  })

  it('generates height from paint in a rect scope and keeps outside texels neutral', () => {
    const session = new EditorSession(makeDocument())
    const api = createLiveEditorApi({ session })

    const result = api.execute(
      batch(0, [
        {
          type: 'generate-height-from-paint',
          textureId: 'page',
          scope: 'rect',
          rect: { x: 1, y: 1, width: 2, height: 2 },
          invert: true,
          strength: 2.5,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    const layer = textureOf(session.document).normalMap!
    expect(layer.kind).toBe('height')
    expect(layer.strength).toBe(2.5)
    const pixels = heightPixelsOf(textureOf(session.document))!
    // Texel (1,1): colour (16,16,128) -> lum round((299*16+587*16+114*128)/1000)=29; invert 226.
    expect(pixels[1 * SIZE + 1]).toBe(226)
    expect(pixels[0]).toBe(128)
  })

  it('generates over a face scope and replaces an imported PNG layer', () => {
    const session = new EditorSession(makeDocument({ layer: pngLayer(SIZE, SIZE) }))
    const api = createLiveEditorApi({ session })

    const result = api.execute(
      batch(0, [
        {
          type: 'generate-height-from-paint',
          textureId: 'page',
          scope: 'face',
          faceId: 'face-a',
        },
      ]),
    )
    expect(result.ok).toBe(true)
    expect(textureOf(session.document).normalMap?.kind).toBe('height')
  })

  it('sets strength, disables, re-enables, and removes a layer', () => {
    const session = new EditorSession(makeDocument({ layer: heightLayer(SIZE, SIZE) }))
    const api = createLiveEditorApi({ session })

    expect(
      api.execute(batch(0, [{ type: 'set-relief-strength', textureId: 'page', strength: 3 }])),
    ).toMatchObject({ ok: true, revision: 1 })
    expect(textureOf(session.document).normalMap?.strength).toBe(3)

    expect(
      api.execute(batch(1, [{ type: 'set-relief-enabled', textureId: 'page', enabled: false }])),
    ).toMatchObject({ ok: true, revision: 2 })
    const disabled = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(disabled.pages[0]!.enabled).toBe(false)
    expect(disabled.pages[0]!.runtimeNormalBytes).toBe(0)
    expect(disabled.pages[0]!.authoredBytes).toBeGreaterThan(0)

    expect(
      api.execute(batch(2, [{ type: 'set-relief-enabled', textureId: 'page', enabled: true }])),
    ).toMatchObject({ ok: true, revision: 3 })

    expect(
      api.execute(batch(3, [{ type: 'remove-relief', textureId: 'page' }])),
    ).toMatchObject({ ok: true, revision: 4 })
    expect(textureOf(session.document).normalMap).toBeUndefined()

    // Further layer edits reject atomically.
    const before = session.document
    const rejected = api.execute(
      batch(4, [{ type: 'set-relief-strength', textureId: 'page', strength: 1 }]),
    )
    expect(rejected).toMatchObject({ ok: false, code: 'invalid-batch' })
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({ code: 'missing-relief', path: 'commands[0].textureId' }),
      )
    }
    expect(session.document).toBe(before)
    expect(session.revision).toBe(4)
  })

  it('rejects height drawing on a PNG-normal page before publication', () => {
    const start = makeDocument({ layer: pngLayer(SIZE, SIZE) })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute(
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 0, y: 0 },
          end: { x: 2, y: 2 },
          value: 90,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'missing-relief' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown pages and missing layers atomically', () => {
    const start = makeDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    for (const command of [
      { type: 'generate-height-from-paint', textureId: 'nope', scope: 'page' },
      { type: 'set-relief-enabled', textureId: 'page', enabled: true },
      { type: 'remove-relief', textureId: 'nope' },
    ]) {
      const result = api.execute(batch(0, [command]))
      expect(result.ok).toBe(false)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
    // Fresh summary still succeeds after the rejections.
    const summary = api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
    expect(summary.revision).toBe(0)
  })

  it('rejects edit through a shared page when a referencing part is locked', () => {
    const start = makeDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-b'] }),
    })

    const result = api.execute(
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 0, y: 0 },
          end: { x: 2, y: 2 },
          value: 90,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects oversized height edits and stays usable afterwards', () => {
    const width = 1025
    const start = makeDocument({ width, height: width, secondPart: false })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    // Page-scope generation covers 1025*1025 texels > bound.
    const generated = api.execute(
      batch(0, [
        { type: 'generate-height-from-paint', textureId: 'page', scope: 'page' },
      ]),
    )
    expect(generated.ok).toBe(false)
    if (!generated.ok) {
      expect(generated.issues).toContainEqual(
        expect.objectContaining({
          code: 'relief-edit-too-large',
          path: 'commands[0].scope',
        }),
      )
    }

    // A full-page filled height shape exceeds the same bound.
    const drawn = api.execute(
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 0, y: 0 },
          end: { x: width - 1, y: width - 1 },
          value: 200,
        },
      ]),
    )
    expect(drawn.ok).toBe(false)
    if (!drawn.ok) {
      expect(drawn.issues).toContainEqual(
        expect.objectContaining({ code: 'relief-edit-too-large' }),
      )
    }

    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(MAX_RELIEF_TEXELS_PER_COMMAND).toBe(1_048_576)

    // Connection/session usable: fresh summary + relief inspection succeed.
    const summary = api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
    expect(summary.revision).toBe(0)
    const relief = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(relief.reliefPageCount).toBe(0)
  })

  it('rejects stale revisions and project replacement without replay', () => {
    const session = new EditorSession(makeDocument())
    const api = createLiveEditorApi({ session })
    const draw = {
      type: 'draw-height-shape',
      faceId: 'face-a',
      kind: 'filled-rectangle',
      start: { x: 0, y: 0 },
      end: { x: 2, y: 2 },
      value: 90,
    }

    const stale = api.execute(batch(99, [draw]))
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.canUndo).toBe(false)

    expect(api.execute(batch(0, [draw]))).toMatchObject({ ok: true, revision: 1 })

    // Replacement: old revision/pins are stale; a fresh summary works.
    session.replaceDocument(makeDocument())
    const afterReplace = api.execute(batch(1, [draw]))
    expect(afterReplace).toMatchObject({ ok: false, code: 'stale-revision' })
    const summary = api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
    expect(summary.revision).toBeGreaterThan(1)
    const relief = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(relief.reliefPageCount).toBe(0)
  })
})

class CaptureRenderer {
  outputColorSpace = ''
  renderedScenes = 0
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {
    this.renderedScenes += 1
  }
  readRenderTargetPixels(
    _t: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let i = 0; i < width * height; i += 1) {
      const o = i * 4
      out[o] = 9
      out[o + 1] = 9
      out[o + 2] = 9
      out[o + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

describe('relief render demo (7t3.8)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('applies a height region through the API, renders it, inspects costs, and undoes', async () => {
    vi.stubGlobal('document', { createElement: () => ({}) })
    const session = new EditorSession(makeDocument({ secondPart: false }))
    const renderer = new CaptureRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })

    const applied = api.execute(
      batch(0, [
        {
          type: 'draw-height-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 2, y: 2 },
          end: { x: 6, y: 5 },
          value: 210,
        },
        { type: 'set-relief-strength', textureId: 'page', strength: 1.25 },
      ]),
    )
    expect(applied).toMatchObject({ ok: true, revision: 1 })

    const rendered = await api.renderScene({ baseRevision: 1, width: 32, height: 32 })
    expect(rendered.ok).toBe(true)
    expect(renderer.renderedScenes).toBeGreaterThan(0)

    const relief = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(relief.pages[0]).toMatchObject({
      sourceKind: 'height',
      enabled: true,
      strength: 1.25,
      referencedPartCount: 1,
      runtimeNormalBytes: SIZE * SIZE * 4,
    })
    expect(relief.pages[0]!.authoredBytes).toBeGreaterThan(0)

    expect(session.undo()).toBe(true)
    const afterUndo = api.inspectDetails({ kind: 'relief-pages' }) as ReliefPagesInspectionResult
    expect(afterUndo.pages[0]!.sourceKind).toBe('none')
  })
})
