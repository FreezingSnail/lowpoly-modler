import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { PAINT_SLOT_SIZE, paintSlotLocation } from '../paint/allocateUv'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_GENERATED_FACES_PER_BATCH,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_EXPANSION_WORK_PER_BATCH,
  MAX_GENERATED_PARTS_PER_BATCH,
  validateEditBatch,
  type ChangesInspectionResult,
} from './editDsl'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface BoxOptions {
  position?: Vec3
  parentGroupId?: string | null
  name?: string
  scale?: Vec3
  pivot?: Vec3
  /** Total face count (box has 6; extras are triangles on the first verts). */
  faceCount?: number
  /** Total vertex count (box has 8; extras are isolated vertices). */
  vertexCount?: number
}

function boxPart(id = 'tile', options: BoxOptions = {}): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const vertexCount = options.vertexCount ?? 8
  for (let index = 8; index < vertexCount; index += 1) {
    mesh.vertices.push({
      id: `${id}-extra-vertex-${index}`,
      position: { x: index, y: 0, z: 0 },
    })
  }
  const faceCount = options.faceCount ?? 6
  for (let index = 6; index < faceCount; index += 1) {
    const face: SolidFace = {
      id: `${id}-extra-face-${index}`,
      vertexIds: [
        mesh.vertices[0].id,
        mesh.vertices[1].id,
        mesh.vertices[2].id,
      ],
      baseColor: [9, 9, 9, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    mesh.faces.push(face)
  }
  return createPart({
    id,
    name: options.name ?? 'Tile',
    parentGroupId: options.parentGroupId ?? null,
    transform: {
      position: options.position ?? { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: options.scale ?? { x: 1, y: 1, z: 1 },
      pivot: options.pivot ?? { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findTexture(document: ProjectDocument, textureId: string): TextureRecord {
  const texture = document.textures.find((candidate) => candidate.id === textureId)
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

type Api = ReturnType<typeof setup>['api']

function batch(baseRevision: number, commands: unknown[], extra: object = {}) {
  return { dslVersion: 1, baseRevision, ...extra, commands }
}

function linear(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'linear-array',
    partId: 'tile',
    offset: { x: 2, y: 0, z: 0 },
    count: 4,
    idPrefix: 'row',
    ...overrides,
  }
}

function expectRejected(
  api: Api,
  session: EditorSession,
  doc: ProjectDocument,
  value: unknown,
) {
  const result = api.execute(value)
  expect(result.ok).toBe(false)
  expect(session.document).toBe(doc)
  return result
}

function issuesOf(result: ReturnType<Api['execute']>) {
  return result.ok ? [] : result.issues
}

// ---------------------------------------------------------------------------
// Validator (shape) tests
// ---------------------------------------------------------------------------

describe('linear-array validation', () => {
  const wrap = (command: unknown) => batch(0, [command])

  it('accepts the minimal command, explicit includeSource false, and the step cap', () => {
    expect(validateEditBatch(wrap(linear()))).toEqual([])
    expect(validateEditBatch(wrap(linear({ includeSource: false })))).toEqual([])
    expect(
      validateEditBatch(wrap(linear({ count: MAX_EXPANSION_STEPS_PER_COMMAND }))),
    ).toEqual([])
    expect(
      validateEditBatch(wrap(linear({ count: 1 }))),
    ).toEqual([])
  })

  it('requires partId, offset, count and idPrefix', () => {
    for (const field of ['partId', 'offset', 'count', 'idPrefix']) {
      const command = linear()
      delete command[field]
      const issues = validateEditBatch(wrap(command))
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'missing-field',
          path: `commands[0].${field}`,
          field,
        }),
      )
    }
  })

  it('rejects invalid counts with invalid-count', () => {
    for (const count of [0, -1, 1.5, MAX_EXPANSION_STEPS_PER_COMMAND + 1, NaN, Infinity, '4', null]) {
      const issues = validateEditBatch(wrap(linear({ count })))
      expect(issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count', field: 'count' }),
      )
    }
  })

  it('rejects non-finite or malformed offsets', () => {
    for (const offset of [
      { x: NaN, y: 0, z: 0 },
      { x: 0, y: Infinity, z: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 0, z: 0, w: 1 },
      'east',
      null,
    ]) {
      const codes = validateEditBatch(wrap(linear({ offset }))).map((i) => i.code)
      expect(codes.some((code) => code === 'invalid-transform' || code === 'unknown-field')).toBe(true)
    }
    // Zero offset is finite and legal: copies stack on the source position.
    expect(validateEditBatch(wrap(linear({ offset: { x: 0, y: 0, z: 0 } })))).toEqual([])
  })

  it('rejects a non-boolean includeSource', () => {
    for (const includeSource of ['yes', 1, 0, null]) {
      const issues = validateEditBatch(wrap(linear({ includeSource })))
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-source-inclusion',
          path: 'commands[0].includeSource',
          field: 'includeSource',
        }),
      )
    }
  })

  it('rejects blank or non-stable idPrefix values', () => {
    for (const idPrefix of ['', ' ', '-row', 'row row', 7]) {
      const codes = validateEditBatch(wrap(linear({ idPrefix }))).map((i) => i.code)
      expect(codes).toContain('invalid-id')
    }
  })

  it('rejects an idPrefix whose generated ids would exceed the stable-id length', () => {
    // 125 chars + "-256" (includeSource false, count 256) = 129 > 128.
    const tooLong = validateEditBatch(
      wrap(linear({ idPrefix: 'a'.repeat(125), count: 256, includeSource: false })),
    )
    expect(tooLong).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )
    // 124 chars + "-256" = 128 exactly: accepted.
    expect(
      validateEditBatch(
        wrap(linear({ idPrefix: 'a'.repeat(124), count: 256, includeSource: false })),
      ),
    ).toEqual([])
    // count 1 with the source included generates no ids, so a 128-char prefix passes.
    expect(
      validateEditBatch(wrap(linear({ idPrefix: 'a'.repeat(128), count: 1 }))),
    ).toEqual([])
  })

  it('rejects unknown fields and blank partId references', () => {
    const issues = validateEditBatch(wrap(linear({ stepRotation: 3 })))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].stepRotation', field: 'stepRotation' }),
    )
    const blank = validateEditBatch(wrap(linear({ partId: '  ' })))
    expect(blank).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId', field: 'partId' }),
    )
  })

  it('counts as one command toward the 64-command envelope', () => {
    const fillers = Array.from({ length: 63 }, () => ({
      type: 'transform-part',
      partId: 'tile',
      position: { x: 0, y: 0, z: 0 },
    }))
    expect(validateEditBatch(batch(0, [...fillers, linear()]))).toEqual([])
    const codes = validateEditBatch(batch(0, [...fillers, linear(), linear()])).map((i) => i.code)
    expect(codes).toContain('batch-too-large')
  })
})

