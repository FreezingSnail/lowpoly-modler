import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import {
  planPairedControlSurfacesForHullUpdate,
  type PairedControlSurfacesRecipeRecord,
} from '../editor/procedural/pairedControlSurfaceRecipe'
import { EditorSession } from '../editor/session'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const HULL_STATIONS = [
  { at: -10, shape: 'superellipse', width: 12, height: 6, exponent: 1 },
  { at: 0, shape: 'superellipse', width: 18, height: 8, exponent: 1 },
  { at: 10, shape: 'superellipse', width: 8, height: 4, exponent: 1 },
]

const FOIL_POINTS: [number, number, number][][] = [
  [
    [0, 0, 0],
    [0, 0.6, 0],
  ],
  [
    [2, 0.2, 0],
    [2, 0.6, 0],
  ],
]

function batch(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, id: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) throw new Error(`missing part ${id}`)
  return part
}

function findGroup(document: ProjectDocument, id: string): GroupRecord {
  const group = document.groups.find((candidate) => candidate.id === id)
  if (group === undefined) throw new Error(`missing group ${id}`)
  return group
}

function pairedRecipe(document: ProjectDocument): PairedControlSurfacesRecipeRecord {
  const recipe = (document.recipes ?? []).find(
    (candidate): candidate is PairedControlSurfacesRecipeRecord =>
      candidate.kind === 'paired-control-surfaces',
  )
  if (recipe === undefined) throw new Error('missing paired recipe')
  return recipe
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-6) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

function createHull(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
  overrides: Record<string, unknown> = {},
) {
  return api.execute(
    batch(baseRevision, [
      {
        type: 'loft-profile',
        partId: 'hull',
        position: { x: 0, y: 0, z: 0 },
        recipe: true,
        profileMode: 'parametric',
        axis: 'z',
        segments: 12,
        interpolation: 'linear',
        subdivisions: 1,
        stations: HULL_STATIONS,
        ...overrides,
      },
    ]),
  )
}

function pairCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-paired-control-surfaces',
    hullPartId: 'hull',
    station: 0.5,
    offset: { x: 1, y: 0, z: 0 },
    idPrefix: 'foils',
    points: FOIL_POINTS,
    uSegments: 2,
    vSegments: 2,
    ...overrides,
  }
}

function createPair(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
  overrides: Record<string, unknown> = {},
) {
  return api.execute(batch(baseRevision, [pairCommand(overrides)]))
}

function worldPoints(document: ProjectDocument, partId: string): Vec3[] {
  const part = findPart(document, partId)
  const matrix = createNodeWorldMatrix(part, document)
  return part.mesh.vertices.map((vertex) => {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(matrix)
    return { x: point.x, y: point.y, z: point.z }
  })
}

function rounded(points: Vec3[]): string[] {
  return points
    .map(
      (point) =>
        `${point.x.toFixed(4)},${point.y.toFixed(4)},${point.z.toFixed(4)}`,
    )
    .sort()
}

function addSlidePitchTracks(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
) {
  const pitch = Math.sin(Math.PI / 12)
  const pitchW = Math.cos(Math.PI / 12)
  return api.execute(
    batch(baseRevision, [
      {
        type: 'create-clip',
        clipId: 'clip-foils',
        name: 'Foil Slide and Pitch',
        endFrame: 24,
        loop: true,
      },
      {
        type: 'set-key',
        clipId: 'clip-foils',
        nodeId: 'foils-port-surface',
        frame: 0,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        type: 'set-key',
        clipId: 'clip-foils',
        nodeId: 'foils-port-surface',
        frame: 24,
        position: { x: 0.45, y: 0.15, z: 0 },
        rotation: { x: pitch, y: 0, z: 0, w: pitchW },
      },
      {
        type: 'set-key',
        clipId: 'clip-foils',
        nodeId: 'foils-starboard-surface',
        frame: 0,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        type: 'set-key',
        clipId: 'clip-foils',
        nodeId: 'foils-starboard-surface',
        frame: 24,
        position: { x: -0.45, y: 0.15, z: 0 },
        rotation: { x: pitch, y: 0, z: 0, w: pitchW },
      },
    ]),
  )
}

