/**
 * A3 cinematic planner (lowpoly-modler-5pss.4.3): shared operation
 * registry, deterministic pure planner, and the pinned execution
 * contract in the live editor. Proves editor/helper parity for a
 * minimal material wake cue (A1 target sets + M03 lanes), rejection of
 * stale generation/revision, mismatched plans, denied targets/roles,
 * locked consumers, duplicate writes and cap overflow without
 * mutation, one-undo restore, and reconcile-before-retry for uncertain
 * acknowledgements.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createPrimitivePart } from '../editor/primitives'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import {
  CINEMATIC_FIXTURE_CLIP_ID,
  cinematicRelayGroupId,
  cinematicRelayMaterialId,
  createCinematicFixtureDocument,
} from '../editor/cinematicFixture'
import { createLamp } from '../editor/lampAuthoring'
import { evaluateClipLightRig, LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import {
  overlayPropertyValue,
  sampleClipProperties,
} from '../editor/propertyLanes'
import { documentTypedLights } from '../editor/typedLights'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  boxSpotShadowTriangles,
  createSpotShadowAtlas,
  renderSpotShadowDepth,
  resolveSpotShadowPlan,
  shadowFlagsFromEvaluatedRig,
  spotShadowVisibilityForPlan,
  type SpotShadowCaster,
} from '../viewport/spotShadow'
import { evaluateTypedLocalLight, resolveTypedLights } from '../viewport/typedLightShading'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  createOrderedFogPropertyRegistry,
  mergeOrderedFogOverlay,
  resolveOrderedFog,
} from '../viewport/orderedFog'
import { validateEditBatch, validateInspectionQuery } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import {
  CinematicPlanStore,
  CinematicPlannerError,
  CINEMATIC_PLAN_MAX_COMMANDS,
  CINEMATIC_PLAN_STORE_MAX,
  getCinematicOperation,
  listCinematicOperations,
  planCinematicOperation,
  reconcileCinematicPlanOutcome,
  validateCinematicCommandExpansion,
  type CinematicPlan,
  type CinematicPlanRequestInput,
} from './cinematicPlanner'

function wakeDocument(options: {
  sharedConsumer?: boolean
  existingLaneKey?: { frame: number; value: number }
} = {}): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const eye = createPrimitivePart({
    id: 'part-eye',
    name: 'Eye',
    kind: 'box',
    parentGroupId: root.id,
  })
  eye.extras = {
    modlerCinematic: {
      version: 1,
      role: 'wake-eye',
      cueId: 'clip-wake',
      initialState: 'off',
    },
  }
  eye.mesh.faces[0] = { ...eye.mesh.faces[0], materialId: 'mat-eye' }
  const parts = [eye]
  if (options.sharedConsumer) {
    const other = createPrimitivePart({
      id: 'part-other',
      name: 'Other',
      kind: 'box',
      parentGroupId: root.id,
    })
    other.mesh.faces[0] = { ...other.mesh.faces[0], materialId: 'mat-eye' }
    parts.push(other)
  }
  return createProject({
    id: 'project-cinematic-planner',
    groups: [root],
    parts,
    materials: [
      { id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255], emissiveStrength: 0 },
    ],
    clips: [
      {
        id: 'clip-wake',
        name: 'Wake',
        endFrame: 24,
        loop: false,
        tracks: [],
        ...(options.existingLaneKey
          ? {
              propertyTracks: [
                {
                  targetKind: 'material' as const,
                  targetId: 'mat-eye',
                  property: 'emissiveStrength' as const,
                  keys: [options.existingLaneKey],
                },
              ],
            }
          : {}),
      },
    ],
  })
}

function manyMaterialsDocument(count: number, endFrame = 24): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const parts = []
  const materials = []
  for (let i = 0; i < count; i += 1) {
    const part = createPrimitivePart({
      id: `part-${i}`,
      name: `Part ${i}`,
      kind: 'box',
      parentGroupId: root.id,
    })
    part.mesh.faces[0] = { ...part.mesh.faces[0], materialId: `mat-${i}` }
    parts.push(part)
    materials.push({ id: `mat-${i}`, name: `Mat ${i}`, color: [10, 10, 10, 255] as [number, number, number, number] })
  }
  return createProject({
    id: 'project-cinematic-planner-many',
    groups: [root],
    parts,
    materials,
    clips: [{ id: 'clip-wake', name: 'Wake', endFrame, loop: false, tracks: [] }],
  })
}

function wakeRequest(extra: Partial<CinematicPlanRequestInput> = {}): CinematicPlanRequestInput {
  return {
    generation: 'gen-1',
    revision: 0,
    sequenceId: 'clip-wake',
    operation: 'animate-material-property',
    nodeIds: ['part-eye'],
    params: {
      channel: 'emissiveStrength',
      values: [
        { frame: 0, value: 0 },
        { frame: 24, value: 2.5 },
      ],
    },
    ...extra,
  }
}

function setup(document: ProjectDocument = wakeDocument(), lockedPartIds: string[] = []): {
  session: EditorSession
  api: LiveEditorApi
} {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const IDENTITY_QUAT = { x: 0, y: 0, z: 0, w: 1 }

function beamAngleDegrees(document: ProjectDocument, frame: number, lampId: string): number {
  const clip = document.clips.find((candidate) => candidate.id === CINEMATIC_FIXTURE_CLIP_ID || candidate.id === 'clip-wake')!
  const rig = evaluateClipLightRig(document, clip, frame, {
    registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
  })
  const entry = rig.lights.find((lamp) => lamp.id === lampId)!
  expect(entry.worldPosition).not.toBeNull()
  expect(entry.direction).not.toBeNull()
  expect(entry.aimPoint).not.toBeNull()
  const toAim = {
    x: entry.aimPoint!.x - entry.worldPosition!.x,
    y: entry.aimPoint!.y - entry.worldPosition!.y,
    z: entry.aimPoint!.z - entry.worldPosition!.z,
  }
  const distance = Math.hypot(toAim.x, toAim.y, toAim.z)
  const dot = (entry.direction!.x * toAim.x + entry.direction!.y * toAim.y + entry.direction!.z * toAim.z) / distance
  return (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI
}

function spotlightDocument(withExistingLamp = false): ProjectDocument {
  const root = createGroup({ id: 'grp-root', name: 'Root' })
  const pod = createGroup({
    id: 'grp-pod', name: 'Survey pod', parentGroupId: root.id,
  })
  const panel = createPrimitivePart({
    id: 'part-panel',
    name: 'Panel',
    kind: 'box',
    parentGroupId: root.id,
    transform: {
      position: { x: 0, y: 0, z: 50 },
      rotation: { ...IDENTITY_QUAT },
      scale: { x: 4, y: 4, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  panel.mesh.faces.forEach((face) => { face.materialId = 'mat-panel' })
  const base = createProject({
    id: 'project-spotlight',
    groups: [root, pod],
    parts: [panel],
    materials: [{ id: 'mat-panel', name: 'Panel', color: [80, 80, 90, 255] }],
    clips: [{
      id: 'clip-wake',
      name: 'Scan',
      endFrame: 240,
      loop: false,
      tracks: [{
        nodeId: 'grp-pod',
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
          { frame: 240, position: { x: 10, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
        ],
      }],
    }],
  })
  return withExistingLamp
    ? createLamp(base, {
        lampId: 'spot-old', kind: 'spot', intensity: 3, range: 80,
        innerAngleDegrees: 10, outerAngleDegrees: 20,
        position: { x: 0, y: 0, z: 0 },
      })
    : base
}

function sharedRelayDocument(): ProjectDocument {
  const root = createGroup({ id: 'grp-root', name: 'Root' })
  const groupA = createGroup({ id: 'grp-relay-a', name: 'Relay A', parentGroupId: root.id })
  const groupB = createGroup({ id: 'grp-relay-b', name: 'Relay B', parentGroupId: root.id })
  const partA = createPrimitivePart({ id: 'part-relay-a', name: 'Relay A lamp', kind: 'box', parentGroupId: groupA.id })
  partA.mesh.faces[0] = { ...partA.mesh.faces[0], materialId: 'mat-shared' }
  const partB = createPrimitivePart({ id: 'part-relay-b', name: 'Relay B lamp', kind: 'box', parentGroupId: groupB.id })
  partB.mesh.faces[0] = { ...partB.mesh.faces[0], materialId: 'mat-shared' }
  return createProject({
    id: 'project-shared-relay',
    groups: [root, groupA, groupB],
    parts: [partA, partB],
    materials: [{ id: 'mat-shared', name: 'Shared relay', color: [200, 120, 20, 255], emissive: [1, 0.5, 0.1], emissiveStrength: 0 }],
    clips: [{ id: 'clip-wake', name: 'Relays', endFrame: 100, loop: false, tracks: [] }],
  })
}

describe('cinematic operation registry', () => {
  it('registers the A4/A5 catalog with the A3+A5 executable recipes available', () => {
    const operations = listCinematicOperations()
    expect(operations.map((op) => op.name)).toEqual([
      'animate-material-property',
      'create-flight-path',
      'bind-camera-to-subject',
      'retime-sequence',
      'attach-spotlight',
      'create-light-flicker',
      'animate-atmosphere',
      'generate-surface-details',
    ])
    const wake = getCinematicOperation('animate-material-property', 1)
    expect(wake.available).toBe(true)
    expect(wake.ownerRole).toBe('sequence-director')
    expect(wake.authorizedRoles).toEqual(['sequence-director'])
    expect(wake.commandTypes).toContain('set-property-key')
    for (const name of ['attach-spotlight', 'create-light-flicker', 'animate-atmosphere']) {
      const op = getCinematicOperation(name, 1)
      expect(op.available, name).toBe(true)
      expect(op.unavailableReason, name).toBeNull()
      expect(op.ownerRole, name).toBe('sequence-director')
    }
    expect(getCinematicOperation('attach-spotlight').commandTypes).toEqual(
      expect.arrayContaining(['create-lamp', 'patch-lamp', 'attach-lamp', 'set-property-key']),
    )
    for (const op of operations.filter((entry) => !entry.available)) {
      expect(op.unavailableReason).not.toBeNull()
    }
    expect(operations.filter((entry) => !entry.available).map((op) => op.name)).toEqual([
      'generate-surface-details',
    ])
    for (const name of ['create-flight-path', 'bind-camera-to-subject', 'retime-sequence']) {
      const op = getCinematicOperation(name, 1)
      expect(op.available, name).toBe(true)
      expect(op.unavailableReason, name).toBeNull()
    }
    expect(getCinematicOperation('create-flight-path').commandTypes).toEqual(
      expect.arrayContaining(['create-bezier-route', 'create-path-constraint']),
    )
    expect(getCinematicOperation('bind-camera-to-subject').commandTypes).toEqual(
      expect.arrayContaining(['create-camera-rig']),
    )
    expect(getCinematicOperation('retime-sequence').commandTypes).toEqual(['remap-clip-time'])
    expect(() => getCinematicOperation('explode-scene')).toThrowError(
      expect.objectContaining({ code: 'unknown-operation' }) as unknown as Error,
    )
    expect(() => planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest({ operation: 'generate-surface-details' })))
      .toThrowError(expect.objectContaining({ code: 'operation-unavailable' }) as unknown as Error)
  })
})

describe('pure cinematic planner', () => {
  it('plans a minimal wake cue with resolved defaults and a bounded diff, without mutation', () => {
    const document = wakeDocument()
    const before = JSON.stringify(document)
    const plan = planCinematicOperation(document, 0, 'gen-1', wakeRequest())
    expect(JSON.stringify(document)).toBe(before)
    expect(plan.status).toBe('ready')
    expect(plan.handle).toBe(`cinematic-plan-${plan.digest}`)
    expect(plan.request.params).toMatchObject({ channel: 'emissiveStrength', easing: 'linear', onConflict: 'reject' })
    expect(plan.request.range).toEqual({ startFrame: 0, endFrame: 24 })
    expect(plan.targetSet.materialIds).toEqual(['mat-eye'])
    expect(plan.commands).toEqual([
      {
        type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material',
        targetId: 'mat-eye', property: 'emissiveStrength', frame: 0, value: 0, easing: 'linear',
      },
      {
        type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material',
        targetId: 'mat-eye', property: 'emissiveStrength', frame: 24, value: 2.5, easing: 'linear',
      },
    ])
    expect(plan.diff.tracks).toEqual([
      {
        targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength',
        inserts: [0, 24], overwrites: [], unchanged: [], removals: [], existingKeyCount: 0,
      },
    ])
    expect(plan.diff.insertCount).toBe(2)
    expect(plan.diff.removalCount).toBe(0)
    expect(plan.diff.conflicts).toEqual([])
    expect(plan.diff.sharedConsumers).toEqual([
      { materialId: 'mat-eye', consumerPartIds: ['part-eye'], outsideSelectionPartIds: [], accepted: true },
    ])
    expect(plan.diff.beats).toEqual([{ cueId: 'clip-wake', startFrame: 0, endFrame: 24 }])
    expect(plan.costs.commandCount).toBe(2)
  })

  it('is deterministic: identical inputs yield identical handle/digest/expansion', () => {
    const a = planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest())
    const b = planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest())
    expect(b.handle).toBe(a.handle)
    expect(b.digest).toBe(a.digest)
    expect(b.commands).toEqual(a.commands)
  })

  it('rejects stale generation and stale revision before any plan exists', () => {
    const document = wakeDocument()
    expect(() => planCinematicOperation(document, 0, 'gen-1', wakeRequest({ generation: 'gen-old' })))
      .toThrowError(expect.objectContaining({ code: 'stale-generation', freshInspection: true }) as unknown as Error)
    expect(() => planCinematicOperation(document, 1, 'gen-1', wakeRequest()))
      .toThrowError(expect.objectContaining({ code: 'stale-revision', freshInspection: true }) as unknown as Error)
    expect(() => planCinematicOperation(document, 0, 'gen-1', wakeRequest({ sequenceId: 'clip-nope' })))
      .toThrowError(CinematicPlannerError)
  })

  it('blocks duplicate writes and existing-key conflicts; overwrite resolves explicitly', () => {
    const duplicate = planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest({
      params: { values: [{ frame: 4, value: 1 }, { frame: 4, value: 2 }] },
    }))
    expect(duplicate.status).toBe('blocked')
    expect(duplicate.commands).toEqual([])
    expect(duplicate.diff.conflicts.map((c) => c.code)).toContain('duplicate-write')

    const conflicted = planCinematicOperation(
      wakeDocument({ existingLaneKey: { frame: 12, value: 9 } }), 0, 'gen-1',
      wakeRequest({ params: { values: [{ frame: 12, value: 1 }] } }),
    )
    expect(conflicted.status).toBe('blocked')
    expect(conflicted.diff.conflicts.map((c) => c.code)).toContain('key-conflict')
    expect(conflicted.diff.tracks[0].overwrites).toEqual([12])

    const overwritten = planCinematicOperation(
      wakeDocument({ existingLaneKey: { frame: 12, value: 9 } }), 0, 'gen-1',
      wakeRequest({ params: { onConflict: 'overwrite', values: [{ frame: 12, value: 1 }] } }),
    )
    expect(overwritten.status).toBe('ready')
    expect(overwritten.diff.conflicts).toEqual([])
  })

  it('denies shared consumers outside the explicit selection and foreign materials', () => {
    const shared = planCinematicOperation(wakeDocument({ sharedConsumer: true }), 0, 'gen-1', wakeRequest())
    expect(shared.status).toBe('blocked')
    expect(shared.diff.conflicts.map((c) => c.code)).toContain('shared-consumer-outside-selection')
    expect(shared.diff.sharedConsumers[0].outsideSelectionPartIds).toEqual(['part-other'])

    const accepted = planCinematicOperation(wakeDocument({ sharedConsumer: true }), 0, 'gen-1', wakeRequest({
      params: {
        consumerPartIds: ['part-other'],
        values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }],
      },
    }))
    expect(accepted.status).toBe('ready')
    expect(accepted.diff.sharedConsumers[0].consumerPartIds).toEqual(['part-eye', 'part-other'])

    const denied = planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest({
      params: { materialIds: ['mat-foreign'], values: [{ frame: 0, value: 1 }] },
    }))
    expect(denied.status).toBe('blocked')
    expect(denied.diff.conflicts.map((c) => c.code)).toContain('denied-target')
  })

  it('reports cap overflow as measured costs with explicit split points, no commands', () => {
    const document = manyMaterialsDocument(33)
    const nodeIds = document.parts.map((part) => part.id)
    const plan = planCinematicOperation(document, 0, 'gen-1', wakeRequest({ nodeIds }))
    expect(plan.status).toBe('oversized')
    expect(plan.commands).toEqual([])
    expect(plan.costs.commandCount).toBe(66)
    expect(plan.diff.limits.maxCommands).toBe(CINEMATIC_PLAN_MAX_COMMANDS)
    expect(plan.splits).toHaveLength(2)
    expect(plan.splits[0].commandCount).toBe(64)
    // Materials resolve in sorted order; the tail split holds the rest.
    expect(plan.splits.flatMap((split) => split.materialIds)).toHaveLength(33)
    expect(plan.splits[1].commandCount).toBe(2)
    expect(plan.splits[0].preconditions).toMatchObject({
      generation: 'gen-1', sequenceId: 'clip-wake', operation: 'animate-material-property',
    })

    // A split replans independently at its own pins.
    const splitPlan = planCinematicOperation(document, 0, 'gen-1', wakeRequest({
      nodeIds,
      params: {
        materialIds: plan.splits[1].materialIds,
        values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }],
      },
    }))
    expect(splitPlan.status).toBe('ready')
    expect(splitPlan.commands).toHaveLength(2)
  })

  it('validates expanded commands incl. nested shapes against the operation allowlist', () => {
    const plan = planCinematicOperation(wakeDocument(), 0, 'gen-1', wakeRequest())
    const definition = getCinematicOperation('animate-material-property')
    const forged: unknown[] = [
      { type: 'export-scene', clipId: 'clip-wake' },
      { type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength', frame: 0, value: 1, meta: { type: 'save-project' } },
      { type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material', targetId: 'mat-foreign', property: 'emissiveStrength', frame: 0, value: 1 },
      { type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material', targetId: 'mat-eye', property: 'opacity', frame: 0, value: 1 },
    ]
    const issues = validateCinematicCommandExpansion(forged, definition, plan)
    expect(issues.map((issue) => issue.code)).toEqual([
      'denied-command', 'denied-nested-command', 'denied-target', 'denied-property',
    ])
    expect(validateCinematicCommandExpansion(plan.commands, definition, plan)).toEqual([])
  })

  it('reconciles uncertain outcomes from lane ground truth before any retry', () => {
    const before = wakeDocument()
    const plan = planCinematicOperation(before, 0, 'gen-1', wakeRequest())
    expect(reconcileCinematicPlanOutcome(before, plan, 0).status).toBe('not-applied')

    const applied = wakeDocument({ existingLaneKey: { frame: 0, value: 0 } })
    applied.clips[0] = {
      ...applied.clips[0],
      propertyTracks: [
        {
          targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength',
          keys: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }],
        },
      ],
    }
    expect(reconcileCinematicPlanOutcome(applied, plan, 1).status).toBe('applied')

    const partial = wakeDocument({ existingLaneKey: { frame: 0, value: 0 } })
    expect(reconcileCinematicPlanOutcome(partial, plan, 1).status).toBe('unknown')
  })

  it('bounds the plan store at 32 with oldest eviction and purges other generations', () => {
    const fakePlan = (handle: string, generation: string): CinematicPlan => ({
      kind: 'cinematic-plan', handle, digest: handle, status: 'ready',
      generation, revision: 0, sequenceId: 'clip-wake', operation: 'animate-material-property',
      operationVersion: 1, role: 'sequence-director', ownerRole: 'sequence-director',
      request: {} as CinematicPlan['request'], targetSet: {
        subjectNodeIds: [], targetNodeIds: [], ownerNodeIds: [], materialIds: [],
        materialConsumerPartIds: [], affectedNodeIds: [],
      },
      diff: {} as CinematicPlan['diff'], commands: [],
      costs: { commandCount: 0, keyCount: 0, laneCount: 0, materialCount: 0 }, splits: [],
    } as CinematicPlan)
    const store = new CinematicPlanStore()
    for (let i = 0; i < CINEMATIC_PLAN_STORE_MAX + 1; i += 1) {
      store.put(fakePlan(`cinematic-plan-${i}`, 'gen-1'))
    }
    expect(store.size).toBe(CINEMATIC_PLAN_STORE_MAX)
    expect(store.get('cinematic-plan-0')).toBeUndefined()
    expect(store.get(`cinematic-plan-${CINEMATIC_PLAN_STORE_MAX}`)).toBeDefined()
    store.put(fakePlan('cinematic-plan-other', 'gen-2'))
    // 31 gen-1 records remain (the 33rd put evicted the oldest gen-1).
    expect(store.purgeGeneration('gen-2')).toBe(CINEMATIC_PLAN_STORE_MAX - 1)
    expect(store.size).toBe(1)
    expect(store.get('cinematic-plan-other')).toBeDefined()
    expect(store.get(`cinematic-plan-${CINEMATIC_PLAN_STORE_MAX}`)).toBeUndefined()
  })

  it('splits oversized single-material plans along the frame axis', () => {
    const document = manyMaterialsDocument(1, 200)
    const values = Array.from({ length: 70 }, (_, frame) => ({ frame, value: frame / 10 }))
    const plan = planCinematicOperation(document, 0, 'gen-1', wakeRequest({
      nodeIds: ['part-0'],
      params: { values },
    }))
    expect(plan.status).toBe('oversized')
    expect(plan.costs.commandCount).toBe(70)
    expect(plan.splits).toHaveLength(2)
    expect(plan.splits[0].materialIds).toEqual(['mat-0'])
    expect(plan.splits[0].frames).toHaveLength(64)
    expect(plan.splits[1].frames).toEqual([64, 65, 66, 67, 68, 69])
    expect(plan.splits[1].commandCount).toBe(6)
    for (const split of plan.splits) {
      expect(split.commandCount).toBeLessThanOrEqual(CINEMATIC_PLAN_MAX_COMMANDS)
    }
  })
})

describe('live cinematic plan execution', () => {
  it('achieves editor/helper parity and applies as one undo step', () => {
    const { session, api } = setup()
    const stamp = api.getInspectionStamp!()
    const pure = planCinematicOperation(session.committedDocument, session.revision, stamp.generation, wakeRequest({
      generation: stamp.generation,
    }))
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake',
      operation: 'animate-material-property',
      nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    expect(planned.ok).toBe(true)
    expect(planned.plan?.digest).toBe(pure.digest)
    expect(planned.plan?.handle).toBe(pure.handle)
    expect(planned.plan?.commands).toEqual(pure.commands)
    expect(session.revision).toBe(0)

    const before = JSON.stringify(session.committedDocument)
    const executed = api.executeCinematicPlan!({ handle: pure.handle, digest: pure.digest })
    expect(executed.ok).toBe(true)
    expect(executed.revision).toBe(1)
    expect(session.document.clips[0].propertyTracks).toEqual([
      {
        targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0, easing: 'linear' },
          { frame: 24, value: 2.5, easing: 'linear' },
        ],
      },
    ])

    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('rejects stale generation, mismatched digest and raw commands without mutation', () => {
    const { session, api } = setup()
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    const handle = planned.plan!.handle
    const before = JSON.stringify(session.document)
    expect(api.executeCinematicPlan!({ handle, generation: 'stale-token' }).code).toBe('stale-generation')
    expect(api.executeCinematicPlan!({ handle, digest: 'deadbeefdeadbeef' }).code).toBe('mismatched-plan')
    expect(api.executeCinematicPlan!({ handle, commands: [] }).code).toBe('invalid-arguments')
    expect(api.executeCinematicPlan!({ handle: 'cinematic-plan-nope' }).code).toBe('unknown-plan')
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.undo()).toBe(false)
  })

  it('rejects a plan superseded by an intervening edit as stale, without applying', () => {
    const { session, api } = setup()
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    const handle = planned.plan!.handle
    const intervening = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material',
        targetId: 'mat-eye', property: 'emissiveStrength', frame: 12, value: 1,
      }],
    })
    expect(intervening.ok).toBe(true)
    const before = JSON.stringify(session.document)
    const result = api.executeCinematicPlan!({ handle })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('stale-revision')
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('lets any role propose out-of-scope work (diff marks owner) but denies execution', () => {
    const { session, api } = setup()
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', role: 'animation',
      nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    expect(planned.ok).toBe(true)
    expect(planned.plan?.diff.outOfScopeProposals).toEqual([
      {
        operation: 'animate-material-property', ownerRole: 'sequence-director',
        requestingRole: 'animation', authorizedRoles: ['sequence-director'],
      },
    ])
    const handle = planned.plan!.handle
    const before = JSON.stringify(session.document)
    expect(api.executeCinematicPlan!({ handle }).code).toBe('denied-role')
    expect(api.executeCinematicPlan!({ handle, role: 'animation' }).code).toBe('denied-role')
    expect(JSON.stringify(session.document)).toBe(before)
    expect(api.executeCinematicPlan!({ handle, role: 'sequence-director' }).ok).toBe(true)
  })

  it('blocks locked consumers at execute time and honors the exclusive editing guard', () => {
    const locked = setup(wakeDocument(), ['part-eye'])
    const planned = locked.api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    expect(planned.plan?.status).toBe('blocked')
    expect(planned.plan?.diff.conflicts.map((c) => c.code)).toContain('locked-target')
    const blocked = locked.api.executeCinematicPlan!({ handle: planned.plan!.handle })
    expect(blocked.code).toBe('conflict')
    expect(locked.session.revision).toBe(0)

    const { session, api } = setup()
    const planned2 = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    session.begin()
    try {
      expect(api.executeCinematicPlan!({ handle: planned2.plan!.handle }).code).toBe('editor-busy')
    } finally {
      session.cancel()
    }
    expect(api.executeCinematicPlan!({ handle: planned2.plan!.handle }).ok).toBe(true)
  })

  it('refuses oversized execution without partial writes', () => {
    const document = manyMaterialsDocument(33)
    const { session, api } = setup(document)
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property',
      nodeIds: document.parts.map((part) => part.id),
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    expect(planned.plan?.status).toBe('oversized')
    const before = JSON.stringify(session.document)
    const result = api.executeCinematicPlan!({ handle: planned.plan!.handle })
    expect(result.code).toBe('oversized')
    expect(result.splits).toHaveLength(2)
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.undo()).toBe(false)
  })

  it('reconciles a lost acknowledgement before any retry (no double apply)', () => {
    const { session, api } = setup()
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    const handle = planned.plan!.handle
    // Simulate a lost ack: the binding holds at the pre-commit recheck
    // but reports not-current after commit (counter-based), so the
    // transaction applies yet its acknowledgement is uncertain.
    let bindingChecks = 0
    const uncertain = api.executeCinematicPlan!({ handle }, { isCurrent: () => bindingChecks++ === 0 })
    expect(uncertain.ok).toBe(false)
    expect(uncertain.code).toBe('uncertain')
    expect(session.revision).toBe(1)

    const status = api.inspectDetails({ kind: 'cinematic-plan', action: 'status', handle }) as unknown as {
      kind: string; state: string | null; handle: string | null
    }
    expect(status.state).toBe('uncertain')

    // Explicit reconcile-first denial + cancel-of-uncertain is closed.
    expect(api.executeCinematicPlan!({ handle }).code).toBe('uncertain')
    const cancelUncertain = api.inspectDetails({ kind: 'cinematic-plan', action: 'cancel', handle }) as unknown as { state: string | null }
    expect(cancelUncertain.state).toBe('uncertain')

    const reconciled = api.inspectDetails({ kind: 'cinematic-plan', action: 'reconcile', handle }) as unknown as {
      state: string | null; reconcile: { status: string } | null
    }
    expect(reconciled.reconcile?.status).toBe('applied')
    expect(reconciled.state).toBe('executed')

    const retry = api.executeCinematicPlan!({ handle })
    expect(retry.code).toBe('already-executed')
    expect(session.document.clips[0].propertyTracks?.[0].keys).toHaveLength(2)
  })

  it('serves catalog/status/cancel through the cinematic-plan query without writes', () => {
    const { session, api } = setup()
    const catalog = api.inspectDetails({ kind: 'cinematic-plan', action: 'catalog' }) as unknown as {
      kind: string; operations: Array<{ name: string; available: boolean }> | null
    }
    expect(catalog.kind).toBe('cinematic-plan')
    expect(catalog.operations?.find((op) => op.name === 'animate-material-property')?.available).toBe(true)
    expect(catalog.operations?.find((op) => op.name === 'retime-sequence')?.available).toBe(true)

    const planned = api.inspectDetails({
      kind: 'cinematic-plan', action: 'plan', sequenceId: 'clip-wake',
      operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 6, value: 1 }] },
    }) as unknown as { plan: { handle: string } | null; state: string | null }
    expect(planned.plan?.handle).toBeTruthy()
    expect(planned.state).toBe('planned')
    const handle = planned.plan!.handle

    const cancelled = api.inspectDetails({ kind: 'cinematic-plan', action: 'cancel', handle }) as unknown as { state: string | null }
    expect(cancelled.state).toBe('cancelled')
    expect(api.executeCinematicPlan!({ handle }).code).toBe('cancelled-plan')
    expect(session.revision).toBe(0)
  })

  it('rejects unknown fields at the direct plan API (strict shaping, raw denied)', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const withCommands = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      commands: [{ type: 'set-property-key' }],
      params: { values: [{ frame: 0, value: 0 }] },
    })
    expect(withCommands.ok).toBe(false)
    expect(withCommands.code).toBe('invalid-arguments')
    const withChunks = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', chunks: [],
      params: { values: [{ frame: 0, value: 0 }] },
    })
    expect(withChunks.code).toBe('invalid-arguments')
    const wrongKind = api.planCinematic!({
      kind: 'something-else', sequenceId: 'clip-wake', operation: 'animate-material-property',
      params: { values: [{ frame: 0, value: 0 }] },
    })
    expect(wrongKind.code).toBe('invalid-arguments')
    expect(JSON.stringify(session.document)).toBe(before)
    // The validator also accepts the new execute action shape.
    expect(validateInspectionQuery({ kind: 'cinematic-plan', action: 'execute', handle: 'cinematic-plan-x' })).toEqual([])
  })

  it('denies execution when a consumer is locked between plan and execute', () => {
    let locked: string[] = []
    const session = new EditorSession(wakeDocument())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: locked }),
    })
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    expect(planned.plan?.status).toBe('ready')
    locked = ['part-eye']
    const before = JSON.stringify(session.document)
    const result = api.executeCinematicPlan!({ handle: planned.plan!.handle })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('conflict')
    expect(result.conflicts.map((c) => c.code)).toContain('locked-target')
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.revision).toBe(0)
  })

  it('rechecks the execution binding pre-commit and applies nothing when lost', () => {
    const { session, api } = setup()
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    })
    const handle = planned.plan!.handle
    const before = JSON.stringify(session.document)
    const lost = api.executeCinematicPlan!({ handle }, { isCurrent: () => false })
    expect(lost.ok).toBe(false)
    expect(lost.code).toBe('binding-lost')
    expect(JSON.stringify(session.document)).toBe(before)
    // Nothing applied and the plan is still cleanly planned (retryable).
    const status = api.inspectDetails({ kind: 'cinematic-plan', action: 'status', handle }) as unknown as { state: string | null }
    expect(status.state).toBe('planned')
    expect(api.executeCinematicPlan!({ handle }).ok).toBe(true)
  })

  it('executes through the cinematic-plan query action with identical result', () => {
    const { session, api } = setup()
    const planned = api.inspectDetails({
      kind: 'cinematic-plan', action: 'plan', sequenceId: 'clip-wake',
      operation: 'animate-material-property', nodeIds: ['part-eye'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 2.5 }] },
    }) as unknown as { plan: { handle: string; digest: string } | null }
    const handle = planned.plan!.handle
    const executed = api.inspectDetails({
      kind: 'cinematic-plan', action: 'execute', handle, digest: planned.plan!.digest,
    }) as unknown as {
      execution: { ok: boolean; code: string | null; revision: number } | null
      state: string | null
    }
    expect(executed.execution?.ok).toBe(true)
    expect(executed.execution?.revision).toBe(1)
    expect(executed.state).toBe('executed')
    expect(session.document.clips[0].propertyTracks?.[0].keys).toEqual([
      { frame: 0, value: 0, easing: 'linear' },
      { frame: 24, value: 2.5, easing: 'linear' },
    ])
    // Caller role text on the query execute is ignored (lease principal
    // binds execution): a second execute still reports already-executed.
    const again = api.inspectDetails({
      kind: 'cinematic-plan', action: 'execute', handle, role: 'animation',
    }) as unknown as { execution: { code: string | null } | null }
    expect(again.execution?.code).toBe('already-executed')
  })

  it('validates the cinematic-plan query shape in editDsl', () => {
    expect(validateInspectionQuery({
      kind: 'cinematic-plan', sequenceId: 'clip-wake', operation: 'animate-material-property',
      params: { values: [{ frame: 0, value: 0 }] },
    })).toEqual([])
    expect(validateInspectionQuery({
      kind: 'cinematic-plan', sequenceId: 'clip-wake', operation: 'animate-material-property',
      commands: [],
    }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({
      kind: 'cinematic-plan', sequenceId: 'clip-wake', operation: 'animate-material-property',
    }).some((issue) => issue.path === 'params')).toBe(true)
    expect(validateInspectionQuery({ kind: 'cinematic-plan', action: 'status' })
      .some((issue) => issue.path === 'handle')).toBe(true)
    expect(validateInspectionQuery({
      kind: 'cinematic-plan', action: 'plan', sequenceId: 'clip-wake',
      operation: 'animate-material-property', nodeIds: ['part-eye', 'part-eye'], params: {},
    }).some((issue) => issue.code === 'invalid-arguments')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// A5 (lowpoly-modler-5pss.4.5): attach-spotlight / flicker / atmosphere
// ---------------------------------------------------------------------------

function fixtureSpotRequest(extra: Partial<CinematicPlanRequestInput> = {}): CinematicPlanRequestInput {
  return {
    generation: 'gen-1',
    revision: 0,
    sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
    operation: 'attach-spotlight',
    nodeIds: ['grp-craft-pod', 'cin-panel-flat'],
    range: { startFrame: 0, endFrame: 240 },
    params: {
      lampId: 'spot-survey',
      allowCreate: true,
      socketNodeId: 'grp-craft-pod',
      aimTargetNodeId: 'cin-panel-flat',
      localPosition: { x: 0, y: 0, z: 1.8 },
      innerAngleDegrees: 8,
      outerAngleDegrees: 18,
      rangeMeters: 400,
      peakIntensity: 4,
      cueFrame: 10,
      rampFrames: 0,
    },
    ...extra,
  }
}

describe('A5 attach-spotlight', () => {
  it('creates a gated spot on the fixture pod with beam aligned at entry/mid/departure, no proxy parts, one undo', () => {
    const document = createCinematicFixtureDocument()
    const before = JSON.stringify(document)
    const { session, api } = setup(document)
    const stamp = api.getInspectionStamp!()
    const plan = planCinematicOperation(document, 0, stamp.generation, fixtureSpotRequest({ generation: stamp.generation }))
    expect(JSON.stringify(document)).toBe(before)
    expect(plan.status).toBe('ready')
    expect(plan.diff.conflicts).toEqual([])
    expect(plan.commands.map((c) => c.type)).toEqual(['create-lamp', 'set-property-key', 'set-property-key', 'set-property-key'])
    expect(plan.diff.tracks).toEqual([{
      targetKind: 'light', targetId: 'spot-survey', property: 'intensity',
      inserts: [0, 9, 10], overwrites: [], unchanged: [], removals: [], existingKeyCount: 0,
    }])
    expect(plan.diff.dependencies).toEqual(expect.arrayContaining(['spot-survey', 'grp-craft-pod', 'cin-panel-flat']))
    const partCount = session.document.parts.length
    const groupCount = session.document.groups.length
    const planned = api.planCinematic!({
      sequenceId: CINEMATIC_FIXTURE_CLIP_ID, operation: 'attach-spotlight',
      nodeIds: ['grp-craft-pod', 'cin-panel-flat'], range: { startFrame: 0, endFrame: 240 },
      params: fixtureSpotRequest().params,
    })
    expect(planned.plan?.digest).toBe(plan.digest)
    const executed = api.executeCinematicPlan!({ handle: plan.handle })
    expect(executed.ok).toBe(true)
    expect(session.revision).toBe(1)
    // No proxy parts: only the lamp record was added.
    expect(session.document.parts).toHaveLength(partCount)
    expect(session.document.groups).toHaveLength(groupCount)
    expect(documentTypedLights(session.document).map((lamp) => lamp.id)).toEqual(['spot-survey'])
    const lamp = documentTypedLights(session.document)[0]
    expect(lamp.kind).toBe('spot')
    expect(lamp.parentNodeId).toBe('grp-craft-pod')

    const clip = session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const intensityAt = (frame: number): number => {
      const rig = evaluateClipLightRig(session.document, clip, frame)
      return rig.lights.find((entry) => entry.id === 'spot-survey')!.effectiveIntensity
    }
    expect(intensityAt(0)).toBe(0)
    expect(intensityAt(9)).toBe(0)
    expect(intensityAt(10)).toBe(4)
    expect(intensityAt(240)).toBe(4)
    for (const frame of [0, 120, 240]) {
      expect(beamAngleDegrees(session.document, frame, 'spot-survey')).toBeLessThan(1)
    }
    // Repeat + random-order seeks are identical.
    const probe = [240, 9, 0, 120, 10, 37]
    const snapshot = (frames: number[]) => frames.map((frame) => {
      const rig = evaluateClipLightRig(session.document, clip, frame)
      const entry = rig.lights.find((l) => l.id === 'spot-survey')!
      return { frame, intensity: entry.effectiveIntensity, direction: entry.direction, position: entry.worldPosition }
    })
    expect(snapshot(probe)).toEqual(snapshot(probe))
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('attaches an existing spot (reparent + patch + gate) on a synthetic rig', () => {
    const document = spotlightDocument(true)
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-old', socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        localPosition: { x: 0, y: 0, z: 2 },
        innerAngleDegrees: 6, outerAngleDegrees: 15, rangeMeters: 120,
        peakIntensity: 2.5, cueFrame: 24,
      },
    })
    expect(plan.status).toBe('ready')
    expect(plan.commands.map((c) => c.type)).toEqual([
      'attach-lamp', 'patch-lamp', 'set-property-key', 'set-property-key', 'set-property-key',
    ])
    const { session, api } = setup(document)
    const partCount = session.document.parts.length
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'attach-spotlight', nodeIds: ['grp-pod', 'part-panel'],
      range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-old', socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        localPosition: { x: 0, y: 0, z: 2 },
        innerAngleDegrees: 6, outerAngleDegrees: 15, rangeMeters: 120,
        peakIntensity: 2.5, cueFrame: 24,
      },
    })
    expect(api.executeCinematicPlan!({ handle: planned.plan!.handle }).ok).toBe(true)
    expect(session.document.parts).toHaveLength(partCount)
    expect(documentTypedLights(session.document)).toHaveLength(1)
    expect(documentTypedLights(session.document)[0].parentNodeId).toBe('grp-pod')
    const clip = session.document.clips[0]
    const rigAt = (frame: number) => evaluateClipLightRig(session.document, clip, frame)
      .lights.find((l) => l.id === 'spot-old')!
    expect(rigAt(23).effectiveIntensity).toBe(0)
    expect(rigAt(24).effectiveIntensity).toBe(2.5)
    for (const frame of [0, 120, 240]) {
      const entry = rigAt(frame)
      expect(entry.aiming).toBe(true)
    }
    expect(session.undo()).toBe(true)
    expect(documentTypedLights(session.document)[0].parentNodeId).toBeNull()
  })

  it('B1: blocks when a surviving existing intensity key keeps the merged lane lit before the cue', () => {
    const withExistingKey = (value: number): ProjectDocument => {
      const doc = spotlightDocument(true)
      return {
        ...doc,
        clips: doc.clips.map((clip) => clip.id === 'clip-wake'
          ? {
              ...clip,
              propertyTracks: [{
                targetKind: 'light' as const, targetId: 'spot-old', property: 'intensity',
                keys: [{ frame: 5, value }],
              }],
            }
          : clip),
      }
    }
    const requestFor = (extraParams: Record<string, unknown> = {}): CinematicPlanRequestInput => ({
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-old', socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        localPosition: { x: 0, y: 0, z: 2 },
        innerAngleDegrees: 6, outerAngleDegrees: 15, rangeMeters: 120,
        peakIntensity: 2.5, cueFrame: 10, ...extraParams,
      },
    })
    // Existing key frame 5 = 3 sits between the planned zero keys
    // (0 and cue-1): merged lane is nonzero at frames 5..8 even
    // though cue-1 itself samples zero.
    const blocked = planCinematicOperation(withExistingKey(3), 0, 'gen-1', requestFor())
    expect(blocked.status).toBe('blocked')
    expect(blocked.diff.conflicts.map((c) => c.code)).toContain('gate-failed')
    const gate = blocked.diff.conflicts.find((c) => c.code === 'gate-failed')!
    expect(gate.frame).toBe(5)
    expect(gate.message).toContain('merged intensity lane is nonzero')
    // Overwrite only replaces keys at planned frames; the surviving
    // intermediate key still breaks the gate.
    const overwritten = planCinematicOperation(withExistingKey(3), 0, 'gen-1', requestFor({ onConflict: 'overwrite' }))
    expect(overwritten.status).toBe('blocked')
    expect(overwritten.diff.conflicts.map((c) => c.code)).toContain('gate-failed')
    // Control: the same existing key at zero keeps the lane dark.
    const dark = planCinematicOperation(withExistingKey(0), 0, 'gen-1', requestFor())
    expect(dark.status).toBe('ready')
    expect(dark.diff.conflicts).toEqual([])
  })

  it('blocks cyclic aim, out-of-range beams and unknown lamps without allowCreate', () => {
    const cyclic = planCinematicOperation(spotlightDocument(), 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-new', allowCreate: true, socketNodeId: 'grp-pod', aimTargetNodeId: 'grp-pod',
        rangeMeters: 120, peakIntensity: 2, cueFrame: 10,
      },
    })
    expect(cyclic.status).toBe('blocked')
    expect(cyclic.diff.conflicts.map((c) => c.code)).toContain('cyclic-aim')

    const shortRange = planCinematicOperation(spotlightDocument(), 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-new', allowCreate: true, socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        rangeMeters: 5, peakIntensity: 2, cueFrame: 10,
      },
    })
    expect(shortRange.status).toBe('blocked')
    expect(shortRange.diff.conflicts.map((c) => c.code)).toContain('beam-out-of-range')

    const unknownLamp = planCinematicOperation(spotlightDocument(), 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-ghost', socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        rangeMeters: 120, peakIntensity: 2, cueFrame: 10,
      },
    })
    expect(unknownLamp.status).toBe('blocked')
    expect(unknownLamp.diff.conflicts.map((c) => c.code)).toContain('denied-target')
  })

  it('denies forged lamp/socket/aim commands in expansion validation and reconciles lamp ground truth', () => {
    const document = spotlightDocument()
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'attach-spotlight',
      nodeIds: ['grp-pod', 'part-panel'], range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-new', allowCreate: true, socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        localPosition: { x: 0, y: 0, z: 2 }, rangeMeters: 120, peakIntensity: 2, cueFrame: 10,
      },
    })
    expect(plan.status).toBe('ready')
    const definition = getCinematicOperation('attach-spotlight')
    expect(validateCinematicCommandExpansion(plan.commands, definition, plan)).toEqual([])
    const forged: unknown[] = [
      { type: 'attach-lamp', lampId: 'spot-new', parentNodeId: 'part-panel', preserveWorld: false },
      { type: 'create-lamp', lampId: 'spot-foreign', kind: 'spot', parentNodeId: 'grp-pod', aimTargetNodeId: 'part-panel' },
      { type: 'set-property-key', clipId: 'clip-wake', targetKind: 'material', targetId: 'mat-panel', property: 'intensity', frame: 0, value: 1 },
    ]
    const issues = validateCinematicCommandExpansion(forged, definition, plan)
    expect(issues.map((issue) => issue.code)).toEqual(['denied-target', 'denied-target', 'denied-target'])

    expect(reconcileCinematicPlanOutcome(document, plan, 0).status).toBe('not-applied')
    const { session, api } = setup(document)
    const planned = api.planCinematic!({
      sequenceId: 'clip-wake', operation: 'attach-spotlight', nodeIds: ['grp-pod', 'part-panel'],
      range: { startFrame: 0, endFrame: 240 },
      params: {
        lampId: 'spot-new', allowCreate: true, socketNodeId: 'grp-pod', aimTargetNodeId: 'part-panel',
        localPosition: { x: 0, y: 0, z: 2 }, rangeMeters: 120, peakIntensity: 2, cueFrame: 10,
      },
    })
    expect(api.executeCinematicPlan!({ handle: planned.plan!.handle }).ok).toBe(true)
    expect(reconcileCinematicPlanOutcome(session.document, plan, session.revision).status).toBe('applied')
  })
})

// ---------------------------------------------------------------------------
// F-I3-5 (lowpoly-modler-5pss.4.13): authoritative aim semantics for A5.
// R12's moving hotspot uses an authored fixed world aim on the travelling
// pod socket; dynamic aimTargetNodeId is explicit opt-in and is flagged
// when an R12-style walking hotspot is required.
// ---------------------------------------------------------------------------

describe('A5 fixed-world aim reproduces the R12 walking hotspot (F-I3-5)', () => {
  const SPOT = 'lamp-survey-spot-r12'
  const STEP4 = 'cin-stepped-bow-step-04'
  const POD = 'grp-craft-pod'
  const PANEL_GRID: Array<[number, number, number]> = (() => {
    const points: Array<[number, number, number]> = []
    for (let x = 15; x <= 33; x += 3) {
      for (let y = 9; y <= 19; y += 2.5) points.push([x, y, 60])
    }
    return points
  })()

  const fixedAimParams = {
    lampId: SPOT,
    allowCreate: true,
    socketNodeId: POD,
    aimMode: 'fixed-world',
    fixedAimAnchorNodeId: STEP4,
    fixedAimFrame: 360,
    localPosition: { x: 0, y: 0, z: 1.3 },
    innerAngleDegrees: 12,
    outerAngleDegrees: 35,
    rangeMeters: 80,
    peakIntensity: 3,
    cueFrame: 240,
    rampFrames: 0,
    sampleFrames: [240, 300, 360],
    minSocketTravelMeters: 5,
    expectWalkingHotspot: true,
    shadowEnabled: true,
    shadowWeight: 1,
  }

  const fixedAimRequest = (params: Record<string, unknown> = fixedAimParams): CinematicPlanRequestInput => ({
    generation: 'gen-1',
    revision: 0,
    sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
    operation: 'attach-spotlight',
    nodeIds: [POD, STEP4, 'cin-panel-flat'],
    range: { startFrame: 0, endFrame: 816 },
    params: { ...params },
  })

  const apiRequest = (params?: Record<string, unknown>): Record<string, unknown> => {
    const request: Record<string, unknown> = { ...fixedAimRequest(params) }
    delete request.generation
    delete request.revision
    return request
  }

  const nodeOf = (document: ProjectDocument, nodeId: string) => {
    const node = document.groups.find((entry) => entry.id === nodeId) ??
      document.parts.find((entry) => entry.id === nodeId)
    if (node === undefined) throw new Error(`missing node "${nodeId}"`)
    return node
  }

  const worldBox = (document: ProjectDocument, partId: string) => {
    const pos = new THREE.Vector3()
    const quat = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    createNodeWorldMatrix(nodeOf(document, partId), document).decompose(pos, quat, scale)
    return {
      centre: { x: pos.x, y: pos.y, z: pos.z },
      half: { x: Math.abs(scale.x) / 2, y: Math.abs(scale.y) / 2, z: Math.abs(scale.z) / 2 },
      quat: { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
    }
  }

  const castersFor = (document: ProjectDocument, partIds: readonly string[]): SpotShadowCaster[] =>
    partIds.map((partId) => {
      const box = worldBox(document, partId)
      return {
        id: partId,
        triangles: boxSpotShadowTriangles(
          [box.centre.x, box.centre.y, box.centre.z],
          [box.half.x, box.half.y, box.half.z],
          box.quat,
        ),
      }
    })

  const rgbSum = (diffuse: readonly number[]): number =>
    diffuse[0]! + diffuse[1]! + diffuse[2]!

  const rigAt = (document: ProjectDocument, frame: number) => {
    const clip = document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    return evaluateClipLightRig(document, clip, frame, {
      registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    })
  }

  const panelArgmax = (document: ProjectDocument, frame: number): [number, number, number] => {
    const slot = resolveTypedLights(rigAt(document, frame).worldRecords).locals.find((lamp) => lamp.id === SPOT)!
    let best = PANEL_GRID[0]!
    let bestEnergy = -1
    for (const point of PANEL_GRID) {
      const energy = rgbSum(evaluateTypedLocalLight(slot, { position: point, normal: [0, 0, 1] }).diffuse)
      if (energy > bestEnergy) {
        bestEnergy = energy
        best = point
      }
    }
    expect(bestEnergy).toBeGreaterThan(0)
    return best
  }

  it('authors one self-contained recipe reproducing R12 argmax (18,19)@240 -> (15,16.5)@300 and rib termination @360', () => {
    const document = createCinematicFixtureDocument('dressed')
    const before = JSON.stringify(document)
    const { session, api } = setup(document)
    const stamp = api.getInspectionStamp!()
    const request = fixedAimRequest()
    const plan = planCinematicOperation(document, 0, stamp.generation, {
      ...request,
      generation: stamp.generation,
    })
    expect(JSON.stringify(document)).toBe(before)
    expect(plan.status, JSON.stringify(plan.diff.conflicts)).toBe('ready')
    expect(plan.diff.conflicts).toEqual([])
    expect(plan.commands.map((command) => command.type)).toEqual([
      'create-lamp', 'set-property-key', 'set-property-key', 'set-property-key',
    ])
    const create = plan.commands[0] as unknown as Record<string, unknown>
    expect(create.aimTargetNodeId).toBeUndefined()
    expect(isFiniteQuaternionShape(create.rotation)).toBe(true)
    expect(create.shadowEnabled).toBe(true)
    expect(create.shadowWeight).toBe(1)
    expect(validateCinematicCommandExpansion(plan.commands, getCinematicOperation('attach-spotlight'), plan)).toEqual([])

    const planned = api.planCinematic!(apiRequest())
    expect(planned.plan?.digest, JSON.stringify(planned)).toBe(plan.digest)
    const executed = api.executeCinematicPlan!({ handle: planned.plan!.handle })
    expect(executed.ok, JSON.stringify(executed)).toBe(true)
    expect(session.revision).toBe(1)
    expect(reconcileCinematicPlanOutcome(session.document, planned.plan!, session.revision).status).toBe('applied')
    expect(session.document.parts.length).toBe(document.parts.length)
    expect(session.document.groups.length).toBe(document.groups.length)
    const lamp = documentTypedLights(session.document)[0]
    expect(lamp?.kind).toBe('spot')
    expect(lamp?.parentNodeId).toBe(POD)
    expect(lamp?.aimTargetNodeId).toBeUndefined()
    expect(lamp?.shadowEnabled).toBe(true)

    // Fixed world aim across the scan span, with the socket travelling.
    const entryAt = (frame: number) => rigAt(session.document, frame).lights.find((lamp) => lamp.id === SPOT)!
    const d240 = entryAt(240).direction!
    const d300 = entryAt(300).direction!
    const d360 = entryAt(360).direction!
    expect(d240).toEqual(d300)
    expect(d300).toEqual(d360)
    expect(entryAt(240).aiming).toBe(false)
    expect(entryAt(239).effectiveIntensity).toBe(0)
    expect(entryAt(240).effectiveIntensity).toBe(3)
    const s240 = entryAt(240).worldPosition!
    const s360 = entryAt(360).worldPosition!
    expect(Math.hypot(s360.x - s240.x, s360.y - s240.y, s360.z - s240.z)).toBeGreaterThan(5)

    // R12 panel-grid energy argmax pin and beam walking off the panel by 360.
    expect(panelArgmax(session.document, 240)).toEqual([18, 19, 60])
    expect(panelArgmax(session.document, 300)).toEqual([15, 16.5, 60])
    const rig360 = rigAt(session.document, 360)
    const slot360 = resolveTypedLights(rig360.worldRecords).locals.find((lamp) => lamp.id === SPOT)!
    const step4 = worldBox(session.document, STEP4)
    const stepFace: [number, number, number] = [step4.centre.x, step4.centre.y, step4.centre.z + step4.half.z]
    expect(rgbSum(evaluateTypedLocalLight(slot360, { position: stepFace, normal: [0, 0, 1] }).diffuse)).toBeGreaterThan(0)
    for (const point of PANEL_GRID) {
      expect(rgbSum(evaluateTypedLocalLight(slot360, { position: point, normal: [0, 0, 1] }).diffuse)).toBe(0)
    }

    // R08 rib termination on the same single recipe (no patch-lamp clone).
    const { plan: shadowPlan } = resolveSpotShadowPlan(
      resolveTypedLights(rig360.worldRecords).locals,
      shadowFlagsFromEvaluatedRig(rig360),
      { atlasSize: 128 },
    )
    expect(shadowPlan).not.toBeNull()
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, shadowPlan!.lamp, castersFor(session.document, [
      'cin-stepped-bow-step-01', 'cin-stepped-bow-step-02',
      'cin-stepped-bow-step-03', 'cin-stepped-bow-step-04',
    ]))
    const socket = entryAt(360).worldPosition!
    const dir = entryAt(360).direction!
    const tOcc = (58 - socket.z) / dir.z
    const occluded: [number, number, number] = [socket.x + dir.x * tOcc, socket.y + dir.y * tOcc, 58]
    expect(spotShadowVisibilityForPlan(atlas, shadowPlan!, { position: occluded, normal: [0, 0, 1] }).visibility).toBeLessThan(0.35)
    expect(spotShadowVisibilityForPlan(atlas, shadowPlan!, { position: stepFace, normal: [0, 0, 1] }).visibility).toBeGreaterThan(0.8)

    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('supports explicit fixedAimDirection and fixedAimRotation free-aim spellings', () => {
    const direction = { x: 0, y: -0.5435826886811514, z: -0.8393556222282486 }
    const zAxis = new THREE.Vector3(-direction.x, -direction.y, -direction.z)
    const xAxis = new THREE.Vector3(0, 1, 0).cross(zAxis).normalize()
    const yAxis = zAxis.clone().cross(xAxis).normalize()
    const q = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis),
    )
    const worldRotation = { x: q.x, y: q.y, z: q.z, w: q.w }
    const document = createCinematicFixtureDocument('dressed')
    for (const fixed of [
      { fixedAimDirection: direction },
      { fixedAimRotation: worldRotation },
    ]) {
      const plan = planCinematicOperation(document, 0, 'gen-1', fixedAimRequest({
        ...fixedAimParams,
        fixedAimAnchorNodeId: null,
        fixedAimFrame: null,
        ...fixed,
      }))
      expect(plan.status, JSON.stringify(plan.diff.conflicts)).toBe('ready')
      const { session, api } = setup(document)
      const directionPlan = api.planCinematic!(apiRequest({
        ...fixedAimParams,
        fixedAimAnchorNodeId: null,
        fixedAimFrame: null,
        ...fixed,
      }))
      expect(directionPlan.plan?.status, JSON.stringify(directionPlan)).toBe('ready')
      const executed = api.executeCinematicPlan!({ handle: directionPlan.plan!.handle })
      expect(executed.ok, JSON.stringify(executed)).toBe(true)
      expect(session.document.groups.find((g) => g.id === POD)).toBeDefined()
      const entry = rigAt(session.document, 300).lights.find((lamp) => lamp.id === SPOT)!
      expect(entry.direction!.y).toBeCloseTo(direction.y, 6)
      expect(entry.direction!.z).toBeCloseTo(direction.z, 6)
      expect(entry.aiming).toBe(false)
      expect(session.undo()).toBe(true)
      expect(JSON.stringify(session.document)).toBe(JSON.stringify(document))
    }
  })

  it('negative control: blocks dynamic aim with an actionable R12 divergence conflict', () => {
    const document = createCinematicFixtureDocument('dressed')
    const dynamicPlan = planCinematicOperation(document, 0, 'gen-1', fixedAimRequest({
      ...fixedAimParams,
      aimMode: 'dynamic',
      aimTargetNodeId: 'cin-panel-flat',
      fixedAimAnchorNodeId: null,
      fixedAimFrame: null,
      fixedAimDirection: null,
      fixedAimRotation: null,
    }))
    expect(dynamicPlan.status).toBe('blocked')
    expect(dynamicPlan.commands).toEqual([])
    const divergence = dynamicPlan.diff.conflicts.find((conflict) => conflict.code === 'aim-divergence')
    expect(divergence).toBeDefined()
    expect(divergence?.message).toContain('(18,19)@240 -> (15,16.5)@300')
    expect(divergence?.message).toContain('aimMode "fixed-world"')

    // Existing implicit dynamic aim without expectWalkingHotspot stays ready.
    const legacyDynamic = planCinematicOperation(document, 0, 'gen-1', fixedAimRequest({
      ...fixedAimParams,
      aimMode: undefined,
      aimTargetNodeId: 'cin-panel-flat',
      fixedAimAnchorNodeId: null,
      fixedAimFrame: null,
      fixedAimDirection: null,
      fixedAimRotation: null,
      expectWalkingHotspot: false,
      sampleFrames: [240, 300, 360],
    }))
    expect(legacyDynamic.status, JSON.stringify(legacyDynamic.diff.conflicts)).toBe('ready')
    expect(legacyDynamic.diff.conflicts).toEqual([])
    // Its hotspot stays pinned on the panel instead of walking as in R12.
    const { session, api } = setup(document)
    expect(api.executeCinematicPlan!({
      handle: api.planCinematic!(apiRequest({
        ...fixedAimParams,
        aimMode: undefined,
        aimTargetNodeId: 'cin-panel-flat',
        fixedAimAnchorNodeId: null,
        fixedAimFrame: null,
        fixedAimDirection: null,
        fixedAimRotation: null,
        expectWalkingHotspot: false,
      })).plan!.handle,
    }).ok).toBe(true)
    const d240 = rigAt(session.document, 240).lights.find((lamp) => lamp.id === SPOT)!.direction!
    const d300 = rigAt(session.document, 300).lights.find((lamp) => lamp.id === SPOT)!.direction!
    expect(d240).not.toEqual(d300)
    expect(session.undo()).toBe(true)
  })

  it('flags a static socket or rotating parent instead of silently diverging from R12', () => {
    const document = createCinematicFixtureDocument('dressed')
    const staticSocket = planCinematicOperation(document, 0, 'gen-1', fixedAimRequest({
      ...fixedAimParams,
      minSocketTravelMeters: 1000,
    }))
    expect(staticSocket.status).toBe('blocked')
    expect(staticSocket.diff.conflicts.map((conflict) => conflict.code)).toContain('beam-static')
    expect(staticSocket.diff.conflicts.find((conflict) => conflict.code === 'beam-static')?.message)
      .toContain('hotspot would not walk')

    // A rotating socket parent cannot hold a free local quaternion fixed
    // in world space; the plan must refuse rather than drift silently.
    const rotating = structuredClone(document)
    const craftTrack = rotating.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!.tracks[0]!
    craftTrack.keys = craftTrack.keys.map((key) => ({
      ...key,
      rotation: key.frame <= 240
        ? key.rotation
        : { x: 0, y: Math.sin((-Math.PI + (key.frame - 240) * 0.001) / 2), z: 0, w: Math.cos((-Math.PI + (key.frame - 240) * 0.001) / 2) },
    }))
    const drifting = planCinematicOperation(rotating, 0, 'gen-1', fixedAimRequest())
    expect(drifting.status).toBe('blocked')
    expect(drifting.diff.conflicts.map((conflict) => conflict.code)).toContain('beam-misaligned')
    expect(drifting.diff.conflicts.find((conflict) => conflict.code === 'beam-misaligned')?.message)
      .toContain('fixed world aim drifted')
  })

  it('pins fixed-world expansion against forged dynamic aim and missing authored rotation', () => {
    const document = createCinematicFixtureDocument('dressed')
    const plan = planCinematicOperation(document, 0, 'gen-1', fixedAimRequest())
    expect(plan.status).toBe('ready')
    const definition = getCinematicOperation('attach-spotlight')
    expect(validateCinematicCommandExpansion(plan.commands, definition, plan)).toEqual([])
    const forged: unknown[] = [
      { type: 'create-lamp', lampId: SPOT, kind: 'spot', parentNodeId: POD, aimTargetNodeId: 'cin-panel-flat' },
      { type: 'patch-lamp', lampId: SPOT, aimTargetNodeId: STEP4 },
    ]
    const issues = validateCinematicCommandExpansion(forged, definition, plan)
    expect(issues.map((issue) => issue.code)).toEqual([
      'denied-target', 'denied-command', 'denied-target', 'denied-command',
    ])
  })
})

function isFiniteQuaternionShape(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return ['x', 'y', 'z', 'w'].every((key) => typeof record[key] === 'number' && Number.isFinite(record[key])) &&
    Math.hypot(
      record.x as number, record.y as number, record.z as number, record.w as number,
    ) > 1e-9
}

describe('A5 create-light-flicker', () => {
  const relayNodeIds = Array.from({ length: 9 }, (_, i) => cinematicRelayGroupId(i + 1))
  const flickerParams = {
    startFrame: 456, staggerFrames: 4, durationFrames: 4, seed: 7,
    channel: 'emissiveStrength', finalState: 'on', onValue: 1, offValue: 0,
  }

  it('runs all nine fixture relays to a held final state with stagger, seek parity and one undo', () => {
    const document = createCinematicFixtureDocument()
    const request: CinematicPlanRequestInput = {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'create-light-flicker', nodeIds: relayNodeIds,
      range: { startFrame: 455, endFrame: 528 }, params: { ...flickerParams },
    }
    const plan = planCinematicOperation(document, 0, 'gen-1', request)
    const again = planCinematicOperation(document, 0, 'gen-1', request)
    expect(again.handle).toBe(plan.handle)
    expect(plan.status).toBe('ready')
    expect(plan.targetSet.materialIds).toEqual(
      Array.from({ length: 9 }, (_, i) => cinematicRelayMaterialId(i + 1)),
    )
    expect(plan.commands).toHaveLength(54)
    expect(plan.diff.tracks).toHaveLength(9)
    expect(plan.diff.sharedConsumers.every((entry) => entry.outsideSelectionPartIds.length === 0)).toBe(true)

    const { session, api } = setup(document)
    const partCount = session.document.parts.length
    const before = JSON.stringify(session.document)
    const planned = api.planCinematic!({
      sequenceId: CINEMATIC_FIXTURE_CLIP_ID, operation: 'create-light-flicker',
      nodeIds: relayNodeIds, range: { startFrame: 455, endFrame: 528 }, params: { ...flickerParams },
    })
    expect(api.executeCinematicPlan!({ handle: planned.plan!.handle }).ok).toBe(true)
    expect(session.document.parts).toHaveLength(partCount)
    expect(documentTypedLights(session.document)).toHaveLength(0)

    const clip = session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const strengthAt = (frame: number, relayIndex1Based: number): unknown => {
      const overlay = sampleClipProperties(session.document, clip, frame)
      return overlayPropertyValue(overlay, 'material', cinematicRelayMaterialId(relayIndex1Based), 'emissiveStrength')
    }
    for (let relay = 1; relay <= 9; relay += 1) {
      expect(strengthAt(455, relay), `relay ${relay} off before activation`).toBe(0)
      expect(strengthAt(528, relay), `relay ${relay} held on at final sample`).toBe(1)
      expect(strengthAt(816, relay), `relay ${relay} still held at clip end`).toBe(1)
    }
    // Stagger: relay 1 flashes at its start while relay 2 is still off.
    expect(strengthAt(456, 1)).toBe(1)
    expect(strengthAt(456, 2)).toBe(0)
    // Repeat + random seek parity over the full sampled overlay.
    const probe = [528, 455, 460, 492, 456, 700, 488]
    const snapshot = (frames: number[]) => frames.map((frame) => sampleClipProperties(session.document, clip, frame))
    expect(snapshot(probe)).toEqual(snapshot(probe))
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('rejects shared-material leakage by name and accepts only explicit confirmation', () => {
    const document = sharedRelayDocument()
    const base: CinematicPlanRequestInput = {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'create-light-flicker',
      nodeIds: ['grp-relay-a'], range: { startFrame: 9, endFrame: 50 },
      params: { startFrame: 10, staggerFrames: 0, durationFrames: 2, seed: 1 },
    }
    const blocked = planCinematicOperation(document, 0, 'gen-1', base)
    expect(blocked.status).toBe('blocked')
    expect(blocked.diff.conflicts.map((c) => c.code)).toContain('shared-consumer-outside-selection')
    expect(blocked.diff.sharedConsumers).toEqual([{
      materialId: 'mat-shared', consumerPartIds: ['part-relay-a', 'part-relay-b'],
      outsideSelectionPartIds: ['part-relay-b'], accepted: false,
    }])

    const confirmed = planCinematicOperation(document, 0, 'gen-1', {
      ...base, params: { ...(base.params as object), allowSharedConsumers: true },
    })
    expect(confirmed.status).toBe('ready')
    const named = planCinematicOperation(document, 0, 'gen-1', {
      ...base, params: { ...(base.params as object), consumerPartIds: ['part-relay-b'] },
    })
    expect(named.status).toBe('ready')
  })

  it('B3: owner descendants are not accepted consumers on the wake op', () => {
    // part-eye names group-root as owner; sibling part-other shares
    // mat-eye and sits under the same owner. Materials derive from
    // subject+targets only, so the sibling must stay outside.
    const owned = wakeDocument({ sharedConsumer: true })
    const eye = owned.parts.find((part) => part.id === 'part-eye')!
    eye.extras = {
      modlerCinematic: {
        version: 1, role: 'wake-eye', cueId: 'clip-wake', initialState: 'off', ownerId: 'group-root',
      },
    }
    const blocked = planCinematicOperation(owned, 0, 'gen-1', wakeRequest())
    expect(blocked.status).toBe('blocked')
    expect(blocked.diff.conflicts.map((c) => c.code)).toContain('shared-consumer-outside-selection')
    expect(blocked.diff.sharedConsumers[0].outsideSelectionPartIds).toEqual(['part-other'])
    // Without ownerId the same sibling is blocked too (kept behavior).
    const unowned = planCinematicOperation(wakeDocument({ sharedConsumer: true }), 0, 'gen-1', wakeRequest())
    expect(unowned.status).toBe('blocked')
    expect(unowned.diff.sharedConsumers[0].outsideSelectionPartIds).toEqual(['part-other'])
  })

  it('B3: owner descendants are not accepted consumers on the flicker op', () => {
    const document = sharedRelayDocument()
    const partA = document.parts.find((part) => part.id === 'part-relay-a')!
    partA.extras = {
      modlerCinematic: { version: 1, role: 'relay-lamp', ownerId: 'grp-root' },
    }
    const base: CinematicPlanRequestInput = {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'create-light-flicker',
      nodeIds: ['part-relay-a'], range: { startFrame: 9, endFrame: 50 },
      params: { startFrame: 10, staggerFrames: 0, durationFrames: 2, seed: 1 },
    }
    const blocked = planCinematicOperation(document, 0, 'gen-1', base)
    expect(blocked.status).toBe('blocked')
    expect(blocked.diff.conflicts.map((c) => c.code)).toContain('shared-consumer-outside-selection')
    expect(blocked.diff.sharedConsumers[0].outsideSelectionPartIds).toEqual(['part-relay-b'])
    // Explicit confirmation is the only way across.
    const confirmed = planCinematicOperation(document, 0, 'gen-1', {
      ...base, params: { ...(base.params as object), allowSharedConsumers: true },
    })
    expect(confirmed.status).toBe('ready')
  })

  it('accepts descendant consumers for a group subject on the wake op (no sideways leakage)', () => {
    const document = sharedRelayDocument()
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: 'clip-wake', operation: 'animate-material-property',
      nodeIds: ['grp-relay-a'],
      params: { values: [{ frame: 0, value: 0 }, { frame: 24, value: 1 }] },
    })
    // The second relay part consumes the same material but sits outside
    // the group, so the wake cue still blocks and names it.
    expect(plan.status).toBe('blocked')
    expect(plan.diff.sharedConsumers[0].outsideSelectionPartIds).toEqual(['part-relay-b'])
  })

  it('B2: blocks when a surviving existing relay key breaks the merged-lane hold', () => {
    const withExistingKeys = (keys: { frame: number; value: number }[]): ProjectDocument => {
      const doc = createCinematicFixtureDocument()
      return {
        ...doc,
        clips: doc.clips.map((clip) => clip.id === CINEMATIC_FIXTURE_CLIP_ID
          ? {
              ...clip,
              propertyTracks: [
                ...(clip.propertyTracks ?? []),
                {
                  targetKind: 'material' as const, targetId: cinematicRelayMaterialId(1),
                  property: 'emissiveStrength', keys,
                },
              ],
            }
          : clip),
      }
    }
    const request: CinematicPlanRequestInput = {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'create-light-flicker', nodeIds: relayNodeIds,
      range: { startFrame: 455, endFrame: 528 }, params: { ...flickerParams },
    }
    // Relay 1's planned final key is frame 460 (finalState on); the
    // surviving existing key at 520 = 0 makes the merged lane sample
    // 0 from 520 through the range end 528 (and clip end).
    const blocked = planCinematicOperation(withExistingKeys([{ frame: 520, value: 0 }]), 0, 'gen-1', request)
    expect(blocked.status).toBe('blocked')
    expect(blocked.diff.conflicts.map((c) => c.code)).toContain('final-state-not-held')
    const hold = blocked.diff.conflicts.find((c) => c.code === 'final-state-not-held')!
    expect(hold.targetId).toBe(cinematicRelayMaterialId(1))
    expect(hold.frame).toBe(520)
    expect(hold.message).toContain('merged lane')
    // Control: the same surviving key at the final value holds.
    const held = planCinematicOperation(withExistingKeys([{ frame: 520, value: 1 }]), 0, 'gen-1', request)
    expect(held.status).toBe('ready')
    expect(held.diff.conflicts).toEqual([])
    // Residual: a dip-return pair samples the final value at both
    // endpoints (range end 528 and clip end) while sitting at 0
    // across 500..509 — breakpoint sampling in [final, clipEnd]
    // catches the interior dip at frame 500.
    const dip = planCinematicOperation(
      withExistingKeys([{ frame: 500, value: 0 }, { frame: 510, value: 1 }]),
      0, 'gen-1', request,
    )
    expect(dip.status).toBe('blocked')
    expect(dip.diff.conflicts.map((c) => c.code)).toContain('final-state-not-held')
    const dipHold = dip.diff.conflicts.find((c) => c.code === 'final-state-not-held')!
    expect(dipHold.targetId).toBe(cinematicRelayMaterialId(1))
    expect(dipHold.frame).toBe(500)
  })

  it('reports oversized flicker with measured greedy splits that replan independently', () => {
    const document = createCinematicFixtureDocument()
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'create-light-flicker', nodeIds: relayNodeIds,
      range: { startFrame: 455, endFrame: 700 },
      params: { ...flickerParams, durationFrames: 20 },
    })
    expect(plan.status).toBe('oversized')
    expect(plan.costs.commandCount).toBe(198)
    expect(plan.splits.length).toBeGreaterThan(1)
    for (const split of plan.splits) {
      expect(split.commandCount).toBeLessThanOrEqual(CINEMATIC_PLAN_MAX_COMMANDS)
    }
    expect(plan.splits.reduce((sum, split) => sum + split.commandCount, 0)).toBe(198)
    const splitPlan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'create-light-flicker', nodeIds: relayNodeIds,
      range: { startFrame: 455, endFrame: 700 },
      params: { ...flickerParams, durationFrames: 20, materialIds: plan.splits[0].materialIds },
    })
    expect(splitPlan.status).toBe('ready')
    expect(splitPlan.commands).toHaveLength(plan.splits[0].commandCount)
  })
})

describe('A5 animate-material-property eye pulse (fixture)', () => {
  it('pulses the dormant eye core from black to a held pulse with seek parity', () => {
    const document = createCinematicFixtureDocument()
    const values = [
      { frame: 528, value: 0, easing: 'eased' as const },
      { frame: 552, value: 0.25, easing: 'eased' as const },
      { frame: 576, value: 1.4, easing: 'eased' as const },
      { frame: 600, value: 0.5, easing: 'eased' as const },
      { frame: 624, value: 1.1, easing: 'eased' as const },
    ]
    const { session, api } = setup(document)
    const planned = api.planCinematic!({
      sequenceId: CINEMATIC_FIXTURE_CLIP_ID, operation: 'animate-material-property',
      nodeIds: ['cin-eye-core'], params: { values },
    })
    expect(planned.plan?.status).toBe('ready')
    expect(api.executeCinematicPlan!({ handle: planned.plan!.handle }).ok).toBe(true)
    const clip = session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const strengthAt = (frame: number): unknown =>
      overlayPropertyValue(sampleClipProperties(session.document, clip, frame), 'material', 'mat-eye-core', 'emissiveStrength')
    expect(strengthAt(528)).toBe(0)
    expect(strengthAt(576)).toBe(1.4)
    expect(strengthAt(600)).toBe(0.5)
    expect(strengthAt(624)).toBe(1.1)
    expect(strengthAt(816)).toBe(1.1)
    const probe = [624, 528, 576, 700, 552]
    const snapshot = (frames: number[]) => frames.map((frame) => strengthAt(frame))
    expect(snapshot(probe)).toEqual(snapshot(probe))
    expect(session.undo()).toBe(true)
    expect(session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)?.propertyTracks).toBeUndefined()
  })

  it('blocks a group-wide eye wake that would leak into shared hull materials', () => {
    const document = createCinematicFixtureDocument()
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'animate-material-property', nodeIds: ['grp-eye'],
      params: { values: [{ frame: 528, value: 0 }, { frame: 624, value: 1 }] },
    })
    expect(plan.status).toBe('blocked')
    expect(plan.diff.conflicts.map((c) => c.code)).toContain('shared-consumer-outside-selection')
    expect(plan.diff.sharedConsumers.some((entry) => entry.outsideSelectionPartIds.length > 0)).toBe(true)
  })
})

describe('A5 animate-atmosphere', () => {
  const atmosphereParams = {
    scope: 'project', authorizeProjectSingleton: true,
    property: 'fogDensity', profile: 'retro-density',
    easing: 'eased',
    values: [
      { frame: 0, value: 0.01 },
      { frame: 240, value: 0.04 },
      { frame: 480, value: 0.09 },
    ],
  }

  function densityAt(document: ProjectDocument, frame: number): number {
    const clip = document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const overlay = sampleClipProperties(document, clip, frame, { registry: MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY })
    const merged = mergeOrderedFogOverlay(document.presentation?.orderedFog, overlay)
    return resolveOrderedFog(merged)!.density
  }

  it('ramps project fog density independent of global illumination, with seek parity and one undo', () => {
    const document = createCinematicFixtureDocument()
    const { session, api } = setup(document)
    const stamp = api.getInspectionStamp!()
    const plan = planCinematicOperation(document, 0, stamp.generation, {
      generation: stamp.generation, revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'animate-atmosphere', params: { ...atmosphereParams },
    })
    expect(plan.status).toBe('ready')
    expect(plan.request.range).toEqual({ startFrame: 0, endFrame: 480 })
    expect(plan.commands.every((c) => c.type === 'set-property-key')).toBe(true)
    expect(plan.diff.tracks).toEqual([{
      targetKind: 'project', targetId: 'project', property: 'fogDensity',
      inserts: [0, 240, 480], overwrites: [], unchanged: [], removals: [], existingKeyCount: 0,
    }])

    const partCount = session.document.parts.length
    const before = JSON.stringify(session.document)
    const clipBefore = session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const globalsBefore = evaluateClipLightRig(session.document, clipBefore, 480, {
      registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    }).globals
    const planned = api.planCinematic!({
      sequenceId: CINEMATIC_FIXTURE_CLIP_ID, operation: 'animate-atmosphere',
      params: { ...atmosphereParams },
    })
    expect(planned.plan?.digest).toBe(plan.digest)
    expect(api.executeCinematicPlan!({ handle: planned.plan!.handle }).ok).toBe(true)
    expect(session.document.parts).toHaveLength(partCount)
    // Lane-only: no presentation record materializes, no global changes.
    expect(session.document.presentation).toBeUndefined()
    const clipAfter = session.document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)!
    const globalsAfter = evaluateClipLightRig(session.document, clipAfter, 480, {
      registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    }).globals
    expect(globalsAfter).toEqual(globalsBefore)

    expect(densityAt(session.document, 0)).toBeCloseTo(0.01)
    expect(densityAt(session.document, 240)).toBeCloseTo(0.04)
    expect(densityAt(session.document, 480)).toBeCloseTo(0.09)
    // Eased segment: at frame 300 blend=.25 → smoothstep .15625.
    expect(densityAt(session.document, 300)).toBeCloseTo(0.04 + 0.05 * 0.15625)
    const probe = [480, 0, 300, 240, 816]
    const snapshot = (frames: number[]) => frames.map((frame) => densityAt(session.document, frame))
    expect(snapshot(probe)).toEqual(snapshot(probe))
    // Boundary pins (A5 repair): the session-validated document and
    // its manifest archive both accept the project fog lane, and the
    // lane survives an archive round trip with identical density.
    expect(validateProjectDocument(session.document)).toEqual([])
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(densityAt(reopened, 480)).toBeCloseTo(0.09)
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('rejects sky requests, unsupported controls/profiles/scopes and un-authorized globals by name', () => {
    const document = createCinematicFixtureDocument()
    const planWith = (params: Record<string, unknown>) => planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'animate-atmosphere', params,
    })
    const skyProfile = planWith({ ...atmosphereParams, profile: 'sky-beacon' })
    expect(skyProfile.status).toBe('blocked')
    expect(skyProfile.diff.conflicts.map((c) => c.code)).toContain('unsupported-sky-policy')
    expect(skyProfile.diff.conflicts[0]?.message).toContain('lowpoly-modler-5pss.3.12')

    const skyProperty = planWith({ ...atmosphereParams, profile: undefined, property: 'fogBackgroundPolicy' })
    expect(skyProperty.diff.conflicts.map((c) => c.code)).toContain('unsupported-sky-policy')

    const tint = planWith({ ...atmosphereParams, profile: undefined, property: 'fogTint' })
    expect(tint.status).toBe('blocked')
    expect(tint.diff.conflicts.map((c) => c.code)).toContain('unsupported-fog-control')
    expect(tint.diff.conflicts[0]?.message).toContain('fogTint')

    const volume = planWith({ ...atmosphereParams, scope: 'volume' })
    expect(volume.diff.conflicts.map((c) => c.code)).toContain('unsupported-volume-scope')

    const unauthorized = planWith({ ...atmosphereParams, authorizeProjectSingleton: undefined })
    expect(unauthorized.diff.conflicts.map((c) => c.code)).toContain('global-change-not-authorized')

    const unknownProfile = planWith({ ...atmosphereParams, profile: 'volumetric-xyz' })
    expect(unknownProfile.diff.conflicts.map((c) => c.code)).toContain('unsupported-profile')
    expect(unknownProfile.diff.conflicts[0]?.message).toContain('volumetric-xyz')
  })

  it('accepts project fog lanes in the DSL validator and rejects kind mismatches', () => {
    const ok = validateEditBatch({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-property-key', clipId: CINEMATIC_FIXTURE_CLIP_ID,
        targetKind: 'project', targetId: 'project', property: 'fogDensity',
        frame: 0, value: 0.05,
      }],
    })
    expect(ok).toEqual([])
    const mismatched = validateEditBatch({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-property-key', clipId: CINEMATIC_FIXTURE_CLIP_ID,
        targetKind: 'material', targetId: 'mat-eye-core', property: 'fogDensity',
        frame: 0, value: 0.05,
      }],
    })
    expect(mismatched.map((issue) => issue.code)).toContain('invalid-property-lane')
    const skyLane = validateEditBatch({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-property-key', clipId: CINEMATIC_FIXTURE_CLIP_ID,
        targetKind: 'project', targetId: 'project', property: 'fogBackgroundPolicy',
        frame: 0, value: 'sky',
      }],
    })
    expect(skyLane.map((issue) => issue.code)).toContain('invalid-property-lane')
  })

  it('denies forged atmosphere expansions targeting materials or globals', () => {
    const document = createCinematicFixtureDocument()
    const plan = planCinematicOperation(document, 0, 'gen-1', {
      generation: 'gen-1', revision: 0, sequenceId: CINEMATIC_FIXTURE_CLIP_ID,
      operation: 'animate-atmosphere', params: { ...atmosphereParams },
    })
    const definition = getCinematicOperation('animate-atmosphere')
    expect(validateCinematicCommandExpansion(plan.commands, definition, plan)).toEqual([])
    const forged: unknown[] = [
      { type: 'set-property-key', clipId: CINEMATIC_FIXTURE_CLIP_ID, targetKind: 'material', targetId: 'mat-eye-core', property: 'fogDensity', frame: 0, value: 0.1 },
      { type: 'set-property-key', clipId: CINEMATIC_FIXTURE_CLIP_ID, targetKind: 'project', targetId: 'project', property: 'fogTint', frame: 0, value: [1, 1, 1] },
      { type: 'set-presentation', background: [0, 0, 0] },
    ]
    expect(validateCinematicCommandExpansion(forged, definition, plan).map((issue) => issue.code)).toEqual([
      'denied-target', 'denied-property', 'denied-command',
    ])
  })
})

// ---------------------------------------------------------------------------
// A4: chase-to-pullback acceptance fixture (reverse thrust + 4 s insert @24/@60)
// ---------------------------------------------------------------------------

const A4_FPS = [24, 60] as const
const A4_CLIP_ID = 'clip-a4-flight'
const A4_SECONDS = 12

function a4Frame(fps: number, seconds: number): number {
  return Math.round(seconds * fps)
}

function createA4FixtureDocument(fps: 24 | 60): ProjectDocument {
  const root = createGroup({ id: 'grp-root', name: 'Root' })
  const craftGroup = createGroup({ id: 'grp-craft', name: 'Craft', parentGroupId: root.id })
  const craft = createPrimitivePart({
    id: 'part-craft', name: 'Craft', kind: 'box', parentGroupId: craftGroup.id,
    transform: {
      position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT },
      scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
    },
  })
  craft.extras = {
    modlerCinematic: { version: 1, role: 'hero-craft', semanticId: 'craft', targetIds: ['part-beacon'], cueId: 'cue-entry' },
  }
  const beacon = createPrimitivePart({
    id: 'part-beacon', name: 'Beacon', kind: 'box', parentGroupId: root.id,
    transform: {
      position: { x: 0, y: 2, z: 40 }, rotation: { ...IDENTITY_QUAT },
      scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
    },
  })
  beacon.extras = {
    modlerCinematic: { version: 1, role: 'scan-beacon', semanticId: 'beacon', cueId: 'cue-entry' },
  }
  const excluded = createPrimitivePart({
    id: 'part-excluded', name: 'Excluded', kind: 'box', parentGroupId: root.id,
    transform: {
      position: { x: 20, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT },
      scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
    },
  })
  const endFrame = a4Frame(fps, A4_SECONDS)
  const frame = (seconds: number): number => a4Frame(fps, seconds)
  return createLamp(createProject({
    id: 'project-a4-flight',
    groups: [root, craftGroup],
    parts: [craft, beacon, excluded],
    materials: [{ id: 'mat-eye', name: 'Eye', color: [20, 20, 20, 255] }],
    cameras: [
      { id: 'cam-chase', name: 'Chase', position: { x: 0, y: 4, z: -10 }, target: { x: 0, y: 0, z: 0 }, fovDegrees: 50 },
      { id: 'cam-pullback', name: 'Pullback', position: { x: 8, y: 6, z: -16 }, target: { x: 0, y: 0, z: 0 }, fovDegrees: 42 },
    ],
    clips: [
      {
        id: 'clip-nested', name: 'Nested', fps, endFrame: frame(2), loop: false, tracks: [],
        markers: [{ id: 'cue-nested', name: 'Nested cue', frame: frame(1) }],
      },
      {
        id: A4_CLIP_ID, name: 'Chase to pullback', fps, endFrame, loop: false,
        tracks: [
          {
            nodeId: 'part-craft',
            keys: [
              { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
              { frame: endFrame, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
            ],
          },
          {
            nodeId: 'part-excluded',
            keys: [
              { frame: 0, position: { x: 20, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
              { frame: endFrame, position: { x: 20, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
            ],
          },
        ],
        cameraCuts: [
          { id: 'cut-entry', cameraId: 'cam-chase', frame: 0 },
          { id: 'cut-pullback', cameraId: 'cam-pullback', frame: frame(6) },
        ],
        markers: [
          { id: 'cue-entry', name: 'Entry', frame: 0 },
          { id: 'cue-chase', name: 'Chase', frame: frame(2) },
          { id: 'cue-pullback', name: 'Pullback', frame: frame(6) },
          { id: 'cue-hold', name: 'Hold', frame: frame(10) },
        ],
        propertyTracks: [{
          targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength',
          keys: [{ frame: frame(2), value: 0 }, { frame: frame(6), value: 2.5 }],
        }],
        instances: [{
          id: 'inst-nested', sourceClipId: 'clip-nested', startFrame: frame(3),
          trimInFrame: 0, trimOutFrame: frame(2), repeatCount: 1,
        }],
      },
    ],
  }), {
    lampId: 'lamp-craft', kind: 'spot', parentNodeId: 'part-craft',
    position: { x: 0, y: 1, z: 0 }, aimTargetNodeId: 'part-beacon',
    enabled: true, intensity: 2, range: 60, innerAngleDegrees: 10, outerAngleDegrees: 25,
  })
}

function a4Setup(document: ProjectDocument = createA4FixtureDocument(24), lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function a4PlanRequest(
  operation: string,
  role: string,
  params: Record<string, unknown>,
  extra: Partial<CinematicPlanRequestInput> = {},
): CinematicPlanRequestInput {
  return {
    generation: 'gen-a4', revision: 0, sequenceId: A4_CLIP_ID,
    operation, role,
    ...(operation === 'retime-sequence' ? {} : { nodeIds: ['part-craft'] }),
    params, ...extra,
  }
}

/** Plan through the live API so the short-lived store owns the handle. */
function a4LivePlan(api: LiveEditorApi, input: CinematicPlanRequestInput) {
  const planned = api.planCinematic!(input)
  expect(planned.ok, planned.message).toBe(true)
  return planned.plan!
}

