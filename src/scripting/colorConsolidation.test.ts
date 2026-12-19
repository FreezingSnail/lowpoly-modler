/**
 * 4m0.11 bounded solid-color consolidation proposal and atomic application.
 * Covers deterministic repeatability, threshold boundary, equal-distance and
 * count-first representative selection, no transitive drift, protected-face
 * exclusions (locked, mapped/shared UV, alpha, alphaMode, material-bound,
 * emissive), shading preservation, stale revision/digest rejection, selector
 * and batch overflow rejection, one-step undo/redo and read-only behavior.
 */
import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  InspectionError,
  MAX_BATCH_COMMANDS,
  MAX_RECOLORED_FACES_PER_COMMAND,
  validateInspectionQuery,
  type ColorConsolidationProposalResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const IDENTITY = createIdentityTransform()
const CLEAR: Rgba = [100, 100, 100, 255]
const NEAR: Rgba = [102, 100, 100, 255]

function partVertices(partId: string) {
  return [
    { id: `${partId}-v0`, position: { x: 0, y: 0, z: 0 } },
    { id: `${partId}-v1`, position: { x: 1, y: 0, z: 0 } },
    { id: `${partId}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${partId}-v3`, position: { x: 0, y: 1, z: 0 } },
  ]
}

function solidFace(
  partId: string,
  faceId: string,
  color: Rgba,
  extras: Partial<Omit<Face, 'id' | 'vertexIds' | 'baseColor'>> = {},
): Face {
  return {
    id: faceId,
    vertexIds: [
      `${partId}-v0`,
      `${partId}-v1`,
      `${partId}-v2`,
      `${partId}-v3`,
    ],
    baseColor: [...color] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
    ...extras,
  } as Face
}

function quadPart(id: string, faces: Face[], parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: IDENTITY,
    mesh: { vertices: partVertices(id), faces },
  })
}

function faceWithColor(partId: string, faceId: string, color: Rgba): Face {
  return solidFace(partId, faceId, color)
}

function coloredPart(
  partId: string,
  specs: Array<[faceId: string, color: Rgba]>,
): PartRecord {
  return quadPart(
    partId,
    specs.map(([faceId, color]) => faceWithColor(partId, faceId, color)),
  )
}

function setup(
  document: ProjectDocument,
  options: { lockedPartIds?: string[] } = {},
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () =>
      createPartViewState({ lockedPartIds: options.lockedPartIds ?? [] }),
  })
  return { session, api }
}

function proposal(
  api: ReturnType<typeof createLiveEditorApi>,
  query: {
    maxChannelDelta: number
    groupId?: string
    partId?: string
    includeDescendants?: boolean
  },
): ColorConsolidationProposalResult {
  return api.inspectDetails({
    kind: 'color-consolidation-proposal',
    ...query,
  }) as ColorConsolidationProposalResult
}

function errorCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof InspectionError) return error.code
    throw error
  }
  throw new Error('expected InspectionError')
}

function paintState(document: ProjectDocument) {
  return document.parts.map((part) => ({
    partId: part.id,
    faces: part.mesh.faces.map((face) => ({
      id: face.id,
      baseColor: [...face.baseColor],
      textureId: face.textureId,
      slot: face.slot,
      uvs: face.uvs,
      materialId: face.materialId ?? null,
      smoothShading: face.smoothShading ?? null,
      emissive: face.emissive ?? null,
      alphaMode: face.alphaMode ?? null,
    })),
  }))
}

function boundaryDocument(): ProjectDocument {
  return createProject({
    id: 'p-boundary',
    name: 'Boundary',
    parts: [
      coloredPart('part-a', [
        ['f-a1', [10, 20, 30, 255]],
        ['f-a2', [10, 20, 30, 255]],
        ['f-b1', [12, 22, 32, 255]],
        ['f-b2', [12, 22, 32, 255]],
      ]),
    ],
  })
}

