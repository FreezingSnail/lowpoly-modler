import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  socketOf,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { decodeProjectArchive } from '../storage/projectArchive'
import {
  buildGroupLookup,
  createPartWorldMatrix,
  sceneMathStats,
  type NodePoseOverride,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import { pickPart } from './meshGeometry'
import {
  DocumentScene,
  boundsStats,
  collectOutlineSegments,
  partRenderKey,
  textureCacheStats,
} from './sceneObjects'

/**
 * Step 4 (4yi.4) deterministic dense-scene fixtures: compact grids at
 * 100 / 1,000 / 5,000 parts plus a grouped variant. The regression
 * signal is the parent-group lookup build count during one sync —
 * before the shared-lookup optimization every part rebuilt the group
 * map (≥1 build per part); after it, one build per scene update.
 */
function denseDocument(partCount: number, grouped: boolean): ProjectDocument {
  const perRow = Math.ceil(Math.sqrt(partCount))
  const groups = grouped
    ? [
        createGroup({ id: 'g-root', name: 'Root' }),
        createGroup({ id: 'g-mid', name: 'Mid', parentGroupId: 'g-root' }),
        createGroup({ id: 'g-leaf', name: 'Leaf', parentGroupId: 'g-mid' }),
      ]
    : []
  const parts = Array.from({ length: partCount }, (_, index) => {
    const column = index % perRow
    const row = Math.floor(index / perRow)
    return createPart({
      id: `part-${index}`,
      name: `Part ${index}`,
      parentGroupId: grouped ? 'g-leaf' : null,
      transform: {
        ...createIdentityTransform(),
        position: { x: column * 2, y: 0.5, z: row * 2 },
      },
      mesh: createBoxMesh({ idPrefix: `part-${index}` }),
    })
  })
  return createProject({
    id: `project-dense-${partCount}`,
    name: `Dense ${partCount}${grouped ? ' grouped' : ''}`,
    groups,
    parts,
  })
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
}

/** F09 pose map: absolute x offsets (identity rotation/scale) per node id. */
function xPose(entries: Iterable<readonly [string, number]>): PoseOverrideMap {
  const overrides = new Map<string, NodePoseOverride>()
  for (const [nodeId, x] of entries) {
    overrides.set(nodeId, {
      position: { x, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    })
  }
  return overrides
}

type BoxLike = ReturnType<DocumentScene['visibleBounds']>

function expectBoxEqual(actual: BoxLike, expected: BoxLike): void {
  if (expected === null) {
    expect(actual).toBeNull()
    return
  }
  expect(actual).not.toBeNull()
  expect(actual!.min).toEqual(expected.min)
  expect(actual!.max).toEqual(expected.max)
}

/**
 * Count reads/writes of the public fingerprint strings on every synced
 * part object (F09 allocation indicator): pose playback must not read
 * `renderKey` at all, and must write `transformKey` only for parts
 * whose matrix actually moved.
 */
function installKeyTraps(scene: DocumentScene, document: ProjectDocument) {
  const counters = { renderKeyGets: 0, transformKeyGets: 0, transformKeySets: 0 }
  for (const part of document.parts) {
    const partObject = scene.getPartObject(part.id)
    if (partObject === undefined) {
      continue
    }
    let renderValue = partObject.renderKey
    let transformValue = partObject.transformKey
    Object.defineProperty(partObject, 'renderKey', {
      configurable: true,
      enumerable: true,
      get() {
        counters.renderKeyGets += 1
        return renderValue
      },
      set(value: string) {
        renderValue = value
      },
    })
    Object.defineProperty(partObject, 'transformKey', {
      configurable: true,
      enumerable: true,
      get() {
        counters.transformKeyGets += 1
        return transformValue
      },
      set(value: string) {
        counters.transformKeySets += 1
        transformValue = value
      },
    })
  }
  return counters
}

function resetPlaybackCounters(
  counters: { renderKeyGets: number; transformKeyGets: number; transformKeySets: number },
): void {
  counters.renderKeyGets = 0
  counters.transformKeyGets = 0
  counters.transformKeySets = 0
  boundsStats.boxTransforms = 0
}

describe('dense scene sync profile (4yi.4)', () => {
  it('builds the parent-group lookup once per sync at every tier', () => {
    for (const count of [100, 1000, 5000]) {
      for (const grouped of [false, true]) {
        const document = denseDocument(count, grouped)
        const scene = new DocumentScene()
        sceneMathStats.parentLookupBuilds = 0
        scene.sync(document)
        expect(
          sceneMathStats.parentLookupBuilds,
          `${count} parts grouped=${grouped}`,
        ).toBeLessThanOrEqual(1)
        scene.dispose()
      }
    }
  })

  it('shared-lookup matrices match the direct per-part computation exactly', () => {
    const document = denseDocument(500, true)
    const scene = new DocumentScene()
    scene.sync(document)
    for (const part of document.parts.slice(0, 25)) {
      const object = scene.getPartObject(part.id)!
      const expected = createPartWorldMatrix(part, document)
      const actual = object.object.matrixWorld
      expect(actual.elements).toEqual(expected.elements)
    }
    scene.dispose()
  })

  it('F01: warm [] key pass over unchanged meshes performs zero full fingerprints; one replaced mesh computes one', () => {
    const document = denseDocument(1000, false)
    expect(document.materials).toEqual([])
    // Test-only counter: a full fingerprint reads every vertex position
    // (3 component gets per vertex); a mesh-cache hit reads none.
    let positionReads = 0
    const instrument = (mesh: (typeof document.parts)[number]['mesh']) => {
      for (const vertex of mesh.vertices) {
        const original = vertex.position
        Object.defineProperty(vertex, 'position', {
          configurable: true,
          enumerable: true,
          get() {
            positionReads += 1
            return original
          },
        })
      }
    }
    for (const part of document.parts) instrument(part.mesh)

    const first = document.parts.map((part) =>
      partRenderKey(part, document.materials),
    )
    const firstPassReads = positionReads
    // 8 vertices per box × 3 component reads per vertex × 1000 parts.
    expect(firstPassReads).toBe(1000 * 8 * 3)

    positionReads = 0
    const second = document.parts.map((part) =>
      partRenderKey(part, document.materials),
    )
    expect(positionReads).toBe(0)
    expect(second).toEqual(first)
    // Omitted materials share the same mesh-only cache.
    expect(document.parts.map((part) => partRenderKey(part))).toEqual(first)
    expect(positionReads).toBe(0)

    // Replacing one mesh computes exactly one fingerprint (8×3 reads);
    // every unchanged mesh still hits the cache.
    const source = document.parts[0]!
    const replaced = {
      ...source,
      mesh: {
        ...source.mesh,
        vertices: source.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: { ...vertex.position, x: vertex.position.x + 1 },
        })),
      },
    }
    instrument(replaced.mesh)
    const replacedParts = document.parts.map((part, index) =>
      index === 0 ? replaced : part,
    )
    positionReads = 0
    const third = replacedParts.map((part) =>
      partRenderKey(part, document.materials),
    )
    expect(positionReads).toBe(8 * 3)
    expect(third[0]).not.toBe(first[0])
    expect(third.slice(1)).toEqual(first.slice(1))

    // Warmed timings as evidence only (no timing gate): [] key pass and
    // warm DocumentScene sync on the same 1000-part grid.
    const scene = new DocumentScene()
    scene.sync(document)
    const keySamples: number[] = []
    const syncSamples: number[] = []
    for (let run = 0; run < 9; run += 1) {
      const keyStart = performance.now()
      for (const part of document.parts) {
        partRenderKey(part, document.materials)
      }
      keySamples.push(performance.now() - keyStart)
      const syncStart = performance.now()
      scene.sync(document)
      syncSamples.push(performance.now() - syncStart)
    }
    console.log(
      `F01 ${process.platform}/${process.arch} 1000 parts: [] key pass median ${median(keySamples).toFixed(2)}ms [${keySamples.map((s) => s.toFixed(2)).join(', ')}]; warm sync median ${median(syncSamples).toFixed(2)}ms [${syncSamples.map((s) => s.toFixed(2)).join(', ')}]; second-pass fingerprint reads 0; one-replacement reads ${8 * 3}`,
    )
    scene.dispose()
  })

  it('records warmed sync timings per tier (evidence, loose bound only)', () => {
    const rows: string[] = []
    for (const count of [100, 1000, 5000]) {
      for (const grouped of [false, true]) {
        const document = denseDocument(count, grouped)
        const scene = new DocumentScene()
        scene.sync(document) // warm
        const samples: number[] = []
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now()
          scene.sync(document)
          samples.push(performance.now() - started)
        }
        rows.push(
          `${count} parts grouped=${grouped}: median ${median(samples).toFixed(2)}ms [${samples.map((s) => s.toFixed(2)).join(', ')}]`,
        )
        scene.dispose()
      }
    }
    // Component comparison: per-part lookup rebuild (pre-optimization
    // behavior, still the default when no lookup is passed) vs one
    // shared lookup for the whole part set.
    const grouped5000 = denseDocument(5000, true)
    const shared = buildGroupLookup(grouped5000)
    const component = (useShared: boolean): number[] => {
      const samples: number[] = []
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now()
        for (const part of grouped5000.parts) {
          createPartWorldMatrix(
            part,
            grouped5000,
            undefined,
            useShared ? shared : undefined,
          )
        }
        samples.push(performance.now() - started)
      }
      return samples
    }
    const beforeSamples = component(false)
    const afterSamples = component(true)
    rows.push(
      `parent-matrix component 5000 grouped: before median ${median(beforeSamples).toFixed(2)}ms [${beforeSamples.map((s) => s.toFixed(2)).join(', ')}] -> after median ${median(afterSamples).toFixed(2)}ms [${afterSamples.map((s) => s.toFixed(2)).join(', ')}]`,
    )
    console.log(`dense-sync timings (host ${process.platform}/${process.arch}):\n${rows.join('\n')}`)
    expect(rows).toHaveLength(7)
  })

  it('F09: 120-pose replay does zero unchanged bounds/pose bookkeeping (1%, 100% and unchanged)', () => {
    const document = denseDocument(1000, true)
    const scene = new DocumentScene()
    scene.sync(document)
    const counters = installKeyTraps(scene, document)

    const frames = Array.from({ length: 120 }, (_, index) => index + 2)
    const sparsePoses = frames.map((frame) =>
      xPose(
        document.parts
          .filter((_, index) => index % 100 === 0)
          .map((part) => [part.id, frame * 0.1] as const),
      ),
    )
    const allPoses = frames.map((frame) =>
      xPose(document.parts.map((part) => [part.id, frame * 0.1] as const)),
    )
    const unchangedPoses = frames.map(() =>
      xPose(document.parts.map((part) => [part.id, 5] as const)),
    )

    const replay = (label: string, poses: readonly PoseOverrideMap[]) => {
      scene.applyPose(document, poses[0])
      scene.applyPose(document, poses[1])
      resetPlaybackCounters(counters)
      const samples: number[] = []
      for (const pose of poses) {
        const started = performance.now()
        scene.applyPose(document, pose)
        samples.push(performance.now() - started)
      }
      const row = `${label}: median ${median(samples).toFixed(3)}ms p95 ${p95(samples).toFixed(3)}ms [min ${Math.min(...samples).toFixed(3)} max ${Math.max(...samples).toFixed(3)}]`
      console.log(`F09 replay ${row}; boxTransforms=${boundsStats.boxTransforms} transformKeySets=${counters.transformKeySets} transformKeyGets=${counters.transformKeyGets} renderKeyGets=${counters.renderKeyGets}`)
      return row
    }

    // Sparse (1% moving): only the 10 moved parts pay matrix, key and
    // box work per frame; no fingerprint string is composed or read.
    replay('sparse 1% of 1000, 120 poses', sparsePoses)
    expect(boundsStats.boxTransforms).toBe(10 * 120)
    expect(counters.transformKeySets).toBe(10 * 120)
    expect(counters.transformKeyGets).toBe(0)
    expect(counters.renderKeyGets).toBe(0)

    // Unchanged pose values (fresh override objects, same numbers):
    // zero box transforms, zero key writes, zero fingerprint reads.
    replay('unchanged values, 120 poses', unchangedPoses)
    expect(boundsStats.boxTransforms).toBe(0)
    expect(counters.transformKeySets).toBe(0)
    expect(counters.transformKeyGets).toBe(0)
    expect(counters.renderKeyGets).toBe(0)
    // Publish the settled union first, then an unchanged pose plus a
    // re-read must leave boundsVersion untouched.
    scene.visibleBounds()
    const settledVersion = scene.boundsVersion
    scene.applyPose(document, unchangedPoses[0])
    scene.visibleBounds()
    expect(scene.boundsVersion).toBe(settledVersion)

    // All-moving: every part legitimately changes, so every part pays
    // exactly one box transform and one key write per frame — and the
    // pose pass still never reads a render-key fingerprint.
    replay('all-moving 100% of 1000, 120 poses', allPoses)
    expect(boundsStats.boxTransforms).toBe(1000 * 120)
    expect(counters.transformKeySets).toBe(1000 * 120)
    expect(counters.renderKeyGets).toBe(0)

    // 4yi.4 limit preserved on the pose path: one shared group lookup.
    sceneMathStats.parentLookupBuilds = 0
    scene.applyPose(document, sparsePoses[0])
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)

    // Cold-rebuild agreement after the full replay history.
    const lastPose = allPoses[allPoses.length - 1]!
    scene.applyPose(document, lastPose)
    const cold = new DocumentScene()
    cold.sync(document)
    cold.applyPose(document, lastPose)
    expectBoxEqual(scene.visibleBounds(), cold.visibleBounds())
    for (const part of document.parts) {
      expectBoxEqual(
        scene.getPartWorldBounds(part.id),
        cold.getPartWorldBounds(part.id),
      )
    }
    cold.dispose()
    scene.dispose()
  })

  it('F09: tracked bounds agree with a cold rebuild across poses, geometry edits, hidden and empty parts', () => {
    const groups = [
      createGroup({ id: 'g-root', name: 'Root' }),
      createGroup({ id: 'g-mid', name: 'Mid', parentGroupId: 'g-root' }),
      createGroup({ id: 'g-leaf', name: 'Leaf', parentGroupId: 'g-mid' }),
    ]
    const box = (id: string, parentGroupId: string | null, x: number) =>
      createPart({
        id,
        name: id,
        parentGroupId,
        transform: {
          ...createIdentityTransform(),
          position: { x, y: 0, z: 0 },
        },
        mesh: createBoxMesh({ idPrefix: id }),
      })
    const parts = [
      ...Array.from({ length: 6 }, (_, index) =>
        box(`leaf-${index}`, 'g-leaf', index * 3),
      ),
      box('mid-0', 'g-mid', 30),
      box('root-0', null, 40),
      box('hide-me', 'g-leaf', 50),
      // Empty mesh: no faces, no bounds, must stay absent throughout.
      createPart({ id: 'empty', name: 'empty', parentGroupId: 'g-leaf' }),
    ]
    const document = createProject({ id: 'f09-seq', name: 'F09 sequence', groups, parts })
    const scene = new DocumentScene()

    const expectMatchesCold = (
      current: ProjectDocument,
      options: {
        hidden?: ReadonlySet<string>
        pose?: PoseOverrideMap
      } = {},
    ) => {
      const cold = new DocumentScene()
      if (options.hidden !== undefined) {
        cold.setHiddenPartIds(options.hidden)
      }
      cold.sync(current, options.pose)
      expectBoxEqual(scene.visibleBounds(), cold.visibleBounds())
      for (const part of current.parts) {
        expectBoxEqual(
          scene.getPartWorldBounds(part.id),
          cold.getPartWorldBounds(part.id),
        )
      }
      cold.dispose()
    }

    scene.sync(document)
    expect(scene.getPartWorldBounds('empty')).toBeNull()
    expectMatchesCold(document)

    // Ancestor (mid group) override moves the whole leaf subtree;
    // a direct part override moves one part. Descendants must not be
    // wrongly skipped by the pose-chain check.
    const groupPose = new Map<string, NodePoseOverride>([
      [
        'g-mid',
        {
          position: { x: 10, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      [
        'leaf-1',
        {
          position: { x: 0, y: 5, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 2, y: 1, z: 1 },
        },
      ],
    ])
    scene.applyPose(document, groupPose)
    expectMatchesCold(document, { pose: groupPose })

    // Same values, fresh override objects: bounds and version stable.
    const settledVersion = (scene.visibleBounds(), scene.boundsVersion)
    const repeated = new Map<string, NodePoseOverride>(
      [...groupPose].map(([id, override]) => [
        id,
        {
          position: { ...override.position },
          rotation: { ...override.rotation },
          ...(override.scale !== undefined
            ? { scale: { ...override.scale } }
            : {}),
        },
      ]),
    )
    scene.applyPose(document, repeated)
    scene.visibleBounds()
    expect(scene.boundsVersion).toBe(settledVersion)
    expectMatchesCold(document, { pose: repeated })

    // Overrides removed entirely: stored matrices return to rest.
    scene.applyPose(document, undefined)
    expectMatchesCold(document)

    // Geometry change on one part (mesh replaced, vertices tripled):
    // the rebuilt geometry's box must replace the tracked entry.
    const resized = {
      ...parts[0]!,
      mesh: {
        ...parts[0]!.mesh,
        vertices: parts[0]!.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: {
            x: vertex.position.x * 3,
            y: vertex.position.y * 3,
            z: vertex.position.z * 3,
          },
        })),
      },
    }
    const resizedDocument: ProjectDocument = {
      ...document,
      parts: document.parts.map((part) =>
        part.id === resized.id ? resized : part,
      ),
    }
    scene.sync(resizedDocument)
    expectMatchesCold(resizedDocument)

    // Pose on the resized geometry, then hide + show via sync.
    scene.applyPose(resizedDocument, groupPose)
    expectMatchesCold(resizedDocument, { pose: groupPose })
    scene.applyPose(resizedDocument, undefined)

    const hidden = new Set(['hide-me'])
    scene.setHiddenPartIds(hidden)
    scene.sync(resizedDocument)
    expect(scene.getPartWorldBounds('hide-me')).toBeNull()
    expectMatchesCold(resizedDocument, { hidden })

    scene.applyPose(resizedDocument, groupPose)
    // Hidden parts are not in the scene; posing must not resurrect them.
    expect(scene.getPartWorldBounds('hide-me')).toBeNull()
    expectMatchesCold(resizedDocument, { hidden, pose: groupPose })

    scene.setHiddenPartIds(new Set())
    scene.sync(resizedDocument, groupPose)
    expectMatchesCold(resizedDocument, { pose: groupPose })
    scene.dispose()
  })

  it('F09: outline overlay reuses composed matrices and stays stable on unchanged poses', () => {
    const document = denseDocument(30, true)
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    const positionsOf = (): number[] => {
      const lines = scene.outlineRoot.children[0] as unknown as {
        geometry: {
          getAttribute: (name: string) => { array: ArrayLike<number> }
        }
      }
      return Array.from(lines.geometry.getAttribute('position').array)
    }

    const lines = scene.outlineRoot.children[0]!
    const before = positionsOf()
    scene.sync(document)
    expect(scene.outlineRoot.children[0]).toBe(lines)
    expect(positionsOf()).toEqual(before)

    const moved = xPose([['g-leaf', 100]])
    scene.applyPose(document, moved)
    const movedLines = scene.outlineRoot.children[0]!
    const movedPositions = positionsOf()
    expect(movedPositions.length).toBe(before.length)
    expect(Math.min(...movedPositions.filter((_, i) => i % 3 === 0))).toBeGreaterThan(90)
    expect(movedPositions).toEqual(
      collectOutlineSegments(document, new Set(), moved).flatMap((p) => [
        p.x,
        p.y,
        p.z,
      ]),
    )

    // Unchanged pose values: overlay inputs compare equal numerically,
    // so the same line object is kept (no rebuild).
    scene.applyPose(document, xPose([['g-leaf', 100]]))
    expect(scene.outlineRoot.children[0]).toBe(movedLines)
    expect(positionsOf()).toEqual(movedPositions)
    scene.dispose()
  })
})