const A4_FLIGHT_POINTS = [
  { x: 0, y: 0, z: 0 },
  { x: 0, y: 1, z: 10 },
  { x: 2, y: 2, z: 20 },
  { x: 0, y: 0, z: 30 },
]

describe('A4 create-flight-path', () => {
  for (const fps of A4_FPS) {
    it(`creates an editable reverse-thrust Bezier route + path constraint with facing separated from travel at ${fps} fps (one undo, no proxy parts)`, () => {
      const document = createA4FixtureDocument(fps)
      const { session, api } = a4Setup(document)
      const stamp = api.getInspectionStamp!()
      const before = JSON.stringify(session.committedDocument)
      const plan = a4LivePlan(api, a4PlanRequest(
        'create-flight-path', 'animation',
        {
          subjectNodeId: 'part-craft',
          points: A4_FLIGHT_POINTS,
          durationSeconds: 4,
          facingAxis: '+z',
          velocityMode: 'reverse-thrust',
          reverseThrustSeconds: 1,
        },
        { generation: stamp.generation },
      ))
      expect(plan.status).toBe('ready')
      expect(plan.diff.conflicts).toEqual([])
      expect(plan.diff.targetDiff?.durationFrames).toBe(4 * fps)
      expect(plan.diff.targetDiff?.reverseThrust).toEqual({
        startFrame: 3 * fps, endFrame: 4 * fps, distanceMeters: expect.any(Number),
      })
      expect(plan.diff.targetDiff?.beamDiagnostics.length).toBeGreaterThan(0)
      expect(validateCinematicCommandExpansion(plan.commands, getCinematicOperation('create-flight-path'), plan)).toEqual([])
      const executed = api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest })
      expect(executed.ok, executed.message ?? '').toBe(true)
      expect(session.revision).toBe(1)
      expect(JSON.stringify(document)).toBe(before)
      expect(session.document.parts.length).toBe(document.parts.length) // no hidden proxy parts
      const route = session.document.bezierRoutes![0]
      const constraint = session.document.pathConstraints![0]
      expect(route.anchors.map((anchor) => anchor.position)).toEqual(A4_FLIGHT_POINTS)
      expect(route.distanceCurve).toHaveLength(3)
      expect(route.distanceCurve![2].distanceMeters).toBeLessThan(route.distanceCurve![1].distanceMeters)
      expect(constraint.subjectId).toBe('part-craft')
      expect(constraint.forwardAxis).toBe('+z')
      expect(constraint.attitude).toBe('path')
      expect(constraint.pathEndFrame).toBe(4 * fps)
      const samples = plan.diff.targetDiff!.pathSamples
      expect(samples.some((sample) => sample.speedMetersPerSecond < 0)).toBe(true) // reverse thrust
      expect(samples.some((sample) => sample.speedMetersPerSecond > 0)).toBe(true) // outbound travel
      expect(samples.every((sample) => sample.stationary || sample.forward.z >= 0)).toBe(true)
      expect(reconcileCinematicPlanOutcome(session.committedDocument, plan, session.revision).status).toBe('applied')
      expect(session.undo()).toBe(true)
      expect(JSON.stringify(session.document)).toBe(before)
    })
  }

  it('rejects degenerate spans, duplicate subjects and A1-unselected subjects atomically', () => {
    const document = createA4FixtureDocument(24)
    const degenerate = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('create-flight-path', 'animation', {
      subjectNodeId: 'part-craft',
      points: [{ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }],
      durationSeconds: 4,
    }))
    expect(degenerate.status).toBe('blocked')
    expect(degenerate.diff.conflicts.map((conflict) => conflict.code)).toContain('degenerate-span')
    expect(degenerate.commands).toEqual([])

    const outside = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('create-flight-path', 'animation', {
      subjectNodeId: 'part-excluded',
      points: A4_FLIGHT_POINTS,
      durationSeconds: 4,
    }))
    expect(outside.status).toBe('blocked')
    expect(outside.diff.conflicts.map((conflict) => conflict.code)).toContain('denied-target')

    const existingConstraint: ProjectDocument = {
      ...document,
      bezierRoutes: [{
        version: 1, id: 'existing-route', name: 'Existing', closed: false, space: 'world',
        anchors: [
          { id: 'a0', position: { x: 0, y: 0, z: 0 }, handleIn: { x: 0, y: 0, z: 0 }, handleOut: { x: 0, y: 0, z: 1 } },
          { id: 'a1', position: { x: 0, y: 0, z: 10 }, handleIn: { x: 0, y: 0, z: 9 }, handleOut: { x: 0, y: 0, z: 10 } },
        ],
      }],
      pathConstraints: [{
        version: 1, id: 'existing-flight', subjectId: 'part-craft',
        clipId: A4_CLIP_ID, pathRouteId: 'existing-route', attitude: 'path',
      }],
    }
    const duplicate = planCinematicOperation(existingConstraint, 0, 'gen-a4', a4PlanRequest('create-flight-path', 'animation', {
      subjectNodeId: 'part-craft', points: A4_FLIGHT_POINTS, durationSeconds: 4,
    }))
    expect(duplicate.status).toBe('blocked')
    expect(duplicate.diff.conflicts.map((conflict) => conflict.code)).toContain('duplicate-subject')
  })
})

