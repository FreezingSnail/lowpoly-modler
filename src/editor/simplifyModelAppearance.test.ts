import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  resolveEmissive,
  resolveFaceAppearanceColor,
  resolveUnlit,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from './document'
import { createPartViewState } from './editability'
import { EditorSession } from './session'
import { simplifyModel, simplifyPart } from './simplifyModel'
import { runSimplifyModelAction } from './simplifyModelAction'

const NEUTRAL: Rgba = [200, 200, 200, 255]
const MAT_A = { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba }
const MAT_B = { id: 'mat-b', name: 'B', color: [40, 180, 120, 255] as Rgba }
const EMISSIVE_A: [number, number, number] = [0.25, 0.5, 0.75]
const EMISSIVE_B: [number, number, number] = [0.75, 0.1, 0.2]

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function solidFace(
  id: string,
  vertexIds: string[],
  extra: Partial<Face> = {},
): Face {
  return {
    id,
    vertexIds,
    baseColor: NEUTRAL,
    textureId: null,
    slot: null,
    uvs: null,
    ...extra,
  } as Face
}

function splitRect(
  id: string,
  faceExtras: [Partial<Face>, Partial<Face>] = [{}, {}],
): PartRecord {
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: 0, y: 1, z: 0 } },
        { id: `${id}-v4`, position: { x: 2, y: 0, z: 0 } },
        { id: `${id}-v5`, position: { x: 2, y: 1, z: 0 } },
      ],
      faces: [
        solidFace(
          `${id}-left`,
          [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          faceExtras[0],
        ),
        solidFace(
          `${id}-right`,
          [`${id}-v1`, `${id}-v4`, `${id}-v5`, `${id}-v2`],
          faceExtras[1],
        ),
      ],
    },
  })
}

function documentWith(
  part: PartRecord,
  materials: ProjectDocument['materials'] = [MAT_A, MAT_B],
): ProjectDocument {
  return createProject({
    id: 'project-simplify-appearance',
    name: 'Simplify appearance',
    parts: [part],
    materials,
  })
}

const UNIFORM_EXTRAS: Partial<Face> = {
  materialId: 'mat-a',
  emissive: EMISSIVE_A,
  unlit: true,
  mapTint: [0.5, 0.75, 1],
  alphaMode: 'MASK',
  alphaCutoff: 0.3,
}

