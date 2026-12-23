import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { createPartViewState } from './editability'
import { createBoxMesh, createPlaneMesh } from './primitives'
import { EditorSession } from './session'
import { cutFace } from './cutFace'
import {
  adjustCommittedCut,
  adjustCutFaceAdjustPreview,
  applyCutFaceAdjustPreview,
  captureCommittedCutAdjustment,
  cutFaceAffectedCount,
  describeCommittedCutAdjustment,
  openCutFaceAdjustPreview,
  probeJoinParts,
  type CommittedCutAdjustment,
} from './cutFaceAdjust'
import { runJoinPartsAction } from './joinPartsAction'

function paintedSignDocument(): ProjectDocument {
  const part = createPart({
    id: 'sign',
    name: 'Sign',
    mesh: createPlaneMesh({ idPrefix: 'sign' }),
  })
  const start = createProject({
    id: 'project-sign-adjust',
    name: 'Sign adjust',
    parts: [part],
  })
  const allocated = allocateUv(start, 'sign', ['sign-face-top']).document
  return fillFaceInDocument(allocated, 'sign-face-top', [40, 180, 80, 255])
}

function paintedBoxDocument(): ProjectDocument {
  const part = createPart({
    id: 'box',
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: 'box' }),
  })
  const start = createProject({
    id: 'project-box-adjust',
    name: 'Box adjust',
    parts: [part],
  })
  const allocated = allocateUv(start, 'box', [
    'box-face-front',
    'box-face-bottom',
    'box-face-top',
  ]).document
  let document = fillFaceInDocument(allocated, 'box-face-front', [220, 40, 30, 255])
  document = fillFaceInDocument(document, 'box-face-bottom', [30, 60, 220, 255])
  document = fillFaceInDocument(document, 'box-face-top', [240, 200, 40, 255])
  return document
}

function joinDocument(): ProjectDocument {
  const parts = ['alpha', 'beta'].map((id) =>
    createPart({ id, name: id, mesh: createBoxMesh({ idPrefix: id }) }),
  )
  return createProject({ id: 'project-join-adjust', name: 'Join adjust', parts })
}

function openSign(session: EditorSession, fraction = 0.5) {
  const opened = openCutFaceAdjustPreview({
    document: session.document,
    revision: session.revision,
    partId: 'sign',
    faceId: 'sign-face-top',
    direction: 0,
    fraction,
    viewState: createPartViewState(),
  })
  expect(opened.ok).toBe(true)
  return opened.ok ? opened.state : null!
}

function committedSignCut(session: EditorSession): CommittedCutAdjustment {
  const result = applyCutFaceAdjustPreview(
    session,
    openSign(session),
    createPartViewState(),
  )
  expect(result.applied).toBe(true)
  expect(result.committed).not.toBeNull()
  return result.committed!
}

