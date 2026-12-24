import { describe, expect, it, vi } from 'vitest'

import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createBoxMesh } from '../editor/primitives'
import {
  analyzeShotRange,
  assertShotAnalysisFresh,
  ShotAnalysisError,
  type ShotAnalysisSpec,
} from './shotAnalysis'
import type { ShotAnalysisReport } from './shotAnalysis'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const yaw = (degrees: number) => ({
  x: 0,
  y: Math.sin((degrees * Math.PI) / 360),
  z: 0,
  w: Math.cos((degrees * Math.PI) / 360),
})
const at = (x: number, y = 0, z = 0) => ({ x, y, z })

function transform(position: { x: number; y: number; z: number }): Transform {
  return { position, rotation: identity, scale: at(1, 1, 1), pivot: at(0) }
}

function key(
  frame: number,
  position: { x: number; y: number; z: number },
  rotation = identity,
): PoseKey {
  return { frame, position, rotation, scale: at(1, 1, 1) }
}

const FRONT: NamedCameraRecord = {
  id: 'front',
  name: 'Front',
  projection: 'orthographic',
  orthoHeight: 10,
  position: at(0, 0, 10),
  target: at(0),
}
const CLOSE: NamedCameraRecord = {
  id: 'close',
  name: 'Close',
  projection: 'orthographic',
  orthoHeight: 5,
  position: at(0, 0, 10),
  target: at(0),
}
const CHASE: NamedCameraRecord = {
  id: 'chase',
  name: 'Chase',
  projection: 'orthographic',
  orthoHeight: 10,
  position: at(0, 0, 10),
  target: at(0),
}

function fixture(clip: AnimationClip, cameras: NamedCameraRecord[] = [FRONT]): ProjectDocument {
  return createProject({
    id: `p-shot-${clip.id}`,
    name: 'Shot analysis fixture',
    parts: [
      createPart({
        id: 'hero',
        name: 'Hero',
        parentGroupId: null,
        transform: transform(at(0)),
        mesh: createBoxMesh({ idPrefix: 'hero' }),
      }),
    ],
    cameras,
    clips: [clip],
  })
}

function baseSpec(overrides: Partial<ShotAnalysisSpec> = {}): ShotAnalysisSpec {
  return {
    baseRevision: 0,
    clipId: 'clip-main',
    source: { kind: 'camera', cameraId: 'front' },
    subjectIds: ['hero'],
    width: 512,
    height: 512,
    repeat: false,
    maxSamples: 32,
    ...overrides,
  }
}

function assertCoverageIdentity(report: ShotAnalysisReport): void {
  expect(report.coverage.scheduled).toBe(
    report.coverage.inspected + report.coverage.omitted + report.coverage.unavailable,
  )
  expect(report.coverage.inspectedSampleIds).toHaveLength(report.coverage.inspected)
  expect(report.coverage.unavailableSampleIds).toHaveLength(report.coverage.unavailable)
}

function jumpDocument(): ProjectDocument {
  return fixture({
    id: 'clip-main',
    name: 'Jump',
    endFrame: 24,
    loop: false,
    tracks: [{
      nodeId: 'hero',
      keys: [key(0, at(0)), key(9, at(0)), key(10, at(3)), key(24, at(3))],
    }],
  })
}

function chaseFixture(): ProjectDocument {
  return fixture({
    id: 'clip-main',
    name: 'Chase',
    endFrame: 48,
    loop: false,
    tracks: [{
      nodeId: 'hero',
      keys: [key(0, at(0)), key(48, at(4))],
    }],
    cameraTracks: [{
      cameraId: 'chase',
      keys: [0, 48].map((frame) => ({
        frame,
        eye: at(frame === 0 ? 0 : 4, 0, 10),
        rotation: identity,
        focus: 10,
        orthoHeight: 10,
      })),
    }],
  }, [CHASE])
}

