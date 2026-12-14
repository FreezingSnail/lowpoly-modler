import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createAnnularSectorPart, normalizeAnnularSectorSpec } from '../editor/procedural/annularSector'
import { createAnnularRecipeRecord } from '../editor/procedural/annularRecipe'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  parseProjectManifest,
  serializeProjectManifest,
} from '../storage/projectManifest'
import {
  draftFromRecipeTarget,
  parseAnnularDraft,
  parseRadialDraft,
  planRecipePreview,
  recipeBakeCommand,
  recipeCommitCommand,
  resolveRecipePanelTarget,
  type AnnularDraft,
  type RadialDraft,
  type RecipePanelTarget,
} from './recipePanel'

const ORIGIN = { x: 0, y: 0, z: 0 }
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function boxPart(
  id: string,
  parentGroupId: string,
  position: Vec3 = ORIGIN,
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: {
      position,
      rotation: IDENTITY,
      scale: { x: 1, y: 1, z: 1 },
      pivot: ORIGIN,
    },
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function group(
  id: string,
  name: string,
  parentGroupId: string | null,
  position: Vec3 = ORIGIN,
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: {
      position,
      rotation: IDENTITY,
      scale: { x: 1, y: 1, z: 1 },
      pivot: ORIGIN,
    },
  })
}

/** Frame -> district at radius 10 with hull, sign and spoke parts. */
function colonyDoc(extraParts = 0): ProjectDocument {
  const parts = [
    boxPart('district-hull', 'district'),
    boxPart('district-sign', 'district', { x: 0, y: 2, z: 0 }),
    boxPart('district-spoke', 'district'),
  ]
  for (let index = 0; index < extraParts; index += 1) {
    parts.push(boxPart(`district-extra-${index}`, 'district'))
  }
  return createProject({
    id: 'colony',
    name: 'Colony',
    groups: [
      group('frame', 'Frame', null),
      group('district', 'District', 'frame', { x: 10, y: 0, z: 0 }),
    ],
    parts,
  })
}

const RING_PARAMS = {
  innerRadius: 2,
  outerRadius: 4,
  height: 1,
  spanDegrees: 360,
  segments: 16,
} as const

function annularDoc(): ProjectDocument {
  const built = createAnnularSectorPart({
    id: 'ring',
    name: 'Ring',
    position: { x: 3, y: 1, z: -2 },
    ...RING_PARAMS,
  })
  if (!built.ok) throw new Error(JSON.stringify(built.issues))
  const spec = normalizeAnnularSectorSpec(RING_PARAMS)
  return createProject({
    id: 'project-annular',
    name: 'Annular',
    parts: [built.part],
    recipes: [createAnnularRecipeRecord(built.part, spec)],
  })
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

function batch(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function createAssembly(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'radial-group-array',
    groupId: 'district',
    axis: 'y',
    pivot: ORIGIN,
    sweepDegrees: 360,
    count: 16,
    idPrefix: 'ring',
    recipe: true,
    spokePartId: 'district-spoke',
    spokeAxis: 'x',
    ...overrides,
  }
}

function radialTarget(document: ProjectDocument): RecipePanelTarget {
  const target = resolveRecipePanelTarget(document, {
    partId: null,
    groupId: 'district',
  })
  if (target === null || target.kind !== 'radial') {
    throw new Error('expected radial panel target')
  }
  return target
}

function radialDraft(
  count: string,
  overrides: Partial<RadialDraft> = {},
): RadialDraft {
  return { count, radius: '10', phaseDegrees: '0', sweepDegrees: '360', ...overrides }
}

describe('recipe panel target resolution', () => {
  it('resolves the selected radial source group and annular part', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const radial = radialTarget(session.document)
    expect(radial.kind).toBe('radial')
    if (radial.kind !== 'radial') throw new Error('unreachable')
    expect(radial.sourceName).toBe('District')
    expect(radial.recipe.params.count).toBe(16)

    const annular = resolveRecipePanelTarget(annularDoc(), {
      partId: 'ring',
      groupId: null,
    })
    expect(annular?.kind).toBe('annular')
  })

  it('stays hidden for ordinary meshes and groups', () => {
    expect(
      resolveRecipePanelTarget(colonyDoc(), { partId: null, groupId: 'district' }),
    ).toBeNull()
    expect(
      resolveRecipePanelTarget(colonyDoc(), {
        partId: 'district-hull',
        groupId: null,
      }),
    ).toBeNull()
  })

  it('derives the ring radius from pivot to source root', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const draft = draftFromRecipeTarget(target, session.document)
    expect(draft.kind).toBe('radial')
    if (draft.kind !== 'radial') throw new Error('unreachable')
    expect(draft.values).toEqual({
      count: '16',
      radius: '10',
      phaseDegrees: '0',
      sweepDegrees: '360',
    })
  })
})

