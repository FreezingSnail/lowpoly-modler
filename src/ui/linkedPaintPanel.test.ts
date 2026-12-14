/**
 * Linked-copy paint panel model + surface tests (REI.4).
 *
 * The model is derived from a real linked assembly: two stamped copies of a
 * paintable source, one protected copy face. The panel render assertions pin
 * the user-facing scope wording and the resolve-before-refresh affordances.
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi, inspectInstanceLinks } from '../scripting/liveEditorApi'
import type { ProjectDocument } from '../editor/document'
import PaintLinkedPanel from './LinkedPaintPanel'
import {
  buildPaintLinkedModel,
  paintLinkCopyScope,
  paintLinkRefreshRisk,
  paintLinkSourceScope,
  resolvePaintLinkRole,
} from './linkedPaintModel'

function linkedStorefront() {
  const session = new EditorSession(createSampleDocument())
  const api = createLiveEditorApi({ session })
  const first = api.execute({
    dslVersion: 1,
    baseRevision: session.revision,
    commands: [{
      type: 'instance-group',
      groupId: 'group-building',
      linked: true,
      placements: [
        { id: 'copy-one', position: { x: 6, y: 0, z: 0 } },
        { id: 'copy-two', position: { x: 12, y: 0, z: 0 } },
      ],
    }],
  })
  expect(first.ok).toBe(true)
  const document = session.document
  const link = document.instanceLinks!.find(
    (candidate) => candidate.copyRootId === 'copy-one-group-building',
  )!
  return {
    session,
    api,
    document,
    link,
    sourceFaceId: 'face-wall-front',
    copyFaceId: link.faceIds['face-wall-front'],
    copyTwoFaceId: document.instanceLinks!.find(
      (candidate) => candidate.copyRootId === 'copy-two-group-building',
    )!.faceIds['face-wall-front'],
  }
}

function protect(
  run: ReturnType<typeof linkedStorefront>,
  copyRootId: string,
  faceIds: string[],
) {
  expect(run.api.execute({
    dslVersion: 1,
    baseRevision: run.session.revision,
    commands: [{ type: 'set-instance-paint-override', copyRootId, faceIds }],
  }).ok).toBe(true)
}

const NONE = { partIds: [], groupIds: [], faceIds: [] }

describe('linked paint panel model (REI.4)', () => {
  it('resolves the selected copy and its mapped source face', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const document = run.session.document
    const rows = inspectInstanceLinks(document)
    const model = buildPaintLinkedModel(
      document,
      {
        partIds: ['copy-one-part-wall'],
        groupIds: [],
        faceIds: [run.copyFaceId],
      },
      rows,
    )
    expect(model.kind).toBe('copy')
    if (model.kind !== 'copy') return
    expect(model.copy.copyRootId).toBe('copy-one-group-building')
    expect(model.copy.sourceName).toBe('Building')
    expect(model.otherCopyCount).toBe(1)
    expect(model.copy.overrideCount).toBe(1)
    expect(model.selectedMappedFaceIds).toEqual([run.copyFaceId])
    expect(model.selectedUnmappedFaceCount).toBe(0)
    const protectedRow = model.copy.faces.find((row) => row.protected)!
    expect(protectedRow.sourceFaceId).toBe(run.sourceFaceId)
    expect(protectedRow.sourcePartName).toBe('Wall')
    expect(protectedRow.sourcePresent).toBe(true)
    expect(protectedRow.copyPresent).toBe(true)
    expect(paintLinkCopyScope(model)).toContain('Copy Building')
    expect(paintLinkCopyScope(model)).toContain('1 other copy is not affected')
    expect(paintLinkRefreshRisk(model)).toEqual({ blocked: false })
  })

  it('resolves the source role and states which copies follow the paint', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const document = run.session.document
    const role = resolvePaintLinkRole(document, {
      partIds: [],
      groupIds: ['group-building'],
      faceIds: [],
    })
    expect(role).toEqual(expect.objectContaining({ kind: 'source', sourceGroupId: 'group-building' }))
    const model = buildPaintLinkedModel(
      document,
      {
        partIds: ['part-wall'],
        groupIds: [],
        faceIds: ['face-wall-front'],
      },
      inspectInstanceLinks(document),
    )
    expect(model.kind).toBe('source')
    if (model.kind !== 'source') return
    expect(model.copies.map((copy) => copy.copyRootId)).toEqual([
      'copy-one-group-building',
      'copy-two-group-building',
    ])
    expect(model.overrideCount).toBe(1)
    expect(model.selectedMappedSourceFaceIds).toEqual(['face-wall-front'])
    const scope = paintLinkSourceScope(model)
    expect(scope).toContain('Editing source Building')
    expect(scope).toContain('2 linked copies')
    expect(scope).toContain('1 copy-local face stays put')
  })

  it('keeps other copies intact when one copy has a missing source face', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const orphaned: ProjectDocument = {
      ...run.session.document,
      instanceLinks: run.session.document.instanceLinks!.map((link) =>
        link.copyRootId === 'copy-one-group-building'
          ? { ...link, paintOverrides: { 'part-wall': ['face-missing'] } }
          : link,
      ),
    }
    const model = buildPaintLinkedModel(
      orphaned,
      {
        partIds: [],
        groupIds: ['copy-one-group-building'],
        faceIds: [],
      },
      inspectInstanceLinks(orphaned),
    )
    expect(model.kind).toBe('copy')
    if (model.kind !== 'copy') return
    expect(model.copy.missingSourceFaceCount).toBe(1)
    expect(model.copy.faces.some(
      (row) => row.sourceFaceId === 'face-missing' && row.protected && !row.sourcePresent,
    )).toBe(true)
    const risk = paintLinkRefreshRisk(model)
    expect(risk.blocked).toBe(true)
    if (!risk.blocked) return
    expect(risk.reason).toContain('clear that marking')

    // The sibling copy is untouched: no overrides, no missing source faces.
    const sibling = buildPaintLinkedModel(
      orphaned,
      {
        partIds: [],
        groupIds: ['copy-two-group-building'],
        faceIds: [],
      },
      inspectInstanceLinks(orphaned),
    )
    expect(sibling.kind).toBe('copy')
    if (sibling.kind !== 'copy') return
    expect(sibling.copy.overrideCount).toBe(0)
    expect(sibling.copy.missingSourceFaceCount).toBe(0)
    expect(paintLinkRefreshRisk(sibling)).toEqual({ blocked: false })
  })

  it('ignores selections outside a linked assembly', () => {
    const run = linkedStorefront()
    const model = buildPaintLinkedModel(run.session.document, NONE)
    expect(model).toEqual({ kind: 'none' })
    expect(resolvePaintLinkRole(run.session.document, NONE)).toBeNull()
  })
})

describe('PaintLinkedPanel surface (REI.4)', () => {
  const feedback = (ok: boolean, code?: string, message = 'message') => ({
    ok,
    code,
    message,
  })

  it('renders copy controls, the marking reset and the source shortcut', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const document = run.session.document
    const model = buildPaintLinkedModel(
      document,
      {
        partIds: ['copy-one-part-wall'],
        groupIds: [],
        faceIds: [run.copyFaceId],
      },
      inspectInstanceLinks(document),
    )
    const html = renderToStaticMarkup(
      createElement(PaintLinkedPanel, {
        model,
        onProtectFaces: () => feedback(true),
        onResetFaces: () => feedback(true),
        onRefresh: () => feedback(true),
        onDetach: () => feedback(true),
        onSelectSource: () => undefined,
        onSelectCopy: () => undefined,
      }),
    )
    expect(html).toContain('data-paint-linked-panel="copy"')
    expect(html).toContain('Copy Building')
    expect(html).toContain('data-paint-link-protect-selected')
    expect(html).toContain('data-paint-link-face-picker')
    expect(html).toContain(`data-paint-link-reset="${run.copyFaceId}"`)
    expect(html).toContain('data-paint-link-reset-all')
    expect(html).toContain('data-paint-link-refresh')
    expect(html).toContain('data-paint-link-source')
    expect(html).toContain('data-paint-link-detach')
  })

  it('exposes missing source faces and blocks refresh until resolved', () => {
    const run = linkedStorefront()
    const orphaned: ProjectDocument = {
      ...run.session.document,
      instanceLinks: run.session.document.instanceLinks!.map((link) =>
        link.copyRootId === 'copy-one-group-building'
          ? { ...link, paintOverrides: { 'part-wall': ['face-missing'] } }
          : link,
      ),
    }
    const model = buildPaintLinkedModel(
      orphaned,
      { partIds: [], groupIds: ['copy-one-group-building'], faceIds: [] },
      inspectInstanceLinks(orphaned),
    )
    const html = renderToStaticMarkup(
      createElement(PaintLinkedPanel, {
        model,
        onProtectFaces: () => feedback(true),
        onResetFaces: () => feedback(true),
        onRefresh: () => feedback(true),
        onDetach: () => feedback(true),
        onSelectSource: () => undefined,
        onSelectCopy: () => undefined,
      }),
    )
    expect(html).toContain('data-paint-link-risk="missing-source"')
    expect(html).toContain('source face missing')
    // The refresh button is disabled outright.
    expect(html).toMatch(/data-paint-link-refresh=""[^>]*disabled/s)
  })

  it('renders the source scope with copy rows and select actions', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const document = run.session.document
    const model = buildPaintLinkedModel(
      document,
      { partIds: [], groupIds: ['group-building'], faceIds: [] },
      inspectInstanceLinks(document),
    )
    const html = renderToStaticMarkup(
      createElement(PaintLinkedPanel, {
        model,
        onProtectFaces: () => feedback(true),
        onResetFaces: () => feedback(true),
        onRefresh: () => feedback(true),
        onDetach: () => feedback(true),
        onSelectSource: () => undefined,
        onSelectCopy: () => undefined,
      }),
    )
    expect(html).toContain('data-paint-linked-panel="source"')
    expect(html).toContain('Editing source Building')
    expect(html).toContain('data-paint-link-select-copy="copy-one-group-building"')
    expect(html).toContain('data-paint-link-select-copy="copy-two-group-building"')
    expect(html).toContain('1 copy-local face')
  })

  it('surfaces a refresh conflict with resolve-before-refresh guidance', () => {
    const run = linkedStorefront()
    protect(run, 'copy-one-group-building', [run.copyFaceId])
    const document = run.session.document
    const model = buildPaintLinkedModel(
      document,
      { partIds: [], groupIds: ['copy-one-group-building'], faceIds: [] },
      inspectInstanceLinks(document),
    )
    const html = renderToStaticMarkup(
      createElement(PaintLinkedPanel, {
        model,
        initialFeedback: feedback(
          false,
          'paint-override-conflict',
          'paint override cannot refresh: face paint rects are not representable',
        ),
        onProtectFaces: () => feedback(true),
        onResetFaces: () => feedback(true),
        onRefresh: () => feedback(true),
        onDetach: () => feedback(true),
        onSelectSource: () => undefined,
        onSelectCopy: () => undefined,
      }),
    )
    expect(html).toContain('data-paint-link-feedback="error"')
    expect(html).toContain('data-paint-link-code="paint-override-conflict"')
    expect(html).toContain('data-paint-link-resolution')
    expect(html).toContain('Other copies are untouched either way')
  })
})
