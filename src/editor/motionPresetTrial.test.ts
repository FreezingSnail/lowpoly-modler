import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
} from './document'
import type { AnimationClip, PoseKey } from './animationTypes'
import { setKey } from './animationEdits'
import { EditorSession } from './session'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import {
  applyMotionPreset,
  applyMotionPresetEdit,
  planMotionPreset,
} from './motionPresetTrial'

const ID: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const key = (frame: number, x: number): PoseKey => ({
  frame, position: { x, y: 2, z: 0 }, rotation: { ...ID },
})

function fixture(): ProjectDocument {
  const g = createGroup({ id: 'g', name: 'G' })
  const wheel = createPart({
    id: 'wheel', name: 'Wheel', parentGroupId: 'g',
    transform: { ...createIdentityTransform(), position: { x: 5, y: 2, z: 0 } },
  })
  const other = createPart({
    id: 'other', name: 'Other', parentGroupId: 'g',
    transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
  })
  const clip: AnimationClip = {
    id: 'clip', name: 'Demo', endFrame: 48, loop: true,
    tracks: [
      { nodeId: 'wheel', keys: [key(0, 0), key(48, 0)] },
    ],
  }
  return createProject({ groups: [g], parts: [wheel, other], clips: [clip] })
}
const trackOf = (d: ProjectDocument, id: string) => d.clips[0].tracks.find((t) => t.nodeId === id)!

function angleBetween(a: Quaternion, b: Quaternion): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
  return (2 * Math.acos(Math.min(dot, 1)) * 180) / Math.PI
}

function rotateVec(v: { x: number; y: number; z: number }, q: Quaternion) {
  const { x, y, z, w } = q
  const tx = 2 * (y * v.z - z * v.y)
  const ty = 2 * (z * v.x - x * v.z)
  const tz = 2 * (x * v.y - y * v.x)
  return {
    x: v.x + w * tx + (y * tz - z * ty),
    y: v.y + w * ty + (z * tx - x * tz),
    z: v.z + w * tz + (x * ty - y * tx),
  }
}

/** Deviation of a key from a pose: rotation degrees + position distance (m). */
function deviationFrom(k: PoseKey, base: { position: { x: number; y: number; z: number }; rotation: Quaternion }): number {
  return angleBetween(k.rotation, base.rotation) +
    Math.hypot(k.position.x - base.position.x, k.position.y - base.position.y, k.position.z - base.position.z)
}

describe('X17 motion presets: spin', () => {
  it('full 360 spin retains direction: every step <=45deg and sampled mid-turn is ~180deg from base', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'once',
    })
    expect(plan.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
    expect(plan.samplingRule).toMatch(/<=45°/)
    expect(plan.seamClosed).toBe(true)
    const mid = plan.keys[Math.floor(plan.keys.length / 2)]
    expect(angleBetween(plan.basePose.rotation, mid.rotation)).toBeCloseTo(180, 0)
    // Applied + sampled through the real sampler, direction is preserved.
    const applied = applyMotionPreset(doc, plan)
    const resolved = resolveClipTracks(applied, applied.clips[0])
    const atMid = sampleClipPose(resolved, mid.frame).get('wheel')!
    expect(angleBetween(plan.basePose.rotation, atMid.rotation)).toBeCloseTo(
      angleBetween(plan.basePose.rotation, mid.rotation), 0,
    )
  })

  it('negative spin also retains direction (steps stay short, not shortest-path collapse)', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'z', strength: -360, repeat: 'once',
    })
    expect(plan.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
    const mid = plan.keys[Math.floor(plan.keys.length / 2)]
    expect(angleBetween(plan.basePose.rotation, mid.rotation)).toBeCloseTo(180, 0)
  })

  it('loop-fill spin requires a whole-turn strength and closes each seam', () => {
    const doc = fixture()
    expect(() => planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 270, repeat: 'loop-fill',
    })).toThrow(/multiple of 360/)
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'loop-fill',
    })
    expect(plan.cycles).toBe(2)
    expect(plan.rangeEnd).toBe(48)
    expect(plan.cycleSeamClosed).toBe(true)
    expect(plan.seamClosed).toBe(true)
    // whole-clip loop-fill from frame 0 on the closed fixture preserves the clip loop
    expect(plan.clipLoop).toBe('preserved')
    expect(plan.clipLoopClosed).toBe(true)
    // seam key at frame 24 equals base orientation
    const seam = plan.keys.find((k) => k.frame === 24)!
    expect(angleBetween(plan.basePose.rotation, seam.rotation)).toBeCloseTo(0, 5)
    expect(plan.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
  })
})

