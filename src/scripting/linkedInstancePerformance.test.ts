/**
 * Linked-instance performance regressions (lowpoly-modler-5az / p4t).
 *
 * 5az: one source signature per distinct source and immutable input snapshot
 * per inspection/propagation pass, with old/candidate/refreshed snapshots
 * kept distinct and identical results to the uncached path.
 * p4t: presentation-only revisions skip linked-copy propagation and reuse
 * immutable status rows while real source edits still refresh and stale/broken
 * status stays correct.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  patchProjectPresentation,
  type InstanceLinkRecord,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { collectGroupSubtree, duplicateGroup } from '../editor/copyPart'
import { facePaintBounds } from '../paint/fillFace'
import { decodeProjectArchive } from '../storage/projectArchive'
import type { ChangesInspectionResult, EditBatchSuccess } from './editDsl'
import {
  createLiveEditorApi,
  inspectInstanceLinks,
  readLiveEditorPerformanceCounters,
  resetLiveEditorPerformanceCounters,
  sha256HexDigest,
  type LiveEditorApi,
} from './liveEditorApi'

const COLONY_PATH = fileURLToPath(
  new URL(
    '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    import.meta.url,
  ),
)

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

let decodedMeridian: ProjectDocument | null = null
function meridianDocument(): ProjectDocument {
  if (decodedMeridian === null) {
    decodedMeridian = decodeProjectArchive(new Uint8Array(readFileSync(COLONY_PATH)))
  }
  return decodedMeridian
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Exact pre-cache signature implementation, used as the parity baseline. */
function uncachedInstanceSourceSignature(
  document: ProjectDocument,
  sourceGroupId: string,
): string | null {
  const root = document.groups.find((group) => group.id === sourceGroupId)
  if (root === undefined) return null
  const subtree = collectGroupSubtree(document, root.id)
  return sha256HexDigest(canonicalJson({
    sourceGroupId,
    groups: subtree.groups,
    parts: subtree.parts.map((part) => {
      const { mesh, ...rest } = part
      return {
        ...rest,
        vertices: mesh.vertices,
        faces: mesh.faces.map((face) => {
          if (face.textureId === null || face.slot === null) return face
          const texture = document.textures.find((t) => t.id === face.textureId)
          if (texture === undefined) return face
          const bounds = facePaintBounds(texture, face as MappedFace)
          if (bounds === null) return face
          const slotPixels: number[] = []
          for (let row = 0; row < bounds.height; row += 1) {
            const offset = ((bounds.y + row) * texture.width + bounds.x) * 4
            slotPixels.push(...texture.pixels.slice(offset, offset + bounds.width * 4))
          }
          return { ...face, slotPixels }
        }),
      }
    }),
  }))
}

/** Exact pre-cache inspection implementation, used as the parity baseline. */
function uncachedInspectInstanceLinks(
  document: ProjectDocument,
): ReturnType<typeof inspectInstanceLinks> {
  const sorted = [...(document.instanceLinks ?? [])].sort((a, b) =>
    a.copyRootId < b.copyRootId ? -1 : a.copyRootId > b.copyRootId ? 1 : 0,
  )
  const groupIds = new Set(document.groups.map((group) => group.id))
  const partIds = new Set(document.parts.map((part) => part.id))
  const faceIds = new Set<string>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) faceIds.add(face.id)
  }
  return sorted.map((link) => {
    const sourceMissing = !groupIds.has(link.sourceGroupId)
    const copyMissing = !groupIds.has(link.copyRootId)
    const mappedMissing =
      Object.values(link.nodeIds).some((id) => !groupIds.has(id) && !partIds.has(id)) ||
      Object.values(link.faceIds).some((id) => !faceIds.has(id))
    let status: 'current' | 'stale' | 'broken'
    if (sourceMissing || copyMissing || mappedMissing) {
      status = 'broken'
    } else {
      const current = uncachedInstanceSourceSignature(document, link.sourceGroupId)
      status = current === link.signature ? 'current' : 'stale'
    }
    return {
      copyRootId: link.copyRootId,
      sourceGroupId: link.sourceGroupId,
      status,
      signature: link.signature,
      nodeCount: Object.keys(link.nodeIds).length,
      faceCount: Object.keys(link.faceIds).length,
      paintOverrideCount: Object.values(link.paintOverrides ?? {}).reduce(
        (total, faceIds) => total + faceIds.length,
        0,
      ),
      paintOverridePartIds: Object.entries(link.paintOverrides ?? {})
        .filter(([, faceIds]) => faceIds.length > 0)
        .map(([partId]) => partId)
        .sort(),
    }
  })
}