describe('shot analysis: smooth chase', () => {
  it('samples first/last/extrema, keeps derivative speeds in m/s over actual display time, and passes sampled-only', () => {
    const document = chaseFixture()
    const before = JSON.stringify(document)
    const report = analyzeShotRange(document, baseSpec({
      source: { kind: 'camera', cameraId: 'chase', animated: true },
      maxSamples: 16,
      thresholds: {
        maxWorldSpeedMps: 5,
        maxCameraSpeedMps: 5,
        maxAccelerationMps2: 5,
        maxAngularRateDegPerSec: 90,
        maxProjectedDriftPxPerSec: 1000,
      },
    }))
    expect(report.kind).toBe('shot-analysis')
    expect(report.verdict).toBe('sampled-pass')
    expect(report.coverage.status).toBe('complete-sampled')
    assertCoverageIdentity(report)
    expect(report.coverage.scheduled).toBe(49)
    expect(report.coverage.inspected).toBeLessThanOrEqual(16)
    expect(report.coverage.unavailable).toBe(0)
    expect(report.samples[0]!.tags).toContain('first-displayed')
    expect(report.samples[report.samples.length - 1]!.tags).toContain('last-displayed')
    expect(report.samples.some((s) => s.tags.includes('extreme-key'))).toBe(true)
    // Constant 2 m/s chase: every derivative pair (adjacent or spanning)
    // reports the same world speed, zero acceleration, zero drift.
    expect(report.derivatives.length).toBeGreaterThan(0)
    for (const derivative of report.derivatives) {
      expect(derivative.cameraSpeedMps).toBeCloseTo(2, 6)
      const subject = derivative.subjects[0]!
      expect(subject.worldSpeedMps).toBeCloseTo(2, 6)
      expect(subject.travelDirection).not.toBeNull()
      expect(subject.angularRateDegPerSec).toBeCloseTo(0, 6)
      expect(subject.projectedDriftPx).toBeCloseTo(0, 6)
    }
    for (const acceleration of report.accelerations) {
      expect(acceleration.accelerationMps2).toBeCloseTo(0, 6)
    }
    expect(report.beats).toHaveLength(1)
    expect(report.beats[0]!.cameraTravel?.pathLengthM).toBeCloseTo(4, 6)
    expect(report.beats[0]!.cameraTravel?.netDisplacementM).toBeCloseTo(4, 6)
    expect(report.findings.filter((f) => f.severity === 'fail')).toEqual([])
    expect(report.thresholds.safeInset.source).toBe('default-safe-inset-0.05-from-shotClearance')
    expect(report.thresholds.maxWorldSpeedMps).toMatchObject({ value: 5, source: 'caller' })
    expect(report.caveats.some((c) => c.includes('cannot establish occlusion'))).toBe(true)
    expect(report.caveats.some((c) => c.includes('no claim about unseen frames'))).toBe(true)
    // No document mutation of any kind.
    expect(JSON.stringify(document)).toBe(before)
  })

  it('uses actual elapsed display time at 2x speed (speed doubles, source time does not)', () => {
    const document = chaseFixture()
    const report = analyzeShotRange(document, baseSpec({
      source: { kind: 'camera', cameraId: 'chase', animated: true },
      maxSamples: 16,
      speed: 2,
      thresholds: { maxWorldSpeedMps: 10, maxCameraSpeedMps: 10 },
    }))
    expect(report.timing.speed).toBe(2)
    // 49 source ticks (48 spanned + 1 terminal hold) at 48 ticks/second.
    expect(report.timing.durationSeconds).toBeCloseTo(49 / 48, 9)
    for (const derivative of report.derivatives) {
      expect(derivative.elapsedOutputSeconds).toBeGreaterThan(0)
      expect(derivative.subjects[0]!.worldSpeedMps).toBeCloseTo(4, 6)
    }
    const first = report.samples[0]!
    expect(first.sourceSeconds).toBe(0)
    expect(first.outputSeconds).toBe(0)
    const last = report.samples[report.samples.length - 1]!
    expect(last.sourceSeconds).toBeCloseTo(2, 9)
    expect(last.outputSeconds).toBeCloseTo(1, 9)
  })
})