describe('recipe panel field validation', () => {
  it('rejects non-integer and out-of-range radial fields', () => {
    expect(parseRadialDraft(radialDraft(''))).toMatchObject({
      ok: false,
      field: 'count',
    })
    expect(parseRadialDraft(radialDraft('1.5'))).toMatchObject({
      ok: false,
      field: 'count',
    })
    expect(parseRadialDraft(radialDraft('0'))).toMatchObject({
      ok: false,
      field: 'count',
    })
    expect(parseRadialDraft(radialDraft('257'))).toMatchObject({
      ok: false,
      field: 'count',
    })
    expect(
      parseRadialDraft(radialDraft('16', { radius: '0' })),
    ).toMatchObject({ ok: false, field: 'radius' })
    expect(
      parseRadialDraft(radialDraft('16', { sweepDegrees: '361' })),
    ).toMatchObject({ ok: false, field: 'sweepDegrees' })
    expect(
      parseRadialDraft(radialDraft('16', { phaseDegrees: 'west' })),
    ).toMatchObject({ ok: false, field: 'phaseDegrees' })
  })

  it('rejects invalid annular numbers and short contours', () => {
    const base: AnnularDraft = {
      innerRadius: '2',
      outerRadius: '4',
      height: '1',
      spanDegrees: '360',
      segments: '16',
      contour: null,
    }
    expect(parseAnnularDraft({ ...base, innerRadius: '0' })).toMatchObject({
      ok: false,
      field: 'innerRadius',
    })
    expect(parseAnnularDraft({ ...base, segments: '0' })).toMatchObject({
      ok: false,
      field: 'segments',
    })
    expect(
      parseAnnularDraft({
        ...base,
        contour: [
          { radial: '0', axial: '0' },
          { radial: '1', axial: '0' },
        ],
      }),
    ).toMatchObject({ ok: false, field: 'contour' })
    const parsed = parseAnnularDraft({
      ...base,
      contour: [
        { radial: '0', axial: '0' },
        { radial: '1', axial: '0' },
        { radial: '1', axial: '1' },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error('unreachable')
    if (parsed.kind !== 'annular') throw new Error('expected annular overrides')
    expect(parsed.overrides.contour).toHaveLength(3)
  })
})

describe('radial preview and commit parity', () => {
  it('previews 16 -> 24 bays with the exact document the DSL commits', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const draft = draftFromRecipeTarget(target, session.document) as {
      kind: 'radial'
      values: RadialDraft
    }
    const next = { ...draft, values: { ...draft.values, count: '24' } }
    const preview = planRecipePreview(target, session.document, next)
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error(preview.message)
    expect(preview.changed).toBe(true)
    expect(preview.estimate).toMatchObject({
      added: 8,
      removed: 0,
      retained: 16,
    })
    expect(preview.estimate.summary).toContain('adds 8 district copies')
    expect(
      preview.document.groups.filter((candidate) =>
        candidate.id.startsWith('ring-'),
      ),
    ).toHaveLength(23)

    const revision = session.revision
    const commit = recipeCommitCommand(target, next)
    expect(commit.ok).toBe(true)
    if (!commit.ok) throw new Error(commit.message)
    const result = api.execute(batch(revision, [commit.command]))
    expect(result.ok).toBe(true)
    expect(session.document).toEqual(preview.document)
  })

  it('cancels a preview back to the exact committed snapshot', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const baseline = session.document
    const target = radialTarget(baseline)
    const preview = planRecipePreview(
      target,
      baseline,
      { kind: 'radial', values: radialDraft('24') },
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error(preview.message)

    session.begin()
    session.preview(() => preview.document)
    expect(session.document.parts.length).toBeGreaterThan(baseline.parts.length)
    expect(session.cancel()).toBe(true)
    expect(session.document).toBe(baseline)
    expect(session.revision).toBe(1)
  })

  it('commits once, undoes once and redoes once', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const baseline = session.document
    const commit = recipeCommitCommand(target, {
      kind: 'radial',
      values: radialDraft('24'),
    })
    if (!commit.ok) throw new Error(commit.message)
    expect(api.execute(batch(session.revision, [commit.command])).ok).toBe(true)
    expect(session.document.recipes?.[0]).toMatchObject({
      kind: 'radial-assembly',
      params: { count: 24 },
    })
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseline)
    expect(session.redo()).toBe(true)
    expect(session.document.parts.length).toBeGreaterThan(baseline.parts.length)
  })

  it('reopens a committed layout and keeps editing the same recipe', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const commit = recipeCommitCommand(target, {
      kind: 'radial',
      values: radialDraft('24'),
    })
    if (!commit.ok) throw new Error(commit.message)
    expect(api.execute(batch(session.revision, [commit.command])).ok).toBe(true)

    const reopened = parseProjectManifest(
      serializeProjectManifest(session.document),
      () => new Uint8Array(),
    )
    const reopenedTarget = resolveRecipePanelTarget(reopened, {
      partId: null,
      groupId: 'district',
    })
    if (reopenedTarget === null || reopenedTarget.kind !== 'radial') {
      throw new Error('reopened radial target missing')
    }
    expect(reopenedTarget.recipe.params.count).toBe(24)
    const draft = draftFromRecipeTarget(reopenedTarget, reopened)
    expect(draft.kind).toBe('radial')
    if (draft.kind !== 'radial') throw new Error('unreachable')
    expect(draft.values.count).toBe('24')
    expect(
      planRecipePreview(reopenedTarget, reopened, {
        kind: 'radial',
        values: { ...draft.values, count: '20' },
      }).ok,
    ).toBe(true)
  })

  it('reports dirty source groups before planning any copy', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    session.apply((document) => ({
      ...document,
      parts: [...document.parts, boxPart('district-new', 'district')],
    }))
    const target = radialTarget(session.document)
    const preview = planRecipePreview(
      target,
      session.document,
      { kind: 'radial', values: radialDraft('24') },
    )
    expect(preview).toMatchObject({ ok: false, code: 'recipe-stale' })
  })

  it('rejects a stale revision and an over-budget layout', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const commit = recipeCommitCommand(target, {
      kind: 'radial',
      values: radialDraft('24'),
    })
    if (!commit.ok) throw new Error(commit.message)
    const stale = api.execute(batch(0, [commit.command]))
    expect(stale.ok).toBe(false)
    if (stale.ok) throw new Error('unreachable')
    expect(stale.code).toBe('stale-revision')

    const budgetDoc = colonyDoc(3)
    const budgetSession = new EditorSession(budgetDoc)
    const budgetApi = createLiveEditorApi({
      session: budgetSession,
      getPartViewState: () => createPartViewState({}),
    })
    expect(budgetApi.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const budgetTarget = radialTarget(budgetSession.document)
    const budget = planRecipePreview(
      budgetTarget,
      budgetSession.document,
      { kind: 'radial', values: radialDraft('256') },
    )
    expect(budget).toMatchObject({
      ok: false,
      code: 'expansion-budget-exceeded',
    })
  })

  it('bakes ownership away while keeping geometry, and undo restores it', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const target = radialTarget(session.document)
    const before = session.document
    const result = api.execute(
      batch(session.revision, [recipeBakeCommand(target)]),
    )
    expect(result.ok).toBe(true)
    expect(session.document.recipes ?? []).toHaveLength(0)
    expect(session.document.groups).toEqual(before.groups)
    expect(session.document.parts).toEqual(before.parts)
    expect(session.undo()).toBe(true)
    expect(session.document.recipes).toHaveLength(1)
  })
})

