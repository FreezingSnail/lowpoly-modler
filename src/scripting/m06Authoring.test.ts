import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { MAX_BAKED_LAYER_KEYS } from '../editor/animationLayers'
import { MAX_BAKE_ANIMATION_LAYER_KEYS } from './editBatchDeclarations'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { AnimationTimelineController } from '../ui/animationTimelineController'
import { buildTimelineRows } from '../ui/animationTimelineRows'
import type { AnimationTimelineProps } from '../ui/animationTimelineTypes'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function poseKey(frame: number): { frame: number; position: { x: number; y: number; z: number }; rotation: Quaternion } {
  return { frame, position: { x: frame / 24, y: 0, z: 0 }, rotation: { ...IDENTITY } }
}

/** 24-frame clip with two layers: a scalar/lane layer and a pose layer. */
function authoringDocument(): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: root.id,
    transform: createIdentityTransform(),
  })
  const document = createProject({
    groups: [root],
    parts: [door],
    materials: [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }],
    clips: [
      {
        id: 'clip-glow',
        name: 'Glow',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [poseKey(0), poseKey(24)] }],
        propertyTracks: [
          {
            targetKind: 'node',
            targetId: 'part-door',
            property: 'visible',
            keys: [
              { frame: 0, value: true },
              { frame: 24, value: false },
            ],
          },
        ],
        layers: [
          {
            id: 'layer-glow',
            name: 'Glow',
            mode: 'override',
            weight: 1,
            propertyTracks: [
              {
                targetKind: 'material',
                targetId: 'mat-eye',
                property: 'opacity',
                keys: [
                  { frame: 0, value: 0.1 },
                  { frame: 12, value: 0.5 },
                  { frame: 24, value: 0.9 },
                ],
              },
            ],
          },
          {
            id: 'layer-lift',
            name: 'Lift',
            mode: 'override',
            weight: 1,
            tracks: [{ nodeId: 'part-door', keys: [poseKey(0), poseKey(12), poseKey(24)] }],
          },
        ],
      },
    ],
  })
  return document
}

function setup(document: ProjectDocument = authoringDocument()): { session: EditorSession; api: LiveEditorApi } {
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

const mute = (overrides: Record<string, unknown> = {}) => ({
  type: 'set-animation-layer-muted',
  clipId: 'clip-glow',
  layerId: 'layer-glow',
  muted: true,
  ...overrides,
})

const bake = (overrides: Record<string, unknown> = {}) => ({
  type: 'bake-animation-layers',
  clipId: 'clip-glow',
  ...overrides,
})

const handle = (overrides: Record<string, unknown> = {}) => ({
  type: 'set-scalar-curve-handle',
  clipId: 'clip-glow',
  layerId: 'layer-glow',
  targetKind: 'material',
  targetId: 'mat-eye',
  property: 'opacity',
  frame: 0,
  which: 'out',
  handleFrame: 6,
  handleValue: 0.75,
  ...overrides,
})

function layerDryRuns(result: EditBatchResult) {
  expect(result.ok).toBe(true)
  return (result as Extract<EditBatchResult, { ok: true }>).animationLayerDryRuns ?? []
}

function bakeReceipts(result: EditBatchResult) {
  expect(result.ok).toBe(true)
  return (result as Extract<EditBatchResult, { ok: true }>).animationLayerBakes ?? []
}

describe('M06 authoring shape validation', () => {
  it('pins the declared bake budget to the editor constant', () => {
    expect(MAX_BAKE_ANIMATION_LAYER_KEYS).toBe(MAX_BAKED_LAYER_KEYS)
  })

  it('rejects bad mute, bake and handle shapes and unknown fields', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [mute({ muted: 'yes' }), 'invalid-animation-layer-mute'],
      [mute({ dryRun: 'yes' }), 'invalid-animation-layer-mute'],
      [mute({ clipId: '' }), 'invalid-id'],
      [mute({ layerId: '  ' }), 'invalid-id'],
      [mute({ bogus: 1 }), 'unknown-field'],
      [bake({ mode: 'append' }), 'invalid-animation-layer-bake'],
      [bake({ maxKeys: -1 }), 'invalid-animation-layer-bake'],
      [bake({ maxKeys: 1.5 }), 'invalid-animation-layer-bake'],
      [bake({ newClipId: '' }), 'invalid-id'],
      [bake({ name: '   ' }), 'invalid-name'],
      [bake({ dryRun: 1 }), 'invalid-animation-layer-bake'],
      [handle({ which: 'middle' }), 'invalid-scalar-curve-handle'],
      [handle({ frame: -1 }), 'invalid-frame'],
      [handle({ frame: 1.5 }), 'invalid-frame'],
      [handle({ handleFrame: Number.NaN }), 'invalid-scalar-curve-handle'],
      [handle({ handleValue: Number.POSITIVE_INFINITY }), 'invalid-scalar-curve-handle'],
      [handle({ property: 'unknown' }), 'invalid-scalar-curve-handle'],
      [handle({ targetKind: 'bogus' }), 'invalid-scalar-curve-handle'],
      [handle({ targetId: '' }), 'invalid-id'],
      [handle({ bogus: 1 }), 'unknown-field'],
    ]
    for (const [command, code] of cases) {
      const issues = validateEditBatch(batch(0, [command]) as never)
      expect(issues.map((issue) => issue.code), JSON.stringify(command)).toContain(code)
    }
    expect(
      validateEditBatch(
        batch(0, [
          mute({ dryRun: true }),
          bake({ mode: 'new-clip', newClipId: 'clip-baked', maxKeys: 1000, dryRun: true }),
          handle({ which: 'in', dryRun: true }),
        ]) as never,
      ),
    ).toEqual([])
  })
})

