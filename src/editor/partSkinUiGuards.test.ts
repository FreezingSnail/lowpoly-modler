import { describe, expect, it } from 'vitest'
import { createPart, type ProjectDocument } from './document'
import { createBoxMesh } from './primitives'
import { createPartViewState } from './editability'
import { EditorSession } from './session'
import { armDocument, boundArmDocument } from './partSkin.fixture'
import { skinRecordFor } from './partSkin'
import { runCutFaceAction } from './cutFaceAction'
import { runBevelEdgeAction } from './bevelEdgeAction'
import { runInsetFaceAction } from './insetFaceAction'
import { describeJoinPartsSelection, runJoinPartsAction } from './joinPartsAction'
import { describeWeldPartsSelection, runWeldPartsAction } from './weldPartsAction'
import {
  previewSimplifyModelAction,
  runSimplifyModelAction,
} from './simplifyModelAction'
import { duplicateAlongAxis } from './copyPart'
import { reparentNode, setNodePivot } from './rigEdits'

const viewState = createPartViewState()

function boundWithSibling(): ProjectDocument {
  const bound = boundArmDocument()
  const other = createPart({
    id: 'part-other',
    name: 'Other',
    mesh: createBoxMesh({ idPrefix: 'part-other' }),
  })
  return { ...bound, parts: [...bound.parts, other] }
}

function expectUntouched(session: EditorSession, before: ProjectDocument): void {
  expect(session.document).toBe(before)
  expect(session.revision).toBe(0)
  expect(session.canUndo).toBe(false)
}

describe('S3 skin guards on UI/editor action paths', () => {
  it('cut-face UI action refuses a skinned part atomically', () => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const result = runCutFaceAction({
      session, partId: 'part-arm', faceId: 'f-front', direction: 0,
      fraction: 0.5, viewState, expectedRevision: 0,
    })
    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/cut-face on skinned part "part-arm".*weight rows/)
    expectUntouched(session, before)
  })

  it('bevel-edge UI action refuses a skinned part atomically', () => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const result = runBevelEdgeAction({
      session, partId: 'part-arm', vertexIds: ['v-base', 'v-elbow'],
      width: 0.1, segments: 1, viewState, expectedRevision: 0,
    })
    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/bevel-edge on skinned part "part-arm".*weight rows/)
    expectUntouched(session, before)
  })

  it('inset-face UI action refuses a skinned part atomically', () => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const result = runInsetFaceAction({
      session, partId: 'part-arm', faceId: 'f-front', viewState,
    })
    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/face-inset on skinned part "part-arm".*weight rows/)
    expectUntouched(session, before)
  })

  it('join-parts refuses when any selected part is skinned', async () => {
    const doc = boundWithSibling()
    expect(describeJoinPartsSelection({
      document: doc, partIds: ['part-arm', 'part-other'],
      destinationId: 'part-other', viewState,
    })).toMatch(/merging bound part "part-arm".*provenance/)
    const session = new EditorSession(doc)
    const before = session.document
    const result = runJoinPartsAction({
      session, partIds: ['part-arm', 'part-other'],
      destinationId: 'part-other', viewState,
    })
    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/merging bound part "part-arm"/)
    expectUntouched(session, before)
    expect(skinRecordFor(session.document, 'part-arm')).toBeDefined()
  })

  it('weld-parts refuses when any selected part is skinned, before any worker', async () => {
    const doc = boundWithSibling()
    expect(describeWeldPartsSelection({
      document: doc, partIds: ['part-arm', 'part-other'],
      destinationId: 'part-other', viewState,
    })).toMatch(/merging bound part "part-arm".*provenance/)
    const session = new EditorSession(doc)
    const before = session.document
    const result = await runWeldPartsAction({
      session, partIds: ['part-arm', 'part-other'],
      destinationId: 'part-other', viewState,
    })
    expect(result.applied).toBe(false)
    expect(result.kind).toBe('blocked')
    expect(result.status).toMatch(/merging bound part "part-arm"/)
    expectUntouched(session, before)
  })

  it('simplify model preview and run refuse a scope containing a skinned part', () => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const preview = previewSimplifyModelAction({ session, viewState })
    expect(preview.canApplyGeometry).toBe(false)
    expect(preview.canApplyPacking).toBe(false)
    expect(preview.status).toMatch(/simplify on skinned part "part-arm".*weight rows/)
    const result = runSimplifyModelAction({ session, viewState })
    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/simplify on skinned part "part-arm"/)
    expectUntouched(session, before)
  })

  it('duplicateAlongAxis refuses offset copies of a skinned subtree atomically', () => {
    const bound = boundArmDocument()
    expect(() =>
      duplicateAlongAxis(bound, 'part-arm', { axis: 'x', spacing: 1, count: 2 }),
    ).toThrow(/meshToRigAtBind.*unbind first|duplicating bound part "part-arm"/)
    // Unskinned behavior unchanged.
    expect(() =>
      duplicateAlongAxis(armDocument(), 'part-arm', { axis: 'x', spacing: 1, count: 2 }),
    ).not.toThrow()
    // count 1 validated no-op still allowed (no copy, no stale snapshot).
    expect(
      duplicateAlongAxis(bound, 'part-arm', { axis: 'x', spacing: 1, count: 1 }).document,
    ).toBe(bound)
  })

  it('rigEdits reparent and pivot refuse bound nodes (part and containing group)', () => {
    const bound = boundArmDocument()
    expect(() => reparentNode(bound, 'part-arm', 'g-elbow'))
      .toThrow(/reparenting bound part "part-arm"/)
    expect(() => setNodePivot(bound, 'part-arm', { x: 0.5, y: 0, z: 0 }))
      .toThrow(/rest placement is fixed while bound/)
    const parented = {
      ...bound,
      parts: bound.parts.map((p) =>
        p.id === 'part-arm' ? { ...p, parentGroupId: 'g-shoulder' } : p),
    }
    expect(() => setNodePivot(parented, 'g-shoulder', { x: 0.5, y: 0, z: 0 }))
      .toThrow(/rest placement is fixed while bound/)
    expect(() => reparentNode(bound, 'g-shoulder', null)).not.toThrow()
    // Unskinned behavior unchanged.
    expect(() => setNodePivot(armDocument(), 'part-arm', { x: 0.5, y: 0, z: 0 })).not.toThrow()
    expect(() => reparentNode(armDocument(), 'part-arm', 'g-elbow')).not.toThrow()
  })
})