describe('simplifyModel authored appearance', () => {
  it('preserves compatible material, emission, unlit and authored flags on the survivor', () => {
    const start = documentWith(
      splitRect('rect', [
        { ...UNIFORM_EXTRAS, emissive: [...EMISSIVE_A] as [number, number, number] },
        { ...UNIFORM_EXTRAS, emissive: [...EMISSIVE_A] as [number, number, number] },
      ]),
    )
    const result = simplifyModel(start, createPartViewState())
    assertValidProjectDocument(result.document)
    expect(result.changed).toBe(true)
    expect(result.appearanceConflicts).toEqual([])

    const survivor = findPart(result.document, 'rect').mesh.faces[0]
    expect(survivor.id).toBe('rect-left')
    expect(survivor.materialId).toBe('mat-a')
    expect(survivor.emissive).toEqual(EMISSIVE_A)
    expect(survivor.unlit).toBe(true)
    expect(survivor.mapTint).toEqual([0.5, 0.75, 1])
    expect(survivor.alphaMode).toBe('MASK')
    expect(survivor.alphaCutoff).toBe(0.3)
    expect(resolveFaceAppearanceColor(result.document, survivor)).toEqual(
      [...MAT_A.color],
    )
    expect(resolveEmissive(result.document, survivor)).toEqual(EMISSIVE_A)
    expect(resolveUnlit(result.document, survivor)).toBe(true)
  })

  it('refuses conflicting material IDs and leaves both faces intact', () => {
    const start = documentWith(
      splitRect('rect', [{ materialId: 'mat-a' }, { materialId: 'mat-b' }]),
    )
    const result = simplifyPart(start, 'rect')
    expect(result.changed).toBe(false)
    expect(result.document).toBe(start)
    expect(result.mergedRegions).toBe(0)
    expect(result.appearanceConflicts).toEqual(['nonuniform-material'])
    const faces = findPart(result.document, 'rect').mesh.faces
    expect(faces).toHaveLength(2)
    expect(faces.map((face) => face.materialId)).toEqual(['mat-a', 'mat-b'])
  })

  it('refuses conflicting face settings including absent-vs-present emission', () => {
    const cases: Array<{
      name: string
      extras: [Partial<Face>, Partial<Face>]
      reason: 'nonuniform-material' | 'nonuniform-appearance'
    }> = [
      {
        name: 'material present vs absent',
        extras: [{ materialId: 'mat-a' }, {}],
        reason: 'nonuniform-material',
      },
      {
        name: 'different emission',
        extras: [
          { emissive: [...EMISSIVE_A] as [number, number, number] },
          { emissive: [...EMISSIVE_B] as [number, number, number] },
        ],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'absent vs present emission',
        extras: [{}, { emissive: [...EMISSIVE_A] as [number, number, number] }],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'different unlit',
        extras: [{ unlit: true }, {}],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'different mapTint',
        extras: [
          { mapTint: [0.5, 0.5, 0.5] },
          { mapTint: [0.25, 0.25, 0.25] },
        ],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'different alpha',
        extras: [
          { alphaMode: 'MASK', alphaCutoff: 0.25 },
          { alphaMode: 'MASK', alphaCutoff: 0.75 },
        ],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'absent vs present alpha',
        extras: [{}, { alphaMode: 'BLEND' }],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'different shading flags',
        extras: [{ smoothShading: true }, {}],
        reason: 'nonuniform-appearance',
      },
      {
        name: 'different sidedness flags',
        extras: [{ twoSided: true }, {}],
        reason: 'nonuniform-appearance',
      },
    ]

    for (const testCase of cases) {
      const start = documentWith(splitRect('rect', testCase.extras))
      const result = simplifyPart(start, 'rect')
      expect(result.changed, testCase.name).toBe(false)
      expect(result.document, testCase.name).toBe(start)
      expect(result.appearanceConflicts, testCase.name).toEqual([
        testCase.reason,
      ])
      const faces = findPart(result.document, 'rect').mesh.faces
      expect(faces, testCase.name).toHaveLength(2)
      expect(faces[0], testCase.name).toEqual(
        start.parts[0].mesh.faces[0],
      )
      expect(faces[1], testCase.name).toEqual(
        start.parts[0].mesh.faces[1],
      )
    }
  })

  it('editor action preserves uniform bindings and keeps conflicting faces distinct', () => {
    const uniformStart = documentWith(
      splitRect('rect', [
        { ...UNIFORM_EXTRAS, emissive: [...EMISSIVE_A] as [number, number, number] },
        { ...UNIFORM_EXTRAS, emissive: [...EMISSIVE_A] as [number, number, number] },
      ]),
    )
    const uniformSession = new EditorSession(uniformStart)
    const applied = runSimplifyModelAction({
      session: uniformSession,
      viewState: createPartViewState(),
    })
    expect(applied.applied).toBe(true)
    const merged = findPart(uniformSession.document, 'rect').mesh.faces
    expect(merged).toHaveLength(1)
    expect(merged[0].materialId).toBe('mat-a')
    expect(merged[0].emissive).toEqual(EMISSIVE_A)
    expect(merged[0].unlit).toBe(true)
    expect(merged[0].mapTint).toEqual([0.5, 0.75, 1])
    expect(merged[0].alphaMode).toBe('MASK')
    expect(merged[0].alphaCutoff).toBe(0.3)

    expect(uniformSession.undo()).toBe(true)
    expect(uniformSession.document).toBe(uniformStart)

    const conflictStart = documentWith(
      splitRect('rect', [
        { materialId: 'mat-a', emissive: [...EMISSIVE_A] as [number, number, number] },
        { materialId: 'mat-b', emissive: [...EMISSIVE_B] as [number, number, number] },
      ]),
    )
    const conflictSession = new EditorSession(conflictStart)
    runSimplifyModelAction({
      session: conflictSession,
      viewState: createPartViewState(),
    })
    const faces = findPart(conflictSession.document, 'rect').mesh.faces
    expect(faces).toHaveLength(2)
    expect(faces.map((face) => face.id)).toEqual(['rect-left', 'rect-right'])
    expect(faces.map((face) => face.materialId)).toEqual(['mat-a', 'mat-b'])
    expect(faces.map((face) => face.emissive)).toEqual([
      EMISSIVE_A,
      EMISSIVE_B,
    ])
    expect(faces.map((face) => face.vertexIds)).toEqual(
      findPart(conflictStart, 'rect').mesh.faces.map((face) => face.vertexIds),
    )
  })
})