describe('shot analysis: intentional cut', () => {
  it('splits derivatives at the authored cut, tags both sides, and does not flag a jump', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Cut',
      endFrame: 48,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0.5)), key(48, at(0.5))] }],
      cameraCuts: [
        { frame: 0, cameraId: 'front' },
        { frame: 24, cameraId: 'close' },
      ],
    }, [FRONT, CLOSE])
    const report = analyzeShotRange(document, baseSpec({
      source: { kind: 'sequence' },
      maxSamples: 16,
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('sampled-pass')
    expect(report.cutTransitions).toHaveLength(1)
    expect(report.cutTransitions[0]).toMatchObject({
      kind: 'intentional-cut',
      fromSourceFrame: 23,
      toSourceFrame: 24,
      cutFrame: 24,
      cameraFrom: 'front',
      cameraTo: 'close',
    })
    const byId = new Map(report.samples.map((s) => [s.sampleId, s]))
    const before = report.samples.find((s) => s.sourceFrame === 23)!
    const after = report.samples.find((s) => s.sourceFrame === 24)!
    expect(before.tags).toContain('cut-before')
    expect(after.tags).toContain('cut-after')
    expect(after.cameraId).toBe('close')
    expect(after.cutFrame).toBe(24)
    for (const derivative of report.derivatives) {
      expect(byId.get(derivative.fromSampleId)!.shotId)
        .toBe(byId.get(derivative.toSampleId)!.shotId)
    }
    expect(report.findings.filter((f) => f.kind === 'unmarked-jump')).toEqual([])
    const cutFinding = report.findings.find((f) => f.kind === 'intentional-cut')!
    expect(cutFinding.severity).toBe('deliberate')
    expect(cutFinding.deliberate?.reason).toBe('authored-camera-cut')
    expect(report.beats).toHaveLength(2)
    expect(report.beats.map((b) => b.id)).toEqual(['shot-0', 'shot-1'])
    expect(report.beats.every((b) => b.status === 'sampled-pass')).toBe(true)
  })
})

describe('shot analysis: unmarked jump', () => {
  it('flags the teleport between adjacent displayed outputs separately from cuts', () => {
    const document = jumpDocument()
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 32,
      thresholds: { maxWorldSpeedMps: 5, maxProjectedJumpPxPerStep: 50 },
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('fail')
    const jump = report.findings.find((f) => f.kind === 'unmarked-jump')!
    expect(jump).toBeDefined()
    expect(jump.severity).toBe('fail')
    expect(jump.subjectId).toBe('hero')
    expect(jump.sourceFrame).toBe(10)
    expect(jump.measured).toBeCloseTo(153.6, 3)
    expect(jump.threshold).toMatchObject({ value: 50, source: 'caller' })
    expect(jump.suggestedOwner).toBe('animation')
    expect(jump.nextInspection.outputIndexRange).toEqual([7, 12])
    expect(jump.nextInspection.sampleIds.length).toBeGreaterThan(0)
    expect(report.cutTransitions).toEqual([])
    expect(report.beats[0]!.worst.jumpPx?.px).toBeCloseTo(153.6, 3)
    expect(report.beats[0]!.status).toBe('fail')
    expect(report.findings.some((f) => f.kind === 'world-speed')).toBe(true)
  })

  it('marks a caller-declared jump exception deliberate with its reason', () => {
    const report = analyzeShotRange(jumpDocument(), baseSpec({
      maxSamples: 32,
      thresholds: { maxWorldSpeedMps: 5, maxProjectedJumpPxPerStep: 50 },
      deliberateExceptions: [
        { kind: 'unmarked-jump', subjectId: 'hero', reason: 'teleport gag' },
        { kind: 'world-speed', subjectId: 'hero', reason: 'teleport gag' },
      ],
    }))
    const jump = report.findings.find((f) => f.kind === 'unmarked-jump')!
    expect(jump.severity).toBe('deliberate')
    expect(jump.deliberate?.reason).toBe('teleport gag')
    expect(report.verdict).toBe('sampled-pass')
  })
})

