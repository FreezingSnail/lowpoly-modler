/**
 * Native visibility checks for compact `review_model` (lowpoly-modler-2uz.1).
 * Runs the real native ID visibility pass over a disposable editor project at
 * a fixed saved camera and clip frame: an occluding cover hides the windshield
 * until a revision-pinned edit moves it, then the same pose measures it
 * restored. Also covers zero silhouette, zero visible, alpha and subpixel
 * caveats and target validation through the live editor API.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimationClip } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { parseSceneRenderRequest, renderScenePng } from './sceneRender'

class FrameRenderer {
  outputColorSpace = ''
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {}
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = 40
      out[offset + 1] = 80
      out[offset + 2] = 120
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function stubCanvas(): void {
  vi.stubGlobal('document', { createElement: () => ({}) })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function boxPart(
  id: string,
  position: Vec3,
  scale: Vec3,
  materialId?: string,
): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const faces = materialId === undefined
    ? mesh.faces
    : mesh.faces.map((face) => ({ ...face, materialId }))
  return createPart({
    id,
    name: id,
    mesh: { ...mesh, faces },
    transform: {
      ...createIdentityTransform(),
      position,
      scale,
    },
  })
}

function kioskDocument(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'idle',
    name: 'Idle',
    endFrame: 5,
    loop: false,
    tracks: [{
      nodeId: 'indicator',
      keys: [
        {
          frame: 0,
          position: { x: 1.5, y: -1.2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          frame: 5,
          position: { x: 1.4, y: -1.2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    }],
  }
  const glassMaterial: MaterialRecord = {
    id: 'mat-glass',
    name: 'Glass',
    color: [30, 80, 120, 255],
    alphaMode: 'BLEND',
  }
  return createProject({
    id: 'project-review-visibility',
    name: 'Review visibility kiosk',
    cameras: [{
      id: 'front-camera',
      name: 'Front',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'orthographic',
      orthoHeight: 4,
    }],
    materials: [glassMaterial],
    clips: [clip],
    parts: [
      boxPart('windshield', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 0.1 }),
      boxPart('cover', { x: 0, y: 0, z: 2 }, { x: 1.5, y: 1.5, z: 0.1 }),
      boxPart('indicator', { x: 1.5, y: -1.2, z: 0 }, { x: 0.2, y: 0.2, z: 0.1 }),
      boxPart('offscreen', { x: 6, y: 0, z: 0 }, { x: 0.5, y: 0.5, z: 0.1 }),
      boxPart(
        'glass',
        { x: -1.5, y: 0, z: 0 },
        { x: 0.4, y: 0.4, z: 0.1 },
        'mat-glass',
      ),
      boxPart(
        'tiny',
        { x: 1.46875, y: 0.03125, z: 0 },
        { x: 0.05, y: 0.05, z: 0.05 },
      ),
    ],
  })
}

function renderOptions() {
  return {
    rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
  }
}

describe('native visibility pass for review checks', () => {
  it('shows a windshield hidden then restored by moving the occluder at a fixed camera and frame', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const request = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      clipId: 'idle',
      frame: 0,
      visiblePixelTargets: ['windshield'],
    }

    const hidden = await api.renderScene(request)
    expect(hidden.ok).toBe(true)
    if (!hidden.ok) throw new Error(hidden.message)
    expect(hidden.cameraId).toBe('front-camera')
    expect(hidden.visiblePixels).toBeDefined()
    expect(hidden.visiblePixels!.sampleWidth).toBe(64)
    expect(hidden.visiblePixels!.sampleHeight).toBe(64)
    expect(hidden.visiblePixels!.visibility.windshield).toEqual({
      visiblePixels: 0,
      silhouettePixels: 256,
      visibilityRatio: 0,
      approximate: false,
    })
    expect(session.revision).toBe(0)

    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Move the cover clear of the windshield',
      commands: [{
        type: 'transform-part',
        partId: 'cover',
        position: { x: 3, y: 0, z: 0 },
      }],
    })
    expect(moved.ok, JSON.stringify(moved)).toBe(true)
    if (!moved.ok) throw new Error('unexpected rejection')
    expect(moved.revision).toBe(1)
    expect(session.revision).toBe(1)

    const restored = await api.renderScene({
      ...request,
      baseRevision: 1,
    })
    expect(restored.ok).toBe(true)
    if (!restored.ok) throw new Error(restored.message)
    expect(restored.cameraId).toBe('front-camera')
    expect(restored.visiblePixels!.visibility.windshield).toEqual({
      visiblePixels: 256,
      silhouettePixels: 256,
      visibilityRatio: 1,
      approximate: false,
    })
    expect(restored.fixedCamera).toBeDefined()
    expect(restored.fixedCamera!.position).toEqual(hidden.fixedCamera!.position)
    expect(restored.fixedCamera!.target).toEqual(hidden.fixedCamera!.target)
    expect(restored.fixedCamera!.up).toEqual(hidden.fixedCamera!.up)
    expect(restored.fixedCamera!.orthoHeight).toBe(hidden.fixedCamera!.orthoHeight)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
  })

  it('distinguishes zero silhouette, zero visible, alpha approximation and subpixel samples', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const result = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      clipId: 'idle',
      frame: 0,
      visiblePixelTargets: ['windshield', 'offscreen', 'glass', 'tiny'],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const visibility = result.visiblePixels!.visibility
    expect(visibility.windshield.visiblePixels).toBe(0)
    expect(visibility.windshield.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.windshield.visibilityRatio).toBe(0)
    expect(visibility.windshield.approximate).toBe(false)

    expect(visibility.offscreen).toEqual({
      visiblePixels: 0,
      silhouettePixels: 0,
      visibilityRatio: null,
      approximate: false,
    })

    expect(visibility.glass.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.glass.visiblePixels).toBeGreaterThan(0)
    expect(visibility.glass.approximate).toBe(true)
    expect(result.visiblePixels!.caveats).toContain('alpha-approximated')

    expect(visibility.tiny.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.tiny.silhouettePixels).toBeLessThan(4)
    expect(visibility.tiny.visiblePixels).toBeGreaterThan(0)
    expect(visibility.tiny.approximate).toBe(true)
    expect(result.visiblePixels!.caveats).toContain('subpixel-target')

    // The visibility pass is read-only: no revision or history movement.
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('validates ambiguous and unknown targets, saved cameras and clip poses natively', async () => {
    stubCanvas()
    const duplicate = createProject({
      id: 'project-ambiguous-target',
      name: 'Ambiguous target',
      groups: [createGroup({ id: 'dup', name: 'Dup group' })],
      parts: [
        boxPart('dup', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
        boxPart('ok', { x: 2, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
      ],
      cameras: [{
        id: 'front-camera',
        name: 'Front',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
      }],
    })
    const base = { baseRevision: 0, width: 64, height: 64 }
    const render = (extra: Record<string, unknown>) => renderScenePng(
      duplicate,
      0,
      parseSceneRenderRequest({ ...base, ...extra }),
      renderOptions(),
    )
    await expect(
      render({ cameraId: 'front-camera', visiblePixelTargets: ['dup'] }),
    ).rejects.toMatchObject({ code: 'unknown-node' })
    await expect(
      render({ cameraId: 'front-camera', visiblePixelTargets: ['missing'] }),
    ).rejects.toMatchObject({ code: 'unknown-part' })
    await expect(
      render({ cameraId: 'missing-camera', visiblePixelTargets: ['ok'] }),
    ).rejects.toMatchObject({ code: 'unknown-camera' })
  })

  it('rejects unknown clips and out-of-range clip frames before visibility sampling', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const base = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      visiblePixelTargets: ['windshield'],
    }
    await expect(
      api.renderScene({ ...base, clipId: 'missing', frame: 0 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.renderScene({ ...base, clipId: 'idle', frame: 6 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(session.revision).toBe(0)
  })
})
