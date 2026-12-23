import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
} from './document'
import type { AnimationClip, CameraAnimationTrack, PoseKey } from './animationTypes'
import { setKey } from './animationEdits'
import { EditorSession } from './session'
import {
  applyPosePaste,
  applyPosePasteEdit,
  capturePoseClipboard,
  closeRangeLoop,
  closeRangeLoopEdit,
  planPosePaste,
} from './poseClipboardTrial'

const ID: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const key = (frame: number, x: number, rotation: Quaternion = ID): PoseKey => ({
  frame, position: { x, y: 0, z: 0 }, rotation: { ...rotation },
})

function fixture(): ProjectDocument {
  const g = createGroup({ id: 'g', name: 'G' })
  const wrist = createPart({ id: 'wrist', name: 'Wrist', parentGroupId: 'g', transform: { ...createIdentityTransform(), position: { x: 9, y: 0, z: 0 } } })
  const other = createPart({ id: 'other', name: 'Other', parentGroupId: 'g' })
  const camTrack: CameraAnimationTrack = { cameraId: 'cam-1', keys: [{ frame: 0, eye: { x: 0, y: 1, z: 5 }, rotation: { ...ID }, focus: 5, fovDegrees: 50 }] }
  const clip: AnimationClip = {
    id: 'clip', name: 'Wave', endFrame: 24, loop: false,
    tracks: [
      { nodeId: 'wrist', keys: [key(0, 0), key(12, 4), key(24, 8)] },
      { nodeId: 'other', keys: [key(0, 1), key(24, 3)] },
    ],
    cameraTracks: [camTrack],
  }
  let doc = createProject({ groups: [g], parts: [wrist, other], clips: [clip] })
  doc = { ...doc, cameras: [{ id: 'cam-1', name: 'Cam', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 1, z: 0 } }] }
  return doc
}
const trackOf = (d: ProjectDocument, id: string) => d.clips[0].tracks.find((t) => t.nodeId === id)!

