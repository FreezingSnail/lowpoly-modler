/**
 * Deterministic native Sequence-director planning fixture for
 * lowpoly-modler-5pss.4.2 (A2).
 *
 * The sequence-director role is planning and review only on trusted hosts:
 * it inspects summary, targets, clocks and locks, records beats and linked
 * cues, and hands scoped writes to the owning specialists (geometry/surface
 * assets, animation movement, cinematographer cameras, reviewer evidence).
 * Raw edit batches, export and file tools are denied by the Rust MCP helper
 * and ACP host (see the Rust tests in
 * `src-tauri/crates/modler-mcp/src/specialist.rs` and
 * `src-tauri/src/acp/specialist.rs`); this fixture proves the TypeScript
 * native-editor side of that boundary: role-filtered planning inspections
 * are revision-bound and read-only, and a stale-revision write lease is
 * rejected without touching the document.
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
import sequenceDirectorConfig from '../../src-tauri/crates/modler-mcp/fixtures/specialist-config-role-sequence-director.json'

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
    id: 'project-specialist-sequence-director',
    name: 'Sequence director fixture',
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

describe('sequence-director specialist trusted fixture', () => {
  it('discovers the opt-in planning-only role from trusted host configuration', () => {
    const config = sequenceDirectorConfig as unknown as {
      version: number
      role: string
      brief: {
        version: number
        stage: string
        objective: string
        baseline: { projectName: string; generation: string; revision: number }
        viewReferences: Array<{ id: string; clipId?: string; frame?: number }>
      }
    }
    expect(config.version).toBe(1)
    expect(config.role).toBe('sequence-director')
    expect(config.brief.stage).toBe('sequence-director')
    expect(config.brief.objective).toContain('planning only')
    expect(config.brief.baseline.revision).toBe(10)
    expect(config.brief.viewReferences.map((view) => view.id)).toEqual([
      'escort-start',
      'escort-end',
    ])
    // Each approved view pins a clip frame so timing can be sampled per beat.
    expect(config.brief.viewReferences.map((view) => view.frame)).toEqual([0, 24])
  })

  it('plans read-only against a revision-bound summary and shot plan without writes', () => {
    const session = new EditorSession(baseDocument())
    const api = createLiveEditorApi({ session })
    const before = JSON.stringify(session.document)

    const summary = api.inspectDetails({ kind: 'summary' }) as unknown as {
      kind: string
      revision: number
    }
    expect(summary.kind).toBe('summary')
    expect(summary.revision).toBe(session.revision)

    const plan = api.inspectDetails({
      kind: 'shot-plan',
      clipId: 'clip-escort',
      views: [
        { cameraId: 'escort-cam', frame: 0 },
        { cameraId: 'escort-cam', frame: 12 },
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
      sourceFrames: number[]
      coverage: { matchedCellCount: number }
    }
    expect(plan.kind).toBe('shot-plan')
    expect(plan.revision).toBe(session.revision)
    expect(plan.clipId).toBe('clip-escort')
    expect(plan.sourceFrames).toEqual([0, 12])
    expect(plan.coverage.matchedCellCount).toBe(2)
    // Planning/inspection leaves the document byte-identical.
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('rejects a stale-revision lease instead of replaying the write', () => {
    const session = new EditorSession(baseDocument())
    const api = createLiveEditorApi({ session })
    const before = JSON.stringify(session.document)

    const result = api.execute({
      dslVersion: 1,
      // A lease pinned before the inspected revision must fail closed.
      baseRevision: session.revision + 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-escort',
          nodeId: 'part-window',
          frame: 12,
          position: { x: 0.5, y: 1, z: 0 },
          rotation: IDENTITY_Q,
        },
      ],
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(session.document)).toBe(before)
    // No undo step was recorded for the rejected stale write.
    expect(session.undo()).toBe(false)
  })
})
