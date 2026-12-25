import { describe, expect, it } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createBezierPathRecord } from '../editor/bezierRoutes'
import { normalizePathConstraintRecord, type PathConstraintRecord } from '../editor/pathConstraints'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'

const v = (x: number, y: number, z: number) => ({ x, y, z })

function fixture(existingKeys: Array<{ frame: number; position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } }> = []): ProjectDocument {
  const route = createBezierPathRecord({
    id: 'route-curve',
    name: 'Curve',
    points: [v(0, 0, 0), v(2, 2, 0), v(5, 2, 1), v(8, 0, 1)],
  })
  const constraint = normalizePathConstraintRecord({
    version: 1,
    id: 'baked-pod',
    subjectId: 'pod',
    pathRouteId: 'route-curve',
    pathEndFrame: 48,
    attitude: 'path',
  }) as PathConstraintRecord
  const clip: AnimationClip = {
    id: 'clip-main',
    name: 'Main',
    endFrame: 48,
    loop: false,
    tracks: existingKeys.length === 0 ? [] : [{ nodeId: 'pod', keys: existingKeys }],
  }
  return createProject({
    id: 'bake-path-constraints-dsl',
    name: 'Bake path constraints DSL',
    groups: [createGroup({ id: 'pod', name: 'Pod' })],
    clips: [clip],
    bezierRoutes: [route],
    pathConstraints: [constraint],
  })
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

const key = (frame: number, x = 0) => ({
  frame,
  position: v(x, 0, 0),
  rotation: { x: 0, y: 0, z: 0, w: 1 },
})

describe('bake-path-constraints DSL command', () => {
  it('bakes a constraint to pose keys with residuals and one undo, retaining sources', () => {
    const { session, api } = setup(fixture())
    const before = JSON.stringify(session.document.clips)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        startFrame: 0,
        endFrame: 48,
      }],
    })
    expect(result.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    if (result.ok) {
      expect(result.pathConstraintBakes).toHaveLength(1)
      const receipt = result.pathConstraintBakes![0]
      expect(receipt.clipId).toBe('clip-main')
      expect(receipt.constraintId).toBe('baked-pod')
      expect(receipt.subjectId).toBe('pod')
      expect(receipt.keyFrames[0]).toBe(0)
      expect(receipt.keyFrames[receipt.keyFrames.length - 1]).toBe(48)
      expect(receipt.maxDeviationMeters).toBeLessThanOrEqual(0.01 + 1e-9)
      expect(receipt.evaluatedFrames).toBeGreaterThan(1)
    }
    const track = session.document.clips[0].tracks.find((entry) => entry.nodeId === 'pod')!
    expect(track.keys.length).toBeGreaterThanOrEqual(2)
    expect(session.document.pathConstraints?.map((entry) => entry.id)).toEqual(['baked-pod'])
    expect(session.document.bezierRoutes?.map((entry) => entry.id)).toEqual(['route-curve'])
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document.clips)).toBe(before)
    expect(session.redo()).toBe(true)
  })

  it('refuses in-range key replacement without confirmReplace and preserves out-of-range keys', () => {
    const { session, api } = setup(fixture([key(0, 99), key(10, 99), key(24, 99), key(40, 99)]))
    const refused = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        startFrame: 12,
        endFrame: 30,
      }],
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.issues.map((issue) => issue.code)).toEqual(['path-constraint-bake-conflict'])
      expect(refused.issues[0].message).toContain('frame(s) 24')
    }
    expect(session.revision).toBe(0)

    const confirmed = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        startFrame: 12,
        endFrame: 30,
        confirmReplace: true,
      }],
    })
    expect(confirmed.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    const track = session.document.clips[0].tracks.find((entry) => entry.nodeId === 'pod')!
    expect(track.keys.find((entry) => entry.frame === 0)?.position.x).toBe(99)
    expect(track.keys.find((entry) => entry.frame === 10)?.position.x).toBe(99)
    expect(track.keys.find((entry) => entry.frame === 40)?.position.x).toBe(99)
    expect(track.keys.find((entry) => entry.frame === 24)?.position.x).not.toBe(99)
    if (confirmed.ok) {
      expect(confirmed.pathConstraintBakes![0].replacedFrames).toEqual([24])
    }
  })

  it('enforces the key budget and range/scope validation atomically', () => {
    const { session, api } = setup(fixture())
    const budget = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        startFrame: 0,
        endFrame: 48,
        toleranceMeters: 1e-9,
        maxKeys: 3,
      }],
    })
    expect(budget.ok).toBe(false)
    if (!budget.ok) {
      expect(budget.issues.map((issue) => issue.code)).toEqual(['path-constraint-bake-budget'])
      expect(budget.issues[0].message).toContain('[BAKE_BUDGET_EXCEEDED]')
    }
    const range = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        startFrame: 10,
        endFrame: 60,
      }],
    })
    expect(range.ok).toBe(false)
    if (!range.ok) expect(range.issues.map((issue) => issue.code)).toEqual(['invalid-frame'])
    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'missing',
      }],
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.issues.map((issue) => issue.code)).toEqual(['unknown-constraint'])
    expect(session.revision).toBe(0)
  })

  it('shape-validates bounds with exact paths', () => {
    const { session, api } = setup(fixture())
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'bake-path-constraints',
        clipId: 'clip-main',
        constraintId: 'baked-pod',
        maxKeys: 99999,
        toleranceMeters: -1,
      }],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.path).sort()).toEqual([
        'commands[0].maxKeys',
        'commands[0].toleranceMeters',
      ])
      expect(result.issues.every((issue) => issue.code === 'invalid-path-constraint')).toBe(true)
    }
    expect(session.revision).toBe(0)
  })
})
