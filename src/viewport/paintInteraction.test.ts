import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type SolidFace,
} from '../editor/document'
import { createPlaneMesh } from '../editor/primitives'
import { projectAtlasTextureId } from '../paint/allocateUv'
import type { PartHit } from './meshGeometry'
import { findDocumentFace, paintSampleFromHit } from './paintInteraction'

function mappedPlane(explicitFace?: MappedFace | SolidFace): {
  document: ProjectDocument
  face: MappedFace | SolidFace
} {
  const mesh = createPlaneMesh({ idPrefix: 'part-paint' })
  const base = mesh.faces[0]
  const face: MappedFace | SolidFace =
    explicitFace ??
    {
      id: base.id,
      vertexIds: [...base.vertexIds],
      baseColor: base.baseColor,
      textureId: 'atlas',
      slot: 63,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.3, v: 0.4 },
        { u: 0.5, v: 0.6 },
        { u: 0.7, v: 0.8 },
      ],
    }

  return {
    document: createProject({
      id: 'project-paint',
      name: 'Paint interaction',
      parts: [
        createPart({
          id: 'part-paint',
          name: 'Paint plane',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: 'atlas',
          ownerPartId: 'part-paint',
          width: 256,
          height: 265,
          pixels: new Uint8Array(256 * 265 * 4),
        },
      ],
    }),
    face,
  }
}

function hitFor(faceId: string, u: number | null, v: number | null): PartHit {
  return {
    partId: 'part-paint',
    faceId,
    triangleIndex: 0,
    faceTriangleIndex: 0,
    point: { x: 0, y: 0, z: 0 },
    localPoint: { x: 0, y: 0, z: 0 },
    distance: 1,
    uv: u === null || v === null ? null : { u, v },
  }
}

describe('paintSampleFromHit', () => {
  it('converts an interpolated image UV to upper-left texture pixels', () => {
    const { document, face } = mappedPlane()
    const sample = paintSampleFromHit(
      document,
      hitFor(face.id, 0.25, 0.5),
    )

    expect(sample).toEqual({
      textureId: 'atlas',
      slot: 63,
      faceId: face.id,
      x: 64,
      y: 132.5,
    })
  })

  it('rejects solid, untextured, unknown and out-of-range hits', () => {
    const { document } = mappedPlane(
      {
        id: 'part-paint-face-top',
        vertexIds: [
          'part-paint-vertex-0',
          'part-paint-vertex-1',
          'part-paint-vertex-2',
          'part-paint-vertex-3',
        ],
        baseColor: [200, 200, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
    )

    expect(
      paintSampleFromHit(
        document,
        hitFor('part-paint-face-top', 0.5, 0.5),
      ),
    ).toBeNull()
    expect(
      paintSampleFromHit(document, hitFor('missing-face', 0.5, 0.5)),
    ).toBeNull()
    expect(
      paintSampleFromHit(document, hitFor('part-paint-face-top', null, null)),
    ).toBeNull()
  })

  it('rejects a mapped face whose texture record is missing', () => {
    const { document, face } = mappedPlane()
    const missingTexture: ProjectDocument = { ...document, textures: [] }

    expect(
      paintSampleFromHit(missingTexture, hitFor(face.id, 0.25, 0.5)),
    ).toBeNull()
  })

  it('returns imported hit pixels far beyond the 32px atlas slot', () => {
    const mesh = createPlaneMesh({ idPrefix: 'roadliner' })
    const base = mesh.faces[0]
    const face: MappedFace = {
      id: 'roadliner-face',
      vertexIds: [...base.vertexIds],
      baseColor: [255, 255, 255, 255],
      textureId: 'roadliner-image',
      slot: 0,
      uvs: [
        { u: 0.8, v: 0.5 },
        { u: 0.95, v: 0.5 },
        { u: 0.95, v: 0.8 },
        { u: 0.8, v: 0.8 },
      ],
    }
    const document = createProject({
      id: 'project-roadliner',
      name: 'Roadliner',
      parts: [
        createPart({
          id: 'roadliner',
          name: 'Roadliner',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: 'roadliner-image',
          ownerPartId: 'roadliner',
          width: 1024,
          height: 512,
          pixels: new Uint8Array(1024 * 512 * 4),
          kind: 'imported',
          source: {
            name: 'roadliner.png',
            uri: 'roadliner.png',
            mimeType: 'image/png',
            width: 1024,
            height: 512,
            wrap: 'clamp',
          },
        },
      ],
    })

    expect(paintSampleFromHit(document, hitFor(face.id, 0.9, 0.6))).toEqual({
      textureId: 'roadliner-image',
      slot: 0,
      faceId: face.id,
      x: 921.6,
      y: 307.2,
    })
  })

  it('resolves the hit face page id on the shared overflow atlas', () => {
    const mesh = createPlaneMesh({ idPrefix: 'overflow' })
    const base = mesh.faces[0]
    const overflowId = projectAtlasTextureId(1)
    const face: MappedFace = {
      id: 'overflow-face',
      vertexIds: [...base.vertexIds],
      baseColor: [12, 34, 56, 255],
      textureId: overflowId,
      slot: 64,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.3, v: 0.4 },
        { u: 0.5, v: 0.6 },
        { u: 0.7, v: 0.8 },
      ],
    }
    const document = createProject({
      id: 'project-overflow',
      name: 'Overflow',
      parts: [
        createPart({
          id: 'overflow-part',
          name: 'Overflow plane',
          mesh: { vertices: mesh.vertices, faces: [face] },
        }),
      ],
      textures: [
        {
          id: overflowId,
          ownerPartId: 'overflow-part',
          width: 256,
          height: 265,
          pixels: new Uint8Array(256 * 265 * 4),
        },
      ],
    })

    expect(paintSampleFromHit(document, hitFor(face.id, 0.25, 0.5))).toEqual({
      textureId: overflowId,
      slot: 64,
      faceId: face.id,
      x: 64,
      y: 132.5,
    })
  })
})

describe('findDocumentFace', () => {
  it('finds a face across parts and returns null when absent', () => {
    const { document, face } = mappedPlane()
    expect(findDocumentFace(document, face.id)?.id).toBe(face.id)
    expect(findDocumentFace(document, 'missing')).toBeNull()
  })
})
