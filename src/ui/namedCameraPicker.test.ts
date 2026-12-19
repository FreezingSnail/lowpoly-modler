import { describe, expect, it } from 'vitest'
import type { NamedCameraRecord } from '../editor/document'
import type { ViewportCameraState } from '../viewport/cameraControls'
import {
  REFERENCE_SENSOR_HEIGHT_MM,
  cameraInspectorDraftFromPose,
  cameraInspectorDraftFromRecord,
  cameraOrientationReadout,
  cameraPoseFromRecord,
  focalLengthMmFromVerticalFovDegrees,
  nextNamedCameraId,
  outputCameraIdOf,
  planCameraBindingDraft,
  planCameraCapture,
  planCameraInspectorSave,
  planCameraLock,
  planCameraPilotApply,
  planCameraRemove,
  planCameraSave,
  planSetOutputCamera,
  planSetStartupCamera,
  referenceFocalLengthMm,
  startupCameraPose,
  verticalFovDegreesFromFocalLengthMm,
  type CameraInspectorDraft,
} from './namedCameraPicker'

const perspState: ViewportCameraState = {
  position: { x: 6, y: 4, z: 8 },
  target: { x: 0, y: 0.5, z: 0 },
  aspect: 2,
  fovDegrees: 60,
  projection: 'perspective',
}

const orthoState: ViewportCameraState = {
  position: { x: 0, y: 0, z: 10 },
  target: { x: 0, y: 0.5, z: 0 },
  aspect: 2,
  fovDegrees: 45,
  projection: 'orthographic',
  orthoHeight: 7,
}

describe('named camera picker planning (R16)', () => {
  it('capture builds a save-camera command from the rig pose incl. lens', () => {
    expect(
      planCameraCapture([], perspState, { cameraId: 'camera-a', name: 'A' }),
    ).toEqual({
      type: 'save-camera',
      cameraId: 'camera-a',
      name: 'A',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 60,
    })
    // Orthographic capture carries orthoHeight, never the perspective fov.
    expect(
      planCameraCapture([], orthoState, { cameraId: 'camera-b', name: 'B' }),
    ).toEqual({
      type: 'save-camera',
      cameraId: 'camera-b',
      name: 'B',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'orthographic',
      orthoHeight: 7,
    })
  })

  it('capture without id/name derives a fresh stable id and default name', () => {
    const existing: NamedCameraRecord[] = [
      { id: 'camera-1', name: 'One', position: perspState.position, target: perspState.target },
    ]
    const command = planCameraCapture(existing, perspState, {})
    expect(command.cameraId).toBe('camera-2')
    expect(command.name).toBe('Camera 2')
    expect(command.replace).toBeUndefined()
    expect(nextNamedCameraId([{ id: 'other' } as NamedCameraRecord])).toBe('camera-1')
    expect(nextNamedCameraId([])).toBe('camera-1')
  })

  it('replace reuses the existing id/name and flags replace', () => {
    const existing: NamedCameraRecord[] = [
      { id: 'camera-a', name: 'Alpha', position: perspState.position, target: perspState.target },
    ]
    const command = planCameraCapture(existing, orthoState, { cameraId: 'camera-a' })
    expect(command).toMatchObject({
      cameraId: 'camera-a',
      name: 'Alpha',
      replace: true,
      projection: 'orthographic',
      orthoHeight: 7,
    })
  })

  it('recall pose mirrors the record lens; legacy lens-less records stay bare', () => {
    const persp: NamedCameraRecord = {
      id: 'camera-a', name: 'A',
      position: { x: 6, y: 4, z: 8 }, target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective', fovDegrees: 60,
    }
    expect(cameraPoseFromRecord(persp)).toEqual({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 60,
    })
    const ortho: NamedCameraRecord = {
      id: 'camera-b', name: 'B',
      position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 },
      projection: 'orthographic', orthoHeight: 7,
    }
    expect(cameraPoseFromRecord(ortho)).toMatchObject({
      projection: 'orthographic', orthoHeight: 7,
    })
    const legacy: NamedCameraRecord = {
      id: 'camera-c', name: 'C',
      position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 },
    }
    expect(cameraPoseFromRecord(legacy)).toEqual({
      position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 },
    })
    // Lens-derived projection when the field itself was omitted (R06 records
    // store supplied fields verbatim).
    expect(cameraPoseFromRecord({ ...ortho, projection: undefined })).toMatchObject({
      projection: 'orthographic', orthoHeight: 7,
    })
    expect(cameraPoseFromRecord({ ...persp, projection: undefined })).toMatchObject({
      projection: 'perspective', fovDegrees: 60,
    })
  })

  it('remove plans a remove-only command', () => {
    expect(planCameraRemove('camera-a')).toEqual({
      type: 'save-camera', cameraId: 'camera-a', remove: true,
    })
  })
})