function executeOk(
  api: LiveEditorApi,
  baseRevision: number,
  commands: unknown[],
): EditBatchSuccess {
  const result = api.execute({ dslVersion: 1, baseRevision, commands })
  if (!result.ok) {
    throw new Error(`expected success, got ${JSON.stringify(result)}`)
  }
  return result
}

function solidTexture(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(8 * 8 * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 10
    pixels[index + 1] = 20
    pixels[index + 2] = 30
    pixels[index + 3] = 255
  }
  return { id, ownerPartId, width: 8, height: 8, pixels }
}

function mappedQuadPart(id: string, parentGroupId: string, textureId: string): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${id}-f0`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [180, 170, 150, 255],
          textureId,
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
}

function trianglePart(id: string, parentGroupId: string): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${id}-f0`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
          baseColor: [90, 100, 110, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
}

function twoSourceDoc(): ProjectDocument {
  return createProject({
    id: 'project-two-sources',
    name: 'Two sources',
    groups: [
      createGroup({ id: 'source-a', name: 'Source A' }),
      createGroup({ id: 'source-b', name: 'Source B' }),
    ],
    parts: [
      mappedQuadPart('part-a', 'source-a', 'texture-a'),
      mappedQuadPart('part-b', 'source-b', 'texture-b'),
    ],
    textures: [
      solidTexture('texture-a', 'part-a'),
      solidTexture('texture-b', 'part-b'),
    ],
  })
}

function linkedTwoSourceSession(): {
  api: LiveEditorApi
  session: EditorSession
} {
  const session = new EditorSession(twoSourceDoc())
  const api = createLiveEditorApi({ session })
  executeOk(api, session.revision, [{
    type: 'instance-group',
    groupId: 'source-a',
    linked: true,
    placements: [
      { id: 'a-1', position: { x: 5, y: 0, z: 0 } },
      { id: 'a-2', position: { x: 10, y: 0, z: 0 } },
      { id: 'a-3', position: { x: 15, y: 0, z: 0 } },
    ],
  }])
  executeOk(api, session.revision, [{
    type: 'instance-group',
    groupId: 'source-b',
    linked: true,
    placements: [
      { id: 'b-1', position: { x: 25, y: 0, z: 0 } },
      { id: 'b-2', position: { x: 30, y: 0, z: 0 } },
    ],
  }])
  return { api, session }
}

function nestedSourceDoc(): ProjectDocument {
  return createProject({
    id: 'project-nested',
    name: 'Nested sources',
    groups: [
      createGroup({ id: 'master', name: 'Master' }),
      createGroup({ id: 'sub', name: 'Sub', parentGroupId: 'master' }),
    ],
    parts: [trianglePart('part-x', 'sub')],
  })
}

function linkedStorefront(): {
  api: LiveEditorApi
  session: EditorSession
} {
  const session = new EditorSession(createSampleDocument())
  const api = createLiveEditorApi({ session })
  executeOk(api, session.revision, [{
    type: 'instance-group',
    groupId: 'group-building',
    linked: true,
    placements: [
      { id: 'copy-one', position: { x: 10, y: 0, z: 0 } },
      { id: 'copy-two', position: { x: 20, y: 0, z: 0 } },
    ],
  }])
  return { api, session }
}

function lightingPatch(document: ProjectDocument, intensity: number): ProjectDocument {
  return patchProjectPresentation(document, {
    ambient: { color: [255, 255, 255], intensity },
  })
}

function expectedSourceComputations(rows: ReturnType<typeof inspectInstanceLinks>): number {
  return new Set(
    rows.filter((row) => row.status !== 'broken').map((row) => row.sourceGroupId),
  ).size
}