describe('pre-commit cut adjustment (X7 A)', () => {
  it('adjusting twice re-previews from the original baseline, never stacked', () => {
    const session = new EditorSession(paintedSignDocument())
    const baseline = session.document
    const state = openSign(session, 0.3)
    const adjusted = adjustCutFaceAdjustPreview(state, { fraction: 0.7 })
    const adjustedAgain = adjustCutFaceAdjustPreview(adjusted, { fraction: 0.25 })

    expect(adjustedAgain.baselineDocument).toBe(baseline)
    expect(adjustedAgain.probe?.fraction).toBe(0.25)
    // Previewing never touched the session.
    expect(session.document).toBe(baseline)
    expect(session.revision).toBe(0)

    const applied = applyCutFaceAdjustPreview(
      session,
      adjustedAgain,
      createPartViewState(),
    )
    expect(applied.applied).toBe(true)
    // Geometry equals ONE direct cut at the final parameter on the baseline.
    expect(session.document).toEqual(cutFace(baseline, 'sign', 'sign-face-top', 0, 0.25).document)
    // Exactly one undo step back to the original face.
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseline)
  })

  it('reports the affected face count including conforming neighbours', () => {
    const session = new EditorSession(paintedBoxDocument())
    const opened = openCutFaceAdjustPreview({
      document: session.document,
      revision: session.revision,
      partId: 'box',
      faceId: 'box-face-front',
      direction: 0,
      fraction: 0.5,
      viewState: createPartViewState(),
    })
    expect(opened.ok).toBe(true)
    if (opened.ok) {
      expect(opened.state.probe!.affectedFaceIds.length).toBeGreaterThan(0)
      expect(cutFaceAffectedCount(opened.state.probe!)).toBe(
        opened.state.probe!.affectedFaceIds.length + 1,
      )
    }
  })

  it('cancel leaves document and revision identical', () => {
    const session = new EditorSession(paintedSignDocument())
    const before = session.document
    const state = adjustCutFaceAdjustPreview(openSign(session), { fraction: 0.2 })
    expect(state.probe).not.toBeNull()
    // Stage-only: dropping the state is the cancel path.
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('refuses blocked previews pre-commit with a reason (bad fraction, locked)', () => {
    const session = new EditorSession(paintedSignDocument())
    const badFraction = openCutFaceAdjustPreview({
      document: session.document,
      revision: 0,
      partId: 'sign',
      faceId: 'sign-face-top',
      direction: 0,
      fraction: 0.01,
      viewState: createPartViewState(),
    })
    expect(badFraction.ok).toBe(false)
    if (!badFraction.ok) expect(badFraction.reason).toContain('between 5% and 95%')

    const locked = openCutFaceAdjustPreview({
      document: session.document,
      revision: 0,
      partId: 'sign',
      faceId: 'sign-face-top',
      direction: 0,
      fraction: 0.5,
      viewState: createPartViewState({ lockedPartIds: ['sign'] }),
    })
    expect(locked.ok).toBe(false)
    if (!locked.ok) expect(locked.reason).toContain('Locked part')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('adjusting into a blocked value keeps the baseline pin and reports the reason', () => {
    const session = new EditorSession(paintedSignDocument())
    const blocked = adjustCutFaceAdjustPreview(openSign(session), { fraction: 0.99 })
    expect(blocked.probe).toBeNull()
    expect(blocked.blockedReason).toContain('between 5% and 95%')
    expect(blocked.baselineDocument).toBe(session.document)
    const recovered = adjustCutFaceAdjustPreview(blocked, { fraction: 0.4 })
    expect(recovered.probe?.fraction).toBe(0.4)
    expect(session.revision).toBe(0)
  })

  it('refuses apply after the baseline went stale (selection/revision change)', () => {
    const session = new EditorSession(paintedSignDocument())
    const state = openSign(session)
    session.apply((document) => ({ ...document, name: 'Elsewhere' }))
    const result = applyCutFaceAdjustPreview(session, state, createPartViewState())
    expect(result.applied).toBe(false)
    expect(result.status).toContain('project changed')
    expect(session.document.parts[0].mesh.faces).toHaveLength(1)
  })
})

describe('post-commit cut adjustment (X7 B)', () => {
  it('replaces the tip from the original baseline in one history entry', () => {
    const session = new EditorSession(paintedSignDocument())
    const baseline = session.document
    const committed = committedSignCut(session)
    const revisionAfterCut = session.revision
    const depthAfterCut = session.undoDepth

    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(result.mode).toBe('replaced')
    expect(session.revision).toBe(revisionAfterCut + 1)
    // One history entry total — depth unchanged, undo reaches the pre-op doc.
    expect(session.undoDepth).toBe(depthAfterCut)
    expect(session.document).toEqual(
      cutFace(baseline, 'sign', 'sign-face-top', 0, 0.3).document,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseline)
    // Redo reapplies the REPLACED result, not the original 50% cut.
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(
      cutFace(baseline, 'sign', 'sign-face-top', 0, 0.3).document,
    )
  })

  it('can adjust the replaced result again (fresh proof each time)', () => {
    const session = new EditorSession(paintedSignDocument())
    const baseline = session.document
    const first = adjustCommittedCut(
      session,
      committedSignCut(session),
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(first.mode).toBe('replaced')
    const second = adjustCommittedCut(
      session,
      first.mode === 'replaced' ? first.committed : committedSignCut(session),
      { fraction: 0.6 },
      createPartViewState(),
    )
    expect(second.mode).toBe('replaced')
    expect(session.document).toEqual(
      cutFace(baseline, 'sign', 'sign-face-top', 0, 0.6).document,
    )
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseline)
  })

  it('refuses after a later edit — offers fresh preview, never rewinds', () => {
    const session = new EditorSession(paintedSignDocument())
    const committed = committedSignCut(session)
    session.apply((document) => ({ ...document, name: 'Later edit' }))
    const afterLater = session.document
    const revisionAfterLater = session.revision

    expect(describeCommittedCutAdjustment(session, committed).available).toBe(false)
    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(result.mode).toBe('fresh-preview')
    // No rewind: the later edit is still the tip, nothing was undone.
    expect(session.document).toBe(afterLater)
    expect(session.revision).toBe(revisionAfterLater)
    expect(session.document.name).toBe('Later edit')
  })

  it('refuses after undo/redo (revision moved) and after an external revision bump', () => {
    const session = new EditorSession(paintedSignDocument())
    const committed = committedSignCut(session)
    session.undo()
    session.redo()
    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(result.mode).toBe('fresh-preview')
    expect(session.document.parts[0].mesh.faces).toHaveLength(2)
  })

  it('project replacement and recovery restore clear adjustability', () => {
    const replaced = new EditorSession(paintedSignDocument())
    const committedA = committedSignCut(replaced)
    replaced.replaceDocument(paintedSignDocument())
    expect(describeCommittedCutAdjustment(replaced, committedA).available).toBe(false)

    const recovered = new EditorSession(paintedSignDocument())
    const committedB = committedSignCut(recovered)
    recovered.restoreRecoveredDocument(recovered.document, {
      revision: 41,
      generation: 3,
    })
    const result = adjustCommittedCut(
      recovered,
      committedB,
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(result.mode).toBe('fresh-preview')
    expect(recovered.revision).toBe(41)
  })

  it('coincident-counter recovery restore reports unavailable (depth/stack-top proof)', () => {
    const session = new EditorSession(paintedSignDocument())
    const committed = committedSignCut(session)
    // Restore the EXACT tip document with coincidentally matching revision
    // and generation: only the fresh five-field tip capture (null here —
    // history was cleared) can tell this apart from an untouched tip.
    session.restoreRecoveredDocument(session.document, {
      revision: committed.proof.revision,
      generation: committed.proof.generation,
    })
    expect(session.document).toBe(committed.proof.document)
    expect(session.revision).toBe(committed.proof.revision)
    expect(session.generation).toBe(committed.proof.generation)
    expect(describeCommittedCutAdjustment(session, committed).available).toBe(
      false,
    )
    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.3 },
      createPartViewState(),
    )
    expect(result.mode).toBe('fresh-preview')
  })

  it('same-parameter adjustment is a no-op (no revision, no new entry)', () => {
    const session = new EditorSession(paintedSignDocument())
    const committed = committedSignCut(session)
    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.5 },
      createPartViewState(),
    )
    expect(result.mode).toBe('unchanged')
    expect(session.revision).toBe(1)
    expect(session.undoDepth).toBe(1)
  })

  it('blocked post-commit parameter refuses before touching the tip', () => {
    const session = new EditorSession(paintedSignDocument())
    const committed = committedSignCut(session)
    const tip = session.document
    const result = adjustCommittedCut(
      session,
      committed,
      { fraction: 0.01 },
      createPartViewState(),
    )
    expect(result.mode).toBe('blocked')
    expect(session.document).toBe(tip)
    expect(session.revision).toBe(1)
    // The valid tip is still adjustable afterwards.
    expect(
      adjustCommittedCut(session, committed, { fraction: 0.3 }, createPartViewState())
        .mode,
    ).toBe('replaced')
  })

  it('capture returns null when the cut is not the provable tip over its baseline', () => {
    const session = new EditorSession(paintedSignDocument())
    const stray = captureCommittedCutAdjustment(session, {
      baselineDocument: session.document,
      partId: 'sign',
      faceId: 'sign-face-top',
      direction: 0,
      fraction: 0.5,
    })
    expect(stray).toBeNull()
  })
})

