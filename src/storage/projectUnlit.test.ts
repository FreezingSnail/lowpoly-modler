import { describe, expect, it } from 'vitest'
import { createPrimitivePart } from '../editor/primitives'
import {
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'

/**
 * M1 archive v8: unlit emits formatVersion 8 only when present;
 * v1-7 load lit defaults; unlit fields in <8 reject; unlit-free docs
 * encode ≤7 with no unlit keys.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function unlitDocument(): ProjectDocument {
  const base = createPrimitivePart({ id: 'p1', name: 'Panel', kind: 'box', baseColor: COLOR })
  const part: PartRecord = {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face, i) =>
        i === 0
          ? { ...face, materialId: 'mat-glow' }
          : i === 1
            ? { ...face, unlit: true as const }
            : face,
      ),
    },
  }
  return createProject({
    id: 'punlit',
    name: 'Unlit',
    parts: [part],
    materials: [{ id: 'mat-glow', name: 'Glow', color: COLOR, unlit: true }],
  })
}

describe('unlit archive v8', () => {
  it('round-trips record + face unlit flags exactly at v8', () => {
    const document = unlitDocument()
    expect(serializeProjectManifest(document).formatVersion).toBe(8)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials).toEqual(document.materials)
    const faces = reopened.parts[0].mesh.faces
    expect(faces[0].materialId).toBe('mat-glow')
    expect(faces[0].unlit).toBeUndefined()
    expect(faces[1].unlit).toBe(true)
    expect(faces[2].unlit).toBeUndefined()
  })

  it('unlit-free document encodes ≤7 with no unlit keys anywhere', () => {
    const document = createProject({
      id: 'plit',
      name: 'Lit',
      parts: [createPrimitivePart({ id: 'p2', name: 'P2', kind: 'box', baseColor: COLOR })],
      materials: [{ id: 'mat-lit', name: 'Lit', color: COLOR }],
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(8)
    expect(JSON.stringify(manifest)).not.toContain('"unlit"')
  })

  it('v7-style manifest loads with lit defaults', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pold',
        name: 'Old',
        parts: [createPrimitivePart({ id: 'po', name: 'PO', kind: 'box', baseColor: COLOR })],
      }),
    )
    const parsed = parseProjectManifest(manifest, () => new Uint8Array(0))
    expect(parsed.materials).toEqual([])
    expect(parsed.parts[0].mesh.faces.every((f) => f.unlit === undefined)).toBe(true)
  })

  it('rejects unlit fields in a formatVersion 7 manifest', () => {
    const manifest = serializeProjectManifest(unlitDocument()) as unknown as Record<string, any>
    manifest.formatVersion = 7
    const issues = validateProjectManifest(manifest)
    expect(issues.some((i) => i.path.includes('unlit'))).toBe(true)

    const recordOnly = serializeProjectManifest(unlitDocument()) as unknown as Record<string, any>
    recordOnly.formatVersion = 7
    for (const part of recordOnly.parts) {
      for (const face of part.mesh.faces) delete face.unlit
    }
    const recordIssues = validateProjectManifest(recordOnly)
    expect(recordIssues.some((i) => i.path.includes('unlit'))).toBe(true)
  })
})