/**
 * Meridian colony at rest (l5j.1): the deterministic viewport draw-run
 * probe. Counts only — no timings — so CI stays stable across hosts.
 */
describe('Meridian colony draw runs (l5j.1)', () => {
  const COLONY_PATH = fileURLToPath(
    new URL(
      '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
      import.meta.url,
    ),
  )
  const COLONY_SHA256 =
    '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'
  // Archived Meridian Colony totals from research/viewport.md.
  const COLONY_PARTS = 1592
  const COLONY_FACES = 34814
  const COLONY_TRIANGLES = 65940
  // Acceptance ceiling: adjacent same-material faces collapse to 1,827 runs.
  const MAX_DRAW_RUNS = 1827

  it('coalesces the at-rest colony to at most 1,827 runs over 65,940 triangles', () => {
    const bytes = new Uint8Array(readFileSync(COLONY_PATH))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(COLONY_SHA256)

    const document = decodeProjectArchive(bytes)
    const scene = new DocumentScene()
    scene.sync(document)

    let parts = 0
    let faceSpans = 0
    let triangles = 0
    let drawRuns = 0
    for (const part of document.parts) {
      const object = scene.getPartObject(part.id)
      if (object === undefined) {
        continue
      }
      expect(object.object.visible, part.id).toBe(true)
      parts += 1
      faceSpans += object.derived.faceSpans.length
      triangles += object.derived.triangles.length
      const groups = object.derived.geometry.groups
      drawRuns += groups.length
      // Runs tile the part's whole vertex buffer, in order, without overlap.
      let cursor = 0
      for (const group of groups) {
        expect(group.start, part.id).toBe(cursor)
        expect(group.count, part.id).toBeGreaterThan(0)
        expect(group.count % 3, part.id).toBe(0)
        expect(group.materialIndex, part.id).toBeGreaterThanOrEqual(0)
        expect(group.materialIndex, part.id).toBeLessThan(object.materials.length)
        cursor += group.count
      }
      expect(cursor, part.id).toBe(
        object.derived.geometry.getAttribute('position').count,
      )
    }
    scene.dispose()

    console.log(
      `l5j.1 Meridian at rest (${process.platform}/${process.arch}): ${parts} parts, ${faceSpans} faces, ${triangles} triangles -> ${drawRuns} draw runs (ceiling ${MAX_DRAW_RUNS})`,
    )
    expect(parts).toBe(COLONY_PARTS)
    expect(faceSpans).toBe(COLONY_FACES)
    expect(triangles).toBe(COLONY_TRIANGLES)
    expect(drawRuns).toBeGreaterThan(0)
    expect(drawRuns).toBeLessThanOrEqual(MAX_DRAW_RUNS)
  })
})

