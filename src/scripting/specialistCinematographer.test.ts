/**
 * Deterministic native Cinematographer role fixture for lowpoly-modler-fl8.18.
 *
 * Opts into the optional camera-only role on a disposable native editor
 * session (no live model run): applies the checked-in camera-move fixture to
 * an existing clip, previews the shot plan, verifies the saved camera keys and
 * confirms model geometry, paint and model-track keys remain byte-identical.
 * Denied mixed model-key edits and file/save grants are enforced by the real
 * helper role tests and the ACP/session fixtures beside this file.
 */
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { resolveShotCameraPose } from '../export/shotResolution'
import cameraBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-cinematographer-camera-batch.json'
import previewFixture from '../../src-tauri/crates/modler-mcp/fixtures/specialist-cinematographer-preview.json'

type FixtureBatch = {
  dslVersion: number
  baseRevision: number
  label?: string
  commands: Array<Record<string, unknown>>
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const IDENTITY_Q = { x: 0, y: 0, z: 0, w: 1 }

function baseDocument(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'clip-escort',
    name: 'Escort',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-window',
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 1, z: 0 },
            rotation: IDENTITY_Q,
          },
          {
            frame: 24,
            position: { x: 1, y: 1, z: 0 },
            rotation: IDENTITY_Q,
          },
        ],
      },
    ],
  }
  return createProject({
    id: 'project-specialist-cinematographer',
    name: 'Cinematographer fixture',
    groups: [createGroup({ id: 'group-kiosk', name: 'Kiosk' })],
    clips: [clip],
    cameras: [
      {
        id: 'escort-cam',
        name: 'Escort',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
    ],
    parts: [
      createPart({
        id: 'part-window',
        name: 'Window',
        mesh: createBoxMesh({ idPrefix: 'part-window' }),
        parentGroupId: 'group-kiosk',
        transform: {
          ...createIdentityTransform(),
          position: { x: 0, y: 1, z: 0 },
          scale: { x: 1, y: 1, z: 0.2 },
        },
      }),
    ],
  })
}