// ---------------------------------------------------------------------------
// Planner semantics
// ---------------------------------------------------------------------------

describe('linear-array planning', () => {
  it('places step k at source position + k*offset, inheriting transform, name and parent', () => {
    const source = boxPart('tile', {
      position: { x: 1, y: 2, z: 3 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0.25, y: 0, z: 0 },
    })
    const start = createProject({ parts: [source] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 4 })]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['row-1', 'row-2', 'row-3'])
    const expectedFaces = ['row-1', 'row-2', 'row-3'].flatMap((id) =>
      findPart(session.document, id).mesh.faces.map((face) => face.id),
    )
    expect(result.affected.faceIds).toEqual(expectedFaces)
    for (let step = 1; step <= 3; step += 1) {
      const copy = findPart(session.document, `row-${step}`)
      expect(copy.position).toEqual({
        x: 1 + 2 * step,
        y: 2,
        z: 3,
      })
      expect(copy.rotation).toEqual(source.rotation)
      expect(copy.scale).toEqual(source.scale)
      expect(copy.pivot).toEqual(source.pivot)
      expect(copy.parentGroupId).toBeNull()
      expect(copy.name).toBe(`Tile ${step}`)
    }
    // Source is untouched and kept its own ids.
    expect(findPart(session.document, 'tile')).toBe(source)
    expect(session.document.parts).toHaveLength(4)
  })

  it('includeSource false starts copies at step 1 and counts count copies', () => {
    const start = createProject({
      parts: [boxPart('tile', { position: { x: 1, y: 0, z: 0 } })],
    })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 3, includeSource: false })]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['row-1', 'row-2', 'row-3'])
    expect(findPart(session.document, 'row-1').position).toEqual({ x: 3, y: 0, z: 0 })
    expect(findPart(session.document, 'row-2').position).toEqual({ x: 5, y: 0, z: 0 })
    expect(findPart(session.document, 'row-3').position).toEqual({ x: 7, y: 0, z: 0 })
    expect(session.document.parts).toHaveLength(4)
  })

  it('count 1 with the source included is a valid no-op', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 1 })]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected).toEqual({ partIds: [], faceIds: [] })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('count 1 without the source creates exactly one step-1 copy', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 1, includeSource: false })]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['row-1'])
    expect(findPart(session.document, 'row-1').position).toEqual({ x: 2, y: 0, z: 0 })
  })

  it('allows a zero offset: copies stack exactly on the source position', () => {
    const start = createProject({
      parts: [boxPart('tile', { position: { x: 4, y: 5, z: 6 } })],
    })
    const { session, api } = setup(start)

    const result = api.execute(
      batch(0, [linear({ count: 3, offset: { x: 0, y: 0, z: 0 } })]),
    )

    expect(result.ok).toBe(true)
    expect(findPart(session.document, 'row-1').position).toEqual({ x: 4, y: 5, z: 6 })
    expect(findPart(session.document, 'row-2').position).toEqual({ x: 4, y: 5, z: 6 })
  })

  it('rejects an offset whose stepped positions overflow to non-finite', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [linear({ count: 3, includeSource: false, offset: { x: 1e308, y: 0, z: 0 } })]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'invalid-transform', path: 'commands[0].offset', field: 'offset' }),
    )
    expect(session.canUndo).toBe(false)
  })

  it('parents copies to the source parent in nested groups, with parent-local positions', () => {
    const outer = createGroup({ id: 'group-outer', name: 'Outer' })
    const inner = createGroup({
      id: 'group-inner',
      name: 'Inner',
      parentGroupId: 'group-outer',
      transform: {
        position: { x: 100, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const source = boxPart('tile', {
      parentGroupId: 'group-inner',
      position: { x: 1, y: 1, z: 1 },
    })
    const start = createProject({ groups: [outer, inner], parts: [source] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 3, offset: { x: 0, y: 5, z: 0 } })]))

    expect(result.ok).toBe(true)
    const copy = findPart(session.document, 'row-2')
    expect(copy.parentGroupId).toBe('group-inner')
    expect(copy.position).toEqual({ x: 1, y: 11, z: 1 })
  })

  it('rejects a locked source and a locked ancestor group', () => {
    const inner = createGroup({ id: 'group-inner', name: 'Inner' })
    const source = boxPart('tile', { parentGroupId: 'group-inner' })
    const start = createProject({ groups: [inner], parts: [source] })

    const lockedSource = setup(start, ['tile'])
    const sourceResult = expectRejected(
      lockedSource.api,
      lockedSource.session,
      start,
      batch(0, [linear()]),
    )
    expect(issuesOf(sourceResult)).toContainEqual(
      expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }),
    )

    const lockedAncestor = setup(start, ['group-inner'])
    const ancestorResult = expectRejected(
      lockedAncestor.api,
      lockedAncestor.session,
      start,
      batch(0, [linear()]),
    )
    expect(issuesOf(ancestorResult)).toContainEqual(
      expect.objectContaining({ code: 'part-locked', path: 'commands[0].partId', field: 'partId' }),
    )
    expect(issuesOf(ancestorResult)[0].message).toContain('group-inner')
  })

  it('rejects unknown and group sources as unknown-part', () => {
    const group = createGroup({ id: 'group-a', name: 'A' })
    const start = createProject({ groups: [group], parts: [boxPart()] })
    const { session, api } = setup(start)

    for (const partId of ['missing', 'group-a']) {
      const result = expectRejected(api, session, start, batch(0, [linear({ partId })]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', path: 'commands[0].partId', field: 'partId' }),
      )
    }
  })

  it('rejects generated ids that collide with existing parts or groups', () => {
    const group = createGroup({ id: 'row-3', name: 'Taken' })
    const start = createProject({
      groups: [group],
      parts: [boxPart(), boxPart('row-1')],
    })
    const { session, api } = setup(start)

    const result = expectRejected(api, session, start, batch(0, [linear({ count: 4 })]))

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )
    expect(session.canUndo).toBe(false)
  })

  it('rejects generated ids colliding with an earlier command in the same batch', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [
        { type: 'duplicate-part', partId: 'tile', newPartId: 'row-1' },
        linear({ count: 3 }),
      ]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'duplicate-id',
        path: 'commands[1].idPrefix',
        commandIndex: 1,
        field: 'idPrefix',
      }),
    )
    expect(session.document.parts.map((p) => p.id)).toEqual(['tile'])
  })

  it('uses sequential semantics: a source deleted earlier in the batch is unknown', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [{ type: 'delete-part', partId: 'tile' }, linear()]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'unknown-part',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(session.canUndo).toBe(false)
  })

  it('uses sequential semantics: a source created earlier in the batch can be arrayed', () => {
    const start = createProject({
      parts: [boxPart('tile', { position: { x: 1, y: 0, z: 0 } })],
    })
    const { session, api } = setup(start)

    const result = api.execute(
      batch(0, [
        { type: 'duplicate-part', partId: 'tile', newPartId: 'tile-copy' },
        {
          type: 'transform-part',
          partId: 'tile-copy',
          position: { x: 10, y: 0, z: 0 },
        },
        linear({ partId: 'tile-copy', count: 3, idPrefix: 'copy-row' }),
      ]),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['tile-copy', 'copy-row-1', 'copy-row-2'])
    expect(findPart(session.document, 'copy-row-2').position).toEqual({ x: 14, y: 0, z: 0 })
  })

  it('rolls back the whole batch when a sibling command fails after the array', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [
        linear({ count: 5 }),
        { type: 'transform-part', partId: 'missing', position: { x: 0, y: 0, z: 0 } },
      ]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'unknown-part', commandIndex: 1 }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((p) => p.id)).toEqual(['tile'])
  })

  it('matches repeated duplicate-part geometry and transform inheritance', () => {
    const makeStart = () =>
      createProject({
        parts: [
          boxPart('tile', {
            position: { x: 1, y: 0, z: 0 },
            scale: { x: 2, y: 1, z: 1 },
            pivot: { x: 0.25, y: 0, z: 0 },
          }),
        ],
      })

    const arrayRun = setup(makeStart())
    const arrayResult = arrayRun.api.execute(batch(0, [linear({ count: 4 })]))
    expect(arrayResult.ok).toBe(true)

    const dupRun = setup(makeStart())
    const dupCommands: unknown[] = []
    for (let step = 1; step <= 3; step += 1) {
      dupCommands.push({
        type: 'duplicate-part',
        partId: 'tile',
        newPartId: `row-${step}`,
        name: `Tile ${step}`,
      })
      dupCommands.push({
        type: 'transform-part',
        partId: `row-${step}`,
        position: { x: 1 + 2 * step, y: 0, z: 0 },
      })
    }
    const dupResult = dupRun.api.execute(batch(0, dupCommands))
    expect(dupResult.ok).toBe(true)

    for (let step = 1; step <= 3; step += 1) {
      const fromArray = findPart(arrayRun.session.document, `row-${step}`)
      const fromDup = findPart(dupRun.session.document, `row-${step}`)
      expect(fromArray.position).toEqual(fromDup.position)
      expect(fromArray.rotation).toEqual(fromDup.rotation)
      expect(fromArray.scale).toEqual(fromDup.scale)
      expect(fromArray.pivot).toEqual(fromDup.pivot)
      expect(fromArray.parentGroupId).toBe(fromDup.parentGroupId)
      expect(fromArray.name).toBe(fromDup.name)
      expect(fromArray.mesh.vertices.map((v) => v.position)).toEqual(
        fromDup.mesh.vertices.map((v) => v.position),
      )
      expect(fromArray.mesh.faces.map((f) => f.baseColor)).toEqual(
        fromDup.mesh.faces.map((f) => f.baseColor),
      )
      expect(fromArray.mesh.faces.map((f) => f.vertexIds.length)).toEqual(
        fromDup.mesh.faces.map((f) => f.vertexIds.length),
      )
      // Fresh ids everywhere, never the source's.
      expect(fromArray.mesh.faces.map((f) => f.id)).not.toEqual(
        findPart(arrayRun.session.document, 'tile').mesh.faces.map((f) => f.id),
      )
    }
  })

  it('starts copies without animation tracks while the source keeps its track', () => {
    const start = createProject({
      parts: [boxPart()],
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'tile',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 3 })]))

    expect(result.ok).toBe(true)
    const tracked = session.document.clips.flatMap((clip) =>
      clip.tracks.map((track) => track.nodeId),
    )
    expect(tracked).toEqual(['tile'])
  })

  it('runs through the asynchronous execution path too', async () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = await api.executeAsync(batch(0, [linear({ count: 3 })]))

    expect(result.ok).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toContain('row-2')
  })
})