describe('texture preservation through adjustment', () => {
  it('adjusted cut matches a direct cut UV/texture semantics exactly', () => {
    const session = new EditorSession(paintedBoxDocument())
    const baseline = session.document
    const opened = openCutFaceAdjustPreview({
      document: baseline,
      revision: 0,
      partId: 'box',
      faceId: 'box-face-front',
      direction: 0,
      fraction: 0.5,
      viewState: createPartViewState(),
    })
    expect(opened.ok).toBe(true)
    const applied = applyCutFaceAdjustPreview(
      session,
      opened.ok ? opened.state : null!,
      createPartViewState(),
    )
    expect(applied.applied).toBe(true)
    const adjusted = adjustCommittedCut(
      session,
      applied.committed!,
      { fraction: 0.35 },
      createPartViewState(),
    )
    expect(adjusted.mode).toBe('replaced')
    const direct = cutFace(baseline, 'box', 'box-face-front', 0, 0.35).document
    expect(session.document).toEqual(direct)
    const faces = session.document.parts[0].mesh.faces
    const cutChildren = faces.filter(
      (face) => face.id === 'box-face-front' || face.id === 'box-face-front-cut-face',
    )
    expect(cutChildren).toHaveLength(2)
    for (const face of cutChildren) {
      expect(face.textureId).not.toBeNull()
      expect(face.slot).toBe(
        direct.parts[0].mesh.faces.find((f) => f.id === face.id)!.slot,
      )
      expect(face.uvs).toEqual(
        direct.parts[0].mesh.faces.find((f) => f.id === face.id)!.uvs,
      )
    }
    expect(session.document.textures).toEqual(baseline.textures)
  })
})

