import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type PartRecord,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { derivePartGeometry } from './meshGeometry'
import { createPartObject, partRenderKey } from './sceneObjects'

/**
 * M4 preview: explicit alpha modes resolve into derived infos with
 * discriminators; lit shader gets mode/cutoff uniforms + flags
 * (MASK discard, BLEND transparent/no-depth-write, OPAQUE forced);
 * unlit basic uses native alphaTest/transparent; unspecified legacy
 * flags unchanged. Effective alpha multiplies texel×factor once.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function textureRecord(): TextureRecord {
  return {
    id: 'texture-alpha',
    ownerPartId: 'alphapart',
    width: 1,
    height: 1,
    pixels: new Uint8Array([255, 255, 255, 128]),
    kind: 'imported',
    source: { name: 'a.png', uri: 'a.png', mimeType: 'image/png', width: 1, height: 1, wrap: 'clamp' },
  }
}

function texturedPart(faces: PartRecord['mesh']['faces']): PartRecord {
  const base = createPrimitivePart({ id: 'alphapart', name: 'AlphaPart', kind: 'box', baseColor: [255, 255, 255, 128] })
  return { ...base, mesh: { vertices: base.mesh.vertices, faces } }
}

function mappedFaces(base: PartRecord, patch: (index: number) => Record<string, unknown>): PartRecord['mesh']['faces'] {
  return base.mesh.faces.map((face, i) => ({
    ...face,
    textureId: 'texture-alpha',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
    ...patch(i),
  })) as PartRecord['mesh']['faces']
}

function buildPart(part: PartRecord) {
  const document = createProject({
    id: 'p-alpha-preview',
    name: 'Alpha preview',
    parts: [part],
    textures: [textureRecord()],
  })
  const textureFor = () => {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 128]), 1, 1)
    tex.needsUpdate = true
    return tex
  }
  return createPartObject(part, { document, textureFor })
}

describe('alpha preview (M4)', () => {
  it('derive splits MASK/BLEND/OPAQUE twins; unspecified key unchanged', () => {
    const base = createPrimitivePart({ id: 'alphapart', name: 'AlphaPart', kind: 'box', baseColor: COLOR })
    const part = texturedPart(
      mappedFaces(base, (i) =>
        i === 0
          ? { alphaMode: 'MASK', alphaCutoff: 0.25 }
          : i === 1
            ? { alphaMode: 'BLEND' }
            : {},
      ),
    )
    const derived = derivePartGeometry(part)
    const keys = derived.materials.map((m) => m.key)
    expect(keys).toContain('texture:texture-alpha:alphaMASK0.25')
    expect(keys).toContain('texture:texture-alpha:alphaBLEND')
    expect(keys).toContain('texture:texture-alpha')
    const mask = derived.materials.find((m) => m.alphaMode === 'MASK')!
    expect(mask.alphaCutoff).toBe(0.25)
  })

  it('MASK default cutoff resolves 0.5 in info', () => {
    const base = createPrimitivePart({ id: 'alphapart', name: 'AlphaPart', kind: 'box', baseColor: COLOR })
    const part = texturedPart(mappedFaces(base, () => ({ alphaMode: 'MASK' })))
    const derived = derivePartGeometry(part)
    expect(derived.materials[0].alphaCutoff).toBe(0.5)
  })

  it('lit MASK: opaque flags + cutoff uniform; BLEND: transparent no depth-write; OPAQUE forced', () => {
    const base = createPrimitivePart({ id: 'alphapart', name: 'AlphaPart', kind: 'box', baseColor: [255, 255, 255, 128] })
    const maskPart = texturedPart(mappedFaces(base, () => ({ alphaMode: 'MASK' })))
    const maskBuilt = buildPart(maskPart)
    try {
      const mat = (maskBuilt.object.material as THREE.ShaderMaterial[])[0]
      expect(mat.transparent).toBe(false)
      expect(mat.depthWrite).toBe(true)
      expect(mat.uniforms.uAlphaMode.value).toBe(2)
      expect(mat.uniforms.uAlphaCutoff.value).toBe(0.5)
    } finally {
      maskBuilt.dispose()
    }

    const blendPart = texturedPart(mappedFaces(base, () => ({ alphaMode: 'BLEND' })))
    const blendBuilt = buildPart(blendPart)
    try {
      const mat = (blendBuilt.object.material as THREE.ShaderMaterial[])[0]
      expect(mat.transparent).toBe(true)
      expect(mat.depthWrite).toBe(false)
      expect(mat.uniforms.uAlphaMode.value).toBe(3)
    } finally {
      blendBuilt.dispose()
    }

    const opaquePart = texturedPart(mappedFaces(base, () => ({ alphaMode: 'OPAQUE' })))
    const opaqueBuilt = buildPart(opaquePart)
    try {
      const mat = (opaqueBuilt.object.material as THREE.ShaderMaterial[])[0]
      expect(mat.transparent).toBe(false)
      expect(mat.uniforms.uAlphaMode.value).toBe(1)
    } finally {
      opaqueBuilt.dispose()
    }
  })

  it('unlit MASK basic uses alphaTest; unlit BLEND transparent', () => {
    const base = createPrimitivePart({ id: 'alphapart', name: 'AlphaPart', kind: 'box', baseColor: [255, 255, 255, 128] })
    const maskPart = texturedPart(
      mappedFaces(base, () => ({ unlit: true, alphaMode: 'MASK', alphaCutoff: 0.25 })),
    )
    const maskBuilt = buildPart(maskPart)
    try {
      const mat = (maskBuilt.object.material as THREE.MeshBasicMaterial[])[0]
      expect(mat.isMeshBasicMaterial).toBe(true)
      expect(mat.alphaTest).toBeCloseTo(0.25, 6)
      expect(mat.transparent).toBe(false)
    } finally {
      maskBuilt.dispose()
    }

    const blendPart = texturedPart(mappedFaces(base, () => ({ unlit: true, alphaMode: 'BLEND' })))
    const blendBuilt = buildPart(blendPart)
    try {
      const mat = (blendBuilt.object.material as THREE.MeshBasicMaterial[])[0]
      expect(mat.transparent).toBe(true)
      expect(mat.depthWrite).toBe(false)
    } finally {
      blendBuilt.dispose()
    }
  })

  it('partRenderKey differs on mode/cutoff change', () => {
    const base = createPrimitivePart({ id: 'rk3', name: 'RK3', kind: 'box', baseColor: COLOR })
    const plain = texturedPart(mappedFaces(base, () => ({})))
    const masked = texturedPart(mappedFaces(base, () => ({ alphaMode: 'MASK', alphaCutoff: 0.25 })))
    const maskedOther = texturedPart(mappedFaces(base, () => ({ alphaMode: 'MASK', alphaCutoff: 0.75 })))
    expect(partRenderKey(masked)).not.toBe(partRenderKey(plain))
    expect(partRenderKey(maskedOther)).not.toBe(partRenderKey(masked))
  })
})
