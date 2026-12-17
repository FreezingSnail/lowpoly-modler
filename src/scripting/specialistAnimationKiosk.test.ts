/**
 * Deterministic native animation-stage evidence for lowpoly-modler-ej2.9.
 *
 * Runs the checked-in kiosk animation fixtures on a disposable native editor
 * project (no live model run): inspects the indicator pivot, authors a looping
 * clip with explicit keys and close-loop, samples both endpoints and an
 * intermediate pose, flags the frame-12 window obstruction by measured visible
 * pixels, and verifies unrelated clips, geometry and paint remain intact.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import type { SpatialInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import blockoutBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-blockout-batch.json'
import geometryBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-geometry-batch.json'
import surfaceBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-surface-batch.json'
import animationBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-animation-batch.json'
import animationHandoff from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-animation-handoff.json'

type FixtureBatch = {
  dslVersion: number
  baseRevision: number
  label?: string
  commands: Array<Record<string, unknown>>
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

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
      out[offset] = 85
      out[offset + 1] = 96
      out[offset + 2] = 112
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function batchAt(fixture: FixtureBatch, baseRevision: number) {
  const batch = clone(fixture) as FixtureBatch
  batch.baseRevision = baseRevision
  batch.commands = batch.commands.map((command) => {
    const copy = clone(command) as Record<string, unknown>
    delete copy.baseRevision
    return copy
  })
  return batch
}

function spatialAt(
  api: LiveEditorApi,
  nodeId: string,
  clipId?: string,
  frame?: number,
): SpatialInspectionResult {
  return api.inspectDetails({
    kind: 'spatial',
    nodeId,
    ...(clipId === undefined ? {} : { clipId }),
    ...(frame === undefined ? {} : { frame }),
  }) as SpatialInspectionResult
}

function paintSnapshot(document: ProjectDocument): string {
  return JSON.stringify({
    materials: document.materials ?? [],
    textures: document.textures,
    faces: document.parts.map((part) => ({
      partId: part.id,
      faces: part.mesh.faces.map((face) => ({
        id: face.id,
        baseColor: face.baseColor,
        textureId: face.textureId,
        materialId: face.materialId,
        slot: face.slot,
        uvs: face.uvs,
      })),
    })),
  })
}

function staticStructureSnapshot(
  document: ProjectDocument,
  excludedPartId: string,
): string {
  return JSON.stringify({
    groups: document.groups,
    parts: document.parts
      .filter((part) => part.id !== excludedPartId)
      .map((part) => ({
        id: part.id,
        parentGroupId: part.parentGroupId,
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
        pivot: part.pivot,
        vertices: part.mesh.vertices,
        faces: part.mesh.faces.map((face) => ({
          id: face.id,
          vertexIds: face.vertexIds,
        })),
      })),
  })
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('animation specialist kiosk looping indicator and sampled review', () => {
  it('loops the indicator, inspects endpoints and intermediate pose, flags frame-12 obstruction and preserves unrelated work', async () => {
    const session = new EditorSession(
      createProject({
        id: 'project-specialist-animation-kiosk',
        name: 'Animation kiosk fixture',
      }),
    )
    const renderer = new FrameRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })

    const blockout = api.execute(batchAt(blockoutBatch as FixtureBatch, 0))
    expect(blockout.ok, JSON.stringify(blockout)).toBe(true)
    if (!blockout.ok) throw new Error('blockout fixture must apply')
    const geometry = api.execute(batchAt(geometryBatch as FixtureBatch, 1))
    expect(geometry.ok, JSON.stringify(geometry)).toBe(true)
    if (!geometry.ok) throw new Error('geometry fixture must apply')
    const surface = api.execute(batchAt(surfaceBatch as FixtureBatch, 2))
    expect(surface.ok, JSON.stringify(surface)).toBe(true)
    if (!surface.ok) throw new Error('surface fixture must apply')
    expect(session.revision).toBe(3)
    expect(validateProjectDocument(session.document)).toEqual([])

    // Geometry-supplied indicator part exists before animation work.
    const indicatorSetup = api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [
        {
          type: 'add-part',
          partId: 'part-indicator',
          parentGroupId: 'group-kiosk',
          primitive: 'box',
          name: 'Indicator',
          position: { x: 0, y: 1.3, z: 0.55 },
        },
        {
          type: 'set-dimensions',
          partId: 'part-indicator',
          dimensions: { x: 0.16, y: 1.5, z: 0.05 },
        },
      ],
    })
    expect(indicatorSetup.ok, JSON.stringify(indicatorSetup)).toBe(true)
    if (!indicatorSetup.ok) throw new Error('indicator setup must apply')
    expect(session.revision).toBe(4)

    // Unrelated pre-existing clip preserved byte-for-byte across animation work.
    const canopy = session.document.parts.find((part) => part.id === 'canopy-trim')!
    const unrelatedClip = {
      dslVersion: 1,
      baseRevision: 4,
      commands: [
        { type: 'create-clip', clipId: 'clip-kiosk-idle', name: 'Kiosk idle', endFrame: 24, loop: true },
        {
          type: 'set-key',
          clipId: 'clip-kiosk-idle',
          nodeId: 'canopy-trim',
          frame: 0,
          position: clone(canopy.position),
          rotation: clone(canopy.rotation),
        },
        {
          type: 'set-key',
          clipId: 'clip-kiosk-idle',
          nodeId: 'canopy-trim',
          frame: 12,
          position: { x: canopy.position.x, y: canopy.position.y + 0.02, z: canopy.position.z },
          rotation: clone(canopy.rotation),
        },
        {
          type: 'set-key',
          clipId: 'clip-kiosk-idle',
          nodeId: 'canopy-trim',
          frame: 24,
          position: clone(canopy.position),
          rotation: clone(canopy.rotation),
        },
      ],
    }
    const unrelated = api.execute(unrelatedClip)
    expect(unrelated.ok, JSON.stringify(unrelated)).toBe(true)
    if (!unrelated.ok) throw new Error('unrelated clip setup must apply')
    expect(session.revision).toBe(5)

    const before = session.committedDocument
    const beforeUnrelatedClip = JSON.stringify(
      before.clips.find((clip) => clip.id === 'clip-kiosk-idle')!,
    )
    const beforeStructure = staticStructureSnapshot(before, 'part-indicator')
    const beforePaint = paintSnapshot(before)
    const beforeWindowBounds = clone(spatialAt(api, 'part-window').bounds!.world)
    const indicatorBefore = spatialAt(api, 'part-indicator')
    expect(indicatorBefore.bounds).not.toBeNull()
    expect(indicatorBefore.bounds!.world.size.y).toBeGreaterThan(1.4)
    expect(before.clips).toHaveLength(1)

    // Animation fixture: inspect pivot -> set-pivot before set-key -> create
    // looping clip -> key start/intermediate -> close-loop end pose.
    const commands = (animationBatch as FixtureBatch).commands
    const kinds = commands.map((command) => command.type as string)
    expect(kinds).toEqual(['set-pivot', 'create-clip', 'set-key', 'set-key', 'close-loop'])
    const animated = api.execute(batchAt(animationBatch as FixtureBatch, 5))
    expect(animated.ok, JSON.stringify(animated)).toBe(true)
    if (!animated.ok) throw new Error('animation fixture must apply')
    expect(session.revision).toBe(6)
    expect(validateProjectDocument(session.document)).toEqual([])

    const document = session.document
    const indicatorClip = document.clips.find((clip) => clip.id === 'clip-indicator')!
    expect(indicatorClip.loop).toBe(true)
    expect(indicatorClip.endFrame).toBe(24)
    const track = indicatorClip.tracks.find((candidate) => candidate.nodeId === 'part-indicator')!
    expect(track.keys.map((key) => key.frame)).toEqual([0, 12, 24])
    expect(track.keys[0].position).toEqual({ x: 0, y: 2.05, z: 0.55 })
    expect(track.keys[0].rotation).toEqual({ x: 0, y: 0, z: 1, w: 0 })
    expect(track.keys[1].rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(track.keys[2].position).toEqual(track.keys[0].position)
    expect(track.keys[2].rotation).toEqual(track.keys[0].rotation)
    expect(document.parts.find((part) => part.id === 'part-indicator')!.pivot).toEqual({
      x: 0,
      y: 0.75,
      z: 0,
    })

    // Unrelated clip, static geometry and paint stay intact.
    expect(JSON.stringify(document.clips.find((clip) => clip.id === 'clip-kiosk-idle'))).toBe(
      beforeUnrelatedClip,
    )
    expect(staticStructureSnapshot(document, 'part-indicator')).toBe(beforeStructure)
    expect(paintSnapshot(document)).toBe(beforePaint)
    expect(spatialAt(api, 'part-window').bounds!.world).toEqual(beforeWindowBounds)

    // Inspect sampled poses: endpoints close the loop, frame 12 sweeps across
    // the window while the endpoints stay clear above it.
    const start = spatialAt(api, 'part-indicator', 'clip-indicator', 0)
    const mid = spatialAt(api, 'part-indicator', 'clip-indicator', 12)
    const end = spatialAt(api, 'part-indicator', 'clip-indicator', 24)
    expect(start.clipId).toBe('clip-indicator')
    expect(start.frame).toBe(0)
    expect(mid.frame).toBe(12)
    expect(end.frame).toBe(24)
    expect(start.worldPivot).toEqual(end.worldPivot)
    expect(start.worldTrs!.rotation).toEqual(end.worldTrs!.rotation)
    expect(start.bounds!.world).toEqual(end.bounds!.world)
    expect(mid.bounds!.world).not.toEqual(start.bounds!.world)
    expect(mid.worldTrs!.rotation).not.toEqual(start.worldTrs!.rotation)
    expect(mid.bounds!.world.min.y).toBeLessThan(start.bounds!.world.min.y)
    expect(mid.bounds!.world.min.y).toBeLessThan(beforeWindowBounds.max.y)
    expect(mid.bounds!.world.max.y).toBeGreaterThan(beforeWindowBounds.min.y)
    expect(mid.bounds!.world.min.z).toBeGreaterThan(beforeWindowBounds.max.z)

    // Fixed approved front view at sampled frames: frame 12 obstruction is
    // measured as a visible-pixel drop; frame 24 matches frame 0.
    const renderFrame = (frame: number) =>
      api.renderScene({
        baseRevision: 6,
        width: 128,
        height: 128,
        view: 'front',
        clipId: 'clip-indicator',
        frame,
        visiblePixelTargets: ['part-window'],
      })
    const atStart = await renderFrame(0)
    const atMid = await renderFrame(12)
    const atEnd = await renderFrame(24)
    for (const rendered of [atStart, atMid, atEnd]) {
      expect(rendered.ok, JSON.stringify(rendered)).toBe(true)
      if (!rendered.ok) throw new Error(rendered.message)
      expect(rendered.revision).toBe(6)
    }
    if (!atStart.ok || !atMid.ok || !atEnd.ok) throw new Error('sampled renders must succeed')
    const startVisibility = atStart.visiblePixels!.visibility['part-window']
    const midVisibility = atMid.visiblePixels!.visibility['part-window']
    const endVisibility = atEnd.visiblePixels!.visibility['part-window']
    expect(startVisibility.visiblePixels).toBeGreaterThan(0)
    expect(startVisibility.visibilityRatio).toBeCloseTo(1, 9)
    expect(midVisibility.visiblePixels).toBeLessThan(midVisibility.silhouettePixels)
    expect(midVisibility.visibilityRatio!).toBeLessThan(startVisibility.visibilityRatio!)
    expect(endVisibility.visiblePixels).toBe(startVisibility.visiblePixels)
    expect(endVisibility.visibilityRatio).toBeCloseTo(startVisibility.visibilityRatio!, 9)

    // Checked-in handoff fixture flags the sampled-frame obstruction and
    // requests structural clearance through geometry.
    const findings = (animationHandoff as {
      outstandingFindings: Array<{ code: string; severity: string; summary: string }>
    }).outstandingFindings
    const sampledFinding = findings.find((finding) => finding.code === 'sampled-pose')!
    expect(sampledFinding.severity).toBe('warning')
    expect(sampledFinding.summary).toContain('frame 12')
    expect(sampledFinding.summary).toContain('obstruction')
    const geometryRequest = findings.find((finding) => finding.code === 'geometry-handoff')!
    expect(geometryRequest.severity).toBe('warning')
    expect(geometryRequest.summary).toContain('geometry')
    expect((animationHandoff as { nextRole: string }).nextRole).toBe('geometry')

    // The animation batch is one undo step and preserves prior work.
    expect(session.undo()).toBe(true)
    expect(session.document.clips.some((clip) => clip.id === 'clip-indicator')).toBe(false)
    expect(JSON.stringify(session.document.clips.find((clip) => clip.id === 'clip-kiosk-idle'))).toBe(
      beforeUnrelatedClip,
    )
    expect(staticStructureSnapshot(session.document, 'part-indicator')).toBe(beforeStructure)
    expect(paintSnapshot(session.document)).toBe(beforePaint)
  })
})