/**
 * Meridian colony instance batching (l5j.2): repeated single-material
 * opaque solid sets render through shared InstancedMesh submissions while
 * the remaining parts stay ordinary meshes. Counts and triangle totals are
 * deterministic; no timings or WebGL driver calls are asserted.
 */
describe('Meridian colony instance batches (l5j.2)', () => {
  const COLONY_PATH = fileURLToPath(
    new URL(
      '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
      import.meta.url,
    ),
  )
  const COLONY_SHA256 =
    '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'
  const COLONY_PARTS = 1592
  const COLONY_TRIANGLES = 65940
  // l5j.1 coalesced the at-rest colony to at most 1,827 draw runs; A3
  // grouped opaque multi-material triangles by resolved material index.
  const COALESCED_SUBMISSIONS = 1827
  const A3_SUBMISSIONS = 442

  it('draws eligible repeats through batches with fewer submissions at equal triangles', () => {
    const bytes = new Uint8Array(readFileSync(COLONY_PATH))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(COLONY_SHA256)

    const document = decodeProjectArchive(bytes)
    const scene = new DocumentScene()
    scene.sync(document)

    const batches = scene.instanceBatchViews()
    const instancedPartIds = new Set<string>()
    for (const batch of batches) {
      for (const partId of batch.partIds) {
        instancedPartIds.add(partId)
      }
    }
    let fallbackParts = 0
    let ordinaryTriangles = 0
    let canonicalTriangles = 0
    let coalescedSubmissions = 0
    for (const part of document.parts) {
      const object = scene.getPartObject(part.id)
      if (object === undefined) {
        continue
      }
      const triangles = object.derived.triangles.length
      canonicalTriangles += triangles
      coalescedSubmissions += object.derived.geometry.groups.length
      if (scene.instanceSlotForPart(part.id) === null) {
        fallbackParts += 1
        ordinaryTriangles += triangles
      }
    }
    const instancedParts = instancedPartIds.size
    const instancedTriangles = batches.reduce(
      (total, batch) => total + batch.triangleCount * batch.instanceCount,
      0,
    )
    const submissions = scene.renderSubmissionCount()
    const batching = scene.renderBatchingReport()
    scene.dispose()

    console.log(
      `l5j.2/A3 Meridian at rest (${process.platform}/${process.arch}): ${instancedParts} instanced parts in ${batches.length} batches, ${fallbackParts} fallback parts; rendered triangles ${instancedTriangles + ordinaryTriangles} (canonical ${canonicalTriangles}); submissions ${submissions} vs coalesced ${coalescedSubmissions} (ceiling ${COALESCED_SUBMISSIONS}); rootChildren ${batching.rootChildren}, groupedParts ${batching.groupedParts}, identityParts ${batching.identityParts}, fallbackParts ${batching.fallbackParts}`,
    )
    expect(canonicalTriangles).toBe(COLONY_TRIANGLES)
    expect(instancedParts + fallbackParts).toBe(COLONY_PARTS)
    expect(instancedTriangles + ordinaryTriangles).toBe(COLONY_TRIANGLES)
    // Deterministic at-rest membership on the archived colony.
    expect(batches.length).toBe(34)
    expect(instancedParts).toBe(1302)
    expect(fallbackParts).toBe(290)
    expect(submissions).toBe(A3_SUBMISSIONS)
    expect(batching.rootChildren).toBe(324)
    expect(batching.rootGroups).toBe(A3_SUBMISSIONS)
    expect(batching.groupedParts).toBe(118)
    expect(batching.identityParts).toBe(1474)
    expect(batching.fallbackParts).toBe(0)
    expect(submissions).toBeLessThan(COALESCED_SUBMISSIONS)
    expect(submissions).toBeLessThan(coalescedSubmissions)
  })
})

