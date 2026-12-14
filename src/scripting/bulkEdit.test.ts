/**
 * bulk-edit-parts + bulk-edit-preview (lowpoly-modler-aff.4).
 *
 * One filtered scope, one transactional property patch, one undo step.
 * Covers document-order resolution, match/lock reporting before mutation,
 * set-part / assign-material / transform-parts parity, overlapping scopes in
 * one batch, empty matches, hidden and locked members, mapped faces,
 * linked-instance protection and stale preview pins.
 */
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { hidePartSubset, restorePartSubset } from '../ui/partVisibility'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'

const COLOR: Rgba = [32, 40, 48, 255]
const SOURCE_COLOR: Rgba = [10, 10, 10, 255]

function group(id: string, name: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name, parentGroupId, transform: createIdentityTransform() })
}

function solidFace(id: string, label: string, color: Rgba = SOURCE_COLOR): Face {
  return {
    id,
    vertexIds: [`${label}-v0`, `${label}-v1`, `${label}-v2`],
    baseColor: color,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mappedFace(id: string, label: string): Face {
  return {
    id,
    vertexIds: [`${label}-v0`, `${label}-v1`, `${label}-v2`],
    baseColor: [90, 80, 70, 255],
    textureId: 'texture-atlas',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ],
  }
}

function vent(
  id: string,
  name: string,
  parentGroupId: string,
  options: { mapped?: boolean; materialId?: string } = {},
): PartRecord {
  return createPart({
    id,
    name,
    parentGroupId,
    transform: createIdentityTransform(),
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        options.mapped
          ? mappedFace(`${id}-face`, id)
          : {
              ...solidFace(`${id}-face`, id),
              ...(options.materialId === undefined
                ? {}
                : { materialId: options.materialId }),
            },
      ],
    },
  })
}

/**
 * Two districts. District A nests a vents group so descendant folding is
 * observable; district B holds a direct vent. Document part order differs
 * from group order on purpose.
 */
function fixture(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  const document = createProject({
    groups: [
      group('ship', 'Ship'),
      group('district-a', 'District A', 'ship'),
      group('district-b', 'District B', 'ship'),
      group('vents-a', 'Vents A', 'district-a'),
    ],
    parts: [
      vent('vent-a-2', 'Vent Intake 2', 'vents-a', { mapped: true }),
      vent('vent-b-1', 'Vent Intake 1', 'district-b'),
      vent('vent-a-1', 'Vent Intake 1', 'vents-a'),
      vent('vent-a-3', 'Vent Exhaust 3', 'district-a'),
      vent('wall', 'Wall Panel', 'district-a'),
    ],
    textures: [
      {
        id: 'texture-atlas',
        ownerPartId: 'vent-a-2',
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          1, 2, 3, 4,
          5, 6, 7, 8,
          9, 10, 11, 12,
          13, 14, 15, 16,
        ),
      },
    ],
    materials: [
      { id: 'material-vent', name: 'Vent', color: [40, 44, 48, 255] },
    ],
  })
  return { ...document, ...overrides }
}

