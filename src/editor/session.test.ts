import { describe, expect, it } from 'vitest'
import {
  ProjectDocumentValidationError,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from './document'
import { createSampleDocument } from './document.fixtures'
import {
  BALANCED_NEW_PROJECT_GRAIN,
  EditorSession,
  balancedNewProjectPresentation,
  createNewSessionDocument,
  startNewSession,
} from './session'

function translatePartX(
  document: ProjectDocument,
  partId: string,
  delta: number,
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? {
            ...part,
            position: { ...part.position, x: part.position.x + delta },
          }
        : part,
    ),
  }
}

/** Copy only the touched texture buffer, as a brush gesture would. */
function paintPixel(
  document: ProjectDocument,
  textureId: string,
  offset: number,
  rgba: readonly [number, number, number, number],
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) => {
      if (texture.id !== textureId) {
        return texture
      }

      const pixels = texture.pixels.slice()
      pixels.set(rgba, offset)
      return { ...texture, pixels }
    }),
  }
}

describe('EditorSession', () => {
  it('keeps baseline-relative previews guarded only at release and records one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const baseline = session.committedDocument
    const startX = start.parts[1]!.position.x
    let guardCalls = 0
    let publishHookCalls = 0
    session.setEditGuard(() => {
      guardCalls += 1
      return null
    })
    session.setBeforePublishHook((_before, after) => {
      publishHookCalls += 1
      return after
    })

    session.begin()
    // A7 pose-preview samples stay outside the document; the exact absolute
    // final sample is flushed through session.preview before release.
    expect(session.committedDocument).toBe(baseline)
    expect(session.revision).toBe(0)
    session.preview((current) => translatePartX(current, 'part-sign', 2.5))
    expect(session.document.parts[1]!.position.x).toBeCloseTo(startX + 2.5)
    expect(session.committedDocument).toBe(baseline)
    expect(guardCalls).toBe(0)
    expect(publishHookCalls).toBe(0)

    expect(session.commit()).toBe(true)
    expect(guardCalls).toBe(1)
    expect(publishHookCalls).toBe(1)
    expect(session.revision).toBe(1)
    expect(session.document.parts[1]!.position.x).toBeCloseTo(startX + 2.5)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(guardCalls).toBe(1)

    // Cancel restores the baseline with no guard, history or publish hook.
    session.begin()
    session.preview((current) => translatePartX(current, 'part-sign', 4))
    expect(session.cancel()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(guardCalls).toBe(1)
    expect(publishHookCalls).toBe(1)

    // A no-op release (fresh snapshot with baseline values) commits nothing
    // and never reaches the commit guard.
    session.begin()
    session.preview((current) => translatePartX(current, 'part-sign', 0))
    expect(session.commit()).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(guardCalls).toBe(1)
  })

  it('commits a three-preview drag as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 0.1))
    session.preview((document) => translatePartX(document, 'part-sign', 0.2))
    session.preview((document) => translatePartX(document, 'part-sign', 0.3))

    // Each preview starts from the gesture baseline instead of accumulating.
    expect(session.document.parts[1].position.x).toBeCloseTo(0.3)
    expect(session.commit()).toBe(true)
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.undo()).toBe(false)
  })

  it('cancels a gesture back to the exact starting document and pixels', () => {
    const start = createSampleDocument()
    const originalTexture = start.textures[0]
    const originalBytes = Uint8Array.from(originalTexture.pixels)
    const session = new EditorSession(start)

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 2))
    session.preview((document) =>
      paintPixel(document, 'texture-sign', 0, [1, 2, 3, 4]),
    )

    expect(session.document).not.toBe(start)
    expect(originalTexture.pixels[0]).toBe(255)

    expect(session.cancel()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures[0].pixels).toBe(originalTexture.pixels)
    expect(Array.from(session.document.textures[0].pixels)).toEqual(
      Array.from(originalBytes),
    )
    expect(session.canUndo).toBe(false)
  })

  it('records no undo step for a no-op gesture', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 0))
    session.preview((document) => ({ ...document, name: document.name }))

    expect(session.commit()).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.undo()).toBe(false)
  })

  it('undoes a committed texture edit to the prior bytes', () => {
    const start = createSampleDocument()
    const originalTexture = start.textures[0]
    const originalBytes = Uint8Array.from(originalTexture.pixels)
    const session = new EditorSession(start)

    session.begin()
    session.preview((document) =>
      paintPixel(document, 'texture-sign', 0, [1, 2, 3, 4]),
    )
    session.preview((document) =>
      paintPixel(
        paintPixel(document, 'texture-sign', 0, [1, 2, 3, 4]),
        'texture-sign',
        4,
        [5, 6, 7, 8],
      ),
    )

    const previewTexture = session.document.textures[0]
    expect(previewTexture).not.toBe(originalTexture)
    expect(previewTexture.pixels).not.toBe(originalTexture.pixels)
    expect(Array.from(previewTexture.pixels.slice(0, 8))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    expect(Array.from(originalTexture.pixels)).toEqual(Array.from(originalBytes))

    expect(session.commit()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures[0].pixels).toBe(originalTexture.pixels)
    expect(Array.from(session.document.textures[0].pixels)).toEqual(
      Array.from(originalBytes),
    )
  })

  it('keeps the committed snapshot paired with the revision during a preview', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 0.5))

    expect(session.document).not.toBe(start)
    expect(session.document.parts[1].position.x).toBeCloseTo(0.5)
    expect(session.committedDocument).toBe(start)

    session.commit()
    expect(session.committedDocument).toBe(session.document)
    expect(session.committedDocument.parts[1].position.x).toBeCloseTo(0.5)
  })

  it('applies a discrete edit as one undo step and ignores a no-op edit', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    expect(
      session.apply((document) => translatePartX(document, 'part-sign', 1)),
    ).toBe(true)
    expect(session.apply((document) => document)).toBe(false)
    expect(session.apply((document) => ({ ...document }))).toBe(false)
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.undo()).toBe(false)
  })

  it('redoes an undone edit until a new edit branches the history', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    expect(session.canRedo).toBe(false)
    expect(
      session.apply((document) => translatePartX(document, 'part-sign', 1)),
    ).toBe(true)
    const edited = session.document

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canRedo).toBe(true)

    expect(session.redo()).toBe(true)
    expect(session.document).toBe(edited)
    expect(session.canRedo).toBe(false)
    expect(session.redo()).toBe(false)

    expect(session.undo()).toBe(true)
    expect(
      session.apply((document) => translatePartX(document, 'part-sign', 2)),
    ).toBe(true)
    expect(session.canRedo).toBe(false)

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(false)
    expect(session.document).toBe(start)
  })

  it('keeps redo steps for a no-op commit but clears them on a real commit', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    session.undo()
    expect(session.canRedo).toBe(true)

    session.begin()
    session.preview((document) => document)
    expect(session.commit()).toBe(false)
    expect(session.canRedo).toBe(true)

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 3))
    expect(session.commit()).toBe(true)
    expect(session.canRedo).toBe(false)
  })

  it('starts a fresh history when replacing the open document', () => {
    const start = createSampleDocument()
    const replacement = createProject({ id: 'opened', name: 'Opened project' })
    const session = new EditorSession(start)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    session.replaceDocument(replacement)

    expect(session.document).toBe(replacement)
    expect(session.canUndo).toBe(false)
    expect(session.undo()).toBe(false)
  })

  it('keeps the current document when a replacement is invalid', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const invalid = { ...createSampleDocument(), name: '' }

    expect(() => session.replaceDocument(invalid)).toThrow(
      ProjectDocumentValidationError,
    )
    expect(session.document).toBe(start)
  })

  it('publishes previews and committed changes to subscribers', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const seen: ProjectDocument[] = []
    const unsubscribe = session.subscribe((document) => seen.push(document))

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 0.5))
    session.commit()
    session.undo()

    expect(seen).toHaveLength(3)
    expect(seen[0].parts[1].position.x).toBeCloseTo(0.5)
    expect(seen[2]).toBe(start)

    unsubscribe()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(seen).toHaveLength(3)
  })

  it('starts a fresh empty session with no history', () => {
    const session = new EditorSession(createSampleDocument())
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const revision = session.revision

    const document = startNewSession(session)

    expect(document).toBe(session.document)
    expect(document.name).toBe('Untitled project')
    expect(document.groups).toEqual([])
    expect(document.parts).toEqual([])
    expect(document.textures).toEqual([])
    expect(document.clips).toEqual([])
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(session.revision).toBeGreaterThan(revision)
  })

  it('creates an independent document for each new session', () => {
    expect(createNewSessionDocument()).not.toBe(createNewSessionDocument())
  })

  it('keeps the current session when the new document is invalid', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const edited = session.document

    expect(() =>
      startNewSession(session, () => ({ ...createNewSessionDocument(), name: '' })),
    ).toThrow(ProjectDocumentValidationError)
    expect(session.document).toBe(edited)
    expect(session.canUndo).toBe(true)
  })

  it('keeps committed recovery identity stable across previews, commits and undo', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 2))
    const previewed = session.document
    expect(session.committedDocument).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.isEditing).toBe(true)

    expect(session.commit()).toBe(true)
    expect(session.committedDocument).toBe(previewed)
    expect(session.revision).toBe(1)
    expect(session.isEditing).toBe(false)

    expect(session.undo()).toBe(true)
    expect(session.committedDocument).toBe(start)
    expect(session.revision).toBe(2)
  })

  it('publishes commit and replacement transitions independently of document identity', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const seen: Array<{
      document: ProjectDocument
      revision: number
      generation: number
      editing: boolean
    }> = []
    session.subscribe((document) => {
      seen.push({
        document,
        revision: session.revision,
        generation: session.generation,
        editing: session.isEditing,
      })
    })

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 0.5))
    const previewed = session.document
    expect(session.commit()).toBe(true)
    // The commit republishes the preview object under a newer revision and
    // with editing finished; observers must use revision/state, not identity.
    expect(seen[0].document).toBe(previewed)
    expect(seen[0].revision).toBe(0)
    expect(seen[0].editing).toBe(true)
    expect(seen[1].document).toBe(previewed)
    expect(seen[1].revision).toBe(1)
    expect(seen[1].editing).toBe(false)

    expect(session.undo()).toBe(true)
    expect(seen[2].document).toBe(start)
    expect(seen[2].revision).toBe(2)
    expect(seen[2].generation).toBe(0)

    const replacement = createProject({ id: 'replacement', name: 'Replacement' })
    session.replaceDocument(replacement)
    expect(seen[3].document).toBe(replacement)
    expect(seen[3].revision).toBe(3)
    expect(seen[3].generation).toBe(1)
  })
})