// ---------------------------------------------------------------------------
// Paint independence
// ---------------------------------------------------------------------------

function slotBytes(texture: TextureRecord, slot: number): number[] {
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const bytes: number[] = []
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const offset = ((location.y + row) * texture.width + location.x) * 4
    bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
  }
  return bytes
}

describe('linear-array paint independence', () => {
  it('gives each copy a fresh atlas region; repainting one copy leaves the others intact', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)
    const BG = [10, 20, 30, 255] as const
    const FILL = [200, 100, 50, 255] as const

    const paintable = api.execute(
      batch(0, [{ type: 'make-face-paintable', faceId: 'tile-face-front' }]),
    )
    expect(paintable.ok).toBe(true)
    const filled = api.execute(
      batch(1, [{ type: 'fill-face', faceId: 'tile-face-front', color: [...BG] }]),
    )
    expect(filled.ok).toBe(true)

    const sourceFace = findPart(session.document, 'tile').mesh.faces[2] as MappedFace
    expect(sourceFace.id).toBe('tile-face-front')
    const atlasId = sourceFace.textureId
    const sourceBytes = slotBytes(findTexture(session.document, atlasId), sourceFace.slot)

    const arrayed = api.execute(batch(2, [linear({ count: 3 })]))
    expect(arrayed.ok).toBe(true)

    const copy1Face = findPart(session.document, 'row-1').mesh.faces[2] as MappedFace
    const copy2Face = findPart(session.document, 'row-2').mesh.faces[2] as MappedFace
    expect(copy1Face.slot).not.toBe(sourceFace.slot)
    expect(copy2Face.slot).not.toBe(sourceFace.slot)
    expect(copy1Face.slot).not.toBe(copy2Face.slot)
    expect(copy1Face.textureId).toBe(atlasId)
    const atlasNow = findTexture(session.document, atlasId)
    expect(slotBytes(atlasNow, copy1Face.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlasNow, copy2Face.slot)).toEqual(sourceBytes)

    const repainted = api.execute(
      batch(3, [{ type: 'fill-face', faceId: copy1Face.id, color: [...FILL] }]),
    )
    expect(repainted.ok).toBe(true)
    const atlasAfter = findTexture(session.document, atlasId)
    expect(slotBytes(atlasAfter, copy1Face.slot)).not.toEqual(sourceBytes)
    expect(slotBytes(atlasAfter, sourceFace.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlasAfter, copy2Face.slot)).toEqual(sourceBytes)
  })
})

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