describe('X17 motion presets: bob/swing/shake', () => {
  it('bob moves along the axis by sine and returns to base (seam closed)', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.basePose.position.y).toBeCloseTo(2)
    const peak = plan.keys.reduce((a, b) => (Math.abs(b.position.y - 2) > Math.abs(a.position.y - 2) ? b : a))
    expect(peak.position.y).toBeCloseTo(2.5, 5)
    expect(plan.keys[plan.keys.length - 1].position.y).toBeCloseTo(2, 9)
    expect(plan.seamClosed).toBe(true)
    // rotation untouched
    for (const k of plan.keys) expect(k.rotation).toEqual(plan.basePose.rotation)
  })

  it('swing oscillates rotation and returns to base', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'swing', startFrame: 0, durationFrames: 24, axis: 'x', strength: 30, repeat: 'once',
    })
    const peak = plan.keys.reduce((a, b) =>
      angleBetween(plan.basePose.rotation, b.rotation) > angleBetween(plan.basePose.rotation, a.rotation) ? b : a)
    expect(angleBetween(plan.basePose.rotation, peak.rotation)).toBeCloseTo(30, 0)
    expect(plan.seamClosed).toBe(true)
  })

  it('shake is deterministic for a seed and differs for another; ends at base', () => {
    const doc = fixture()
    const req = { kind: 'shake' as const, startFrame: 0, durationFrames: 24, axis: 'x' as const, strength: 0.2, repeat: 'once' as const }
    const a = planMotionPreset(doc, 'clip', 'wheel', { ...req, seed: 7 })
    const b = planMotionPreset(doc, 'clip', 'wheel', { ...req, seed: 7 })
    const c = planMotionPreset(doc, 'clip', 'wheel', { ...req, seed: 8 })
    expect(a.keys).toEqual(b.keys)
    expect(a.keys.map((k) => k.position.x)).not.toEqual(c.keys.map((k) => k.position.x))
    expect(a.keys[0].position).toEqual(a.basePose.position)
    expect(a.keys[a.keys.length - 1].position).toEqual(a.basePose.position)
    for (const k of a.keys) expect(Math.abs(k.position.x - a.basePose.position.x)).toBeLessThanOrEqual(0.2 + 1e-12)
  })

  it('loop-fill bob repeats whole cycles to the clip end and drops the partial tail', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 2, durationFrames: 20, axis: 'y', strength: 0.5, repeat: 'loop-fill',
    })
    expect(plan.rangeEnd).toBe(42)
    expect(plan.cycles).toBe(2)
    expect(plan.keyFrames[plan.keyFrames.length - 1]).toBe(42)
  })
})

describe('X17 motion presets: bounds and refusals', () => {
  it('refuses no clip, unknown node, out-of-clip range, and too-few frames', () => {
    const doc = fixture()
    expect(() => planMotionPreset(doc, 'nope', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 1, repeat: 'once',
    })).toThrow(/Cannot find animation clip/)
    expect(() => planMotionPreset(doc, 'clip', 'ghost', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 1, repeat: 'once',
    })).toThrow(/no longer exists/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 40, durationFrames: 24, axis: 'y', strength: 1, repeat: 'once',
    })).toThrow(/outside clip "clip"/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 3, axis: 'y', strength: 1, repeat: 'once',
    })).toThrow(/at least 8 frame steps|lengthen the duration/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 2, axis: 'y', strength: 360, repeat: 'once',
    })).toThrow(/frame steps|lengthen/)
  })

  it('refuses invalid strength per kind', () => {
    const doc = fixture()
    const base = { startFrame: 0, durationFrames: 24, axis: 'y' as const, repeat: 'once' as const }
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'spin', strength: 0 })).toThrow(/non-zero/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'bob', strength: -1 })).toThrow(/greater than zero/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'swing', strength: 200 })).toThrow(/between 0 and 180/)
  })

  it('refuses a caller-resolved locked/hidden target', () => {
    const doc = fixture()
    expect(() => planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'once',
    }, { blocked: true, blockedReason: 'Locked branch · unlock it before keying.' })).toThrow(/Locked branch/)
  })

  it('uses the sampled current pose (not rest) as base when the target is keyed', () => {
    const doc = fixture() // wheel keys 0@x0 and 48@x0, rest x5; sampled at 24 -> x0
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 24, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.basePose.position.x).toBeCloseTo(0)
  })

  it('uses rest pose as base for an untracked target', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'other', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.basePose.position.x).toBeCloseTo(1)
  })
})

