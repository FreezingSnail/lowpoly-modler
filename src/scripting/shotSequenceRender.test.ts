import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { planGifExport } from '../export/gifPlan'
import {
  computeShotPlan,
  parseSceneRenderRequest,
  renderScenePng,
  SceneRenderError,
} from './sceneRender'

afterEach(() => {
  vi.unstubAllGlobals()
})

function camera(
  id: string,
  position: { x: number; y: number; z: number },
  fovDegrees: number,
): NamedCameraRecord {
  return {
    id,
    name: id,
    position,
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees,
  }
}

function sequenceProject(options: { readonly cuts?: AnimationClip['cameraCuts'] } = {}): {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
} {
  const clip: AnimationClip = {
    id: 'clip-sequence',
    name: 'Sequence',
    endFrame: 192,
    loop: true,
    tracks: [],
    cameraCuts: options.cuts ?? [
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 48, cameraId: 'camera-escort' },
      { frame: 144, cameraId: 'camera-dock' },
    ],
  }
  const document = createProject({
    id: 'project-sequence',
    name: 'Sequence render',
    parts: [
      createPart({
        id: 'part-box',
        name: 'Box',
        transform: createIdentityTransform(),
        mesh: createBoxMesh({ idPrefix: 'box' }),
      }),
    ],
    cameras: [
      camera('camera-wide', { x: -3, y: 2, z: 10 }, 40),
      camera('camera-escort', { x: 3, y: 1.5, z: 8 }, 50),
      camera('camera-dock', { x: 0, y: 0.25, z: -6 }, 60),
    ],
    clips: [clip],
  })
  return { document, clip }
}