describe('A4 bind-camera-to-subject', () => {
  it('previews chase-to-pullback composition and seam, reports authored-key collisions and executes under cinematographer (one undo)', () => {
    const document = createA4FixtureDocument(24)
    const { session, api } = a4Setup(document)
    const stamp = api.getInspectionStamp!()
    const before = JSON.stringify(session.committedDocument)
    const request = a4PlanRequest('bind-camera-to-subject', 'cinematographer', {
      cameraId: 'cam-chase',
      subjectNodeId: 'part-craft',
      profile: 'chase',
      offsetSpace: 'subject-local',
      lens: { kind: 'fixed', fovDegrees: 52 },
      blendInterval: { startFrame: 0, endFrame: 48 },
      pullbackCameraId: 'cam-pullback',
      sampleFrames: [0, 24, 48],
    }, { generation: stamp.generation, range: { startFrame: 0, endFrame: 48 } })
    const sdProposal = a4LivePlan(api, { ...request, role: 'sequence-director' })
    expect(sdProposal.diff.outOfScopeProposals).toEqual([{
      operation: 'bind-camera-to-subject', ownerRole: 'cinematographer',
      requestingRole: 'sequence-director', authorizedRoles: ['cinematographer'],
    }])
    const executedAsSD = api.executeCinematicPlan!({ handle: sdProposal.handle })
    expect(executedAsSD.code).toBe('denied-role')

    const plan = a4LivePlan(api, request)
    expect(plan.status).toBe('ready')
    expect(plan.diff.cameraDiff?.poses.length).toBe(3)
    expect(plan.diff.cameraDiff?.seam.length).toBeGreaterThan(1)
    expect(plan.diff.cameraDiff?.seam[0].projection).toBe('perspective')
    expect(validateCinematicCommandExpansion(plan.commands, getCinematicOperation('bind-camera-to-subject'), plan)).toEqual([])
    const executed = api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest, role: 'cinematographer' })
    expect(executed.ok).toBe(true)
    expect(session.document.cameraRigs).toHaveLength(1)
    expect(session.document.cameraRigs![0].profile).toBe('chase')
    expect(session.document.cameraRigs![0].cameraId).toBe('cam-chase')
    expect(reconcileCinematicPlanOutcome(session.committedDocument, plan, session.revision).status).toBe('applied')
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('reports authored camera-key collisions and rejects unsupported rigs/offset spaces with capability feedback', () => {
    const document = createA4FixtureDocument(24)
    const withKeys: ProjectDocument = {
      ...document,
      clips: [{
        ...document.clips[1],
        cameraTracks: [{
          cameraId: 'cam-chase',
          keys: [{ frame: 12, eye: { x: 0, y: 3, z: -9 }, rotation: { ...IDENTITY_QUAT }, fovDegrees: 50, focus: 9 }],
        }],
      }, document.clips[0]],
    }
    const collision = planCinematicOperation(withKeys, 0, 'gen-a4', a4PlanRequest('bind-camera-to-subject', 'cinematographer', {
      cameraId: 'cam-chase', subjectNodeId: 'part-craft', profile: 'chase',
      blendInterval: { startFrame: 0, endFrame: 48 },
      bake: true,
    }))
    expect(collision.status).toBe('blocked')
    expect(collision.diff.cameraDiff?.keyCollisions.length).toBeGreaterThan(0)
    expect(collision.diff.conflicts.map((conflict) => conflict.code)).toContain('camera-key-collision')

    for (const [profile, space, code] of [
      ['orbit', 'subject-local', 'unsupported-rig'],
      ['chase', 'world', 'unsupported-offset-space'],
    ] as const) {
      const plan = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('bind-camera-to-subject', 'cinematographer', {
        cameraId: 'cam-chase', subjectNodeId: 'part-craft', profile, offsetSpace: space,
        blendInterval: { startFrame: 0, endFrame: 48 },
      }))
      expect(plan.status, profile).toBe('blocked')
      expect(plan.diff.conflicts.map((conflict) => conflict.code)).toContain(code)
      expect(plan.diff.conflicts[0].message).toContain('cinematographer')
      expect(plan.diff.conflicts[0].message).toContain('create-camera-rig')
      expect(plan.commands).toEqual([])
    }
  })
})

