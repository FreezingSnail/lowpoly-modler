/**
 * Deterministic native geometry-stage evidence for lowpoly-modler-ej2.7.
 *
 * Runs the checked-in kiosk geometry fixtures on disposable native editor
 * projects (no live model run): a shaped enclosure transition and exposed
 * detail built from more than stacked primitives, protected-window checks from
 * the approved front and three-quarter views before and after, and honest
 * weld-preview surfacing for an unavailable worker and threatened relief/UV
 * loss without stripping relief or committing unsafe edits.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type TextureNormalMap,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { unionWeldOperands } from '../editor/weldKernel'
import type { WeldPartsCandidateInput } from '../editor/weldPartsAction'
import blockoutBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-blockout-batch.json'
import geometryBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-geometry-batch.json'
import { InspectionError, type SpatialInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

type FixtureBatch = {
  dslVersion: number
  baseRevision: number
  label?: string
  commands: Array<Record<string, unknown>>
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

class FrameRenderer {
  outputColorSpace = ''
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {}
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = 40
      out[offset + 1] = 80
      out[offset + 2] = 120
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function batchAt(fixture: FixtureBatch, baseRevision: number) {
  const batch = clone(fixture) as FixtureBatch
  batch.baseRevision = baseRevision
  batch.commands = batch.commands.map((command) => {
    const copy = clone(command) as Record<string, unknown>
    delete copy.baseRevision
    return copy
  })
  return batch
}

function spatial(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
  return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
}

let manifold: ManifoldToplevel

beforeAll(async () => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
  manifold = await Module()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('geometry specialist kiosk form development', () => {
  it('builds a shaped enclosure transition and exposed detail while protecting the approved window views', async () => {
    const session = new EditorSession(
      createProject({
        id: 'project-specialist-geometry-kiosk',
        name: 'Geometry kiosk fixture',
      }),
    )
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })

    const blockout = api.execute(batchAt(blockoutBatch as FixtureBatch, 0))
    expect(blockout.ok, JSON.stringify(blockout)).toBe(true)
    if (!blockout.ok) throw new Error('blockout fixture must apply')
    expect(session.revision).toBe(1)
    expect(validateProjectDocument(session.document)).toEqual([])

    const windowBefore = spatial(api, 'part-window')
    expect(windowBefore.bounds).not.toBeNull()
    const windowBounds = clone(windowBefore.bounds!.world)
    expect(windowBounds.min.z).toBeGreaterThan(0.39)
    expect(windowBounds.min.x).toBeLessThan(0)
    expect(windowBounds.max.x).toBeGreaterThan(0)

    const beforeFront = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeFront.ok, JSON.stringify(beforeFront)).toBe(true)
    if (!beforeFront.ok) throw new Error(beforeFront.message)
    const beforeThreeQuarter = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeThreeQuarter.ok, JSON.stringify(beforeThreeQuarter)).toBe(true)
    if (!beforeThreeQuarter.ok) throw new Error(beforeThreeQuarter.message)
    expect(beforeFront.visiblePixels!.visibility['part-window'].visiblePixels).toBeGreaterThan(0)
    expect(
      beforeThreeQuarter.visiblePixels!.visibility['part-window'].visiblePixels,
    ).toBeGreaterThan(0)

    const geometry = api.execute(batchAt(geometryBatch as FixtureBatch, 1))
    expect(geometry.ok, JSON.stringify(geometry)).toBe(true)
    if (!geometry.ok) throw new Error('geometry fixture must apply')
    expect(session.revision).toBe(2)
    expect(validateProjectDocument(session.document)).toEqual([])

    const document = session.document
    // Shaped transition: the tapered shoulder narrows toward its top (not a
    // stacked primitive), and the beveled cap has added topology.
    const shoulder = document.parts.find((part) => part.id === 'crown-shoulder')!
    expect(shoulder.parentGroupId).toBe('group-crown')
    const shoulderTop = shoulder.mesh.vertices.filter(
      (vertex) => vertex.position.y > 0,
    )
    const shoulderBottom = shoulder.mesh.vertices.filter(
      (vertex) => vertex.position.y < 0,
    )
    expect(shoulderTop.length).toBeGreaterThan(0)
    expect(shoulderBottom.length).toBeGreaterThan(0)
    const spanX = (vertices: typeof shoulderTop) =>
      Math.max(...vertices.map((vertex) => vertex.position.x)) -
      Math.min(...vertices.map((vertex) => vertex.position.x))
    expect(spanX(shoulderTop)).toBeLessThan(spanX(shoulderBottom) * 0.8)

    const cap = document.parts.find((part) => part.id === 'crown-cap')!
    expect(cap.mesh.faces.length).toBeGreaterThan(6)
    expect(cap.mesh.vertices.length).toBeGreaterThan(8)

    // Exposed detail: resolved sweep trim and seeded procedural access-cover
    // assembly, both attached under the kiosk/crown hierarchy.
    const trim = document.parts.find((part) => part.id === 'canopy-trim')!
    expect(trim.parentGroupId).toBe('group-crown')
    expect(trim.mesh.faces.length).toBeGreaterThan(8)
    expect(document.groups.some((group) => group.id === 'group-crown')).toBe(true)
    expect(document.groups.some((group) => group.id === 'group-access-detail')).toBe(true)
    const accessParts = document.parts.filter(
      (part) => part.parentGroupId === 'group-access-detail',
    )
    expect(accessParts.length).toBeGreaterThan(0)

    // Protected window is unchanged and still visible from both approved
    // views after the geometry form development.
    const windowAfter = spatial(api, 'part-window')
    expect(windowAfter.bounds!.world).toEqual(windowBounds)
    const afterFront = await api.renderScene({
      baseRevision: 2,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterFront.ok, JSON.stringify(afterFront)).toBe(true)
    if (!afterFront.ok) throw new Error(afterFront.message)
    const afterThreeQuarter = await api.renderScene({
      baseRevision: 2,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterThreeQuarter.ok, JSON.stringify(afterThreeQuarter)).toBe(true)
    if (!afterThreeQuarter.ok) throw new Error(afterThreeQuarter.message)
    expect(afterFront.visiblePixels!.visibility['part-window'].visiblePixels).toBeGreaterThan(0)
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visiblePixels,
    ).toBeGreaterThan(0)
    expect(afterFront.visiblePixels!.visibility['part-window'].visibilityRatio).toBeCloseTo(
      beforeFront.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio,
    ).toBeCloseTo(
      beforeThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )

    // The geometry batch remains one undo step.
    expect(session.undo()).toBe(true)
    expect(session.document.parts.some((part) => part.id === 'crown-shoulder')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'part-window')).toBe(true)
  })
})

function normalMappedKioskDocument(): ProjectDocument {
  const normalMap: TextureNormalMap = {
    kind: 'png',
    enabled: true,
    strength: 1,
    sourceBytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    width: 2,
    height: 2,
  }
  const meshA = createBoxMesh({ idPrefix: 'part-a' })
  meshA.faces[2] = {
    ...meshA.faces[2],
    textureId: 'tex-relief',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
  const partA = createPart({
    id: 'part-a',
    name: 'Mapped trim',
    mesh: meshA,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  const partB = createPart({
    id: 'part-b',
    name: 'Sibling trim',
    mesh: createBoxMesh({ idPrefix: 'part-b' }),
    transform: {
      position: { x: 1, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  return createProject({
    id: 'project-specialist-geometry-weld-guard',
    name: 'Geometry weld guard fixture',
    parts: [partA, partB],
    textures: [
      {
        id: 'tex-relief',
        ownerPartId: 'part-a',
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          255, 128, 255, 255,
          128, 128, 255, 255,
          255, 128, 255, 255,
          128, 128, 255, 255,
        ),
        normalMap,
      },
    ],
  })
}

function syncRunUnion(): NonNullable<WeldPartsCandidateInput['runUnion']> {
  return (operands, options) => ({
    promise: Promise.resolve(
      unionWeldOperands(manifold, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {},
  })
}

describe('geometry specialist topology-edit impact guards', () => {
  const query = {
    kind: 'weld-preview' as const,
    baseRevision: 0,
    command: {
      type: 'weld-parts' as const,
      partIds: ['part-a', 'part-b'],
      destinationId: 'part-a',
    },
  }
  const batch = {
    dslVersion: 1 as const,
    baseRevision: 0,
    commands: [query.command],
  }

  it('reports unsupported weld preview honestly on the synchronous path without mutating state', () => {
    const document = normalMappedKioskDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    expect(() => api.inspectDetails(query)).toThrow(InspectionError)
    try {
      api.inspectDetails(query)
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionError)
      expect((error as InspectionError).code).toBe('worker-unavailable')
    }
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('blocks a weld that threatens UV/relief loss and never silently strips relief or commits', async () => {
    const document = normalMappedKioskDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      weld: { runUnion: syncRunUnion() },
    })

    const preview = await api.inspectDetailsAsync!(query)
    expect(preview).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: [
        expect.objectContaining({
          code: 'paint-allocation-failed',
          path: 'command.destinationId',
        }),
      ],
    })
    expect(preview).not.toHaveProperty('impact')
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // The explicit apply is rejected by full validation; relief and UVs stay
    // untouched and no revision is committed.
    const applied = await api.executeAsync(batch)
    expect(applied).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [expect.objectContaining({ code: 'paint-allocation-failed' })],
    })
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    const texture = session.document.textures.find((candidate) => candidate.id === 'tex-relief')!
    expect(texture.normalMap).toEqual(document.textures[0]!.normalMap)
    const mappedFace = session.document.parts
      .find((part) => part.id === 'part-a')!
      .mesh.faces.find((face) => face.textureId === 'tex-relief')!
    expect(mappedFace.uvs).toHaveLength(4)
  })
})
