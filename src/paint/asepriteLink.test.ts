import { describe, expect, it } from 'vitest'
import { createSampleDocument } from '../editor/document.fixtures'
import { createProject, type ProjectDocument } from '../editor/document'
import {
  applyAsepriteFrame,
  createAsepriteLinkTarget,
  textureReferencingParts,
  textureUvSignature,
} from './asepriteLink'

function fixture() {
  const document = createSampleDocument()
  const texture = document.textures[0]
  const target = createAsepriteLinkTarget(document, texture, 3)
  return { document, texture, target }
}

function frame(
  texture: { width: number; height: number },
  pixels: number[],
  seq = 1,
) {
  return {
    seq,
    width: texture.width,
    height: texture.height,
    pixels: Uint8Array.from(pixels),
  }
}

describe('Aseprite link target', () => {
  it('fingerprints every mapped face and UV corner', () => {
    const { document } = fixture()
    expect(textureUvSignature(document, 'texture-sign')).toContain(
      'part-wall/face-wall-front/0',
    )
    expect(textureReferencingParts(document, 'texture-sign')).toEqual([
      'part-wall',
    ])
  })

  it('refuses a stale project identity', () => {
    const { document, target } = fixture()
    const replaced: ProjectDocument = { ...document, id: 'project-new' }
    expect(
      applyAsepriteFrame(replaced, target, frame(document.textures[0], new Array(16).fill(1))),
    ).toMatchObject({ status: 'reject', code: 'project-replaced' })
  })

  it('refuses wrong dimensions, byte length and older sequences', () => {
    const { document, texture, target } = fixture()
    const pixels = new Array(16).fill(1)
    expect(
      applyAsepriteFrame(document, target, {
        seq: 1,
        width: 1,
        height: 2,
        pixels: Uint8Array.from(pixels),
      }),
    ).toMatchObject({ status: 'reject', code: 'wrong-dimensions' })
    expect(
      applyAsepriteFrame(document, target, {
        seq: 1,
        width: texture.width,
        height: texture.height,
        pixels: Uint8Array.from([1, 2, 3]),
      }),
    ).toMatchObject({ status: 'reject', code: 'wrong-byte-length' })
    expect(
      applyAsepriteFrame(
        document,
        target,
        frame(texture, pixels, 2),
        { lastAcceptedSeq: 2 },
      ),
    ).toMatchObject({ status: 'reject', code: 'stale-sequence' })
  })

  it('refuses a stale replacement generation', () => {
    const { document, texture, target } = fixture()
    expect(
      applyAsepriteFrame(
        document,
        target,
        frame(texture, new Array(16).fill(2)),
        { projectGeneration: target.projectGeneration + 1 },
      ),
    ).toMatchObject({ status: 'reject', code: 'project-replaced' })
  })

  it('refuses UV changes and protected parts without touching pixels', () => {
    const { document, texture, target } = fixture()
    const moved = {
      ...document,
      parts: document.parts.map((part) =>
        part.id !== 'part-wall'
          ? part
          : {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.textureId === 'texture-sign'
                    ? {
                        ...face,
                        uvs: face.uvs.map((uv) => ({ u: uv.u, v: uv.v + 0.5 })),
                      }
                    : face,
                ),
              },
            },
      ),
    }
    expect(
      applyAsepriteFrame(moved, target, frame(texture, new Array(16).fill(9))),
    ).toMatchObject({ status: 'reject', code: 'uv-changed' })

    expect(
      applyAsepriteFrame(
        document,
        target,
        frame(texture, new Array(16).fill(9)),
        { protectedPartIds: new Set(['part-wall']) },
      ),
    ).toMatchObject({ status: 'reject', code: 'protected-part' })
    expect(document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('replaces only the linked texture, preserving unrelated records', () => {
    const { document, texture, target } = fixture()
    const extra = {
      ...texture,
      id: 'texture-other',
      pixels: Uint8Array.from(new Array(16).fill(7)),
    }
    const withExtra: ProjectDocument = {
      ...document,
      textures: [texture, extra],
    }
    const result = applyAsepriteFrame(
      withExtra,
      target,
      frame(texture, new Array(16).fill(5)),
    )
    expect(result.status).toBe('apply')
    if (result.status !== 'apply') return
    expect(result.document.textures[1]).toBe(extra)
    expect(result.document.textures[0].pixels).toEqual(new Uint8Array(16).fill(5))
    expect(result.document.parts).toBe(withExtra.parts)
    expect(withExtra.textures[0].pixels).toEqual(texture.pixels)
  })

  it('keeps hidden colour of already transparent pixels but applies real erases', () => {
    const { document, target } = fixture()
    const transparent = createProject({
      id: document.id,
      name: document.name,
      groups: document.groups,
      parts: document.parts,
      textures: [
        {
          ...document.textures[0],
          pixels: Uint8Array.of(10, 20, 30, 0, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255),
        },
      ],
    })
    const secondTexture = transparent.textures[0]
    const secondTarget = createAsepriteLinkTarget(transparent, secondTexture, 3)
    const incoming = new Uint8Array(16)
    incoming.set([200, 210, 220, 0], 4) // erase opaque pixel 1
    const result = applyAsepriteFrame(transparent, secondTarget, {
      seq: 1,
      width: 2,
      height: 2,
      pixels: incoming,
    })
    expect(result.status).toBe('apply')
    if (result.status !== 'apply') return
    expect([...result.document.textures[0].pixels.slice(0, 4)]).toEqual([
      10, 20, 30, 0,
    ])
    expect([...result.document.textures[0].pixels.slice(4, 8)]).toEqual([
      200, 210, 220, 0,
    ])
    expect(target.textureId).toBe(secondTarget.textureId)
  })

  it('reports identical composites without creating an edit', () => {
    const { document, texture, target } = fixture()
    const result = applyAsepriteFrame(
      document,
      target,
      frame(texture, [...texture.pixels]),
    )
    expect(result).toMatchObject({ status: 'unchanged', reason: 'identical' })
    if (result.status !== 'unchanged') return
    expect(result.document).toBe(document)
  })
})