describe('shot analysis: edge crop and deliberate exceptions', () => {
  const cropFixture = (): ProjectDocument => fixture({
    id: 'clip-main',
    name: 'Crop',
    endFrame: 24,
    loop: false,
    tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(7))] }],
  })

  it('reports signed negative clearance in pixels and fails', () => {
    const report = analyzeShotRange(cropFixture(), baseSpec({ maxSamples: 16 }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('fail')
    const crop = report.findings.find((f) => f.kind === 'edge-crop')!
    expect(crop).toBeDefined()
    expect(crop.measured).toBeLessThan(0)
    const cropAtEnd = report.findings.find(
      (f) => f.kind === 'edge-crop' && f.sourceFrame === 24,
    )!
    expect(cropAtEnd.measured).toBeCloseTo(-128, 3)
    expect(crop.unit).toBe('pixels')
    expect(crop.suggestedOwner).toBe('cinematographer')
    expect(report.beats[0]!.worst.edgeClearance?.minPx).toBeCloseTo(-128, 3)
    expect(report.beats[0]!.worst.edgeClearance?.subjectId).toBe('hero')
  })

  it('downgrades the same crop to deliberate only with an explicit exception', () => {
    const report = analyzeShotRange(cropFixture(), baseSpec({
      maxSamples: 16,
      deliberateCropSubjectIds: ['hero'],
    }))
    const crop = report.findings.find((f) => f.kind === 'edge-crop')!
    expect(crop.severity).toBe('deliberate')
    expect(crop.deliberate?.reason).toBe('deliberate-crop-subject')
    expect(report.verdict).toBe('sampled-pass')
    assertCoverageIdentity(report)
  })
})

describe('shot analysis: pause', () => {
  it('reports zero speed with undefined (null) travel direction, and dedupes the repeated pose', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Pause',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(12, at(0)), key(24, at(0))] }],
      markers: [{ id: 'cue-1', name: 'Hold cue', frame: 12 }],
    })
    const evaluated = vi.fn()
    const report = analyzeShotRange(document, baseSpec({ maxSamples: 16 }), {
      onSampleEvaluated: evaluated,
    })
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('sampled-pass')
    expect(report.derivatives.length).toBeGreaterThan(0)
    for (const derivative of report.derivatives) {
      expect(derivative.cameraSpeedMps).toBe(0)
      expect(derivative.cameraTravelDirection).toBeNull()
      expect(derivative.cameraTravelDirectionReason).toBe('pause-zero-displacement')
      const subject = derivative.subjects[0]!
      expect(subject.worldSpeedMps).toBe(0)
      expect(subject.travelDirection).toBeNull()
      expect(subject.travelDirectionReason).toBe('pause-zero-displacement')
      expect(subject.angularRateDegPerSec).toBe(0)
      expect(subject.projectedDriftPx).toBe(0)
    }
    // One unique pose evaluated for every inspected output.
    expect(report.coverage.uniqueEvaluations).toBe(1)
    expect(report.coverage.dedupedOutputs).toBe(report.coverage.inspected - 1)
    expect(evaluated.mock.calls.length).toBe(report.coverage.inspected)
    // Cue boundary at the marker frame is a mandatory anchor.
    const cue = report.samples.find((s) => s.sourceFrame === 12)!
    expect(cue.tags).toContain('cue-boundary')
    expect(report.beats[0]!.cameraTravel).toMatchObject({ pathLengthM: 0, netDisplacementM: 0 })
  })

  it('measures shortest-arc angular rate for a rotating held subject', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Rotate',
      endFrame: 24,
      loop: false,
      tracks: [{
        nodeId: 'hero',
        keys: [key(0, at(0), yaw(0)), key(24, at(0), yaw(90))],
      }],
    })
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 16,
      thresholds: { maxAngularRateDegPerSec: 30 },
    }))
    const adjacent = report.derivatives.find((d) => d.adjacentOutput)!
    expect(adjacent.subjects[0]!.angularRateDegPerSec).toBeCloseTo(90, 3)
    const finding = report.findings.find((f) => f.kind === 'angular-rate')!
    expect(finding).toBeDefined()
    expect(finding.unit).toBe('degrees-per-second')
    expect(report.verdict).toBe('fail')
  })
})

