import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'
import LightingPanel from '../ui/LightingPanel'
import { resolveLightingControlValues } from '../ui/lightingControls'
import { EditorSession } from './session'
import { createPartViewState } from './editability'
import { createLiveEditorApi, type LiveEditorApi } from '../scripting/liveEditorApi'
import { DocumentScene } from '../viewport/sceneObjects'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { sampleClipPose } from './animationPose'
import { resolveClipTracks } from './animationPose'
import type { AnimationClip } from './animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import { pruneTypedLightsForDeletedNodes } from './typedLights'
import {
  activeLocalTypedLightCount,
  documentTypedLights,
} from './typedLights'
import { evaluateClipLightRig, evaluateLightRig } from './lightEvaluation'
import {
  aimLamp,
  createLampPanelHandlers,
  attachLamp,
  buildLampInspection,
  convertLegacyLamp,
  createLamp,
  deleteLightPropertyKey,
  deleteLightPropertyTrack,
  lampPatchFromPreset,
  normalizeLampColor,
  patchLamp,
  removeLamp,
  replaceLightPropertyKeys,
  setLightPropertyKey,
} from './lampAuthoring'

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function groupWith(
  id: string,
  overrides: Partial<{
    parentGroupId: string | null
    position: Vec3
    rotation: Quaternion
    scale: Vec3
  }> = {},
) {
  return createGroup({
    id,
    name: id,
    parentGroupId: overrides.parentGroupId ?? null,
    transform: {
      ...createIdentityTransform(),
      ...(overrides.position === undefined ? {} : { position: overrides.position }),
      ...(overrides.rotation === undefined ? {} : { rotation: overrides.rotation }),
      ...(overrides.scale === undefined ? {} : { scale: overrides.scale }),
    },
  })
}

function partWith(id: string, parentGroupId: string | null, position: Vec3 = { x: 0, y: 0, z: 0 }) {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: { ...createIdentityTransform(), position },
  })
}

/** Pod fixture: vessel group + hull part + a world aim plate. */
function podDocument(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  const pod = groupWith('grp-pod', {
    position: { x: 1, y: 2, z: 3 },
    rotation: rotY(30),
  })
  const hull = partWith('part-hull', 'grp-pod', { x: 0, y: 0, z: 0 })
  const plate = partWith('part-plate', null, { x: 0, y: 0, z: 10 })
  return createProject({
    groups: [pod],
    parts: [hull, plate],
    clips: [
      {
        id: 'clip-chase',
        name: 'Chase',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'grp-pod',
            keys: [
              { frame: 0, position: { x: 1, y: 2, z: 3 }, rotation: rotY(30) },
              { frame: 24, position: { x: 11, y: 2, z: 3 }, rotation: rotY(30) },
            ],
          },
        ],
      },
    ],
    ...overrides,
  })
}

function entryOf(document: ProjectDocument, lampId: string, frame?: number) {
  const rig =
    frame === undefined
      ? evaluateLightRig(document)
      : evaluateClipLightRig(
          document,
          document.clips.find((clip) => clip.id === 'clip-chase') as AnimationClip,
          frame,
        )
  return rig.lights.find((entry) => entry.id === lampId)!
}

function expectVecClose(actual: Vec3 | null, expected: Vec3, digits = 5): void {
  expect(actual).not.toBeNull()
  expect(actual!.x).toBeCloseTo(expected.x, digits)
  expect(actual!.y).toBeCloseTo(expected.y, digits)
  expect(actual!.z).toBeCloseTo(expected.z, digits)
}

function forwardOf(rotation: Quaternion): Vec3 {
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(
    new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
  )
  return { x: forward.x, y: forward.y, z: forward.z }
}