/**
 * Meridian colony texture sharing (l5j.3): 118 authored texture IDs carry 13
 * distinct compatible payloads. Distinct GPU allocations and their bytes are
 * asserted separately from the estimated per-ID upload total.
 */
describe('Meridian colony shared textures (l5j.3)', () => {
  const COLONY_PATH = fileURLToPath(
    new URL(
      '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
      import.meta.url,
    ),
  )
  const COLONY_SHA256 =
    '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'
  // Archived Meridian Colony totals from research/viewport.md.
  const COLONY_TEXTURES = 118
  const COLONY_DISTINCT_TEXTURES = 13
  const COLONY_LOGICAL_BYTES = 10_918_400
  const COLONY_ALLOCATED_BYTES = 1_589_024
  // 116 ids sit in multi-consumer allocations; the other 2 are the sole
  // consumers of their (necessarily unique) payload.
  const COLONY_SHARED_IDS = 116

  it('backs 118 logical ids with 13 distinct allocations at rest', () => {
    const bytes = new Uint8Array(readFileSync(COLONY_PATH))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(COLONY_SHA256)

    const document = decodeProjectArchive(bytes)
    const createdBefore = textureCacheStats.created
    const scene = new DocumentScene()
    scene.sync(document)
    const allocations = scene.textureAllocations()
    const created = textureCacheStats.created - createdBefore
    scene.dispose()

    console.log(
      `l5j.3 Meridian texture sharing (${process.platform}/${process.arch}): ${allocations.logicalIds} logical texture ids -> ${allocations.distinctTextures} distinct GPU textures (${created} created during sync), ${allocations.sharedIds} ids share storage; actual allocations ${allocations.allocatedBytes} bytes vs ${allocations.logicalBytes} bytes estimated if each id uploaded its own copy`,
    )
    expect(allocations.logicalIds).toBe(COLONY_TEXTURES)
    expect(allocations.distinctTextures).toBe(COLONY_DISTINCT_TEXTURES)
    expect(created).toBe(COLONY_DISTINCT_TEXTURES)
    expect(allocations.sharedIds).toBe(COLONY_SHARED_IDS)
    expect(allocations.allocatedBytes).toBe(COLONY_ALLOCATED_BYTES)
    expect(allocations.logicalBytes).toBe(COLONY_LOGICAL_BYTES)
  })
})

