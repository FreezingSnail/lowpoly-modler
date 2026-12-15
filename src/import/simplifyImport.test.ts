import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { appendImportedModel, canApplyImportedModel } from './modelImport'
import type { ImportedModel } from './modelImport'
import {
  importedFaceCount,
  planImportedModel,
} from './simplifyImport'

const NEUTRAL = [200, 200, 200, 255] as const
const INK = [210, 40, 30, 255] as const

/**
 * Two coplanar quads sharing a seam with split vertex ids, so the same merge
 * rule as Simplify Model collapses them into one face before packing.
 */
function splitRectanglePart(id: string, offsetX = 0): PartRecord {
  const vertex = (name: string, x: number, y: number) => ({
    id: `${id}-${name}`,
    position: { x: offsetX + x, y, z: 0 },
  })
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        vertex('a', 0, 0),
        vertex('b', 1, 0),
        vertex('c', 1, 1),
        vertex('d', 0, 1),
        vertex('e', 2, 0),
        vertex('f', 2, 1),
      ],
      faces: [
        {
          id: `${id}-left`,
          vertexIds: [
            `${id}-a`,
            `${id}-b`,
            `${id}-c`,
            `${id}-d`,
          ],
          baseColor: NEUTRAL,
          textureId: null,
          slot: null,
          uvs: null,
        },
        {
          id: `${id}-right`,
          vertexIds: [
            `${id}-b`,
            `${id}-e`,
            `${id}-f`,
            `${id}-c`,
          ],
          baseColor: NEUTRAL,
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
}

function importedModel(parts: readonly PartRecord[]): ImportedModel {
  const root: GroupRecord = {
    id: 'import-root',
    name: 'Imported',
    parentGroupId: null,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
  }
  return {
    rootGroupId: root.id,
    groups: [root],
    parts: parts.map((part) => ({ ...part, parentGroupId: root.id })),
    textures: [],
    materials: [],
    warnings: [],
    sceneStats: {
      nodeCount: parts.length,
      groupCount: 1,
      partCount: parts.length,
      vertexCount: parts.reduce(
        (total, part) => total + part.mesh.vertices.length,
        0,
      ),
      faceCount: parts.reduce(
        (total, part) => total + part.mesh.faces.length,
        0,
      ),
      discardedDegenerateTriangles: 0,
      ambiguousNonIndexedEdges: 0,
    },
    materialStats: {
      solidFaceCount: parts.reduce(
        (total, part) =>
          total +
          part.mesh.faces.filter((face) => face.textureId === null).length,
        0,
      ),
      mappedFaceCount: 0,
      textureCount: 0,
      tintBakedTextureCount: 0,
      reusedImageFaceCount: 0,
      normalTextureCount: 0,
      normalOnlyTextureCount: 0,
    },
  }
}

function existingTexture(): TextureRecord {
  const pixels = new Uint8Array(2 * 2 * 4).fill(255)
  pixels[0] = 12
  return {
    id: 'existing-texture',
    ownerPartId: 'existing-part',
    width: 2,
    height: 2,
    pixels,
    kind: 'imported',
    source: {
      name: 'existing.png',
      uri: null,
      mimeType: 'image/png',
      width: 2,
      height: 2,
      wrap: 'clamp',
    },
  }
}

function existingMappedPart(): PartRecord {
  return createPart({
    id: 'existing-part',
    name: 'Existing painted part',
    mesh: {
      vertices: [
        { id: 'existing-0', position: { x: 10, y: 0, z: 0 } },
        { id: 'existing-1', position: { x: 11, y: 0, z: 0 } },
        { id: 'existing-2', position: { x: 11, y: 1, z: 0 } },
        { id: 'existing-3', position: { x: 10, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'existing-face',
          vertexIds: [
            'existing-0',
            'existing-1',
            'existing-2',
            'existing-3',
          ],
          baseColor: INK,
          textureId: 'existing-texture',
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

function documentWithExistingPaint(): ProjectDocument {
  return createProject({
    id: 'project-import-simplify',
    name: 'Import simplify',
    parts: [existingMappedPart()],
    textures: [existingTexture()],
  })
}

function splitSolidFaceIds(part: PartRecord): string[] {
  return part.mesh.faces.map((face) => face.id)
}

describe('planImportedModel', () => {
  it('defaults off and produces exactly the existing append-only document', () => {
    const document = documentWithExistingPaint()
    const model = importedModel([splitRectanglePart('incoming', 3)])

    const plan = planImportedModel({
      document,
      model,
      simplifyOnImport: false,
    })

    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(false)
    expect(plan.merge).toBeNull()
    expect(plan.report).toBeNull()
    expect(plan.document.parts.slice(0, document.parts.length)).toEqual(
      document.parts,
    )
    document.parts.forEach((part, index) => {
      expect(plan.document.parts[index]).toBe(part)
    })
    expect(plan.document.textures[0]).toBe(document.textures[0])

    const incoming = plan.document.parts.find((part) => part.id === 'incoming')!
    expect(incoming.mesh.faces).toHaveLength(2)
    expect(incoming.mesh.faces.every((face) => face.textureId === null)).toBe(
      true,
    )
    expect(plan.document).toEqual(appendImportedModel(document, model))
  })

  it('packs only incoming parts and keeps existing faces and textures byte-identical', () => {
    const document = documentWithExistingPaint()
    const existingPart = document.parts[0]
    const existingTextureRecord = document.textures[0]
    const model = importedModel([splitRectanglePart('incoming', 3)])

    const plan = planImportedModel({
      document,
      model,
      simplifyOnImport: true,
    })

    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(true)
    expect(plan.scopePartIds).toEqual(['incoming'])
    expect(plan.merge?.removedFaces).toBe(1)
    expect(plan.report?.solidIslands).toBe(1)
    expect(plan.report?.sourceRegions).toBe(0)
    expect(plan.report?.inScopeFaces).toBe(1)

    const incoming = plan.document.parts.find((part) => part.id === 'incoming')!
    expect(incoming.mesh.faces).toHaveLength(1)
    expect(splitSolidFaceIds(incoming)).toEqual(['incoming-left'])
    expect(
      incoming.mesh.faces.every(
        (face) => face.textureId === plan.report?.sheetTextureId,
      ),
    ).toBe(true)
    expect(importedFaceCount(plan.document, model)).toBe(1)

    const keptPart = plan.document.parts.find(
      (part) => part.id === 'existing-part',
    )!
    expect(keptPart).toBe(existingPart)
    expect(keptPart.mesh.faces[0]).toBe(existingPart.mesh.faces[0])

    const keptTexture = plan.document.textures.find(
      (texture) => texture.id === 'existing-texture',
    )!
    expect(keptTexture).toBe(existingTextureRecord)
    expect(keptTexture.pixels).toEqual(existingTextureRecord.pixels)
    expect(keptTexture.width).toBe(2)
    expect(keptTexture.height).toBe(2)

    const sheet = plan.document.textures.find(
      (texture) => texture.id === plan.report?.sheetTextureId,
    )!
    expect(sheet.source?.name).toBe('Packed simplify sheet')
    expect(sheet.kind).toBe('imported')

    const reopened = decodeProjectArchive(encodeProjectArchive(plan.document))
    const reopenedIncoming = reopened.parts.find(
      (part) => part.id === 'incoming',
    )!
    expect(reopenedIncoming.mesh.faces).toHaveLength(1)
    expect(reopenedIncoming.mesh.faces[0].textureId).toBe(
      plan.report?.sheetTextureId,
    )
  })

  it('commits the import and simplify as one undo step', () => {
    const document = documentWithExistingPaint()
    const model = importedModel([splitRectanglePart('incoming', 3)])
    const session = new EditorSession(document)

    const plan = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: true,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    expect(session.apply(() => plan.document)).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    const committed = session.document
    expect(committed.parts).toHaveLength(2)
    expect(committed.parts[0]).toBe(document.parts[0])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(session.canUndo).toBe(false)
  })

  it('fails overflow before any apply and offers retry or unsimplified import', () => {
    const document = documentWithExistingPaint()
    const model = importedModel([splitRectanglePart('incoming', 3)])
    const session = new EditorSession(document)

    const overflow = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: true,
      packOptions: { maxAxis: 64, maxPixels: 1024 },
    })

    expect(overflow.ok).toBe(false)
    if (overflow.ok) return
    expect(overflow.failure.code).toBe('overflow')
    if (overflow.failure.code !== 'overflow') return
    expect(overflow.failure.retry).toContain(
      'Import without Simplify on Import',
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(document)

    // Same candidate can be retried with smaller islands.
    const retried = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: true,
      packOptions: {
        solidIslandSize: 8,
        maxAxis: 64,
        maxPixels: 1024,
      },
    })
    expect(retried.ok).toBe(true)
    if (!retried.ok) return
    expect(retried.report?.solidIslands).toBe(1)
    expect(retried.document.parts).toHaveLength(2)

    // Or import the same candidate unsimplified, still as one undo step.
    const plain = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: false,
    })
    expect(plain.ok).toBe(true)
    if (!plain.ok) return
    expect(plain.simplified).toBe(false)
    const before = session.document
    expect(session.apply(() => plain.document)).toBe(true)
    expect(session.document.parts).toHaveLength(2)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('imports a model without faces without running simplify', () => {
    const document = documentWithExistingPaint()
    const model = importedModel([
      createPart({ id: 'empty-import', name: 'Empty import' }),
    ])

    const plan = planImportedModel({
      document,
      model,
      simplifyOnImport: true,
    })

    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(false)
    expect(plan.report).toBeNull()
    expect(plan.document.parts).toHaveLength(2)
  })

  it('preserves compatible material, emission, unlit and flags through import simplify and pack', () => {
    const material: MaterialRecord = {
      id: 'mat-a',
      name: 'A',
      color: [200, 30, 90, 255] as Rgba,
    }
    const part = splitRectanglePart('appearance', 3)
    const extras: Partial<Face> = {
      materialId: 'mat-a',
      emissive: [0.25, 0.5, 0.75],
      unlit: true,
      mapTint: [0.5, 0.75, 1],
      alphaMode: 'MASK',
      alphaCutoff: 0.3,
    }
    part.mesh.faces = part.mesh.faces.map(
      (face) =>
        ({
          ...face,
          ...extras,
          emissive: [0.25, 0.5, 0.75] as [number, number, number],
          mapTint: [0.5, 0.75, 1] as [number, number, number],
        }) as unknown as Face,
    )
    const baseModel = importedModel([part])
    const model = { ...baseModel, materials: [material] }
    const document = documentWithExistingPaint()
    const session = new EditorSession(document)

    const plan = planImportedModel({
      document: session.document,
      model,
      simplifyOnImport: true,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(true)
    expect(plan.merge?.removedFaces).toBe(1)
    expect(plan.report?.solidIslands).toBe(1)
    const incoming = plan.document.parts.find(
      (candidate) => candidate.id === 'appearance',
    )!
    expect(incoming.mesh.faces).toHaveLength(1)
    const survivor = incoming.mesh.faces[0]
    expect(survivor.id).toBe('appearance-left')
    expect(survivor.materialId).toBe('mat-a')
    expect(survivor.emissive).toEqual([0.25, 0.5, 0.75])
    expect(survivor.unlit).toBe(true)
    expect(survivor.mapTint).toEqual([0.5, 0.75, 1])
    expect(survivor.alphaMode).toBe('MASK')
    expect(survivor.alphaCutoff).toBe(0.3)

    expect(session.apply(() => plan.document)).toBe(true)
    const committed = session.document
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(committed.parts.find((p) => p.id === 'appearance')!.mesh.faces).toHaveLength(1)
  })

  it('refuses conflicting material and emission merges on import and keeps faces distinct', () => {
    const materials: MaterialRecord[] = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
      { id: 'mat-b', name: 'B', color: [40, 180, 120, 255] as Rgba },
    ]
    const materialConflict = splitRectanglePart('mat-conflict', 3)
    materialConflict.mesh.faces[0] = {
      ...materialConflict.mesh.faces[0],
      materialId: 'mat-a',
    } as Face
    materialConflict.mesh.faces[1] = {
      ...materialConflict.mesh.faces[1],
      materialId: 'mat-b',
    } as Face

    const emissionConflict = splitRectanglePart('emission-conflict', 8)
    emissionConflict.mesh.faces[0] = {
      ...emissionConflict.mesh.faces[0],
      emissive: [1, 0, 0],
    } as Face
    emissionConflict.mesh.faces[1] = {
      ...emissionConflict.mesh.faces[1],
      emissive: [0, 1, 0],
    } as Face

    const absentVsPresent = splitRectanglePart('absent-emission', 13)
    absentVsPresent.mesh.faces[0] = {
      ...absentVsPresent.mesh.faces[0],
      emissive: [0, 1, 0],
    } as Face

    const baseModel = importedModel([
      materialConflict,
      emissionConflict,
      absentVsPresent,
    ])
    const model = { ...baseModel, materials }
    const plan = planImportedModel({
      document: documentWithExistingPaint(),
      model,
      simplifyOnImport: true,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.simplified).toBe(true)
    expect(plan.merge?.removedFaces).toBe(0)
    expect(plan.report?.solidIslands).toBe(6)

    const matFaces = plan.document.parts.find(
      (candidate) => candidate.id === 'mat-conflict',
    )!.mesh.faces
    expect(matFaces.map((face) => face.id)).toEqual([
      'mat-conflict-left',
      'mat-conflict-right',
    ])
    expect(matFaces.map((face) => face.materialId)).toEqual([
      'mat-a',
      'mat-b',
    ])
    const emissionFaces = plan.document.parts.find(
      (candidate) => candidate.id === 'emission-conflict',
    )!.mesh.faces
    expect(emissionFaces).toHaveLength(2)
    expect(emissionFaces.map((face) => face.emissive)).toEqual([
      [1, 0, 0],
      [0, 1, 0],
    ])
    const absentFaces = plan.document.parts.find(
      (candidate) => candidate.id === 'absent-emission',
    )!.mesh.faces
    expect(absentFaces).toHaveLength(2)
    expect(absentFaces[0].emissive).toEqual([0, 1, 0])
    expect(absentFaces[1].emissive).toBeUndefined()
  })

  it('still rejects a superseded import against a changed snapshot', () => {
    const document = documentWithExistingPaint()
    const startRevision = 4
    expect(
      canApplyImportedModel({
        requestId: 7,
        latestRequestId: 7,
        startRevision,
        currentRevision: startRevision + 1,
        startDocument: document,
        currentDocument: document,
        isEditing: false,
      }),
    ).toBe(false)
    expect(
      canApplyImportedModel({
        requestId: 7,
        latestRequestId: 8,
        startRevision,
        currentRevision: startRevision,
        startDocument: document,
        currentDocument: document,
        isEditing: false,
      }),
    ).toBe(false)
    expect(
      canApplyImportedModel({
        requestId: 7,
        latestRequestId: 7,
        startRevision,
        currentRevision: startRevision,
        startDocument: document,
        currentDocument: document,
        isEditing: false,
      }),
    ).toBe(true)
  })
})
