import { describe, expect, it } from 'vitest'
import { createPrimitivePart } from '../editor/primitives'
import {
  createGroup,
  createProject,
  type GroupRecord,
  type PartRecord,
} from '../editor/document'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'

/**
 * B3 archive v7: extras fields emit formatVersion 7 only when present;
 * v1-6 load with extras absent; extras in a <7 file reject; extras-free
 * documents keep encoding at older versions with no extras keys.
 */

function docWithExtras(): ReturnType<typeof createProject> {
  const part: PartRecord = {
    ...createPrimitivePart({ id: 'p1', name: 'P1', kind: 'box' }),
    extras: {
      steeringWheel: true,
      groundContacts: [[0, 0, 0], [2, 0, 0]],
      count: 0,
      enabled: false,
    },
  }
  const group: GroupRecord = {
    ...createGroup({ id: 'g1', name: 'G1' }),
    extras: { trailerPivot: { x: 1, y: 0, z: 0 } },
  }
  return createProject({
    id: 'pex',
    name: 'Extras',
    groups: [group],
    parts: [part],
    assetExtras: { placementGrid: { cell: 0.5, axes: ['x', 'z'] }, version: 3 },
  })
}

describe('project extras archive v7', () => {
  it('round-trips extras exactly through archive encode/decode', () => {
    const document = docWithExtras()
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.assetExtras).toEqual(document.assetExtras)
    expect(reopened.groups[0].extras).toEqual(document.groups[0].extras)
    expect(reopened.parts[0].extras).toEqual(document.parts[0].extras)
    expect(reopened.parts[0].position).toEqual(document.parts[0].position)
    expect(reopened.parts[0].rotation).toEqual(document.parts[0].rotation)
  })

  it('emits formatVersion 7 only when extras are present', () => {
    expect(serializeProjectManifest(docWithExtras()).formatVersion).toBe(7)
    const plain = createProject({
      id: 'pplain',
      name: 'Plain',
      parts: [createPrimitivePart({ id: 'pp', name: 'PP', kind: 'box' })],
    })
    const manifest = serializeProjectManifest(plain)
    expect(manifest.formatVersion).toBeLessThan(7)
    expect(manifest).not.toHaveProperty('assetExtras')
    expect(manifest.parts[0]).not.toHaveProperty('extras')
    expect(manifest.groups).toEqual([])
  })

  it('v1-6 style manifests without extras still load (extras absent)', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pold',
        name: 'Old',
        parts: [createPrimitivePart({ id: 'po', name: 'PO', kind: 'box' })],
      }),
    )
    const parsed = parseProjectManifest(manifest, () => new Uint8Array(0))
    expect(parsed.assetExtras).toBeUndefined()
    expect(parsed.parts[0].extras).toBeUndefined()
  })

  it('rejects extras fields in a formatVersion 6 manifest', () => {
    const manifest = serializeProjectManifest(docWithExtras()) as unknown as Record<string, any>
    manifest.formatVersion = 6
    const issues = validateProjectManifest(manifest)
    expect(issues.some((i) => i.message.includes('7') && i.path.includes('extras') || i.path.includes('assetExtras'))).toBe(true)

    const nodeOnly = serializeProjectManifest(docWithExtras()) as unknown as Record<string, any>
    delete nodeOnly.assetExtras
    nodeOnly.formatVersion = 6
    const nodeIssues = validateProjectManifest(nodeOnly)
    expect(nodeIssues.some((i) => i.path.includes('extras'))).toBe(true)
  })

  it('v7 manifest with invalid extras rejects at load', () => {
    const manifest = serializeProjectManifest(docWithExtras()) as unknown as Record<string, any>
    manifest.parts[0].extras = { bad: Number.NaN }
    // JSON round-trip turns NaN into null; use direct value instead.
    manifest.parts[0].extras = { bad: [Number.POSITIVE_INFINITY] }
    expect(validateProjectManifest(manifest).some((i) => i.path.includes('extras'))).toBe(true)
  })
})
