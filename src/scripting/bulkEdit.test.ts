/**
 * bulk-edit-parts + bulk-edit-preview (lowpoly-modler-aff.4).
 *
 * One filtered scope, one transactional property patch, one undo step.
 * Covers document-order resolution, match/lock reporting before mutation,
 * set-part / assign-material / transform-parts parity, overlapping scopes in
 * one batch, empty matches, hidden and locked members, mapped faces,
 * linked-instance protection and stale preview pins.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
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
import {
  PREVIEW_FIXED_CAMERA,
  PreviewCaptureRenderer,
  previewRenderRequest,
  stubPreviewCanvas,
} from './previewRenderTestSupport'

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
  const renders: PreviewCaptureRenderer[] = []
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => viewState,
    renderOptions: {
      rendererFactory: () => {
        const renderer = new PreviewCaptureRenderer()
        renders.push(renderer)
        return renderer as unknown as import('three').WebGLRenderer
      },
    },
  })
  const lastRenderer = (): PreviewCaptureRenderer => renders[renders.length - 1]!
  return { session, api, renders, lastRenderer }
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

// --- render_scene previewBatch bulk-edit-parts (lowpoly-modler-4m0.8) ---
function linkedVentDocument(): ProjectDocument {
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
  return fixture({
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
}

describe('render_scene previewBatch bulk-edit-parts (4m0.8)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('demo: previews filtered bulk edit counts and pixels, commits with digest and Undo restores', async () => {
    stubPreviewCanvas()
    const { session, api, renders, lastRenderer } = setup()
    const query = api.inspectDetails({ kind: 'bulk-edit-preview', scope: defaultScope })
    expect(query.kind).toBe('bulk-edit-preview')
    if (query.kind !== 'bulk-edit-preview') return
    expect(query).toMatchObject({
      partCount: 4,
      faceCount: 4,
      mappedFaceCount: 1,
      hiddenPartCount: 0,
      lockedPartCount: 0,
    })

    const originalDocument = session.document
    const originalJson = JSON.stringify(originalDocument)
    const originalMapped = session.document.parts.find(
      (part) => part.id === 'vent-a-2',
    )!.mesh.faces[0]
    const commands = [
      {
        type: 'bulk-edit-parts',
        scope: defaultScope,
        previewRevision: 0,
        baseColor: COLOR,
        materialId: 'material-vent',
        translation: { x: 0, y: 0.25, z: 0 },
      },
    ]
    const previewRender = await api.renderScene(previewRenderRequest(commands, 0))
    expect(previewRender.ok).toBe(true)
    if (!previewRender.ok) return
    expect(previewRender.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(previewRender.revision).toBe(0)
    expect(previewRender.previewImpacts).toEqual([
      {
        commandIndex: 0,
        type: 'bulk-edit-parts',
        partCount: 4,
        faceCount: 4,
        mappedFaceCount: 1,
        hiddenPartCount: 0,
        lockedPartCount: 0,
      },
    ])
    expect(renders).toHaveLength(1)
    const previewFrame = lastRenderer().last
    const previewSignature = lastRenderer().signature
    expect(previewFrame.partIds).toEqual(
      expect.arrayContaining([
        'vent-a-2',
        'vent-b-1',
        'vent-a-1',
        'vent-a-3',
        'wall',
      ]),
    )
    expect(previewFrame.mapped.get('vent-a-2')).toBe(true)

    // Read-only before commit.
    expect(session.document).toBe(originalDocument)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: previewRender.previewDigest,
      commands,
    })
    expect(committed.ok).toBe(true)
    if (committed.ok) {
      expect(committed.revision).toBe(1)
      expect([...committed.affected.partIds].sort()).toEqual([
        'vent-a-1',
        'vent-a-2',
        'vent-a-3',
        'vent-b-1',
      ])
    }
    const after = session.document
    const mapped = after.parts.find((part) => part.id === 'vent-a-2')!.mesh.faces[0]
    expect(mapped.textureId).toBe('texture-atlas')
    expect(mapped.slot).toBe(0)
    expect(mapped.uvs).toEqual(originalMapped.uvs)
    expect(mapped.baseColor).toEqual(originalMapped.baseColor)
    expect(mapped.materialId).toBe('material-vent')
    expect(after.parts.find((part) => part.id === 'wall')!.mesh.faces[0].baseColor).toEqual(
      SOURCE_COLOR,
    )

    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    expect(committedRender.png).toBe(previewRender.png)
    expect(lastRenderer().last).toEqual(previewFrame)
    expect(lastRenderer().signature).toBe(previewSignature)
    console.log(
      `demo 4m0.8 bulk: digest=${previewRender.previewDigest} ` +
        `parts=${query.partCount} faces=${query.faceCount} ` +
        `mapped=${query.mappedFaceCount} pngBytes=${previewRender.png.length} ` +
        'pixelMatch=true',
    )

    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(originalJson)
    console.log('demo 4m0.8 bulk: one Undo restored prior geometry, paint and materials')
  })

  it('routes protected assignments, material conflicts and linked-instance guards through apply rejection rules', async () => {
    stubPreviewCanvas()
    const cases: Array<{
      name: string
      document: ProjectDocument
      view: { hidden?: string[]; locked?: string[] }
      commands: unknown[]
      expectedCode: string
    }> = [
      {
        name: 'locked member',
        document: fixture(),
        view: { locked: ['vent-a-1'] },
        commands: [bulkCommand({ baseColor: COLOR })],
        expectedCode: 'part-locked',
      },
      {
        name: 'hidden moving member',
        document: fixture(),
        view: { hidden: ['vent-b-1'] },
        commands: [bulkCommand({ translation: { x: 1, y: 0, z: 0 } })],
        expectedCode: 'part-hidden',
      },
      {
        name: 'unknown material',
        document: fixture(),
        view: {},
        commands: [bulkCommand({ materialId: 'missing-material', baseColor: COLOR })],
        expectedCode: 'unknown-material',
      },
      {
        name: 'linked copy property edit',
        document: linkedVentDocument(),
        view: {},
        commands: [
          bulkCommand({
            scope: { partIds: ['vent-copy'] },
            baseColor: COLOR,
          }),
        ],
        expectedCode: 'linked-instance',
      },
    ]

    for (const testCase of cases) {
      const harness = setup(testCase.document, testCase.view)
      const preview = await harness.api.renderScene(
        previewRenderRequest(testCase.commands, 0),
      )
      expect(preview.ok, testCase.name).toBe(false)
      if (preview.ok) continue
      expect(preview.code, testCase.name).toBe('invalid-arguments')
      const applied = harness.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: testCase.commands,
      })
      expect(applied.ok, testCase.name).toBe(false)
      if (!applied.ok) {
        expect(applied.issues[0].code, testCase.name).toBe(testCase.expectedCode)
        expect(preview.message, testCase.name).toBe(
          `${applied.issues[0].path}: ${applied.issues[0].message}`,
        )
      }
      expect(harness.renders, testCase.name).toHaveLength(0)
      expect(harness.session.document, testCase.name).toBe(testCase.document)
      expect(harness.session.revision, testCase.name).toBe(0)
      expect(harness.session.canUndo, testCase.name).toBe(false)
    }

    // Property edit on a hidden member is allowed and reports the hidden count.
    const hiddenHarness = setup(fixture(), { hidden: ['vent-b-1'] })
    const hiddenCommands = [bulkCommand({ baseColor: COLOR })]
    const hiddenPreview = await hiddenHarness.api.renderScene(
      previewRenderRequest(hiddenCommands, 0),
    )
    expect(hiddenPreview.ok).toBe(true)
    if (hiddenPreview.ok) {
      expect(hiddenPreview.previewImpacts).toEqual([
        {
          commandIndex: 0,
          type: 'bulk-edit-parts',
          partCount: 4,
          faceCount: 4,
          mappedFaceCount: 1,
          hiddenPartCount: 1,
          lockedPartCount: 0,
        },
      ])
      const hiddenCommitted = hiddenHarness.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        previewDigest: hiddenPreview.previewDigest,
        commands: hiddenCommands,
      })
      expect(hiddenCommitted.ok).toBe(true)
      expect(
        hiddenHarness.session.document.parts.find((part) => part.id === 'vent-b-1')!
          .mesh.faces[0].baseColor,
      ).toEqual(COLOR)
    }

    // Material-only override on a linked copy is permitted exactly like apply.
    const linkedHarness = setup(linkedVentDocument())
    const overrideCommands = [
      bulkCommand({
        scope: { partIds: ['vent-copy'] },
        materialId: 'material-vent',
      }),
    ]
    const overridePreview = await linkedHarness.api.renderScene(
      previewRenderRequest(overrideCommands, 0),
    )
    expect(overridePreview.ok).toBe(true)
    if (overridePreview.ok) {
      expect(overridePreview.previewImpacts).toEqual([
        {
          commandIndex: 0,
          type: 'bulk-edit-parts',
          partCount: 1,
          faceCount: 1,
          mappedFaceCount: 0,
          hiddenPartCount: 0,
          lockedPartCount: 0,
        },
      ])
      const overrideCommitted = linkedHarness.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        previewDigest: overridePreview.previewDigest,
        commands: overrideCommands,
      })
      expect(overrideCommitted.ok).toBe(true)
      expect(
        linkedHarness.session.document.parts.find((part) => part.id === 'vent-copy')!
          .mesh.faces[0].materialId,
      ).toBe('material-vent')
    }
  })

  it('treats an empty filtered match as a zero-impact no-op with unchanged pixels', async () => {
    stubPreviewCanvas()
    const { session, api, renders, lastRenderer } = setup()
    const scope = {
      groupId: 'ship',
      includeDescendants: true,
      nameFilter: { kind: 'exact' as const, value: 'None' },
    }
    const query = api.inspectDetails({ kind: 'bulk-edit-preview', scope })
    expect(query.kind).toBe('bulk-edit-preview')
    if (query.kind !== 'bulk-edit-preview') return
    expect(query.partCount).toBe(0)
    expect(query.faceCount).toBe(0)
    expect(query.mappedFaceCount).toBe(0)

    const commands = [
      { type: 'bulk-edit-parts', scope, previewRevision: 0, baseColor: COLOR },
    ]
    const previewRender = await api.renderScene(previewRenderRequest(commands, 0))
    expect(previewRender.ok).toBe(true)
    if (!previewRender.ok) return
    expect(previewRender.previewImpacts).toEqual([
      {
        commandIndex: 0,
        type: 'bulk-edit-parts',
        partCount: 0,
        faceCount: 0,
        mappedFaceCount: 0,
        hiddenPartCount: 0,
        lockedPartCount: 0,
      },
    ])
    expect(renders).toHaveLength(1)
    const previewFrame = lastRenderer().last
    const previewSignature = lastRenderer().signature

    const baseline = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) return
    expect(previewRender.png).toBe(baseline.png)
    expect(lastRenderer().last).toEqual(previewFrame)
    expect(lastRenderer().signature).toBe(previewSignature)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: previewRender.previewDigest,
      commands,
    })
    expect(committed.ok).toBe(true)
    if (committed.ok) {
      expect(committed.affected).toEqual({ partIds: [], faceIds: [] })
      expect(committed.revision).toBe(0)
    }
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('preserves mapped UVs, texture pixels and shading flags through preview and commit', async () => {
    stubPreviewCanvas()
    const base = fixture()
    const document: ProjectDocument = {
      ...base,
      parts: base.parts.map((part) =>
        part.id === 'vent-a-3'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) => ({
                  ...face,
                  smoothShading: true as const,
                  twoSided: true as const,
                })),
              },
            }
          : part,
      ),
    }
    const { session, api, lastRenderer } = setup(document)
    const originalMapped = document.parts.find((part) => part.id === 'vent-a-2')!.mesh.faces[0]
    const originalPixels = Uint8Array.from(document.textures[0].pixels)
    const query = api.inspectDetails({ kind: 'bulk-edit-preview', scope: defaultScope })
    if (query.kind !== 'bulk-edit-preview') return
    const commands = [
      bulkCommand({
        baseColor: COLOR,
        materialId: 'material-vent',
        translation: { x: 0, y: 0.25, z: 0 },
      }),
    ]
    const previewRender = await api.renderScene(previewRenderRequest(commands, 0))
    expect(previewRender.ok).toBe(true)
    if (!previewRender.ok) return
    expect(previewRender.previewImpacts).toEqual([
      {
        commandIndex: 0,
        type: 'bulk-edit-parts',
        partCount: query.partCount,
        faceCount: query.faceCount,
        mappedFaceCount: query.mappedFaceCount,
        hiddenPartCount: query.hiddenPartCount,
        lockedPartCount: query.lockedPartCount,
      },
    ])
    expect(lastRenderer().last.mapped.get('vent-a-2')).toBe(true)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: previewRender.previewDigest,
      commands,
    })
    expect(committed.ok).toBe(true)
    const after = session.document
    const mapped = after.parts.find((part) => part.id === 'vent-a-2')!.mesh.faces[0]
    expect(mapped.textureId).toBe('texture-atlas')
    expect(mapped.slot).toBe(originalMapped.slot)
    expect(mapped.uvs).toEqual(originalMapped.uvs)
    expect(mapped.baseColor).toEqual(originalMapped.baseColor)
    expect(mapped.materialId).toBe('material-vent')
    expect(after.textures[0].pixels).toEqual(originalPixels)

    const shaded = after.parts.find((part) => part.id === 'vent-a-3')!.mesh.faces[0]
    expect(shaded.smoothShading).toBe(true)
    expect(shaded.twoSided).toBe(true)
    expect(shaded.baseColor).toEqual(COLOR)
    expect(shaded.materialId).toBe('material-vent')

    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (committedRender.ok) expect(committedRender.png).toBe(previewRender.png)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
  })

  it('rejects stale/future impact pins, changed filters and late failures without drawing', async () => {
    stubPreviewCanvas()
    const { session, api, renders } = setup()
    const renamed = api.execute(
      batch(0, [{ type: 'set-part', partId: 'wall', name: 'Wall Panel Renamed' }]),
    )
    expect(renamed.ok).toBe(true)
    expect(session.revision).toBe(1)
    const afterRename = session.document

    for (const [previewRevision, expectedCode] of [
      [0, 'stale-preview'],
      [2, 'invalid-preview-revision'],
    ] as const) {
      const commands = [bulkCommand({ previewRevision, baseColor: COLOR })]
      const rejected = await api.renderScene(previewRenderRequest(commands, 1))
      expect(rejected.ok).toBe(false)
      if (rejected.ok) continue
      expect(rejected.code).toBe('invalid-arguments')
      const applied = api.execute(batch(1, commands))
      expect(applied.ok).toBe(false)
      if (!applied.ok) {
        expect(applied.issues[0].code).toBe(expectedCode)
        expect(rejected.message).toBe(
          `${applied.issues[0].path}: ${applied.issues[0].message}`,
        )
      }
      expect(renders).toHaveLength(0)
      expect(session.document).toBe(afterRename)
    }

    // Change the name filter: different impact counts and a new preview digest.
    const changedScope = {
      groupId: 'ship',
      includeDescendants: true,
      nameFilter: { kind: 'exact' as const, value: 'Vent Intake 1' },
    }
    const defaultCommands = [bulkCommand({ previewRevision: 1, baseColor: COLOR })]
    const changedCommands = [
      {
        type: 'bulk-edit-parts',
        scope: changedScope,
        previewRevision: 1,
        baseColor: COLOR,
      },
    ]
    const defaultPreview = await api.renderScene(previewRenderRequest(defaultCommands, 1))
    expect(defaultPreview.ok).toBe(true)
    if (!defaultPreview.ok) return
    const changedPreview = await api.renderScene(previewRenderRequest(changedCommands, 1))
    expect(changedPreview.ok).toBe(true)
    if (!changedPreview.ok) return
    expect(changedPreview.previewDigest).not.toBe(defaultPreview.previewDigest)
    expect(changedPreview.previewImpacts).toEqual([
      {
        commandIndex: 0,
        type: 'bulk-edit-parts',
        partCount: 2,
        faceCount: 2,
        mappedFaceCount: 0,
        hiddenPartCount: 0,
        lockedPartCount: 0,
      },
    ])
    expect(defaultPreview.previewImpacts?.[0]).toMatchObject({ partCount: 4 })

    const digestMismatch = api.execute({
      ...batch(1, changedCommands),
      previewDigest: defaultPreview.previewDigest,
    })
    expect(digestMismatch.ok).toBe(false)
    if (!digestMismatch.ok) {
      expect(digestMismatch.issues[0].code).toBe('digest-mismatch')
      expect(digestMismatch.issues[0].path).toBe('previewDigest')
    }
    expect(session.document).toBe(afterRename)

    const committed = api.execute({
      ...batch(1, changedCommands),
      previewDigest: changedPreview.previewDigest,
    })
    expect(committed.ok).toBe(true)
    if (committed.ok) {
      expect(committed.revision).toBe(2)
      expect(committed.affected.partIds).toEqual(['vent-b-1', 'vent-a-1'])
    }
    expect(session.document.parts.find((part) => part.id === 'vent-a-3')!.mesh.faces[0].baseColor)
      .toEqual(SOURCE_COLOR)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterRename)
    const afterUndoRevision = session.revision

    // Late failure: the earlier bulk impact is discarded and nothing is rendered.
    const rendersBefore = renders.length
    const lateCommands = [
      bulkCommand({ previewRevision: afterUndoRevision, baseColor: COLOR }),
      { type: 'transform-part', partId: 'missing-part', position: { x: 1, y: 0, z: 0 } },
    ]
    const late = await api.renderScene(previewRenderRequest(lateCommands, afterUndoRevision))
    expect(late.ok).toBe(false)
    if (!late.ok) {
      expect(late.code).toBe('invalid-arguments')
      const applied = api.execute(batch(afterUndoRevision, lateCommands))
      expect(applied.ok).toBe(false)
      if (!applied.ok) {
        expect(applied.issues[0].commandIndex).toBe(1)
        expect(late.message).toBe(`${applied.issues[0].path}: ${applied.issues[0].message}`)
      }
    }
    expect(renders.length).toBe(rendersBefore)
    expect(session.document).toBe(afterRename)
    expect(session.revision).toBe(afterUndoRevision)
  })
})