describe('X17 motion presets: collisions, apply, undo', () => {
  it('collisions summary; default apply refuses; explicit confirm replaces in-range only', () => {
    let doc = fixture()
    doc = setKey(doc, 'clip', 'wheel', { frame: 12, position: { x: 99, y: 2, z: 0 }, rotation: { ...ID } })
    doc = setKey(doc, 'clip', 'other', { frame: 12, position: { x: 7, y: 0, z: 0 }, rotation: { ...ID } })
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.collisions).toContain(12)
    expect(plan.requiresConfirmation).toBe(true)
    expect(() => applyMotionPreset(doc, plan)).toThrow(/confirm overwrite/)
    // refusal wrote nothing
    expect(trackOf(doc, 'wheel').keys.find((k) => k.frame === 12)!.position.x).toBe(99)

    const session = new EditorSession(doc)
    const before = session.document
    const rev = session.revision
    expect(session.apply(applyMotionPresetEdit(plan, { confirmReplace: true }))).toBe(true)
    expect(session.revision).toBe(rev + 1) // exactly one undo step
    const wheelKeys = trackOf(session.document, 'wheel').keys
    expect(wheelKeys.find((k) => k.frame === 12)!.position.x).not.toBe(99)
    // outside-range key preserved
    expect(wheelKeys.find((k) => k.frame === 48)).toBeDefined()
    // unaffected target byte-identical
    expect(trackOf(session.document, 'other')).toBe(trackOf(doc, 'other'))
    // one undo restores
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('apply writes ordinary editable keys; re-applying a matching preset is a no-op', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'other', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'once',
    })
    const session = new EditorSession(doc)
    expect(session.apply(applyMotionPresetEdit(plan))).toBe(true)
    const frames = trackOf(session.document, 'other').keys.map((k) => k.frame)
    expect(frames.length).toBeGreaterThan(2)
    expect(frames[0]).toBe(0)
    expect(frames[frames.length - 1]).toBe(24)
    const rev = session.revision
    expect(session.apply(applyMotionPresetEdit(plan))).toBe(false)
    expect(session.revision).toBe(rev)
    // keys are ordinary: one undo removes the whole preset
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('planning/preview mutates nothing (cancel leaves no keys, same document)', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'once',
    })
    expect(plan.previewKey.frame).toBeGreaterThan(0)
    expect(trackOf(doc, 'wheel').keys.map((k) => k.frame)).toEqual([0, 48])
  })
})