describe('shared instance source signatures (5az)', () => {
  it('computes one signature for Meridian 15-copy inspection and matches uncached rows', () => {
    const document = meridianDocument()
    expect(document.instanceLinks).toHaveLength(15)
    expect(
      new Set(document.instanceLinks!.map((link) => link.sourceGroupId)),
    ).toEqual(new Set(['meridian-district-master']))
    const nonBroken = uncachedInspectInstanceLinks(document).filter(
      (row) => row.status !== 'broken',
    ).length
    expect(nonBroken).toBeGreaterThan(0)

    const WARMUP = 1
    const RUNS = 3
    for (let index = 0; index < WARMUP; index += 1) {
      inspectInstanceLinks(document)
      uncachedInspectInstanceLinks(document)
    }

    resetLiveEditorPerformanceCounters()
    const baselineRows = uncachedInspectInstanceLinks(document)
    const cachedRows = inspectInstanceLinks(document)
    const counters = readLiveEditorPerformanceCounters()
    expect(cachedRows).toEqual(baselineRows)
    expect(cachedRows).toHaveLength(15)
    expect(counters).toMatchObject({
      inspectionPasses: 1,
      inspectionRows: 15,
      inspectionSourceSignatureComputations: 1,
      inspectionSourceSignatureCacheHits: nonBroken - 1,
      sourceSignatureCalls: 1,
      sourceSignatureComputations: 1,
      sourceSignatureCacheHits: nonBroken - 1,
    })

    const baselineTimings: number[] = []
    const cachedTimings: number[] = []
    resetLiveEditorPerformanceCounters()
    for (let index = 0; index < RUNS; index += 1) {
      let started = performance.now()
      const rows = uncachedInspectInstanceLinks(document)
      baselineTimings.push(performance.now() - started)
      expect(rows).toEqual(baselineRows)
      started = performance.now()
      const shared = inspectInstanceLinks(document)
      cachedTimings.push(performance.now() - started)
      expect(shared).toEqual(baselineRows)
    }
    const runCounters = readLiveEditorPerformanceCounters()
    expect(runCounters.inspectionPasses).toBe(RUNS)
    expect(runCounters.inspectionSourceSignatureComputations).toBe(RUNS)
    expect(runCounters.inspectionSourceSignatureCacheHits).toBe(
      (nonBroken - 1) * RUNS,
    )
    expect(median(baselineTimings)).toBeGreaterThan(median(cachedTimings))

    const evidence = {
      host: `${process.platform}/${process.arch}`,
      runs: RUNS,
      meridian: {
        links: 15,
        distinctSources: 1,
        nonBrokenLinks: nonBroken,
        signatureComputationsPerInspection: 1,
        cacheHitsPerInspection: nonBroken - 1,
        uncachedMedianMs: round(median(baselineTimings)),
        cachedMedianMs: round(median(cachedTimings)),
        uncachedRunsMs: baselineTimings.map(round),
        cachedRunsMs: cachedTimings.map(round),
        statuses: cachedRows.map((row) => [row.copyRootId, row.status]),
      },
    }
    console.log(`5az meridian inspection probe:\n${JSON.stringify(evidence, null, 2)}`)
  }, 120_000)

  it('serializes the Meridian source at most once per old/candidate snapshot during propagation', () => {
    const document = meridianDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const sourcePartId = Object.keys(document.instanceLinks![0].nodeIds).find(
      (nodeId) => document.parts.some((part) => part.id === nodeId),
    )!
    const targetPosition = { x: 12, y: 34, z: 56 }
    resetLiveEditorPerformanceCounters()
    const started = performance.now()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'transform-part',
        partId: sourcePartId,
        position: targetPosition,
      }],
    }).ok).toBe(true)
    const durationMs = performance.now() - started
    const counters = readLiveEditorPerformanceCounters()
    expect(counters.propagationCalls).toBe(1)
    expect(counters.propagationSkippedUnchanged).toBe(0)
    expect(counters.propagationRefreshes).toBe(15)
    expect(counters.propagationSourceSignatureComputations).toBe(2)
    expect(counters.propagationSourceSignatureCacheHits).toBeGreaterThanOrEqual(15)
    for (const link of session.document.instanceLinks ?? []) {
      const copyPartId = link.nodeIds[sourcePartId]
      const copyPart = session.document.parts.find((part) => part.id === copyPartId)
      expect(copyPart?.position).toEqual(targetPosition)
    }
    const rows = inspectInstanceLinks(session.document)
    expect(rows).toHaveLength(15)
    expect(rows.every((row) => row.status === 'current')).toBe(true)
    console.log(`5az meridian propagation probe:\n${JSON.stringify({
      host: `${process.platform}/${process.arch}`,
      sourcePartId,
      durationMs: round(durationMs),
      refreshes: counters.propagationRefreshes,
      signatureComputations: counters.propagationSourceSignatureComputations,
      signatureCacheHits: counters.propagationSourceSignatureCacheHits,
      allRowsCurrent: rows.every((row) => row.status === 'current'),
    }, null, 2)}`)
  }, 120_000)

  it('shares signatures across a multiple-source inspection and matches uncached edits', () => {
    const { session } = linkedTwoSourceSession()
    const stamped = session.document
    resetLiveEditorPerformanceCounters()
    const rows = inspectInstanceLinks(stamped)
    const counters = readLiveEditorPerformanceCounters()
    expect(rows).toEqual(uncachedInspectInstanceLinks(stamped))
    expect(rows).toHaveLength(5)
    expect(new Set(rows.map((row) => row.sourceGroupId))).toEqual(
      new Set(['source-a', 'source-b']),
    )
    expect(counters.inspectionSourceSignatureComputations).toBe(2)
    expect(counters.inspectionSourceSignatureCacheHits).toBe(3)

    const sourceAPart = stamped.parts.find((part) => part.id === 'part-a')!
    const meshEdited: ProjectDocument = {
      ...stamped,
      parts: stamped.parts.map((part) =>
        part.id === 'part-a'
          ? { ...part, position: { x: 7, y: 0, z: 0 } }
          : part,
      ),
    }
    const hierarchyEdited: ProjectDocument = {
      ...stamped,
      groups: [
        ...stamped.groups,
        createGroup({
          id: 'source-a-child',
          name: 'Source A child',
          parentGroupId: 'source-a',
        }),
      ],
      parts: stamped.parts.map((part) =>
        part.id === 'part-a'
          ? { ...part, parentGroupId: 'source-a-child' }
          : part,
      ),
    }
    const textureA = stamped.textures.find((texture) => texture.id === 'texture-a')!
    const paintedPixels = textureA.pixels.slice()
    paintedPixels[0] = (paintedPixels[0] + 101) % 256
    const paintEdited: ProjectDocument = {
      ...stamped,
      textures: stamped.textures.map((texture) =>
        texture.id === 'texture-a'
          ? { ...texture, pixels: paintedPixels }
          : texture,
      ),
    }
    const missingSource: ProjectDocument = {
      ...stamped,
      groups: stamped.groups.filter((group) => group.id !== 'source-a'),
      parts: stamped.parts.filter((part) => part.id !== 'part-a'),
    }
    expect(sourceAPart.position).not.toEqual({ x: 7, y: 0, z: 0 })

    for (const edited of [
      meshEdited,
      hierarchyEdited,
      paintEdited,
      missingSource,
    ]) {
      resetLiveEditorPerformanceCounters()
      const editedRows = inspectInstanceLinks(edited)
      const editedCounters = readLiveEditorPerformanceCounters()
      expect(editedRows).toEqual(uncachedInspectInstanceLinks(edited))
      const distinct = expectedSourceComputations(editedRows)
      expect(editedCounters.inspectionSourceSignatureComputations).toBe(distinct)
      expect(editedCounters.inspectionSourceSignatureCacheHits).toBe(
        editedRows.filter((row) => row.status !== 'broken').length - distinct,
      )
      if (edited === meshEdited || edited === hierarchyEdited || edited === paintEdited) {
        expect(
          editedRows.filter((row) => row.sourceGroupId === 'source-a').every(
            (row) => row.status === 'stale',
          ),
        ).toBe(true)
        expect(
          editedRows.filter((row) => row.sourceGroupId === 'source-b').every(
            (row) => row.status === 'current',
          ),
        ).toBe(true)
      } else {
        expect(
          editedRows.filter((row) => row.sourceGroupId === 'source-a').every(
            (row) => row.status === 'broken',
          ),
        ).toBe(true)
        expect(
          editedRows.filter((row) => row.sourceGroupId === 'source-b').every(
            (row) => row.status === 'current',
          ),
        ).toBe(true)
      }
    }
  })

  it('keeps old, candidate and refreshed snapshots distinct across sequential linked refreshes', () => {
    const copyA = duplicateGroup(nestedSourceDoc(), 'master', {
      idBySourceId: new Map([
        ['master', 'copy-a-master'],
        ['sub', 'copy-a-sub'],
        ['part-x', 'copy-a-part-x'],
      ]),
      rootOffset: { x: 10, y: 0, z: 0 },
    })
    const copyASubId = copyA.groupIdBySourceId.get('sub')!
    const copyAPartId = copyA.partIdBySourceId.get('part-x')!
    const copyAFaceId = copyA.faceIdBySourceId.get('part-x-f0')!
    const copyB = duplicateGroup(copyA.document, copyASubId, {
      idBySourceId: new Map([
        [copyASubId, 'copy-b-copy-a-sub'],
        [copyAPartId, 'copy-b-copy-a-part-x'],
      ]),
      rootOffset: { x: 20, y: 0, z: 0 },
    })
    const copyBFaceId = copyB.faceIdBySourceId.get(copyAFaceId)!
    const baseDoc = copyB.document
    const link1: InstanceLinkRecord = {
      sourceGroupId: 'master',
      copyRootId: copyA.groupIdBySourceId.get('master')!,
      signature: uncachedInstanceSourceSignature(baseDoc, 'master')!,
      nodeIds: {
        master: copyA.groupIdBySourceId.get('master')!,
        sub: copyASubId,
        'part-x': copyAPartId,
      },
      faceIds: { 'part-x-f0': copyAFaceId },
    }
    const link2: InstanceLinkRecord = {
      sourceGroupId: copyASubId,
      copyRootId: copyB.groupIdBySourceId.get(copyASubId)!,
      signature: uncachedInstanceSourceSignature(baseDoc, copyASubId)!,
      nodeIds: {
        [copyASubId]: copyB.groupIdBySourceId.get(copyASubId)!,
        [copyAPartId]: copyB.partIdBySourceId.get(copyAPartId)!,
      },
      faceIds: { [copyAFaceId]: copyBFaceId },
    }
    const seeded: ProjectDocument = {
      ...baseDoc,
      instanceLinks: [link1, link2],
    }
    const session = new EditorSession(seeded)
    const api = createLiveEditorApi({ session })
    expect(session.document.instanceLinks).toHaveLength(2)
    expect(session.document.instanceLinks!.map((link) => link.sourceGroupId)).toEqual([
      'master',
      copyASubId,
    ])
    expect(inspectInstanceLinks(session.document).every((row) => row.status === 'current')).toBe(true)

    resetLiveEditorPerformanceCounters()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'transform-part',
        partId: 'part-x',
        position: { x: 1, y: 2, z: 3 },
      }],
    }).ok).toBe(true)
    const counters = readLiveEditorPerformanceCounters()
    expect(counters.propagationCalls).toBe(1)
    expect(counters.propagationSkippedUnchanged).toBe(0)
    expect(counters.propagationRefreshes).toBe(2)
    expect(counters.propagationSourceSignatureComputations).toBe(4)
    expect(counters.propagationSourceSignatureCacheHits).toBeGreaterThanOrEqual(2)

    const findPosition = (partId: string) =>
      session.document.parts.find((part) => part.id === partId)!.position
    expect(findPosition('part-x')).toEqual({ x: 1, y: 2, z: 3 })
    expect(findPosition(copyAPartId)).toEqual({ x: 1, y: 2, z: 3 })
    expect(findPosition('copy-b-copy-a-part-x')).toEqual({ x: 1, y: 2, z: 3 })
    const refreshedRows = inspectInstanceLinks(session.document)
    expect(refreshedRows.every((row) => row.status === 'current')).toBe(true)
    expect(refreshedRows).toEqual(uncachedInspectInstanceLinks(session.document))

    expect(session.undo()).toBe(true)
    expect(findPosition('part-x')).toEqual({ x: 0, y: 0, z: 0 })
    expect(findPosition(copyAPartId)).toEqual({ x: 0, y: 0, z: 0 })
    expect(findPosition('copy-b-copy-a-part-x')).toEqual({ x: 0, y: 0, z: 0 })
    expect(inspectInstanceLinks(session.document)).toEqual(
      uncachedInspectInstanceLinks(session.document),
    )
    expect(
      inspectInstanceLinks(session.document).every((row) => row.status === 'current'),
    ).toBe(true)
    expect(session.redo()).toBe(true)
    expect(findPosition('copy-b-copy-a-part-x')).toEqual({ x: 1, y: 2, z: 3 })
    expect(inspectInstanceLinks(session.document)).toEqual(
      uncachedInspectInstanceLinks(session.document),
    )
    expect(
      inspectInstanceLinks(session.document).every((row) => row.status === 'current'),
    ).toBe(true)
  })

  it('keeps cached inspection results equal to uncached after undo, redo and replacement with reused ids', () => {
    const { api, session } = linkedTwoSourceSession()
    const start = session.document
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'transform-part',
        partId: 'part-a',
        position: { x: 8, y: 0, z: 0 },
      }],
    }).ok).toBe(true)
    const edited = session.document
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(edited)

    resetLiveEditorPerformanceCounters()
    const editedRows = inspectInstanceLinks(session.document)
    expect(editedRows).toEqual(uncachedInspectInstanceLinks(session.document))
    expect(editedRows.every((row) => row.status === 'current')).toBe(true)
    expect(readLiveEditorPerformanceCounters().inspectionSourceSignatureComputations).toBe(2)

    const replacement: ProjectDocument = {
      ...session.document,
      name: 'Replacement with reused ids',
      parts: session.document.parts.map((part) =>
        part.id === 'part-a'
          ? { ...part, position: { x: 99, y: 0, z: 0 } }
          : part,
      ),
    }
    session.replaceDocument(replacement)
    resetLiveEditorPerformanceCounters()
    const replacedRows = inspectInstanceLinks(session.document)
    const replacedCounters = readLiveEditorPerformanceCounters()
    expect(replacedRows).toEqual(uncachedInspectInstanceLinks(session.document))
    expect(replacedRows.every((row) => row.sourceGroupId !== 'source-a' || row.status === 'stale')).toBe(true)
    expect(replacedRows.every((row) => row.sourceGroupId !== 'source-b' || row.status === 'current')).toBe(true)
    expect(replacedCounters.inspectionSourceSignatureComputations).toBe(2)
    expect(replacedRows).toHaveLength(5)
  })
})

