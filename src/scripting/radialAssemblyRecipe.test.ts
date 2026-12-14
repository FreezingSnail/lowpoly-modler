import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimationClip } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { sampleClipPose, resolveClipTracks } from '../editor/animationPose'
import { createNodeWorldMatrix, createParentWorldMatrix } from '../scene/sceneMath'
import { planRadialAssemblyUpdate } from '../editor/procedural/radialAssemblyRecipe'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { serializeProjectManifest } from '../storage/projectManifest'
import { createLiveEditorApi } from './liveEditorApi'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy.buffer as ArrayBuffer], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

beforeAll(() => {
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('document', {
    createElement: () => new TestCanvas(),
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

function axisQuat(axis: 'x' | 'y' | 'z', degrees: number): Quaternion {
  const vector =
    axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const q = new THREE.Quaternion().setFromAxisAngle(vector, (degrees * Math.PI) / 180)
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function boxPart(
  id: string,
  parentGroupId: string,
  position: Vec3 = { x: 0, y: 0, z: 0 },
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: {
      position,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function group(
  id: string,
  name: string,
  parentGroupId: string | null,
  position: Vec3 = { x: 0, y: 0, z: 0 },
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: {
      position,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

/** Frame group -> district group at radius 10 with hull, sign and spoke. */
function colonyDoc(withSpinClip = false): ProjectDocument {
  const frame = group('frame', 'Frame', null)
  const district = group('district', 'District', 'frame', { x: 10, y: 0, z: 0 })
  const clips: AnimationClip[] = withSpinClip
    ? [
        {
          id: 'spin',
          name: 'Spin',
          endFrame: 48,
          loop: true,
          tracks: [
            {
              nodeId: 'frame',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
                {
                  frame: 48,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: axisQuat('y', 90),
                },
              ],
            },
          ],
        },
      ]
    : []
  return createProject({
    id: 'colony',
    name: 'Colony',
    groups: [frame, district],
    parts: [
      boxPart('district-hull', 'district'),
      boxPart('district-sign', 'district', { x: 0, y: 2, z: 0 }),
      boxPart('district-spoke', 'district'),
    ],
    clips,
  })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function batch(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function createAssembly(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'radial-group-array',
    groupId: 'district',
    axis: 'y',
    pivot: { x: 0, y: 0, z: 0 },
    sweepDegrees: 360,
    count: 16,
    idPrefix: 'ring',
    recipe: true,
    spokePartId: 'district-spoke',
    spokeAxis: 'x',
    ...overrides,
  }
}

function updateAssembly(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'update-radial-assembly',
    sourceGroupId: 'district',
    ...overrides,
  }
}

function findPart(document: ProjectDocument, id: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) throw new Error(`missing part ${id}`)
  return part
}

function findGroup(document: ProjectDocument, id: string): GroupRecord {
  const group = document.groups.find((candidate) => candidate.id === id)
  if (group === undefined) throw new Error(`missing group ${id}`)
  return group
}

function findTexture(document: ProjectDocument, id: string): TextureRecord {
  const texture = document.textures.find((candidate) => candidate.id === id)
  if (texture === undefined) throw new Error(`missing texture ${id}`)
  return texture
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-6) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

 
function spokeEndpointCheck(
  document: ProjectDocument,
  step: number,
  poses?: ReadonlyMap<string, { position: Vec3; rotation: Quaternion; scale?: Vec3 }>,
) {
  const pivot = { x: 0, y: 0, z: 0 }
  const source = findGroup(document, 'district')
  const parentWorld = createParentWorldMatrix(source, document, poses)
  const hubVector = new THREE.Vector3(pivot.x, pivot.y, pivot.z).applyMatrix4(parentWorld)
  const rootId = step === 0 ? 'district' : `ring-${step}-district`
  const root = findGroup(document, rootId)
  const rootWorld = createNodeWorldMatrix(root, document, poses)
  const ringVector = new THREE.Vector3(0, 0, 0).applyMatrix4(rootWorld)
  const spokeId = step === 0 ? 'district-spoke' : `ring-${step}-district-spoke`
  const spoke = findPart(document, spokeId)
  const spokeWorld = createNodeWorldMatrix(spoke, document, poses)
  const points = spoke.mesh.vertices.map((vertex) =>
    new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(spokeWorld),
  )
  const direction = ringVector.clone().sub(hubVector)
  const span = direction.length()
  direction.normalize()
  const projected = points.map((point) => point.dot(direction))
  const min = Math.min(...projected)
  const max = Math.max(...projected)
  const hubProjection = hubVector.dot(direction)
  const ringProjection = ringVector.dot(direction)
  return {
    span,
    hubError: Math.abs(min - hubProjection),
    ringError: Math.abs(max - ringProjection),
    spokeWorld,
    hubVector,
    ringVector,
  }
}

describe('radial assembly recipe creation and regeneration (VUB.5)', () => {
  it('persists owned slots and fits spokes between the hub and each district', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const recipe = session.document.recipes?.[0]
    expect(recipe?.kind).toBe('radial-assembly')
    if (recipe?.kind !== 'radial-assembly') throw new Error('expected radial recipe')
    expect(recipe.version).toBe(1)
    expect(recipe.sourceGroupId).toBe('district')
    expect(recipe.ownership.slots).toHaveLength(16)
    expect(recipe.ownership.slots[0]).toMatchObject({
      step: 0,
      copyRootId: 'district',
    })
    expect(recipe.ownership.slots[15].copyRootId).toBe('ring-15-district')
    for (const step of [0, 1, 7, 15]) {
      const check = spokeEndpointCheck(session.document, step)
      expect(check.span).toBeCloseTo(10, 9)
      expect(check.hubError).toBeLessThan(1e-6)
      expect(check.ringError).toBeLessThan(1e-6)
    }
    // Manifest stays at the recipe format version.
    const manifest = serializeProjectManifest(session.document)
    expect(manifest.formatVersion).toBe(24)
    expect(manifest.recipes).toHaveLength(1)
  })

  it('regrows 16 to 24 districts and back with one undo each', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const afterCreate = session.document

    expect(api.execute(batch(1, [updateAssembly({ count: 24 })])).ok).toBe(true)
    expect(session.document.groups.filter((g) => g.id.startsWith('ring-'))).toHaveLength(23)
    expect(session.document.parts.filter((p) => p.id.endsWith('-spoke'))).toHaveLength(24)
    for (let step = 0; step < 24; step += 1) {
      const check = spokeEndpointCheck(session.document, step)
      expect(check.hubError).toBeLessThan(1e-6)
      expect(check.ringError).toBeLessThan(1e-6)
      const angle = (step * 2 * Math.PI) / 24
      const root = findGroup(session.document, step === 0 ? 'district' : `ring-${step}-district`)
      expectVecClose(root.position, {
        x: 10 * Math.cos(angle),
        y: 0,
        z: -10 * Math.sin(angle),
      })
    }
    // The included source district never moves.
    expect(findGroup(session.document, 'district').position).toEqual({ x: 10, y: 0, z: 0 })

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterCreate)

    expect(
      api.execute(batch(session.revision, [updateAssembly({ count: 16 })])).ok,
    ).toBe(true)
    expect(session.document.groups.filter((g) => g.id.startsWith('ring-'))).toHaveLength(15)
    expect(session.undo()).toBe(true)
  })

  it('re-places every district and spoke on a radius change', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    expect(api.execute(batch(1, [updateAssembly({ radius: 6 })])).ok).toBe(true)
    expect(findGroup(session.document, 'district').position).toEqual({ x: 6, y: 0, z: 0 })
    for (let step = 0; step < 16; step += 1) {
      const check = spokeEndpointCheck(session.document, step)
      expect(check.span).toBeCloseTo(6, 9)
      expect(check.hubError).toBeLessThan(1e-6)
      expect(check.ringError).toBeLessThan(1e-6)
    }
  })

  it('keeps spokes attached at the hub and ring while the frame animates', () => {
    const { session, api } = setup(colonyDoc(true))
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    expect(api.execute(batch(1, [updateAssembly({ radius: 7 })])).ok).toBe(true)
    const clip = session.document.clips[0]
    expect(clip.id).toBe('spin')
    const tracks = resolveClipTracks(session.document, clip)
    for (const frame of [0, 12, 24, 36, 48]) {
      const poses = sampleClipPose(tracks, frame)
      for (const step of [0, 3, 9, 15]) {
        const check = spokeEndpointCheck(session.document, step, poses)
        expect(check.hubError).toBeLessThan(1e-6)
        expect(check.ringError).toBeLessThan(1e-6)
      }
    }
  })

  it('preserves surviving ids, paint overrides and keys through regen and reopen', () => {
    const { session, api } = setup(colonyDoc(true))
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const hull = findPart(session.document, 'ring-2-district-hull')
    const face = hull.mesh.faces[2]
    expect(
      api.execute(batch(1, [{ type: 'make-face-paintable', faceId: face.id }])).ok,
    ).toBe(true)
    expect(
      api.execute(
        batch(2, [{ type: 'fill-face', faceId: face.id, color: [10, 20, 30, 255] }]),
      ).ok,
    ).toBe(true)
    expect(
      api.execute(
        batch(3, [
          {
            type: 'set-key',
            clipId: 'spin',
            nodeId: 'ring-2-district',
            frame: 0,
            position: { x: 10, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ]),
      ).ok,
    ).toBe(true)

    // Grow: ring-2 survives and must keep its id, paint and key.
    expect(api.execute(batch(4, [updateAssembly({ count: 24 })])).ok).toBe(true)
    const mapped = findPart(session.document, 'ring-2-district-hull').mesh.faces.find(
      (candidate): candidate is MappedFace =>
        candidate.id === face.id && candidate.textureId !== null,
    )
    expect(mapped).toBeDefined()
    const texture = findTexture(session.document, mapped!.textureId!)
    expect(texture.pixels.some((value, index) => index % 4 === 0 && value === 10)).toBe(true)
    const track = session.document.clips[0].tracks.find(
      (candidate) => candidate.nodeId === 'ring-2-district',
    )
    expect(track?.keys).toHaveLength(1)

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const reopenedRecipe = reopened.recipes?.[0]
    expect(reopenedRecipe?.kind).toBe('radial-assembly')
    if (reopenedRecipe?.kind !== 'radial-assembly') throw new Error('missing recipe')
    expect(reopenedRecipe.ownership.slots).toHaveLength(24)
    expect(findPart(reopened, 'ring-2-district-hull').mesh.faces.find((f) => f.id === face.id)).toBeDefined()
    expect(
      reopened.clips[0].tracks.find((candidate) => candidate.nodeId === 'ring-2-district')
        ?.keys,
    ).toHaveLength(1)

    // A later regen still works on the reopened document.
    const next = setup(reopened)
    expect(next.api.execute(batch(0, [updateAssembly({ radius: 9 })])).ok).toBe(true)
    expect(spokeEndpointCheck(next.session.document, 2).ringError).toBeLessThan(1e-6)
  })

  it('rejects keyed and edited removals with the affected ids', () => {
    const { session, api } = setup(colonyDoc(true))
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    expect(api.execute(batch(1, [updateAssembly({ count: 24 })])).ok).toBe(true)
    expect(
      api.execute(
        batch(2, [
          {
            type: 'set-key',
            clipId: 'spin',
            nodeId: 'ring-20-district',
            frame: 0,
            position: { x: 10, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ]),
      ).ok,
    ).toBe(true)
    const before = session.document
    const keyed = api.execute(batch(3, [updateAssembly({ count: 8 })]))
    expect(keyed.ok).toBe(false)
    if (!keyed.ok) {
      expect(keyed.issues.some((issue) => issue.code === 'recipe-conflict')).toBe(true)
      expect(
        keyed.issues.some((issue) => issue.message.includes('ring-20-district')),
      ).toBe(true)
    }
    expect(session.document).toBe(before)

    // Drop the keyed slot's keys, then edit another out-of-range root.
    expect(
      api.execute(
        batch(3, [
          {
            type: 'delete-key',
            clipId: 'spin',
            nodeId: 'ring-20-district',
            frame: 0,
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(
      api.execute(
        batch(4, [
          {
            type: 'transform-group',
            groupId: 'ring-21-district',
            position: { x: 11, y: 1, z: 0 },
          },
        ]),
      ).ok,
    ).toBe(true)
    const editedBefore = session.document
    const edited = api.execute(batch(5, [updateAssembly({ count: 8 })]))
    expect(edited.ok).toBe(false)
    if (!edited.ok) {
      expect(edited.issues.some((issue) => issue.code === 'recipe-conflict')).toBe(true)
      expect(
        edited.issues.some((issue) =>
          issue.message.includes('ring-21-district'),
        ),
      ).toBe(true)
    }
    expect(session.document).toBe(editedBefore)
  })

  it('fails oversized regeneration atomically and leaves the revision unchanged', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const before = session.document
    const revision = session.revision
    const oversized = api.execute(batch(1, [updateAssembly({ count: 256 })]))
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) {
      expect(
        oversized.issues.some((issue) => issue.code === 'expansion-budget-exceeded'),
      ).toBe(true)
    }
    expect(session.document).toBe(before)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(true)

    // The detached planner (with explicit limits) rejects the same shape.
    const planned = planRadialAssemblyUpdate(before, 'district', { count: 24 }, {
      maxFacesPerCommand: 5,
      maxPartsPerBatch: 10_000,
      maxWorkPerBatch: 10_000,
    })
    expect(planned.ok).toBe(false)
    if (!planned.ok) expect(planned.code).toBe('expansion-budget-exceeded')
  })

  it('bakes ownership without dropping the resolved layout', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const before = session.document
    expect(
      api.execute(batch(1, [{ type: 'bake-recipe', sourceGroupId: 'district' }])).ok,
    ).toBe(true)
    expect(session.document.recipes ?? []).toHaveLength(0)
    expect(session.document.groups).toEqual(before.groups)
    expect(session.document.parts).toEqual(before.parts)
    expect(session.undo()).toBe(true)
    expect(session.document.recipes).toHaveLength(1)
  })
})

describe('radial assembly ownership guards (VUB.5)', () => {
  it('rejects ambiguous ownership with the duplicated node id', () => {
    const { session, api } = setup(colonyDoc())
    expect(api.execute(batch(0, [createAssembly()])).ok).toBe(true)
    const document = session.document
    const recipe = document.recipes?.[0]
    if (recipe?.kind !== 'radial-assembly') throw new Error('missing recipe')
    const duplicate = recipe.ownership.slots[0].nodes[0].nodeId
    const tampered: ProjectDocument = {
      ...document,
      recipes: [
        {
          ...recipe,
          ownership: {
            slots: recipe.ownership.slots.map((slot, index) =>
              index === 1
                ? {
                    ...slot,
                    nodes: slot.nodes.map((node, nodeIndex) =>
                      nodeIndex === 0 ? { ...node, nodeId: duplicate } : node,
                    ),
                  }
                : slot,
            ),
          },
        },
      ],
    }
    const planned = planRadialAssemblyUpdate(
      tampered,
      'district',
      { count: 24 },
      {
        maxFacesPerCommand: 4096,
        maxPartsPerBatch: 512,
        maxWorkPerBatch: 32768,
      },
    )
    expect(planned.ok).toBe(false)
    if (!planned.ok) {
      expect(planned.code).toBe('recipe-conflict')
      expect(planned.message).toContain(duplicate)
    }
  })

  it('rejects shrinking a layout whose removed copies are linked', () => {
    const { session, api } = setup(colonyDoc())
    expect(
      api.execute(batch(0, [createAssembly({ count: 8, linked: true })])).ok,
    ).toBe(true)
    expect((session.document.instanceLinks ?? []).length).toBe(7)
    const before = session.document
    const shrink = api.execute(batch(1, [updateAssembly({ count: 4 })]))
    expect(shrink.ok).toBe(false)
    if (!shrink.ok) {
      expect(shrink.issues.some((issue) => issue.code === 'recipe-conflict')).toBe(true)
      expect(
        shrink.issues.some((issue) => issue.message.includes('ring-7-district')),
      ).toBe(true)
    }
    expect(session.document).toBe(before)
  })
})
