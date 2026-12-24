import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { clipPropertyOverlay } from '../editor/animationPose'
import { validateProjectDocument } from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

function propertyDoc(): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const part = createPrimitivePart({
    id: 'part-eye',
    name: 'Eye',
    kind: 'box',
    parentGroupId: root.id,
  })
  part.mesh.faces[0] = { ...part.mesh.faces[0], materialId: 'mat-eye' }
  return createProject({
    groups: [root],
    parts: [part],
    materials: [
      { id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255], emissiveStrength: 0 },
      { id: 'mat-opaque', name: 'Opaque', color: [10, 20, 30, 255], alphaMode: 'OPAQUE' },
    ],
    clips: [
      { id: 'clip-wake', name: 'Wake', endFrame: 24, loop: false, tracks: [] },
    ],
  })
}

function setup(document: ProjectDocument = propertyDoc()): {
  session: EditorSession
  api: LiveEditorApi
} {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const setStrength = (frame: number, value: number) => ({
  type: 'set-property-key',
  clipId: 'clip-wake',
  targetKind: 'material',
  targetId: 'mat-eye',
  property: 'emissiveStrength',
  frame,
  value,
})

describe('native property-key commands (M03)', () => {
  it('applies set/replace/delete as one undoable batch each and reads back effective values', () => {
    const { session, api } = setup()
    const result = api.execute(batch(0, [setStrength(0, 0), setStrength(24, 2.5)]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].propertyTracks).toEqual([
      {
        targetKind: 'material',
        targetId: 'mat-eye',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0 },
          { frame: 24, value: 2.5 },
        ],
      },
    ])

    const readback = api.inspectDetails({
      kind: 'property-keys',
      clipId: 'clip-wake',
      targetKind: 'material',
      targetId: 'mat-eye',
      property: 'emissiveStrength',
      frame: 12,
    }) as unknown as {
      kind: string
      fps: number
      items: Array<{
        effective: { frame: number; value: unknown; source: string; clamped: boolean } | null
        restValue: unknown
        consumerPartIds: string[]
        sharedScope: boolean
      }>
    }
    expect(readback.kind).toBe('property-keys')
    expect(readback.fps).toBe(24)
    expect(readback.items).toHaveLength(1)
    expect(readback.items[0].effective).toEqual({ frame: 12, value: 1.25, source: 'key', clamped: false })
    expect(readback.items[0].restValue).toBe(0)
    expect(readback.items[0].sharedScope).toBe(true)
    expect(readback.items[0].consumerPartIds).toContain('part-eye')

    // Subframe parity through the shared sampler.
    const overlay = clipPropertyOverlay(session.document, session.document.clips[0], 12.5)
    expect(overlay.values[0].value).toBeCloseTo(2.5 * (12.5 / 24), 12)

    // Replace + delete round-trip through single batches.
    const replaced = api.execute(
      batch(session.revision, [
        {
          type: 'replace-property-keys',
          clipId: 'clip-wake',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 6, value: 1 }],
        },
      ]),
    )
    expect(replaced.ok).toBe(true)
    const clamped = api.inspectDetails({
      kind: 'property-keys',
      clipId: 'clip-wake',
      frame: 0,
    }) as unknown as { items: Array<{ effective: { clamped: boolean; value: unknown } | null }> }
    expect(clamped.items[0].effective).toEqual({ frame: 0, value: 1, source: 'key', clamped: true })

    const deleted = api.execute(
      batch(session.revision, [
        {
          type: 'delete-property-key',
          clipId: 'clip-wake',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          frame: 6,
        },
      ]),
    )
    expect(deleted.ok).toBe(true)
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('undo/redo restore property lanes in one step', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [setStrength(0, 1)])).ok).toBe(true)
    const after = session.document
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(after)
  })

  it('rejects stale revisions without writing', () => {
    const { session, api } = setup()
    const result = api.execute(batch(99, [setStrength(0, 1)]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('stale-revision')
    expect(session.revision).toBe(0)
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('preflights deleted/unknown targets, bad domains, stepped easing and OPAQUE opacity atomically', () => {
    const { session, api } = setup()
    const cases: Array<[unknown, string]> = [
      [{ ...setStrength(0, 1), targetId: 'mat-gone' }, 'unknown-material'],
      [{ ...setStrength(0, 99) }, 'invalid-property-value'],
      [{ ...setStrength(25, 1) }, 'frame-out-of-range'],
      [
        {
          type: 'set-property-key',
          clipId: 'clip-wake',
          targetKind: 'node',
          targetId: 'part-eye',
          property: 'visible',
          frame: 0,
          value: false,
          easing: 'eased',
        },
        'invalid-property-easing',
      ],
      [
        {
          type: 'set-property-key',
          clipId: 'clip-wake',
          targetKind: 'material',
          targetId: 'mat-opaque',
          property: 'opacity',
          frame: 0,
          value: 0.5,
        },
        'invalid-property-opacity-mode',
      ],
      [
        {
          type: 'delete-property-track',
          clipId: 'clip-wake',
          targetKind: 'node',
          targetId: 'part-eye',
          property: 'visible',
        },
        'invalid-property-lane',
      ],
    ]
    for (const [command, code] of cases) {
      const revision = session.revision
      const result = api.execute(batch(revision, [command]))
      expect(result.ok, JSON.stringify(command)).toBe(false)
      expect(JSON.stringify(result)).toContain(code)
      expect(session.revision).toBe(revision)
    }
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('shape-validates mismatched kind/property pairs and unknown fields', () => {
    const issues = validateEditBatch(
      batch(0, [
        {
          type: 'set-property-key',
          clipId: 'clip-wake',
          targetKind: 'node',
          targetId: 'part-eye',
          property: 'emissive',
          frame: 0,
          value: [1, 1, 1],
          bogus: 1,
        },
      ]) as never,
    )
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.map((i) => i.code)).toContain('invalid-property-lane')
  })

  it('reads back rest provenance when no lane exists for an explicit selector-free frame', () => {
    const { api } = setup()
    const result = api.inspectDetails({ kind: 'property-keys', clipId: 'clip-wake', frame: 3 }) as unknown as {
      items: unknown[]
      totalLaneCount: number
    }
    expect(result.items).toEqual([])
    expect(result.totalLaneCount).toBe(0)
  })
})

describe('deleted-target lane scrubbing (M03 repair B1, native paths)', () => {
  it('delete-material scrubs material lanes in the same undo step and stays valid + round-trips', () => {
    const { session, api } = setup()
    // mat-opaque is unreferenced by faces; author a lane on it first.
    expect(
      api.execute(
        batch(0, [
          {
            type: 'set-property-key',
            clipId: 'clip-wake',
            targetKind: 'material',
            targetId: 'mat-opaque',
            property: 'emissive',
            frame: 0,
            value: [1, 0.5, 0.1],
          },
        ]),
      ).ok,
    ).toBe(true)
    const deleted = api.execute(
      batch(session.revision, [{ type: 'delete-material', materialId: 'mat-opaque' }]),
    )
    expect(deleted.ok).toBe(true)
    expect((session.document.materials ?? []).map((m) => m.id)).not.toContain('mat-opaque')
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
    expect(validateProjectDocument(session.document)).toEqual([])
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.clips[0]).not.toHaveProperty('propertyTracks')
    expect((reopened.materials ?? []).map((m) => m.id)).not.toContain('mat-opaque')
    // One undo restores material + lane together.
    expect(session.undo()).toBe(true)
    expect((session.document.materials ?? []).map((m) => m.id)).toContain('mat-opaque')
    expect(session.document.clips[0].propertyTracks).toHaveLength(1)
    expect(session.redo()).toBe(true)
    expect((session.document.materials ?? []).map((m) => m.id)).not.toContain('mat-opaque')
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('batch delete-part scrubs node lanes in one step and validates clean after reload', () => {
    const { session, api } = setup()
    expect(
      api.execute(
        batch(0, [
          {
            type: 'set-property-key',
            clipId: 'clip-wake',
            targetKind: 'node',
            targetId: 'part-eye',
            property: 'visible',
            frame: 0,
            value: false,
          },
        ]),
      ).ok,
    ).toBe(true)
    const result = api.execute(
      batch(session.revision, [{ type: 'delete-part', partId: 'part-eye' }]),
    )
    expect(result.ok).toBe(true)
    expect(session.document.parts.map((p) => p.id)).not.toContain('part-eye')
    expect(session.document.clips[0]).not.toHaveProperty('propertyTracks')
    expect(session.undo()).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toContain('part-eye')
    expect(session.document.clips[0].propertyTracks).toHaveLength(1)
  })

  it('keeps cinematic-tone lanes rejected at the persisted boundary (3.14 §3 decision)', () => {
    // No product authoring surface can write a tone lane (property
    // dispatch accepts only the fog project subset; see the
    // liveEditorApi 3.14 premise test), so the document boundary
    // deliberately keeps rejecting `cinematic*` lanes instead of
    // composing the cinematic registry. The tone *record* authored
    // via set-presentation/panel round-trips at formatVersion 37.
    const { session } = setup()
    const withToneLane = {
      ...session.document,
      clips: session.document.clips.map((clip) => ({
        ...clip,
        propertyTracks: [
          {
            targetKind: 'project' as const,
            targetId: 'project',
            property: 'cinematicExposure',
            keys: [{ frame: 0, value: 2 }],
          },
        ],
      })),
    }
    const issues = validateProjectDocument(withToneLane)
    expect(issues.length).toBeGreaterThan(0)
    expect(JSON.stringify(issues)).toContain('cinematicExposure')
    // The session boundary itself also refuses the crafted document.
    expect(() =>
      session.apply(() => withToneLane),
    ).toThrow(/cinematicExposure/)
    expect(session.document.clips[0].propertyTracks).toBeUndefined()
  })
})
