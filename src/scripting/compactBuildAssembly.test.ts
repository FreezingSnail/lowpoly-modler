import { describe, expect, it } from 'vitest'
import {
  createProject,
  resolveFaceAppearanceColor,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const CASE: Rgba = [85, 96, 112, 255]
const TRIM: Rgba = [45, 49, 56, 255]

function boxPart(id: string): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    parentGroupId: null,
    transform: {
      position: { x: 0, y: 0.5, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    baseColor: [10, 20, 30, 255],
  })
}

function emptyDocument(): ProjectDocument {
  return createProject({ id: 'p-build-assembly', name: 'Build Assembly' })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

/**
 * Exact expanded DSL batch that compact Rust `build_assembly` forwards for the
 * grouped kiosk fixture: group -> base -> case on base top -> shared color ->
 * named material create/reuse -> off-centre detail -> mirrored detail mirror.
 */
function groupedAssemblyBatch(baseRevision: number) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [
      { type: 'create-group', groupId: 'kiosk', name: 'Kiosk' },
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0.1, z: 0 },
        partId: 'base',
        baseColor: CASE,
        parentGroupId: 'kiosk',
      },
      {
        type: 'set-dimensions',
        partId: 'base',
        dimensions: { x: 2, y: 0.2, z: 1 },
      },
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0, z: 0 },
        partId: 'case',
        baseColor: CASE,
        parentGroupId: 'kiosk',
      },
      {
        type: 'set-dimensions',
        partId: 'case',
        dimensions: { x: 1.8, y: 1, z: 0.8 },
      },
      {
        type: 'place-on-face',
        nodeId: 'case',
        faceRef: { partId: 'base', name: 'top' },
      },
      {
        type: 'align-parts',
        partIds: ['case', 'base'],
        anchorId: 'base',
        axis: 'x',
      },
      {
        type: 'align-parts',
        partIds: ['case', 'base'],
        anchorId: 'base',
        axis: 'z',
      },
      { type: 'set-part', partId: 'base', baseColor: CASE },
      { type: 'set-part', partId: 'case', baseColor: CASE },
      {
        type: 'create-material',
        materialId: 'mat-trim',
        name: 'Trim',
        color: TRIM,
      },
      {
        type: 'assign-material',
        selector: { partId: 'case' },
        materialId: 'mat-trim',
      },
      {
        type: 'assign-material',
        selector: { partId: 'base' },
        materialId: 'mat-trim',
      },
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0.6, y: 0.6, z: 0 },
        partId: 'detail',
        baseColor: TRIM,
        parentGroupId: 'kiosk',
      },
      {
        type: 'set-dimensions',
        partId: 'detail',
        dimensions: { x: 0.2, y: 0.2, z: 0.2 },
      },
      {
        type: 'duplicate-part',
        partId: 'detail',
        newPartId: 'mir-detail',
        mirrorAxis: 'x',
      },
    ],
  }
}

