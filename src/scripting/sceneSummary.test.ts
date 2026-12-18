import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  InspectionError,
  validateInspectionQuery,
  type SummaryInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const TEXTURE_ID = 'summary-tex'

interface Fixture {
  document: ProjectDocument
  selection?: { partIds: string[]; groupIds: string[]; faceIds: string[] }
}

function texture(ownerPartId = 'part-root-a'): TextureRecord {
  return {
    id: TEXTURE_ID,
    ownerPartId,
    width: 1,
    height: 1,
    pixels: Uint8Array.of(0, 0, 0, 255),
  }
}

function face(id: string, paintable: boolean): Face {
  const base = {
    id,
    vertexIds: ['v0', 'v1', 'v2'],
    baseColor: [1, 2, 3, 255] as const,
  }
  return paintable
    ? {
        ...base,
        textureId: TEXTURE_ID,
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 0, v: 1 },
        ],
      }
    : { ...base, textureId: null, slot: null, uvs: null }
}

function part(
  id: string,
  parentGroupId: string | null,
  faces: Face[],
): PartRecord {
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
      faces: faces.map((f) => ({
        ...f,
        vertexIds: f.vertexIds.map((v) => `${id}-${v}`),
      })),
    },
  })
}

function group(id: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name: id, parentGroupId })
}

function emptyFixture(): Fixture {
  return { document: createProject({ id: 'p-empty', name: 'Empty' }) }
}

function nestedFixture(): Fixture {
  const document = createProject({
    id: 'p-nested',
    name: 'Nested',
    groups: [group('g-root'), group('g-child', 'g-root'), group('g-empty')],
    parts: [
      part('part-root-a', 'g-root', [
        face('f-root-a-0', true),
        face('f-root-a-1', false),
      ]),
      part('part-root-b', 'g-root', [face('f-root-b-0', false)]),
      part('part-child-a', 'g-child', [
        face('f-child-a-0', true),
        face('f-child-a-1', true),
        face('f-child-a-2', false),
      ]),
      part('part-loose', null, [face('f-loose-0', true)]),
    ],
    textures: [texture()],
    clips: [
      { id: 'clip-a', name: 'A', endFrame: 24, loop: false, tracks: [] },
      { id: 'clip-b', name: 'B', endFrame: 24, loop: true, tracks: [] },
    ],
  })
  return {
    document,
    selection: {
      partIds: ['part-root-a', 'part-child-a'],
      groupIds: ['g-root'],
      faceIds: ['f-root-a-0', 'f-child-a-0', 'f-loose-0'],
    },
  }
}

/** Deterministic generated scene: exact face total spread over parts/groups. */
function generatedFixture(targetFaces: number): Fixture {
  const facesPerPart = 250
  const partCount = Math.ceil(targetFaces / facesPerPart)
  const groups = [group('g0'), group('g1', 'g0'), group('g2', 'g0')]
  const parts: PartRecord[] = []
  let remaining = targetFaces
  for (let index = 0; index < partCount; index += 1) {
    const count = Math.min(facesPerPart, remaining)
    remaining -= count
    const faces: Face[] = []
    for (let faceIndex = 0; faceIndex < count; faceIndex += 1) {
      faces.push(face(`f${index}-${faceIndex}`, faceIndex % 4 === 0))
    }
    parts.push(part(`p${index}`, groups[index % groups.length].id, faces))
  }
  return {
    document: createProject({
      id: `p-gen-${targetFaces}`,
      name: 'Generated',
      groups,
      parts,
      textures: [texture('p0')],
    }),
  }
}

function manyGroupsFixture(groupCount: number): Fixture {
  return {
    document: createProject({
      id: 'p-many-groups',
      name: 'Many groups',
      groups: Array.from({ length: groupCount }, (_, i) => group(`g${i}`)),
      parts: [part('p0', 'g0', [face('f0', false)])],
    }),
  }
}

function apiFor(fixture: Fixture): LiveEditorApi {
  const session = new EditorSession(fixture.document)
  return createLiveEditorApi({
    session,
    ...(fixture.selection ? { getSelection: () => fixture.selection! } : {}),
  })
}

function summary(api: LiveEditorApi): SummaryInspectionResult {
  return api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/**
 * Complete MCP envelope bytes, mirroring the Rust sidecar `tool_result`
 * shape: one text block duplicating the JSON plus `structuredContent`.
 */
function mcpEnvelopeBytes(result: unknown): number {
  const text = JSON.stringify(result)
  return utf8Bytes({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text }],
      structuredContent: result,
      isError: false,
    },
  })
}