describe('shot analysis: shift-only animated camera (dedupe regression)', () => {
  it('evaluates shift-changed poses distinctly, reports the shift, and fires lens-discontinuity', () => {
    // Eye, target, lens and hero pose never change; only the camera
    // framing shift steps 0 -> 0.5 at frame 12. A pose signature that
    // omits shift/projection would collide frames 11 and 12 into one
    // evaluation, report shift 0 and unchanged bounds at frame 12, and
    // never fire lensChanged (false pass). The signature must cover
    // the full resolved view/projection matrices.
    const document = fixture({
      id: 'clip-main',
      name: 'Shift',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(-2)), key(24, at(-2))] }],
      cameraTracks: [{
        cameraId: 'front',
        keys: [0, 11, 12, 24].map((frame) => ({
          frame,
          eye: at(0, 0, 10),
          rotation: identity,
          focus: 10,
          orthoHeight: 10,
          shift: { x: frame >= 12 ? 0.5 : 0, y: 0 },
        })),
      }],
    })
    const report = analyzeShotRange(document, baseSpec({
      source: { kind: 'camera', cameraId: 'front', animated: true },
      maxSamples: 16,
    }))
    assertCoverageIdentity(report)
    const before = report.samples.find((s) => s.sourceFrame === 11)!
    const after = report.samples.find((s) => s.sourceFrame === 12)!
    expect(before).toBeDefined()
    expect(after).toBeDefined()
    // Shift is reported per sample and changes exactly at frame 12.
    expect(before.camera.shift.x).toBeCloseTo(0, 9)
    expect(after.camera.shift.x).toBeCloseTo(0.5, 9)
    // Distinct evaluations: the shift step is not deduped away.
    expect(after.evaluatedId).not.toBe(before.evaluatedId)
    expect(after.dedupedFromSampleId).toBeNull()
    expect(report.coverage.uniqueEvaluations).toBe(2)
    // Bounds move by the full shift: +0.5 gate widths = +256 px.
    const beforeBounds = before.subjects[0]!.projectedBoundsPx!
    const afterBounds = after.subjects[0]!.projectedBoundsPx!
    expect(beforeBounds.minX).toBeCloseTo(128, 3)
    expect(afterBounds.minX).toBeCloseTo(384, 3)
    expect(afterBounds.minX - beforeBounds.minX).toBeCloseTo(256, 3)
    // The adjacent 11->12 derivative sees the lens (shift) change and
    // the lens-discontinuity finding fires instead of a false pass.
    const derivative = report.derivatives.find(
      (d) => d.fromOutputIndex === 11 && d.toOutputIndex === 12,
    )!
    expect(derivative).toBeDefined()
    expect(derivative.lensChanged).toBe(true)
    const finding = report.findings.find((f) => f.kind === 'lens-discontinuity')!
    expect(finding).toBeDefined()
    expect(finding.severity).toBe('fail')
    expect(finding.sourceFrame).toBe(12)
    expect(finding.suggestedOwner).toBe('cinematographer')
    expect(report.verdict).toBe('fail')
  })
})

