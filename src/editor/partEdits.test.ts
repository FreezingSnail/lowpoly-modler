import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { createSampleDocument } from './document.fixtures'
import {
  deleteNode,
  deleteNodeEdit,
  groupSiblings,
  groupSiblingsEdit,
  renameNode,
  renameNodeEdit,
} from './partEdits'
import { createBoxMesh, createPlaneMesh } from './primitives'
import { EditorSession } from './session'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

function translatedTransform(x: number, y: number, z: number) {
  const transform = createIdentityTransform()
  transform.position = { x, y, z }
  return transform
}

function boxPart(id: string, parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function mappedPlanePart(id: string, textureId: string): PartRecord {
  const plane = createPlaneMesh({ idPrefix: id })
  const source = plane.faces[0]
  const face: MappedFace = {
    id: source.id,
    vertexIds: [...source.vertexIds],
    baseColor: source.baseColor,
    textureId,
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }

  return createPart({
    id,
    name: id,
    mesh: { vertices: plane.vertices, faces: [face] },
  })
}

function textureRecord(id: string, ownerPartId: string): TextureRecord {
  return {
    id,
    ownerPartId,
    width: 1,
    height: 1,
    pixels: Uint8Array.of(10, 20, 30, 255),
  }
}

function worldElements(document: ProjectDocument, partId: string): number[] {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return [...createPartWorldMatrix(part, document).elements]
}

function expectWorldUnchanged(
  before: ProjectDocument,
  after: ProjectDocument,
  partIds: readonly string[],
): void {
  for (const partId of partIds) {
    const beforeElements = worldElements(before, partId)
    const afterElements = worldElements(after, partId)
    expect(afterElements).toHaveLength(beforeElements.length)
    afterElements.forEach((value, index) => {
      expect(value).toBeCloseTo(beforeElements[index], 10)
    })
  }
}

describe('groupSiblings', () => {
  it('groups translated siblings around a centred pivot without moving them', () => {
    const parent = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: translatedTransform(2, -3, 4),
    })
    const left = {
      ...boxPart('part-left', parent.id),
      ...translatedTransform(-1, 0.5, 2),
    }
    const right = {
      ...boxPart('part-right', parent.id),
      ...translatedTransform(3, 1, -2),
    }
    const start = createProject({
      groups: [parent],
      parts: [left, right],
    })
    const session = new EditorSession(start)
    const before = worldElements(start, left.id)
    const beforeRight = worldElements(start, right.id)

    expect(
      session.apply(
        groupSiblingsEdit([left.id, right.id], {
          id: 'group-pair',
          name: 'Pair',
        }),
      ),
    ).toBe(true)

    const grouped = session.document
    const pair = grouped.groups.find((group) => group.id === 'group-pair')
    expect(pair).toBeDefined()
    expect(pair!.parentGroupId).toBe(parent.id)
    expect(pair!.position).toEqual({ x: 1, y: 0.75, z: 0 })
    expect(pair!.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(pair!.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(pair!.pivot).toEqual({ x: 1, y: 0.75, z: 0 })

    for (const partId of [left.id, right.id]) {
      expect(
        grouped.parts.find((part) => part.id === partId)!.parentGroupId,
      ).toBe('group-pair')
    }

    expect(worldElements(grouped, left.id)).toHaveLength(before.length)
    expect(worldElements(grouped, right.id)).toHaveLength(beforeRight.length)
    expectWorldUnchanged(start, grouped, [left.id, right.id])
    expect(validateProjectDocument(grouped)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects nodes that are not siblings', () => {
    const group = createGroup({ id: 'group-a', name: 'A' })
    const inside = boxPart('part-inside', group.id)
    const outside = boxPart('part-outside')
    const document = createProject({
      groups: [group],
      parts: [inside, outside],
    })

    expect(() =>
      groupSiblings(document, [inside.id, outside.id], {
        id: 'group-pair',
        name: 'Pair',
      }),
    ).toThrow('not siblings')
  })
})

describe('renameNode', () => {
  it('renames parts and groups in one undoable edit each', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)

    expect(session.apply(renameNodeEdit('part-wall', 'Facade'))).toBe(true)
    expect(session.document.parts[0].name).toBe('Facade')
    expect(session.document.groups[0].name).toBe('Building')
    expect(validateProjectDocument(session.document)).toEqual([])

    expect(session.apply(renameNodeEdit('group-building', 'Store'))).toBe(true)
    expect(session.document.groups[0].name).toBe('Store')
    expect(validateProjectDocument(session.document)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document.groups[0].name).toBe('Building')
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects blank names and unknown ids', () => {
    const document = createSampleDocument()

    expect(() => renameNode(document, 'part-wall', '  ')).toThrow(
      'non-empty',
    )
    expect(() => renameNode(document, 'part-missing', 'Name')).toThrow(
      'unknown node',
    )
  })
})