describe('M06 dry runs', () => {
  it('returns bounded affected counts and mutates nothing', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const [muted, baked, handled] = layerDryRuns(
      api.execute(
        batch(0, [
          mute({ dryRun: true }),
          bake({ dryRun: true }),
          handle({ dryRun: true }),
        ]),
      ),
    )
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.undo()).toBe(false)
    expect(muted).toMatchObject({
      type: 'set-animation-layer-muted',
      clipId: 'clip-glow',
      layerId: 'layer-glow',
      ok: true,
      counts: { layers: 2, affectedLayers: 1, propertyTracks: 1, keys: 3 },
      errors: [],
    })
    expect(baked).toMatchObject({
      type: 'bake-animation-layers',
      ok: true,
      counts: {
        layers: 2,
        affectedLayers: 2,
        poseTracks: 1,
        propertyTracks: 1,
        keys: 25 * 3,
        estimatedBakedKeys: 25 * 3,
      },
      errors: [],
    })
    expect(handled).toMatchObject({
      type: 'set-scalar-curve-handle',
      ok: true,
      counts: { layers: 2, affectedLayers: 1, keys: 1 },
      errors: [],
    })
  })

  it('reports unknown clip/layer/lane/key and bake refusals in summaries', () => {
    const { session, api } = setup()
    const summaries = layerDryRuns(
      api.execute(
        batch(0, [
          mute({ clipId: 'clip-gone', dryRun: true }),
          mute({ layerId: 'layer-gone', dryRun: true }),
          bake({ clipId: 'clip-gone', dryRun: true }),
          bake({ mode: 'new-clip', newClipId: 'clip-glow', dryRun: true }),
          bake({ maxKeys: 10, dryRun: true }),
          handle({ layerId: 'layer-gone', dryRun: true }),
          handle({ property: 'emissive', dryRun: true }),
          handle({ frame: 99, dryRun: true }),
          handle({ frame: 24, dryRun: true }),
        ]),
      ),
    )
    expect(summaries.map((summary) => summary.errors[0]?.code)).toEqual([
      'unknown-clip',
      'unknown-animation-layer',
      'unknown-clip',
      'duplicate-clip',
      'animation-layer-bake-budget',
      'unknown-animation-layer',
      'unknown-scalar-curve-lane',
      'unknown-scalar-curve-key',
      'unknown-scalar-curve-key',
    ])
    expect(summaries[4].errors[0].message).toContain('exceeding the key budget of 10')
    expect(session.revision).toBe(0)
  })
})

