import { describe, expect, it } from 'vitest'
import { createPrimitivePart } from '../editor/primitives'
import {
  createProject,
  validateProjectDocument,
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
 * M4 archive v11: alpha fields emit v11 only when present; v1-10 load
 * unspecified; alpha fields in <11 reject; alpha-free docs encode ≤10.
 */

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function alphaDocument(): ProjectDocument {
  const base = createPrimitivePart({ id: 'p1', name: 'Sign', kind: 'box', baseColor: COLOR })
  const part: PartRecord = {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face, i) =>
        i === 0
          ? { ...face, materialId: 'mat-mask' }
          : i === 1
            ? { ...face, alphaMode: 'BLEND' as const }
            : face,
      ),
    },
  }
  return createProject({
    id: 'palpha',
    name: 'Alpha',
    parts: [part],
    materials: [{ id: 'mat-mask', name: 'Mask', color: COLOR, alphaMode: 'MASK', alphaCutoff: 0.25 }],
  })
}

describe('alpha archive v11', () => {
  it('round-trips record + face alpha exactly at v11', () => {
    const document = alphaDocument()
    expect(serializeProjectManifest(document).formatVersion).toBe(11)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials).toEqual(document.materials)
    const faces = reopened.parts[0].mesh.faces
    expect(faces[0].alphaMode).toBeUndefined()
    expect(faces[1].alphaMode).toBe('BLEND')
    expect(faces[2].alphaMode).toBeUndefined()
  })

  it('alpha-free document encodes ≤10 with no alpha keys', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pnoalpha',
        name: 'NoAlpha',
        parts: [createPrimitivePart({ id: 'p2', name: 'P2', kind: 'box', baseColor: COLOR })],
      }),
    )
    expect(manifest.formatVersion).toBeLessThan(11)
    expect(JSON.stringify(manifest)).not.toContain('"alphaMode"')
    expect(JSON.stringify(manifest)).not.toContain('"alphaCutoff"')
  })

  it('rejects alpha fields in a formatVersion 10 manifest', () => {
    const manifest = serializeProjectManifest(alphaDocument()) as unknown as Record<string, any>
    manifest.formatVersion = 10
    expect(validateProjectManifest(manifest).some((i) => i.path.includes('alpha'))).toBe(true)

    const recordOnly = serializeProjectManifest(alphaDocument()) as unknown as Record<string, any>
    recordOnly.formatVersion = 10
    for (const part of recordOnly.parts) {
      for (const face of part.mesh.faces) {
        delete face.alphaMode
        delete face.alphaCutoff
      }
    }
    expect(validateProjectManifest(recordOnly).some((i) => i.path.includes('alpha'))).toBe(true)
  })

  it('v10-style manifest loads with unspecified defaults', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pv10',
        name: 'V10',
        parts: [createPrimitivePart({ id: 'pv', name: 'PV', kind: 'box', baseColor: COLOR })],
      }),
    )
    const parsed = parseProjectManifest(manifest, () => new Uint8Array(0))
    expect(parsed.parts[0].mesh.faces.every((f) => f.alphaMode === undefined)).toBe(true)
  })

  it('document validator rejects bad alphaMode/alphaCutoff values', () => {
    const bad = (fields: Record<string, unknown>) =>
      validateProjectDocument(
        createProject({
          id: 'pbadalpha',
          name: 'Bad',
          materials: [{ id: 'm', name: 'M', color: COLOR, ...fields } as never],
        }),
      )
    expect(bad({ alphaMode: 'WEIRD' }).length).toBeGreaterThan(0)
    expect(bad({ alphaMode: 'MASK', alphaCutoff: -1 }).length).toBeGreaterThan(0)
    expect(bad({ alphaMode: 'MASK', alphaCutoff: Number.NaN }).length).toBeGreaterThan(0)
    expect(bad({ alphaMode: 'MASK', alphaCutoff: Number.POSITIVE_INFINITY }).length).toBeGreaterThan(0)
    expect(bad({ alphaMode: 'MASK', alphaCutoff: 0.25 })).toEqual([])
  })
})