describe('lampAuthoring create/attach/aim', () => {
  it('creates a parented searchlight with world-preserving placement', () => {
    const document = podDocument()
    const worldPosition = { x: 5, y: 3, z: 5 }
    const worldRotation = rotY(-20)
    const next = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      preserveWorld: true,
      worldPosition,
      worldRotation,
      name: 'Searchlight',
    })
    expect(documentTypedLights(document)).toHaveLength(0)
    const lamp = documentTypedLights(next).find((entry) => entry.id === 'lamp-search')!
    expect(lamp.kind).toBe('spot')
    expect(lamp.parentNodeId).toBe('grp-pod')
    const entry = entryOf(next, 'lamp-search')
    expect(entry.worldPoseResolved).toBe(true)
    expectVecClose(entry.worldPosition, worldPosition)
    expectVecClose(entry.direction, forwardOf(worldRotation))
    // Searchlight defaults ride the record.
    expect(lamp.kind === 'spot' && lamp.innerAngleDegrees).toBe(12)
    expect(lamp.kind === 'spot' && lamp.outerAngleDegrees).toBe(30)
  })

  it('rejects world-preserving creation under a singular parent', () => {
    const document = podDocument()
    const singular = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'grp-pod'
          ? { ...group, scale: { x: 0, y: 1, z: 1 } }
          : group,
      ),
    } as ProjectDocument
    expect(() =>
      createLamp(singular, {
        kind: 'spot',
        parentNodeId: 'grp-pod',
        preserveWorld: true,
        worldPosition: { x: 1, y: 1, z: 1 },
      }),
    ).toThrow(/singular/)
    expect(documentTypedLights(singular)).toHaveLength(0)
  })

  it('attaches preserving world pose, then travels with the pod through the chase with no lamp keys', () => {
    const document = podDocument()
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      worldPosition: { x: 2, y: 1, z: 0 },
      worldRotation: rotY(45),
    })
    const attached = attachLamp(created, 'lamp-search', 'grp-pod')
    const rest = entryOf(attached, 'lamp-search')
    expectVecClose(rest.worldPosition, { x: 2, y: 1, z: 0 })
    expectVecClose(rest.direction, forwardOf(rotY(45)))

    // The chase clip keys only the pod group — never the lamp.
    const clip = attached.clips[0]!
    expect(clip.tracks.map((track) => track.nodeId)).toEqual(['grp-pod'])
    const arrived = entryOf(attached, 'lamp-search', 24)
    // Pod translated +10 in x (authored space); lamp follows rigidly.
    expectVecClose(arrived.worldPosition, { x: 12, y: 1, z: 0 })
    expectVecClose(arrived.direction, forwardOf(rotY(45)))
    expect(arrived.worldPosition!.x - rest.worldPosition!.x).toBeCloseTo(10, 5)
  })

  it('aims at a target node and rejects aiming at the parent', () => {
    const document = podDocument()
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
    })
    const aimed = aimLamp(created, 'lamp-search', 'part-plate')
    const entry = entryOf(aimed, 'lamp-search')
    expect(entry.aiming).toBe(true)
    expectVecClose(entry.aimPoint, { x: 0, y: 0, z: 10 })
    const toAim = {
      x: 0 - entry.worldPosition!.x,
      y: 0 - entry.worldPosition!.y,
      z: 10 - entry.worldPosition!.z,
    }
    const length = Math.hypot(toAim.x, toAim.y, toAim.z)
    expectVecClose(entry.direction, {
      x: toAim.x / length,
      y: toAim.y / length,
      z: toAim.z / length,
    })
    expect(() => aimLamp(created, 'lamp-search', 'grp-pod')).toThrow(/parent|cyclic/)
    // Clearing the aim returns to free rotation.
    const cleared = aimLamp(aimed, 'lamp-search', null)
    const clearedEntry = entryOf(cleared, 'lamp-search')
    expect(clearedEntry.aiming).toBe(false)
    expect(clearedEntry.aimTargetNodeId).toBeNull()
  })
})

