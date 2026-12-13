import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import {
  buildGroupLookup,
  createPartWorldMatrix,
  sceneMathStats,
} from '../scene/sceneMath'
import { DocumentScene, partRenderKey } from './sceneObjects'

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
})
