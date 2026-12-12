import { describe, expect, it } from 'vitest'
import { createPrimitivePart } from '../editor/primitives'
import {
  createProject,
  validateProjectDocument,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import {
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'

/**
 * M2 (lowpoly-modler-cyp.2) archive v9: emissive fields emit v9 only
 * when present non-black; v1-8 load absent; emissive in <9 rejects.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function emissiveDocument(): ProjectDocument {
  const base = createPrimitivePart({ id: 'p1', name: 'Lamp', kind: 'box', baseColor: COLOR })
  const part: PartRecord = {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face, i) =>
        i === 0
          ? { ...face, materialId: 'mat-glow' }
          : i === 1
            ? { ...face, emissive: [0.25, 0.5, 1] as [number, number, number] }
            : face,
      ),
    },
  }
  return createProject({
    id: 'pemissive',
    name: 'Emissive',
    parts: [part],
    materials: [{ id: 'mat-glow', name: 'Glow', color: COLOR, emissive: [0.1, 0.2, 0.3] }],
  })
}

describe('emissive archive v9', () => {
  it('round-trips record + face emissive exactly at v9', () => {
    const document = emissiveDocument()
    expect(serializeProjectManifest(document).formatVersion).toBe(9)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials).toEqual(document.materials)
    expect(reopened.parts[0].mesh.faces[0].emissive).toBeUndefined()
    expect(reopened.parts[0].mesh.faces[1].emissive).toEqual([0.25, 0.5, 1])
    expect(reopened.parts[0].mesh.faces[2].emissive).toBeUndefined()
  })

  it('black emissive is absent everywhere (no v9 bump, no keys)', () => {
    const document = createProject({
      id: 'pblack',
      name: 'Black',
      parts: [createPrimitivePart({ id: 'p2', name: 'P2', kind: 'box', baseColor: COLOR })],
      materials: [{ id: 'mat-black', name: 'Black', color: COLOR, emissive: [0, 0, 0] }],
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(9)
    expect(JSON.stringify(manifest)).not.toContain('"emissive"')
  })

  it('emissive-free document encodes ≤8 with no emissive keys', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'plit2',
        name: 'Lit',
        parts: [createPrimitivePart({ id: 'p3', name: 'P3', kind: 'box', baseColor: COLOR })],
      }),
    )
    expect(manifest.formatVersion).toBeLessThan(9)
    expect(JSON.stringify(manifest)).not.toContain('"emissive"')
  })

  it('rejects emissive fields in a formatVersion 8 manifest', () => {
    const manifest = serializeProjectManifest(emissiveDocument()) as unknown as Record<string, any>
    manifest.formatVersion = 8
    const issues = validateProjectManifest(manifest)
    expect(issues.some((i) => i.path.includes('emissive'))).toBe(true)

    const recordOnly = serializeProjectManifest(emissiveDocument()) as unknown as Record<string, any>
    recordOnly.formatVersion = 8
    for (const part of recordOnly.parts) {
      for (const face of part.mesh.faces) delete face.emissive
    }
    expect(validateProjectManifest(recordOnly).some((i) => i.path.includes('emissive'))).toBe(true)
  })

  it('document validator rejects non-finite / out-of-range emissive', () => {
    const bad = (emissive: unknown) =>
      validateProjectDocument(
        createProject({
          id: 'pbad',
          name: 'Bad',
          materials: [{ id: 'm', name: 'M', color: COLOR, emissive: emissive as never }],
        }),
      )
    expect(bad([Number.NaN, 0, 0]).length).toBeGreaterThan(0)
    expect(bad([0, Number.POSITIVE_INFINITY, 0]).length).toBeGreaterThan(0)
    expect(bad([1.5, 0, 0]).length).toBeGreaterThan(0)
    expect(bad([-0.1, 0, 0]).length).toBeGreaterThan(0)
    expect(bad([0, 0]).length).toBeGreaterThan(0)
    expect(bad([0.25, 0.5, 1])).toEqual([])
  })
})
