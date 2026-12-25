import { describe, expect, it } from 'vitest'
import { createPart, createProject, type ProjectDocument } from '../document'
import { createBoxMesh, createPlaneMesh } from '../primitives'
import { createPartViewState } from '../editability'
import { EditorSession } from '../session'
import { createLiveEditorApi } from '../../scripting/liveEditorApi'
import { buildMeshAdjacency } from '../meshAdjacency'
import { runSupportedApertureAction } from './supportedApertures'

function boxDocument(): ProjectDocument {
  return createProject({
    id: 'aperture-cmd-box',
    name: 'Aperture cmd box',
    parts: [createPart({ id: 'box', name: 'Box', mesh: createBoxMesh({ idPrefix: 'box' }) })],
  })
}

function panelDocument(): ProjectDocument {
  return createProject({
    id: 'aperture-cmd-panel',
    name: 'Aperture cmd panel',
    parts: [createPart({ id: 'sign', name: 'Sign', mesh: createPlaneMesh({ idPrefix: 'sign' }) })],
  })
}

function setup(
  document: ProjectDocument,
  lockedPartIds: readonly string[] = [],
  hiddenPartIds: readonly string[] = [],
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds: [...lockedPartIds], hiddenPartIds: [...hiddenPartIds] }),
  })
  return { session, api }
}

describe('G5 create-supported-aperture DSL command', () => {
  it('cuts a beveled recess with manifold topology and one undo', () => {
    const { session, api } = setup(boxDocument())
    const before = JSON.stringify(session.document)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'recess',
        margin: 0.15,
        depth: 0.3,
        bevelWidth: 0.05,
        bevelSegments: 2,
      }],
    })
    expect(result.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    const part = session.document.parts.find((entry) => entry.id === 'box')!
    expect(part.mesh.faces.length).toBeGreaterThan(6)
    for (const edge of buildMeshAdjacency(part.mesh).edges) {
      expect(edge.occurrences).toHaveLength(2)
    }
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)

    // UI action twin shares the same one-undo contract with expectedRevision.
    const action = runSupportedApertureAction({
      session,
      spec: { partId: 'box', faceId: 'box-face-front', mode: 'recess', margin: 0.15, depth: 0.3 },
      expectedRevision: session.revision,
      viewState: createPartViewState({}),
    })
    expect(action.applied).toBe(true)
    expect(session.undoDepth).toBe(1)
    const stale = runSupportedApertureAction({
      session,
      spec: { partId: 'box', faceId: 'box-face-front', mode: 'recess', margin: 0.15, depth: 0.3 },
      expectedRevision: 99,
    })
    expect(stale.applied).toBe(false)
    expect(stale.code).toBe('stale-revision')
  })

  it('cuts an open passage with no hidden cap and preserves inset allocation reporting', () => {
    const { session, api } = setup(boxDocument())
    const passage = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'passage',
        margin: 0.15,
        bevelWidth: 0.05,
        bevelSegments: 1,
        oppositeFaceId: 'box-face-back',
      }],
    })
    expect(passage.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)

    const inset = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'inset',
      }],
    })
    expect(inset.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(session.document.parts.find((part) => part.id === 'box')!.mesh.faces.length).toBe(10)
  })

  it('supports panel passage thickness and maps locks/seams/spec errors with exact codes', () => {
    const panel = setup(panelDocument())
    const result = panel.api.execute({
      dslVersion: 1,
      baseRevision: panel.session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'sign',
        faceId: 'sign-face-top',
        mode: 'passage',
        margin: 0.15,
        thickness: 0.2,
      }],
    })
    expect(result.ok).toBe(true)
    expect(panel.session.undoDepth).toBe(1)

    const locked = setup(boxDocument(), ['box'])
    const before = JSON.stringify(locked.session.document)
    const lockRefusal = locked.api.execute({
      dslVersion: 1,
      baseRevision: locked.session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'recess',
        margin: 0.15,
        depth: 0.3,
      }],
    })
    expect(lockRefusal.ok).toBe(false)
    if (!lockRefusal.ok) {
      expect(lockRefusal.issues.map((issue) => issue.code)).toContain('part-locked')
      expect(lockRefusal.issues[0].message).toContain('[locked-part]')
    }
    expect(JSON.stringify(locked.session.document)).toBe(before)
    expect(locked.session.revision).toBe(0)

    const seam = setup(boxDocument())
    const seamRefusal = seam.api.execute({
      dslVersion: 1,
      baseRevision: seam.session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'recess',
        margin: 0.5,
        depth: 0.3,
      }],
    })
    expect(seamRefusal.ok).toBe(false)
    if (!seamRefusal.ok) {
      expect(seamRefusal.issues.map((issue) => issue.code)).toEqual(['invalid-supported-aperture'])
      expect(seamRefusal.issues[0].message).toContain('[crossing-seam]')
      expect(seamRefusal.issues[0].path).toBe('commands[0].margin')
    }
    expect(seam.session.revision).toBe(0)

    const unknown = setup(boxDocument())
    const unknownRefusal = unknown.api.execute({
      dslVersion: 1,
      baseRevision: unknown.session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'missing-face',
        mode: 'recess',
        margin: 0.15,
        depth: 0.3,
      }],
    })
    expect(unknownRefusal.ok).toBe(false)
    if (!unknownRefusal.ok) {
      expect(unknownRefusal.issues.map((issue) => issue.code)).toEqual(['unknown-node'])
      expect(unknownRefusal.issues[0].message).toContain('[unknown-face]')
    }
  })

  it('shape-validates mode, bevelSegments and numeric fields with exact paths', () => {
    const { session, api } = setup(boxDocument())
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'create-supported-aperture',
        partId: 'box',
        faceId: 'box-face-front',
        mode: 'bogus',
        bevelSegments: 4,
        margin: 'wide',
      }],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.path).sort()).toEqual([
        'commands[0].bevelSegments',
        'commands[0].margin',
        'commands[0].mode',
      ])
      expect(result.issues.every((issue) => issue.code === 'invalid-supported-aperture')).toBe(true)
    }
    expect(session.revision).toBe(0)
  })
})
