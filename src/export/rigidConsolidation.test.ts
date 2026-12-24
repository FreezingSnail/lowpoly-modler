import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import {
  compareDecodedGlbGeometry,
  consolidateRigidGeometry,
  exportProjectGlb,
  exportProjectGlbWithConsolidationReport,
  summarizeDecodedGlb,
} from './exportGlb'

const PANEL_COLOR: Rgba = [180, 180, 180, 255]

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function transformAt(position: Vec3, overrides: Partial<Omit<Transform, 'position'>> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides, position: { ...position } }
}

/**
 * Dense fixture: 100 same-material panels under `veh`, plus protected
 * neighbours (keyed door under a keyed hinge, socket subtree, rig-slot
 * module subtree and a second rig slot, semitransparent pair, mirrored
 * and singular panels, a skinned section, and a caller-named hero panel
 * that callers protect by id).
 */
function denseFixture(): ProjectDocument {
  const veh = createGroup({ id: 'veh', name: 'Vehicle' })
  const hinge = createGroup({
    id: 'hinge',
    name: 'Door hinge',
    parentGroupId: veh.id,
    transform: transformAt({ x: 1, y: 0, z: 0 }, { pivot: { x: 0.25, y: 0, z: 0 } }),
  })
  const socket = createGroup({
    id: 'mount-socket',
    name: 'Mount socket',
    parentGroupId: veh.id,
    extras: {
      socket: { version: 1, name: 'Mount socket', role: 'mount', spanM: 1 },
    },
  })
  const moduleGroup = createGroup({
    id: 'wheel-module',
    name: 'Wheel module',
    parentGroupId: veh.id,
    extras: {
      rigSlotOccupancy: { slotId: 'wheel-fl', componentId: 'comp-1', sourceId: 'src-1' },
    },
  })
  const other = createGroup({ id: 'other', name: 'Other group', parentGroupId: veh.id })
  const secondSlot = createGroup({
    id: 'rear-slot',
    name: 'Rear slot',
    parentGroupId: veh.id,
    extras: {
      rigSlotOccupancy: { slotId: 'wheel-rear', componentId: 'comp-2', sourceId: 'src-2' },
    },
  })
  const skinGroup = createGroup({ id: 'skin-section', name: 'Skinned section', parentGroupId: veh.id })

  const parts = []
  for (let i = 0; i < 100; i += 1) {
    parts.push(
      createPrimitivePart({
        id: `panel-${i}`,
        name: `Panel ${i}`,
        kind: 'box',
        baseColor: PANEL_COLOR,
        parentGroupId: veh.id,
        transform: transformAt(
          { x: (i % 10) * 0.3, y: Math.floor(i / 10) * 0.3, z: 0 },
          i === 1
            ? { rotation: rotationY(30), scale: { x: 2, y: 1, z: 1 } }
            : {},
        ),
      }),
    )
  }
  const extras = [
    createPrimitivePart({
      id: 'panel-keyed',
      name: 'Keyed panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: veh.id,
      transform: transformAt({ x: 5, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'panel-mirror',
      name: 'Mirrored panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: veh.id,
      transform: transformAt(
        { x: 6, y: 0, z: 0 },
        { scale: { x: -1, y: 1, z: 1 } },
      ),
    }),
    createPrimitivePart({
      id: 'panel-singular',
      name: 'Singular panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: veh.id,
      transform: transformAt(
        { x: 7, y: 0, z: 0 },
        { scale: { x: 0, y: 1, z: 1 } },
      ),
    }),
    createPrimitivePart({
      id: 'glass-1',
      name: 'Glass 1',
      kind: 'box',
      baseColor: [120, 200, 255, 128],
      parentGroupId: veh.id,
      transform: transformAt({ x: 8, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'glass-2',
      name: 'Glass 2',
      kind: 'box',
      baseColor: [120, 200, 255, 128],
      parentGroupId: veh.id,
      transform: transformAt({ x: 8.5, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'door',
      name: 'Door',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: hinge.id,
      transform: transformAt({ x: 0.5, y: 0.5, z: 0 }),
    }),
    createPrimitivePart({
      id: 'door-trim',
      name: 'Door trim',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: hinge.id,
      transform: transformAt({ x: 0.5, y: 1, z: 0 }),
    }),
    createPrimitivePart({
      id: 'socket-panel',
      name: 'Socket panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: socket.id,
      transform: transformAt({ x: 0, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'socket-panel-2',
      name: 'Socket panel 2',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: socket.id,
      transform: transformAt({ x: 0.5, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'module-panel',
      name: 'Module panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: moduleGroup.id,
      transform: transformAt({ x: 0, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'module-panel-2',
      name: 'Module panel 2',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: moduleGroup.id,
      transform: transformAt({ x: 0.5, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'other-1',
      name: 'Other 1',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: other.id,
      transform: transformAt({ x: 0, y: 2, z: 0 }),
    }),
    createPrimitivePart({
      id: 'other-2',
      name: 'Other 2',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: other.id,
      transform: transformAt({ x: 0.5, y: 2, z: 0 }),
    }),
    createPrimitivePart({
      id: 'hero-panel',
      name: 'Hero Panel',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: veh.id,
      transform: transformAt({ x: 9, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'slot2-1',
      name: 'Rear slot panel 1',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: secondSlot.id,
      transform: transformAt({ x: 0, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'slot2-2',
      name: 'Rear slot panel 2',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: secondSlot.id,
      transform: transformAt({ x: 0.5, y: 0, z: 0 }),
    }),
    createPrimitivePart({
      id: 'skin-1',
      name: 'Skinned panel 1',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: skinGroup.id,
      transform: transformAt({ x: 0, y: 3, z: 0 }),
    }),
    createPrimitivePart({
      id: 'skin-2',
      name: 'Skinned panel 2',
      kind: 'box',
      baseColor: PANEL_COLOR,
      parentGroupId: skinGroup.id,
      transform: transformAt({ x: 0.5, y: 3, z: 0 }),
    }),
  ]
  parts.push(...extras)

  const skinRecord = (partId: string) => ({
    partId,
    family: { namespace: 'dense-rig', revision: 1, profile: 'skin-v1', layoutDigest: 'dense-digest' },
    meshToRigAtBind: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    rows: [{ vertexId: 'v0', influences: [{ joint: 'joint-root', weight: 1 }] }],
  })

  return createProject({
    id: 'dense',
    name: 'Dense fixture',
    groups: [veh, hinge, socket, moduleGroup, other, secondSlot, skinGroup],
    parts,
    skins: [skinRecord('skin-1'), skinRecord('skin-2')],
    clips: [
      {
        id: 'clip-door',
        name: 'Door swing',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: hinge.id,
            keys: [
              { frame: 0, position: { x: 1, y: 0, z: 0 }, rotation: rotationY(0) },
              { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: rotationY(45) },
            ],
          },
          {
            nodeId: 'panel-keyed',
            keys: [
              { frame: 0, position: { x: 5, y: 0, z: 0 }, rotation: rotationY(0) },
              { frame: 24, position: { x: 5, y: 0.5, z: 0 }, rotation: rotationY(0) },
            ],
          },
        ],
      },
    ],
  })
}

function reasonFor(result: ReturnType<typeof consolidateRigidGeometry>, partId: string) {
  return result.exclusions.find((entry) => entry.partId === partId)?.reason
}

/** Decoded glTF node names from a GLB buffer (JSON chunk only). */
function glbNodeNames(buffer: ArrayBuffer): string[] {
  const view = new DataView(buffer)
  const jsonLength = view.getUint32(12, true)
  const json = JSON.parse(
    new TextDecoder()
      .decode(new Uint8Array(buffer, 20, jsonLength))
      .replace(/\0+$/u, ''),
  ) as Record<string, unknown>
  const nodes = (json.nodes as Array<Record<string, unknown>> | undefined) ?? []
  return nodes.map((node) => String(node.name ?? ''))
}

// Minimal canvas/FileReader stubs so GLTFExporter can encode DataTextures
// (mirrors exportGlb.test.ts); only the UV fixture below needs them.
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | number[], width: number, height: number) {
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
    if (this.image === null) throw new Error('no image data')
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
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected test DOM element "${tag}"`)
      }
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('consolidateRigidGeometry (O1 projection)', () => {
  it('merges the 100-panel dense fixture and reports ownership/savings', () => {
    const document = denseFixture()
    const before = JSON.stringify(document)
    const result = consolidateRigidGeometry(document, {
      protectedPartIds: ['panel-5', 'hero-panel'],
    })

    // Source document untouched, byte-stable under its own JSON encoding.
    expect(JSON.stringify(document)).toBe(before)
    expect(document.parts).toHaveLength(118)

    const vehMerge = result.merges.find((merge) => merge.parentGroupId === 'veh')!
    expect(vehMerge).toBeDefined()
    // 100 panels + hero minus protected panel-5/hero-panel merged into panel-0.
    expect(vehMerge.sourcePartIds).toHaveLength(99)
    expect(vehMerge.sourcePartIds).not.toContain('panel-5')
    expect(vehMerge.sourcePartIds).not.toContain('hero-panel')
    expect(result.sourceMap['panel-0']).toHaveLength(99)
    expect(result.sourceMap['panel-0'][0]).toBe('panel-0')

    // Same material under a different parent merges separately, never
    // across the parent/module boundary.
    const otherMerge = result.merges.find((merge) => merge.parentGroupId === 'other')!
    expect(otherMerge.sourcePartIds).toEqual(['other-1', 'other-2'])

    expect(result.partsRemoved).toBe(99 - 1 + 1)
    expect(result.trianglesBefore).toBe(result.trianglesAfter)
    expect(result.trianglesBefore).toBeGreaterThan(0)
    expect(result.document.parts).toHaveLength(118 - result.partsRemoved)
    expect(result.document.parts.map((part) => part.id)).toContain('panel-0')
    expect(result.document.parts.map((part) => part.id)).not.toContain('panel-1')

    // Protected neighbours survive with explicit reasons.
    expect(reasonFor(result, 'panel-5')).toBe('protected')
    expect(reasonFor(result, 'panel-keyed')).toBe('keyed-part')
    expect(reasonFor(result, 'door')).toBe('keyed-ancestor')
    expect(reasonFor(result, 'door-trim')).toBe('keyed-ancestor')
    expect(reasonFor(result, 'socket-panel')).toBe('socket')
    expect(reasonFor(result, 'module-panel')).toBe('module-boundary')
    expect(reasonFor(result, 'module-panel-2')).toBe('module-boundary')
    expect(reasonFor(result, 'glass-1')).toBe('semitransparent')
    expect(reasonFor(result, 'glass-2')).toBe('semitransparent')
    expect(reasonFor(result, 'panel-mirror')).toBe('mirrored-transform')
    expect(reasonFor(result, 'panel-singular')).toBe('nonrepresentable-transform')
    expect(reasonFor(result, 'hero-panel')).toBe('protected')
    expect(reasonFor(result, 'slot2-1')).toBe('module-boundary')
    expect(reasonFor(result, 'slot2-2')).toBe('module-boundary')
    expect(reasonFor(result, 'skin-1')).toBe('skinned')
    expect(reasonFor(result, 'skin-2')).toBe('skinned')
    // Skinned parts survive in the projection with their skin refs intact.
    expect(result.document.skins?.map((skin) => skin.partId)).toEqual(
      expect.arrayContaining(['skin-1', 'skin-2']),
    )
    expect(result.document.parts.map((part) => part.id)).toEqual(
      expect.arrayContaining(['skin-1', 'skin-2', 'hero-panel', 'slot2-1', 'slot2-2']),
    )

    // Door and clip survive verbatim in the projection.
    expect(result.document.parts.map((part) => part.id)).toContain('door')
    expect(result.document.clips).toEqual(document.clips)
  })

  it('pins legacy one-face two-sidedness before merging single-face cards', () => {
    const document = createProject({
      id: 'cards',
      name: 'Cards',
      parts: [
        createPrimitivePart({
          id: 'card-1',
          name: 'Card 1',
          kind: 'plane',
          baseColor: PANEL_COLOR,
          transform: transformAt({ x: 0, y: 0, z: 0 }),
        }),
        createPrimitivePart({
          id: 'card-2',
          name: 'Card 2',
          kind: 'plane',
          baseColor: PANEL_COLOR,
          transform: transformAt({ x: 1, y: 0, z: 0 }),
        }),
      ],
    })
    const result = consolidateRigidGeometry(document)
    expect(result.merges).toHaveLength(1)
    const merged = result.document.parts[0]
    expect(merged.mesh.faces.length).toBeGreaterThan(1)
    expect(merged.mesh.faces.every((face) => face.twoSided === true)).toBe(true)
  })

  it('excludes camera-bound, instance-source and recipe-hull parts', () => {
    const panel = (id: string, parentGroupId: string, x: number) =>
      createPrimitivePart({
        id,
        name: id,
        kind: 'box',
        baseColor: PANEL_COLOR,
        parentGroupId,
        transform: transformAt({ x, y: 0, z: 0 }),
      })
    const document = createProject({
      id: 'external',
      name: 'External refs',
      groups: [
        createGroup({ id: 'cam-group', name: 'Cam group' }),
        createGroup({ id: 'inst-group', name: 'Inst group' }),
        createGroup({ id: 'rec-group', name: 'Rec group' }),
      ],
      parts: [
        panel('cam-1', 'cam-group', 0),
        panel('cam-2', 'cam-group', 1),
        panel('inst-1', 'inst-group', 0),
        panel('inst-2', 'inst-group', 1),
        panel('hull-1', 'rec-group', 0),
        panel('hull-2', 'rec-group', 1),
      ],
      cameras: [
        {
          id: 'cam-main',
          name: 'Main',
          position: { x: 0, y: 2, z: 3 },
          target: { x: 0, y: 0, z: 0 },
          binding: {
            attachment: { nodeId: 'cam-1', offset: { x: 0, y: 0, z: 0 }, space: 'local' },
            aim: { nodeId: 'cam-2', offset: { x: 0, y: 0, z: 0 }, space: 'local' },
          },
        },
      ],
      instanceLinks: [
        {
          sourceGroupId: 'inst-group',
          copyRootId: 'inst-copy',
          signature: 'sig',
          nodeIds: { 'inst-1': 'inst-1-copy' },
          faceIds: {},
        },
      ],
    })
    ;(document as { recipes?: unknown }).recipes = [
      {
        kind: 'paired-control-surfaces',
        version: 1,
        sourceGroupId: 'rec-src-group',
        params: { hullPartId: 'hull-1' },
        ownership: { mounts: [] },
      },
    ]
    const result = consolidateRigidGeometry(document)
    expect(result.merges).toHaveLength(0)
    expect(reasonFor(result, 'cam-1')).toBe('externally-addressed')
    expect(reasonFor(result, 'cam-2')).toBe('externally-addressed')
    expect(reasonFor(result, 'inst-1')).toBe('externally-addressed')
    expect(reasonFor(result, 'hull-1')).toBe('externally-addressed')
  })

  it('keeps textured UVs identical through the projection and the decoded GLB', async () => {
    const textureId = 'tex-uv'
    const pixels = new Uint8Array(4 * 4 * 4).fill(200)
    const painted = (id: string, x: number, uvs: { u: number; v: number }[]): ProjectDocument['parts'][number] => {
      const part = createPrimitivePart({
        id,
        name: id,
        kind: 'box',
        transform: transformAt({ x, y: 0, z: 0 }),
      })
      const faces = part.mesh.faces.map((face) =>
        face.id.endsWith('-face-front')
          ? { ...face, textureId, slot: 0, uvs: uvs.map((uv) => ({ ...uv })) }
          : face,
      ) as typeof part.mesh.faces
      return { ...part, mesh: { ...part.mesh, faces } }
    }
    const uvsA = [
      { u: 0.1, v: 0.2 },
      { u: 0.9, v: 0.2 },
      { u: 0.8, v: 0.9 },
      { u: 0.2, v: 0.8 },
    ]
    const document = createProject({
      id: 'uv',
      name: 'UV fixture',
      parts: [painted('uv-1', 0, uvsA), painted('uv-2', 2, uvsA)],
      textures: [{ id: textureId, ownerPartId: 'uv-1', width: 4, height: 4, pixels }],
    })
    const result = consolidateRigidGeometry(document)
    expect(result.merges).toHaveLength(1)

    const before = await exportProjectGlb(document, { mode: 'model-only' })
    const after = await exportProjectGlb(document, {
      mode: 'model-only',
      consolidateRigidGeometry: true,
    })
    const comparison = compareDecodedGlbGeometry(before, after)
    expect(comparison.trianglesEqual).toBe(true)
    expect(comparison.materialBindingsEqual).toBe(true)
    expect(comparison.after.meshes).toBe(comparison.before.meshes - 1)
    expect(comparison.after.triangles).toBe(comparison.before.triangles)
  })
})

describe('O1 export wiring', () => {
  it('is byte-identical by default for model-only and bundled profiles', async () => {
    const document = denseFixture()
    const baselineOnly = await exportProjectGlb(document, { mode: 'model-only' })
    const explicitOff = await exportProjectGlb(document, {
      mode: 'model-only',
      consolidateRigidGeometry: false,
    })
    const baselineBundled = await exportProjectGlb(document)
    const explicitOffBundled = await exportProjectGlb(document, {
      consolidateRigidGeometry: false,
    })
    expect(new Uint8Array(explicitOff)).toEqual(new Uint8Array(baselineOnly))
    expect(new Uint8Array(explicitOffBundled)).toEqual(new Uint8Array(baselineBundled))
  })

  it('reduces decoded meshes in both profiles with identical world geometry', async () => {
    const document = denseFixture()
    const before = JSON.stringify(document)

    const only = await exportProjectGlbWithConsolidationReport(document, {
      mode: 'model-only',
      consolidateRigidGeometry: { protectedPartIds: ['panel-5', 'hero-panel'] },
    })
    // Protected/skinned/second-slot nodes stay distinct decoded nodes.
    const onlyNames = glbNodeNames(only.buffer)
    for (const name of [
      'Panel 5',
      'Hero Panel',
      'Skinned panel 1',
      'Skinned panel 2',
      'Rear slot panel 1',
      'Rear slot panel 2',
    ]) {
      expect(onlyNames).toContain(name)
    }
    expect(reasonFor(only.consolidation!, 'skin-1')).toBe('skinned')
    expect(reasonFor(only.consolidation!, 'hero-panel')).toBe('protected')
    expect(JSON.stringify(document)).toBe(before)
    expect(only.consolidation).not.toBeNull()
    expect(only.comparison).not.toBeNull()
    expect(only.comparison!.trianglesEqual).toBe(true)
    expect(only.comparison!.materialBindingsEqual).toBe(true)
    expect(only.comparison!.after.triangles).toBe(only.comparison!.before.triangles)
    expect(only.comparison!.after.meshes).toBe(
      only.comparison!.before.meshes - only.consolidation!.partsRemoved,
    )
    expect(only.comparison!.after.primitives).toBeLessThan(only.comparison!.before.primitives)
    for (const delta of [
      ...only.comparison!.boundsDelta!.min,
      ...only.comparison!.boundsDelta!.max,
    ]) {
      expect(Math.abs(delta)).toBeLessThan(1e-3)
    }

    const bundled = await exportProjectGlbWithConsolidationReport(document, {
      consolidateRigidGeometry: { protectedPartIds: ['panel-5', 'hero-panel'] },
    })
    const bundledNames = glbNodeNames(bundled.buffer)
    for (const name of [
      'Panel 5',
      'Hero Panel',
      'Skinned panel 1',
      'Skinned panel 2',
      'Rear slot panel 1',
      'Rear slot panel 2',
    ]) {
      expect(bundledNames).toContain(name)
    }
    // Default-off profile also keeps every protected node distinct.
    const plainNames = glbNodeNames(
      await exportProjectGlb(document, { mode: 'model-only' }),
    )
    expect(plainNames).toContain('Hero Panel')
    expect(plainNames).toContain('Skinned panel 1')
    expect(JSON.stringify(document)).toBe(before)
    expect(bundled.comparison!.trianglesEqual).toBe(true)
    expect(bundled.comparison!.after.meshes).toBe(
      bundled.comparison!.before.meshes - bundled.consolidation!.partsRemoved,
    )
    expect(bundled.comparison!.after.triangles).toBe(bundled.comparison!.before.triangles)

    // Direct decoded summary agrees with the comparison counts.
    const summary = summarizeDecodedGlb(only.buffer)
    expect(summary.meshes).toBe(only.comparison!.after.meshes)
    expect(summary.triangles).toBe(only.comparison!.after.triangles)
  })

  it('threads structured protection options through exportProjectGlb directly', async () => {
    const document = denseFixture()
    const before = JSON.stringify(document)
    const consolidated = await exportProjectGlb(document, {
      mode: 'model-only',
      consolidateRigidGeometry: { protectedPartIds: ['panel-5', 'hero-panel'] },
    })
    const names = glbNodeNames(consolidated)
    expect(names).toContain('Panel 5')
    expect(names).toContain('Hero Panel')
    expect(names).toContain('Skinned panel 1')
    expect(names).not.toContain('Panel 1')
    expect(names).not.toContain('Panel 2')
    const summary = summarizeDecodedGlb(consolidated)
    const plain = summarizeDecodedGlb(
      await exportProjectGlb(document, { mode: 'model-only' }),
    )
    expect(summary.meshes).toBeLessThan(plain.meshes)
    expect(summary.triangles).toBe(plain.triangles)
    expect(JSON.stringify(document)).toBe(before)
  })

  it('keeps the animated door present and animated in the bundled export', async () => {
    const document = denseFixture()
    const report = await exportProjectGlbWithConsolidationReport(document, {
      consolidateRigidGeometry: true,
    })
    // Projection level: door part and its clip are untouched.
    expect(report.consolidation!.document.parts.map((part) => part.id)).toContain('door')
    expect(report.consolidation!.exclusions).toContainEqual(
      expect.objectContaining({ partId: 'door', reason: 'keyed-ancestor' }),
    )
    // Decoded level: the bundled GLB still carries its animation clip.
    const view = new DataView(report.buffer)
    const jsonLength = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder()
        .decode(new Uint8Array(report.buffer, 20, jsonLength))
        .replace(/\0+$/u, ''),
    ) as Record<string, unknown>
    expect(Array.isArray(json.animations)).toBe(true)
    expect((json.animations as unknown[]).length).toBe(1)
  })
})