describe('startup camera (R08)', () => {
  const hero: NamedCameraRecord = {
    id: 'camera-hero', name: 'Hero',
    position: { x: 6, y: 4, z: 8 }, target: { x: 0, y: 0.5, z: 0 },
    projection: 'perspective', fovDegrees: 55,
  }

  it('resolves the default record pose; missing/deleted defaults fall back to null', () => {
    expect(startupCameraPose({
      cameras: [hero],
      presentation: { defaultCameraId: 'camera-hero' },
    })).toEqual(cameraPoseFromRecord(hero))
    // Deleted record / dangling id: legacy startup (null), never throws.
    expect(startupCameraPose({
      cameras: [],
      presentation: { defaultCameraId: 'camera-hero' },
    })).toBeNull()
    expect(startupCameraPose({ cameras: [hero] })).toBeNull()
    expect(startupCameraPose({ cameras: [hero], presentation: {} })).toBeNull()
    expect(startupCameraPose({})).toBeNull()
  })

  it('set/clear startup plans set-presentation commands', () => {
    expect(planSetStartupCamera('camera-hero')).toEqual({
      type: 'set-presentation', defaultCameraId: 'camera-hero',
    })
    expect(planSetStartupCamera(null)).toEqual({
      type: 'set-presentation', defaultCameraId: null,
    })
  })
})

describe('up/roll capture and recall (FL8.4)', () => {
  const rolledUp = { x: Math.sin(Math.PI / 6), y: Math.cos(Math.PI / 6), z: 0 }

  it('capture preserves a supplied rolled up vector; recall preserves it too', () => {
    const command = planCameraCapture(
      [],
      { ...perspState, up: rolledUp },
      { cameraId: 'camera-rolled', name: 'Rolled' },
    )
    expect(command.up).toEqual(rolledUp)
    const record: NamedCameraRecord = {
      id: 'camera-rolled',
      name: 'Rolled',
      position: perspState.position,
      target: perspState.target,
      up: rolledUp,
      projection: 'perspective',
      fovDegrees: 60,
      locked: true,
      shift: { x: 0.25, y: -0.125 },
      near: 0.5,
      far: 80,
    }
    expect(cameraPoseFromRecord(record)).toEqual({
      position: perspState.position,
      target: perspState.target,
      up: rolledUp,
      projection: 'perspective',
      fovDegrees: 60,
    })
    // Up is preserved independently from optional lens fields.
    expect(cameraPoseFromRecord({ ...record, projection: undefined })).toMatchObject({
      up: rolledUp,
      projection: 'perspective',
      fovDegrees: 60,
    })
  })

  it('orthographic recall keeps up and ortho height', () => {
    const record: NamedCameraRecord = {
      id: 'camera-ortho-rolled',
      name: 'Ortho rolled',
      position: orthoState.position,
      target: orthoState.target,
      up: rolledUp,
      projection: 'orthographic',
      orthoHeight: 7,
    }
    expect(cameraPoseFromRecord(record)).toEqual({
      position: orthoState.position,
      target: orthoState.target,
      up: rolledUp,
      projection: 'orthographic',
      orthoHeight: 7,
    })
  })
})