describe('color-consolidation-proposal validation and read-only contract', () => {
  it('validates scope and maxChannelDelta strictly', () => {
    const valid = {
      kind: 'color-consolidation-proposal',
      partId: 'p',
      maxChannelDelta: 2,
    }
    expect(validateInspectionQuery(valid)).toEqual([])
    expect(
      validateInspectionQuery({
        kind: 'color-consolidation-proposal',
        maxChannelDelta: 0,
      }),
    ).toEqual([])

    const invalid: unknown[] = [
      { kind: 'color-consolidation-proposal' },
      { kind: 'color-consolidation-proposal', maxChannelDelta: -1 },
      { kind: 'color-consolidation-proposal', maxChannelDelta: 256 },
      { kind: 'color-consolidation-proposal', maxChannelDelta: 1.5 },
      { kind: 'color-consolidation-proposal', maxChannelDelta: '2' },
      { kind: 'color-consolidation-proposal', maxChannelDelta: true },
      {
        kind: 'color-consolidation-proposal',
        groupId: 'g',
        partId: 'p',
        maxChannelDelta: 2,
      },
      {
        kind: 'color-consolidation-proposal',
        includeDescendants: true,
        maxChannelDelta: 2,
      },
      {
        kind: 'color-consolidation-proposal',
        partId: 'p',
        maxChannelDelta: 2,
        cursor: { revision: 0, offset: 1 },
      },
      {
        kind: 'color-consolidation-proposal',
        partId: 'p',
        maxChannelDelta: 2,
        extra: true,
      },
    ]
    for (const query of invalid) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
    }
  })

  it('is deterministic and read-only, rejecting unknown scopes', () => {
    const { session, api } = setup(boundaryDocument())
    const document = session.document
    const query = { maxChannelDelta: 2 }
    const first = proposal(api, query)
    const second = proposal(api, query)
    expect(first).toEqual(second)
    expect(first.kind).toBe('color-consolidation-proposal')
    expect(first.revision).toBe(0)
    expect(first.status).toBe('ready')
    expect(typeof first.proposalDigest).toBe('string')
    expect(first.proposalDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(first.batch?.previewDigest).toBe(first.proposalDigest)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(document)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)

    expect(errorCode(() => proposal(api, { partId: 'missing', maxChannelDelta: 2 }))).toBe(
      'unknown-part',
    )
    expect(errorCode(() => proposal(api, { groupId: 'missing', maxChannelDelta: 2 }))).toBe(
      'unknown-group',
    )
  })
})