describe('shot analysis: dropped and unavailable samples are unknown, never pass', () => {
  it('counts vertex-budget drops as omitted mandatory anchors and reports unknown', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Budget',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(2))] }],
    })
    const verticesPerPose = document.parts[0]!.mesh.vertices.length
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 32,
      maxVertexSamples: verticesPerPose * 3,
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('unknown')
    expect(report.coverage.inspected).toBe(3)
    expect(report.coverage.omitted).toBeGreaterThan(0)
    expect(report.coverage.mandatoryOmitted).toBeGreaterThan(0)
    expect(report.coverage.omittedSampleIds.length).toBeGreaterThan(0)
    expect(report.coverage.incompleteReasons.some((r) => r.includes('vertex-budget'))).toBe(true)
  })

  it('reports fit-source samples unavailable with reasons, never a pass', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Fit',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(1))] }],
    })
    const report = analyzeShotRange(document, baseSpec({
      source: { kind: 'fit' },
      maxSamples: 8,
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('unknown')
    expect(report.coverage.inspected).toBe(0)
    expect(report.coverage.unavailable).toBe(report.coverage.selected)
    expect(report.coverage.unavailableReasons[0]!.reason).toContain('explicit shot camera')
    expect(report.samples).toEqual([])
    expect(report.beats[0]!.status).toBe('unknown')
  })

  it('marks a behind-camera subject unknown (bounds do not become a pass)', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Behind',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0, 0, 0)), key(24, at(0, 0, 12))] }],
    })
    const report = analyzeShotRange(document, baseSpec({ maxSamples: 16 }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('unknown')
    const finding = report.findings.find((f) => f.kind === 'depth-unavailable')!
    expect(finding).toBeDefined()
    expect(finding.severity).toBe('unknown')
    const behind = report.samples.find((s) => s.sourceFrame === 24)!
    expect(behind.subjects[0]!.status).toBe('behind-camera')
    expect(behind.subjects[0]!.measured).toBe(false)
  })

  it('never lets a deliberate exception downgrade unknown evidence into a pass', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Behind excepted',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0, 0, 0)), key(24, at(0, 0, 12))] }],
    })
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 16,
      deliberateExceptions: [
        { kind: 'depth-unavailable', subjectId: 'hero', reason: 'intentionally behind camera' },
      ],
    }))
    const finding = report.findings.find((f) => f.kind === 'depth-unavailable')!
    expect(finding).toBeDefined()
    expect(finding.severity).toBe('unknown')
    expect(finding.deliberate).toBeNull()
    expect(report.verdict).toBe('unknown')
  })
})

describe('shot analysis: long timeline budget', () => {
  it('caps inspected samples, keeps exact counts, and still anchors first/last', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Long',
      endFrame: 2400,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(2400, at(2))] }],
    })
    const report = analyzeShotRange(document, baseSpec({ maxSamples: 32 }))
    assertCoverageIdentity(report)
    expect(report.coverage.scheduled).toBe(2401)
    expect(report.coverage.inspected).toBe(32)
    expect(report.coverage.uniqueEvaluations).toBeLessThanOrEqual(32)
    expect(report.samples[0]!.tags).toContain('first-displayed')
    expect(report.samples[report.samples.length - 1]!.tags).toContain('last-displayed')
    expect(report.samples[report.samples.length - 1]!.sourceFrame).toBe(2400)
    expect(report.verdict).toBe('sampled-pass')
    expect(report.coverage.omitted).toBe(2401 - 32)
  })
})

describe('shot analysis: dedupe across bounce repeats', () => {
  it('evaluates each repeated source frame once while preserving every output timestamp', () => {
    const document = fixture({
      id: 'clip-main',
      name: 'Bounce',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(1))] }],
    })
    const report = analyzeShotRange(document, baseSpec({
      direction: 'bounce',
      maxSamples: 64,
    }))
    assertCoverageIdentity(report)
    expect(report.coverage.scheduled).toBe(49)
    expect(report.coverage.dedupedOutputs).toBeGreaterThan(0)
    expect(report.coverage.uniqueEvaluations).toBeLessThan(report.coverage.inspected)
    const repeated = report.samples.filter((s) => s.sourceFrame === 12)
    expect(repeated.length).toBeGreaterThan(1)
    expect(new Set(repeated.map((s) => s.evaluatedId)).size).toBe(1)
    expect(new Set(repeated.map((s) => s.sampleId)).size).toBe(repeated.length)
    expect(new Set(repeated.map((s) => s.outputIndex)).size).toBe(repeated.length)
    for (const sample of repeated.slice(1)) {
      expect(sample.dedupedFromSampleId).not.toBeNull()
    }
  })
})