describe('X17 repair M1: previewKey is the most-displaced key, never the base pose', () => {
  const cases: Array<{
    label: string
    request: Parameters<typeof planMotionPreset>[3]
    minDeviation: number
  }> = [
    { label: 'spin', request: { kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'once' }, minDeviation: 100 },
    { label: 'bob', request: { kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once' }, minDeviation: 0.4 },
    { label: 'swing', request: { kind: 'swing', startFrame: 0, durationFrames: 24, axis: 'x', strength: 30, repeat: 'once' }, minDeviation: 20 },
    { label: 'shake', request: { kind: 'shake', startFrame: 0, durationFrames: 24, axis: 'x', strength: 0.2, repeat: 'once', seed: 7 }, minDeviation: 0.05 },
    // even-cycle loop-fill: midpoint key is a cycle seam (= base) — preview must avoid it
    { label: 'loop-fill spin (2 cycles)', request: { kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'loop-fill' }, minDeviation: 100 },
    { label: 'loop-fill bob (2 cycles)', request: { kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'loop-fill' }, minDeviation: 0.4 },
  ]
  for (const { label, request, minDeviation } of cases) {
    it(`${label}: previewKey deviates from base and is the argmax key`, () => {
      const doc = fixture()
      const plan = planMotionPreset(doc, 'clip', 'wheel', request)
      const deviation = deviationFrom(plan.previewKey, plan.basePose)
      expect(deviation).toBeGreaterThan(minDeviation)
      // old midpoint choice: keys[floor(n/2)] is base for bob/swing/even-loop-fill
      const argmax = plan.keys.reduce((a, b) => (deviationFrom(b, plan.basePose) > deviationFrom(a, plan.basePose) ? b : a))
      expect(angleBetween(plan.previewKey.rotation, argmax.rotation)).toBeCloseTo(0, 5)
      expect(Math.hypot(
        plan.previewKey.position.x - argmax.position.x,
        plan.previewKey.position.y - argmax.position.y,
        plan.previewKey.position.z - argmax.position.z,
      )).toBeCloseTo(0, 9)
    })
  }

  it('bob previewKey is at the sine peak (y = base + amplitude), not the midpoint base pose', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.previewKey.position.y).toBeCloseTo(2.5, 5)
    const midpoint = plan.keys[Math.floor(plan.keys.length / 2)]
    expect(midpoint.position.y).toBeCloseTo(2, 9) // the old (invisible) choice
    expect(plan.previewKey.frame).not.toBe(midpoint.frame)
  })
})

describe('X17 repair M2: cycle seam vs clip-loop closure', () => {
  function docWithWheelKeys(keys: PoseKey[], loop = true): ProjectDocument {
    const doc = fixture()
    return { ...doc, clips: [{ ...doc.clips[0], loop, tracks: [{ nodeId: 'wheel', keys }] }] }
  }

  it('start>0 loop-fill spin on a loop-closed clip opens the clip loop (probe scenario)', () => {
    // closed clip: frame0 x=0, frame24 x=10, frame48 x=0. Base sampled at 24 is x=10.
    const doc = docWithWheelKeys([key(0, 0), key(24, 10), key(48, 0)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 24, durationFrames: 24, axis: 'y', strength: 360, repeat: 'loop-fill',
    })
    expect(plan.cycleSeamClosed).toBe(true) // per-cycle seam returns to *its* base (x=10)
    expect(plan.clipLoop).toBe('opened')
    expect(plan.clipLoopClosed).toBe(false)
    expect(plan.seamClosed).toBe(false) // compat alias no longer claims clip-loop closure
  })

  it('start=0 whole-clip loop-fill on a closed clip preserves the clip loop', () => {
    const doc = docWithWheelKeys([key(0, 0), key(24, 10), key(48, 0)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'y', strength: 360, repeat: 'loop-fill',
    })
    // base at frame 0 is x=0 — the frame-0 pose — so the wrap still matches
    expect(plan.clipLoop).toBe('preserved')
    expect(plan.clipLoopClosed).toBe(true)
    expect(plan.seamClosed).toBe(true)
  })

  it('range not reaching clip end reports not-at-end with null closure', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.clipLoop).toBe('not-at-end')
    expect(plan.clipLoopClosed).toBeNull()
    expect(plan.cycleSeamClosed).toBe(true)
    expect(plan.seamClosed).toBe(true)
  })

  it('already-open clip loop reached by the range reports already-open', () => {
    const doc = docWithWheelKeys([key(0, 0), key(48, 9)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 24, durationFrames: 24, axis: 'y', strength: 360, repeat: 'loop-fill',
    })
    expect(plan.clipLoop).toBe('already-open')
    expect(plan.clipLoopClosed).toBe(false)
  })

  it('held-tail probe: bob replacing the last authored key (rangeEnd < endFrame, no keys after) opens the loop', () => {
    // Closed clip (frame0 x=0, held end x=0), endFrame 48. Bob 20+22=42
    // replaces key 40; no keys after the range, so the resolver holds the
    // generated end pose (base sampled at 20: x=6.67) to frame 48.
    const doc = docWithWheelKeys([key(0, 0), key(10, 10), key(40, 0)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 20, durationFrames: 22, axis: 'x', strength: 0.5, repeat: 'once',
    })
    expect(plan.rangeEnd).toBe(42)
    expect(plan.basePose.position.x).toBeCloseTo(20 / 3, 5)
    expect(plan.collisions).toContain(40)
    expect(plan.cycleSeamClosed).toBe(true)
    expect(plan.clipLoop).toBe('opened')
    expect(plan.clipLoopClosed).toBe(false)
    expect(plan.seamClosed).toBe(false)
  })

  it('keys after the range still determine the end pose: not-at-end/null unchanged', () => {
    // Same held-tail shape, but an authored key at 48 sits after the range.
    const doc = docWithWheelKeys([key(0, 0), key(10, 10), key(40, 0), key(48, 0)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 20, durationFrames: 22, axis: 'x', strength: 0.5, repeat: 'once',
    })
    expect(plan.clipLoop).toBe('not-at-end')
    expect(plan.clipLoopClosed).toBeNull()
    expect(plan.seamClosed).toBe(plan.cycleSeamClosed)
  })

  it('once preset ending exactly at clip end from a non-frame0 base opens the loop', () => {
    const doc = docWithWheelKeys([key(0, 0), key(24, 10), key(48, 0)])
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 24, durationFrames: 24, axis: 'y', strength: 0.5, repeat: 'once',
    })
    expect(plan.clipLoop).toBe('opened')
    expect(plan.clipLoopClosed).toBe(false)
  })
})