describe('paired control surfaces recipe', () => {
  it('creates mirrored mounts and surfaces, follows hull beam updates, preserves slide/pitch tracks, undo/redo and detach', async () => {
    const { session, api } = setup(createProject())
    const hullResult = createHull(api, 0)
    expect(hullResult.ok).toBe(true)
    if (!hullResult.ok) return
    const pairResult = createPair(api, hullResult.revision)
    expect(pairResult.ok).toBe(true)
    if (!pairResult.ok) return

    const document = session.document
    const recipe = pairedRecipe(document)
    expect(recipe).toMatchObject({
      kind: 'paired-control-surfaces',
      version: 1,
      sourceGroupId: 'foils-root',
    })
    expect(recipe.params).toMatchObject({
      hullPartId: 'hull',
      station: 0.5,
      mirrorAxis: 'x',
      offset: { x: 1, y: 0, z: 0 },
      mountingBasis: { x: 0, y: 0, z: 0, w: 1 },
      idPrefix: 'foils',
    })
    expect(recipe.params.surface).toMatchObject({
      uSegments: 2,
      vSegments: 2,
      wrapU: false,
      wrapV: false,
      interpolation: 'linear',
      smoothShading: false,
      scale: { x: 1, y: 1, z: 1 },
    })
    expect(recipe.ownership.mounts.map((mount) => mount.side).sort()).toEqual([
      'port',
      'starboard',
    ])

    const portMount = findGroup(document, 'foils-port-mount')
    const starboardMount = findGroup(document, 'foils-starboard-mount')
    expect(findGroup(document, 'foils-root').parentGroupId).toBeNull()
    expect(portMount.parentGroupId).toBe('foils-root')
    expect(starboardMount.parentGroupId).toBe('foils-root')
    expect(findPart(document, 'foils-port-surface').parentGroupId).toBe(
      'foils-port-mount',
    )
    expect(findPart(document, 'foils-starboard-surface').parentGroupId).toBe(
      'foils-starboard-mount',
    )
    // Station 0.5 of the -10..10 hull is at=0 with width 18 (half 9).
    expectVecClose(portMount.position, { x: -9, y: 0, z: 0 })
    expectVecClose(starboardMount.position, { x: 9, y: 0, z: 0 })
    expect(portMount.rotation).toEqual(starboardMount.rotation)
    expect(portMount.scale).toEqual(starboardMount.scale)

    // Mirrored geometry: port world points reflect starboard across x=0.
    const starboardPoints = worldPoints(document, 'foils-starboard-surface')
    const portPoints = worldPoints(document, 'foils-port-surface')
    expect(rounded(portPoints)).toEqual(
      rounded(starboardPoints.map((point) => ({ x: -point.x, y: point.y, z: point.z }))),
    )

    const tracks = addSlidePitchTracks(api, pairResult.revision)
    expect(tracks.ok).toBe(true)
    if (!tracks.ok) return
    const beforeClip = structuredClone(session.document.clips)
    const beforePortLocal = {
      position: findPart(session.document, 'foils-port-surface').position,
      rotation: findPart(session.document, 'foils-port-surface').rotation,
      scale: findPart(session.document, 'foils-port-surface').scale,
    }
    const beforePortMesh = structuredClone(
      findPart(session.document, 'foils-port-surface').mesh,
    )

    // Archive round-trip keeps the paired recipe, resolved parts and loop.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.recipes).toEqual(session.document.recipes)
    expect(reopened.clips).toEqual(session.document.clips)
    expect(reopened.clips[0].loop).toBe(true)
    expect(validateProjectDocument(reopened)).toEqual([])

    const second = setup(reopened)
    const beforeRecipe = pairedRecipe(reopened)
    const beamStations = HULL_STATIONS.map((station) =>
      station.at === 0 ? { ...station, width: 30 } : station,
    )
    const update = second.api.execute(
      batch(0, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: beamStations,
        },
      ]),
    )
    expect(update.ok).toBe(true)
    if (!update.ok) return
    expect(update.affected.groupIds).toEqual(
      expect.arrayContaining(['foils-port-mount', 'foils-starboard-mount']),
    )
    const updatedDocument = second.session.document
    // Mounts follow the beam from half-width 9 to half-width 15.
    expectVecClose(findGroup(updatedDocument, 'foils-port-mount').position, {
      x: -15,
      y: 0,
      z: 0,
    })
    expectVecClose(findGroup(updatedDocument, 'foils-starboard-mount').position, {
      x: 15,
      y: 0,
      z: 0,
    })
    // Only owned mount transforms changed; child edits/tracks/meshes survive.
    expect(updatedDocument.clips).toEqual(beforeClip)
    expect(updatedDocument.clips[0].loop).toBe(true)
    const updatedPort = findPart(updatedDocument, 'foils-port-surface')
    expect(updatedPort.position).toEqual(beforePortLocal.position)
    expect(updatedPort.rotation).toEqual(beforePortLocal.rotation)
    expect(updatedPort.scale).toEqual(beforePortLocal.scale)
    expect(updatedPort.mesh).toEqual(beforePortMesh)
    const updatedRecipe = pairedRecipe(updatedDocument)
    expect(updatedRecipe.signature).not.toBe(beforeRecipe.signature)
    expect(
      updatedRecipe.ownership.mounts.find((mount) => mount.side === 'port')?.position,
    ).toEqual({ x: -15, y: 0, z: 0 })

    // Undo restores both mount sides and the recipe together.
    expect(second.session.undo()).toBe(true)
    expectVecClose(findGroup(second.session.document, 'foils-port-mount').position, {
      x: -9,
      y: 0,
      z: 0,
    })
    expectVecClose(
      findGroup(second.session.document, 'foils-starboard-mount').position,
      { x: 9, y: 0, z: 0 },
    )
    expect(pairedRecipe(second.session.document).signature).toBe(
      beforeRecipe.signature,
    )
    expect(second.session.document.clips).toEqual(beforeClip)
    expect(second.session.redo()).toBe(true)
    expectVecClose(findGroup(second.session.document, 'foils-port-mount').position, {
      x: -15,
      y: 0,
      z: 0,
    })
    expectVecClose(
      findGroup(second.session.document, 'foils-starboard-mount').position,
      { x: 15, y: 0, z: 0 },
    )

    // Detach preserves resolved groups, parts, meshes, transforms and keys.
    const detach = second.api.execute(
      batch(second.session.revision, [
        { type: 'bake-recipe', sourceGroupId: 'foils-root' },
      ]),
    )
    expect(detach.ok).toBe(true)
    if (!detach.ok) return
    expect(
      (second.session.document.recipes ?? []).some(
        (candidate) => candidate.kind === 'paired-control-surfaces',
      ),
    ).toBe(false)
    expect(
      (second.session.document.recipes ?? []).some(
        (candidate) => candidate.kind === 'longitudinal-loft',
      ),
    ).toBe(true)
    expect(second.session.document.groups).toEqual(updatedDocument.groups)
    expect(second.session.document.parts).toEqual(updatedDocument.parts)
    expect(second.session.document.clips).toEqual(beforeClip)
    expect(second.session.undo()).toBe(true)
    expect(pairedRecipe(second.session.document).signature).toBe(
      updatedRecipe.signature,
    )
    expect(second.session.redo()).toBe(true)
    expect(
      (second.session.document.recipes ?? []).some(
        (candidate) => candidate.kind === 'paired-control-surfaces',
      ),
    ).toBe(false)
    expect(second.session.document.parts).toEqual(updatedDocument.parts)
  })

  it('follows changing taper through normalized station fractions and hull scale/basis', () => {
    const { session, api } = setup(createProject())
    const hullStations = [
      { at: -10, width: 10, height: 4 },
      { at: 10, width: 30, height: 12 },
    ]
    const hullResult = createHull(api, 0, {
      segments: 12,
      stations: hullStations,
    })
    expect(hullResult.ok).toBe(true)
    if (!hullResult.ok) return
    const halfTurnZ = Math.SQRT1_2
    const pairResult = createPair(api, hullResult.revision, {
      station: 0.25,
      mirrorAxis: 'x',
      offset: { x: 0.8, y: -0.5, z: 0 },
      mountingBasis: { x: 0, y: 0, z: halfTurnZ, w: halfTurnZ },
      scale: { x: 1.5, y: 1, z: 2 },
    })
    expect(pairResult.ok).toBe(true)
    if (!pairResult.ok) return
    // at=-5, linear width 15 (half 7.5), height 6 (half 3).
    expectVecClose(findGroup(session.document, 'foils-starboard-mount').position, {
      x: 6,
      y: -1.5,
      z: -5,
    })
    expectVecClose(findGroup(session.document, 'foils-port-mount').position, {
      x: -6,
      y: -1.5,
      z: -5,
    })
    const starboardMount = findGroup(session.document, 'foils-starboard-mount')
    const portMount = findGroup(session.document, 'foils-port-mount')
    expect(starboardMount.rotation.z).toBeCloseTo(halfTurnZ, 6)
    expect(portMount.rotation.z).toBeCloseTo(-halfTurnZ, 6)
    expect(findPart(session.document, 'foils-starboard-surface').scale).toEqual({
      x: 1.5,
      y: 1,
      z: 2,
    })

    // Change the taper: width/height now grow from 20x8 to 50x20.
    const update = api.execute(
      batch(pairResult.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: [
            { at: -10, width: 20, height: 8 },
            { at: 10, width: 50, height: 20 },
          ],
        },
      ]),
    )
    expect(update.ok).toBe(true)
    if (!update.ok) return
    // width at t=0.25 is 27.5 (half 13.75), height 11 (half 5.5).
    expectVecClose(findGroup(session.document, 'foils-starboard-mount').position, {
      x: 11,
      y: -2.75,
      z: -5,
    })
    expectVecClose(findGroup(session.document, 'foils-port-mount').position, {
      x: -11,
      y: -2.75,
      z: -5,
    })

    // Hull part scale is carried onto both mount transforms and the
    // decomposed hull scale multiplies the mount position.
    const scaled = setup(createProject())
    const scaledHull = scaled.api.execute(
      batch(0, [
        {
          type: 'loft-profile',
          partId: 'hull',
          position: { x: 1, y: 2, z: 3 },
          scale: { x: 2, y: 3, z: 1 },
          recipe: true,
          profileMode: 'parametric',
          axis: 'z',
          segments: 12,
          interpolation: 'linear',
          subdivisions: 1,
          stations: HULL_STATIONS,
        },
      ]),
    )
    expect(scaledHull.ok).toBe(true)
    if (!scaledHull.ok) return
    const scaledPair = createPair(scaled.api, scaledHull.revision, {
      offset: { x: 1, y: 0.5, z: 0 },
    })
    expect(scaledPair.ok).toBe(true)
    if (!scaledPair.ok) return
    const scaledStarboardMount = findGroup(
      scaled.session.document,
      'foils-starboard-mount',
    )
    expectVecClose(scaledStarboardMount.position, {
      x: 1 + 18,
      y: 2 + 6,
      z: 3,
    })
    expect(scaledStarboardMount.scale.x).toBeCloseTo(2, 6)
    expect(scaledStarboardMount.scale.y).toBeCloseTo(3, 6)
    expect(scaledStarboardMount.scale.z).toBeCloseTo(1, 6)
  })

  it('preserves asymmetric child edits and rejects edited mount drift atomically', () => {
    const { session, api } = setup(createProject())
    const hullResult = createHull(api, 0)
    expect(hullResult.ok).toBe(true)
    if (!hullResult.ok) return
    const pairResult = createPair(api, hullResult.revision)
    expect(pairResult.ok).toBe(true)
    if (!pairResult.ok) return
    const portBox = findPart(session.document, 'foils-port-surface')
    const edit = api.execute(
      batch(pairResult.revision, [
        {
          type: 'transform-part',
          partId: 'foils-port-surface',
          position: { x: 0.35, y: 0.2, z: 0.1 },
          rotation: { x: Math.sin(Math.PI / 10), y: 0, z: 0, w: Math.cos(Math.PI / 10) },
        },
        {
          type: 'move-vertices',
          partId: 'foils-port-surface',
          vertexIds: [portBox.mesh.vertices[0].id],
          delta: { x: 0, y: 0.25, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'foils-starboard-surface',
          position: { x: -0.2, y: 0, z: 0.3 },
        },
      ]),
    )
    expect(edit.ok).toBe(true)
    if (!edit.ok) return
    const editedPort = findPart(session.document, 'foils-port-surface')
    const editedStarboard = findPart(session.document, 'foils-starboard-surface')
    const editedPortMesh = structuredClone(editedPort.mesh)
    const update = api.execute(
      batch(edit.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: HULL_STATIONS.map((station) =>
            station.at === 0 ? { ...station, height: 12 } : station,
          ),
        },
      ]),
    )
    expect(update.ok).toBe(true)
    if (!update.ok) return
    // Station 0.5 y offset 0; x still ±9; asymmetric edits stay byte-identical.
    expect(findPart(session.document, 'foils-port-surface').position).toEqual(
      editedPort.position,
    )
    expect(findPart(session.document, 'foils-port-surface').rotation).toEqual(
      editedPort.rotation,
    )
    expect(findPart(session.document, 'foils-port-surface').mesh).toEqual(
      editedPortMesh,
    )
    expect(findPart(session.document, 'foils-starboard-surface').position).toEqual(
      editedStarboard.position,
    )

    // Editing an owned mount is drift and rejects before any mutation.
    const drift = api.execute(
      batch(update.revision, [
        {
          type: 'transform-group',
          groupId: 'foils-port-mount',
          position: { x: -9.5, y: 0, z: 0 },
        },
      ]),
    )
    expect(drift.ok).toBe(true)
    if (!drift.ok) return
    const before = session.document
    const rejected = api.execute(
      batch(drift.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: HULL_STATIONS.map((station) =>
            station.at === 0 ? { ...station, width: 22 } : station,
          ),
        },
      ]),
    )
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.issues[0]).toMatchObject({ code: 'recipe-conflict' })
    expect(rejected.issues[0].message).toMatch(/edited after generation/u)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(drift.revision)
  })

  it('refuses keyed mounts, embedded longitudinal-loft keys are safe, and missing children/cyclic ownership reject', () => {
    const { session, api } = setup(createProject())
    const hullResult = createHull(api, 0)
    expect(hullResult.ok).toBe(true)
    if (!hullResult.ok) return
    const pairResult = createPair(api, hullResult.revision)
    expect(pairResult.ok).toBe(true)
    if (!pairResult.ok) return
    const cleanDocument = session.document
    const keyedMount = api.execute(
      batch(pairResult.revision, [
        { type: 'create-clip', clipId: 'clip-mount', name: 'Mount Keys', endFrame: 12, loop: true },
        {
          type: 'set-key',
          clipId: 'clip-mount',
          nodeId: 'foils-port-mount',
          frame: 0,
          position: { x: -9, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-mount',
          nodeId: 'foils-port-mount',
          frame: 12,
          position: { x: -9.5, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ]),
    )
    expect(keyedMount.ok).toBe(true)
    if (!keyedMount.ok) return
    const before = session.document
    const keyedRejected = api.execute(
      batch(keyedMount.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: HULL_STATIONS.map((station) =>
            station.at === 0 ? { ...station, width: 24 } : station,
          ),
        },
      ]),
    )
    expect(keyedRejected.ok).toBe(false)
    if (keyedRejected.ok) return
    expect(keyedRejected.issues[0]).toMatchObject({ code: 'recipe-conflict' })
    expect(keyedRejected.issues[0].message).toMatch(/keys/u)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(keyedMount.revision)

    // Missing child surface part: planner rejects on a detached stale clone.
    const original = cleanDocument
    const missingChild: ProjectDocument = {
      ...original,
      parts: original.parts.filter((part) => part.id !== 'foils-port-surface'),
    }
    const missingPlan = planPairedControlSurfacesForHullUpdate(missingChild, 'hull')
    expect(missingPlan.ok).toBe(false)
    if (!missingPlan.ok) {
      expect(missingPlan.code).toBe('recipe-stale')
      expect(missingPlan.message).toMatch(/missing child surface part/u)
    }
    expect(validateProjectDocument(missingChild)).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining('surfacePartId'),
        message: expect.stringContaining('references unknown part'),
      }),
    )

    // Cyclic/duplicate ownership: two paired recipes claiming the same mounts.
    const recipe = pairedRecipe(original)
    const duplicateRoot: GroupRecord = {
      ...findGroup(original, 'foils-root'),
      id: 'foils-root-copy',
      name: 'Copy Root',
    }
    const cyclicDoc: ProjectDocument = {
      ...original,
      groups: [...original.groups, duplicateRoot],
      recipes: [
        ...(original.recipes ?? []),
        {
          ...structuredClone(recipe),
          sourceGroupId: 'foils-root-copy',
        },
      ],
    }
    const cyclicPlan = planPairedControlSurfacesForHullUpdate(cyclicDoc, 'hull')
    expect(cyclicPlan.ok).toBe(false)
    if (!cyclicPlan.ok) {
      expect(cyclicPlan.code).toBe('recipe-conflict')
      expect(cyclicPlan.message).toMatch(/cyclic ownership/u)
    }
  })

  it('validates DSL shape and manifest/archive recipe gating without mutating', () => {
    const { session, api } = setup(createProject())
    const hullResult = createHull(api, 0)
    expect(hullResult.ok).toBe(true)
    if (!hullResult.ok) return
    expect(
      validateEditBatch(
        batch(hullResult.revision, [
          pairCommand({ station: 1.5 }),
          pairCommand({ offset: 'bad' }),
          pairCommand({ hullPartId: 'missing' }),
          pairCommand({ points: [[[0, 0, 0]]] }),
          pairCommand({ idPrefix: 'bad prefix' }),
        ]),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'invalid-recipe', field: 'station' }),
        expect.objectContaining({ code: 'invalid-transform', field: 'position' }),
        expect.objectContaining({ code: 'invalid-surface-points' }),
        expect.objectContaining({ code: 'invalid-id', field: 'idPrefix' }),
      ]),
    )

    // Sequential hull reference failure and duplicate generated ids reject
    // atomically on the real planner.
    const noRecipe = api.execute(
      batch(hullResult.revision, [
        pairCommand({ hullPartId: 'missing' }),
      ]),
    )
    expect(noRecipe.ok).toBe(false)
    const pairResult = createPair(api, hullResult.revision)
    expect(pairResult.ok).toBe(true)
    if (!pairResult.ok) return
    const duplicate = api.execute(
      batch(pairResult.revision, [pairCommand()]),
    )
    expect(duplicate.ok).toBe(false)
    if (duplicate.ok) return
    expect(duplicate.issues[0]).toMatchObject({ code: 'duplicate-id', field: 'idPrefix' })
    expect(session.revision).toBe(pairResult.revision)

    // Manifest/archive persistence gates.
    const document = session.document
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(24)
    const pairedIndex = manifest.recipes?.findIndex(
      (recipe) => recipe.kind === 'paired-control-surfaces',
    )
    expect(pairedIndex).toBeGreaterThanOrEqual(0)
    expect(
      manifest.recipes?.filter((recipe) => recipe.kind === 'paired-control-surfaces'),
    ).toHaveLength(1)
    expect(manifest.recipes?.[pairedIndex!]).toMatchObject({
      kind: 'paired-control-surfaces',
      version: 1,
      sourceGroupId: 'foils-root',
    })

    const malformed = structuredClone(manifest) as unknown as {
      recipes: Array<{
        ownership: { mounts: unknown[] }
        params: { station: unknown }
      }>
    }
    malformed.recipes[pairedIndex!].params.station = 2
    malformed.recipes[pairedIndex!].ownership.mounts =
      malformed.recipes[pairedIndex!].ownership.mounts.slice(0, 1)
    const issues = validateProjectManifest(malformed)
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: expect.stringContaining('params.station'),
        }),
        expect.objectContaining({
          path: expect.stringContaining('ownership.mounts'),
        }),
      ]),
    )

    const wrongVersion = structuredClone(manifest) as unknown as {
      recipes: Array<{ version: number }>
    }
    wrongVersion.recipes[pairedIndex!].version = 2
    expect(validateProjectManifest(wrongVersion)).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining(`recipes[${pairedIndex}].version`),
        message: expect.stringContaining('paired control surfaces recipe version 1'),
      }),
    )

    const downgraded = structuredClone(manifest) as unknown as {
      formatVersion: number
    }
    downgraded.formatVersion = 23
    expect(validateProjectManifest(downgraded)).toContainEqual(
      expect.objectContaining({
        path: 'recipes',
        message: expect.stringContaining('formatVersion 24'),
      }),
    )

    const legacy = createProject({ parts: [] })
    expect(decodeProjectArchive(encodeProjectArchive(legacy)).recipes).toBeUndefined()
    expect(validateProjectDocument(decodeProjectArchive(encodeProjectArchive(document)))).toEqual([])
  })
})