/**
 * l5j.4 shared-ancestor memoization: deterministic composition counters
 * are the gate. One pose update builds the group lookup once and
 * composes each needed ancestor group world matrix at most once on a
 * valid hierarchy; unchanged parts keep zero box transforms. Timings
 * below are evidence only.
 */
const MEMO_ROOT = 'l5j4-root'
const MEMO_MID = 'l5j4-mid'
const MEMO_LEAF = 'l5j4-leaf'
const MEMO_EMPTY = 'l5j4-empty'
const MEMO_HIDDEN = 'l5j4-hidden'

function memoDocument(partCount = 100): ProjectDocument {
  const groups = [
    createGroup({ id: MEMO_ROOT, name: 'Root' }),
    createGroup({
      id: MEMO_MID,
      name: 'Mid',
      parentGroupId: MEMO_ROOT,
      transform: { ...createIdentityTransform(), position: { x: 2, y: 0, z: 0 } },
    }),
    createGroup({
      id: MEMO_LEAF,
      name: 'Leaf',
      parentGroupId: MEMO_MID,
      transform: { ...createIdentityTransform(), position: { x: 0, y: 1, z: 0 } },
    }),
    // Empty group: never needed by any part chain.
    createGroup({ id: MEMO_EMPTY, name: 'Empty', parentGroupId: MEMO_LEAF }),
  ]
  const parentFor = (index: number): string | null =>
    index < partCount * 0.5
      ? MEMO_LEAF
      : index < partCount * 0.75
        ? MEMO_MID
        : null
  const parts = Array.from({ length: partCount }, (_, index) =>
    createPart({
      id: `l5j4-part-${index}`,
      name: `Part ${index}`,
      parentGroupId: parentFor(index),
      transform: {
        ...createIdentityTransform(),
        position: { x: index * 3, y: 0.5, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: `l5j4-part-${index}` }),
    }),
  )
  parts.push(
    createPart({
      id: MEMO_HIDDEN,
      name: 'Hidden',
      parentGroupId: MEMO_LEAF,
      transform: {
        ...createIdentityTransform(),
        position: { x: -31, y: 0.5, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: MEMO_HIDDEN }),
    }),
  )
  return createProject({
    id: 'l5j4-memo',
    name: 'l5j4 memo',
    groups,
    parts,
  })
}

function resetPoseCounters(): void {
  sceneMathStats.parentLookupBuilds = 0
  sceneMathStats.groupWorldCompositions = 0
  boundsStats.boxTransforms = 0
}

function expectMatrixElementsClose(
  actual: readonly number[],
  expected: readonly number[],
  digits = 10,
): void {
  expect(actual.length).toBe(expected.length)
  actual.forEach((value, index) =>
    expect(value, `element ${index}`).toBeCloseTo(expected[index]!, digits),
  )
}

/** Every synced part's matrix still equals the uncached per-part walk. */
function expectLegacyMatrices(
  scene: DocumentScene,
  document: ProjectDocument,
  pose: PoseOverrideMap | undefined,
): void {
  const lookup = buildGroupLookup(document)
  for (const part of document.parts) {
    const partObject = scene.getPartObject(part.id)
    if (partObject === undefined) {
      continue
    }
    expectMatrixElementsClose(
      partObject.object.matrix.elements,
      createPartWorldMatrix(part, document, pose, lookup).elements,
    )
  }
}

/** Ancestor-hop count the pre-l5j.4 per-part walk would have composed. */
function countLegacyChainCompositions(
  document: ProjectDocument,
  pose: PoseOverrideMap | undefined,
): number {
  const lookup = new Map(document.groups.map((group) => [group.id, group]))
  let total = 0
  for (const part of document.parts) {
    const affected = pose?.has(part.id) === true
    let chainIds: string[] = []
    {
      const seen = new Set<string>([part.id])
      let parentId = part.parentGroupId
      while (parentId !== null && !seen.has(parentId)) {
        seen.add(parentId)
        const group = lookup.get(parentId)
        if (group === undefined) {
          break
        }
        chainIds.push(group.id)
        if (pose?.has(group.id) === true) {
          // Affected flag needs the completed chain below; recompute after.
        }
        parentId = group.parentGroupId
      }
    }
    let isAffected = affected
    for (const groupId of chainIds) {
      if (pose?.has(groupId) === true) {
        isAffected = true
      }
    }
    if (isAffected) {
      total += chainIds.length
    }
  }
  return total
}

