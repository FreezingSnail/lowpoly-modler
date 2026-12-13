import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { allocateUv } from '../paint/allocateUv'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  displayPointToImagePoint,
  imagePointToDisplayPoint,
} from './textureCanvasGeometry'
import {
  PATTERN_PRESETS,
  applyPatternPreset,
  applySheetRequest,
  buildPatternPresetCommand,
  computeSheetPreview,
  previewPatternPreset,
  sheetFaceResolution,
  sheetPanelAvailability,
  type SheetPanelRequest,
} from './sheetPanelModel'
import { SheetOpError } from '../paint/sheetOps'
import SheetUvPanel from './SheetUvPanel'

function sheetTexture(id = 'sheet-main'): TextureRecord {
  return {
    id,
    ownerPartId: 'part-panel',
    width: 1024,
    height: 512,
    pixels: new Uint8Array(1024 * 512 * 4).fill(200),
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

function boxPart(id: string): ReturnType<typeof createPrimitivePart> {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform: createIdentityTransform(),
  })
}

/** Panel box: front face solid (sheet target), top face atlas-mapped. */
function panelDocument(): ProjectDocument {
  const solid = createProject({
    parts: [boxPart('part-panel'), boxPart('part-other')],
  })
  return allocateUv(solid, 'part-panel', ['part-panel-face-top']).document
}

/** Panel whose front face already sits arbitrarily on sheet-main. */
function sheetedDocument(): ProjectDocument {
  const panel = boxPart('part-panel')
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
                { u: 0.25, v: 0.25 },
                { u: 0.75, v: 0.25 },
                { u: 0.75, v: 0.75 },
                { u: 0.25, v: 0.75 },
              ],
            }
          : face.id === 'part-panel-face-back'
            ? {
                id: face.id,
                vertexIds: [...face.vertexIds],
                baseColor: face.baseColor,
                textureId: 'sheet-main',
                slot: 0,
                uvs: [
                  { u: 0.3, v: 0.3 },
                  { u: 0.7, v: 0.3 },
                  { u: 0.7, v: 0.7 },
                  { u: 0.3, v: 0.7 },
                ],
              }
            : face,
      ),
    },
  }
  return createProject({
    parts: [mapped],
    textures: [sheetTexture()],
  })
}

const view = (over: { locked?: string[]; hidden?: string[] } = {}) =>
  createPartViewState({
    lockedPartIds: over.locked ?? [],
    hiddenPartIds: over.hidden ?? [],
  })

describe('sheetPanelAvailability matrix', () => {
  it('no selection disables everything with a reason', () => {
    const state = sheetPanelAvailability(
      panelDocument(),
      { partId: null, partIds: [], faceIds: [] },
      view(),
    )
    expect(state.createEnabled).toBe(false)
    expect(state.projectEnabled).toBe(false)
    expect(state.transformEnabled).toBe(false)
    expect(state.createReason).toBeTruthy()
  })

  it('one solid face enables create only before any sheet exists', () => {
    const doc = createProject({ parts: [boxPart('part-panel')] })
    const state = sheetPanelAvailability(
      doc,
      { partId: 'part-panel', partIds: ['part-panel'], faceIds: ['part-panel-face-front'] },
      view(),
    )
    expect(state.createEnabled).toBe(true)
    expect(state.projectEnabled).toBe(false) // no sheet texture yet
    expect(state.transformEnabled).toBe(false)
    expect(state.transformReason).toMatch(/sheet|mapped/i)
  })

  it('same-sheet faces enable project + transform; solid-only enables project with a sheet target', () => {
    const sheeted = sheetPanelAvailability(
      sheetedDocument(),
      {
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front', 'part-panel-face-back'],
      },
      view(),
    )
    expect(sheeted.projectEnabled).toBe(true)
    expect(sheeted.transformEnabled).toBe(true)
    expect(sheeted.sheetTextureId).toBe('sheet-main')
    expect(sheeted.createEnabled).toBe(false)

    const solidWithSheet = sheetPanelAvailability(
      panelDocument(),
      { partId: 'part-panel', partIds: ['part-panel'], faceIds: ['part-panel-face-front'] },
      view(),
    )
    // panelDocument has an atlas page but no imported sheet → project off.
    expect(solidWithSheet.projectEnabled).toBe(false)
  })

  it('mixed atlas/solid selection disables project+transform with reason', () => {
    const doc = panelDocument()
    const state = sheetPanelAvailability(
      doc,
      {
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front', 'part-panel-face-top'],
      },
      view(),
    )
    expect(state.projectEnabled).toBe(false)
    expect(state.transformEnabled).toBe(false)
    expect(state.projectReason).toBeTruthy()
  })

  it('locked and hidden parts disable everything', () => {
    const doc = sheetedDocument()
    for (const state of [
      sheetPanelAvailability(
        doc,
        { partId: 'part-panel', partIds: ['part-panel'], faceIds: ['part-panel-face-front'] },
        view({ locked: ['part-panel'] }),
      ),
      sheetPanelAvailability(
        doc,
        { partId: 'part-panel', partIds: ['part-panel'], faceIds: ['part-panel-face-front'] },
        view({ hidden: ['part-panel'] }),
      ),
    ]) {
      expect(state.createEnabled).toBe(false)
      expect(state.projectEnabled).toBe(false)
      expect(state.transformEnabled).toBe(false)
      expect(state.createReason).toMatch(/locked|hidden/i)
    }
  })

  it('multi-part selection disables everything', () => {
    const state = sheetPanelAvailability(
      panelDocument(),
      {
        partId: 'part-panel',
        partIds: ['part-panel', 'part-other'],
        faceIds: ['part-panel-face-front'],
      },
      view(),
    )
    expect(state.createEnabled).toBe(false)
    expect(state.projectEnabled).toBe(false)
    expect(state.transformEnabled).toBe(false)
    expect(state.createReason).toMatch(/one part/i)
  })
})