describe('lampAuthoring patch/preset/convert/remove', () => {
  it('applies named presets under explicit patches', () => {
    const document = podDocument()
    const created = createLamp(document, { lampId: 'lamp-point', kind: 'point' })
    const patched = patchLamp(created, 'lamp-point', { intensity: 5 }, { preset: 'lantern' })
    const lamp = documentTypedLights(patched)[0]!
    expect(lamp.intensity).toBe(5)
    expect(lamp.color).toEqual([255, 180, 90])
    expect(lamp.kind === 'point' && lamp.range).toBe(6)
    // Spot-only explicit fields reject on a point; preset angles filter.
    expect(() => patchLamp(created, 'lamp-point', { outerAngleDegrees: 20 })).toThrow(/spot/)
    expect(lampPatchFromPreset('searchlight').outerAngleDegrees).toBe(30)
    expect(normalizeLampColor('#ff8040')).toEqual([255, 128, 64])
    expect(() => normalizeLampColor('red' as never)).toThrow(/rrggbb/)
  })

  it('converts legacy points freeing the slot in the same transaction, as point and spot', () => {
    const legacy = Array.from({ length: 8 }, (_, index) => ({
      id: `point-${index + 1}`,
      color: [255, 180, 90] as [number, number, number],
      position: { x: index, y: 1, z: 0 },
      intensity: 2,
      range: 6,
    }))
    const document = podDocument({
      presentation: { pointLights: legacy },
    })
    const asPoint = convertLegacyLamp(document, 'point-1')
    expect(asPoint.presentation?.pointLights).toHaveLength(7)
    const typed = documentTypedLights(asPoint)
    expect(typed).toHaveLength(1)
    expect(typed[0]!.kind).toBe('point')
    expect(typed[0]!.color).toEqual([255, 180, 90])
    expect(typed[0]!.intensity).toBe(2)
    // Budget-neutral: 7 legacy + 1 enabled typed local = 8.
    expect(
      (asPoint.presentation?.pointLights?.length ?? 0) +
        activeLocalTypedLightCount(typed),
    ).toBe(8)

    const asSpot = convertLegacyLamp(document, 'point-2', {
      kind: 'spot',
      preset: 'searchlight',
      intensity: 99, // explicit overrides win over carried legacy values
    })
    const spot = documentTypedLights(asSpot)[0]!
    expect(spot.kind).toBe('spot')
    expect(spot.intensity).toBe(99)
    expect(spot.kind === 'spot' && spot.outerAngleDegrees).toBe(30)
    expect(asSpot.presentation?.pointLights).toHaveLength(7)
    expect(() => convertLegacyLamp(document, 'point-nope')).toThrow(/unknown legacy/)
  })

  it('deletes a lamp atomically with its property lanes', () => {
    const document = podDocument()
    const created = createLamp(document, { lampId: 'lamp-search', kind: 'spot' })
    const keyed = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 0, 0)
    const removed = removeLamp(keyed, 'lamp-search')
    expect(documentTypedLights(removed)).toHaveLength(0)
    expect(removed.clips[0]?.propertyTracks ?? []).toEqual([])
  })

  it('node-deletion prune drops parented lamps and clears dangling aims (R01 wiring)', () => {
    const document = podDocument()
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
    })
    const aimed = aimLamp(created, 'lamp-search', null)
    const prunedParent = pruneTypedLightsForDeletedNodes(aimed, ['grp-pod'])
    expect(documentTypedLights(prunedParent)).toHaveLength(0)
    const created2 = createLamp(document, { lampId: 'lamp-free', kind: 'spot' })
    const aimed2 = aimLamp(created2, 'lamp-free', 'part-plate', { x: 1, y: 0, z: 0 })
    const prunedAim = pruneTypedLightsForDeletedNodes(aimed2, ['part-plate'])
    const lamp = documentTypedLights(prunedAim)[0]!
    expect(lamp).toBeDefined()
    expect(lamp.aimTargetNodeId ?? null).toBeNull()
    expect(lamp.aimOffset).toBeUndefined()
  })
})

describe('lampAuthoring light property keys', () => {
  it('keys light fields through the shared lane shape and samples them', () => {
    const document = podDocument()
    const created = createLamp(document, { lampId: 'lamp-search', kind: 'spot', intensity: 1 })
    const keyed0 = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 0, 0)
    const keyed = setLightPropertyKey(keyed0, 'clip-chase', 'lamp-search', 'intensity', 24, 4)
    expect(keyed.clips[0]?.propertyTracks).toEqual([
      {
        targetKind: 'light',
        targetId: 'lamp-search',
        property: 'intensity',
        keys: [
          { frame: 0, value: 0 },
          { frame: 24, value: 4 },
        ],
      },
    ])
    // Identical upsert is a no-op (same document reference).
    expect(setLightPropertyKey(keyed, 'clip-chase', 'lamp-search', 'intensity', 24, 4)).toBe(keyed)
    const mid = entryOf(keyed, 'lamp-search', 12)
    expect(mid.effectiveIntensity).toBeCloseTo(2, 6)
    expect(mid.authored.intensity).toBe(1)

    const replaced = replaceLightPropertyKeys(keyed, 'clip-chase', 'lamp-search', 'intensity', [
      { frame: 6, value: 3 },
    ])
    expect(replaced.clips[0]?.propertyTracks?.[0]?.keys).toEqual([{ frame: 6, value: 3 }])
  })

  it('validates domains, kind applicability, easing and frames', () => {
    const document = podDocument()
    const spot = createLamp(document, { lampId: 'lamp-search', kind: 'spot' })
    expect(() =>
      setLightPropertyKey(spot, 'clip-chase', 'lamp-search', 'intensity', 0, -1),
    ).toThrow(/intensity/)
    expect(() =>
      setLightPropertyKey(spot, 'clip-chase', 'lamp-search', 'width', 0, 2),
    ).toThrow(/does not apply/)
    expect(() =>
      setLightPropertyKey(spot, 'clip-chase', 'lamp-search', 'enabled', 0, true, 'eased'),
    ).toThrow(/stepped/)
    expect(() =>
      setLightPropertyKey(spot, 'clip-chase', 'lamp-search', 'intensity', 25, 1),
    ).toThrow(/outside/)
    expect(() =>
      setLightPropertyKey(spot, 'clip-chase', 'lamp-nope', 'intensity', 0, 1),
    ).toThrow(/unknown lamp/)
    const dir = createLamp(document, { lampId: 'lamp-sun', kind: 'directional' })
    expect(() =>
      setLightPropertyKey(dir, 'clip-chase', 'lamp-sun', 'range', 0, 2),
    ).toThrow(/directional|range/)
  })

  it('replaces and deletes keys/lanes', () => {
    const document = podDocument()
    const created = createLamp(document, { lampId: 'lamp-search', kind: 'spot' })
    const keyed = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 0, 1)
    const replaced = replaceLightPropertyKeys(keyed, 'clip-chase', 'lamp-search', 'intensity', [
      { frame: 4, value: 2 },
      { frame: 8, value: 3 },
    ])
    expect(replaced.clips[0]?.propertyTracks?.[0]?.keys).toEqual([
      { frame: 4, value: 2 },
      { frame: 8, value: 3 },
    ])
    const deletedKey = deleteLightPropertyKey(replaced, 'clip-chase', 'lamp-search', 'intensity', 4)
    expect(deletedKey.clips[0]?.propertyTracks?.[0]?.keys).toEqual([{ frame: 8, value: 3 }])
    const deletedLane = deleteLightPropertyTrack(deletedKey, 'clip-chase', 'lamp-search', 'intensity')
    expect(deletedLane.clips[0]?.propertyTracks ?? []).toEqual([])
    expect(() =>
      deleteLightPropertyTrack(deletedLane, 'clip-chase', 'lamp-search', 'intensity'),
    ).toThrow(/no light property lane/)
  })
})

