import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { decodeProjectArchive } from '../storage/projectArchive'
import {
  buildGroupLookup,
  createPartWorldMatrix,
  sceneMathStats,
  type NodePoseOverride,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  DocumentScene,
  boundsStats,
  collectOutlineSegments,
  partRenderKey,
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
