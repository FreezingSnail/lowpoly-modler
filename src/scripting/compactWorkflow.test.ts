import { afterEach, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'

import {
  createProject,
  resolveFaceAppearanceColor,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { decodeProjectArchive } from '../storage/projectArchive'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { createLiveEditorApi, type SaveActiveProjectPin } from './liveEditorApi'

type Axis = 'x' | 'y' | 'z'

interface CompactPlacement {
  relativeTo: string
  face?: string
  side?: 'on-top' | 'on-bottom' | 'on-front' | 'on-back' | 'on-left' | 'on-right'
  align?: Axis[]
  gap?: number
  axis?: Vec3
}

const SIDE_FACE: Record<NonNullable<CompactPlacement['side']>, string> = {
  'on-top': 'top',
  'on-bottom': 'bottom',
  'on-front': 'front',
  'on-back': 'back',
  'on-left': 'left',
  'on-right': 'right',
}

const FACE_NORMAL_AXIS: Record<string, Axis> = {
  top: 'y',
  bottom: 'y',
  front: 'z',
  back: 'z',
  left: 'x',
  right: 'x',
}

const LATERAL_AXES: Record<Axis, Axis[]> = {
  x: ['y', 'z'],
  y: ['x', 'z'],
  z: ['x', 'y'],
}

/** Mirror the compact Rust compiler's native placement command output. */
function placementCommands(nodeId: string, placement: CompactPlacement): unknown[] {
  const face = placement.face ?? (placement.side ? SIDE_FACE[placement.side] : undefined)
  const normalAxis = face ? FACE_NORMAL_AXIS[face] : undefined
  const align =
    placement.align ??
    (normalAxis ? LATERAL_AXES[normalAxis] : undefined) ??
    []
  const commands: unknown[] = []
  if (face !== undefined) {
    commands.push({
      type: 'place-on-face',
      nodeId,
      faceRef: { partId: placement.relativeTo, name: face },
      ...(placement.gap === undefined ? {} : { gap: placement.gap }),
      ...(placement.axis === undefined ? {} : { axis: placement.axis }),
    })
  }
  for (const axis of align) {
    commands.push({
      type: 'align-parts',
      partIds: [nodeId, placement.relativeTo],
      anchorId: placement.relativeTo,
      axis,
    })
  }
  return commands
}

function createPartBatch(
  baseRevision: number,
  options: {
    partId: string
    primitive?: 'box' | 'cylinder'
    dimensions: { x?: number; y?: number; z?: number }
    position?: Vec3
    parentGroupId?: string
    color?: number[]
    placement?: CompactPlacement
  },
) {
  const commands: unknown[] = [
    {
      type: 'add-part',
      primitive: options.primitive ?? 'box',
      position: options.position ?? { x: 0, y: 0, z: 0 },
      partId: options.partId,
      ...(options.color === undefined ? {} : { baseColor: options.color }),
      ...(options.parentGroupId === undefined
        ? {}
        : { parentGroupId: options.parentGroupId }),
    },
    { type: 'set-dimensions', partId: options.partId, dimensions: options.dimensions },
  ]
  if (options.placement !== undefined) {
    commands.push(...placementCommands(options.partId, options.placement))
  }
  return { dslVersion: 1, baseRevision, commands }
}

function assemblePlacementBatch(
  baseRevision: number,
  partId: string,
  placement: CompactPlacement,
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: placementCommands(partId, placement),
  }
}

function attachBatch(baseRevision: number, nodeId: string, parentGroupId: string) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: [{ type: 'reparent-node', nodeId, parentGroupId }],
  }
}

function fitBatch(
  baseRevision: number,
  nodeId: string,
  axis: Axis,
  from: Vec3,
  to: Vec3,
) {
  const vector = {
    x: axis === 'x' ? 1 : 0,
    y: axis === 'y' ? 1 : 0,
    z: axis === 'z' ? 1 : 0,
  }
  return {
    dslVersion: 1,
    baseRevision,
    commands: [{ type: 'fit-between', nodeId, axis: vector, from, to }],
  }
}