describe('annular previews', () => {
  it('regenerates segments and profile through the same planner', () => {
    const document = annularDoc()
    const target = resolveRecipePanelTarget(document, {
      partId: 'ring',
      groupId: null,
    })
    if (target === null || target.kind !== 'annular') {
      throw new Error('expected annular panel target')
    }
    const draft = draftFromRecipeTarget(target, document)
    if (draft.kind !== 'annular') throw new Error('unreachable')
    const preview = planRecipePreview(target, document, {
      kind: 'annular',
      values: { ...draft.values, segments: '24' },
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error(preview.message)
    expect(preview.estimate.summary).toContain('segments 16 → 24')
    expect(preview.document.parts[0]?.mesh.faces.length).toBeGreaterThan(
      document.parts[0]!.mesh.faces.length,
    )

    const profile = planRecipePreview(target, document, {
      kind: 'annular',
      values: {
        ...draft.values,
        contour: [
          { radial: '0', axial: '0' },
          { radial: '1', axial: '0' },
          { radial: '1', axial: '1' },
          { radial: '0', axial: '1' },
        ],
      },
    })
    expect(profile.ok).toBe(true)
    if (!profile.ok) throw new Error(profile.message)
    expect(profile.estimate.summary).toContain('profile rectangle → contour')

    const { session, api } = setup(document)
    const revision = session.revision
    const commit = recipeCommitCommand(target, {
      kind: 'annular',
      values: { ...draft.values, segments: '24' },
    })
    if (!commit.ok) throw new Error(commit.message)
    expect(api.execute(batch(revision, [commit.command])).ok).toBe(true)
    const segmented = planRecipePreview(target, document, {
      kind: 'annular',
      values: { ...draft.values, segments: '24' },
    })
    if (!segmented.ok) throw new Error(segmented.message)
    expect(session.document).toEqual(segmented.document)
  })

  it('bakes an annular recipe and rejects stale geometry', () => {
    const { session } = setup(annularDoc())
    const target = resolveRecipePanelTarget(session.document, {
      partId: 'ring',
      groupId: null,
    })
    if (target === null) throw new Error('expected target')
    session.apply((document) => ({
      ...document,
      parts: document.parts.map((part) =>
        part.id === 'ring'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                vertices: part.mesh.vertices.map((vertex, index) =>
                  index === 0
                    ? { ...vertex, position: { ...vertex.position, y: 9 } }
                    : vertex,
                ),
              },
            }
          : part,
      ),
    }))
    const stale = planRecipePreview(target, session.document, {
      kind: 'annular',
      values: {
        ...(draftFromRecipeTarget(target, session.document) as {
          kind: 'annular'
          values: AnnularDraft
        }).values,
        segments: '24',
      },
    })
    expect(stale).toMatchObject({ ok: false, code: 'recipe-stale' })

    const fresh = setup(annularDoc())
    const freshTarget = resolveRecipePanelTarget(fresh.session.document, {
      partId: 'ring',
      groupId: null,
    })
    if (freshTarget === null) throw new Error('expected target')
    expect(
      fresh.api.execute(
        batch(fresh.session.revision, [recipeBakeCommand(freshTarget)]),
      ).ok,
    ).toBe(true)
    expect(fresh.session.document.recipes ?? []).toHaveLength(0)
  })
})