function totalsFromFullInspection(api: LiveEditorApi) {
  const full = api.inspect()
  return {
    revision: full.revision,
    groupCount: full.groups.length,
    partCount: full.parts.length,
    faceCount: full.faces.length,
    paintableFaceCount: full.faces.filter((f) => f.paintable).length,
  }
}

describe('scene summary inspection', () => {
  it('reports zero totals for an empty scene in one call', () => {
    const api = apiFor(emptyFixture())
    const result = summary(api)

    expect(result).toEqual({
      kind: 'summary',
      revision: 0,
      projectName: 'Empty',
      generation: 'p-empty#1.0.session.0',
      selection: { partCount: 0, groupCount: 0, faceCount: 0 },
      totals: {
        partCount: 0,
        groupCount: 0,
        faceCount: 0,
        paintableFaceCount: 0,
        clipCount: 0,
        materialCount: 0,
      },
      groups: [],
      nextCursor: null,
    })
    expect(utf8Bytes(result)).toBe(MEASURED.empty.structured)
    expect(mcpEnvelopeBytes(result)).toBe(MEASURED.empty.envelope)
    expect(utf8Bytes(result)).toBeLessThan(5000)
    expect('faces' in result).toBe(false)
  })

  it('matches full-inspection totals on a nested scene with clips and selection', () => {
    const api = apiFor(nestedFixture())
    const result = summary(api)
    const full = totalsFromFullInspection(api)

    expect(result.revision).toBe(full.revision)
    expect(result.totals).toEqual({
      partCount: full.partCount,
      groupCount: full.groupCount,
      faceCount: full.faceCount,
      paintableFaceCount: full.paintableFaceCount,
      clipCount: 2,
      materialCount: 0,
    })
    expect(result.selection).toEqual({
      partCount: 2,
      groupCount: 1,
      faceCount: 3,
    })
    // Direct-child counts only: root has 2 parts + 1 subgroup, child has
    // 3 parts, empty group has none; loose part belongs to no group row.
    expect(result.groups).toEqual([
      {
        groupId: 'g-root',
        parentGroupId: null,
        partCount: 2,
        groupCount: 1,
        faceCount: 3,
        paintableFaceCount: 1,
      },
      {
        groupId: 'g-child',
        parentGroupId: 'g-root',
        partCount: 1,
        groupCount: 0,
        faceCount: 3,
        paintableFaceCount: 2,
      },
      {
        groupId: 'g-empty',
        parentGroupId: null,
        partCount: 0,
        groupCount: 0,
        faceCount: 0,
        paintableFaceCount: 0,
      },
    ])
    expect(result.nextCursor).toBeNull()
    expect(utf8Bytes(result)).toBe(MEASURED.nested.structured)
    expect(mcpEnvelopeBytes(result)).toBe(MEASURED.nested.envelope)
    expect(utf8Bytes(result)).toBeLessThan(5000)
  })

  it.each([
    ['4k', 4096],
    ['12k', 12288],
  ] as const)('matches full totals and stays under 5,000 bytes on the %s-face fixture', (label, target) => {
    const api = apiFor(generatedFixture(target))
    const result = summary(api)
    const full = totalsFromFullInspection(api)

    expect(result.totals).toEqual({
      partCount: full.partCount,
      groupCount: full.groupCount,
      faceCount: target,
      paintableFaceCount: full.paintableFaceCount,
      clipCount: 0,
      materialCount: 0,
    })
    expect(result.groups).toHaveLength(full.groupCount)
    const structured = utf8Bytes(result)
    const envelope = mcpEnvelopeBytes(result)
    const fullBytes = utf8Bytes(api.inspect())
    expect(structured).toBe(MEASURED[label].structured)
    expect(envelope).toBe(MEASURED[label].envelope)
    expect(structured).toBeLessThan(5000)
    expect(fullBytes).toBeGreaterThan(structured * 10)
    expect('faces' in result).toBe(false)
  })

  it('pages group counts with a cursor and never exceeds the byte budget per page', () => {
    const api = apiFor(manyGroupsFixture(130))
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let calls = 0
    do {
      const page = api.inspectDetails({
        kind: 'summary',
        ...(cursor ? { cursor } : {}),
      }) as SummaryInspectionResult
      calls += 1
      expect(page.groups.length).toBeLessThanOrEqual(64)
      expect(utf8Bytes(page)).toBeLessThan(5000)
      expect(page.totals.groupCount).toBe(130)
      seen.push(...page.groups.map((row) => row.groupId))
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)

    expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => `g${i}`))
    expect(calls).toBeGreaterThan(1)
  })

  it('rejects a stale cursor and an out-of-range offset', () => {
    const session = new EditorSession(manyGroupsFixture(130).document)
    const api = createLiveEditorApi({ session })
    const first = summary(api)
    expect(first.nextCursor).not.toBeNull()

    // Advance the revision so the first page cursor is stale.
    session.apply((document) => ({ ...document, name: 'Changed' }))

    let stale: unknown
    try {
      api.inspectDetails({ kind: 'summary', cursor: first.nextCursor })
    } catch (error) {
      stale = error
    }
    expect(stale).toBeInstanceOf(InspectionError)
    expect((stale as InspectionError).code).toBe('stale-revision')

    const outOfRange = (): unknown =>
      api.inspectDetails({
        kind: 'summary',
        cursor: { revision: session.revision, offset: 9999 },
      })
    expect(outOfRange).toThrowError(InspectionError)
    try {
      outOfRange()
    } catch (error) {
      expect((error as InspectionError).code).toBe('invalid-arguments')
    }
  })

  it('rejects malformed summary queries', () => {
    const api = apiFor(emptyFixture())
    for (const query of [
      { kind: 'summary', faceId: 'f0' },
      { kind: 'summary', cursor: { revision: 0, offset: 0 } },
      { kind: 'summary', cursor: { revision: -1, offset: 1 } },
      { kind: 'summary', cursor: 'next' },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
      let caught: unknown
      try {
        api.inspectDetails(query)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(InspectionError)
      expect((caught as InspectionError).code).toBe('invalid-arguments')
    }
  })

  it('counts directly from the document without constructing full-inspection rows', () => {
    const faceFieldReads: string[] = []
    const trappedFace = (id: string, paintable: boolean): Face => {
      const target = face(id, paintable)
      return new Proxy(target, {
        get(t, property, receiver) {
          faceFieldReads.push(String(property))
          return Reflect.get(t, property, receiver)
        },
      })
    }
    let vertexReads = 0
    const vertices = new Proxy(
      [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      {
        get(t, property, receiver) {
          vertexReads += 1
          return Reflect.get(t, property, receiver)
        },
      },
    )
    const trappedPart = createPart({
      id: 'part-trapped',
      name: 'Trapped',
      mesh: {
        vertices,
        faces: [trappedFace('f-trapped-0', true), trappedFace('f-trapped-1', false)],
      } as PartRecord['mesh'],
    })
    const document = createProject({
      id: 'p-trapped',
      name: 'Trapped',
      groups: [group('g-trapped')],
      parts: [{ ...trappedPart, parentGroupId: 'g-trapped' }],
      textures: [texture('part-trapped')],
    })
    const api = apiFor({ document })

    // Session construction validated the document; clear the counters so
    // only reads during the summary call itself are measured.
    faceFieldReads.length = 0
    vertexReads = 0

    const result = summary(api)

    expect(result.totals).toMatchObject({
      partCount: 1,
      groupCount: 1,
      faceCount: 2,
      paintableFaceCount: 1,
    })
    // Full inspection reads baseColor/id per face and every vertex for
    // bounds; the summary path must read neither.
    expect(faceFieldReads).not.toContain('baseColor')
    expect(faceFieldReads).not.toContain('id')
    expect(faceFieldReads).not.toContain('vertexIds')
    expect(vertexReads).toBe(0)

    // Sanity: the traps do fire for full inspection.
    faceFieldReads.length = 0
    vertexReads = 0
    api.inspect()
    expect(faceFieldReads).toContain('baseColor')
    expect(vertexReads).toBeGreaterThan(0)
  })

  it('leaves the no-argument inspection contract unchanged', () => {
    const fixture = nestedFixture()
    const api = apiFor(fixture)
    const full = api.inspect()
    expect(full).toMatchObject({ revision: 0 })
    expect(full.parts.map((p) => p.id)).toEqual([
      'part-root-a',
      'part-root-b',
      'part-child-a',
      'part-loose',
    ])
    expect(full.faces).toHaveLength(7)
    expect(full.selection).toEqual(fixture.selection)
  })
})

/**
 * Recorded UTF-8 byte lengths (structured result JSON and the complete MCP
 * envelope mirroring the Rust sidecar framing) for each reference fixture,
 * measured against this implementation. Update only with the implementation.
 */
const MEASURED = {
  empty: { structured: 286, envelope: 722 },
  nested: { structured: 617, envelope: 1428 },
  '4k': { structured: 626, envelope: 1448 },
  '12k': { structured: 634, envelope: 1464 },
} as const
