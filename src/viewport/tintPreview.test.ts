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
 * M3 preview: textured infos carry resolved mapTint + discriminator;
 * lit shader gets uMapTint uniform (linear, once); unlit basic colour
 * = tint components; solid faces ignore tint; renderKey includes tint.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function textureRecord(): TextureRecord {
  return {
    id: 'texture-tint',
    ownerPartId: 'tinted',
    width: 1,
    height: 1,
    pixels: new Uint8Array([255, 255, 255, 255]),
    kind: 'imported',
    source: { name: 't.png', uri: 't.png', mimeType: 'image/png', width: 1, height: 1, wrap: 'clamp' },
  }
}

function texturedPart(overrides: Partial<PartRecord> = {}): PartRecord {
  const base = createPrimitivePart({ id: 'tinted', name: 'Tinted', kind: 'box', baseColor: COLOR })
  const faces = base.mesh.faces.map((face, i) => ({
    ...face,
    textureId: 'texture-tint',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
    ...(i === 0 ? { mapTint: [0.5, 0.25, 0.125] as [number, number, number] } : {}),
    ...(i === 1 ? { unlit: true as const, mapTint: [0.5, 0.25, 0.125] as [number, number, number] } : {}),
  }))
  return { ...base, mesh: { vertices: base.mesh.vertices, faces }, ...overrides }
}

describe('mapTint preview (M3)', () => {
  it('derive splits tinted textured infos; plain textured key unchanged', () => {
    const derived = derivePartGeometry(texturedPart())
    const plain = derived.materials.find((m) => m.mapTint === null && !m.unlit)!
    const tinted = derived.materials.find((m) => m.mapTint !== null && !m.unlit)!
    expect(plain.key).toBe('texture:texture-tint')
    expect(tinted.key).toBe('texture:texture-tint:tint0.5,0.25,0.125')
    expect(tinted.mapTint).toEqual([0.5, 0.25, 0.125])
  })

  it('lit shader carries uMapTint linear uniform; unlit basic colour is tint', () => {
    const part = texturedPart()
    const document = createProject({
      id: 'p-tint-preview',
      name: 'Tint preview',
      parts: [part],
      textures: [textureRecord()],
    })
    const textureFor = () => {
      const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
      tex.needsUpdate = true
      return tex
    }
    const built = createPartObject(part, { document, textureFor })
    try {
      const materials = built.object.material as THREE.Material[]
      const lit = materials.find((m) => (m as THREE.ShaderMaterial).uniforms?.uMapTint !== undefined)!
      const tintValue = (lit as THREE.ShaderMaterial).uniforms.uMapTint.value as THREE.Color
      expect([tintValue.r, tintValue.g, tintValue.b]).toEqual([0.5, 0.25, 0.125])
      const basic = materials.find((m) => (m as THREE.MeshBasicMaterial).isMeshBasicMaterial)!
      const basicColor = (basic as THREE.MeshBasicMaterial).color
      expect([basicColor.r, basicColor.g, basicColor.b]).toEqual([0.5, 0.25, 0.125])
    } finally {
      built.dispose()
    }
  })

  it('partRenderKey differs on tint change', () => {
    const withTint = texturedPart()
    const plainBase = createPrimitivePart({ id: 'tinted', name: 'Tinted', kind: 'box', baseColor: COLOR })
    const plain: PartRecord = {
      ...plainBase,
      mesh: {
        vertices: plainBase.mesh.vertices,
        faces: plainBase.mesh.faces.map((face) => ({
          ...face,
          textureId: 'texture-tint',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        })),
      },
    }
    expect(partRenderKey(withTint)).not.toBe(partRenderKey(plain))
  })

  it('solid faces ignore record tint in derivation', () => {
    const base = createPrimitivePart({ id: 'solidt', name: 'SolidT', kind: 'box', baseColor: COLOR })
    const part: PartRecord = {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face) => ({ ...face, materialId: 'mat-tint' })),
      },
    }
    const derived = derivePartGeometry(part, [
      { id: 'mat-tint', name: 'Tinted', color: COLOR, mapTint: [0.5, 0.25, 0.125] },
    ])
    expect(derived.materials).toHaveLength(1)
    expect(derived.materials[0].mapTint).toBeNull()
    expect(derived.materials[0].key).toBe('solid:154,109,72,255')
  })
})