describe('linear-array expansion budgets', () => {
  it('passes at the per-command face cap and fails over it before any change', () => {
    // 16-face source, 256 copies (includeSource false) = 4096 faces exactly.
    const atCapStart = createProject({ parts: [boxPart('tile', { faceCount: 16 })] })
    const atCap = setup(atCapStart)
    const atCapResult = atCap.api.execute(
      batch(0, [linear({ count: 256, includeSource: false })]),
    )
    expect(atCapResult.ok).toBe(true)
    expect(atCap.session.document.parts).toHaveLength(257)
    const generatedFaces = atCap.session.document.parts
      .filter((p) => p.id !== 'tile')
      .reduce((sum, p) => sum + p.mesh.faces.length, 0)
    expect(generatedFaces).toBe(MAX_EXPANSION_FACES_PER_COMMAND)

    // 17-face source, 256 copies = 4352 faces > cap. Seed history first so
    // the assertion proves revision/document/history are all untouched.
    const overStart = createProject({ parts: [boxPart('tile', { faceCount: 17 })] })
    const over = setup(overStart)
    const seeded = over.api.execute(
      batch(0, [
        { type: 'transform-part', partId: 'tile', position: { x: 3, y: 0, z: 0 } },
      ]),
    )
    expect(seeded.ok).toBe(true)
    const seededDoc = over.session.document
    const result = expectRejected(
      over.api,
      over.session,
      seededDoc,
      batch(1, [linear({ count: 256, includeSource: false })]),
    )
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[0].count',
        field: 'count',
      }),
    )
    expect(over.session.revision).toBe(1)
    expect(over.session.canUndo).toBe(true)
    expect(over.session.undo()).toBe(true)
    expect(over.session.document).toBe(overStart)
  }, 30_000)

  it('passes at the batch generated-parts cap across two arrays', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = api.execute(
      batch(0, [
        linear({ count: 256, includeSource: false, idPrefix: 'a' }),
        linear({ count: 256, includeSource: false, idPrefix: 'b' }),
      ]),
    )

    expect(result.ok).toBe(true)
    expect(session.document.parts).toHaveLength(1 + MAX_GENERATED_PARTS_PER_BATCH)
  }, 30_000)

  it('sums ordinary commands into the batch parts budget: an add-part plus two max arrays fails', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        linear({ count: 256, includeSource: false, idPrefix: 'a' }),
        linear({ count: 256, includeSource: false, idPrefix: 'b' }),
      ]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[2].count',
        commandIndex: 2,
        field: 'count',
      }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  }, 30_000)

  it('passes at the batch face cap and fails over it across three commands', () => {
    // 64-face source, 64 copies per command = 4096 faces per command.
    const makeStart = () => createProject({ parts: [boxPart('tile', { faceCount: 64 })] })

    const atCap = setup(makeStart())
    const atCapResult = atCap.api.execute(
      batch(0, [
        linear({ count: 64, includeSource: false, idPrefix: 'a' }),
        linear({ count: 64, includeSource: false, idPrefix: 'b' }),
      ]),
    )
    expect(atCapResult.ok).toBe(true)
    const generatedFaces = atCap.session.document.parts
      .filter((p) => p.id !== 'tile')
      .reduce((sum, p) => sum + p.mesh.faces.length, 0)
    expect(generatedFaces).toBe(MAX_GENERATED_FACES_PER_BATCH)

    const over = setup(makeStart())
    const result = expectRejected(
      over.api,
      over.session,
      over.session.document,
      batch(0, [
        linear({ count: 64, includeSource: false, idPrefix: 'a' }),
        linear({ count: 64, includeSource: false, idPrefix: 'b' }),
        linear({ count: 64, includeSource: false, idPrefix: 'c' }),
      ]),
    )
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[2].count',
        commandIndex: 2,
        field: 'count',
      }),
    )
  }, 30_000)

  it('passes at the batch work cap for vertex-heavy copies and fails over it', () => {
    // Work per copy = 1 part + 6 faces + 121 vertices = 128; 256 copies = 32768.
    const atCapStart = createProject({ parts: [boxPart('tile', { vertexCount: 121 })] })
    const atCap = setup(atCapStart)
    const atCapResult = atCap.api.execute(
      batch(0, [linear({ count: 256, includeSource: false })]),
    )
    expect(atCapResult.ok).toBe(true)
    expect(atCap.session.document.parts).toHaveLength(257)

    const overStart = createProject({ parts: [boxPart('tile', { vertexCount: 122 })] })
    const over = setup(overStart)
    const result = expectRejected(
      over.api,
      over.session,
      overStart,
      batch(0, [linear({ count: 256, includeSource: false })]),
    )
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[0].count',
        field: 'count',
      }),
    )
    expect(over.session.canUndo).toBe(false)
  }, 30_000)

  it('rejects an over-cap count at validation before planning', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = expectRejected(
      api,
      session,
      start,
      batch(0, [linear({ count: MAX_EXPANSION_STEPS_PER_COMMAND + 1 })]),
    )

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count' }),
    )
  })

  it('exports the shared budget constants at the documented values', () => {
    expect(MAX_EXPANSION_STEPS_PER_COMMAND).toBe(256)
    expect(MAX_EXPANSION_FACES_PER_COMMAND).toBe(4096)
    expect(MAX_GENERATED_PARTS_PER_BATCH).toBe(512)
    expect(MAX_GENERATED_FACES_PER_BATCH).toBe(8192)
    expect(MAX_EXPANSION_WORK_PER_BATCH).toBe(32768)
  })
})