describe('output camera selection (FL8.4)', () => {
  it('reads outputCameraId independently from startup and plans set-presentation', () => {
    expect(outputCameraIdOf({})).toBeNull()
    expect(outputCameraIdOf({
      presentation: { defaultCameraId: 'camera-hero', outputCameraId: 'camera-dock' },
    })).toBe('camera-dock')
    expect(planSetOutputCamera('camera-dock')).toEqual({
      type: 'set-presentation',
      outputCameraId: 'camera-dock',
    })
    expect(planSetOutputCamera(null)).toEqual({
      type: 'set-presentation',
      outputCameraId: null,
    })
  })
})

describe('inspector optics conversion (FL8.4)', () => {
  it('converts vertical FOV to/from reference focal length using 24 mm', () => {
    expect(REFERENCE_SENSOR_HEIGHT_MM).toBe(24)
    expect(focalLengthMmFromVerticalFovDegrees(45)).toBeCloseTo(
      12 / Math.tan(Math.PI / 8),
      12,
    )
    expect(verticalFovDegreesFromFocalLengthMm(50)).toBeCloseTo(
      (2 * Math.atan(12 / 50) * 180) / Math.PI,
      12,
    )
    for (const fov of [10, 24, 35, 50, 75, 120]) {
      expect(
        verticalFovDegreesFromFocalLengthMm(
          focalLengthMmFromVerticalFovDegrees(fov),
        ),
      ).toBeCloseTo(fov, 10)
    }
    expect(() => focalLengthMmFromVerticalFovDegrees(0)).toThrow(RangeError)
    expect(() => focalLengthMmFromVerticalFovDegrees(180)).toThrow(RangeError)
    expect(() => verticalFovDegreesFromFocalLengthMm(0)).toThrow(RangeError)
    expect(referenceFocalLengthMm({
      id: 'camera-o',
      name: 'O',
      position: { x: 0, y: 0, z: 5 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'orthographic',
      orthoHeight: 4,
    })).toBeNull()
    expect(referenceFocalLengthMm({
      id: 'camera-p',
      name: 'P',
      position: { x: 0, y: 0, z: 5 },
      target: { x: 0, y: 0, z: 0 },
    })).toBeCloseTo(focalLengthMmFromVerticalFovDegrees(45), 12)
  })

  it('derives rotation and signed roll from the canonical target/up basis', () => {
    const front = cameraOrientationReadout(
      { x: 0, y: 0, z: 10 },
      { x: 0, y: 0, z: 0 },
    )
    expect(front.rotationDegrees.x).toBeCloseTo(0, 9)
    expect(front.rotationDegrees.y).toBeCloseTo(0, 9)
    expect(front.rotationDegrees.z).toBeCloseTo(0, 9)
    expect(front.rollDegrees).toBeCloseTo(0, 9)

    // Rotate up +30° about forward (-Z): top of frame moves toward screen +X.
    const httpRolled = cameraOrientationReadout(
      { x: 0, y: 0, z: 10 },
      { x: 0, y: 0, z: 0 },
      { x: Math.sin(Math.PI / 6), y: Math.cos(Math.PI / 6), z: 0 },
    )
    expect(httpRolled.rollDegrees).toBeCloseTo(30, 9)
    expect(Math.abs(httpRolled.rotationDegrees.z)).toBeGreaterThan(25)

    const top = cameraOrientationReadout(
      { x: 0, y: 10, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -1 },
    )
    expect(top.rollDegrees).toBeCloseTo(0, 9)
    expect(() =>
      cameraOrientationReadout(
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 1, z: 0 },
      ),
    ).not.toThrow()
    expect(() =>
      cameraOrientationReadout(
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 1 },
      ),
    ).toThrow(RangeError)
  })
})