describe('X17 repair L3/L4: bounds and signed sampling', () => {
  it('bob/shake amplitude is capped at 100 m (1e6 probe refused)', () => {
    const doc = fixture()
    const base = { startFrame: 0, durationFrames: 24, axis: 'y' as const, repeat: 'once' as const }
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'bob', strength: 1e6 })).toThrow(/at most 100 metres/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'shake', strength: 101 })).toThrow(/at most 100 metres/)
    expect(() => planMotionPreset(doc, 'clip', 'wheel', { ...base, kind: 'bob', strength: 100 })).not.toThrow()
  })

  it('256-key refusal message is repeat-aware', () => {
    const doc = fixture()
    const longDoc: ProjectDocument = {
      ...doc,
      clips: [{ ...doc.clips[0], endFrame: 480, tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(480, 0)] }] }],
    }
    expect(() => planMotionPreset(longDoc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 8, axis: 'y', strength: 0.5, repeat: 'loop-fill',
    })).toThrow(/reduce cycles.*longer duration or once mode/)
    const hugeDoc: ProjectDocument = {
      ...doc,
      clips: [{ ...doc.clips[0], endFrame: 2048, tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(2048, 0)] }] }],
    }
    expect(() => planMotionPreset(hugeDoc, 'clip', 'wheel', {
      kind: 'bob', startFrame: 0, durationFrames: 2040, axis: 'y', strength: 0.5, repeat: 'once',
    })).toThrow(/shorten the duration or strength/)
  })

  it('negative spin: fractional inter-key sample is signed -22.5deg, not collapsed/abs', () => {
    const doc = fixture()
    const plan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'z', strength: -360, repeat: 'once',
    })
    const applied = applyMotionPreset(doc, plan)
    const resolved = resolveClipTracks(applied, applied.clips[0])
    // keys at frames 0,3,6,... with -45deg steps; sample halfway 0->3
    const sampled = sampleClipPose(resolved, 1.5).get('wheel')!
    const rotated = rotateVec({ x: 1, y: 0, z: 0 }, sampled.rotation)
    const signed = (Math.atan2(rotated.y, rotated.x) * 180) / Math.PI
    expect(signed).toBeCloseTo(-22.5, 5) // signed negative — abs/collapsed would be +22.5 or +157.5-side
    // and a positive spin at the same fractional frame is +22.5 for contrast
    const posPlan = planMotionPreset(doc, 'clip', 'wheel', {
      kind: 'spin', startFrame: 0, durationFrames: 24, axis: 'z', strength: 360, repeat: 'once',
    })
    const posApplied = applyMotionPreset(doc, posPlan)
    const posSampled = sampleClipPose(resolveClipTracks(posApplied, posApplied.clips[0]), 1.5).get('wheel')!
    const posRotated = rotateVec({ x: 1, y: 0, z: 0 }, posSampled.rotation)
    expect((Math.atan2(posRotated.y, posRotated.x) * 180) / Math.PI).toBeCloseTo(22.5, 5)
  })
})