describe('join preview (X7 destructive-op pattern)', () => {
  it('inspects affected parts and cancel changes neither part', () => {
    const session = new EditorSession(joinDocument())
    const before = session.document
    const probe = probeJoinParts(before, {
      partIds: ['alpha', 'beta'],
      destinationId: 'alpha',
      viewState: createPartViewState(),
    })
    expect(probe.ok).toBe(true)
    if (probe.ok) {
      expect(probe.preview.affectedPartCount).toBe(2)
      expect(probe.preview.removedPartCount).toBe(1)
      expect(probe.preview.resultingPartCount).toBe(1)
      expect(probe.preview.destinationFaceCount).toBeGreaterThan(0)
    }
    // Cancel path: discard the probe; session untouched.
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((part) => part.id)).toEqual(['alpha', 'beta'])
  })

  it('applying after preview joins as one undo step', () => {
    const session = new EditorSession(joinDocument())
    const before = session.document
    const probe = probeJoinParts(before, {
      partIds: ['alpha', 'beta'],
      destinationId: 'alpha',
      viewState: createPartViewState(),
    })
    expect(probe.ok).toBe(true)
    const result = runJoinPartsAction({
      session,
      partIds: ['alpha', 'beta'],
      destinationId: 'alpha',
      viewState: createPartViewState(),
    })
    expect(result.applied).toBe(true)
    expect(session.document.parts).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('blocked join probe reports the reason without touching the session', () => {
    const session = new EditorSession(joinDocument())
    const before = session.document
    const probe = probeJoinParts(before, {
      partIds: ['alpha'],
      destinationId: 'alpha',
      viewState: createPartViewState(),
    })
    expect(probe.ok).toBe(false)
    if (!probe.ok) expect(probe.reason).toContain('two or more')
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })
})