describe('camera save planning and inspector drafts (FL8.4)', () => {
  const record: NamedCameraRecord = {
    id: 'camera-a',
    name: 'Alpha',
    position: { x: 4, y: 3, z: 8 },
    target: { x: 0, y: 0, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 50,
    locked: true,
    shift: { x: 0.2, y: -0.1 },
    near: 1,
    far: 100,
  }

  it('lock planning preserves fields and emits explicit false to unlock', () => {
    const unlock = planCameraLock(record, false)
    expect(unlock).toMatchObject({
      type: 'save-camera',
      cameraId: 'camera-a',
      replace: true,
      locked: false,
      shift: { x: 0.2, y: -0.1 },
      near: 1,
      far: 100,
    })
    const lock = planCameraLock({ ...record, locked: undefined }, true)
    expect(lock.locked).toBe(true)
    expect(planCameraSave(record, { locked: undefined }).locked).toBe(true)
  })

  it('inspector draft round-trips and builds a replace command', () => {
    const draft = cameraInspectorDraftFromRecord(record)
    expect(draft).toMatchObject({
      name: 'Alpha',
      positionX: '4',
      projection: 'perspective',
      fovDegrees: '50',
      shiftX: '0.2',
      shiftY: '-0.1',
      near: '1',
      far: '100',
    })
    const edited: CameraInspectorDraft = {
      ...draft,
      name: 'Alpha shifted',
      shiftX: '0.35',
      shiftY: '0.15',
      near: '0.25',
      far: '40',
    }
    const result = planCameraInspectorSave(record, edited)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.command).toMatchObject({
      type: 'save-camera',
      cameraId: 'camera-a',
      replace: true,
      name: 'Alpha shifted',
      shift: { x: 0.35, y: 0.15 },
      near: 0.25,
      far: 40,
      up: { x: 0, y: 1, z: 0 },
      locked: true,
    })

    const cleared = planCameraInspectorSave(record, {
      ...draft,
      shiftX: '',
      shiftY: '',
      near: '',
      far: '',
    })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(cleared.command.shift).toBeUndefined()
    expect(cleared.command.near).toBeUndefined()
    expect(cleared.command.far).toBeUndefined()
  })

  it('rejects invalid depth planes, shifts, lenses and blank names', () => {
    const draft = cameraInspectorDraftFromRecord({
      ...record,
      locked: undefined,
      shift: undefined,
      near: undefined,
      far: undefined,
    })
    const invalid = [
      { ...draft, name: '   ' },
      { ...draft, near: '2', far: '2' },
      { ...draft, near: '5', far: '1' },
      { ...draft, near: '1', far: '' },
      { ...draft, near: '-1', far: '10' },
      { ...draft, shiftX: 'nan' },
      { ...draft, fovDegrees: '180' },
      { ...draft, projection: 'orthographic' as const, orthoHeight: '0' },
    ]
    for (const candidate of invalid) {
      expect(planCameraInspectorSave(record, candidate).ok).toBe(false)
    }
  })
})