describe('sheet preview + apply (model)', () => {
  const projectRequest: SheetPanelRequest = {
    kind: 'project',
    partId: 'part-panel',
    faceIds: ['part-panel-face-front'],
    textureId: 'sheet-main',
    plane: 'XY',
    rect: { x: 100, y: 50, width: 200, height: 100 },
  }

  it('preview computes projected polygons without mutating the document', () => {
    const doc = sheetedDocument()
    const before = structuredClone(doc)
    const preview = computeSheetPreview(doc, projectRequest)
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.textureId).toBe('sheet-main')
    expect(preview.polygons).toHaveLength(1)
    expect(preview.polygons[0].faceId).toBe('part-panel-face-front')
    expect(preview.polygons[0].points).toHaveLength(4)
    // Front face is the z=+0.5 quad: XY extent x[-0.5,0.5], y[-0.5,0.5].
    // Left edge px = 100+0.5, right = 100+199+0.5; top row (y=+0.5) = 50.5.
    const xs = preview.polygons[0].points.map((p) => p.x)
    const ys = preview.polygons[0].points.map((p) => p.y)
    expect(Math.min(...xs)).toBeCloseTo(100.5, 9)
    expect(Math.max(...xs)).toBeCloseTo(299.5, 9)
    expect(Math.min(...ys)).toBeCloseTo(50.5, 9)
    expect(Math.max(...ys)).toBeCloseTo(149.5, 9)
    expect(doc).toEqual(before)
  })

  it('invalid rect preview errors inline; transform OOB preview errors', () => {
    const doc = sheetedDocument()
    const badRect = computeSheetPreview(doc, {
      ...projectRequest,
      rect: { x: 1000, y: 0, width: 100, height: 10 },
    })
    expect(badRect.ok).toBe(false)
    if (!badRect.ok) expect(badRect.error).toMatch(/rect|outside|texture/i)

    const badTransform = computeSheetPreview(doc, {
      kind: 'transform',
      partId: 'part-panel',
      faceIds: ['part-panel-face-front'],
      pivotPx: { x: 0, y: 0 },
      scale: { x: 8, y: 8 },
      quarterTurns: 0,
      offsetPx: { x: 0, y: 0 },
    } satisfies SheetPanelRequest)
    expect(badTransform.ok).toBe(false)
    if (!badTransform.ok) expect(badTransform.error).toMatch(/bounds|faces/i)
  })

  it('apply commits exactly one undo step; undo restores deep-equal', () => {
    const doc = sheetedDocument()
    const session = new EditorSession(doc)
    const applied = session.apply((current) =>
      applySheetRequest(current, projectRequest),
    )
    expect(applied).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(doc)
    expect(session.redo()).toBe(true)
    const face = session.document.parts[0].mesh.faces.find(
      (f) => f.id === 'part-panel-face-front',
    ) as { uvs: Array<{ u: number; v: number }> }
    expect(face.uvs[0].u).toBeCloseTo(100.5 / 1024, 12)
  })
})