describe('lampAuthoring inspection', () => {
  it('returns bounded sampled rows with cone, slots and fallback codes', () => {
    const document = podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 0, z: 0 }, intensity: 1, range: 4 },
        ],
      },
    })
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
      innerAngleDegrees: 10,
      outerAngleDegrees: 35,
      range: 6,
      shadowEnabled: true,
      shadowWeight: 0.5,
    })
    const keyed = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 24, 8)
    const inspection = buildLampInspection(keyed, { clipId: 'clip-chase', frame: 24 })
    expect(inspection.frame).toBe(24)
    expect(inspection.totalCount).toBe(1)
    expect(inspection.legacyPointCount).toBe(1)
    expect(inspection.localSlotsUsed).toBe(2)
    const row = inspection.rows[0]!
    expect(row.id).toBe('lamp-search')
    expect(row.parentNodeId).toBe('grp-pod')
    expect(row.localSlotIndex).toBe(1)
    expect(row.intensity).toBe(8)
    expect(row.shadowEnabled).toBe(true)
    expect(row.shadowWeight).toBe(0.5)
    expect(row.fallbackCodes).toEqual([])
    expect(row.conePreview?.outerAngleDegrees).toBe(35)
    expect(row.conePreview?.radiusAtRange).toBeCloseTo(Math.tan((35 * Math.PI) / 180) * 6, 9)
    expect(row.direction).not.toBeNull()
    expect(Math.hypot(row.direction!.x, row.direction!.y, row.direction!.z)).toBeCloseTo(1, 9)
  })

  it('reports degenerate-aim fallback instead of guessing', () => {
    const document = podDocument()
    // Plate sits at (0,0,10); put the lamp socket exactly on it (world).
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      worldPosition: { x: 0, y: 0, z: 10 },
    })
    const aimed = aimLamp(created, 'lamp-search', 'part-plate')
    const inspection = buildLampInspection(aimed)
    const row = inspection.rows[0]!
    expect(row.aiming).toBe(false)
    expect(row.fallbackCodes).toContain('degenerate-aim')
  })
})