describe('color-consolidation-proposal representative selection', () => {
  it('threshold boundary is inclusive exactly at maxChannelDelta', () => {
    const { session, api } = setup(boundaryDocument())
    const below = proposal(api, { maxChannelDelta: 1 })
    expect(below.status).toBe('noop')
    expect(below.changedFaceCount).toBe(0)
    expect(below.maxColorShift).toBe(0)
    expect(below.batch).toBeNull()
    expect(below.proposalDigest).toBeNull()
    expect(below.prospective).toBeNull()
    expect(below.mappings).toEqual([
      expect.objectContaining({ color: [10, 20, 30, 255], representative: true, channelDelta: 0 }),
      expect.objectContaining({ color: [12, 22, 32, 255], representative: true, channelDelta: 0 }),
    ])
    expect(session.revision).toBe(0)

    const at = proposal(api, { maxChannelDelta: 2 })
    expect(at.status).toBe('ready')
    expect(at.changedFaceCount).toBe(2)
    expect(at.maxColorShift).toBe(2)
    expect(at.mappings).toEqual([
      expect.objectContaining({
        color: [10, 20, 30, 255],
        target: [10, 20, 30, 255],
        faceCount: 2,
        changedFaceCount: 0,
        channelDelta: 0,
        representative: true,
      }),
      expect.objectContaining({
        color: [12, 22, 32, 255],
        target: [10, 20, 30, 255],
        faceCount: 2,
        changedFaceCount: 2,
        channelDelta: 2,
        representative: false,
      }),
    ])
    expect(at.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: { faceIds: ['f-b1', 'f-b2'] },
        color: [10, 20, 30, 255],
      },
    ])
    expect(at.prospective?.modelCost.before.primitives).toBe(2)
    expect(at.prospective?.modelCost.after.primitives).toBe(1)
  })

  it('never chain-merges across representatives (no transitive drift)', () => {
    const document = createProject({
      id: 'p-drift',
      name: 'Drift',
      parts: [
        quadPart('part-d', [
          ...Array.from({ length: 4 }, (_, i) => solidFace('part-d', `f-a-${i}`, [0, 0, 0, 255])),
          ...Array.from({ length: 3 }, (_, i) => solidFace('part-d', `f-b-${i}`, [4, 0, 0, 255])),
          ...Array.from({ length: 2 }, (_, i) => solidFace('part-d', `f-c-${i}`, [8, 0, 0, 255])),
        ]),
      ],
    })
    const { api } = setup(document)
    const result = proposal(api, { maxChannelDelta: 4 })
    expect(result.status).toBe('ready')
    expect(result.changedFaceCount).toBe(3)
    expect(result.changedColorCount).toBe(1)
    expect(result.maxColorShift).toBe(4)
    const mapping = new Map(result.mappings.map((row) => [row.color.join(','), row]))
    expect(mapping.get('0,0,0,255')).toMatchObject({
      target: [0, 0, 0, 255],
      representative: true,
    })
    expect(mapping.get('4,0,0,255')).toMatchObject({
      target: [0, 0, 0, 255],
      representative: false,
      channelDelta: 4,
    })
    // Original [8,0,0] is within 4 of [4,0,0], but [4,0,0] was merged into
    // [0,0,0], so [8,0,0] must remain its own original representative.
    expect(mapping.get('8,0,0,255')).toMatchObject({
      target: [8, 0, 0, 255],
      representative: true,
      channelDelta: 0,
      changedFaceCount: 0,
    })
    expect(result.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: {
          faceIds: ['f-b-0', 'f-b-1', 'f-b-2'],
        },
        color: [0, 0, 0, 255],
      },
    ])
  })

  it('breaks equal-distance ties deterministically and prefers count-first representatives', () => {
    const tieDocument = createProject({
      id: 'p-tie',
      name: 'Tie',
      parts: [
        quadPart('part-t', [
          ...Array.from({ length: 3 }, (_, i) => solidFace('part-t', `f-a-${i}`, [0, 0, 0, 255])),
          ...Array.from({ length: 3 }, (_, i) => solidFace('part-t', `f-b-${i}`, [10, 0, 0, 255])),
          solidFace('part-t', 'f-c-0', [5, 0, 0, 255]),
        ]),
      ],
    })
    const tie = proposal(setup(tieDocument).api, { maxChannelDelta: 5 })
    const cRow = tie.mappings.find((row) => row.color.join(',') === '5,0,0,255')
    expect(cRow).toMatchObject({
      target: [0, 0, 0, 255],
      representative: false,
      channelDelta: 5,
    })
    expect(tie.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: { faceIds: ['f-c-0'] },
        color: [0, 0, 0, 255],
      },
    ])

    const countFirstDocument = createProject({
      id: 'p-count-first',
      name: 'Count first',
      parts: [
        quadPart('part-c', [
          ...Array.from({ length: 4 }, (_, i) =>
            solidFace('part-c', `f-high-${i}`, [50, 0, 0, 255]),
          ),
          solidFace('part-c', 'f-low', [0, 0, 0, 255]),
        ]),
      ],
    })
    const countFirst = proposal(setup(countFirstDocument).api, { maxChannelDelta: 50 })
    expect(countFirst.mappings.find((row) => row.color.join(',') === '0,0,0,255')).toMatchObject({
      target: [50, 0, 0, 255],
      representative: false,
      channelDelta: 50,
    })
  })
})

