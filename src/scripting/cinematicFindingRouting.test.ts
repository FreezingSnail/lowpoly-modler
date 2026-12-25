import { describe, expect, it } from 'vitest'

import { createProject, createPart } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import {
  presentationForClass,
  type DiagnosticEventRow,
} from './diagnosticsExposure'
import type { ShotAnalysisFinding, ShotAnalysisSample } from './shotAnalysis'
import {
  CINEMATIC_PROPOSAL_OPERATIONS,
  CINEMATIC_ROLE_CAPABILITIES,
  CINEMATIC_SPECIALIST_ROLES,
  CinematicFindingRoutingError,
  MAX_FINDING_ROUTING_HANDOFF_IDS,
  MAX_FINDING_ROUTING_PAGE_ROWS,
  assertCinematicRoleAuthorization,
  pageCinematicFindingRoutes,
  roleAllowsCommand,
  roleAllowsPath,
  routeCinematicFindings,
  seededDetailSeed,
  toFindingRoutingHandoffRows,
  type CinematicFindingRoutingOptions,
  type CinematicSurfaceDetailRequest,
} from './cinematicFindingRouting'

const REV = 12
const GEN = 'project#a9.1.session.0'
const identity = { x: 0, y: 0, z: 0, w: 1 }
const unit = { x: 1, y: 1, z: 1 }

function makeEvent(overrides: Partial<DiagnosticEventRow> = {}): DiagnosticEventRow {
  const cls = overrides.class ?? 'subpixel-thin-strip'
  return {
    id: `${cls}|relay-strip|relay-strip-f0|close-relay`,
    key: `${cls}|relay-strip|relay-strip-f0|close-relay`,
    source: 'fragile-surface',
    class: cls,
    severity: 'risk',
    severityRank: 2,
    defectClaim: false,
    candidate: true,
    partIds: ['relay-strip'],
    faceIds: ['relay-strip-f0'],
    cameraId: 'cam-close-relay',
    shotKey: 'close-relay',
    textureId: null,
    clipId: 'clip-awakening',
    sampleKind: 'clip',
    firstFrame: 0,
    worstFrame: 12,
    lastFrame: 24,
    observedFrames: [0, 6, 12, 18, 24],
    observedCount: 5,
    witnessPoint: { x: 0, y: 0, z: 0 },
    detail: 'thin strip',
    measurements: {
      min: { minCrossSectionWidthPx: 0.75 },
      max: { minCrossSectionWidthPx: 3.5 },
      atWorst: { minCrossSectionWidthPx: 0.75 },
    },
    thresholdPx: 2,
    thresholdNdc: null,
    intentional: false,
    intentionalReason: null,
    annotationId: null,
    presentation: presentationForClass(cls),
    ...overrides,
  }
}

function baseRequest(overrides: Partial<CinematicSurfaceDetailRequest> = {}): CinematicSurfaceDetailRequest {
  return {
    baseRevision: REV,
    generation: GEN,
    requestingRole: 'sequence-director',
    operation: 'generate-surface-details',
    seed: 4242,
    clearanceM: 0.02,
    projectedBudget: { width: 512, height: 256, minVisiblePx: 0.5, maxTargetParts: 8, maxProposals: 16 },
    shotRegions: [
      { shotKey: 'close-relay', cameraId: 'cam-close-relay', clipId: 'clip-awakening', visiblePartIds: ['relay-strip', 'curved-hatch'] },
      { shotKey: 'close-hatch', cameraId: 'cam-close-hatch', clipId: 'clip-awakening', visiblePartIds: ['curved-hatch'] },
      { shotKey: 'wide-route', cameraId: 'cam-wide-route', clipId: 'clip-awakening', visiblePartIds: ['relay-strip', 'curved-hatch'] },
    ],
    events: [],
    ...overrides,
  }
}

function routesFor(result: ReturnType<typeof routeCinematicFindings>, role: string) {
  return result.routes.filter((route) => route.role === role)
}

function expectRoutingError(
  fn: () => unknown,
  code: CinematicFindingRoutingError['code'],
): void {
  expect(fn).toThrow(CinematicFindingRoutingError)
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(CinematicFindingRoutingError)
    expect((error as CinematicFindingRoutingError).code).toBe(code)
  }
}