describe('camera pilot draft planning (FL8.5)', () => {
  const record: NamedCameraRecord = {
    id: 'camera-shot',
    name: 'Dock shot',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    shift: { x: 0.1, y: -0.05 },
    near: 0.5,
    far: 200,
  }
  const draft: ViewportCameraState = {
    position: { x: -3, y: 2.5, z: -7 },
    target: { x: 1, y: 0.25, z: -1.5 },
    up: { x: 0.25, y: Math.sqrt(0.9375), z: 0 },
    aspect: 1280 / 800,
    fovDegrees: 55,
    projection: 'perspective',
  }

  it('updates inspector draft pose/lens from the live rig and keeps authored extras', () => {
    const base = cameraInspectorDraftFromRecord(record)
    const next = cameraInspectorDraftFromPose(draft, base)
    expect(next).toMatchObject({
      name: 'Dock shot',
      positionX: '-3',
      positionY: '2.5',
      positionZ: '-7',
      targetX: '1',
      targetY: '0.25',
      targetZ: '-1.5',
      upX: '0.25',
      projection: 'perspective',
      fovDegrees: '55',
      shiftX: '0.1',
      shiftY: '-0.05',
      near: '0.5',
      far: '200',
    })
    expect(next.upY).toBe(String(Math.sqrt(0.9375)))

    const ortho = cameraInspectorDraftFromPose(
      {
        ...draft,
        projection: 'orthographic',
        orthoHeight: 9,
      },
      base,
    )
    expect(ortho.projection).toBe('orthographic')
    expect(ortho.orthoHeight).toBe('9')
  })

  it('plans one save-camera replace preserving authored fields on a fresh revision', () => {
    const result = planCameraPilotApply({
      record,
      draft,
      baselineRevision: 7,
      currentRevision: 7,
      baselineGeneration: 2,
      currentGeneration: 2,
      sessionIsEditing: false,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.command).toEqual({
      type: 'save-camera',
      cameraId: 'camera-shot',
      replace: true,
      name: 'Dock shot',
      position: { x: -3, y: 2.5, z: -7 },
      target: { x: 1, y: 0.25, z: -1.5 },
      up: { x: 0.25, y: Math.sqrt(0.9375), z: 0 },
      projection: 'perspective',
      fovDegrees: 55,
      shift: { x: 0.1, y: -0.05 },
      near: 0.5,
      far: 200,
    })

    const ortho = planCameraPilotApply({
      record,
      draft: {
        ...draft,
        projection: 'orthographic',
        orthoHeight: 9,
      },
      baselineRevision: 7,
      currentRevision: 7,
      baselineGeneration: 2,
      currentGeneration: 2,
      sessionIsEditing: false,
    })
    expect(ortho.ok).toBe(true)
    if (!ortho.ok) return
    expect(ortho.command).toMatchObject({
      projection: 'orthographic',
      orthoHeight: 9,
    })
    expect(ortho.command.fovDegrees).toBeUndefined()
  })

  it('rejects stale revisions, locked or missing cameras, active tools and invalid poses', () => {
    const base = {
      record,
      draft,
      baselineRevision: 7,
      currentRevision: 7,
      baselineGeneration: 2,
      currentGeneration: 2,
      sessionIsEditing: false,
    }
    expect(
      planCameraPilotApply({ ...base, currentRevision: 8 }),
    ).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(
      planCameraPilotApply({ ...base, currentGeneration: 3 }),
    ).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(
      planCameraPilotApply({
        ...base,
        record: { ...record, locked: true },
      }),
    ).toMatchObject({ ok: false, code: 'camera-locked' })
    expect(
      planCameraPilotApply({ ...base, record: undefined }),
    ).toMatchObject({ ok: false, code: 'camera-missing' })
    expect(
      planCameraPilotApply({ ...base, sessionIsEditing: true }),
    ).toMatchObject({ ok: false, code: 'camera-busy' })
    expect(
      planCameraPilotApply({ ...base, activeToolBlocked: true }),
    ).toMatchObject({ ok: false, code: 'camera-busy' })
    expect(
      planCameraPilotApply({
        ...base,
        draft: { ...draft, target: { ...draft.position } },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-pose' })
    expect(
      planCameraPilotApply({
        ...base,
        draft: { ...draft, fovDegrees: 180 },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-pose' })
    expect(
      planCameraPilotApply({
        ...base,
        draft: {
          ...draft,
          position: { x: Number.NaN, y: 0, z: 0 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-pose' })
    expect(
      planCameraPilotApply({
        ...base,
        draft: {
          ...draft,
          projection: 'orthographic',
          orthoHeight: 0,
        },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-pose' })
  })
})

describe('camera node binding inspector controls (FL8.11)', () => {
  const record: NamedCameraRecord = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 0, y: 0, z: 5 },
    target: { x: 0, y: 0, z: 0 },
    fovDegrees: 55,
    binding: {
      attachment: {
        nodeId: 'part-rider',
        offset: { x: 1, y: 2, z: 3 },
        space: 'local',
      },
      aim: { nodeId: 'part-dock', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
      rollDegrees: 15,
    },
  }

  it('fills binding draft fields from the record and plans preserved saves', () => {
    const draft = cameraInspectorDraftFromRecord(record)
    expect(draft.attachmentNodeId).toBe('part-rider')
    expect(draft.attachmentOffsetX).toBe('1')
    expect(draft.attachmentSpace).toBe('local')
    expect(draft.aimNodeId).toBe('part-dock')
    expect(draft.aimSpace).toBe('world')
    expect(draft.aimRollDegrees).toBe('15')
    expect(planCameraBindingDraft(draft)).toEqual({
      ok: true,
      binding: {
        attachment: {
          nodeId: 'part-rider',
          offset: { x: 1, y: 2, z: 3 },
          space: 'local',
        },
        aim: { nodeId: 'part-dock', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
        rollDegrees: 15,
      },
    })
    const plan = planCameraInspectorSave(record, {
      ...draft,
      name: 'Renamed',
    })
    expect(plan.ok).toBe(true)
    if (plan.ok) {
      expect(plan.command).toMatchObject({
        attachmentNodeId: 'part-rider',
        attachmentOffset: { x: 1, y: 2, z: 3 },
        attachmentSpace: 'local',
        aimNodeId: 'part-dock',
        aimOffset: { x: 0, y: 0, z: 0 },
        aimSpace: 'world',
        aimRollDegrees: 15,
      })
    }
    // Clearing both node ids is an explicit detach, and omitted offsets ask
    // the bind editor to derive a pose-preserving offset.
    expect(
      planCameraBindingDraft({
        ...draft,
        attachmentNodeId: '',
        attachmentOffsetX: '',
        attachmentOffsetY: '',
        attachmentOffsetZ: '',
        aimNodeId: '',
        aimOffsetX: '',
        aimOffsetY: '',
        aimOffsetZ: '',
        aimRollDegrees: '',
      }),
    ).toEqual({ ok: true, binding: null })
    expect(
      planCameraBindingDraft({
        ...draft,
        attachmentNodeId: 'part-rider',
        attachmentOffsetX: '',
        attachmentOffsetY: '',
        attachmentOffsetZ: '',
      }),
    ).toEqual({
      ok: true,
      binding: {
        attachment: { nodeId: 'part-rider', space: 'local' },
        aim: { nodeId: 'part-dock', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
        rollDegrees: 15,
      },
    })
  })

  it('rejects partial offsets, missing nodes and aim roll without aim', () => {
    const draft = cameraInspectorDraftFromRecord(record)
    expect(
      planCameraBindingDraft({ ...draft, attachmentOffsetY: '' }),
    ).toMatchObject({ ok: false })
    expect(
      planCameraBindingDraft({
        ...draft,
        attachmentNodeId: '',
        attachmentOffsetX: '',
        attachmentOffsetY: '',
        attachmentOffsetZ: '',
      }),
    ).toEqual({
      ok: true,
      binding: {
        aim: { nodeId: 'part-dock', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
        rollDegrees: 15,
      },
    })
    expect(
      planCameraBindingDraft({ ...draft, attachmentNodeId: '' }),
    ).toMatchObject({ ok: false })
    expect(
      planCameraBindingDraft({
        ...draft,
        aimNodeId: '',
        aimOffsetX: '',
        aimOffsetY: '',
        aimOffsetZ: '',
        aimRollDegrees: '10',
      }),
    ).toEqual({ ok: false, error: 'Aim roll requires an aim node.' })
  })

  it('plans capture and save replacing a bound record while preserving its binding', () => {
    const capture = planCameraCapture([record], perspState, {
      cameraId: 'camera-hero',
    })
    expect(capture).toMatchObject({
      replace: true,
      attachmentNodeId: 'part-rider',
      aimNodeId: 'part-dock',
      aimRollDegrees: 15,
    })
    const save = planCameraSave(record, {
      position: { x: 1, y: 1, z: 1 },
    })
    expect(save).toMatchObject({
      attachmentNodeId: 'part-rider',
      attachmentOffset: { x: 1, y: 2, z: 3 },
      aimNodeId: 'part-dock',
      aimRollDegrees: 15,
    })
    const cleared = planCameraSave(record, { binding: null })
    expect(cleared).not.toHaveProperty('attachmentNodeId')
    expect(cleared).not.toHaveProperty('aimNodeId')
  })
})
