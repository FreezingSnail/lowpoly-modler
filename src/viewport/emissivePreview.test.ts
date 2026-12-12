import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type PartRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { derivePartGeometry } from './meshGeometry'
import { createPartObject, partRenderKey } from './sceneObjects'

/**
 * M2 preview: emissive infos get a distinct derived key + lit shader
 * emissive uniform applied after shading; unlit spans ignore emissive;
 * render fingerprint includes emissive.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function emissivePart(): PartRecord {
  const base = createPrimitivePart({ id: 'lamp', name: 'Lamp', kind: 'box', baseColor: COLOR })
  const faces = base.mesh.faces.map((face, i) => {
    if (i === 0) return { ...face, emissive: [0.25, 0.5, 1] as [number, number, number] }
    if (i === 1) return { ...face, unlit: true as const, emissive: [0.25, 0.5, 1] as [number, number, number] }
    return face
  })
  return { ...base, mesh: { vertices: base.mesh.vertices, faces } }
}

describe('emissive preview (M2)', () => {
  it('derivePartGeometry splits emissive infos; lit plain keys unchanged', () => {
    const derived = derivePartGeometry(emissivePart())
    const plain = derived.materials.find((m) => m.emissive === null && !m.unlit)!
    const emissive = derived.materials.find((m) => m.emissive !== null && !m.unlit)!
    const unlitEmissive = derived.materials.find((m) => m.unlit)!
    expect(plain.key).toBe('solid:154,109,72,255')
    expect(emissive.key).toBe('solid:154,109,72,255:emissive')
    expect(emissive.emissive).toEqual([0.25, 0.5, 1])
    expect(unlitEmissive.key).toContain(':unlit')
    expect(unlitEmissive.emissive).toEqual([0.25, 0.5, 1])
  })

  it('lit material carries emissive uniform; unlit span is basic and ignores it', () => {
    const part = emissivePart()
    const document = createProject({ id: 'p-emissive-preview', name: 'Emissive preview', parts: [part] })
    const built = createPartObject(part, { document })
    try {
      const materials = built.object.material as THREE.Material[]
      const lit = materials.filter((m) => !(m as THREE.MeshBasicMaterial).isMeshBasicMaterial)
      const basic = materials.filter((m) => (m as THREE.MeshBasicMaterial).isMeshBasicMaterial)
      expect(basic).toHaveLength(1)
      const litWithEmissive = lit.filter((m) => {
        const uniform = (m as THREE.ShaderMaterial).uniforms?.uEmissive
        if (uniform === undefined) return false
        const v = uniform.value as THREE.Color
        return v.r === 0.25 && v.g === 0.5 && v.b === 1
      })
      expect(litWithEmissive).toHaveLength(1)
      const plainLit = lit.filter((m) => {
        const uniform = (m as THREE.ShaderMaterial).uniforms?.uEmissive
        if (uniform === undefined) return true
        const v = uniform.value as THREE.Color
        return v.r === 0 && v.g === 0 && v.b === 0
      })
      expect(plainLit.length).toBeGreaterThanOrEqual(1)
    } finally {
      built.dispose()
    }
  })

  it('partRenderKey differs when emissive changes (face or record)', () => {
    const plain = createPrimitivePart({ id: 'rk2', name: 'RK2', kind: 'box', baseColor: COLOR })
    const glowing: PartRecord = {
      ...plain,
      mesh: {
        vertices: plain.mesh.vertices,
        faces: plain.mesh.faces.map((face) => ({ ...face, emissive: [0.5, 0, 0] as [number, number, number] })),
      },
    }
    expect(partRenderKey(glowing)).not.toBe(partRenderKey(plain))

    const bound: PartRecord = {
      ...plain,
      mesh: {
        vertices: plain.mesh.vertices,
        faces: plain.mesh.faces.map((face) => ({ ...face, materialId: 'm' })),
      },
    }
    const lit = [{ id: 'm', name: 'M', color: COLOR }]
    const emissive = [{ id: 'm', name: 'M', color: COLOR, emissive: [0, 0.5, 0] as [number, number, number] }]
    expect(partRenderKey(bound, emissive)).not.toBe(partRenderKey(bound, lit))
  })
})