describe('deleteNode', () => {
  it('deletes a part, removes its exclusive texture, and leaves no dangling references', () => {
    const start = createSampleDocument()
    const texture = start.textures[0]
    const session = new EditorSession(start)

    expect(session.apply(deleteNodeEdit('part-wall'))).toBe(true)

    const deleted = session.document
    expect(deleted.parts.map((part) => part.id)).toEqual(['part-sign'])
    expect(deleted.groups).toHaveLength(1)
    expect(deleted.textures).toHaveLength(0)
    expect(validateProjectDocument(deleted)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures[0]).toBe(texture)
  })

  it('deletes a whole nested group subtree in one undoable edit', () => {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
    })
    const deep = createGroup({
      id: 'group-deep',
      name: 'Deep',
      parentGroupId: nested.id,
    })
    const inside = boxPart('part-inside', deep.id)
    const nestedPart = boxPart('part-nested', nested.id)
    const direct = boxPart('part-direct', root.id)
    const outside = boxPart('part-outside')
    const start = createProject({
      groups: [root, nested, deep],
      parts: [inside, nestedPart, direct, outside],
      textures: [textureRecord('texture-inside', inside.id)],
    })
    const session = new EditorSession(start)

    expect(session.apply(deleteNodeEdit(root.id))).toBe(true)

    const deleted = session.document
    expect(deleted.groups).toEqual([])
    expect(deleted.parts.map((part) => part.id)).toEqual(['part-outside'])
    expect(deleted.textures).toEqual([])
    expect(validateProjectDocument(deleted)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('keeps a shared texture and moves ownership to a surviving part', () => {
    const owner = boxPart('part-owner')
    const borrower = mappedPlanePart('part-borrower', 'texture-shared')
    const texture = textureRecord('texture-shared', owner.id)
    const start = createProject({
      parts: [owner, borrower],
      textures: [texture],
    })
    const session = new EditorSession(start)
    const pixels = texture.pixels

    expect(session.apply(deleteNodeEdit(owner.id))).toBe(true)
    const afterOwner = session.document
    expect(afterOwner.parts.map((part) => part.id)).toEqual([borrower.id])
    expect(afterOwner.textures).toHaveLength(1)
    expect(afterOwner.textures[0].ownerPartId).toBe(borrower.id)
    expect(afterOwner.textures[0].pixels).toBe(pixels)
    expect(validateProjectDocument(afterOwner)).toEqual([])

    expect(session.apply(deleteNodeEdit(borrower.id))).toBe(true)
    expect(session.document.textures).toHaveLength(0)
    expect(validateProjectDocument(session.document)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].ownerPartId).toBe(borrower.id)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures[0].ownerPartId).toBe(owner.id)
  })

  it('moves imported image ownership while keeping its kind and source metadata', () => {
    const owner = boxPart('part-owner')
    const borrower = mappedPlanePart('part-borrower', 'texture-imported')
    const texture: TextureRecord = {
      ...textureRecord('texture-imported', owner.id),
      kind: 'imported',
      source: {
        name: 'paint.png',
        uri: 'paint.png',
        mimeType: 'image/png',
        width: 1,
        height: 1,
        wrap: 'clamp',
      },
    }
    const start = createProject({
      parts: [owner, borrower],
      textures: [texture],
    })
    const session = new EditorSession(start)

    expect(session.apply(deleteNodeEdit(owner.id))).toBe(true)
    const next = session.document
    expect(next.textures[0].ownerPartId).toBe(borrower.id)
    expect(next.textures[0].kind).toBe('imported')
    expect(next.textures[0].source).toEqual(texture.source)
    expect(validateProjectDocument(next)).toEqual([])

    const mappedFace = next.parts[0].mesh.faces[0]
    expect(mappedFace.textureId).toBe('texture-imported')
  })

  it('prunes typed lights parented to or aiming at deleted nodes', () => {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const inside = boxPart('part-inside', root.id)
    const outside = boxPart('part-outside')
    const base = createProject({
      groups: [root],
      parts: [inside, outside],
      textures: [],
    })
    const start: ProjectDocument = {
      ...base,
      lights: [
        {
          id: 'lamp-child',
          kind: 'point',
          parentNodeId: root.id,
          position: { x: 0, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          enabled: true,
          intensity: 1,
          color: [255, 200, 120],
          range: 5,
        },
        {
          id: 'lamp-aimer',
          kind: 'spot',
          parentNodeId: null,
          position: { x: 0, y: 2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          enabled: true,
          intensity: 2,
          color: [255, 220, 160],
          range: 10,
          innerAngleDegrees: 10,
          outerAngleDegrees: 30,
          aimTargetNodeId: inside.id,
        },
        {
          id: 'lamp-world',
          kind: 'point',
          parentNodeId: null,
          position: { x: 1, y: 1, z: 1 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          enabled: true,
          intensity: 1,
          color: [200, 220, 255],
          range: 5,
        },
      ],
    }
    expect(validateProjectDocument(start)).toEqual([])

    const deleted = deleteNode(start, root.id)

    expect(deleted.lights?.map((light) => light.id)).toEqual([
      'lamp-aimer',
      'lamp-world',
    ])
    expect(deleted.lights?.[0].aimTargetNodeId).toBeUndefined()
    expect(validateProjectDocument(deleted)).toEqual([])
  })

  it('throws for unknown nodes instead of silently changing the document', () => {
    expect(() => deleteNode(createSampleDocument(), 'part-missing')).toThrow(
      'unknown node',
    )
  })
})

describe('deleteNode property lane scrub (M03 repair B1)', () => {
  function laneDocument(): ProjectDocument {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const nested = createGroup({ id: 'group-nested', name: 'Nested', parentGroupId: root.id })
    const inside = boxPart('part-inside', nested.id)
    const outside = boxPart('part-outside')
    return createProject({
      groups: [root, nested],
      parts: [inside, outside],
      materials: [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }],
      clips: [
        {
          id: 'clip-wake',
          name: 'Wake',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'part-inside',
              keys: [
                { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
            },
          ],
          propertyTracks: [
            { targetKind: 'node', targetId: 'part-inside', property: 'visible', keys: [{ frame: 12, value: false }] },
            { targetKind: 'node', targetId: 'group-nested', property: 'visible', keys: [{ frame: 0, value: false }] },
            { targetKind: 'node', targetId: 'part-outside', property: 'visible', keys: [{ frame: 6, value: false }] },
            { targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength', keys: [{ frame: 0, value: 2 }] },
          ],
        },
      ],
    })
  }

  it('scrubs pose tracks and node lanes of a deleted subtree in one undo step; survivors keep lanes', () => {
    const start = laneDocument()
    expect(validateProjectDocument(start)).toEqual([])
    const session = new EditorSession(start)
    expect(session.apply(deleteNodeEdit('group-root'))).toBe(true)
    const deleted = session.document
    expect(deleted.groups).toEqual([])
    expect(deleted.parts.map((p) => p.id)).toEqual(['part-outside'])
    expect(deleted.clips[0].tracks).toEqual([])
    expect(deleted.clips[0].propertyTracks).toEqual([
      { targetKind: 'node', targetId: 'part-outside', property: 'visible', keys: [{ frame: 6, value: false }] },
      { targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength', keys: [{ frame: 0, value: 2 }] },
    ])
    expect(validateProjectDocument(deleted)).toEqual([])
    // Archive round-trip keeps exactly the surviving lanes (no orphans).
    const reopened = decodeProjectArchive(encodeProjectArchive(deleted))
    expect(reopened.clips[0].propertyTracks).toEqual(deleted.clips[0].propertyTracks)
    expect(validateProjectDocument(reopened)).toEqual([])
    // Single undo restores target and lane together.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.clips[0].propertyTracks).toHaveLength(4)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(deleted)
  })

  it('omits propertyTracks entirely when the last node lane dies with its part', () => {
    const start = laneDocument()
    const deleted = deleteNode(start, 'part-inside')
    expect(deleted.clips[0].propertyTracks?.map((l) => l.targetId)).toEqual([
      'group-nested',
      'part-outside',
      'mat-eye',
    ])
    expect(validateProjectDocument(deleted)).toEqual([])
    const stripped = deleteNode(deleted, 'group-nested')
    expect(stripped.clips[0].propertyTracks?.map((l) => l.targetId)).toEqual([
      'part-outside',
      'mat-eye',
    ])
    const last = deleteNode(stripped, 'part-outside')
    // Only the material lane survives node deletions.
    expect(last.clips[0].propertyTracks?.map((l) => l.targetId)).toEqual(['mat-eye'])
    expect(validateProjectDocument(last)).toEqual([])
  })
})

describe('deleteNode animation-layer scrub (M06 repair B4)', () => {
  function layeredLaneDocument(): ProjectDocument {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const inside = boxPart('part-inside', root.id)
    const outside = boxPart('part-outside')
    return createProject({
      groups: [root],
      parts: [inside, outside],
      materials: [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }],
      clips: [
        {
          id: 'clip-layered',
          name: 'Layered',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'part-inside',
              keys: [
                { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
            },
          ],
          layers: [
            {
              id: 'layer-a',
              name: 'A',
              mode: 'override',
              weight: 1,
              tracks: [
                {
                  nodeId: 'part-inside',
                  keys: [
                    { frame: 0, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                  ],
                },
                {
                  nodeId: 'part-outside',
                  keys: [
                    { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                  ],
                },
              ],
              propertyTracks: [
                {
                  targetKind: 'node',
                  targetId: 'group-root',
                  property: 'visible',
                  keys: [{ frame: 0, value: false }],
                },
                {
                  targetKind: 'material',
                  targetId: 'mat-eye',
                  property: 'emissiveStrength',
                  keys: [{ frame: 0, value: 3 }],
                },
              ],
            },
          ],
        },
      ],
    })
  }

  it('scrubs layer pose tracks and node lanes in the same undo step; document validates clean', () => {
    const start = layeredLaneDocument()
    expect(validateProjectDocument(start)).toEqual([])
    const session = new EditorSession(start)
    expect(session.apply(deleteNodeEdit('group-root'))).toBe(true)
    const deleted = session.document
    const layers = deleted.clips[0].layers!
    expect(layers).toHaveLength(1)
    expect(layers[0].tracks?.map((t) => t.nodeId)).toEqual(['part-outside'])
    expect(layers[0].propertyTracks?.map((l) => l.targetId)).toEqual(['mat-eye'])
    expect(validateProjectDocument(deleted)).toEqual([])
    // One undo restores the deleted subtree and its layer writes together.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.clips[0].layers?.[0].tracks).toHaveLength(2)
  })

  it('deleting a single part scrubs only its layer writes', () => {
    const start = layeredLaneDocument()
    const deleted = deleteNode(start, 'part-inside')
    expect(deleted.clips[0].layers?.[0].tracks?.map((t) => t.nodeId)).toEqual([
      'part-outside',
    ])
    // group-root node lane targets the surviving group: kept.
    expect(deleted.clips[0].layers?.[0].propertyTracks?.map((l) => l.targetId)).toEqual([
      'group-root',
      'mat-eye',
    ])
    expect(validateProjectDocument(deleted)).toEqual([])
  })
})