describe('LightingPanel typed-lamp section (UI path parity)', () => {
  function renderPanel(document: ProjectDocument) {
    const inspection = buildLampInspection(document)
    return renderToStaticMarkup(
      createElement(LightingPanel, {
        values: resolveLightingControlValues(document.presentation),
        ditheredLighting: true,
        disabled: false,
        onPatch: vi.fn(),
        initiallyOpen: true,
        typedLights: documentTypedLights(document),
        lampNodeOptions: [
          { id: 'grp-pod', label: 'grp-pod' },
          { id: 'part-plate', label: 'part-plate' },
        ],
        lampInspectionRows: inspection.rows.map((row) => ({
          id: row.id,
          direction: row.direction,
          worldPosition: row.worldPosition,
          localSlotIndex: row.localSlotIndex,
          directionalSlotIndex: row.directionalSlotIndex,
          aiming: row.aiming,
          fallbackCodes: row.fallbackCodes,
        })),
        onCreateTypedLamp: vi.fn(),
        onPatchTypedLamp: vi.fn(),
        onAttachTypedLamp: vi.fn(),
        onAimTypedLamp: vi.fn(),
        onRemoveTypedLamp: vi.fn(),
        onConvertLegacyTypedLamp: vi.fn(),
      }),
    )
  }

  it('renders lamp rows, cone preview, sampled slot and legacy convert when typedLights supplied', () => {
    const document = podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 0, z: 0 }, intensity: 1, range: 4 },
        ],
      },
    })
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
      outerAngleDegrees: 35,
      range: 6,
    })
    const html = renderPanel(created)
    expect(html).toContain('Cinematic lamps')
    expect(html).toContain('data-typed-lamp="lamp-search"')
    expect(html).toContain('data-typed-lamp-cone-preview="lamp-search"')
    expect(html).toContain('data-typed-lamp-sampled="lamp-search"')
    expect(html).toContain('slot')
    expect(html).toContain('data-typed-lamp-convert="point-1"')
    expect(html).toContain('data-typed-lamp-add="spot"')
    expect(html).toContain('data-typed-lamp-parent="lamp-search"')
    expect(html).toContain('data-typed-lamp-aim="lamp-search"')
  })

  it('omits the section entirely without typedLights (legacy panel unchanged)', () => {
    const html = renderToStaticMarkup(
      createElement(LightingPanel, {
        values: resolveLightingControlValues(undefined),
        ditheredLighting: true,
        disabled: false,
        onPatch: vi.fn(),
        initiallyOpen: true,
      }),
    )
    expect(html).not.toContain('Cinematic lamps')
    expect(html).not.toContain('data-typed-lamp')
  })
})