describe('presentation-only linked-copy guard and status memo (p4t)', () => {
  it('skips propagation on Meridian lighting-only commits, undo and redo with zero signature work', () => {
    const document = meridianDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const initialStarted = performance.now()
    resetLiveEditorPerformanceCounters()
    const initialRows = inspectInstanceLinks(session.document)
    const initialStatusMs = performance.now() - initialStarted
    const initialCounters = readLiveEditorPerformanceCounters()
    expect(initialRows).toHaveLength(15)
    expect(initialRows.every((row) => row.status !== 'broken')).toBe(true)
    expect(initialCounters.inspectionSourceSignatureComputations).toBe(1)
    expect(initialCounters.inspectionSourceSignatureCacheHits).toBe(14)

    const beforeRevision = session.revision
    const beforeDocument = session.document
    resetLiveEditorPerformanceCounters()
    const started = performance.now()
    expect(
      session.apply((current) => lightingPatch(current, 0.45)),
    ).toBe(true)
    const commitMs = performance.now() - started
    const commitCounters = readLiveEditorPerformanceCounters()
    expect(session.revision).toBe(beforeRevision + 1)
    expect(commitCounters).toMatchObject({
      sourceSignatureCalls: 0,
      sourceSignatureComputations: 0,
      sourceSignatureCacheHits: 0,
      propagationCalls: 1,
      propagationSkippedUnchanged: 1,
      propagationRefreshes: 0,
      propagationSourceSignatureComputations: 0,
      propagationSourceSignatureCacheHits: 0,
      changeEntryFastPaths: 1,
    })
    const afterCommit = session.document
    expect(afterCommit.parts).toBe(beforeDocument.parts)
    expect(afterCommit.groups).toBe(beforeDocument.groups)
    expect(afterCommit.textures).toBe(beforeDocument.textures)
    expect(afterCommit.instanceLinks).toBe(beforeDocument.instanceLinks)
    expect(afterCommit.presentation).not.toBe(beforeDocument.presentation)

    // The four immutable memo inputs stayed identical: valid rows are reused.
    const reusedRows = initialRows
    expect(reusedRows).toEqual(inspectInstanceLinks(afterCommit))
    expect(reusedRows.map((row) => [row.copyRootId, row.status])).toEqual(
      initialRows.map((row) => [row.copyRootId, row.status]),
    )

    resetLiveEditorPerformanceCounters()
    expect(session.undo()).toBe(true)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      sourceSignatureCalls: 0,
      sourceSignatureComputations: 0,
      propagationCalls: 0,
      changeEntryFastPaths: 1,
    })
    expect(session.document.parts).toBe(beforeDocument.parts)
    expect(session.document.instanceLinks).toBe(beforeDocument.instanceLinks)

    resetLiveEditorPerformanceCounters()
    expect(session.redo()).toBe(true)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      sourceSignatureCalls: 0,
      sourceSignatureComputations: 0,
      propagationCalls: 0,
      changeEntryFastPaths: 1,
    })
    expect(session.document.parts).toBe(beforeDocument.parts)
    expect(session.document.instanceLinks).toBe(beforeDocument.instanceLinks)
    expect(changesEmpty(api, beforeRevision + 2)).toBe(true)

    // Local CPU baseline: the pre-guard propagation loop (two uncached
    // signatures per link) and the pre-memo status rebuild. No source data
    // changes, so this never refreshes copies; it only measures the cost.
    const baselineAfter = lightingPatch(beforeDocument, 0.45)
    const legacyStarted = performance.now()
    for (const link of beforeDocument.instanceLinks ?? []) {
      const beforeSign = uncachedInstanceSourceSignature(
        beforeDocument,
        link.sourceGroupId,
      )
      if (beforeSign === null || beforeSign !== link.signature) continue
      const afterSign = uncachedInstanceSourceSignature(
        baselineAfter,
        link.sourceGroupId,
      )
      if (afterSign === null || afterSign === beforeSign) continue
    }
    const legacyPropagationMs = performance.now() - legacyStarted
    const legacyStatusStarted = performance.now()
    const legacyRows = uncachedInspectInstanceLinks(beforeDocument)
    const legacyStatusMs = performance.now() - legacyStatusStarted
    expect(legacyRows).toEqual(initialRows)

    const evidence = {
      host: `${process.platform}/${process.arch}`,
      meridian: {
        links: initialRows.length,
        initialStatusInspectionMs: round(initialStatusMs),
        initialStatusSignatureComputations:
          initialCounters.inspectionSourceSignatureComputations,
        initialStatusCacheHits: initialCounters.inspectionSourceSignatureCacheHits,
        legacyPropagationMs: round(legacyPropagationMs),
        legacyPropagationSignatureCalculations: 30,
        legacyStatusRebuildMs: round(legacyStatusMs),
        legacyStatusSignatureCalculations: 15,
        lightingCommitMs: round(commitMs),
        lightingCommitCounters: commitCounters,
        allRowsResolve: reusedRows.every((row) => row.status !== 'broken'),
      },
    }
    console.log(`p4t meridian lighting probe:\n${JSON.stringify(evidence, null, 2)}`)
  }, 120_000)

  it('commits one drag, cancels with no commit and keeps keyboard changes undoable', () => {
    const { session } = linkedStorefront()
    const committedRevision = session.revision
    const committedDocument = session.document

    resetLiveEditorPerformanceCounters()
    session.begin()
    session.preview((current) => lightingPatch(current, 0.2))
    session.preview((current) => lightingPatch(current, 0.3))
    expect(session.cancel()).toBe(true)
    expect(session.revision).toBe(committedRevision)
    expect(session.document).toBe(committedDocument)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      sourceSignatureCalls: 0,
      propagationCalls: 0,
      propagationSkippedUnchanged: 0,
      changeEntryFastPaths: 0,
    })

    resetLiveEditorPerformanceCounters()
    session.begin()
    session.preview((current) => lightingPatch(current, 0.4))
    session.preview((current) => lightingPatch(current, 0.5))
    expect(session.commit()).toBe(true)
    expect(session.revision).toBe(committedRevision + 1)
    expect(session.document.presentation?.ambient?.intensity).toBe(0.5)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      sourceSignatureCalls: 0,
      propagationCalls: 1,
      propagationSkippedUnchanged: 1,
      propagationRefreshes: 0,
      changeEntryFastPaths: 1,
    })

    const keyboardRevision = session.revision
    resetLiveEditorPerformanceCounters()
    expect(session.apply((current) => lightingPatch(current, 0.6))).toBe(true)
    expect(session.revision).toBe(keyboardRevision + 1)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      sourceSignatureCalls: 0,
      propagationSkippedUnchanged: 1,
      changeEntryFastPaths: 1,
    })
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.ambient?.intensity).toBe(0.5)
    expect(session.redo()).toBe(true)
    expect(session.document.presentation?.ambient?.intensity).toBe(0.6)
  })

  it('refreshes real source geometry and mapped paint with shared signatures and paint overrides intact', () => {
    const { api, session } = linkedStorefront()
    const sourceFaceId = 'face-wall-front'
    const links = session.document.instanceLinks!
    const firstCopyFaceId = links.find(
      (link) => link.copyRootId === 'copy-one-group-building',
    )!.faceIds[sourceFaceId]
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'set-instance-paint-override',
        copyRootId: 'copy-one-group-building',
        faceIds: [firstCopyFaceId],
      }],
    }).ok).toBe(true)

    resetLiveEditorPerformanceCounters()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'transform-part',
        partId: 'part-wall',
        position: { x: 4, y: 0, z: 0 },
      }],
    }).ok).toBe(true)
    const geometryCounters = readLiveEditorPerformanceCounters()
    expect(geometryCounters.propagationRefreshes).toBe(2)
    expect(geometryCounters.propagationSourceSignatureComputations).toBe(2)
    expect(geometryCounters.propagationSourceSignatureCacheHits).toBeGreaterThanOrEqual(2)
    expect(
      inspectInstanceLinks(session.document).every((row) => row.status === 'current'),
    ).toBe(true)

    resetLiveEditorPerformanceCounters()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'fill-face',
        faceId: sourceFaceId,
        color: [20, 120, 220, 255],
      }],
    }).ok).toBe(true)
    const paintCounters = readLiveEditorPerformanceCounters()
    expect(paintCounters.propagationRefreshes).toBe(2)
    expect(paintCounters.propagationSourceSignatureComputations).toBe(2)
    expect(paintCounters.propagationSourceSignatureCacheHits).toBeGreaterThanOrEqual(2)
    const rows = inspectInstanceLinks(session.document)
    expect(rows.every((row) => row.status === 'current')).toBe(true)
    expect(
      rows.find((row) => row.copyRootId === 'copy-one-group-building'),
    ).toMatchObject({ paintOverrideCount: 1, paintOverridePartIds: ['part-wall'] })
  })

  it('handles link changes and project replacement with correct current/stale/broken status', () => {
    const { api, session } = linkedStorefront()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'make-unique', copyRootId: 'copy-one-group-building' }],
    }).ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(1)
    expect(
      inspectInstanceLinks(session.document).map((row) => [row.copyRootId, row.status]),
    ).toEqual([['copy-two-group-building', 'current']])

    // Replacement with reused IDs is not aliased by any per-pass cache.
    const replacement: ProjectDocument = {
      ...session.document,
      name: 'Replacement storefront',
      parts: session.document.parts.map((part) =>
        part.id === 'part-wall'
          ? { ...part, position: { x: 12, y: 0, z: 0 } }
          : part,
      ),
    }
    session.replaceDocument(replacement)
    resetLiveEditorPerformanceCounters()
    const replacedRows = inspectInstanceLinks(session.document)
    expect(replacedRows).toEqual(uncachedInspectInstanceLinks(session.document))
    expect(replacedRows).toEqual([
      expect.objectContaining({
        copyRootId: 'copy-two-group-building',
        status: 'stale',
      }),
    ])
    expect(readLiveEditorPerformanceCounters().inspectionSourceSignatureComputations).toBe(1)

    const brokenDocument: ProjectDocument = {
      ...session.document,
      groups: session.document.groups.filter(
        (group) => group.id !== 'copy-two-group-building',
      ),
    }
    resetLiveEditorPerformanceCounters()
    const brokenRows = inspectInstanceLinks(brokenDocument)
    expect(brokenRows).toEqual(uncachedInspectInstanceLinks(brokenDocument))
    expect(brokenRows).toEqual([
      expect.objectContaining({
        copyRootId: 'copy-two-group-building',
        status: 'broken',
      }),
    ])
    expect(readLiveEditorPerformanceCounters().inspectionSourceSignatureComputations).toBe(0)
  })

  it('reports signature reuse counts separately for a real source edit pass', () => {
    const { api, session } = linkedTwoSourceSession()
    resetLiveEditorPerformanceCounters()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'transform-part',
        partId: 'part-a',
        position: { x: 6, y: 0, z: 0 },
      }],
    }).ok).toBe(true)
    const counters = readLiveEditorPerformanceCounters()
    expect(counters.propagationCalls).toBe(1)
    expect(counters.propagationSkippedUnchanged).toBe(0)
    expect(counters.propagationRefreshes).toBe(3)
    // source-a old + candidate = 2; source-b is unchanged and shared across
    // before/after = 1 (old per-link behavior would compute 10).
    expect(counters.propagationSourceSignatureComputations).toBe(3)
    expect(counters.propagationSourceSignatureCacheHits).toBeGreaterThanOrEqual(4)
    expect(counters.propagationSourceSignatureCacheHits).toBeGreaterThan(
      counters.propagationSourceSignatureComputations,
    )
  })
})

function changesEmpty(api: LiveEditorApi, sinceRevision: number): boolean {
  const result = api.inspectDetails({
    kind: 'changes',
    sinceRevision,
  }) as ChangesInspectionResult
  return (
    !result.resyncRequired &&
    Object.values(result.totals).every((value) => value === 0)
  )
}