/**
 * Ancestor groups one pose update can touch: chains of parts whose own
 * or ancestor override is present, plus every socket group chain (the
 * guide signature composes those). Each id must be composed at most once.
 */
function collectNeededGroups(
  document: ProjectDocument,
  pose: PoseOverrideMap | undefined,
): Set<string> {
  const lookup = new Map(document.groups.map((group) => [group.id, group]))
  const needed = new Set<string>()
  const chainOf = (selfId: string, parentGroupId: string | null) => {
    const chain: string[] = []
    const seen = new Set<string>([selfId])
    let parentId = parentGroupId
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId)
      const group = lookup.get(parentId)
      if (group === undefined) {
        break
      }
      chain.push(group.id)
      parentId = group.parentGroupId
    }
    return chain
  }
  for (const part of document.parts) {
    const chain = chainOf(part.id, part.parentGroupId)
    const affected =
      pose?.has(part.id) === true ||
      chain.some((groupId) => pose?.has(groupId) === true)
    if (affected) {
      for (const groupId of chain) {
        needed.add(groupId)
      }
    }
  }
  for (const group of document.groups) {
    if (socketOf(group) === null) {
      continue
    }
    needed.add(group.id)
    for (const groupId of chainOf(group.id, group.parentGroupId)) {
      needed.add(groupId)
    }
  }
  return needed
}

function pickSignature(
  scene: DocumentScene,
  partId: string,
): { partId: string; faceId: string; point: { x: number; y: number; z: number } } | null {
  const partObject = scene.getPartObject(partId)
  if (partObject === undefined) {
    return null
  }
  partObject.object.updateMatrixWorld(true)
  const origin = new THREE.Vector3().setFromMatrixPosition(
    partObject.object.matrixWorld,
  )
  origin.z += 5
  const raycaster = new THREE.Raycaster(
    origin,
    new THREE.Vector3(0, 0, -1),
  )
  const hit = pickPart(raycaster, partObject.object, partObject.derived)
  if (hit === null) {
    return null
  }
  return { partId: hit.partId, faceId: hit.faceId, point: hit.point }
}

function outlinePositions(scene: DocumentScene): number[] {
  const lines = scene.outlineRoot.children[0] as
    | THREE.LineSegments
    | undefined
  if (lines === undefined) {
    return []
  }
  return Array.from(
    lines.geometry.getAttribute('position').array as ArrayLike<number>,
  )
}