describe('native DSL lamp commands on the pod fixture (R04 acceptance)', () => {
  function setup(document: ProjectDocument): { session: EditorSession; api: LiveEditorApi } {
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    return { session, api }
  }

  function fixture(): ProjectDocument {
    return podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 5, z: 0 }, intensity: 2, range: 6 },
        ],
      },
    })
  }

  const createSearchlight = {
    type: 'create-lamp',
    lampId: 'lamp-search',
    kind: 'spot',
    parentNodeId: 'grp-pod',
    preserveWorld: true,
    worldPosition: { x: 2, y: 1, z: 0 },
    worldRotation: rotY45(),
  }
  function rotY45(): Quaternion {
    return rotY(45)
  }

  it('creates/aims/patches/keys via DSL, inspects sampled values, rejects stale revision, undoes convert+delete', () => {
    const initial = fixture()
    const { session, api } = setup(initial)
    const batch = (baseRevision: number, commands: unknown[]) => ({
      dslVersion: 1,
      baseRevision,
      commands,
    })

    const created = api.execute(
      batch(0, [
        createSearchlight,
        { type: 'aim-lamp', lampId: 'lamp-search', aimTargetNodeId: 'part-plate' },
        { type: 'patch-lamp', lampId: 'lamp-search', preset: 'searchlight' },
        {
          type: 'set-property-key',
          clipId: 'clip-chase',
          targetKind: 'light',
          targetId: 'lamp-search',
          property: 'intensity',
          frame: 0,
          value: 0,
        },
        {
          type: 'set-property-key',
          clipId: 'clip-chase',
          targetKind: 'light',
          targetId: 'lamp-search',
          property: 'intensity',
          frame: 24,
          value: 6,
        },
      ]),
    )
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('lamp batch failed')
    expect(created.affected.lampIds).toContain('lamp-search')
    expect(session.revision).toBe(1)
    const lamp = documentTypedLights(session.document).find((entry) => entry.id === 'lamp-search')!
    expect(lamp.parentNodeId).toBe('grp-pod')
    expect(lamp.aimTargetNodeId).toBe('part-plate')
    expect(lamp.kind === 'spot' && lamp.outerAngleDegrees).toBe(30)

    // UI-path equivalence: the same pure transitions direct.
    const direct = patchLamp(
      aimLamp(
        createLamp(initial, {
          lampId: 'lamp-search',
          kind: 'spot',
          parentNodeId: 'grp-pod',
          preserveWorld: true,
          worldPosition: { x: 2, y: 1, z: 0 },
          worldRotation: rotY(45),
        }),
        'lamp-search',
        'part-plate',
      ),
      'lamp-search',
      {},
      { preset: 'searchlight' },
    )
    expect(documentTypedLights(session.document)).toEqual(documentTypedLights(direct))

    // Sampled inspection at the chase end: keyed intensity, slot after
    // the legacy point, aiming at the plate from the moved pod.
    const lamps = api.inspectDetails({
      kind: 'lamps',
      clipId: 'clip-chase',
      frame: 24,
      lampId: 'lamp-search',
    }) as unknown as {
      kind: string
      frame: number
      items: Array<{
        id: string
        intensity: number
        localSlotIndex: number | null
        aiming: boolean
        parentNodeId: string | null
        conePreview: { outerAngleDegrees: number } | null
        fallbackCodes: string[]
      }>
      legacyPointCount: number
      localSlotsUsed: number
    }
    expect(lamps.kind).toBe('lamps')
    expect(lamps.frame).toBe(24)
    expect(lamps.items).toHaveLength(1)
    expect(lamps.items[0]!.intensity).toBe(6)
    expect(lamps.items[0]!.localSlotIndex).toBe(1)
    expect(lamps.items[0]!.aiming).toBe(true)
    expect(lamps.items[0]!.parentNodeId).toBe('grp-pod')
    expect(lamps.items[0]!.conePreview?.outerAngleDegrees).toBe(30)
    expect(lamps.legacyPointCount).toBe(1)
    expect(lamps.localSlotsUsed).toBe(2)

    // Stale revision rejects without touching the document.
    const stale = api.execute(batch(0, [{ type: 'delete-lamp', lampId: 'lamp-search' }]))
    expect(stale.ok).toBe(false)
    expect(session.revision).toBe(1)
    expect(documentTypedLights(session.document)).toHaveLength(1)

    // Convert the legacy point (slot freed in-transaction), then undo.
    const converted = api.execute(
      batch(session.revision, [
        {
          type: 'convert-legacy-light',
          legacyId: 'point-1',
          kind: 'spot',
          preset: 'searchlight',
          aimTargetNodeId: 'part-plate',
        },
      ]),
    )
    expect(converted.ok).toBe(true)
    expect(session.document.presentation?.pointLights ?? []).toHaveLength(0)
    expect(documentTypedLights(session.document)).toHaveLength(2)
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.pointLights).toHaveLength(1)
    expect(documentTypedLights(session.document)).toHaveLength(1)

    // Atomic delete removes the lamp and its light lane; undo restores both.
    const deleted = api.execute(
      batch(session.revision, [{ type: 'delete-lamp', lampId: 'lamp-search' }]),
    )
    expect(deleted.ok).toBe(true)
    expect(documentTypedLights(session.document)).toHaveLength(0)
    expect(session.document.clips[0]?.propertyTracks ?? []).toEqual([])
    expect(session.undo()).toBe(true)
    expect(documentTypedLights(session.document)).toHaveLength(1)
    expect(session.document.clips[0]?.propertyTracks?.some((lane) => lane.targetKind === 'light')).toBe(true)
  })

  it('rejects unknown lamp/node and kind-inapplicable patch fields atomically', () => {
    const { session, api } = setup(fixture())
    const batch = (commands: unknown[]) => ({ dslVersion: 1, baseRevision: session.revision, commands })
    const unknownLamp = api.execute(batch([{ type: 'patch-lamp', lampId: 'lamp-nope', intensity: 1 }]))
    expect(unknownLamp.ok).toBe(false)
    if (!unknownLamp.ok) {
      expect(JSON.stringify(unknownLamp.issues)).toContain('unknown-lamp')
    }
    const badPatch = api.execute(
      batch([
        { type: 'create-lamp', lampId: 'lamp-point', kind: 'point' },
        { type: 'patch-lamp', lampId: 'lamp-point', outerAngleDegrees: 10 },
      ]),
    )
    expect(badPatch.ok).toBe(false)
    // Atomic: the create in the same batch did not land.
    expect(documentTypedLights(session.document)).toHaveLength(0)
    const unknownKeyTarget = api.execute(
      batch([
        {
          type: 'set-property-key',
          clipId: 'clip-chase',
          targetKind: 'light',
          targetId: 'lamp-nope',
          property: 'intensity',
          frame: 0,
          value: 1,
        },
      ]),
    )
    expect(unknownKeyTarget.ok).toBe(false)
    if (!unknownKeyTarget.ok) {
      expect(JSON.stringify(unknownKeyTarget.issues)).toContain('unknown-lamp')
    }
  })
})

describe('lamp archive round trip', () => {
  it('preserves the typed lamp and its light lane through encode/decode', () => {
    const document = podDocument()
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
    })
    const keyed = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 12, 2.5)
    const decoded = decodeProjectArchive(encodeProjectArchive(keyed))
    expect(documentTypedLights(decoded)).toEqual(documentTypedLights(keyed))
    expect(decoded.clips[0]?.propertyTracks).toEqual(keyed.clips[0]?.propertyTracks)
  })
})