describe('A4 retime-sequence', () => {
  for (const fps of A4_FPS) {
    it(`inserts exactly 4 s (+${4 * fps} frames) at ${fps} fps with linked cues/cuts/nested mappings and byte-identical excluded lanes`, () => {
      const document = createA4FixtureDocument(fps)
      const { session, api } = a4Setup(document)
      const stamp = api.getInspectionStamp!()
      const before = JSON.stringify(session.committedDocument)
      const protectedLanes = ['pose:part-excluded', 'property:material:mat-eye:emissiveStrength']
      const plan = a4LivePlan(api, a4PlanRequest('retime-sequence', 'sequence-director', {
        durationDeltaSeconds: 4,
        rippleScope: 'selected',
        protectedLanes,
        operationKind: 'insert-gap',
        atFrame: 2 * fps,
      }, { generation: stamp.generation, range: { startFrame: 0, endFrame: 12 * fps } }))
      expect(plan.status, plan.diff.conflicts.map((conflict) => conflict.message).join(' | ')).toBe('ready')
      expect(plan.diff.timeDiff?.durationDeltaFrames).toBe(4 * fps)
      expect(plan.diff.timeDiff?.after?.endFrame).toBe(16 * fps)
      expect(plan.diff.timeDiff?.linkedCues.map((cue) => [cue.id, cue.beforeFrame, cue.afterFrame])).toEqual([
        ['cue-entry', 0, 0],
        ['cue-chase', 2 * fps, 6 * fps],
        ['cue-pullback', 6 * fps, 10 * fps],
        ['cue-hold', 10 * fps, 14 * fps],
      ])
      expect(plan.diff.timeDiff?.cuts.map((cut) => [cut.id, cut.beforeFrame, cut.afterFrame])).toEqual([
        ['cut-entry', 0, 0],
        ['cut-pullback', 6 * fps, 10 * fps],
      ])
      expect(plan.diff.timeDiff?.nestedMappings).toHaveLength(1)
      expect(plan.diff.timeDiff?.nestedMappings[0].beforeStartFrame).toBe(3 * fps)
      expect(plan.diff.timeDiff?.nestedMappings[0].afterStartFrame).toBe(7 * fps)
      expect(plan.diff.timeDiff?.nestedMappings[0].beforeSourceFrame).toBe(1)
      expect(plan.diff.timeDiff?.nestedMappings[0].afterSourceFrame).toBe(1)
      expect(plan.diff.timeDiff?.untouchedLaneIds).toEqual(expect.arrayContaining(protectedLanes))
      expect(validateCinematicCommandExpansion(plan.commands, getCinematicOperation('retime-sequence'), plan)).toEqual([])
      const executed = api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest })
      expect(executed.ok).toBe(true)
      expect(session.revision).toBe(1)
      expect(JSON.stringify(document)).toBe(before) // pure planner
      const nextClip = session.document.clips.find((clip) => clip.id === A4_CLIP_ID)!
      expect(nextClip.endFrame).toBe(16 * fps)
      expect(nextClip.markers?.find((marker) => marker.id === 'cue-pullback')?.frame).toBe(10 * fps)
      expect(nextClip.cameraCuts?.find((cut) => cut.id === 'cut-pullback')?.frame).toBe(10 * fps)
      expect(nextClip.instances?.[0].startFrame).toBe(7 * fps)
      for (const laneId of protectedLanes) {
        const beforeLane = document.clips[1].propertyTracks?.find((lane) => `${lane.targetKind}:${lane.targetId}:${lane.property}` === laneId)
          ?? document.clips[1].tracks.find((track) => `pose:${track.nodeId}` === laneId)
        const afterLane = nextClip.propertyTracks?.find((lane) => `${lane.targetKind}:${lane.targetId}:${lane.property}` === laneId)
          ?? nextClip.tracks.find((track) => `pose:${track.nodeId}` === laneId)
        expect(JSON.stringify(afterLane)).toBe(JSON.stringify(beforeLane))
      }
      expect(reconcileCinematicPlanOutcome(session.committedDocument, plan, session.revision).status).toBe('applied')
      expect(session.undo()).toBe(true)
      expect(JSON.stringify(session.document)).toBe(before)
    })
  }

  it('rejects unrepresentable nested key collisions atomically and protects locked lanes', () => {
    const fps = 24
    const document = createA4FixtureDocument(fps)
    // An inserted gap inside the nested instance span [72, 120) bends the
    // mapping across the instance; M07 cannot represent that with one rate.
    const crossing = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('retime-sequence', 'sequence-director', {
      durationDeltaSeconds: 4, rippleScope: 'all', operationKind: 'insert-gap', atFrame: 4 * fps,
    }))
    expect(crossing.status, crossing.diff.conflicts.map((conflict) => conflict.code).join(',')).toBe('blocked')
    expect(crossing.diff.conflicts.map((conflict) => conflict.code)).toContain('retime-remap-apply-failed')
    expect(crossing.diff.conflicts[0].message).toContain('crossed by a remap boundary')
    expect(crossing.commands).toEqual([])

    const locked = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('retime-sequence', 'sequence-director', {
      durationDeltaSeconds: 4, rippleScope: 'all', protectedLanes: ['pose:part-excluded'], atFrame: 2 * fps,
    }))
    expect(locked.status).toBe('blocked')
    expect(locked.diff.conflicts.map((conflict) => conflict.code)).toContain('retime-locked-dependency')
    expect(locked.commands).toEqual([])
  })

  it('denies forged A4 expansions (foreign targets, raw batches and nested commands) and routes proposal-only work to owners', () => {
    const document = createA4FixtureDocument(24)
    const flight = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('create-flight-path', 'animation', {
      subjectNodeId: 'part-craft', points: A4_FLIGHT_POINTS, durationSeconds: 4,
    }))
    const flightDef = getCinematicOperation('create-flight-path')
    expect(validateCinematicCommandExpansion(flight.commands, flightDef, flight)).toEqual([])
    expect(validateCinematicCommandExpansion([{
      type: 'create-path-constraint',
      constraint: { version: 1, id: 'flight-constraint-part-craft', subjectId: 'part-excluded', clipId: 'clip-other', pathRouteId: 'forged-route' },
    }], flightDef, flight).map((issue) => issue.code)).toEqual(['denied-target', 'denied-target', 'denied-target'])
    expect(validateCinematicCommandExpansion([{
      type: 'create-bezier-route',
      route: { id: 'flight-route-part-craft', commands: [{ type: 'add-part' }] },
    }], flightDef, flight).map((issue) => issue.code)).toContain('denied-nested-command')

    const bind = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('bind-camera-to-subject', 'cinematographer', {
      cameraId: 'cam-chase', subjectNodeId: 'part-craft', profile: 'shoulder',
      blendInterval: { startFrame: 0, endFrame: 48 },
    }))
    const bindDef = getCinematicOperation('bind-camera-to-subject')
    expect(bind.status).toBe('ready')
    expect(validateCinematicCommandExpansion(bind.commands, bindDef, bind)).toEqual([])
    expect(validateCinematicCommandExpansion([{
      type: 'bake-camera-rig', rigId: 'forged-rig', clipId: 'clip-other',
    }], bindDef, bind).map((issue) => issue.code)).toEqual(['denied-target', 'denied-target'])

    const retime = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('retime-sequence', 'sequence-director', {
      durationDeltaSeconds: 4, rippleScope: 'selected',
      protectedLanes: ['pose:part-excluded'], atFrame: 2 * 24,
    }))
    const retimeDef = getCinematicOperation('retime-sequence')
    expect(validateCinematicCommandExpansion(retime.commands, retimeDef, retime)).toEqual([])
    expect(validateCinematicCommandExpansion([{
      type: 'remap-clip-time', clipId: 'clip-other',
      operation: { kind: 'insert-gap', atFrame: 0, durationFrames: 96 }, scope: { kind: 'all' },
    }], retimeDef, retime).map((issue) => issue.code)).toEqual(['denied-target', 'denied-command', 'denied-command'])

    // Out-of-scope proposals are reported with the owning role, never executed by SD.
    const sdFlight = planCinematicOperation(document, 0, 'gen-a4', a4PlanRequest('create-flight-path', 'sequence-director', {
      subjectNodeId: 'part-craft', points: A4_FLIGHT_POINTS, durationSeconds: 4,
    }))
    expect(sdFlight.diff.outOfScopeProposals).toEqual([{
      operation: 'create-flight-path', ownerRole: 'animation',
      requestingRole: 'sequence-director', authorizedRoles: ['animation'],
    }])
    expect(() => getCinematicOperation('generate-surface-details').plan).not.toThrow()
    expect(getCinematicOperation('generate-surface-details').available).toBe(false)
  })
})