describe('color-consolidation-proposal protected surfaces and transaction', () => {
  function protectedDocument(): ProjectDocument {
    const texture: TextureRecord = {
      id: 'texture-shared',
      ownerPartId: 'part-protected',
      width: 2,
      height: 2,
      pixels: Uint8Array.from([
        1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255,
      ]),
    }
    const mapped = (faceId: string): Face => ({
      id: faceId,
      vertexIds: [
        'part-protected-v0',
        'part-protected-v1',
        'part-protected-v2',
        'part-protected-v3',
      ],
      baseColor: [...NEAR] as Rgba,
      textureId: 'texture-shared',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    })
    return createProject({
      id: 'p-protected',
      name: 'Protected',
      parts: [
        quadPart('part-main', [
          { ...solidFace('part-main', 'f-main-a', CLEAR), smoothShading: true },
          solidFace('part-main', 'f-main-b', NEAR),
        ]),
        quadPart('part-protected', [
          solidFace('part-protected', 'f-alpha', [100, 100, 100, 128]),
          solidFace('part-protected', 'f-alpha-mode', NEAR, { alphaMode: 'BLEND' }),
          solidFace('part-protected', 'f-material', NEAR, { materialId: 'mat-x' }),
          solidFace('part-protected', 'f-emissive', NEAR, { emissive: [0.5, 0, 0] }),
          mapped('f-mapped-a'),
          mapped('f-mapped-b'),
        ]),
        quadPart('part-locked', [solidFace('part-locked', 'f-locked', NEAR)]),
      ],
      textures: [texture],
      materials: [
        { id: 'mat-x', name: 'Mat X', color: [107, 100, 100, 255] },
      ],
    })
  }

  it('excludes protected faces with reason counts, preserves shading and protects state on apply/undo/redo', () => {
    const start = protectedDocument()
    const { session, api } = setup(start, { lockedPartIds: ['part-locked'] })
    const query = { maxChannelDelta: 2 }
    const result = proposal(api, query)
    expect(result.status).toBe('ready')
    expect(result.faceCount).toBe(9)
    expect(result.candidateFaceCount).toBe(2)
    expect(result.candidateColorCount).toBe(2)
    expect(result.changedFaceCount).toBe(1)
    expect(result.excludedFaceCount).toBe(7)
    expect(result.exclusions).toEqual({
      faceCount: 7,
      reasons: {
        locked: 1,
        mapped: 2,
        materialBound: 1,
        emissive: 1,
        transparent: 1,
        alphaMode: 1,
      },
    })
    expect(result.changedPartIds).toEqual(['part-main'])
    expect(result.changedPartCount).toBe(1)
    expect(result.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: { faceIds: ['f-main-b'] },
        color: CLEAR,
      },
    ])

    // Protected face records and texture bytes are untouched by the proposal.
    expect(paintState(session.document)).toEqual(paintState(start))
    expect(session.document.textures[0].pixels).toEqual(start.textures[0].pixels)

    const beforePaint = paintState(session.document)
    const textureBefore = Array.from(session.document.textures[0].pixels)
    const applied = api.execute({ ...result.batch!, label: 'consolidate solids' })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.revision).toBe(1)
    expect(applied.affected.faceIds).toEqual(['f-main-b'])

    const afterPaint = paintState(session.document)
    const mainB = session.document.parts[0].mesh.faces.find((face) => face.id === 'f-main-b')!
    const mainA = session.document.parts[0].mesh.faces.find((face) => face.id === 'f-main-a')!
    expect(mainB.baseColor).toEqual(CLEAR)
    expect(mainB.smoothShading).toBeUndefined()
    expect(mainA.smoothShading).toBe(true)
    expect(mainA.baseColor).toEqual(CLEAR)
    expect(session.document.textures[0].pixels).toEqual(Uint8Array.from(textureBefore))
    // Every protected face is byte-identical before vs after except the one
    // candidate face that consolidated.
    expect(afterPaint).toEqual(
      beforePaint.map((part) => ({
        ...part,
        faces: part.faces.map((face) =>
          face.id === 'f-main-b' ? { ...face, baseColor: CLEAR } : face,
        ),
      })),
    )

    // One undo restores the full pre-apply state; redo reapplies it.
    expect(session.undo()).toBe(true)
    expect(paintState(session.document)).toEqual(beforePaint)
    expect(session.document.textures[0].pixels).toEqual(Uint8Array.from(textureBefore))
    expect(session.redo()).toBe(true)
    expect(paintState(session.document)).toEqual(afterPaint)

    // Re-running the proposal at the post-apply revision is a no-op.
    const after = proposal(api, query)
    expect(after.status).toBe('noop')
    expect(after.changedFaceCount).toBe(0)
  })

  it('rejects stale revision and stale proposal digests, then rejects selector and batch overflows atomically', () => {
    const { session, api } = setup(boundaryDocument())
    const result = proposal(api, { maxChannelDelta: 2 })
    expect(result.status).toBe('ready')
    const batch = result.batch!

    // Tampered command against the original digest is rejected before mutation.
    const tampered = {
      ...batch,
      commands: [
        {
          ...batch.commands[0],
          color: [1, 2, 3, 255],
        },
      ],
    }
    const mismatch = api.execute(tampered)
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) {
      expect(mismatch.issues).toContainEqual(
        expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
      )
    }
    expect(session.revision).toBe(0)

    // An intervening edit makes the old proposal's baseRevision stale.
    const edit = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'add-part', primitive: 'box', position: { x: 9, y: 9, z: 9 } }],
    })
    expect(edit.ok).toBe(true)
    expect(session.revision).toBe(1)
    const stale = api.execute(batch)
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('stale-revision')
    expect(session.revision).toBe(1)

    // Re-basing the old digest onto the current revision still mismatches:
    // the digest binds generation, revision and exact commands.
    const rebased = api.execute({ ...batch, baseRevision: 1 })
    expect(rebased.ok).toBe(false)
    if (!rebased.ok) {
      expect(rebased.issues).toContainEqual(
        expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
      )
    }
    expect(session.revision).toBe(1)

    // Selector overflow: 4097 changed faces for one representative > 4096.
    const overflowFaceCount = MAX_RECOLORED_FACES_PER_COMMAND + 1
    const overflowDocument = createProject({
      id: 'p-overflow',
      name: 'Overflow',
      parts: [
        quadPart('part-big', [
          ...Array.from({ length: overflowFaceCount + 1 }, (_, i) =>
            solidFace('part-big', `rep-${i}`, [10, 10, 10, 255]),
          ),
          ...Array.from({ length: overflowFaceCount }, (_, i) =>
            solidFace('part-big', `near-${i}`, [12, 10, 10, 255]),
          ),
        ]),
      ],
    })
    const overflow = setup(overflowDocument)
    const overflowResult = proposal(overflow.api, { maxChannelDelta: 2 })
    expect(overflowResult.status).toBe('blocked')
    expect(overflowResult.batch).toBeNull()
    expect(overflowResult.proposalDigest).toBeNull()
    expect(overflowResult.prospective).toBeNull()
    expect(overflowResult.changedFaceCount).toBe(overflowFaceCount)
    expect(overflowResult.blockers).toContainEqual(
      expect.objectContaining({ code: 'face-selector-too-large', path: 'commands[0].selector' }),
    )
    expect(overflow.session.document).toBe(overflowDocument)
    expect(overflow.session.revision).toBe(0)

    // Batch overflow: 65 representatives needing commands > MAX_BATCH_COMMANDS.
    const specs: Array<[string, Rgba]> = []
    for (let i = 0; i < MAX_BATCH_COMMANDS + 1; i += 1) {
      const base = i * 3
      specs.push([`r-a-${i}`, [base, 0, 0, 255]])
      specs.push([`r-b-${i}`, [base, 0, 0, 255]])
      specs.push([`n-${i}`, [base + 1, 0, 0, 255]])
    }
    const tooManyDocument = createProject({
      id: 'p-too-many',
      name: 'Too many',
      parts: [coloredPart('part-many', specs)],
    })
    const tooMany = setup(tooManyDocument)
    const tooManyResult = proposal(tooMany.api, { maxChannelDelta: 2 })
    expect(tooManyResult.status).toBe('blocked')
    expect(tooManyResult.batch).toBeNull()
    expect(tooManyResult.blockers).toContainEqual(
      expect.objectContaining({ code: 'batch-too-large', path: 'commands' }),
    )
    expect(tooMany.session.document).toBe(tooManyDocument)
    expect(tooMany.session.revision).toBe(0)
  })
})