function makeA6Finding(overrides: Partial<ShotAnalysisFinding> = {}): ShotAnalysisFinding {
  return {
    id: 'f-motion-12',
    kind: 'world-speed',
    severity: 'fail',
    sampleId: 'sample-12',
    relatedSampleId: null,
    subjectId: 'relay-strip',
    beatId: 'beat-activation',
    sourceFrame: 12,
    outputIndex: 12,
    measured: 2.5,
    unit: 'meters-per-second',
    threshold: { value: 1, unit: 'meters-per-second', source: 'caller' },
    deliberate: null,
    suggestedOwner: 'animation',
    detail: 'moving panel exceeds speed ceiling',
    nextInspection: { sampleIds: ['sample-12'], outputIndexRange: [10, 14], maxSamples: 5, instruction: 'recheck' },
    ...overrides,
  }
}

function makeA6Sample(overrides: Partial<ShotAnalysisSample> = {}): ShotAnalysisSample {
  return {
    sampleId: 'sample-12',
    evaluatedId: 'pose-12',
    dedupedFromSampleId: null,
    outputIndex: 12,
    sourceFrame: 12,
    outputSeconds: 0.5,
    outputDurationSeconds: 1 / 24,
    sourceSeconds: 0.5,
    shotId: 'close-relay',
    shotIndex: 0,
    beatId: 'beat-activation',
    cameraId: 'cam-close-relay',
    cutFrame: null,
    tags: [],
    viewport: { width: 512, height: 256, aspect: 2 },
    camera: {
      cameraId: 'cam-close-relay',
      projection: 'perspective',
      fovDegrees: 50,
      orthoHeight: null,
      eye: { x: 0, y: 0, z: 5 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      quaternion: identity,
      shift: { x: 0, y: 0 },
    },
    subjects: [{
      subjectId: 'relay-strip',
      partIds: ['relay-strip'],
      status: 'measured',
      measured: true,
      worldCenter: { x: 0, y: 0, z: 0 },
      worldQuaternion: identity,
      projectedCenterPx: { x: 256, y: 128 },
      projectedBoundsPx: { minX: 100, minY: 120, maxX: 412, maxY: 136, widthPx: 312, heightPx: 16 },
      edgeClearancePx: { left: 100, right: 100, top: 120, bottom: 120, min: 100, minEdge: 'top' },
      vertexCount: 4,
      validVertexCount: 4,
      invalidVertexCount: 0,
      behindVertexCount: 0,
      deliberateCrop: false,
    }],
    ...overrides,
  }
}

describe('A9 cinematic finding routing — role capability mirror', () => {
  it('publishes the six closed specialist roles with no export or implicit grants', () => {
    expect([...CINEMATIC_SPECIALIST_ROLES]).toEqual([
      'geometry', 'surface', 'animation', 'cinematographer', 'sequence-director', 'reviewer',
    ])
    for (const role of CINEMATIC_SPECIALIST_ROLES) {
      const cap = CINEMATIC_ROLE_CAPABILITIES[role]
      expect(cap.exportAuthorized).toBe(false)
      expect(cap.readOnly).toBe(role === 'sequence-director' || role === 'reviewer')
      expect(cap.authoring).toBe(!cap.readOnly)
    }
    expect(CINEMATIC_ROLE_CAPABILITIES['sequence-director'].allowedCommands).toEqual([])
    expect(CINEMATIC_ROLE_CAPABILITIES.reviewer.allowedCommands).toEqual([])
  })

  it('every proposed command is authorized for its owning role', () => {
    for (const spec of CINEMATIC_PROPOSAL_OPERATIONS) {
      for (const command of spec.commandTypes) {
        expect(roleAllowsCommand(spec.ownerRole, command)).toBe(true)
      }
      if (spec.ownerRole === 'sequence-director' || spec.ownerRole === 'reviewer') {
        expect(spec.commandTypes).toEqual([])
      }
    }
    expect(roleAllowsPath('geometry', 'geometry-edit')).toBe(true)
    expect(roleAllowsPath('surface', 'uv')).toBe(true)
    expect(roleAllowsPath('cinematographer', 'camera-keys')).toBe(true)
    expect(roleAllowsPath('sequence-director', 'geometry-edit')).toBe(false)
  })

  it('denies unknown roles, execution, raw batches, file/export ops and wrong-role mesh edits', () => {
    expectRoutingError(() => assertCinematicRoleAuthorization({ role: 'director' }), 'unknown-role')
    expectRoutingError(() => assertCinematicRoleAuthorization({ role: 'mesh-god' }), 'unknown-role')
    expectRoutingError(() => assertCinematicRoleAuthorization({ role: 'geometry', execute: true }), 'unauthorized-role')
    for (const role of CINEMATIC_SPECIALIST_ROLES) {
      expectRoutingError(() => assertCinematicRoleAuthorization({
        role,
        commands: ['apply-raw-edit-batch'],
      }), 'unauthorized-role')
      expectRoutingError(() => assertCinematicRoleAuthorization({
        role,
        commands: ['export-scene'],
      }), 'unauthorized-role')
      expectRoutingError(() => assertCinematicRoleAuthorization({
        role,
        commands: ['save-project'],
      }), 'unauthorized-role')
      expectRoutingError(() => assertCinematicRoleAuthorization({
        role,
        commands: ['new-project'],
      }), 'unauthorized-role')
    }
    // Sequence-director never gains mesh rights.
    for (const cmd of ['add-part', 'detail-preset', 'set-dimensions', 'conform-part', 'set-key', 'fill-face']) {
      expectRoutingError(() => assertCinematicRoleAuthorization({
        role: 'sequence-director',
        commands: [cmd],
      }), 'unauthorized-role')
    }
    expectRoutingError(() => assertCinematicRoleAuthorization({
      role: 'animation',
      commands: ['add-part'],
    }), 'unauthorized-role')
    expectRoutingError(() => assertCinematicRoleAuthorization({
      role: 'surface',
      commands: ['conform-part'],
    }), 'unauthorized-role')
    expectRoutingError(() => assertCinematicRoleAuthorization({
      role: 'cinematographer',
      commands: ['set-key'],
    }), 'unauthorized-role')
    expect(() => assertCinematicRoleAuthorization({
      role: 'sequence-director',
      commands: [],
      paths: ['sequence-planning', 'inspect'],
    })).not.toThrow()
  })
})

describe('A9 cinematic finding routing — close/wide relay + curved hatch', () => {
  it('routes a clipped relay strip in the close shot to geometry and surface with deterministic targets and a bounded proposal', () => {
    const relay = makeEvent({
      id: 'subpixel-thin-strip|relay-strip|relay-strip-f0|close-relay',
      key: 'subpixel-thin-strip|relay-strip|relay-strip-f0|close-relay',
    })
    const result = routeCinematicFindings(baseRequest({ events: [relay] }))

    expect(result.status).toBe('proposal-only')
    expect(result.revision).toBe(REV)
    expect(result.authorization.writesPerformed).toBe(false)
    expect(result.authorization.directorMeshRightsGranted).toBe(false)
    expect(result.routes.length).toBe(2)
    expect(routesFor(result, 'geometry').length).toBe(1)
    expect(routesFor(result, 'surface').length).toBe(1)

    for (const route of result.routes) {
      expect(route.findingKey).toBe(relay.key)
      expect(route.shotKey).toBe('close-relay')
      expect(route.targetSet.partIds).toEqual(['relay-strip'])
      expect(route.targetSet.faceIds).toEqual(['relay-strip-f0'])
      expect(route.priority?.worstFrame).toBe(12)
      expect(route.priority?.thresholdPx).toBe(2)
      expect(route.priority?.measuredAtWorst).toBe(0.75)
      expect(route.priority?.breachRatio).toBeLessThan(0.5)
      expect(route.proposal).not.toBeNull()
      expect(route.proposal?.authorization).toMatchObject({
        status: 'proposal-only',
        executionPermittedForRequestingRole: false,
        rawEditBatchIncluded: false,
        implicitGlobalDefaults: false,
        fileOrExportOps: false,
      })
      expect(route.proposal?.unsafeNearSurfaceConflict).toBe(true)
      expect(route.evidence.appearanceMeasured).toBe(false)
      expect(route.evidence.kind).toBe('geometric')
      expect(route.proposal?.seed).toBe(seededDetailSeed(baseRequest(), relay.key, 'close-relay', ['relay-strip']))
    }
    expect(routesFor(result, 'geometry')[0].proposal?.operation).toBe('generate-seeded-detail')
    expect(routesFor(result, 'surface')[0].proposal?.operation).toBe('paint-explicit-faces')
    expect(routesFor(result, 'geometry')[0].proposal?.params.clearanceM).toBe(0.02)
    expect(routesFor(result, 'geometry')[0].proposal?.params.implicitGlobalDefaults).toBe(false)
    expect(result.coverage.status).toBe('complete')
  })

  it('routes a curved hatch collapse to geometry and cinematographer with camera evidence', () => {
    const hatch = makeEvent({
      id: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      key: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      class: 'edge-on-collapse',
      partIds: ['curved-hatch'],
      faceIds: ['curved-hatch-f1'],
      cameraId: 'cam-close-hatch',
      shotKey: 'close-hatch',
      measurements: { min: { facingCosAbs: 0.04 }, max: { facingCosAbs: 0.2 }, atWorst: { facingCosAbs: 0.04 } },
      thresholdPx: 2,
    })
    const result = routeCinematicFindings(baseRequest({ events: [hatch] }))
    expect(routesFor(result, 'geometry').length).toBe(1)
    expect(routesFor(result, 'cinematographer').length).toBe(1)
    expect(routesFor(result, 'cinematographer')[0].proposal?.operation).toBe('adjust-shot-framing')
    expect(routesFor(result, 'geometry')[0].proposal?.operation).toBe('conform-supported-detail')
    expect(routesFor(result, 'cinematographer')[0].recheck.cameraId).toBe('cam-close-hatch')
  })

  it('keeps hidden low-value wide-shot detail out of actionable scope without dropping it', () => {
    const wideRelay = makeEvent({
      id: 'subpixel-thin-strip|relay-strip|relay-strip-f0|wide-route',
      key: 'subpixel-thin-strip|relay-strip|relay-strip-f0|wide-route',
      cameraId: 'cam-wide-route',
      shotKey: 'wide-route',
      severityRank: 2,
      candidate: true,
      defectClaim: false,
      measurements: { min: { minCrossSectionWidthPx: 0.1 }, max: { minCrossSectionWidthPx: 0.2 }, atWorst: { minCrossSectionWidthPx: 0.1 } },
      thresholdPx: null,
    })
    const result = routeCinematicFindings(baseRequest({
      events: [wideRelay],
      projectedBudget: { width: 512, height: 256, minVisiblePx: 0.5 },
    }))
    expect(result.counts.actionableCount).toBe(0)
    expect(result.counts.unassignedCount).toBe(1)
    expect(result.routes[0].unassignedReason).toBe('hidden-low-value-detail-out-of-scope')
    expect(result.routes[0].proposal).toBeNull()
    expect(result.coverage.status).toBe('incomplete')
  })

  it('repeats the same seed and shuffled/deduplicated events with identical deterministic requests', () => {
    const closeRelay = makeEvent()
    const curvedHatch = makeEvent({
      id: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      key: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      class: 'edge-on-collapse',
      partIds: ['curved-hatch'],
      faceIds: ['curved-hatch-f1'],
      cameraId: 'cam-close-hatch',
      shotKey: 'close-hatch',
    })
    const req = baseRequest({ events: [closeRelay, curvedHatch] })
    const first = routeCinematicFindings(req)
    const repeated = routeCinematicFindings({ ...req, events: [curvedHatch, closeRelay] })
    const deduplicated = routeCinematicFindings({ ...req, events: [closeRelay, closeRelay, curvedHatch] })

    expect(repeated.routes).toEqual(first.routes)
    expect(deduplicated.routes).toEqual(first.routes)
    expect(new Set(first.routes.map((r) => r.key)).size).toBe(first.routes.length)
    // Different seed changes deterministic detail seeds, never target sets.
    const reseeded = routeCinematicFindings({ ...req, seed: 9999 })
    expect(reseeded.routes.map((r) => r.key)).toEqual(first.routes.map((r) => r.key))
    expect(reseeded.routes[0].proposal?.seed).not.toBe(first.routes[0].proposal?.seed)
  })

  it('joins A6 motion findings by stable ID, time and impact and routes the worst frame to animation', () => {
    const panel = makeEvent({
      id: 'depth-tie|relay-strip|relay-strip-f0|close-relay',
      key: 'depth-tie|relay-strip|relay-strip-f0|close-relay',
      class: 'depth-tie',
      measurements: { min: { absSeparationNdc: 0.0002 }, max: { absSeparationNdc: 0.0008 }, atWorst: { absSeparationNdc: 0.0002 } },
      thresholdPx: null,
      thresholdNdc: 0.001,
    })
    const a6 = makeA6Finding({ id: 'f-speed-12', kind: 'world-speed', sourceFrame: 12, subjectId: 'relay-strip' })
    const result = routeCinematicFindings(baseRequest({
      events: [panel],
      movingSubjectIds: ['relay-strip'],
      shotAnalysisFindings: [a6],
      shotAnalysisSamples: [makeA6Sample()],
    }))
    const anim = routesFor(result, 'animation')
    expect(anim.length).toBe(1)
    expect(anim[0].evidence.worstFrame).toBe(12)
    expect(anim[0].recheck.worstFrame).toBe(12)
    expect(anim[0].evidence.joinedFindingIds).toContain('f-speed-12')
    expect(anim[0].evidence.sampleIds).toContain('sample-12')
    expect(anim[0].evidence.beatIds).toContain('beat-activation')
    expect(anim[0].evidence.outputIndices).toContain(12)
    expect(anim[0].proposal?.operation).toBe('inspect-moving-panel-keys')
    expect(anim[0].proposal?.commandTypes.every((cmd) => roleAllowsCommand('animation', cmd))).toBe(true)
    expect(routesFor(result, 'geometry').length).toBe(1)
    expect(routesFor(result, 'reviewer').length).toBe(1)
  })

  it('routes posed penetration / intentional contact / UV overlap / bounds-only candidates distinctly', () => {
    const classes: Array<{ cls: string; expected: string[]; evidenceKind: string }> = [
      { cls: 'penetration', expected: ['geometry', 'reviewer'], evidenceKind: 'geometric' },
      { cls: 'uv-overlap', expected: ['surface', 'reviewer'], evidenceKind: 'geometric' },
      { cls: 'transparent-depth-tie', expected: ['geometry', 'surface', 'reviewer'], evidenceKind: 'geometric' },
      { cls: 'subpixel-light', expected: ['surface', 'reviewer'], evidenceKind: 'rendered-appearance' },
      { cls: 'near', expected: ['reviewer'], evidenceKind: 'bounds-only' },
      { cls: 'intentional-contact', expected: ['reviewer'], evidenceKind: 'intentional' },
    ]
    for (const { cls, expected, evidenceKind } of classes) {
      const event = makeEvent({
        id: `${cls}|relay-strip|relay-strip-f0|close-relay`,
        key: `${cls}|relay-strip|relay-strip-f0|close-relay`,
        class: cls,
        ...(cls === 'intentional-contact'
          ? { intentional: true, intentionalReason: 'declared-contact', candidate: false, severityRank: 0 }
          : {}),
        ...(cls === 'near' || cls === 'intentional-contact'
          ? { measurements: { min: { gapM: 0.01 }, max: { gapM: 0.02 }, atWorst: { gapM: 0.01 } }, thresholdPx: null }
          : {}),
      })
      const result = routeCinematicFindings(baseRequest({ events: [event] }))
      expect(result.routes.map((r) => r.role).sort()).toEqual([...expected].sort())
      for (const route of result.routes) {
        expect(route.evidence.kind).toBe(evidenceKind)
        expect(route.evidence.appearanceMeasured).toBe(false)
      }
    }
  })
})

describe('A9 cinematic finding routing — conflicts, unknowns and authorization boundaries', () => {
  it('resolves conflicting and missing evidence as unassigned with an explicit reason', () => {
    const unknown = makeEvent({
      id: 'quantum-artifact|relay-strip|relay-strip-f0|close-relay',
      key: 'quantum-artifact|relay-strip|relay-strip-f0|close-relay',
      class: 'quantum-artifact',
    })
    const wrongCamera = makeEvent({
      id: 'subpixel-thin-strip|relay-strip|wrong-camera',
      key: 'subpixel-thin-strip|relay-strip|wrong-camera',
      cameraId: 'cam-other',
    })
    const missingFrame = makeEvent({
      id: 'depth-tie|relay-strip|missing-frame',
      key: 'depth-tie|relay-strip|missing-frame',
      class: 'depth-tie',
      worstFrame: null,
    })
    const missingCamera = makeEvent({
      id: 'edge-on-collapse|relay-strip|missing-camera',
      key: 'edge-on-collapse|relay-strip|missing-camera',
      class: 'edge-on-collapse',
      cameraId: null,
      shotKey: null,
    })
    const conflictingRoles = makeEvent({
      id: 'uv-overlap|relay-strip|conflict',
      key: 'uv-overlap|relay-strip|conflict',
      class: 'uv-overlap',
    })
    const result = routeCinematicFindings(baseRequest({
      events: [unknown, wrongCamera, missingFrame, missingCamera, conflictingRoles],
      conflicts: [{
        findingKey: conflictingRoles.key,
        shotKey: 'close-relay',
        reason: 'conflicting-owner-roles',
        competingRoles: ['geometry', 'surface'],
      }],
    }))
    const byFinding = new Map(result.routes.map((r) => [r.findingKey, r]))
    expect(byFinding.get(unknown.key)?.role).toBe('unassigned')
    expect(byFinding.get(unknown.key)?.unassignedReason).toBe('unknown-finding-class')
    expect(byFinding.get(wrongCamera.key)?.unassignedReason).toBe('conflicting-shot-camera')
    expect(byFinding.get(missingFrame.key)?.unassignedReason).toBe('missing-frame-evidence')
    expect(byFinding.get(missingCamera.key)?.unassignedReason).toBe('missing-shot-camera-evidence')
    expect(byFinding.get(conflictingRoles.key)?.unassignedReason).toBe('conflicting-owner-roles')
    expect(result.routes.every((r) => r.proposal === null)).toBe(true)
    expect(result.counts.unassignedCount).toBe(5)
  })

  it('denies unknown requesting roles, execution attempts and raw mesh commands', () => {
    const relay = makeEvent()
    expectRoutingError(() => routeCinematicFindings(baseRequest({
      events: [relay],
      requestingRole: 'director',
    })), 'unknown-role')
    expectRoutingError(() => routeCinematicFindings(baseRequest({
      events: [relay],
      execute: true,
    })), 'unauthorized-role')
    expectRoutingError(() => routeCinematicFindings(baseRequest({
      events: [relay],
      requestedCommands: ['add-part'],
    })), 'unauthorized-role')
    expectRoutingError(() => routeCinematicFindings(baseRequest({
      events: [relay],
      requestedCommands: ['apply-raw-edit-batch'],
    })), 'unauthorized-role')
  })

  it('never grants sequence-director mesh rights while still routing findings to owning roles', () => {
    const relay = makeEvent()
    const delegated = routeCinematicFindings(baseRequest({
      events: [relay],
      requestingRole: 'sequence-director',
    }))
    expect(delegated.requestingRole).toBe('sequence-director')
    expect(delegated.routes.every((r) => r.role === 'geometry' || r.role === 'surface')).toBe(true)
    expect(delegated.routes.every((r) => r.proposal?.authorization.executionPermittedForRequestingRole === false)).toBe(true)
    for (const route of delegated.routes) {
      for (const cmd of route.proposal?.commandTypes ?? []) {
        expect(roleAllowsCommand('sequence-director', cmd)).toBe(false)
      }
    }
    // A4 timing cue proposed for sequence-director is planned operation only, no mesh commands.
    const cut = makeA6Finding({
      id: 'f-cut-6',
      kind: 'intentional-cut',
      severity: 'deliberate',
      sourceFrame: 6,
      subjectId: 'relay-strip',
      suggestedOwner: 'sequence-director',
    })
    const timed = routeCinematicFindings(baseRequest({
      events: [relay],
      shotAnalysisFindings: [cut],
      shotAnalysisSamples: [makeA6Sample({ sampleId: 'sample-12' })],
    }))
    const seq = routesFor(timed, 'sequence-director')
    expect(seq.length).toBe(1)
    expect(seq[0].proposal?.plannedOperation).toBe('retime-sequence')
    expect(seq[0].proposal?.commandTypes).toEqual([])
  })

  it('enforces revision pinning and cancellation', () => {
    const relay = makeEvent()
    const request = baseRequest({ events: [relay] })
    const staleOptions: CinematicFindingRoutingOptions = { expectedRevision: REV + 1 }
    expectRoutingError(() => routeCinematicFindings(request, staleOptions), 'stale-revision')
    expectRoutingError(() => routeCinematicFindings(request, { isCurrent: () => false }), 'stale-revision')
    const controller = new AbortController()
    controller.abort()
    expectRoutingError(() => routeCinematicFindings(request, { signal: controller.signal }), 'cancelled')
  })

  it('pages read-only handoff rows for review tools with revision-checked cursors', () => {
    const relay = makeEvent()
    const hatch = makeEvent({
      id: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      key: 'edge-on-collapse|curved-hatch|curved-hatch-f1|close-hatch',
      class: 'edge-on-collapse',
      partIds: ['curved-hatch'],
      faceIds: ['curved-hatch-f1'],
      cameraId: 'cam-close-hatch',
      shotKey: 'close-hatch',
    })
    const unknown = makeEvent({
      id: 'mystery|relay-strip|relay-strip-f0|close-relay',
      key: 'mystery|relay-strip|relay-strip-f0|close-relay',
      class: 'mystery',
    })
    const result = routeCinematicFindings(baseRequest({ events: [relay, hatch, unknown] }))
    const page1 = pageCinematicFindingRoutes({ result, pageSize: 2 })
    expect(page1.rows.length).toBe(2)
    expect(page1.nextCursor).toEqual({ revision: REV, offset: 2 })
    const page2 = pageCinematicFindingRoutes({ result, pageSize: 2, cursor: page1.nextCursor })
    expect(page2.rows.length).toBe(2)
    expect(page2.nextCursor).toEqual({ revision: REV, offset: 4 })
    const page3 = pageCinematicFindingRoutes({ result, pageSize: 2, cursor: page2.nextCursor })
    expect(page3.rows.length).toBe(1)
    expect(page3.nextCursor).toBeNull()
    expect([...page1.rows, ...page2.rows, ...page3.rows].map((r) => r.key))
      .toEqual(result.routes.map((r) => r.key))
    expect(pageCinematicFindingRoutes({ result, role: 'unassigned' }).rows.length).toBe(1)
    expect(pageCinematicFindingRoutes({ result, unassignedOnly: true }).rows.length).toBe(1)
    expect(pageCinematicFindingRoutes({ result, pageSize: 1000 }).rows.length)
      .toBeLessThanOrEqual(MAX_FINDING_ROUTING_PAGE_ROWS)
    expectRoutingError(() => pageCinematicFindingRoutes({
      result,
      cursor: { revision: REV + 1, offset: 2 },
    }), 'stale-revision')

    const handoff = toFindingRoutingHandoffRows(result)
    expect(handoff.length).toBe(result.routes.length)
    for (const row of handoff) {
      expect(row.revision).toBe(REV)
      expect(row.writesPerformed).toBe(false)
      expect(row.approvalChanged).toBe(false)
      expect(row.dataOnly).toBe(true)
      expect(row.appearanceMeasured).toBe(false)
      expect(row.targetIds.length).toBeLessThanOrEqual(MAX_FINDING_ROUTING_HANDOFF_IDS)
      expect(row.focusIds.length).toBeLessThanOrEqual(MAX_FINDING_ROUTING_HANDOFF_IDS)
    }
    expect(handoff.find((row) => row.unassignedReason === 'unknown-finding-class')?.suggestedOwnerRole)
      .toBe('unassigned')
  })

  it('prioritizes by severity, pixel-threshold deficit and worst frame deterministically', () => {
    const severe = makeEvent({
      id: 'penetration|relay-strip|relay-strip-f0|close-relay',
      key: 'penetration|relay-strip|relay-strip-f0|close-relay',
      class: 'penetration',
      severity: 'defect',
      severityRank: 5,
      defectClaim: true,
      candidate: false,
      worstFrame: 24,
      measurements: { min: { gapM: -0.01 }, max: {}, atWorst: { gapM: -0.01 } },
      thresholdPx: null,
    })
    const closeThin = makeEvent({
      id: 'subpixel-thin-strip|relay-strip|thin-early|close-relay',
      key: 'subpixel-thin-strip|relay-strip|thin-early|close-relay',
      worstFrame: 4,
      measurements: { min: { minCrossSectionWidthPx: 0.25 }, max: {}, atWorst: { minCrossSectionWidthPx: 0.25 } },
    })
    const lateThin = makeEvent({
      id: 'subpixel-thin-strip|relay-strip|thin-late|close-relay',
      key: 'subpixel-thin-strip|relay-strip|thin-late|close-relay',
      worstFrame: 18,
      measurements: { min: { minCrossSectionWidthPx: 1.25 }, max: {}, atWorst: { minCrossSectionWidthPx: 1.25 } },
    })
    const result = routeCinematicFindings(baseRequest({ events: [lateThin, closeThin, severe] }))
    const firstByFinding = [...new Map(result.routes.map((r) => [r.findingKey, r])).values()]
      .sort((a, b) => (a.priority?.rank ?? 999) - (b.priority?.rank ?? 999))
    expect(firstByFinding.map((r) => r.findingKey)).toEqual([
      severe.key,
      closeThin.key,
      lateThin.key,
    ])
    expect(firstByFinding[1].priority?.breachRatio).toBeLessThan(firstByFinding[2].priority?.breachRatio ?? 0)
    expect(firstByFinding[1].priority?.worstFrame).toBeLessThan(firstByFinding[2].priority?.worstFrame ?? 0)
    expect(result.routes.every((r) => r.priority !== null && r.priority.rank >= 1)).toBe(true)
  })

  it('routes unsafe near-surface conflicts to their owning role as bounded proposals', () => {
    const conflict = makeEvent({
      id: 'transparent-depth-tie|relay-strip|relay-strip-f0|close-relay',
      key: 'transparent-depth-tie|relay-strip|relay-strip-f0|close-relay',
      class: 'transparent-depth-tie',
      partIds: ['relay-strip', 'curved-hatch'],
      faceIds: ['relay-strip-f0', 'curved-hatch-f1'],
      textureId: 'tex-panel',
      measurements: { min: { absSeparationNdc: 0.00005, overlapAreaPx: 240 }, max: {}, atWorst: { absSeparationNdc: 0.00005, overlapAreaPx: 240 } },
      thresholdPx: null,
      thresholdNdc: 0.001,
    })
    const result = routeCinematicFindings(baseRequest({
      events: [conflict],
      clearanceM: 0.05,
      shotRegions: [
        { shotKey: 'close-relay', cameraId: 'cam-close-relay', clipId: 'clip-awakening', visiblePartIds: ['relay-strip', 'curved-hatch'] },
      ],
    }))
    const owned = result.routes.filter((r) => r.role === 'geometry' || r.role === 'surface' || r.role === 'reviewer')
    expect(owned.map((r) => r.role).sort()).toEqual(['geometry', 'reviewer', 'surface'])
    for (const route of owned) {
      expect(route.targetSet.partIds).toEqual(['curved-hatch', 'relay-strip'])
      expect(route.targetSet.textureIds).toEqual(['tex-panel'])
      expect(route.proposal?.unsafeNearSurfaceConflict).toBe(true)
      expect(route.proposal?.params.clearanceM).toBe(0.05)
      expect(route.proposal?.authorization.rawEditBatchIncluded).toBe(false)
      expect(route.proposal?.verificationCriterion.length).toBeGreaterThan(0)
    }
  })

  it('respects explicit visible regions, allowed surfaces, resolved A1 targets and proposal budget', () => {
    const relay = makeEvent({ partIds: ['relay-strip', 'hidden-widget'], faceIds: ['relay-strip-f0', 'hidden-widget-f0'] })
    const result = routeCinematicFindings(baseRequest({
      events: [relay],
      allowedSurfaceIds: ['relay-strip'],
      resolvedBindingTargets: {
        revision: REV,
        subjectNodeIds: ['relay-strip'],
        explicitNodeIds: null,
        targetNodeIds: ['relay-strip'],
        ownerNodeIds: ['grp-vessel'],
        cueIds: ['activation'],
        unresolvedReferences: [],
        ambiguousNodeIds: [],
        cycles: [],
        materialIds: ['mat-relay'],
        materialConsumerPartIds: ['relay-strip'],
        affectedNodeIds: ['relay-strip', 'grp-vessel'],
      },
      projectedBudget: { width: 512, height: 256, maxTargetParts: 1, maxProposals: 1 },
    }))
    expect(result.counts.actionableCount).toBe(1)
    expect(result.routes[0].targetSet.partIds).toEqual(['relay-strip'])
    expect(result.routes[0].targetSet.excludedIds).toContainEqual({
      id: 'hidden-widget',
      reason: 'outside-visible-region',
    })
    expect(result.routes[0].targetSet.materialIds).toEqual(['mat-relay'])
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.suppressedCount).toBe(1)
  })

  it('makes no scene, revision or undo changes', () => {
    const doc = createProject({
      id: 'a9-fixture',
      name: 'A9 Fixture',
      parts: [createPart({
        id: 'relay-strip',
        name: 'Relay strip',
        transform: { position: { x: 0, y: 0, z: 0 }, rotation: identity, scale: unit, pivot: { x: 0, y: 0, z: 0 } },
        mesh: createBoxMesh({ idPrefix: 'relay-strip' }),
      })],
      groups: [],
      textures: [],
      cameras: [],
      clips: [],
    })
    const session = new EditorSession(doc)
    const before = {
      revision: session.revision,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      committed: session.committedDocument,
      bytes: JSON.stringify(doc),
    }
    const result = routeCinematicFindings(baseRequest({ events: [makeEvent()] }))
    expect(result.counts.actionableCount).toBe(2)
    expect({
      revision: session.revision,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      committed: session.committedDocument,
      bytes: JSON.stringify(doc),
    }).toEqual(before)
  })
})
