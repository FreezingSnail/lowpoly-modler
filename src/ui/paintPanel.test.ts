/**
 * Paint panel header/page/scope surface tests (lowpoly-modler-nvk).
 *
 * Static-markup renders of the real TextureCanvas against a document with
 * a mapped box (shared atlas page) and a solid box, asserting the
 * persistent header (part/face/page/channel), Reveal face's page,
 * contextual Make face paintable, and the compact shared-scope summary.
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv } from '../paint/allocateUv'
import TextureCanvas from './TextureCanvas'

function fixture() {
  const mapped = createPrimitivePart({ id: 'mapped', name: 'Mapped Hull', kind: 'box' })
  const solid = createPrimitivePart({ id: 'solid', name: 'Solid Turret', kind: 'box' })
  const base = createProject({ parts: [mapped, solid] })
  const allocated = allocateUv(base, 'mapped', mapped.mesh.faces.map((f) => f.id))
  return {
    document: allocated.document,
    mappedFaceId: mapped.mesh.faces[0]!.id,
    solidFaceId: solid.mesh.faces[0]!.id,
  }
}

function renderPanel(overrides: Record<string, unknown>): string {
  const { document } = fixture()
  return renderToStaticMarkup(
    createElement(TextureCanvas, {
      document,
      partId: 'mapped',
      selectedFaceId: null,
      tool: 'pencil',
      onPaintStart: () => undefined,
      onPaintSample: () => undefined,
      onPaintEnd: () => undefined,
      onPaintCancel: () => undefined,
      onAssignNormalMap: () => null,
      onSurfaceChannelChange: () => undefined,
      ...overrides,
    }),
  )
}

describe('paint panel header (nvk)', () => {
  it('shows part, page, channel and Reveal for a mapped selection', () => {
    const { mappedFaceId } = fixture()
    const html = renderPanel({ selectedFaceId: mappedFaceId })
    expect(html).toContain('data-paint-header')
    expect(html).toContain('Mapped Hull')
    expect(html).toContain('data-paint-channel="color"')
    expect(html).toContain('data-paint-channel="height"')
    expect(html).toContain('data-paint-reveal-page')
    expect(html).toContain("Reveal face&#x27;s page")
    expect(html).not.toContain('data-paint-make-paintable')
  })

  it('offers Make face paintable in context for a solid selection', () => {
    const { solidFaceId } = fixture()
    const html = renderPanel({
      partId: 'solid',
      selectedFaceId: solidFaceId,
      canMakeFacePaintable: true,
      onMakeFacePaintable: () => undefined,
    })
    expect(html).toContain('Solid Turret')
    expect(html).toContain('solid')
    expect(html).toContain('data-paint-make-paintable')
    expect(html).toContain('Make face paintable')
  })

  it('empty state references Make face paintable, not adding a primitive', () => {
    const solid = createPrimitivePart({ id: 'solid', name: 'Solid Turret', kind: 'box' })
    const document = createProject({ parts: [solid] })
    const html = renderToStaticMarkup(
      createElement(TextureCanvas, {
        document,
        partId: 'solid',
        selectedFaceId: solid.mesh.faces[0]!.id,
        tool: 'pencil',
        onPaintStart: () => undefined,
        onPaintSample: () => undefined,
        onPaintEnd: () => undefined,
        onPaintCancel: () => undefined,
        canMakeFacePaintable: true,
        onMakeFacePaintable: () => undefined,
      }),
    )
    expect(html).toContain('data-paint-make-paintable-empty')
    expect(html).toContain('Make face paintable')
    expect(html).not.toContain('Add a primitive to allocate one')
  })

  it('X11: header explains texture scope, page owner and affected counts before painting', () => {
    const { mappedFaceId } = fixture()
    const html = renderPanel({ selectedFaceId: mappedFaceId })
    expect(html).toContain('data-paint-scope-readout')
    expect(html).toContain('data-paint-scope-kind="texture"')
    expect(html).toContain('Texture painting')
    expect(html).toContain('owned by Mapped Hull')
    expect(html).toContain('Page &#x27;')
    expect(html).toContain('data-paint-scope-owner-is-current-part="true"')
    expect(html).toContain('data-paint-scope-affected-parts="1"')
  })

  it('X11: header distinguishes the solid-palette scope and keeps Make paintable contextual', () => {
    const { solidFaceId } = fixture()
    const html = renderPanel({
      partId: 'solid',
      selectedFaceId: solidFaceId,
      canMakeFacePaintable: true,
      onMakeFacePaintable: () => undefined,
    })
    expect(html).toContain('data-paint-scope-kind="solid"')
    expect(html).toContain('Solid palette recolor')
    expect(html).toContain('Solid palette scope')
    expect(html).toContain('Solid Palette panel applies selection-wide')
    expect(html).toContain('data-paint-make-paintable')
    expect(html).toContain('data-paint-reveal-page')
    expect(html).toContain('data-paint-scope-solid-eligible="')
    expect(html).not.toContain('data-paint-scope-kind="texture"')
  })

  it('X11: height channel readout names the Height texture scope', () => {
    const { mappedFaceId } = fixture()
    const html = renderPanel({
      selectedFaceId: mappedFaceId,
      surfaceChannel: 'height',
      onCreateHeightMap: () => null,
    })
    expect(html).toContain('Texture painting · Height')
    expect(html).toContain('data-surface-channel="height"')
  })

  it('X11: invalidated target (deleted part) renders a safe empty readout', () => {
    const html = renderPanel({ partId: 'deleted-part', selectedFaceId: 'gone' })
    expect(html).toContain('data-paint-scope-kind="invalid"')
    expect(html).toContain('no longer exists')
  })

  it('keeps the colour channel label explicit in height mode', () => {
    const html = renderPanel({
      surfaceChannel: 'height',
      onCreateHeightMap: () => null,
    })
    expect(html).toContain('data-paint-relief-channel')
    expect(html).toContain('>Height<')
    expect(html).toContain('data-surface-channel="height"')
  })
})