function connectBatch(
  baseRevision: number,
  options: {
    partId: string
    primitive: 'box'
    from: Vec3
    to: Vec3
    size: number
  },
) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [
      {
        type: 'connect-points',
        partId: options.partId,
        primitive: options.primitive,
        from: options.from,
        to: options.to,
        size: options.size,
      },
    ],
  }
}

function mirrorPartBatch(
  baseRevision: number,
  partId: string,
  axis: Axis,
  idPrefix: string,
) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [
      {
        type: 'duplicate-part',
        partId,
        newPartId: `${idPrefix}-${partId}`,
        mirrorAxis: axis,
      },
    ],
  }
}

function repeatLinearBatch(
  baseRevision: number,
  partId: string,
  count: number,
  offset: Vec3,
  idPrefix: string,
) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [
      { type: 'linear-array', partId, offset, count, idPrefix },
    ],
  }
}

function styleColorBatch(
  baseRevision: number,
  partIds: string[],
  color: Rgba,
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: partIds.map((partId) => ({ type: 'set-part', partId, baseColor: color })),
  }
}

function styleMaterialBatch(
  baseRevision: number,
  options: {
    materialId: string
    materialName: string
    color: Rgba
    faceIds: string[]
  },
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: [
      {
        type: 'create-material',
        materialId: options.materialId,
        name: options.materialName,
        color: options.color,
      },
      {
        type: 'assign-material',
        selector: { faceIds: options.faceIds },
        materialId: options.materialId,
      },
    ],
  }
}