describe('render_scene sequence shot source (FL8.19)', () => {
  it('parses single sequence requests and rejects conflicting selectors', () => {
    const parsed = parseSceneRenderRequest({
      baseRevision: 7,
      clipId: 'clip-sequence',
      frame: 48,
      source: { kind: 'sequence' },
      width: 64,
      height: 64,
    })
    expect(parsed.source).toEqual({ kind: 'sequence' })
    expect(parsed.clipId).toBe('clip-sequence')
    expect(parsed.frame).toBe(48)
    const framesSheet = parseSceneRenderRequest({
      baseRevision: 7,
      clipId: 'clip-sequence',
      source: { kind: 'sequence' },
      frames: [0, 48, 144],
      width: 64,
      height: 64,
    })
    expect(framesSheet.source).toEqual({ kind: 'sequence' })
    expect(framesSheet.frames).toEqual([0, 48, 144])

    const invalid: Array<Record<string, unknown>> = [
      { source: { kind: 'sequence' } },
      { source: { kind: 'sequence' }, clipId: 'clip-sequence' },
      { source: { kind: 'sequence' }, clipId: 'clip-sequence', frame: 0, cameraId: 'camera-wide' },
      { source: { kind: 'sequence' }, clipId: 'clip-sequence', frame: 0, animated: true },
      { source: { kind: 'camera', cameraId: 'camera-wide' }, clipId: 'clip-sequence', frame: 0 },
      { source: { kind: 'sequence', extra: 1 }, clipId: 'clip-sequence', frame: 0 },
      { source: { kind: 'sequence' }, clipId: 'clip-sequence', frame: 0, views: [{ view: 'front' }] },
    ]
    for (const fields of invalid) {
      expect(() =>
        parseSceneRenderRequest({ baseRevision: 7, ...fields }),
      ).toThrow(SceneRenderError)
    }
  })

  it('plans sequence cells with per-cut cameras and ignores clip cuts for explicit camera cells', () => {
    const { document, clip } = sequenceProject()
    const request = parseSceneRenderRequest({
      baseRevision: 1,
      clipId: clip.id,
      width: 64,
      height: 64,
      columns: 3,
      views: [
        { source: { kind: 'sequence' }, frame: 0 },
        { source: { kind: 'sequence' }, frame: 48 },
        { source: { kind: 'sequence' }, frame: 144 },
      ],
    })
    const plan = computeShotPlan(document, request)
    expect(plan.clipId).toBe(clip.id)
    expect(plan.cells.map((cell) => cell.source)).toEqual([
      { kind: 'sequence', cameraId: 'camera-wide', animated: false },
      { kind: 'sequence', cameraId: 'camera-escort', animated: false },
      { kind: 'sequence', cameraId: 'camera-dock', animated: false },
    ])
    expect(plan.cells.map((cell) => cell.cameraId)).toEqual([
      'camera-wide',
      'camera-escort',
      'camera-dock',
    ])
    expect(plan.sourceFrames).toEqual([0, 48, 144])
    // Exact cut frame 48 selects the new camera rather than frame 47's camera.
    const beforeCut = computeShotPlan(document, parseSceneRenderRequest({
      baseRevision: 1,
      clipId: clip.id,
      width: 64,
      height: 64,
      columns: 2,
      views: [
        { source: { kind: 'sequence' }, frame: 47 },
        { source: { kind: 'sequence' }, frame: 48 },
      ],
    }))
    expect(beforeCut.cells.map((cell) => cell.cameraId)).toEqual([
      'camera-wide',
      'camera-escort',
    ])
    expect(beforeCut.cells[0].viewMatrix).not.toEqual(beforeCut.cells[1].viewMatrix)

    // Explicit saved-camera cells ignore the clip cut selection.
    const override = computeShotPlan(document, parseSceneRenderRequest({
      baseRevision: 1,
      clipId: clip.id,
      width: 64,
      height: 64,
      views: [{ cameraId: 'camera-wide', frame: 144 }],
    }))
    expect(override.cells[0].source).toEqual({
      kind: 'camera',
      cameraId: 'camera-wide',
      animated: false,
    })
    expect(override.cells[0].cameraId).toBe('camera-wide')
    expect(override.cells[0].viewMatrix).toEqual(plan.cells[0].viewMatrix)
  })

  it('rejects missing cuts, unknown cameras and out-of-range frames before renderer allocation', async () => {
    const noCuts = sequenceProject({ cuts: [] })
    const request = parseSceneRenderRequest({
      baseRevision: 1,
      clipId: noCuts.clip.id,
      frame: 0,
      source: { kind: 'sequence' },
      width: 64,
      height: 64,
    })
    expect(() => computeShotPlan(noCuts.document, parseSceneRenderRequest({
      baseRevision: 1,
      clipId: noCuts.clip.id,
      width: 64,
      height: 64,
      views: [{ source: { kind: 'sequence' }, frame: 0 }],
    }))).toThrow(/requires camera cuts/)

    const unknown = sequenceProject({
      cuts: [{ frame: 0, cameraId: 'missing-camera' }],
    })
    expect(() => computeShotPlan(unknown.document, parseSceneRenderRequest({
      baseRevision: 1,
      clipId: unknown.clip.id,
      width: 64,
      height: 64,
      views: [{ source: { kind: 'sequence' }, frame: 0 }],
    }))).toThrow(/unknown camera/)

    let factoryCalls = 0
    await expect(renderScenePng(noCuts.document, 1, request, {
      rendererFactory: () => {
        factoryCalls += 1
        throw new Error('renderer should not be allocated')
      },
    })).rejects.toThrow(/no camera cuts|camera cuts/)
    expect(factoryCalls).toBe(0)

    const outOfRange = parseSceneRenderRequest({
      baseRevision: 1,
      clipId: noCuts.clip.id,
      frame: 999,
      source: { kind: 'sequence' },
      width: 64,
      height: 64,
    })
    await expect(renderScenePng(noCuts.document, 1, outOfRange, {
      rendererFactory: () => {
        factoryCalls += 1
        throw new Error('renderer should not be allocated')
      },
    })).rejects.toThrow(/0 to 192/)
    expect(factoryCalls).toBe(0)
  })

  it('keeps the shared GIF clock plan running with sequence sources', () => {
    const { document, clip } = sequenceProject()
    const plan = planGifExport(document, clip.id, {
      width: 64,
      height: 64,
      source: { kind: 'sequence' },
    })
    expect(plan.clipId).toBe(clip.id)
    expect(plan.frameCount).toBeGreaterThan(0)
  })
})