function pauseDocument(): ProjectDocument {
  return fixture({
    id: 'clip-main',
    name: 'Pause',
    endFrame: 24,
    loop: false,
    tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(1))] }],
  })
}

describe('shot analysis: revision pin, cancellation, and validation', () => {

  it('rejects a stale pin before any evaluation and rechecks mid-run', () => {
    const document = pauseDocument()
    const onSample = vi.fn()
    let caught: unknown
    try {
      analyzeShotRange(document, baseSpec(), { currentRevision: 7, onSampleEvaluated: onSample })
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(ShotAnalysisError)
    expect((caught as ShotAnalysisError).code).toBe('stale-revision')
    expect(onSample).not.toHaveBeenCalled()

    let checks = 0
    caught = undefined
    try {
      analyzeShotRange(document, baseSpec(), {
        isCurrent: () => { checks += 1; return checks <= 3 },
        onSampleEvaluated: onSample,
      })
    } catch (error) { caught = error }
    expect((caught as ShotAnalysisError).code).toBe('stale-revision')
    expect(onSample.mock.calls.length).toBe(1)
  })

  it('honors pre-aborted and mid-run cancellation without evaluating further samples', () => {
    const document = pauseDocument()
    const preAborted = new AbortController()
    preAborted.abort()
    const onSample = vi.fn()
    expect(() => analyzeShotRange(document, baseSpec(), {
      signal: preAborted.signal,
      onSampleEvaluated: onSample,
    })).toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(onSample).not.toHaveBeenCalled()

    const controller = new AbortController()
    let calls = 0
    expect(() => analyzeShotRange(document, baseSpec(), {
      signal: controller.signal,
      onSampleEvaluated: () => { calls += 1; controller.abort() },
    })).toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(calls).toBe(1)
  })

  it('asserts freshness of a returned report against an expected revision', () => {
    const report = analyzeShotRange(pauseDocument(), baseSpec())
    expect(assertShotAnalysisFresh(report, 0)).toBe(report)
    expect(() => assertShotAnalysisFresh(report, 1))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
  })

  it('rejects invalid clips, subjects, cameras, and budgets as invalid-input', () => {
    const document = pauseDocument()
    const invalid: Array<Partial<ShotAnalysisSpec>> = [
      { clipId: 'missing' },
      { subjectIds: [] },
      { subjectIds: ['hero', 'hero'] },
      { subjectIds: ['missing'] },
      { source: { kind: 'camera', cameraId: 'missing' } },
      { source: { kind: 'sequence' } },
      { maxSamples: 1025 },
      { maxSamples: 0 },
      { safeInset: 0.5 },
      { width: 0 },
      { baseRevision: -1 },
    ]
    for (const patch of invalid) {
      let caught: unknown
      try {
        analyzeShotRange(document, baseSpec(patch))
      } catch (error) { caught = error }
      expect(caught, JSON.stringify(patch)).toBeInstanceOf(ShotAnalysisError)
      expect((caught as ShotAnalysisError).code).toBe('invalid-input')
    }
  })
})

describe('shot analysis: subjects, hidden parts, and caller beats', () => {
  it('resolves a group subject to its parts with no single rotation', () => {
    const document = createProject({
      id: 'p-shot-group',
      name: 'Group subject',
      groups: [createGroup({ id: 'grp', name: 'Grp' })],
      parts: [
        createPart({
          id: 'hero',
          name: 'Hero',
          parentGroupId: 'grp',
          transform: transform(at(0)),
          mesh: createBoxMesh({ idPrefix: 'hero' }),
        }),
      ],
      cameras: [FRONT],
      clips: [{
        id: 'clip-main',
        name: 'Group',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(24, at(1))] }],
      }],
    })
    const report = analyzeShotRange(document, baseSpec({
      subjectIds: ['grp'],
      maxSamples: 8,
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('sampled-pass')
    const subject = report.samples[0]!.subjects[0]!
    expect(subject.partIds).toEqual(['hero'])
    expect(subject.measured).toBe(true)
    expect(subject.worldQuaternion).toBeNull()
    expect(report.derivatives[0]!.subjects[0]!.angularRateDegPerSec).toBeNull()
  })

  it('reports a hidden subject as unknown without spending vertex budget on it', () => {
    const document = pauseDocument()
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 8,
      hiddenPartIds: ['hero'],
    }))
    assertCoverageIdentity(report)
    expect(report.verdict).toBe('unknown')
    expect(report.coverage.vertexSamples).toBe(0)
    expect(report.samples[0]!.subjects[0]!.status).toBe('hidden')
    expect(report.findings.some((f) => f.kind === 'depth-unavailable' && f.severity === 'unknown')).toBe(true)
  })

  it('splits derivatives at a caller-supplied cut frame', () => {
    const document = pauseDocument()
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 16,
      cuts: [12],
    }))
    assertCoverageIdentity(report)
    expect(report.cutTransitions).toHaveLength(1)
    expect(report.cutTransitions[0]).toMatchObject({
      kind: 'intentional-cut',
      fromSourceFrame: 11,
      toSourceFrame: 12,
      cutFrame: 12,
    })
    const after = report.samples.find((s) => s.sourceFrame === 12)!
    expect(after.tags).toContain('cut-after')
    expect(report.findings.filter((f) => f.kind === 'unmarked-jump')).toEqual([])
  })

  it('summarizes worst frames under caller-defined beats', () => {
    const document = pauseDocument()
    const report = analyzeShotRange(document, baseSpec({
      maxSamples: 8,
      beats: [{ id: 'only-beat', startFrame: 0, endFrameExclusive: 24 }],
    }))
    expect(report.beats).toHaveLength(1)
    expect(report.beats[0]!.id).toBe('only-beat')
    expect(report.beats[0]!.scheduled).toBe(25)
    expect(report.samples.every((s) => s.beatId === 'only-beat')).toBe(true)
  })

  it('reports a beat with no scheduled outputs as unknown, not sampled-pass', () => {
    const document = pauseDocument()
    const report = analyzeShotRange(document, baseSpec({
      endFrame: 12,
      maxSamples: 8,
      beats: [
        { id: 'in', startFrame: 0, endFrameExclusive: 12 },
        { id: 'outside', startFrame: 13, endFrameExclusive: 24 },
      ],
    }))
    const outside = report.beats.find((b) => b.id === 'outside')!
    expect(outside.scheduled).toBe(0)
    expect(outside.inspected).toBe(0)
    expect(outside.status).toBe('unknown')
    expect(report.beats.find((b) => b.id === 'in')!.scheduled).toBeGreaterThan(0)
  })
})

describe('shot analysis: no scene state change', () => {
  it('leaves session revision, undo/redo, committed identity, and document bytes untouched', () => {
    const document = pauseDocument()
    const session = new EditorSession(document)
    const beforeJson = JSON.stringify(document)
    const snapshot = {
      revision: session.revision,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      committed: session.committedDocument,
    }
    const report = analyzeShotRange(session.committedDocument, baseSpec({
      baseRevision: session.revision,
    }), { currentRevision: session.revision })
    expect(report.revision).toBe(snapshot.revision)
    expect(session.revision).toBe(snapshot.revision)
    expect(session.canUndo).toBe(snapshot.canUndo)
    expect(session.canRedo).toBe(snapshot.canRedo)
    expect(session.committedDocument).toBe(snapshot.committed)
    expect(JSON.stringify(document)).toBe(beforeJson)
    assertCoverageIdentity(report)
  })
})