function styleStripesBatch(
  baseRevision: number,
  options: { faceIds: string[]; palette: Rgba[]; period: number },
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: [
      ...options.faceIds.map((faceId) => ({ type: 'make-face-paintable', faceId })),
      {
        type: 'paint-stripes',
        selector: { faceIds: options.faceIds },
        direction: { x: 0, y: 1, z: 0 },
        colors: options.palette,
        period: options.period,
      },
    ],
  }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findFace(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function boundsOf(document: ProjectDocument, nodeId: string) {
  const bounds = computeWorldVertexBounds(document, [nodeId])
  if (bounds === null) throw new Error(`missing bounds for ${nodeId}`)
  return bounds
}

function allContactPairs(
  api: ReturnType<typeof createLiveEditorApi>,
  query: Record<string, unknown>,
): { result: any; pairs: any[] } {
  let result = api.inspectDetails(query) as any
  const pairs = [...result.pairs]
  while (result.nextCursor !== null && result.nextCursor !== undefined) {
    result = api.inspectDetails({ ...query, cursor: result.nextCursor }) as any
    pairs.push(...result.pairs)
  }
  return { result, pairs }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** Minimal deterministic renderer seam; no WebGL context or canvas drawing. */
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

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data =
      data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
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

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('compact end-to-end workflow on a disposable project', () => {
  it('builds, previews, styles, reviews, corrects via assemble/apply_edits, undoes and delivers', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    vi.stubGlobal('self', globalThis)
    vi.stubGlobal('createImageBitmap', async () => ({
      width: 1,
      height: 1,
      close: () => {},
    }))
    const session = new EditorSession(
      createProject({ id: 'project-compact-workflow', name: 'Compact workflow' }),
    )
    const savePins: SaveActiveProjectPin[] = []
    let savedRevision: number | undefined
    let dirty = true
    const api = createLiveEditorApi({
      session,
      saveActiveProject: async (pin) => {
        savePins.push(pin)
        savedRevision = pin.revision
        dirty = false
        return { outcome: 'saved' }
      },
      getSaveBaseline: () => ({ savedRevision, dirty }),
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })

    // revision 0: summary first.
    const initial = api.inspectDetails({ kind: 'summary' }) as any
    expect(initial.revision).toBe(0)
    expect(initial.totals.partCount).toBe(0)
    let revision: number = initial.revision

    const run = (batch: Record<string, unknown>) => {
      const result = api.execute(batch)
      expect(result.ok, JSON.stringify(result)).toBe(true)
      if (!result.ok) throw new Error('unexpected rejection')
      expect(result.revision).toBe(revision + 1)
      revision = result.revision
      return result
    }

    // Advanced fallback creates the group (compact wrappers have no group creator).
    run({
      dslVersion: 1,
      baseRevision: revision,
      label: 'Create root group',
      commands: [{ type: 'create-group', groupId: 'group-root', name: 'Root' }],
    })

    // create_part: four sized primitives with stable ids.
    run(
      createPartBatch(revision, {
        partId: 'base-1',
        dimensions: { x: 4, y: 0.5, z: 4 },
        position: { x: 0, y: 0.25, z: 0 },
        parentGroupId: 'group-root',
        color: [119, 136, 153, 255],
      }),
    )
    run(
      createPartBatch(revision, {
        partId: 'post-1',
        dimensions: { x: 1, y: 1.5, z: 1 },
        position: { x: -0.5, y: 1.25, z: 0 },
        parentGroupId: 'group-root',
      }),
    )
    run(
      createPartBatch(revision, {
        partId: 'cap-1',
        dimensions: { x: 1.5, y: 0.3, z: 1.5 },
        position: { x: 5, y: 2, z: 0 },
      }),
    )
    run(
      createPartBatch(revision, {
        partId: 'beam-1',
        dimensions: { x: 1, y: 1, z: 1 },
        position: { x: 2, y: 0.5, z: 0 },
      }),
    )
    expect(boundsOf(session.document, 'base-1').max.y).toBeCloseTo(0.5, 9)
    expect(boundsOf(session.document, 'base-1').min.x).toBeCloseTo(-2, 9)
    expect(boundsOf(session.document, 'cap-1').min.y).toBeCloseTo(1.85, 9)

    // assemble attach: reparent-node preserves the cap's world bounds.
    const capBeforeAttach = boundsOf(session.document, 'cap-1')
    const beforeAttachDocument = session.document
    const attached = run(attachBatch(revision, 'cap-1', 'group-root'))
    expect(attached.affected.partIds).toEqual(['cap-1'])
    expect(findPart(session.document, 'cap-1').parentGroupId).toBe('group-root')
    const capAfterAttach = boundsOf(session.document, 'cap-1')
    expect(capAfterAttach.min.x).toBeCloseTo(capBeforeAttach.min.x, 9)
    expect(capAfterAttach.max.y).toBeCloseTo(capBeforeAttach.max.y, 9)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(beforeAttachDocument)
    expect(session.redo()).toBe(true)
    revision = session.revision

    // assemble placement: cap floats 0.25 m above the post top.
    run(
      assemblePlacementBatch(revision, 'cap-1', {
        relativeTo: 'post-1',
        face: 'top',
        gap: 0.25,
      }),
    )
    const postBounds = boundsOf(session.document, 'post-1')
    const placedCap = boundsOf(session.document, 'cap-1')
    expect(placedCap.min.y).toBeCloseTo(postBounds.max.y + 0.25, 9)
    expect(placedCap.center.x).toBeCloseTo(-0.5, 9)
    expect(placedCap.center.z).toBeCloseTo(0, 9)
    const gapY = placedCap.min.y - postBounds.max.y

    // assemble fit: beam spans the world endpoints on x.
    run(
      fitBatch(
        revision,
        'beam-1',
        'x',
        { x: -2, y: 0.5, z: 2 },
        { x: 2, y: 0.5, z: 2 },
      ),
    )
    const fittedBeam = boundsOf(session.document, 'beam-1')
    expect(fittedBeam.min.x).toBeCloseTo(-2, 9)
    expect(fittedBeam.max.x).toBeCloseTo(2, 9)
    expect(fittedBeam.center.z).toBeCloseTo(2, 9)

    // assemble connect: strut reaches both endpoints.
    run(
      connectBatch(revision, {
        partId: 'strut-1',
        primitive: 'box',
        from: { x: 0, y: 0, z: 0 },
        to: { x: 0, y: 2, z: 0 },
        size: 0.4,
      }),
    )
    const strut = boundsOf(session.document, 'strut-1')
    expect(strut.min.y).toBeCloseTo(0, 9)
    expect(strut.max.y).toBeCloseTo(2, 9)
    expect(strut.size.x).toBeCloseTo(0.4, 9)

    // assemble mirror: post mirrored across the parent x plane.
    run(mirrorPartBatch(revision, 'post-1', 'x', 'mir'))
    expect(findPart(session.document, 'mir-post-1').position.x).toBeCloseTo(0.5, 9)

    // repeat: linear row of posts along z with stable ids and compact counts.
    const repeated = run(repeatLinearBatch(revision, 'post-1', 3, { x: 0, y: 0, z: 1.5 }, 'posts'))
    expect([...(repeated.compact?.createdPartIds ?? [])].sort()).toEqual([
      'posts-1',
      'posts-2',
    ])
    expect(findPart(session.document, 'posts-1').position.z).toBeCloseTo(1.5, 9)
    expect(findPart(session.document, 'posts-2').position.z).toBeCloseTo(3, 9)

    // style_parts: solid palette on repeated posts.
    const accent: Rgba = [200, 150, 60, 255]
    run(styleColorBatch(revision, ['post-1', 'posts-1', 'posts-2'], accent))
    for (const partId of ['post-1', 'posts-1', 'posts-2']) {
      for (const face of findPart(session.document, partId).mesh.faces) {
        expect(resolveFaceAppearanceColor(session.document, face)).toEqual(accent)
      }
    }

    // style_parts: named material create plus face assignment.
    const trim: Rgba = [45, 49, 56, 255]
    run(
      styleMaterialBatch(revision, {
        materialId: 'mat-trim',
        materialName: 'Trim',
        color: trim,
        faceIds: ['base-1-face-front'],
      }),
    )
    const baseFront = findFace(session.document, 'base-1-face-front')
    expect(baseFront.materialId).toBe('mat-trim')
    expect(resolveFaceAppearanceColor(session.document, baseFront)).toEqual(trim)

    // style_parts: mapped stripes plans make-face-paintable plus paint in one batch.
    run(
      styleStripesBatch(revision, {
        faceIds: ['cap-1-face-front'],
        palette: [accent, trim],
        period: 0.5,
      }),
    )
    const capFront = findFace(session.document, 'cap-1-face-front')
    expect(capFront.textureId).not.toBeNull()
    expect(capFront.slot).not.toBeNull()

    // render_preview equivalent: one read-only multi-angle contact sheet.
    const documentBeforePreview = session.document
    const preview = await api.renderScene({
      baseRevision: revision,
      width: 64,
      height: 64,
      views: [{ view: 'front' }, { view: 'left' }, { view: 'three-quarter' }],
      columns: 3,
      targetGroupIds: ['group-root'],
      padding: 0.15,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error(preview.message)
    expect(preview.revision).toBe(revision)
    expect(preview.width).toBe(192)
    expect(preview.height).toBe(64)
    expect(preview.columns).toBe(3)
    expect(preview.cells?.map((cell) => cell.view)).toEqual([
      'front',
      'left',
      'three-quarter',
    ])
    expect(session.document).toBe(documentBeforePreview)
    expect(session.revision).toBe(revision)

    // inspect_object equivalent: spatial bounds plus contact-graph evidence.
    const capSpatial = api.inspectDetails({ kind: 'spatial', nodeId: 'cap-1' }) as any
    expect(capSpatial.revision).toBe(revision)
    expect(capSpatial.bounds.world.min.y).toBeCloseTo(2.25, 9)
    expect(capSpatial.bounds.world.size.y).toBeCloseTo(0.3, 9)
    const floatingContact = allContactPairs(api, {
      kind: 'contact-graph',
      tolerance: 0,
      nearGap: 0.3,
    })
    expect(floatingContact.result.revision).toBe(revision)
    const floatingPair = floatingContact.pairs.find(
      (pair: any) => pair.partIds.includes('post-1') && pair.partIds.includes('cap-1'),
    )
    expect(floatingPair).toBeDefined()
    expect(floatingPair.relation).not.toBe('contact')
    expect(floatingPair.gap).toBeCloseTo(gapY, 6)

    // review_model equivalent: intersections/materials/geometry/summary reads are
    // read-only and expose the deliberate beam/base overlap for correction.
    const overlaps = api.inspectDetails({ kind: 'intersections' }) as any
    expect(overlaps.revision).toBe(revision)
    expect(overlaps.items.length).toBeGreaterThan(0)
    const geometry = api.inspectDetails({ kind: 'geometry' }) as any
    expect(geometry.revision).toBe(revision)
    expect(geometry.totals.partCount).toBe(8)
    const materials = api.inspectDetails({ kind: 'materials' }) as any
    expect(materials.revision).toBe(revision)
    expect(materials.items.some((row: any) => row.id === 'mat-trim')).toBe(true)
    expect(session.document).toBe(documentBeforePreview)
    expect(session.revision).toBe(revision)

    // Correction 1 via assemble: close the cap gap on the post top.
    const beforeCorrectionRevision = revision
    run(
      assemblePlacementBatch(revision, 'cap-1', {
        relativeTo: 'post-1',
        face: 'top',
        gap: 0,
      }),
    )
    const correctedCap = boundsOf(session.document, 'cap-1')
    expect(correctedCap.min.y).toBeCloseTo(boundsOf(session.document, 'post-1').max.y, 9)
    const closedContact = allContactPairs(api, {
      kind: 'contact-graph',
      tolerance: 0,
      nearGap: 0.05,
    })
    const closedPair = closedContact.pairs.find(
      (pair: any) => pair.partIds.includes('post-1') && pair.partIds.includes('cap-1'),
    )
    expect(closedPair.relation).toBe('contact')
    expect(closedPair.gap).toBeCloseTo(0, 6)

    // Stale pin rejects unchanged; fresh summary recovers the revision.
    const beforeStaleDocument = session.document
    const stale = api.execute({
      dslVersion: 1,
      baseRevision: beforeCorrectionRevision,
      label: 'Stale correction',
      commands: [
        {
          type: 'transform-part',
          partId: 'beam-1',
          position: { x: 0, y: 3, z: 0 },
        },
      ],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.code ?? stale.issues[0]?.code).toBeDefined()
      expect(JSON.stringify(stale)).toContain('stale-revision')
    }
    expect(session.document).toBe(beforeStaleDocument)
    expect(session.revision).toBe(revision)
    const summary = api.inspectDetails({ kind: 'summary' }) as any
    expect(summary.revision).toBe(revision)
    revision = summary.revision

    // Correction 2 via apply_edits advanced fallback at the fresh revision:
    // move the beam clear of the base to remove the overlap.
    const beforeFallbackDocument = session.document
    run({
      dslVersion: 1,
      baseRevision: revision,
      label: 'Move beam clear of base',
      commands: [
        {
          type: 'transform-part',
          partId: 'beam-1',
          position: { x: 0, y: 3, z: 0 },
        },
      ],
    })
    const afterFallbackDocument = session.document
    const movedBeam = boundsOf(session.document, 'beam-1')
    expect(movedBeam.min.y).toBeCloseTo(2.5, 9)
    expect(movedBeam.center.z).toBeCloseTo(0, 9)
    const afterOverlaps = api.inspectDetails({ kind: 'intersections' }) as any
    expect(afterOverlaps.items.some(
      (item: any) => item.partIds.includes('beam-1'),
    )).toBe(false)

    // Undo/redo the final correction as one step, then verify the summary revision.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(beforeFallbackDocument)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(afterFallbackDocument)
    const verified = api.inspectDetails({ kind: 'summary' }) as any
    revision = verified.revision
    const verifiedCap = api.inspectDetails({ kind: 'spatial', nodeId: 'cap-1' }) as any
    expect(verifiedCap.revision).toBe(revision)
    expect(verifiedCap.bounds.world.min.y).toBeCloseTo(2, 9)
    const verifiedBeam = api.inspectDetails({ kind: 'spatial', nodeId: 'beam-1' }) as any
    expect(verifiedBeam.revision).toBe(revision)
    expect(verifiedBeam.bounds.world.min.y).toBeCloseTo(2.5, 9)

    // Safe delivery: stale pins reject; save/snapshot/export stay path-free and
    // revision-pinned and do not change revision, document or Undo history.
    const staleRevision = revision - 1
    const beforeDeliveryDocument = session.document
    await expect(api.exportScene({ baseRevision: staleRevision })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    await expect(api.saveProject({ baseRevision: staleRevision })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    await expect(api.snapshotProject({ baseRevision: staleRevision })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    expect(savePins).toHaveLength(0)

    const saved = await api.saveProject({ baseRevision: revision })
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error(saved.message)
    expect(saved.outcome).toBe('saved')
    expect(saved.revision).toBe(revision)
    expect(saved.dirty).toBe(false)
    expect(JSON.stringify(saved)).not.toContain('/Users/')
    expect(savePins).toHaveLength(1)
    expect(savePins[0].revision).toBe(revision)
    expect(savePins[0].document).toBe(session.committedDocument)

    const snapshot = await api.snapshotProject({ baseRevision: revision })
    expect(snapshot.ok).toBe(true)
    if (!snapshot.ok) throw new Error(snapshot.message)
    expect(snapshot.revision).toBe(revision)
    expect(snapshot.mediaType).toBe('application/zip')
    expect(snapshot.filename).toBe('Compact workflow.lowpoly')
    expect(JSON.stringify(snapshot)).not.toContain('/Users/')
    const snapshotBytes = decodeBase64(snapshot.bytes)
    expect(snapshotBytes.length).toBe(snapshot.byteLength)
    const reopened = decodeProjectArchive(snapshotBytes)
    expect(JSON.parse(JSON.stringify(reopened.groups))).toEqual(
      JSON.parse(JSON.stringify(session.document.groups)),
    )
    expect(JSON.parse(JSON.stringify(reopened.parts))).toEqual(
      JSON.parse(JSON.stringify(session.document.parts)),
    )
    expect(JSON.parse(JSON.stringify(reopened.materials))).toEqual(
      JSON.parse(JSON.stringify(session.document.materials)),
    )
    expect(reopened.textures.map((texture) => texture.id)).toEqual(
      session.document.textures.map((texture) => texture.id),
    )

    const exported = await api.exportScene({ baseRevision: revision })
    expect(exported.ok).toBe(true)
    if (!exported.ok) throw new Error(exported.message)
    if (!('glb' in exported)) throw new Error('expected inline GLB')
    expect(exported.revision).toBe(revision)
    expect(exported.filename).toBe('Compact workflow.glb')
    const glb = decodeBase64(exported.glb)
    expect(glb.length).toBe(exported.byteLength)
    expect(new TextDecoder().decode(glb.subarray(0, 4))).toBe('glTF')
    expect(JSON.stringify(exported)).not.toContain('/Users/')

    expect(session.document).toBe(beforeDeliveryDocument)
    expect(session.revision).toBe(revision)
  })
})