describe('M06 set-animation-layer-muted apply', () => {
  it('persists mute/unmute as one undo step each and treats equivalent states as no-ops', () => {
    const { session, api } = setup()
    const applied = api.execute(batch(0, [mute()]))
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
    expect(session.document.clips[0].layers?.[1].muted).toBeUndefined()

    const equivalent = api.execute(batch(session.revision, [mute()]))
    expect(equivalent.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(equivalent.ok ? equivalent.affected.clipIds ?? [] : []).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)

    const unmute = api.execute(batch(session.revision, [mute({ muted: false })]))
    expect(unmute.ok).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
  })

  it('refuses unknown clip/layer by name without changing the document', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    for (const command of [mute({ clipId: 'clip-gone' }), mute({ layerId: 'layer-gone' })]) {
      const result = api.execute(batch(0, [command]))
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain(
        command.clipId === 'clip-gone' ? 'unknown-clip' : 'unknown-animation-layer',
      )
    }
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)
  })
})

describe('M06 bake-animation-layers apply', () => {
  it('defaults to replace-in-place with residuals and one undo restoring layers', () => {
    const { session, api } = setup()
    const result = api.execute(batch(0, [bake()]))
    expect(result.ok).toBe(true)
    const [receipt] = bakeReceipts(result)
    expect(receipt).toMatchObject({
      clipId: 'clip-glow',
      sourceClipId: 'clip-glow',
      mode: 'replace',
      keyCount: 25 * 3,
      appliedLayerIds: ['layer-glow', 'layer-lift'],
    })
    expect(receipt.residuals.samplesCompared).toBeGreaterThan(0)
    expect(receipt.residuals.maxPositionComponentError).toBeLessThan(1e-9)
    expect(receipt.residuals.maxPropertyError).toBeLessThan(1e-9)
    const clip = session.document.clips[0]
    expect(clip.id).toBe('clip-glow')
    expect(clip.layers).toBeUndefined()
    expect(clip.tracks[0].keys).toHaveLength(25)
    expect(clip.propertyTracks?.[0].keys).toHaveLength(25)

    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.map((layer) => layer.id)).toEqual([
      'layer-glow',
      'layer-lift',
    ])
    expect(session.redo()).toBe(true)
    expect(session.document.clips[0].layers).toBeUndefined()
  })

  it('appends a new clip with mode new-clip or an explicit newClipId and leaves the source intact', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [bake({ newClipId: 'clip-baked', name: 'Glow baked' })]),
    )
    expect(result.ok).toBe(true)
    expect(bakeReceipts(result)[0].mode).toBe('new-clip')
    expect(session.document.clips).toHaveLength(2)
    expect(session.document.clips[0].layers).toHaveLength(2)
    expect(session.document.clips[1]).toMatchObject({
      id: 'clip-baked',
      name: 'Glow baked',
    })
    expect(session.document.clips[1].layers).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.clips).toHaveLength(1)
  })

  it('excludes muted layers from the baked output', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [mute({ layerId: 'layer-lift' }), bake({ mode: 'new-clip' })]),
    )
    expect(result.ok).toBe(true)
    expect(bakeReceipts(result)[0].appliedLayerIds).toEqual(['layer-glow'])
    expect(session.document.clips[0].layers?.[1].muted).toBe(true)
    expect(session.document.clips[1].layers).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[1].muted).toBeUndefined()
    expect(session.document.clips).toHaveLength(1)
  })

  it('refuses budget, duplicate id, no layers and replace+newClipId without mutating', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const cases: Array<[Record<string, unknown>, string]> = [
      [bake({ maxKeys: 10 }), 'animation-layer-bake-budget'],
      [bake({ mode: 'new-clip', newClipId: 'clip-glow' }), 'duplicate-clip'],
      [bake({ mode: 'replace', newClipId: 'clip-baked' }), 'invalid-animation-layer-bake'],
      [bake({ clipId: 'clip-gone' }), 'unknown-clip'],
    ]
    for (const [command, code] of cases) {
      const result = api.execute(batch(0, [command]))
      expect(result.ok, JSON.stringify(command)).toBe(false)
      expect(JSON.stringify(result)).toContain(code)
    }
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)

    const noLayers = setup(
      createProject({
        groups: [],
        parts: [],
        clips: [{ id: 'clip-empty', name: 'Empty', endFrame: 8, loop: false, tracks: [] }],
      }),
    )
    const refused = noLayers.api.execute(batch(0, [bake({ clipId: 'clip-empty' })]))
    expect(refused.ok).toBe(false)
    expect(JSON.stringify(refused)).toContain('unknown-animation-layer')
  })
})