// ---------------------------------------------------------------------------
// Demo: 80 tiles, compact result, changes journal, one undo
// ---------------------------------------------------------------------------

describe('linear-array demo and follow-up reads', () => {
  it('generates 80 editable tiles in one command, reports compact counts and journal delta, undoes in one step', () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = api.execute(
      batch(
        0,
        [
          linear({
            count: 80,
            offset: { x: 1.5, y: 0, z: 0 },
            idPrefix: 'tile-row',
          }),
        ],
        { includeCompactResult: true },
      ),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(session.document.parts).toHaveLength(80)
    expect(findPart(session.document, 'tile-row-79').position).toEqual({ x: 118.5, y: 0, z: 0 })
    expect(result.affected.partIds).toHaveLength(79)
    expect(result.affected.partIds[0]).toBe('tile-row-1')
    expect(result.affected.partIds[78]).toBe('tile-row-79')
    expect(result.compact?.added.partCount).toBe(79)
    expect(result.compact?.createdPartIds).toHaveLength(64)
    expect(result.compact?.truncated).toBe(true)
    expect(result.compact?.totals.partCount).toBe(80)
    expect(result.compact?.totals.faceCount).toBe(480)

    const delta = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 0,
    }) as ChangesInspectionResult
    expect(delta.resyncRequired).toBe(false)
    expect(delta.totals.createdPartCount).toBe(79)
    expect(delta.totals.createdFaceCount).toBe(474)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(80)
  }, 30_000)
})

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function glbNodeNames(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const length = view.getUint32(12, true)
  const text = new TextDecoder().decode(bytes.subarray(20, 20 + length)).replace(/\0+$/u, '')
  const json = JSON.parse(text) as { nodes?: Array<{ name?: unknown }> }
  return (json.nodes ?? [])
    .map((node) => node.name)
    .filter((name): name is string => typeof name === 'string')
}

describe('linear-array export', () => {
  it('exports every generated copy to GLB', async () => {
    const start = createProject({ parts: [boxPart()] })
    const { session, api } = setup(start)

    const result = api.execute(batch(0, [linear({ count: 4 })]))
    expect(result.ok).toBe(true)

    const exported = await api.exportScene({ baseRevision: 1 })
    expect(exported.ok).toBe(true)
    if (!exported.ok || !('glb' in exported)) return
    const names = glbNodeNames(decodeBase64(exported.glb))
    expect(names).toContain('Tile')
    expect(names).toContain('Tile 1')
    expect(names).toContain('Tile 2')
    expect(names).toContain('Tile 3')
    expect(session.revision).toBe(1)
  })
})
