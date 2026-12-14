import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import RadialAssemblyPanel, {
  type RadialAssemblyPanelProps,
} from './RadialAssemblyPanel'
import type {
  AnnularRecipeRecord,
  RadialAssemblyRecipeRecord,
} from '../editor/document'
import type { RecipePanelTarget } from './recipePanel'

const ORIGIN = { x: 0, y: 0, z: 0 }

const radialRecipe: RadialAssemblyRecipeRecord = {
  kind: 'radial-assembly',
  version: 1,
  sourceGroupId: 'district',
  params: {
    axis: 'y',
    pivot: ORIGIN,
    sweepDegrees: 360,
    count: 16,
    phaseDegrees: 0,
    alignRotation: true,
    includeSource: true,
    idPrefix: 'ring',
  },
  ownership: { slots: [] },
  signature: '0123456789abcdef',
}

const annularRecipe: AnnularRecipeRecord = {
  kind: 'annular-sector',
  version: 1,
  partId: 'ring',
  params: {
    innerRadius: 2,
    outerRadius: 4,
    height: 1,
    spanDegrees: 360,
    segments: 16,
  },
  ownership: { partId: 'ring', vertexIds: [], faceIds: [] },
  signature: 'fedcba9876543210',
}

const radialTarget: RecipePanelTarget = {
  kind: 'radial',
  sourceGroupId: 'district',
  sourceName: 'District',
  recipe: radialRecipe,
}

const annularTarget: RecipePanelTarget = {
  kind: 'annular',
  partId: 'ring',
  partName: 'Ring',
  recipe: annularRecipe,
}

function renderPanel(
  overrides: Partial<RadialAssemblyPanelProps> = {},
): string {
  const props: RadialAssemblyPanelProps = {
    target: radialTarget,
    recipeSignature: radialRecipe.signature,
    initialDraft: {
      kind: 'radial',
      values: {
        count: '16',
        radius: '10',
        phaseDegrees: '0',
        sweepDegrees: '360',
      },
    },
    preview: vi.fn(() => ({ ok: true, message: 'preview' })),
    commit: vi.fn(() => ({ ok: true, message: 'applied' })),
    cancel: vi.fn(),
    bake: vi.fn(() => ({ ok: true, message: 'baked' })),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(RadialAssemblyPanel, props))
}

function inputTag(markup: string, field: string): string {
  return (
    markup.match(
      new RegExp(`<input[^>]*data-recipe-field="${field}"[^>]*>`),
    )?.[0] ?? ''
  )
}

describe('RadialAssemblyPanel radial controls', () => {
  it('surfaces district count, radius, phase and the linked source', () => {
    const markup = renderPanel()
    expect(markup).toContain('data-recipe-panel="radial"')
    expect(markup).toContain('data-recipe-id="district"')
    expect(markup).toContain('District count')
    expect(markup).toMatch(/District count<\/span><input[^>]*value="16"/)
    expect(inputTag(markup, 'count')).toContain('min="1"')
    expect(inputTag(markup, 'count')).toContain('max="256"')
    expect(inputTag(markup, 'count')).toContain('step="1"')
    expect(inputTag(markup, 'radius')).toContain('value="10"')
    expect(inputTag(markup, 'phaseDegrees')).toContain('value="0"')
    expect(inputTag(markup, 'sweepDegrees')).toContain('value="360"')
    expect(markup).toContain('Linked source:')
    expect(markup).toContain('includes the source district')
    expect(markup).toContain('Recipe')
  })

  it('offers keyboard-accessible apply, cancel and bake actions', () => {
    const markup = renderPanel()
    expect(markup).toContain('data-recipe-apply=""')
    expect(markup).toContain('aria-keyshortcuts="Enter"')
    expect(markup).toContain('data-recipe-cancel=""')
    expect(markup).toContain('aria-keyshortcuts="Escape"')
    expect(markup).toContain('data-recipe-bake=""')
  })

  it('shows planner errors with their field and code', () => {
    const markup = renderPanel({
      initialFeedback: {
        ok: false,
        code: 'recipe-conflict',
        field: 'ownership',
        message: 'slot 3 was edited after the recipe was generated',
      },
    })
    expect(markup).toContain('data-recipe-feedback="error"')
    expect(markup).toContain('data-recipe-code="recipe-conflict"')
    expect(markup).toContain('data-recipe-field="ownership"')
    expect(markup).toContain('slot 3 was edited')
  })

  it('shows the estimated slot change beside a preview', () => {
    const markup = renderPanel({
      initialFeedback: {
        ok: true,
        message: 'Previewing',
        summary: 'adds 8 district copies · 24 slots total · 16 kept',
      },
    })
    expect(markup).toContain('data-recipe-feedback="ok"')
    expect(markup).toContain('data-recipe-estimate=""')
    expect(markup).toContain('adds 8 district copies')
  })
})

describe('RadialAssemblyPanel annular controls', () => {
  it('surfaces dimensions, segments, span and the rectangular profile', () => {
    const markup = renderPanel({
      target: annularTarget,
      recipeSignature: annularRecipe.signature,
      initialDraft: {
        kind: 'annular',
        values: {
          innerRadius: '2',
          outerRadius: '4',
          height: '1',
          spanDegrees: '360',
          segments: '16',
          contour: null,
        },
      },
    })
    expect(markup).toContain('data-recipe-panel="annular"')
    expect(markup).toContain('Inner radius')
    expect(inputTag(markup, 'innerRadius')).toContain('value="2"')
    expect(inputTag(markup, 'outerRadius')).toContain('value="4"')
    expect(inputTag(markup, 'height')).toContain('value="1"')
    expect(inputTag(markup, 'segments')).toContain('value="16"')
    expect(inputTag(markup, 'spanDegrees')).toContain('value="360"')
    expect(markup).toContain('data-recipe-profile="rectangle"')
    expect(markup).toContain('data-recipe-profile-custom=""')
  })

  it('renders editable contour points and add/remove controls', () => {
    const markup = renderPanel({
      target: annularTarget,
      recipeSignature: annularRecipe.signature,
      initialDraft: {
        kind: 'annular',
        values: {
          innerRadius: '2',
          outerRadius: '4',
          height: '1',
          spanDegrees: '360',
          segments: '16',
          contour: [
            { radial: '0', axial: '0' },
            { radial: '1', axial: '0' },
            { radial: '1', axial: '1' },
            { radial: '0', axial: '1' },
          ],
        },
      },
    })
    expect(markup).toContain('data-recipe-profile="contour"')
    expect(markup).toContain('data-recipe-contour-radial="0"')
    expect(markup).toContain('data-recipe-contour-axial="3"')
    expect(markup).toContain('aria-label="Point 1 radial"')
    expect(markup).toContain('data-recipe-contour-add=""')
    expect(markup).toContain('data-recipe-profile-rectangle=""')
  })
})