describe('compact build_assembly equivalent native batch', () => {
  it('builds a named grouped assembly with relative placement, shared styling and mirrored detail in one Undo', () => {
    const start = emptyDocument()
    const { session, api } = setup(start)
    const batch = groupedAssemblyBatch(0)
    expect(batch.commands).toHaveLength(16)
    expect(validateEditBatch(batch)).toEqual([])

    // Read-only preflight through the real synchronous planner leaves history
    // and the document untouched.
    const preview = api.inspectDetails({
      kind: 'edit-batch-preflight',
      baseRevision: 0,
      commands: batch.commands,
    }) as {
      kind: string
      ok: boolean
      complete: boolean
      revision: number
      planned: { partCount: number; groupCount: number }
      affected: { partCount: number; groupCount: number }
    }
    expect(preview.kind).toBe('edit-batch-preflight')
    expect(preview.ok).toBe(true)
    expect(preview.complete).toBe(true)
    expect(preview.revision).toBe(0)
    expect(preview.planned.groupCount).toBe(1)
    expect(preview.planned.partCount).toBe(4)
    expect(preview.affected.partCount).toBe(4)
    expect(preview.affected.groupCount).toBe(1)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const result = api.execute(batch)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.compact?.createdPartIds).toEqual(
      expect.arrayContaining(['base', 'case', 'detail', 'mir-detail']),
    )
    expect(result.compact?.createdGroupIds).toEqual(['kiosk'])
    expect(result.affected.materialIds).toEqual(['mat-trim'])

    const group = session.document.groups.find(
      (candidate) => candidate.id === 'kiosk',
    )
    expect(group?.name).toBe('Kiosk')
    for (const partId of ['base', 'case', 'detail', 'mir-detail']) {
      expect(findPart(session.document, partId).parentGroupId).toBe('kiosk')
    }

    // Relative placement puts the case flush on top of the base, aligned on x/z.
    const baseBounds = computeWorldVertexBounds(session.document, ['base'])!
    const caseBounds = computeWorldVertexBounds(session.document, ['case'])!
    expect(caseBounds.min.y).toBeCloseTo(baseBounds.max.y, 9)
    expect(caseBounds.center.x).toBeCloseTo(baseBounds.center.x, 9)
    expect(caseBounds.center.z).toBeCloseTo(baseBounds.center.z, 9)

    // Shared colour and material styling applied by the same atomic batch.
    const material = session.document.materials?.find(
      (candidate) => candidate.id === 'mat-trim',
    )
    expect(material?.name).toBe('Trim')
    expect(material?.color).toEqual(TRIM)
    for (const partId of ['base', 'case']) {
      for (const face of findPart(session.document, partId).mesh.faces) {
        expect(face.materialId).toBe('mat-trim')
        expect(resolveFaceAppearanceColor(session.document, face)).toEqual(TRIM)
      }
    }
    for (const partId of ['detail', 'mir-detail']) {
      for (const face of findPart(session.document, partId).mesh.faces) {
        expect(resolveFaceAppearanceColor(session.document, face)).toEqual(TRIM)
      }
    }

    // Mirrored detail sits at the negated x across the parent-local plane.
    const detailBounds = computeWorldVertexBounds(session.document, ['detail'])!
    const mirroredBounds = computeWorldVertexBounds(session.document, [
      'mir-detail',
    ])!
    expect(detailBounds.center.x).toBeCloseTo(0.6, 9)
    expect(mirroredBounds.center.x).toBeCloseTo(-0.6, 9)
    expect(mirroredBounds.min.x).toBeCloseTo(-detailBounds.max.x, 9)
    expect(mirroredBounds.max.x).toBeCloseTo(-detailBounds.min.x, 9)

    // The whole assembly is exactly one Undo step and one revision.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.revision).toBe(2)
  })

  it('rejects locks and stale revisions atomically with native planner paths', () => {
    const lockedStart = createProject({
      id: 'p-build-assembly-locked',
      name: 'Build Assembly Locked',
      parts: [boxPart('locked-part')],
    })
    const { session: lockedSession, api: lockedApi } = setup(lockedStart, [
      'locked-part',
    ])
    const lockedBatch = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'kiosk', name: 'Kiosk' },
        {
          type: 'set-part',
          partId: 'locked-part',
          baseColor: TRIM,
        },
      ],
    }
    const locked = lockedApi.execute(lockedBatch)
    expect(locked.ok).toBe(false)
    if (locked.ok) return
    expect(locked.code).toBe('invalid-batch')
    expect(locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].partId',
        commandIndex: 1,
      }),
    )
    expect(lockedSession.document).toBe(lockedStart)
    expect(lockedSession.revision).toBe(0)
    expect(lockedSession.canUndo).toBe(false)

    const start = emptyDocument()
    const { session, api } = setup(start)
    const first = api.execute(groupedAssemblyBatch(0))
    expect(first.ok).toBe(true)
    const afterApply = session.document
    const stale = api.execute(groupedAssemblyBatch(0))
    expect(stale.ok).toBe(false)
    if (stale.ok) return
    expect(stale.code).toBe('stale-revision')
    expect(stale.revision).toBe(1)
    expect(session.document).toBe(afterApply)
    expect(session.revision).toBe(1)
  })

  it('rejects duplicate ids, forward references and 65-command expansions in the DSL', () => {
    const start = emptyDocument()
    const { session, api } = setup(start)
    const duplicate = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          partId: 'base',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          primitive: 'box',
          partId: 'base',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    }
    const duplicateResult = api.execute(duplicate)
    expect(duplicateResult.ok).toBe(false)
    if (!duplicateResult.ok) {
      expect(duplicateResult.issues).toContainEqual(
        expect.objectContaining({
          code: 'duplicate-id',
          path: 'commands[1].partId',
        }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    // Forward placement reference before the referenced part exists rejects
    // atomically under the native planner.
    const forward = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          partId: 'base',
          position: { x: 0, y: 0, z: 0 },
        },
        { type: 'set-dimensions', partId: 'base', dimensions: { x: 1, y: 1, z: 1 } },
        {
          type: 'place-on-face',
          nodeId: 'base',
          faceRef: { partId: 'later', name: 'top' },
        },
        {
          type: 'add-part',
          primitive: 'box',
          partId: 'later',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    expect(forward.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const sixtyFive = {
      dslVersion: 1,
      baseRevision: 0,
      commands: Array.from({ length: 65 }, (_, index) => ({
        type: 'add-part',
        primitive: 'box',
        partId: `p${index}`,
        position: { x: 0, y: 0, z: 0 },
      })),
    }
    expect(validateEditBatch(sixtyFive).length).toBeGreaterThan(0)
    const overLimit = api.execute(sixtyFive)
    expect(overLimit.ok).toBe(false)
    expect(session.document).toBe(start)
  })
})