describe('Balanced default for new projects (P05)', () => {
  const BALANCED = { cellPx: 2, strength: 0.65, bands: 4 }

  it('fresh editor document starts explicitly Balanced and validates', () => {
    const document = createNewSessionDocument()
    expect(document.presentation).toEqual({
      ditheredLighting: true,
      grain: BALANCED,
    })
    expect(BALANCED_NEW_PROJECT_GRAIN).toEqual(BALANCED)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('fresh session is clean at revision zero with no history', () => {
    const session = new EditorSession(createNewSessionDocument())
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(session.committedDocument.presentation?.grain).toEqual(BALANCED)
  })

  it('UI New path (startNewSession) also starts Balanced, history reset', () => {
    const session = new EditorSession(createSampleDocument())
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const document = startNewSession(session)
    expect(document.presentation).toEqual({
      ditheredLighting: true,
      grain: BALANCED,
    })
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
  })

  it('each new document owns an independent grain record', () => {
    const first = createNewSessionDocument()
    const second = createNewSessionDocument()
    expect(first.presentation?.grain).toEqual(second.presentation?.grain)
    expect(first.presentation?.grain).not.toBe(second.presentation?.grain)
    expect(first.presentation?.grain).not.toBe(BALANCED_NEW_PROJECT_GRAIN)
    expect(balancedNewProjectPresentation().grain).not.toBe(
      BALANCED_NEW_PROJECT_GRAIN,
    )
  })

  it('generic createProject stays free of default injection', () => {
    const document = createProject({ name: 'Generic' })
    expect(document.presentation).toBeUndefined()
    expect('presentation' in document).toBe(false)
  })

  it('opening a legacy project without grain retains its appearance', () => {
    const legacy = createProject({ id: 'legacy', name: 'Legacy project' })
    const session = new EditorSession(createSampleDocument())
    session.replaceDocument(legacy)
    expect(session.document).toBe(legacy)
    expect(session.document.presentation).toBeUndefined()
    expect(session.canUndo).toBe(false)
    // No fields gained, no edit recorded by the replacement itself.
    expect(validateProjectDocument(session.document)).toEqual([])
  })

  it('opening a saved-Off project keeps Off and gains no grain field', () => {
    const savedOff = createProject({
      id: 'saved-off',
      name: 'Saved off',
      presentation: { ditheredLighting: false },
    })
    const session = new EditorSession(createSampleDocument())
    session.replaceDocument(savedOff)
    expect(session.document.presentation).toEqual({ ditheredLighting: false })
    expect(session.document.presentation?.grain).toBeUndefined()
    expect('grain' in (session.document.presentation ?? {})).toBe(false)
  })

  it('opening saved-Off with an authored profile preserves that profile', () => {
    const custom = { cellPx: 3, strength: 0.5, bands: 5 }
    const saved = createProject({
      id: 'saved-custom',
      name: 'Saved custom',
      presentation: { ditheredLighting: false, grain: { ...custom } },
    })
    const session = new EditorSession(createSampleDocument())
    session.replaceDocument(saved)
    expect(session.document.presentation).toEqual({
      ditheredLighting: false,
      grain: custom,
    })
  })
})

describe('EditorSession.replaceHistoryTip (X7)', () => {
  /** Session at a tip with a live redo entry: apply A, apply B, undo to A. */
  function sessionWithRedoTip() {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const afterA = session.document
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const afterB = session.document
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterA)
    return { start, session, afterA, afterB }
  }

  function expectUntouched(
    session: EditorSession,
    expected: {
      document: ProjectDocument
      revision: number
      undoDepth: number
      afterB: ProjectDocument
    },
  ): void {
    expect(session.document).toBe(expected.document)
    expect(session.revision).toBe(expected.revision)
    expect(session.undoDepth).toBe(expected.undoDepth)
    expect(session.canRedo).toBe(true)
    // The redo entry survived: redoing still reaches the pre-undo tip.
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(expected.afterB)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(expected.document)
  }

  it('replaces the tip from the baseline in one history entry (positive control)', () => {
    const { start, session, afterA } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()
    expect(proof).not.toBeNull()
    const depthBefore = session.undoDepth
    const result = session.replaceHistoryTip(proof, (baseline) => {
      expect(baseline).toBe(start)
      return translatePartX(baseline, 'part-sign', 5)
    })
    expect(result.replaced).toBe(true)
    expect(result.unchanged).toBe(false)
    expect(session.undoDepth).toBe(depthBefore)
    expect(session.canRedo).toBe(false)
    expect(session.document).not.toBe(afterA)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('an edit that throws leaves current, revision, history and redo untouched', () => {
    const { session, afterB } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()!
    const snapshot = {
      document: session.document,
      revision: session.revision,
      undoDepth: session.undoDepth,
      afterB,
    }
    expect(() =>
      session.replaceHistoryTip(proof, () => {
        throw new Error('edit boom')
      }),
    ).toThrow('edit boom')
    expectUntouched(session, snapshot)
  })

  it('a beforePublishHook that throws leaves the session untouched', () => {
    const { session, afterB } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()!
    const snapshot = {
      document: session.document,
      revision: session.revision,
      undoDepth: session.undoDepth,
      afterB,
    }
    let hookCalls = 0
    session.setBeforePublishHook(() => {
      hookCalls += 1
      throw new Error('hook boom')
    })
    expect(() =>
      session.replaceHistoryTip(proof, (baseline) =>
        translatePartX(baseline, 'part-sign', 9),
      ),
    ).toThrow('hook boom')
    expect(hookCalls).toBe(1)
    session.setBeforePublishHook(null)
    expectUntouched(session, snapshot)
  })

  it('an edit guard rejection leaves the session untouched', () => {
    const { session, afterB } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()!
    const snapshot = {
      document: session.document,
      revision: session.revision,
      undoDepth: session.undoDepth,
      afterB,
    }
    session.setEditGuard(() => 'guard says no')
    expect(() =>
      session.replaceHistoryTip(proof, (baseline) =>
        translatePartX(baseline, 'part-sign', 9),
      ),
    ).toThrow('guard says no')
    session.setEditGuard(null)
    expectUntouched(session, snapshot)
  })

  it('a forged proof is refused without invoking the edit', () => {
    const { start, session, afterA } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()!
    const forgeries = [
      { ...proof, generation: proof.generation + 1 },
      { ...proof, revision: proof.revision + 1 },
      { ...proof, undoDepth: proof.undoDepth + 1 },
      { ...proof, document: start },
      { ...proof, previousDocument: afterA },
      null,
      'not-a-proof',
    ]
    for (const forged of forgeries) {
      let editCalls = 0
      const result = session.replaceHistoryTip(forged, (baseline) => {
        editCalls += 1
        return baseline
      })
      expect(result.replaced).toBe(false)
      expect(result.unchanged).toBe(false)
      expect(result.reason).not.toBeNull()
      expect(editCalls).toBe(0)
    }
    expect(session.document).toBe(afterA)
    expect(session.undoDepth).toBe(1)
  })

  it('capture is null and replace refuses during an active transaction', () => {
    const { session, afterA } = sessionWithRedoTip()
    const proof = session.captureHistoryTip()!
    session.begin()
    expect(session.captureHistoryTip()).toBeNull()
    let editCalls = 0
    const result = session.replaceHistoryTip(proof, (baseline) => {
      editCalls += 1
      return baseline
    })
    expect(result.replaced).toBe(false)
    expect(result.reason).toContain('Finish the current edit')
    expect(editCalls).toBe(0)
    session.cancel()
    expect(session.document).toBe(afterA)
    // The proof is still valid once the gesture ends without committing.
    expect(session.captureHistoryTip()).not.toBeNull()
  })

  it('capture is null with empty history', () => {
    const session = new EditorSession(createSampleDocument())
    expect(session.captureHistoryTip()).toBeNull()
  })
})
