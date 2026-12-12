import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type MaterialRecord,
  type PartRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { derivePartGeometry } from './meshGeometry'
import { createPartObject, partRenderKey } from './sceneObjects'

/**
 * M1 (lowpoly-modler-cyp.1) preview: unlit twins get a distinct derived
 * key + unlit info, render with MeshBasicMaterial, and change the
 * render fingerprint; lit grouping/keys unchanged.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function twinPart(): PartRecord {
  const base = createPrimitivePart({ id: 'twin', name: 'Twin', kind: 'box', baseColor: COLOR })
  const faces = base.mesh.faces.map((face, i) =>
    i < 3 ? { ...face, unlit: true as const } : face,
  )
  return { ...base, mesh: { vertices: base.mesh.vertices, faces } }
}

describe('unlit preview derivation', () => {
  it('splits lit/unlit twins into distinct infos; lit key unchanged', () => {
    const derived = derivePartGeometry(twinPart())
    expect(derived.materials).toHaveLength(2)
    const lit = derived.materials.find((m) => !m.unlit)!
    const unlit = derived.materials.find((m) => m.unlit)!
    expect(lit.key).toBe('solid:154,109,72,255')
    expect(unlit.key).toBe('solid:154,109,72,255:unlit')
    expect(unlit.baseColor).toEqual(lit.baseColor)
  })

  it('record unlit wins for bound faces (named twin)', () => {
    const base = createPrimitivePart({ id: 'bound', name: 'Bound', kind: 'box', baseColor: COLOR })
    const part: PartRecord = {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face) => ({ ...face, materialId: 'mat-glow' })),
      },
    }
    const materials: MaterialRecord[] = [
      { id: 'mat-glow', name: 'Glow', color: COLOR, unlit: true },
    ]
    const derived = derivePartGeometry(part, materials)
    expect(derived.materials).toHaveLength(1)
    expect(derived.materials[0].unlit).toBe(true)
    expect(derived.materials[0].key).toBe('solid:154,109,72,255:unlit')
  })

  it('createPartObject uses MeshBasicMaterial for unlit span, lit shader for twin', () => {
    const part = twinPart()
    const document = createProject({ id: 'p-unlit-preview', name: 'Unlit preview', parts: [part] })
    const built = createPartObject(part, { document })
    try {
      const materials = built.object.material as THREE.Material[]
      expect(materials).toHaveLength(2)
      const basic = materials.filter((m) => (m as THREE.MeshBasicMaterial).isMeshBasicMaterial)
      const lit = materials.filter((m) => !(m as THREE.MeshBasicMaterial).isMeshBasicMaterial)
      expect(basic).toHaveLength(1)
      expect(lit).toHaveLength(1)
      expect(basic[0].name).toContain(':unlit')
      // Same colour as the lit twin.
      const basicColor = (basic[0] as THREE.MeshBasicMaterial).color
      const litColor = (lit[0] as THREE.ShaderMaterial).uniforms.uColor.value as THREE.Color
      expect(basicColor.getHex()).toBe(litColor.getHex())
    } finally {
      built.dispose()
    }
  })

  it('partRenderKey differs when unlit toggles', () => {
    const litPart = createPrimitivePart({ id: 'rk', name: 'RK', kind: 'box', baseColor: COLOR })
    const unlitPart: PartRecord = {
      ...litPart,
      mesh: {
        vertices: litPart.mesh.vertices,
        faces: litPart.mesh.faces.map((face) => ({ ...face, unlit: true as const })),
      },
    }
    expect(partRenderKey(unlitPart)).not.toBe(partRenderKey(litPart))
    const recordLit: MaterialRecord[] = [{ id: 'm', name: 'M', color: COLOR }]
    const recordUnlit: MaterialRecord[] = [{ id: 'm', name: 'M', color: COLOR, unlit: true }]
    const bound: PartRecord = {
      ...litPart,
      mesh: {
        vertices: litPart.mesh.vertices,
        faces: litPart.mesh.faces.map((face) => ({ ...face, materialId: 'm' })),
      },
    }
    expect(partRenderKey(bound, recordUnlit)).not.toBe(partRenderKey(bound, recordLit))
  })
})