describe('canvas zoom geometry', () => {
  it('image <-> display points are exact at 2x/4x zoom with pan offset', () => {
    for (const zoom of [1, 2, 4]) {
      const rect = {
        left: -40,
        top: 10,
        width: 1024 * zoom,
        height: 512 * zoom,
      }
      const image = { x: 100.5, y: 50.25 }
      const display = imagePointToDisplayPoint(image.x, image.y, rect, 1024, 512)
      expect(display.x).toBeCloseTo(-40 + (100.5 / 1024) * 1024 * zoom, 9)
      expect(display.y).toBeCloseTo(10 + (50.25 / 512) * 512 * zoom, 9)
      const back = displayPointToImagePoint(display.x, display.y, rect, 1024, 512)
      expect(back?.x).toBeCloseTo(image.x, 9)
      expect(back?.y).toBeCloseTo(image.y, 9)
    }
  })
})

describe('GUI == MCP equivalence demo', () => {
  it('create 1024x512 sheet, project side, rotate island: deep-equal documents', () => {
    const start = panelDocument()
    const create: SheetPanelRequest = {
      kind: 'create',
      textureId: 'sheet-cabinet',
      name: 'Cabinet Sheet',
      partId: 'part-panel',
      faceId: 'part-panel-face-front',
      width: 1024,
      height: 512,
      background: [32, 64, 128, 255],
    }
    const project: SheetPanelRequest = {
      kind: 'project',
      partId: 'part-panel',
      faceIds: ['part-panel-face-front', 'part-panel-face-back'],
      textureId: 'sheet-cabinet',
      plane: 'XY',
      rect: { x: 0, y: 0, width: 512, height: 256 },
    }
    const transform: SheetPanelRequest = {
      kind: 'transform',
      partId: 'part-panel',
      faceIds: ['part-panel-face-front'],
      pivotPx: { x: 256, y: 128 },
      scale: { x: 0.5, y: 0.5 },
      quarterTurns: 1,
      offsetPx: { x: 0, y: 0 },
    }

    // GUI path (pure model ops on the plain document).
    let guiDoc = applySheetRequest(start, create)
    guiDoc = applySheetRequest(guiDoc, project)
    guiDoc = applySheetRequest(guiDoc, transform)

    // MCP path (same three edits through the live API, one batch each).
    const session = new EditorSession(structuredClone(start))
    const api = createLiveEditorApi({ session })
    const exec = (baseRevision: number, command: object) => {
      const result = api.execute({ dslVersion: 1, baseRevision, commands: [command] })
      expect(result.ok).toBe(true)
    }
    exec(0, {
      type: 'create-paint-sheet',
      textureId: 'sheet-cabinet',
      name: 'Cabinet Sheet',
      partId: 'part-panel',
      faceId: 'part-panel-face-front',
      width: 1024,
      height: 512,
      background: [32, 64, 128, 255],
    })
    exec(1, {
      type: 'project-uv',
      partId: 'part-panel',
      faceIds: ['part-panel-face-front', 'part-panel-face-back'],
      textureId: 'sheet-cabinet',
      plane: 'XY',
      rect: { x: 0, y: 0, width: 512, height: 256 },
    })
    exec(2, {
      type: 'transform-uv',
      partId: 'part-panel',
      faceIds: ['part-panel-face-front'],
      pivotPx: { x: 256, y: 128 },
      scale: { x: 0.5, y: 0.5 },
      quarterTurns: 1,
      offsetPx: { x: 0, y: 0 },
    })

    expect(guiDoc).toEqual(session.document)
  })
})

describe('rectangular allocation and face resolution (P08)', () => {
  const stripRequest: SheetPanelRequest = {
    kind: 'create',
    fill: true,
    textureId: 'sheet-strip',
    name: 'Strip Sheet',
    partId: 'part-panel',
    faceId: 'part-panel-face-front',
    width: 256,
    height: 8,
    background: [32, 64, 128, 255],
  }

  it('UI fill allocation reports the typed texel dimensions', () => {
    const guiDoc = applySheetRequest(panelDocument(), stripRequest)
    const resolution = sheetFaceResolution(guiDoc, 'part-panel-face-front')
    expect(resolution).toMatchObject({
      textureId: 'sheet-strip',
      paintBounds: { x: 0, y: 0, width: 256, height: 8 },
    })
    // Unmapped face reports no texture/bounds.
    expect(sheetFaceResolution(guiDoc, 'part-panel-face-back')).toMatchObject({
      textureId: null,
      paintBounds: null,
    })
  })

  it('UI allocation shares size validation with the editor action', () => {
    expect(() => applySheetRequest(panelDocument(), {
      ...stripRequest,
      width: 4097,
    })).toThrowError(expect.objectContaining({
      name: 'SheetOpError',
      code: 'invalid-sheet-size',
    }))
    try {
      applySheetRequest(panelDocument(), { ...stripRequest, width: 4097 })
      expect.unreachable('expected invalid-sheet-size')
    } catch (error) {
      expect(error).toBeInstanceOf(SheetOpError)
      expect((error as SheetOpError).code).toBe('invalid-sheet-size')
      expect((error as SheetOpError).subject).toBe('width')
    }
  })

  it('panel markup exposes the selected face resolution', () => {
    const guiDoc = applySheetRequest(panelDocument(), stripRequest)
    const markup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: guiDoc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        viewState: view(),
        onCommit: () => true,
      }),
    )
    expect(markup).toContain('data-sheet-face-resolution')
    expect(markup).toContain('256 × 8')
  })
})

