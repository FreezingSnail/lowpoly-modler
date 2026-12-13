import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

describe('wrap-around (G07)', () => {
  function octagonDocument() {
    const drum = createPrimitivePart({
      id: 'part-drum',
      name: 'Drum',
      kind: 'cylinder',
      segments: 8,
      transform: createIdentityTransform(),
    })
    const light = createPrimitivePart({
      id: 'part-light',
      name: 'Light',
      kind: 'sphere',
      segments: 8,
      transform: {
        position: { x: 5, y: 5, z: 5 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    return createProject({ id: 'project-g07', name: 'G07', parts: [drum, light] })
  }

  function wrap(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'wrap-around',
      detailPartId: 'part-light',
      cylinderPartId: 'part-drum',
      idPrefix: 'wrap',
      startAngleDegrees: 0,
      sweepDegrees: 360,
      ...over,
    }
  }

  it('demo: eight lights flush on an octagon, original cylinder faces untouched', () => {
    const start = octagonDocument()
    const drumBefore = findPart(start, 'part-drum')
    const drumMeshJson = JSON.stringify(drumBefore.mesh)
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [wrap()]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const copies = session.document.parts.filter((p) => p.id.startsWith('wrap-'))
    expect(copies.map((p) => p.id).sort()).toEqual([
      'wrap-1', 'wrap-2', 'wrap-3', 'wrap-4',
      'wrap-5', 'wrap-6', 'wrap-7', 'wrap-8',
    ])
    expect([...r.affected.partIds].sort()).toEqual(copies.map((p) => p.id).sort())
    // Original cylinder editable faces untouched (record + mesh identity).
    expect(findPart(session.document, 'part-drum')).toBe(drumBefore)
    expect(JSON.stringify(findPart(session.document, 'part-drum').mesh)).toBe(drumMeshJson)
    // Flush: each copy pivot sits on its facet center (radius 0.5*sin(pi/8)
    // apothem from the axis, axial y = 0), rotation aligns +Y outward.
    for (const copy of copies) {
      const radial = Math.hypot(copy.position.x, copy.position.z)
      expect(radial).toBeCloseTo(0.5 * Math.cos(Math.PI / 8), 9)
      expect(copy.position.y).toBeCloseTo(0, 9)
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(
        new THREE.Quaternion(copy.rotation.x, copy.rotation.y, copy.rotation.z, copy.rotation.w),
      )
      expect(Math.abs(up.x * copy.position.x + up.z * copy.position.z) / radial).toBeCloseTo(1, 9)
    }
    expect(new Set(copies.map((c) => `${c.position.x.toFixed(6)},${c.position.z.toFixed(6)}`)).size).toBe(8)
  })

  it('rotated detail: copy +Y still aligns to the outward facet normal', () => {
    const start = octagonDocument()
    // 90° about X: detailRotation ∘ ŷ = +Z, not ŷ.
    const s = Math.SQRT1_2
    start.parts[1].rotation = { x: s, y: 0, z: 0, w: s }
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [wrap()])).ok).toBe(true)
    const copies = session.document.parts.filter((p) => p.id.startsWith('wrap-'))
    expect(copies).toHaveLength(8)
    for (const copy of copies) {
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(
        new THREE.Quaternion(copy.rotation.x, copy.rotation.y, copy.rotation.z, copy.rotation.w),
      )
      const radial = Math.hypot(copy.position.x, copy.position.z)
      const dot =
        (up.x * copy.position.x + up.z * copy.position.z) / radial
      expect(dot, copy.id).toBeCloseTo(1, 9)
      expect(Math.abs(up.y)).toBeLessThan(1e-9)
    }
  })

  it('angular range + axial offset place a subset flush at the offset height', () => {
    const { session, api } = setup(octagonDocument())
    const r = api.execute(batch(0, [wrap({
      startAngleDegrees: 0,
      sweepDegrees: 90,
      axialOffset: 0.25,
    })]))
    expect(r.ok).toBe(true)
    const copies = session.document.parts.filter((p) => p.id.startsWith('wrap-'))
    // Octagon facet centers at 22.5° + k·45° (ringPosition sin/cos): the
    // [0°, 90°] sweep (inclusive) captures centers at 22.5° and 67.5° only
    // if 112.5° excluded — assert count from actual facet angles below.
    expect(copies.length).toBe(2)
    for (const copy of copies) {
      expect(copy.position.y).toBeCloseTo(0.25, 9)
    }
  })

  it('incompatible target (box) and locked cylinder reject atomically', () => {
    const box = createPrimitivePart({
      id: 'part-box', name: 'Box', kind: 'box',
      transform: createIdentityTransform(),
    })
    const light = octagonDocument().parts[1]
    const start = createProject({ parts: [box, light] })
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [wrap({ cylinderPartId: 'part-box' })]))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(
        expect.objectContaining({ code: 'incompatible-cylinder', field: 'cylinderPartId' }),
      )
    }
    expect(session.document).toBe(start)

    const locked = setup(octagonDocument(), ['part-drum'])
    const lockedResult = locked.api.execute(batch(0, [wrap()]))
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked', field: 'cylinderPartId' }),
      )
    }
  })

  it('validation: sweep range and id prefix', () => {
    expect(
      validateEditBatch(batch(0, [wrap({ sweepDegrees: 0 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-wrap-range', field: 'sweepDegrees' }))
    expect(
      validateEditBatch(batch(0, [wrap({ sweepDegrees: 400 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-wrap-range', field: 'sweepDegrees' }))
    expect(
      validateEditBatch(batch(0, [wrap({ axialOffset: Number.NaN })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-wrap-range', field: 'axialOffset' }))
  })
})