describe('M06 set-scalar-curve-handle apply', () => {
  it('propagates cubic easing, clamps monotone frames and domain values, and undoes in one step', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const result = api.execute(batch(0, [handle({ handleFrame: 100, handleValue: 5 })]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    const keys = session.document.clips[0].layers?.[0].propertyTracks?.[0].keys
    expect(keys?.[0].easing).toBe('cubic')
    expect(keys?.[0].outHandle).toEqual({
      frame: 12 - 12 * 1e-6,
      value: 1,
    })
    expect(keys?.[1].inHandle).toBeUndefined()

    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.redo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].propertyTracks?.[0].keys[0].easing).toBe('cubic')
  })

  it('sets the previous key easing on an in-handle edit', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [handle({ frame: 12, which: 'in', handleFrame: 4, handleValue: -2 })]),
    )
    expect(result.ok).toBe(true)
    const keys = session.document.clips[0].layers?.[0].propertyTracks?.[0].keys
    expect(keys?.[0].easing).toBe('cubic')
    expect(keys?.[0].outHandle).toBeUndefined()
    expect(keys?.[1].easing).toBeUndefined()
    expect(keys?.[1].inHandle).toEqual({ frame: 4, value: 0 })
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].propertyTracks?.[0].keys[1].inHandle).toBeUndefined()
  })

  it('refuses unknown clip/layer/lane/key by name without mutating', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const cases: Array<[Record<string, unknown>, string]> = [
      [handle({ clipId: 'clip-gone' }), 'unknown-clip'],
      [handle({ layerId: 'layer-gone' }), 'unknown-animation-layer'],
      [handle({ targetId: 'mat-gone' }), 'unknown-scalar-curve-lane'],
      [handle({ frame: 7 }), 'unknown-scalar-curve-key'],
      [handle({ frame: 24 }), 'unknown-scalar-curve-key'],
      [handle({ frame: 0, which: 'in' }), 'unknown-scalar-curve-key'],
      [handle({ property: 'emissive' }), 'unknown-scalar-curve-lane'],
    ]
    for (const [command, code] of cases) {
      const result = api.execute(batch(0, [command]))
      expect(result.ok, JSON.stringify(command)).toBe(false)
      expect(JSON.stringify(result)).toContain(code)
    }
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('refuses handle edits on a present non-scalar lane by name', () => {
    const rgbDocument = authoringDocument()
    rgbDocument.clips[0].layers![0].propertyTracks!.push({
      targetKind: 'material',
      targetId: 'mat-eye',
      property: 'emissive',
      keys: [
        { frame: 0, value: [0, 0, 0] },
        { frame: 24, value: [1, 1, 1] },
      ],
    })
    const { session, api } = setup(rgbDocument)
    const result = api.execute(
      batch(0, [handle({ property: 'emissive', handleValue: 0.5 })]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('invalid-scalar-curve-handle')
    expect(session.revision).toBe(0)
  })
})

describe('M06 authoring revision pins and transaction paths', () => {
  it('rejects stale revisions before planning dry runs and applies', () => {
    const { session, api } = setup()
    for (const command of [mute(), mute({ dryRun: true }), bake(), handle()]) {
      const result = api.execute(batch(99, [command]))
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('stale-revision')
    }
    expect(session.revision).toBe(0)
  })

  it('carries dry-run summaries and applies through the async and transaction paths', async () => {
    const { session, api } = setup()
    const streamed = await api.executeAsync(batch(0, [mute({ dryRun: true })]))
    expect(streamed.ok).toBe(true)
    expect(session.revision).toBe(0)
    expect(layerDryRuns(streamed)).toHaveLength(1)

    const applied = await api.executeAsync({
      dslVersion: 1,
      baseRevision: session.revision,
      chunks: [
        { commands: [mute({ dryRun: true }), bake({ dryRun: true })] },
        { commands: [mute()] },
      ],
    })
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
    expect(layerDryRuns(applied)).toHaveLength(2)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBeUndefined()
  })
})

describe('M06 timeline layer gestures', () => {
  it('emits layerId only on layer property lanes, not duplicate pose rows', () => {
    const document = authoringDocument()
    const rows = buildTimelineRows(document, document.clips[0], null, null)
    const layerRows = rows.filter((row) => row.layerId !== undefined)
    expect(layerRows.map((row) => row.layerId)).toEqual(['layer-glow'])
    expect(rows.filter((row) => row.kind !== 'property' && row.layerId !== undefined)).toEqual([])
  })

  function controllerFor(
    document: ProjectDocument,
    hooks: Partial<Pick<AnimationTimelineProps, 'onRouteCatalogEdit' | 'applyClipEdit'>> = {},
  ): AnimationTimelineController {
    const props: AnimationTimelineProps = {
      document,
      activeClip: document.clips[0],
      selectedNodeId: 'part-door',
      selectedNodeName: 'Door',
      selectedNodeEditable: true,
      selectedScale: null,
      frame: 0,
      playing: false,
      staged: false,
      autoKey: false,
      onToggleAutoKey: () => {},
      onCreateClip: () => {},
      onRenameClip: () => {},
      onDeleteClip: () => {},
      onSelectClip: () => {},
      onSelectNode: () => {},
      onScrub: () => {},
      onTogglePlay: () => {},
      onToggleLoop: () => {},
      onCloseLoop: () => {},
      vertexSnapEnabled: false,
      onToggleVertexSnap: () => {},
      onSetLength: () => {},
      onSetKey: () => {},
      onMoveKey: () => {},
      onDeleteKey: () => {},
      ...hooks,
    }
    return new AnimationTimelineController(props)
  }

  it('dispatches mute and bake through the catalog seam as one undo each', () => {
    const document = authoringDocument()
    const onRouteCatalogEdit = vi.fn((_commands: readonly unknown[], _label: string) => {})
    const controller = controllerFor(document, { onRouteCatalogEdit })
    expect(controller.animationLayerRowMuted('layer-glow')).toBe(false)
    expect(controller.toggleAnimationLayerMuted('layer-glow')).toBe(true)
    expect(onRouteCatalogEdit).toHaveBeenCalledWith(
      [{ type: 'set-animation-layer-muted', clipId: 'clip-glow', layerId: 'layer-glow', muted: true }],
      'Mute animation layer layer-glow',
    )
    expect(controller.bakeAnimationLayers()).toBe(true)
    expect(onRouteCatalogEdit).toHaveBeenLastCalledWith(
      [{ type: 'bake-animation-layers', clipId: 'clip-glow', mode: 'replace' }],
      'Bake animation layers (replace)',
    )
    expect(controller.animationLayerMuteReason('layer-gone')).toContain('layer-gone')
    expect(controller.toggleAnimationLayerMuted('layer-gone')).toBe(false)
  })

  it('falls back to applyClipEdit pure document edits when the catalog seam is unwired', () => {
    const { session } = setup()
    const applyClipEdit = vi.fn((edit: Parameters<NonNullable<AnimationTimelineProps['applyClipEdit']>>[0]) => {
      session.apply(edit)
    }) satisfies NonNullable<AnimationTimelineProps['applyClipEdit']>
    const controller = controllerFor(session.document, { applyClipEdit })
    expect(controller.toggleAnimationLayerMuted('layer-glow')).toBe(true)
    expect(applyClipEdit).toHaveBeenCalledTimes(1)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
    expect(controller.bakeAnimationLayers()).toBe(true)
    expect(session.document.clips[0].layers).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
  })
})