function setup(
  document: ProjectDocument = fixture(),
  view: { hidden?: string[]; locked?: string[] } = {},
) {
  const session = new EditorSession(document)
  const viewState = createPartViewState({
    hiddenPartIds: view.hidden ?? [],
    lockedPartIds: view.locked ?? [],
  })
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => viewState,
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const defaultScope = {
  groupId: 'ship',
  includeDescendants: true,
  nameFilter: { kind: 'contains', value: 'Vent' },
}

function bulkCommand(extra: Record<string, unknown> = {}) {
  return {
    type: 'bulk-edit-parts',
    scope: defaultScope,
    previewRevision: 0,
    ...extra,
  }
}

describe('bulk-edit-preview', () => {
  it('reports matches in document order with locked and hidden members', () => {
    const { session, api } = setup(fixture(), {
      locked: ['vent-a-1'],
      hidden: ['vent-b-1'],
    })

    const preview = api.inspectDetails({
      kind: 'bulk-edit-preview',
      scope: defaultScope,
    })
    expect(preview.kind).toBe('bulk-edit-preview')
    if (preview.kind !== 'bulk-edit-preview') return
    expect(preview.revision).toBe(0)
    expect(preview.partCount).toBe(4)
    expect(preview.partIds).toEqual([
      'vent-a-2',
      'vent-b-1',
      'vent-a-1',
      'vent-a-3',
    ])
    expect(preview.faceCount).toBe(4)
    expect(preview.mappedFaceCount).toBe(1)
    expect(preview.lockedPartIds).toEqual(['vent-a-1'])
    expect(preview.hiddenPartIds).toEqual(['vent-b-1'])
    expect(preview.lockedPartCount).toBe(1)
    expect(preview.hiddenPartCount).toBe(1)
    // Read-only: no revision or document movement.
    expect(session.revision).toBe(0)
  })

  it('reports an unknown explicit id and an empty intersection without mutating', () => {
    const { session, api } = setup()
    expect(() =>
      api.inspectDetails({
        kind: 'bulk-edit-preview',
        scope: { partIds: ['missing-part'] },
      }),
    ).toThrow(/unknown part/)
    expect(session.revision).toBe(0)

    const empty = api.inspectDetails({
      kind: 'bulk-edit-preview',
      scope: { groupId: 'ship', nameFilter: { kind: 'exact', value: 'None' } },
    })
    if (empty.kind !== 'bulk-edit-preview') return
    expect(empty.partCount).toBe(0)
    expect(empty.partIds).toEqual([])
  })
})

describe('bulk-edit-parts', () => {
  it('recolors solid faces, assigns material to every face and moves the set in one edit', () => {
    const { session, api } = setup()
    const beforeDocument = JSON.stringify(session.committedDocument)
    const beforePixels = Uint8Array.from(
      session.committedDocument.textures[0].pixels,
    )
    const beforeMapped = session.committedDocument.parts.find(
      (part) => part.id === 'vent-a-2',
    )!.mesh.faces[0]

    const result = api.execute(
      batch(0, [
        bulkCommand({
          baseColor: COLOR,
          materialId: 'material-vent',
          translation: { x: 0, y: 0.25, z: 0 },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.revision).toBe(1)
      expect(result.affected.partIds).toEqual([
        'vent-b-1',
        'vent-a-1',
        'vent-a-3',
        'vent-a-2',
      ])
      expect(result.affected.faceIds).toHaveLength(4)
    }

    const after = session.committedDocument
    for (const partId of ['vent-b-1', 'vent-a-1', 'vent-a-3']) {
      const face = after.parts.find((part) => part.id === partId)!.mesh.faces[0]
      expect(face.baseColor).toEqual(COLOR)
      expect(face.materialId).toBe('material-vent')
    }
    const mapped = after.parts.find((part) => part.id === 'vent-a-2')!.mesh.faces[0]
    // set-part semantics: mapped faces keep texture, UVs and baseColor.
    expect(mapped.textureId).toBe('texture-atlas')
    expect(mapped.baseColor).toEqual(beforeMapped.baseColor)
    expect(mapped.materialId).toBe('material-vent')
    expect(after.textures[0].pixels).toEqual(beforePixels)
    // The wall outside the filtered scope is untouched.
    const wall = after.parts.find((part) => part.id === 'wall')!
    expect(wall.position.y).toBe(0)
    expect(wall.mesh.faces[0].baseColor).toEqual(SOURCE_COLOR)
    // Every matched part moved by the shared world delta.
    for (const partId of ['vent-a-2', 'vent-b-1', 'vent-a-1', 'vent-a-3']) {
      expect(after.parts.find((part) => part.id === partId)!.position.y).toBeCloseTo(0.25)
    }

    // One undo step restores colours, material, transforms and revision.
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.committedDocument)).toBe(beforeDocument)
    const restored = session.committedDocument.parts.find((part) => part.id === 'vent-a-1')!
    expect(restored.position.y).toBe(0)
    expect(restored.mesh.faces[0].baseColor).toEqual(SOURCE_COLOR)
    expect(restored.mesh.faces[0].materialId).toBeUndefined()
  })

  it('applies overlapping scopes in one batch as a single undo step', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [
        {
          type: 'bulk-edit-parts',
          scope: { partIds: ['vent-a-1', 'vent-b-1'] },
          previewRevision: 0,
          baseColor: COLOR,
        },
        {
          type: 'bulk-edit-parts',
          scope: defaultScope,
          previewRevision: 0,
          name: 'Vent Moved',
          translation: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(1)

    const after = session.committedDocument
    const a1 = after.parts.find((part) => part.id === 'vent-a-1')!
    expect(a1.mesh.faces[0].baseColor).toEqual(COLOR)
    expect(a1.name).toBe('Vent Moved')
    expect(a1.position.x).toBeCloseTo(1)
    expect(after.parts.find((part) => part.id === 'vent-a-2')!.position.x).toBeCloseTo(1)

    expect(session.undo()).toBe(true)
    expect(
      session.committedDocument.parts.find((part) => part.id === 'vent-a-1')!.position.x,
    ).toBe(0)
  })

  it('treats an empty match as a successful no-op', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [
        bulkCommand({
          scope: { groupId: 'ship', nameFilter: { kind: 'exact', value: 'None' } },
          baseColor: COLOR,
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual([])
      expect(result.affected.faceIds).toEqual([])
    }
    expect(session.revision).toBe(0)
  })

  it('rejects a locked member before any mutation', () => {
    const { session, api } = setup(fixture(), { locked: ['vent-a-1'] })
    const before = JSON.stringify(session.committedDocument)
    const result = api.execute(batch(0, [bulkCommand({ baseColor: COLOR })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toContain('part-locked')
    }
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(0)
  })

  it('blocks transforms on hidden members but allows property edits', () => {
    const { session, api } = setup(fixture(), { hidden: ['vent-b-1'] })
    const blocked = api.execute(
      batch(0, [bulkCommand({ translation: { x: 1, y: 0, z: 0 } })]),
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.issues.map((issue) => issue.code)).toContain('part-hidden')
    }
    expect(session.revision).toBe(0)

    const allowed = api.execute(batch(0, [bulkCommand({ baseColor: COLOR })]))
    expect(allowed.ok).toBe(true)
    expect(
      session.committedDocument.parts.find((part) => part.id === 'vent-b-1')!.mesh
        .faces[0].baseColor,
    ).toEqual(COLOR)
  })

  it('rejects unknown explicit ids and stale preview revisions untouched', () => {
    const { session, api } = setup()
    const unknown = api.execute(
      batch(0, [
        bulkCommand({ scope: { partIds: ['vent-a-1', 'missing-part'] }, baseColor: COLOR }),
      ]),
    )
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues.map((issue) => issue.code)).toContain('unknown-part')
    }
    expect(session.revision).toBe(0)

    expect(api.execute(batch(0, [bulkCommand({ baseColor: COLOR })])).ok).toBe(true)
    const stale = api.execute(batch(1, [bulkCommand({ previewRevision: 0, baseColor: SOURCE_COLOR })]))
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.issues.map((issue) => issue.code)).toContain('stale-preview')
    }
    const ahead = api.execute(batch(1, [bulkCommand({ previewRevision: 2, baseColor: SOURCE_COLOR })]))
    expect(ahead.ok).toBe(false)
    if (!ahead.ok) {
      expect(ahead.issues.map((issue) => issue.code)).toContain('invalid-preview-revision')
    }
  })

  it('hides and restores the same subset without dirtying the project or export', () => {
    const { session } = setup()
    const before = JSON.stringify(session.committedDocument)
    const hidden = hidePartSubset(new Set<string>(), ['vent-a-1', 'wall'])
    expect([...hidden.hiddenPartIds]).toEqual(['vent-a-1', 'wall'])
    // Session-only view state: document bytes, revision and export inputs stay.
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.committedDocument.parts.map((part) => part.id)).toContain('wall')

    const restored = restorePartSubset(hidden.hiddenPartIds, hidden.restoreSubset)
    expect([...restored.hiddenPartIds]).toEqual([])
    expect(restored.restoredPartIds).toEqual(['vent-a-1', 'wall'])
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(0)
  })

  it('rejects paint/transform on linked copies but allows a material-only override', () => {
    const linkedPart = createPart({
      id: 'vent-copy',
      name: 'Vent Copy',
      parentGroupId: 'district-b',
      transform: createIdentityTransform(),
      mesh: {
        vertices: [
          { id: 'vent-copy-v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'vent-copy-v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'vent-copy-v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [solidFace('vent-copy-face', 'vent-copy')],
      },
    })
    const document = fixture({
      parts: [...fixture().parts, linkedPart],
      instanceLinks: [
        {
          sourceGroupId: 'vents-a',
          copyRootId: 'vent-copy',
          signature: 'signature',
          nodeIds: { 'vent-a-1': 'vent-copy' },
          faceIds: { 'vent-a-1-face': 'vent-copy-face' },
        },
      ],
    })
    const { session, api } = setup(document)
    const rejected = api.execute(
      batch(0, [
        bulkCommand({ scope: { partIds: ['vent-copy'] }, baseColor: COLOR, previewRevision: 0 }),
      ]),
    )
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues.map((issue) => issue.code)).toContain('linked-instance')
    }
    expect(session.revision).toBe(0)

    const override = api.execute(
      batch(0, [
        bulkCommand({
          scope: { partIds: ['vent-copy'] },
          previewRevision: 0,
          materialId: 'material-vent',
        }),
      ]),
    )
    expect(override.ok).toBe(true)
    expect(
      session.committedDocument.parts.find((part) => part.id === 'vent-copy')!.mesh
        .faces[0].materialId,
    ).toBe('material-vent')
  })
})
