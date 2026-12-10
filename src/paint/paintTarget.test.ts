import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type SolidFace,
  type TextureRecord,
} from '../editor/document'
import {
  MAKE_PAINTABLE_LABEL,
  inspectFacePaintTarget,
  solidFaceIdsInSelection,
  solidFacePaintStatus,
} from './paintTarget'

function quadVertices(prefix: string) {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ].map((position, corner) => ({
    id: `${prefix}-${corner}`,
    position: { ...position, z: 0 },
  }))
}

function solidFace(id: string, prefix: string): SolidFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [120, 90, 60, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mappedFace(
  id: string,
  prefix: string,
  textureId: string,
): MappedFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [255, 255, 255, 255],
    textureId,
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
}

function paintTexture(): TextureRecord {
  return {
    id: 'texture-paint',
    ownerPartId: 'part-target',
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
  }
}

function targetDocument(): ProjectDocument {
  return createProject({
    id: 'project-paint-target',
    name: 'Paint target',
    parts: [
      createPart({
        id: 'part-target',
        name: 'Target',
        mesh: {
          vertices: [
            ...quadVertices('solid'),
            ...quadVertices('mapped'),
            ...quadVertices('missing'),
          ],
          faces: [
            solidFace('solid-face', 'solid'),
            mappedFace('mapped-face', 'mapped', 'texture-paint'),
            mappedFace('missing-face', 'missing', 'texture-gone'),
          ],
        },
      }),
    ],
    textures: [paintTexture()],
  })
}

describe('inspectFacePaintTarget', () => {
  it('reports an unknown face', () => {
    expect(inspectFacePaintTarget(targetDocument(), 'no-such-face')).toEqual({
      kind: 'unknown',
      faceId: 'no-such-face',
      partId: null,
      textureId: null,
    })
  })

  it('reports a solid face', () => {
    expect(inspectFacePaintTarget(targetDocument(), 'solid-face')).toEqual({
      kind: 'solid',
      faceId: 'solid-face',
      partId: 'part-target',
      textureId: null,
    })
  })

  it('reports a mapped face', () => {
    expect(inspectFacePaintTarget(targetDocument(), 'mapped-face')).toEqual({
      kind: 'mapped',
      faceId: 'mapped-face',
      partId: 'part-target',
      textureId: 'texture-paint',
    })
  })

  it('reports a face whose texture record is absent', () => {
    expect(inspectFacePaintTarget(targetDocument(), 'missing-face')).toEqual({
      kind: 'missing-texture',
      faceId: 'missing-face',
      partId: 'part-target',
      textureId: 'texture-gone',
    })
  })
})

describe('solidFacePaintStatus', () => {
  it('names the solid face and the Make paintable action', () => {
    const status = solidFacePaintStatus()
    expect(status).toContain('Solid face')
    expect(status).toContain(MAKE_PAINTABLE_LABEL)
    expect(MAKE_PAINTABLE_LABEL).toBe('Make paintable')
  })
})

describe('solidFaceIdsInSelection', () => {
  const part = targetDocument().parts[0]

  it('keeps only selected solid ids in input order', () => {
    expect(
      solidFaceIdsInSelection(part, [
        'mapped-face',
        'solid-face',
        'missing-face',
      ]),
    ).toEqual(['solid-face'])
  })

  it('drops ids that do not exist on the part', () => {
    expect(
      solidFaceIdsInSelection(part, ['solid-face', 'not-on-part']),
    ).toEqual(['solid-face'])
  })

  it('returns nothing without a part', () => {
    expect(solidFaceIdsInSelection(null, ['solid-face'])).toEqual([])
  })
})