describe('cinematographer specialist native fixture', () => {
  it('authors an escort camera move, previews the shot plan and preserves model data', () => {
    const session = new EditorSession(baseDocument())
    const api = createLiveEditorApi({ session })
    const before = session.document
    const beforeModel = JSON.stringify({
      groups: before.groups,
      parts: before.parts,
      materials: before.materials,
      textures: before.textures,
    })
    const beforeModelTracks = JSON.stringify(before.clips[0].tracks)

    const batch = clone(cameraBatch) as FixtureBatch
    batch.baseRevision = session.revision
    batch.commands = batch.commands.map((command) => {
      const copy = clone(command) as Record<string, unknown>
      delete copy.baseRevision
      return copy
    })
    const applied = api.execute(batch)
    expect(applied.ok, JSON.stringify(applied)).toBe(true)
    if (!applied.ok) throw new Error('camera fixture must apply')
    expect(applied.revision).toBe(1)
    expect(validateProjectDocument(session.document)).toEqual([])

    const clip = session.document.clips.find((candidate) => candidate.id === 'clip-escort')!
    expect(clip.cameraTracks).toHaveLength(1)
    expect(clip.cameraTracks![0].cameraId).toBe('escort-cam')
    expect(clip.cameraTracks![0].keys.map((key) => key.frame)).toEqual([0, 12, 24])
    expect(JSON.stringify(clip.tracks)).toBe(beforeModelTracks)
    expect(
      JSON.stringify({
        groups: session.document.groups,
        parts: session.document.parts,
        materials: session.document.materials,
        textures: session.document.textures,
      }),
    ).toBe(beforeModel)

    const sampled = api.inspectDetails({
      kind: 'camera-keys',
      cameraId: 'escort-cam',
      clipId: 'clip-escort',
      frame: 12,
    }) as unknown as {
      kind: string
      revision: number
      cameraId: string
      clipId: string
      coordinateSpace: string
      keySelection: { frames: number[] }
      sampled: {
        eye: { x: number; y: number; z: number }
        fovDegrees: number
        coordinateSpace: string
      }
    }
    expect(sampled.kind).toBe('camera-keys')
    expect(sampled.revision).toBe(1)
    expect(sampled.cameraId).toBe('escort-cam')
    expect(sampled.clipId).toBe('clip-escort')
    expect(sampled.coordinateSpace).toBe('world')
    expect(sampled.keySelection.frames).toEqual([0, 12, 24])
    expect(sampled.sampled.coordinateSpace).toBe('world')
    expect(sampled.sampled.eye).toEqual({ x: 2, y: 2.4, z: 9 })
    expect(sampled.sampled.fovDegrees).toBe(50)

    const plan = api.inspectDetails({
      kind: 'shot-plan',
      clipId: 'clip-escort',
      views: [
        { cameraId: 'escort-cam', frame: 0 },
        { cameraId: 'escort-cam', frame: 12, animated: true },
      ],
      width: 96,
      height: 96,
      columns: 2,
      fps: 12,
      repeat: true,
    }) as unknown as {
      kind: string
      revision: number
      clipId: string
      cells: Array<{
        cameraId: string
        clipId: string
        frame: number
        animated: boolean
        viewMatrix: number[]
        projectionMatrix: number[]
      }>
      sourceFrames: number[]
      coverage: { matchedCellCount: number }
    }
    expect(plan.kind).toBe('shot-plan')
    expect(plan.revision).toBe(1)
    expect(plan.clipId).toBe('clip-escort')
    expect(plan.sourceFrames).toEqual([0, 12])
    expect(plan.coverage.matchedCellCount).toBe(2)
    expect(plan.cells.map((cell) => cell.cameraId)).toEqual([
      'escort-cam',
      'escort-cam',
    ])
    expect(plan.cells.map((cell) => cell.frame)).toEqual([0, 12])
    expect(plan.cells[0].animated).toBe(false)
    expect(plan.cells[1].animated).toBe(true)
    expect(plan.cells[0].viewMatrix).not.toEqual(plan.cells[1].viewMatrix)
    expect(plan.cells[0].viewMatrix).toHaveLength(16)
    expect(plan.cells[1].projectionMatrix).toHaveLength(16)

    // Model geometry, paint and model tracks stayed intact, and the camera
    // batch is one undo step.
    expect(
      JSON.stringify({
        groups: session.document.groups,
        parts: session.document.parts,
        materials: session.document.materials,
        textures: session.document.textures,
      }),
    ).toBe(beforeModel)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].cameraTracks ?? []).toEqual([])
    expect(JSON.stringify(session.document.clips[0].tracks)).toBe(beforeModelTracks)
  })

  it('preview fixture carries real resolver matrices that differ across camera frames', () => {
    type PreviewCell = {
      cameraId: string
      width: number
      height: number
      fixedCamera: {
        projection: 'perspective' | 'orthographic'
        position: { x: number; y: number; z: number }
        target: { x: number; y: number; z: number }
        up: { x: number; y: number; z: number }
        near: number
        far: number
        fovDegrees: number | null
        orthoHeight: number | null
        shift: { x: number; y: number }
      }
      viewMatrix: number[]
      projectionMatrix: number[]
    }
    const fixture = previewFixture as unknown as { cells: PreviewCell[] }
    expect(fixture.cells).toHaveLength(2)
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    for (const cell of fixture.cells) {
      const fixed = cell.fixedCamera
      const resolved = resolveShotCameraPose(
        {
          position: fixed.position,
          target: fixed.target,
          up: fixed.up,
          projection: fixed.projection,
          ...(fixed.fovDegrees === null ? {} : { fovDegrees: fixed.fovDegrees }),
          ...(fixed.orthoHeight === null ? {} : { orthoHeight: fixed.orthoHeight }),
          near: fixed.near,
          far: fixed.far,
          shift: fixed.shift,
        },
        { width: cell.width, height: cell.height },
      )
      expect(cell.viewMatrix).toHaveLength(16)
      expect(cell.projectionMatrix).toHaveLength(16)
      expect(cell.viewMatrix).not.toEqual(identity)
      expect(cell.projectionMatrix).not.toEqual(identity)
      expect(cell.viewMatrix).toEqual(resolved.viewMatrix)
      expect(cell.projectionMatrix).toEqual(resolved.projectionMatrix)
    }
    expect(fixture.cells[0].viewMatrix).not.toEqual(fixture.cells[1].viewMatrix)
    expect(fixture.cells[0].projectionMatrix).not.toEqual(
      fixture.cells[1].projectionMatrix,
    )
  })
})