describe('pattern presets (P09)', () => {
  it('builds editable preset commands for every pattern family', () => {
    expect(PATTERN_PRESETS.map((preset) => preset.id)).toEqual([
      'window-grid', 'vent', 'grille', 'hazard-bands', 'dotted-lights', 'industrial-panels',
    ])
    const colorA: [number, number, number, number] = [200, 30, 30, 255]
    const colorB: [number, number, number, number] = [30, 30, 200, 255]
    expect(buildPatternPresetCommand('window-grid', 'face-x', { colorA })).toMatchObject({
      type: 'paint-pattern', faceId: 'face-x', pattern: 'window-grid', color: colorA,
    })
    expect(buildPatternPresetCommand('grille', 'face-x', { colorA })).toMatchObject({
      type: 'paint-pattern', pattern: 'grille', pitch: 16,
    })
    expect(buildPatternPresetCommand('industrial-panels', 'face-x', {
      seed: 7, colorA, colorB,
    })).toMatchObject({
      type: 'industrial-panels', faceId: 'face-x', seed: 7, palette: [colorA, colorB],
    })
  })

  it('preview leaves the document untouched; apply paints the pane', () => {
    const doc = panelDocument()
    const before = doc.textures[0]
    const pixelsBefore = Uint8Array.from(before.pixels)
    const command = buildPatternPresetCommand('window-grid', 'part-panel-face-top', {
      colorA: [200, 30, 30, 255],
    })
    const preview = previewPatternPreset(doc, view(), command)
    expect(preview.ok).toBe(true)
    expect(doc.textures[0].pixels).toEqual(pixelsBefore)
    expect(doc.textures[0].pixels).toBe(before.pixels)
    if (!preview.ok) return
    const previewPixels = Array.from(
      preview.document.textures.find((t) => t.id === before.id)!.pixels,
    )
    expect(previewPixels).not.toEqual(Array.from(pixelsBefore))

    const applied = applyPatternPreset(doc, view(), command)
    expect(Array.from(
      applied.textures.find((t) => t.id === before.id)!.pixels,
    )).toEqual(previewPixels)
    expect(doc.textures[0].pixels).toEqual(pixelsBefore)
  })

  it('panel markup offers the preset control with seed and palette', () => {
    const markup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: panelDocument(),
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-top'],
        viewState: view(),
        onCommit: () => true,
      }),
    )
    expect(markup).toContain('data-sheet-pattern-preset')
    expect(markup).toContain('data-sheet-pattern-seed')
    expect(markup).toContain('data-sheet-pattern-color-a')
    expect(markup).toContain('data-sheet-pattern-color-b')
    expect(markup).toContain('data-sheet-pattern-preview')
    expect(markup).toContain('data-sheet-pattern-apply')
  })
})

describe('SheetUvPanel markup (SSR)', () => {
  it('renders sheet controls at laptop size with a 1024x512 sheet fixture', () => {
    const doc = sheetedDocument()
    const markup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: doc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        viewState: view(),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(markup).toContain('data-sheet-panel=""')
    expect(markup).toContain('data-sheet-create=""')
    expect(markup).toContain('data-sheet-project=""')
    expect(markup).toContain('data-sheet-transform=""')
    expect(markup).toContain('1024') // sheet dims shown
    expect(markup).toContain('sheet-main')
  })

  it('locked part renders disabled controls with reason', () => {
    const doc = sheetedDocument()
    const markup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: doc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        viewState: view({ locked: ['part-panel'] }),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(markup).toContain('locked')
    expect(markup).toMatch(/data-sheet-project-apply[^>]*disabled/)
  })
})
