// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { describe, expect, it, vi } from 'vitest'
import { boundArmDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import { applyWeightPreview, previewBrushStroke, weightRowFor } from '../editor/weightAuthoring'
const rowOfHelper = (d: Parameters<typeof weightRowFor>[0], vid: string) => weightRowFor(d, 'part-arm', vid)
import { WeightAuthoringPanel } from './WeightAuthoringPanel'
import {
  buildWeightAuthoringViewModel,
  parseNumericAssignment,
  runWeightAction,
  weightActionDisabledReason,
} from './weightAuthoringModel'

const noop = vi.fn()

describe('WeightAuthoringPanel (W1 App contract surface)', () => {
  it('renders heatmap, selected numeric rows, controls; brush preview applies as one undo', () => {
    const doc = boundArmDocument()
    const html = renderToStaticMarkup(createElement(WeightAuthoringPanel, {
      document: doc, revision: 1, partId: 'part-arm',
      selectedVertexIds: ['v-elbow'], onApplyEdit: noop, onCancel: noop,
    }))
    expect(html).toContain('Weight authoring')
    expect(html).toContain('Influence heatmap')
    expect(html).toContain('v-elbow')
    expect(html).toContain('Numeric assignment')
    expect(html).toContain('Brush')
    expect(html).toContain('Mirror weights')
    // mirror without explicit host pairs explains itself (button label carries reason)
    expect(html).toContain('explicit counterpart')

    // Model-level apply path: one session edit = one undo restoring prior rows.
    const session = new EditorSession(doc)
    const preview = runWeightAction(doc, 'part-arm', ['v-elbow'], {
      kind: 'brush', binding: 'shoulder', radius: 0.25, strength: 1,
    })
    expect(preview.ok).toBe(true)
    expect(session.apply(preview.edit!, 'brush')).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('posed-preview note, disabled reasons, and warning surfaces render', () => {
    const doc = boundArmDocument()
    const vm = buildWeightAuthoringViewModel({ document: doc, partId: 'part-arm', selectedVertexIds: [] })
    expect(vm.disabledReason).toMatch(/select at least one vertex/)
    const html = renderToStaticMarkup(createElement(WeightAuthoringPanel, {
      document: doc, partId: 'part-arm', selectedVertexIds: ['v-tip'],
      posedPreview: { clipId: 'bend', frame: 24 },
      onApplyEdit: noop, onCancel: noop,
    }))
    expect(html).toContain('Posed preview active')
    expect(html).toContain('not baked')
    expect(html).toContain('v-tip =')
  })

  it('Animate selection + lock controls render when host callbacks supplied; count exposed', () => {
    const doc = boundArmDocument()
    const html = renderToStaticMarkup(createElement(WeightAuthoringPanel, {
      document: doc, revision: 1, partId: 'part-arm',
      selectedVertexIds: ['v-elbow'],
      availableVertexIds: ['v-base', 'v-elbow', 'v-tip', 'v-side'],
      onSelectedVertexIdsChange: vi.fn(),
      lockedVertexIds: ['v-tip'],
      lockedChannels: [{ vertexId: 'v-elbow', joint: 'elbow', weight: 0.25 }],
      onLockedVertexIdsChange: vi.fn(),
      onLockedChannelsChange: vi.fn(),
      onApplyEdit: noop, onCancel: noop,
    }))
    expect(html).toContain('data-weight-selected-count')
    expect(html).toContain('1 vertex(es) selected')
    expect(html).toContain('data-weight-select-all')
    expect(html).toContain('Select all vertices')
    expect(html).toContain('data-weight-panel-locked-vertices')
    expect(html).toContain('data-weight-panel-locked-channels')
    expect(html).toContain('v-elbow:elbow:0.25')
    expect(html).toContain('data-weight-lock-selected')
    expect(html).toContain('Lock selected vertices')
    expect(html).toContain('Weight locks')
    // Rigid action enabled (no "select at least one vertex" disabling).
    expect(html).not.toContain('select at least one vertex')
  })

  it('no skinned part: documented disabled reason', () => {
    const doc = boundArmDocument()
    const html = renderToStaticMarkup(createElement(WeightAuthoringPanel, {
      document: doc, partId: null, selectedVertexIds: [], onApplyEdit: noop, onCancel: noop,
    }))
    expect(html).toContain('select a skinned part')
  })

  it('mirror disabled without explicit pairs; enabled with them', () => {
    const doc = boundArmDocument()
    const base = buildWeightAuthoringViewModel({ document: doc, partId: 'part-arm', selectedVertexIds: ['v-elbow'] })
    expect(weightActionDisabledReason(base, { kind: 'mirror' })).toMatch(/explicit counterpart/)
    const withPairs = weightActionDisabledReason(base, {
      kind: 'mirror',
      mirrorPairs: [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
      mirrorBindingMap: { shoulder: 'shoulder', elbow: 'elbow' },
    })
    expect(withPairs).toBeNull()
  })

  it('numeric parse accepts unnormalized pairs and rejects junk', () => {
    expect(parseNumericAssignment('shoulder:2, elbow: 2')).toEqual({
      influences: [{ joint: 'shoulder', weight: 2 }, { joint: 'elbow', weight: 2 }],
    })
    expect(parseNumericAssignment('nope')).toHaveProperty('error')
    expect(parseNumericAssignment('')).toHaveProperty('error')
    expect(parseNumericAssignment('shoulder:-1')).toHaveProperty('error')
  })

  it('elbow-crease repair + mirror demo at model level: outside region unchanged', () => {
    const doc = boundArmDocument()
    const repair = previewBrushStroke(doc, 'part-arm', {
      stamps: [{ x: 0, y: 1, z: 0 }], radius: 0.25, strength: 0.5, falloff: 'linear',
      target: [{ joint: 'shoulder', weight: 1 }], vertexIds: ['v-elbow'],
    }, { provenance: { operationId: 'crease', sourceVertexIds: ['v-elbow'] } })
    expect(repair.ok).toBe(true)
    const repaired = applyWeightPreview(doc, repair)
    const mirrored = runWeightAction(repaired, 'part-arm', ['v-elbow'], {
      kind: 'mirror',
      mirrorPairs: [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
      mirrorBindingMap: { shoulder: 'shoulder', elbow: 'elbow' },
    })
    expect(mirrored.ok).toBe(true)
    const next = applyWeightPreview(repaired, mirrored)
    expect(rowOfHelper(next, 'v-side')!.influences).toEqual(rowOfHelper(repaired, 'v-elbow')!.influences)
    for (const vid of ['v-base', 'v-tip']) {
      expect(rowOfHelper(next, vid)).toEqual(rowOfHelper(doc, vid))
    }
  })

  it('part/project transition clears stale locks+mirror synchronously; actions then use empty locks', () => {
    const docA = boundArmDocument()
    const docB = { ...boundArmDocument(), id: 'project-other' }
    const applied: unknown[] = []
    const baseProps = {
      revision: 1, partId: 'part-arm', selectedVertexIds: ['v-tip'],
      availableVertexIds: ['v-base', 'v-elbow', 'v-tip', 'v-side'],
      onSelectedVertexIdsChange: vi.fn(),
      onLockedVertexIdsChange: vi.fn(), onLockedChannelsChange: vi.fn(),
      onApplyEdit: (edit: unknown) => { applied.push(edit) }, onCancel: vi.fn(),
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (el: React.ReactElement) => act(() => root.render(el))
    const lockedInput = () => host.querySelector<HTMLInputElement>('[data-weight-panel-locked-vertices]')!
    const channelInput = () => host.querySelector<HTMLInputElement>('[data-weight-panel-locked-channels]')!
    const mirrorButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent!.includes('Mirror weights'))!
    const summary = () => host.querySelector('[data-weight-lock-summary]')!.textContent!
    try {
      // Part A with locks + mirror active.
      render(createElement(WeightAuthoringPanel, {
        ...baseProps, document: docA, lockedVertexIds: ['v-tip'],
        lockedChannels: [{ vertexId: 'v-tip', joint: 'elbow', weight: 1 }],
        mirrorPairs: [{ sourceVertexId: 'v-tip', targetVertexId: 'v-side' }],
        mirrorBindingMap: { shoulder: 'shoulder', elbow: 'elbow' },
      }))
      expect(lockedInput().value).toContain('v-tip')
      expect(channelInput().value).toContain('v-tip:elbow:1')
      expect(summary()).toContain('Locked vertices: 1')
      expect(mirrorButton().disabled).toBe(false)

      // Project/part change: host clears locks+mirror (App render-phase
      // reset passes empty props; panel also resets on scope change).
      render(createElement(WeightAuthoringPanel, {
        ...baseProps, document: docB, lockedVertexIds: [], lockedChannels: [],
      }))
      expect(lockedInput().value).toBe('')
      expect(channelInput().value).toBe('')
      expect(summary()).toContain('Locked vertices: 0')
      expect(summary()).toContain('Locked channels: 0')
      expect(mirrorButton().disabled).toBe(true)
      expect(mirrorButton().textContent).toContain('explicit counterpart')

      // Rigid apply after transition ignores the stale elbow:1 lock.
      const rigid = [...host.querySelectorAll('button')].find((b) => b.textContent!.startsWith('Rigid assign'))!
      expect(rigid.disabled).toBe(false)
      act(() => rigid.click())
      const applyBtn = [...host.querySelectorAll('button')].find((b) => b.textContent!.includes('Apply weight edit'))!
      expect(applyBtn.disabled).toBe(false)
      act(() => applyBtn.click())
      expect(applied).toHaveLength(1)
      const session = new EditorSession(docB)
      expect(session.apply(applied[0] as never, 'rigid')).toBe(true)
      expect(rowOfHelper(session.document, 'v-tip')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])

      // Remount lagging host: stale props first, then host clears in a later
      // render (old effect timing) — panel must follow props, not its draft.
      render(createElement(WeightAuthoringPanel, {
        ...baseProps, key: 'remounted', document: docB, lockedVertexIds: ['v-elbow'],
        lockedChannels: [{ vertexId: 'v-elbow', joint: 'elbow', weight: 0.5 }],
        mirrorPairs: [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
        mirrorBindingMap: { elbow: 'elbow' },
      }))
      expect(lockedInput().value).toContain('v-elbow')
      render(createElement(WeightAuthoringPanel, {
        ...baseProps, key: 'remounted', document: docB, lockedVertexIds: [], lockedChannels: [],
      }))
      expect(lockedInput().value).toBe('')
      expect(channelInput().value).toBe('')
      expect(summary()).toContain('Locked vertices: 0')
      expect(mirrorButton().disabled).toBe(true)
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })
})