describe('DocumentScene typed-lamp consumption (headless rig comparison)', () => {
  it('sync/applyPose consume the evaluator world records; parented lamp travels with pose overrides', () => {
    const document = podDocument()
    const created = createLamp(document, {
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
    })
    const keyed = setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 24, 7)
    const clip = keyed.clips.find((candidate) => candidate.id === 'clip-chase')!

    const scene = new DocumentScene()
    const pose24 = sampleClipPose(resolveClipTracks(keyed, clip), 24)
    scene.sync(keyed, pose24, { clip, frame: 24 })
    const direct = evaluateClipLightRig(keyed, clip, 24)
    const consumed = scene.evaluatedLightRig()
    expect(consumed).not.toBeNull()
    expect(consumed!.worldRecords.map((record) => record.id)).toEqual(
      direct.worldRecords.map((record) => record.id),
    )
    expect(consumed!.lights[0]!.effectiveIntensity).toBe(direct.lights[0]!.effectiveIntensity)
    expect(consumed!.lights[0]!.worldPosition).toEqual(direct.lights[0]!.worldPosition)
    // Shader-side slot ids match the evaluated slotted locals.
    const lighting = (scene as unknown as { lighting: { typedLightIds(): string[] } }).lighting
    expect(lighting.typedLightIds()).toEqual(
      direct.slottedLocals.map((entry) => entry.id),
    )

    // Pose-only path (ordinary playback/capture args): lamp still
    // travels with the pod, authored intensity (no lane sampling).
    const pose0 = sampleClipPose(resolveClipTracks(keyed, clip), 0)
    scene.applyPose(keyed, pose0)
    const posed = scene.evaluatedLightRig()
    expect(posed).not.toBeNull()
    expect(posed!.lights[0]!.worldPosition!.x).toBeCloseTo(
      consumed!.lights[0]!.worldPosition!.x - 10,
      5,
    )
    scene.dispose()
  })

  it('legacy-only documents keep the evaluated rig null and push no typed slots', () => {
    const scene = new DocumentScene()
    scene.sync(podDocument())
    expect(scene.evaluatedLightRig()).toBeNull()
    const lighting = (scene as unknown as { lighting: { typedLightIds(): string[] } }).lighting
    expect(lighting.typedLightIds()).toEqual([])
    scene.dispose()
  })
})

describe('R04 repair: silent field loss rejects (finding 5)', () => {
  it('createLamp rejects explicit kind-inapplicable fields; preset fields stay filtered', () => {
    const document = podDocument()
    expect(() =>
      createLamp(document, { kind: 'directional', range: 5 }),
    ).toThrow(/does not accept "range"/)
    expect(() =>
      createLamp(document, { kind: 'point', outerAngleDegrees: 20 }),
    ).toThrow(/does not accept "outerAngleDegrees"/)
    expect(() =>
      createLamp(document, { kind: 'spot', width: 2 }),
    ).toThrow(/does not accept "width"/)
    // Preset searchlight on a point: angles filtered, common fields apply.
    const created = createLamp(document, {
      lampId: 'lamp-lantern',
      kind: 'point',
      preset: 'searchlight',
    })
    const lamp = documentTypedLights(created)[0]!
    expect(lamp.kind).toBe('point')
    expect(lamp.intensity).toBe(3)
    expect(documentTypedLights(document)).toHaveLength(0)
  })

  it('convertLegacyLamp rejects explicit kind-inapplicable fields', () => {
    const document = podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 5, z: 0 }, intensity: 2, range: 6 },
        ],
      },
    })
    expect(() =>
      convertLegacyLamp(document, 'point-1', { kind: 'point', outerAngleDegrees: 20 }),
    ).toThrow(/does not accept "outerAngleDegrees"/)
    expect(() =>
      convertLegacyLamp(document, 'point-1', { kind: 'spot', width: 2 }),
    ).toThrow(/does not accept "width"/)
    expect(documentTypedLights(document)).toHaveLength(0)
    expect(document.presentation?.pointLights).toHaveLength(1)
  })

  it('DSL create-lamp rejects kind-inapplicable fields at validation (invalid-lamp)', () => {
    const { session, api } = (() => {
      const session = new EditorSession(podDocument())
      const api = createLiveEditorApi({
        session,
        getPartViewState: () => createPartViewState({}),
      })
      return { session, api }
    })()
    const bad = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-lamp', lampId: 'lamp-sun', kind: 'directional', range: 5 },
      ],
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.issues.some((issue) => issue.code === 'invalid-lamp' && issue.field === 'range')).toBe(true)
    }
    expect(documentTypedLights(session.document)).toHaveLength(0)
    const badConvert = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-lamp', lampId: 'lamp-p', kind: 'point', width: 1 },
      ],
    })
    expect(badConvert.ok).toBe(false)
    expect(documentTypedLights(session.document)).toHaveLength(0)
  })
})

