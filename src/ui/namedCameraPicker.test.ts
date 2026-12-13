import { describe, expect, it } from 'vitest'
import type { NamedCameraRecord } from '../editor/document'
import type { ViewportCameraState } from '../viewport/cameraControls'
import {
  cameraPoseFromRecord,
  nextNamedCameraId,
  planCameraCapture,
  planCameraRemove,
  planSetStartupCamera,
  startupCameraPose,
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