describe('X15 pose clipboard (demo: wrist frame A -> B, discard preview, apply)', () => {
  it('samples interpolated pose at integer frame and pastes at later frame in one undo', () => {
    const doc = fixture()
    // frame 6 is halfway between keys 0 (x0) and 12 (x4) -> x2 interpolated
    const { clipboard, skipped } = capturePoseClipboard(doc, 'clip', 6, ['wrist'])
    expect(skipped).toEqual([])
    expect(clipboard.entries[0].pose.position.x).toBeCloseTo(2)

    const plan = planPosePaste(doc, clipboard, 'clip', 18)
    expect(plan.collisions).toEqual([])
    // preview/discard: planning mutates nothing
    expect(trackOf(doc, 'wrist').keys.map((k) => k.frame)).toEqual([0, 12, 24])

    const session = new EditorSession(doc)
    const before = session.document
    const rev = session.revision
    expect(session.apply(applyPosePasteEdit(plan))).toBe(true)
    expect(session.revision).toBe(rev + 1)
    const pasted = trackOf(session.document, 'wrist').keys.find((k) => k.frame === 18)!
    expect(pasted.position.x).toBeCloseTo(2)
    // unrelated track + camera lane byte-identical (same references)
    expect(trackOf(session.document, 'other')).toBe(trackOf(doc, 'other'))
    expect(session.document.clips[0].cameraTracks).toBe(doc.clips[0].cameraTracks)
    expect(session.document.clips[0].cameraTracks?.[0].keys[0].eye).toEqual({ x: 0, y: 1, z: 5 })
    // exact undo
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('reports collisions and overwrites only at explicit apply, only scoped target', () => {
    let doc = setKey(fixture(), 'clip', 'wrist', key(18, 99))
    const { clipboard } = capturePoseClipboard(doc, 'clip', 0, ['wrist'])
    const plan = planPosePaste(doc, clipboard, 'clip', 18)
    expect(plan.collisions).toEqual(['wrist'])
    const applied = applyPosePaste(doc, plan)
    expect(trackOf(applied, 'wrist').keys.find((k) => k.frame === 18)!.position.x).toBe(0)
    expect(trackOf(applied, 'other').keys.find((k) => k.frame === 24)!.position.x).toBe(3)
  })

  it('skips stale targets (deleted node) with reason; all-stale apply is a no-op', () => {
    const doc = fixture()
    const { clipboard } = capturePoseClipboard(doc, 'clip', 12, ['wrist', 'ghost'])
    expect(clipboard.entries.map((e) => e.nodeId)).toEqual(['wrist'])
    const without = { ...doc, parts: doc.parts.filter((p) => p.id !== 'wrist') }
    const plan = planPosePaste(without, clipboard, 'clip', 18)
    expect(plan.updates).toEqual([])
    expect(plan.skipped[0].reason).toMatch(/no longer exists/)
    expect(applyPosePaste(without, plan)).toBe(without)
  })

  it('rejects out-of-clip / non-integer destination and empty copy', () => {
    const doc = fixture()
    const { clipboard } = capturePoseClipboard(doc, 'clip', 12, ['wrist'])
    expect(() => planPosePaste(doc, clipboard, 'clip', 25)).toThrow(/ends at 24/)
    expect(() => planPosePaste(doc, clipboard, 'clip', 1.5)).toThrow(/integer/)
    expect(() => capturePoseClipboard(doc, 'clip', 0, [])).toThrow(/at least one/)
    expect(() => capturePoseClipboard(doc, 'clip-missing', 0, ['wrist'])).toThrow(/Cannot find/)
  })

  it('copying an untracked node uses its rest pose', () => {
    const doc = { ...fixture() }
    const doc2 = { ...doc, clips: [{ ...doc.clips[0], tracks: doc.clips[0].tracks.filter((t) => t.nodeId !== 'other') }] }
    const { clipboard } = capturePoseClipboard(doc2, 'clip', 4, ['other'])
    expect(clipboard.entries[0].pose.position).toEqual({ x: 0, y: 0, z: 0 })
  })
})

describe('X15 range loop closure on selected node tracks', () => {
  it('closes one track over [start,end] from sampled start; unrelated + camera unchanged; second closure is no-op; one undo', () => {
    const doc = fixture()
    const session = new EditorSession(doc)
    const before = session.document
    expect(session.apply(closeRangeLoopEdit('clip', ['wrist'], 12, 24))).toBe(true)
    const wrist = trackOf(session.document, 'wrist')
    // sampled at 12 => x4, written at 24 (was x8)
    expect(wrist.keys.find((k) => k.frame === 24)!.position.x).toBe(4)
    expect(wrist.keys.find((k) => k.frame === 0)!.position.x).toBe(0)
    expect(trackOf(session.document, 'other')).toBe(trackOf(doc, 'other'))
    expect(session.document.clips[0].cameraTracks).toBe(doc.clips[0].cameraTracks)

    // SECOND closure on matching range: no-op, revision unchanged
    const rev = session.revision
    expect(session.apply(closeRangeLoopEdit('clip', ['wrist'], 12, 24))).toBe(false)
    expect(session.revision).toBe(rev)
    expect(closeRangeLoop(session.document, 'clip', ['wrist'], 12, 24)).toBe(session.document)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('uses interpolated start value when an earlier key exists (no key exactly at start)', () => {
    const doc = fixture()
    const closed = closeRangeLoop(doc, 'clip', ['wrist'], 6, 20)
    expect(trackOf(closed, 'wrist').keys.find((k) => k.frame === 20)!.position.x).toBeCloseTo(2)
  })

  it('rejects invalid range, missing-at/before-start key, no track, and camera-only ids', () => {
    const doc = fixture()
    expect(() => closeRangeLoop(doc, 'clip', ['wrist'], 12, 12)).toThrow(/must be after/)
    expect(() => closeRangeLoop(doc, 'clip', ['wrist'], 12, 6)).toThrow(/must be after/)
    expect(() => closeRangeLoop(doc, 'clip', ['wrist'], -1, 6)).toThrow(/integer|non-negative/)
    expect(() => closeRangeLoop(doc, 'clip', ['wrist'], 0, 99)).toThrow(/ends at 24/)
    expect(() => closeRangeLoop(doc, 'clip', [], 0, 12)).toThrow(/at least one/)
    // late-first-key track: no authored key at/before start 6
    let late = setKey(fixture(), 'clip', 'other', key(10, 7))
    late = { ...late, clips: [{ ...late.clips[0], tracks: late.clips[0].tracks.map((t) => t.nodeId === 'other' ? { nodeId: 'other', keys: [key(10, 7), key(24, 3)] } : t) }] }
    expect(() => closeRangeLoop(late, 'clip', ['other'], 6, 20)).toThrow(/no key at or before/)
    expect(() => closeRangeLoop(doc, 'clip', ['cam-1'], 0, 12)).toThrow(/no track/)
    expect(() => closeRangeLoop(doc, 'clip', ['missing'], 0, 12)).toThrow(/no track/)
  })

  it('M3 regression: second closure with interpolated start is a no-op (reviewer scenario)', () => {
    // keys 0@0, 24@8; close [18,20] -> sampled start (excl. end key):
    // interp 0->24 at 18 = 6, written at 20. Re-close must NOT sample
    // 18 from 0->20 (=5.4) and rewrite.
    const doc = fixture()
    const session = new EditorSession(doc)
    expect(session.apply(closeRangeLoopEdit('clip', ['wrist'], 18, 20))).toBe(true)
    expect(trackOf(session.document, 'wrist').keys.find((k) => k.frame === 20)!.position.x).toBeCloseTo(6)
    const rev = session.revision
    const afterFirst = session.document
    expect(session.apply(closeRangeLoopEdit('clip', ['wrist'], 18, 20))).toBe(false)
    expect(session.revision).toBe(rev)
    expect(session.document).toBe(afterFirst)
    expect(trackOf(session.document, 'wrist').keys.find((k) => k.frame === 20)!.position.x).toBeCloseTo(6)
  })

  it('M3: pre-existing end key is replaced from start sampled without it', () => {
    const doc = fixture() // wrist 0@0, 12@4, 24@8
    const withEnd = setKey(doc, 'clip', 'wrist', key(20, 99))
    const closed = closeRangeLoop(withEnd, 'clip', ['wrist'], 18, 20)
    // start 18 sampled from 12@4 -> 24@8 (end key 20@99 stripped) = 6
    expect(trackOf(closed, 'wrist').keys.find((k) => k.frame === 20)!.position.x).toBeCloseTo(6)
    expect(trackOf(closed, 'wrist').keys.find((k) => k.frame === 24)!.position.x).toBe(8)
  })

  it('L4: held tail — start beyond last key closes to the held value', () => {
    let doc = fixture()
    doc = { ...doc, clips: [{ ...doc.clips[0], tracks: doc.clips[0].tracks.map((t) => t.nodeId === 'wrist' ? { nodeId: 'wrist', keys: [key(0, 0), key(12, 4)] } : t) }] }
    const closed = closeRangeLoop(doc, 'clip', ['wrist'], 18, 20)
    expect(trackOf(closed, 'wrist').keys.find((k) => k.frame === 20)!.position.x).toBe(4)
  })

  it('full-clip closeLoop is untouched by range closure semantics', () => {
    const doc = fixture()
    const ranged = closeRangeLoop(doc, 'clip', ['wrist'], 0, 24)
    expect(trackOf(ranged, 'wrist').keys.find((k) => k.frame === 24)!.position.x).toBe(0)
    expect(trackOf(ranged, 'other').keys.find((k) => k.frame === 24)!.position.x).toBe(3) // not full-clip closed
  })
})