describe('R04 repair: panel host handlers (App wiring core)', () => {
  function handlerFixture() {
    const document = podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 5, z: 0 }, intensity: 2, range: 6 },
        ],
      },
    })
    const session = new EditorSession(document)
    const handlers = createLampPanelHandlers(session, {
      getSampleFrame: () => ({ clipId: 'clip-chase', frame: 12 }),
    })
    return { session, handlers }
  }

  it('commits create/preset-patch/aim/key through the session; preset split is host-side', () => {
    const { session, handlers } = handlerFixture()
    handlers.onCreateTypedLamp({
      lampId: 'lamp-search',
      kind: 'spot',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
    })
    handlers.onPatchTypedLamp('lamp-search', { preset: 'searchlight', intensity: 9 })
    handlers.onAimTypedLamp('lamp-search', 'part-plate')
    handlers.onKeyTypedLamp('lamp-search', 'intensity', 4)
    const lamp = documentTypedLights(session.document)[0]!
    expect(lamp.kind === 'spot' && lamp.outerAngleDegrees).toBe(30)
    expect(lamp.intensity).toBe(9)
    expect(lamp.aimTargetNodeId).toBe('part-plate')
    const lane = session.document.clips[0]?.propertyTracks?.find(
      (entry) => entry.targetKind === 'light',
    )
    expect(lane).toEqual({
      targetKind: 'light',
      targetId: 'lamp-search',
      property: 'intensity',
      keys: [{ frame: 12, value: 4 }],
    })
    // DSL-equivalent document: same lights + lanes via one batch.
    const dslSession = new EditorSession(podDocument({
      presentation: {
        pointLights: [
          { id: 'point-1', color: [255, 180, 90], position: { x: 0, y: 5, z: 0 }, intensity: 2, range: 6 },
        ],
      },
    }))
    const api = createLiveEditorApi({
      session: dslSession,
      getPartViewState: () => createPartViewState({}),
    })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-lamp',
          lampId: 'lamp-search',
          kind: 'spot',
          parentNodeId: 'grp-pod',
          position: { x: 0, y: 1, z: 0 },
        },
        { type: 'patch-lamp', lampId: 'lamp-search', preset: 'searchlight', intensity: 9 },
        { type: 'aim-lamp', lampId: 'lamp-search', aimTargetNodeId: 'part-plate' },
        {
          type: 'set-property-key',
          clipId: 'clip-chase',
          targetKind: 'light',
          targetId: 'lamp-search',
          property: 'intensity',
          frame: 12,
          value: 4,
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(documentTypedLights(session.document)).toEqual(
      documentTypedLights(dslSession.document),
    )
    expect(session.document.clips[0]?.propertyTracks).toEqual(
      dslSession.document.clips[0]?.propertyTracks,
    )
  })

  it('stale pinned handlers reject without touching the document', () => {
    const { session, handlers } = handlerFixture()
    const stale = createLampPanelHandlers(session, {
      expectedRevision: 99,
      getSampleFrame: () => ({ clipId: 'clip-chase', frame: 0 }),
    })
    expect(() =>
      stale.onCreateTypedLamp({ lampId: 'lamp-x', kind: 'spot' }),
    ).toThrow(/stale revision/)
    expect(documentTypedLights(session.document)).toHaveLength(0)
    // Unpinned handlers still work afterwards.
    handlers.onCreateTypedLamp({ lampId: 'lamp-x', kind: 'spot' })
    expect(documentTypedLights(session.document)).toHaveLength(1)
  })

  it('keying without an active sample rejects and reports', () => {
    const { session } = handlerFixture()
    const errors: string[] = []
    const handlers = createLampPanelHandlers(session, {
      getSampleFrame: () => null,
      onError: (message) => errors.push(message),
    })
    handlers.onCreateTypedLamp({ lampId: 'lamp-x', kind: 'spot' })
    expect(() => handlers.onKeyTypedLamp('lamp-x', 'intensity', 1)).toThrow(/no active clip sample/)
    expect(errors.some((message) => message.includes('no active clip sample'))).toBe(true)
    expect(session.document.clips[0]?.propertyTracks ?? []).toEqual([])
  })
})

describe('R04 repair: aim target singular matrix gate (R02)', () => {
  it('keeps singular aim-target matrices out of worldMatrixByNodeId while aiming via the parent chain', () => {
    const holder = groupWith('grp-holder')
    const plate = createPart({
      id: 'part-plate',
      name: 'part-plate',
      parentGroupId: 'grp-holder',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 10 },
        scale: { x: 0, y: 1, z: 1 },
      },
    })
    const base = createProject({ groups: [holder], parts: [plate] })
    const created = createLamp(base, {
      lampId: 'lamp-search',
      kind: 'spot',
      worldPosition: { x: 0, y: 0, z: 0 },
    })
    const aimed = aimLamp(created, 'lamp-search', 'part-plate')
    const rig = evaluateLightRig(aimed)
    expect(rig.lights[0]!.aiming).toBe(true)
    expect(rig.worldMatrixByNodeId['part-plate']).toBeUndefined()
    expect(rig.worldPositionByNodeId['part-plate']).toEqual({ x: 0, y: 0, z: 10 })
  })
})