describe('shared ancestor memo during pose updates (l5j.4)', () => {
  it('composes each needed ancestor once for 1% and 100% moving parts, mixed tracks and unchanged poses', () => {
    const document = memoDocument(100)
    const scene = new DocumentScene()
    scene.setHiddenPartIds(new Set([MEMO_HIDDEN]))
    scene.sync(document)

    const visibleParts = document.parts.filter(
      (part) => part.id !== MEMO_HIDDEN,
    )
    // Settle at rest: sync already remembers the rest-chain snapshot.
    scene.applyPose(document)

    // 1% moving: one leaf child pays root + mid + leaf exactly once.
    const sparse = xPose([[visibleParts[0]!.id, 5]])
    resetPoseCounters()
    scene.applyPose(document, sparse)
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expect(boundsStats.boxTransforms).toBe(1)
    expect(countLegacyChainCompositions(document, sparse)).toBe(3)

    // Same numbers in fresh objects: zero compositions, zero boxes.
    resetPoseCounters()
    scene.applyPose(document, xPose([[visibleParts[0]!.id, 5]]))
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    expect(sceneMathStats.groupWorldCompositions).toBe(0)
    expect(boundsStats.boxTransforms).toBe(0)

    // 100% moving across all three ancestor depths: still three groups.
    const all = xPose(visibleParts.map((part, index) => [part.id, index * 0.1] as const))
    resetPoseCounters()
    scene.applyPose(document, all)
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expect(boundsStats.boxTransforms).toBe(visibleParts.length)
    expect(countLegacyChainCompositions(document, all)).toBe(50 * 3 + 25 * 2)

    // Mixed group + child tracks: descendants of mid recompose once each
    // ancestor; root-level parts stay skipped (zero boxes).
    scene.applyPose(document) // settle back to rest first
    const mixed = new Map<string, NodePoseOverride>([
      [
        MEMO_MID,
        {
          position: { x: 4, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      [
        visibleParts[0]!.id,
        {
          position: { x: 0, y: 2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    resetPoseCounters()
    scene.applyPose(document, mixed)
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expect(boundsStats.boxTransforms).toBe(75)

    // Group-only track: same three ancestors, zero part-level overrides.
    scene.applyPose(document) // settle back to rest first
    const groupOnly = new Map<string, NodePoseOverride>([
      [
        MEMO_ROOT,
        {
          position: { x: -2, y: 0, z: 3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    resetPoseCounters()
    scene.applyPose(document, groupOnly)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expect(boundsStats.boxTransforms).toBe(75)
    expectLegacyMatrices(scene, document, groupOnly)

    scene.dispose()
  })

  it('covers hidden parts, empty groups, changed geometry and resync without stale matrices', () => {
    const document = memoDocument(100)
    const scene = new DocumentScene()
    const hidden = new Set([MEMO_HIDDEN])
    scene.setHiddenPartIds(hidden)
    scene.sync(document)
    expect(scene.getPartObject(MEMO_HIDDEN)).toBeUndefined()

    const visibleParts = document.parts.filter(
      (part) => part.id !== MEMO_HIDDEN,
    )
    const pose = new Map<string, NodePoseOverride>([
      [
        MEMO_MID,
        {
          position: { x: 4, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      [
        visibleParts[1]!.id,
        {
          position: { x: 0, y: 2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    resetPoseCounters()
    scene.applyPose(document, pose)
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    // 75 visible descendants of mid/leaf; the hidden leaf part stays out.
    expect(boundsStats.boxTransforms).toBe(75)
    expect(scene.getPartWorldBounds(MEMO_HIDDEN)).toBeNull()
    expectLegacyMatrices(scene, document, pose)

    // Changed geometry: rebuild one visible leaf part, resync, then pose.
    const resized = {
      ...visibleParts[0]!,
      mesh: {
        ...visibleParts[0]!.mesh,
        vertices: visibleParts[0]!.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: {
            x: vertex.position.x * 3,
            y: vertex.position.y * 3,
            z: vertex.position.z * 3,
          },
        })),
      },
    }
    const resizedDocument: ProjectDocument = {
      ...document,
      parts: document.parts.map((part) =>
        part.id === resized.id ? resized : part,
      ),
    }
    scene.sync(resizedDocument)
    const coldResized = new DocumentScene()
    coldResized.setHiddenPartIds(hidden)
    coldResized.sync(resizedDocument)
    expectBoxEqual(scene.visibleBounds(), coldResized.visibleBounds())
    expectBoxEqual(
      scene.getPartWorldBounds(resized.id),
      coldResized.getPartWorldBounds(resized.id),
    )
    coldResized.dispose()

    resetPoseCounters()
    scene.applyPose(resizedDocument, pose)
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expectLegacyMatrices(scene, resizedDocument, pose)

    // Structural resync: reparent one part from leaf to mid and move the
    // root's rest transform; the new frame composes from fresh records.
    const reparented = {
      ...visibleParts[0]!,
      parentGroupId: MEMO_MID,
    }
    const movedGroups = resizedDocument.groups.map((group) =>
      group.id === MEMO_ROOT
        ? {
            ...group,
            position: { x: 10, y: 0, z: 0 },
          }
        : group,
    )
    const restructured: ProjectDocument = {
      ...resizedDocument,
      groups: movedGroups,
      parts: resizedDocument.parts.map((part) =>
        part.id === reparented.id ? reparented : part,
      ),
    }
    scene.sync(restructured)
    const coldRestructured = new DocumentScene()
    coldRestructured.setHiddenPartIds(hidden)
    coldRestructured.sync(restructured)
    coldRestructured.applyPose(restructured, pose)
    scene.applyPose(restructured, pose)
    expectBoxEqual(scene.visibleBounds(), coldRestructured.visibleBounds())
    for (const part of restructured.parts) {
      expectBoxEqual(
        scene.getPartWorldBounds(part.id),
        coldRestructured.getPartWorldBounds(part.id),
      )
    }
    expectLegacyMatrices(scene, restructured, pose)
    coldRestructured.dispose()
    scene.dispose()
  })

  it('keeps missing-ancestor and cyclic chains at their cold-rebuild matrices', () => {
    const orphan = createGroup({
      id: 'l5j4-orphan',
      name: 'Orphan',
      parentGroupId: 'l5j4-missing',
      transform: { ...createIdentityTransform(), position: { x: 3, y: 0, z: 0 } },
    })
    const orphanPart = createPart({
      id: 'l5j4-orphan-part',
      name: 'Orphan part',
      parentGroupId: orphan.id,
      transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
      mesh: createBoxMesh({ idPrefix: 'l5j4-orphan-part' }),
    })
    const cycleA = createGroup({
      id: 'l5j4-cycle-a',
      name: 'Cycle A',
      parentGroupId: 'l5j4-cycle-b',
      transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
    })
    const cycleB = createGroup({
      id: 'l5j4-cycle-b',
      name: 'Cycle B',
      parentGroupId: 'l5j4-cycle-a',
      transform: { ...createIdentityTransform(), position: { x: 0, y: 2, z: 0 } },
    })
    const cyclePart = createPart({
      id: 'l5j4-cycle-part',
      name: 'Cycle part',
      parentGroupId: cycleA.id,
      transform: { ...createIdentityTransform(), position: { x: 0, y: 0, z: 4 } },
      mesh: createBoxMesh({ idPrefix: 'l5j4-cycle-part' }),
    })
    const document = createProject({
      id: 'l5j4-malformed',
      name: 'Malformed chains',
      groups: [orphan, cycleA, cycleB],
      parts: [orphanPart, cyclePart],
    })
    const scene = new DocumentScene()
    scene.sync(document)

    const pose = new Map<string, NodePoseOverride>([
      [
        orphan.id,
        {
          position: { x: 6, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      [
        cycleB.id,
        {
          position: { x: 0, y: 4, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    resetPoseCounters()
    scene.applyPose(document, pose)
    expect(sceneMathStats.parentLookupBuilds).toBe(1)
    // Missing ancestor ends the chain in one composed group; the cycle
    // chain falls back to the exact legacy walk (no memo entries).
    expect(sceneMathStats.groupWorldCompositions).toBe(1)
    expectLegacyMatrices(scene, document, pose)

    const cold = new DocumentScene()
    cold.sync(document)
    cold.applyPose(document, pose)
    expectBoxEqual(scene.visibleBounds(), cold.visibleBounds())
    for (const part of document.parts) {
      expectBoxEqual(
        scene.getPartWorldBounds(part.id),
        cold.getPartWorldBounds(part.id),
      )
    }
    cold.dispose()
    scene.dispose()
  })

  it('matches a cold rebuild for posed matrices, bounds, outlines, picks and boundsVersion', () => {
    const document = memoDocument(40)
    const scene = new DocumentScene({ outlines: true })
    scene.sync(document)
    const visibleParts = document.parts.filter(
      (part) => part.id !== MEMO_HIDDEN,
    )

    // Poses 1 and 2: direct part and group tracks.
    const firstPose = xPose(visibleParts.map((part, index) => [part.id, index * 0.2] as const))
    scene.applyPose(document, firstPose)
    const secondPose = new Map<string, NodePoseOverride>([
      [
        MEMO_LEAF,
        {
          position: { x: -3, y: 2, z: 0 },
          rotation: { x: 0, y: 0.5, z: 0, w: 0.8660254037844386 },
        },
      ],
      [
        visibleParts[0]!.id,
        {
          position: { x: 0, y: 0, z: 6 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    scene.applyPose(document, secondPose)
    // Final pose touches every chain so both scenes recompose all parts.
    const finalPose = new Map<string, NodePoseOverride>([
      [
        MEMO_MID,
        {
          position: { x: 5, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1.5, y: 1.5, z: 1.5 },
        },
      ],
      ...visibleParts.map(
        (part, index) =>
          [
            part.id,
            {
              position: { x: index * 0.05, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ] as const,
      ),
    ])
    scene.applyPose(document, finalPose)

    const cold = new DocumentScene({ outlines: true })
    cold.sync(document)
    cold.applyPose(document, finalPose)

    // Posed matrices equal both the fresh cold scene and the uncached walk.
    for (const part of document.parts) {
      const warm = scene.getPartObject(part.id)
      const rebuilt = cold.getPartObject(part.id)
      expect(warm).toBeDefined()
      expect(rebuilt).toBeDefined()
      expectMatrixElementsClose(
        warm!.object.matrix.elements,
        rebuilt!.object.matrix.elements,
        12,
      )
    }
    expectLegacyMatrices(scene, document, finalPose)

    // Visible bounds and every per-part box agree.
    expectBoxEqual(scene.visibleBounds(), cold.visibleBounds())
    for (const part of document.parts) {
      expectBoxEqual(
        scene.getPartWorldBounds(part.id),
        cold.getPartWorldBounds(part.id),
      )
    }

    // Outlines rebuilt from the same posed matrices.
    const warmOutline = outlinePositions(scene)
    const coldOutline = outlinePositions(cold)
    expect(warmOutline.length).toBe(coldOutline.length)
    warmOutline.forEach((value, index) =>
      expect(value).toBeCloseTo(coldOutline[index]!, 6),
    )
    expect(warmOutline.length).toBeGreaterThan(0)

    // Picking hits the same faces at the same points.
    for (const part of document.parts) {
      const warmPick = pickSignature(scene, part.id)
      const coldPick = pickSignature(cold, part.id)
      expect(warmPick?.partId).toBe(coldPick?.partId)
      expect(warmPick?.faceId).toBe(coldPick?.faceId)
      expect(warmPick?.point.x).toBeCloseTo(coldPick!.point.x, 6)
      expect(warmPick?.point.y).toBeCloseTo(coldPick!.point.y, 6)
      expect(warmPick?.point.z).toBeCloseTo(coldPick!.point.z, 6)
    }

    // boundsVersion behavior: an unchanged pose (fresh objects, same
    // numbers) leaves the settled version untouched; a changed pose bumps it.
    scene.visibleBounds()
    const settled = scene.boundsVersion
    const repeated = new Map<string, NodePoseOverride>(
      [...finalPose].map(([id, override]) => [
        id,
        {
          position: { ...override.position },
          rotation: { ...override.rotation },
          ...(override.scale !== undefined
            ? { scale: { ...override.scale } }
            : {}),
        },
      ]),
    )
    scene.applyPose(document, repeated)
    scene.visibleBounds()
    expect(scene.boundsVersion).toBe(settled)
    const movedAgain = new Map<string, NodePoseOverride>([
      [
        MEMO_MID,
        {
          position: { x: 9, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    scene.applyPose(document, movedAgain)
    scene.visibleBounds()
    expect(scene.boundsVersion).toBeGreaterThan(settled)

    cold.dispose()
    scene.dispose()
  })

  it('reports before/after composition counts and warm pose timings (evidence)', () => {
    const document = denseDocument(1000, true)
    const scene = new DocumentScene()
    scene.sync(document)
    const frames = Array.from({ length: 100 }, (_, index) =>
      xPose(
        document.parts.map((part, partIndex) => [
          part.id,
          (index + partIndex % 7) * 0.01,
        ] as const),
      ),
    )
    for (let warm = 0; warm < 15; warm += 1) {
      scene.applyPose(document, frames[warm % frames.length]!)
    }
    resetPoseCounters()
    const samples: number[] = []
    for (const pose of frames) {
      const started = performance.now()
      scene.applyPose(document, pose)
      samples.push(performance.now() - started)
    }
    const compositionsPerFrame =
      sceneMathStats.groupWorldCompositions / frames.length
    const lookupPerFrame = sceneMathStats.parentLookupBuilds / frames.length
    expect(lookupPerFrame).toBe(1)
    expect(compositionsPerFrame).toBeLessThanOrEqual(3)
    const before = countLegacyChainCompositions(document, frames[0])
    console.log(
      `l5j.4 pose update (${process.platform}/${process.arch}) 1000 grouped parts, all-moving 100 frames after 15 warmups: median ${median(samples).toFixed(3)}ms p95 ${p95(samples).toFixed(3)}ms; group lookup/frame ${lookupPerFrame}; ancestor compositions/frame ${compositionsPerFrame} (per-part walk would compose ${before}/frame)`,
    )
    scene.dispose()
  })

  it('Meridian colony pose demo at clip frames 0/120/240/360/480 (evidence, optional)', () => {
    const COLONY_PATH = fileURLToPath(
      new URL(
        '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
        import.meta.url,
      ),
    )
    const document = decodeProjectArchive(
      new Uint8Array(readFileSync(COLONY_PATH)),
    )
    const clip = document.clips[0]
    if (clip === undefined) {
      console.log('l5j.4 Meridian pose demo: NOT RUN (archive has no clips)')
      return
    }
    const tracks = resolveClipTracks(document, clip)
    if (tracks.length === 0) {
      console.log('l5j.4 Meridian pose demo: NOT RUN (first clip has no tracks)')
      return
    }
    const candidates = [0, 120, 240, 360, 480].filter(
      (frame) => frame <= clip.endFrame,
    )
    const scene = new DocumentScene()
    scene.sync(document)
    const sampleAndPose = (frame: number): number => {
      const started = performance.now()
      const pose = sampleClipPose(tracks, frame)
      scene.applyPose(document, pose)
      return performance.now() - started
    }
    for (let warm = 0; warm < 15; warm += 1) {
      sampleAndPose(candidates[warm % candidates.length]!)
    }
    resetPoseCounters()
    const samples: number[] = []
    const frameRows: string[] = []
    let peakCompositions = 0
    for (let run = 0; run < 100; run += 1) {
      const frame = candidates[run % candidates.length]!
      const startedCompositions = sceneMathStats.groupWorldCompositions
      samples.push(sampleAndPose(frame))
      peakCompositions = Math.max(
        peakCompositions,
        sceneMathStats.groupWorldCompositions - startedCompositions,
      )
    }
    const neededGroups = collectNeededGroups(
      document,
      sampleClipPose(tracks, candidates[0]!),
    )
    for (const frame of candidates) {
      const pose = sampleClipPose(tracks, frame)
      frameRows.push(
        `frame ${frame}: per-part walk would compose ${countLegacyChainCompositions(document, pose)} ancestor matrices`,
      )
    }
    console.log(
      `l5j.4 Meridian pose demo (${process.platform}/${process.arch}) clip "${clip.name}" end ${clip.endFrame}, ${tracks.length} tracks, ${document.parts.length} parts: sample+applyPose median ${median(samples).toFixed(3)}ms p95 ${p95(samples).toFixed(3)}ms over 100 frames after 15 warmups; group lookup/frame ${(sceneMathStats.parentLookupBuilds / 100).toFixed(2)}; peak ancestor compositions/frame ${peakCompositions} of ${neededGroups.size} needed groups${frameRows.length > 0 ? `\n${frameRows.join('\n')}` : ''}`,
    )
    expect(sceneMathStats.parentLookupBuilds).toBeGreaterThanOrEqual(100)
    expect(peakCompositions).toBeLessThanOrEqual(neededGroups.size)
    scene.dispose()
  })
})
