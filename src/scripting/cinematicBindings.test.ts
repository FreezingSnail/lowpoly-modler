/**
 * A1 cinematic bindings (lowpoly-modler-5pss.4.1): opt-in `modlerCinematic`
 * v1 annotations on node extras, paged revision-bound discovery with
 * role/owner/target filters, unresolved/duplicate/ambiguous/cycle
 * reporting, explicit stable target sets, validated merge into whole-record
 * `set-metadata`, and archive/GLB/gltf round trips. Imported prose outside
 * the annotation (and inside inert label fields) must never create a
 * binding or execute anything.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createProject,
  extrasByteLength,
  MAX_EXTRAS_PROJECT_BYTES,
  type JsonRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { serializeProjectManifest } from '../storage/projectManifest'
import { exportProjectGlb } from '../export/exportGlb'
import { appendImportedModel, importModelFiles } from '../import/modelImport'
import {
  cinematicRelayGroupId,
  createCinematicFixtureDocument,
} from '../editor/cinematicFixture'
import {
  InspectionError,
  validateInspectionQuery,
  type CinematicBindingsInspectionResult,
  type NodeMetadataInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import {
  buildCinematicBindingSetMetadataCommand,
  cinematicBindingOf,
  CinematicBindingsError,
  CINEMATIC_BINDING_MAX_PAGE_ROWS,
  cloneCinematicBindingAnnotation,
  discoverCinematicBindings,
  mergeCinematicBindingIntoExtras,
  readCinematicBindingAnnotation,
  remapCinematicBindingAnnotation,
  remapCinematicBindingExtras,
  resolveCinematicBindingTargetSet,
  validateCinematicBinding,
  type CinematicBindingAnnotation,
} from './cinematicBindings'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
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
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close: () => {} }))
  vi.stubGlobal('self', globalThis)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

const BASE_ANNOTATION: CinematicBindingAnnotation = {
  version: 1,
  role: 'inspection-light',
  ownerId: 'grp-vessel',
  targetIds: ['scan-plate', 'scan-ramp'],
  cueId: 'inspection',
  initialState: 'off',
}

function withExtras(
  document: ProjectDocument,
  nodeId: string,
  extras: JsonRecord | null,
): ProjectDocument {
  const apply = <T extends { id: string; extras?: JsonRecord }>(record: T): T => {
    if (record.id !== nodeId) return record
    const next = { ...record }
    if (extras === null) {
      delete next.extras
    } else {
      next.extras = JSON.parse(JSON.stringify(extras)) as JsonRecord
    }
    return next
  }
  return {
    ...document,
    groups: document.groups.map(apply),
    parts: document.parts.map(apply),
  }
}

function annotate(
  document: ProjectDocument,
  nodeId: string,
  annotation: unknown,
  extraExtras: JsonRecord = {},
): ProjectDocument {
  return withExtras(document, nodeId, { ...extraExtras, modlerCinematic: annotation as JsonRecord })
}

function assignMaterial(document: ProjectDocument, partId: string, materialId: string): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? { ...part, mesh: { ...part.mesh, faces: part.mesh.faces.map((face) => ({ ...face, materialId })) } }
        : part,
    ),
  }
}

const key = (frame: number) => ({ frame, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } })

function inspectionClip(trackedNodeIds: string[] = []) {
  return {
    id: 'seq-inspection',
    name: 'Inspection sequence',
    endFrame: 48,
    loop: false,
    tracks: trackedNodeIds.map((nodeId) => ({ nodeId, keys: [key(0), key(48)] })),
    markers: [{ id: 'inspection', name: 'Inspection', frame: 12 }],
  }
}

function fixtureDocument(options: { clips?: ProjectDocument['clips'] } = {}): ProjectDocument {
  let document = createProject({
    id: 'p-cinematic',
    name: 'Cinematic',
    groups: [
      createGroup({ id: 'grp-vessel', name: 'Vessel' }),
      createGroup({ id: 'g-inner', name: 'Inner', parentGroupId: 'grp-vessel' }),
    ],
    parts: [
      createPrimitivePart({ id: 'light-1', name: 'Inspection Light', kind: 'box', parentGroupId: 'grp-vessel' }),
      createPrimitivePart({ id: 'light-2', name: 'Inspection Light Two', kind: 'box', parentGroupId: 'grp-vessel' }),
      createPrimitivePart({ id: 'scan-plate', name: 'Scan Plate', kind: 'box' }),
      createPrimitivePart({ id: 'scan-ramp', name: 'Scan Ramp', kind: 'box' }),
      createPrimitivePart({ id: 'plain-1', name: 'Plain', kind: 'box' }),
    ],
    materials: [
      { id: 'mat-scan', name: 'Scan', color: [10, 20, 30, 255] },
      { id: 'mat-ramp', name: 'Ramp', color: [40, 50, 60, 255] },
    ],
    clips: options.clips ?? [],
  })
  document = assignMaterial(document, 'scan-plate', 'mat-scan')
  document = assignMaterial(document, 'plain-1', 'mat-scan')
  document = assignMaterial(document, 'scan-ramp', 'mat-ramp')
  return document
}

function annotatedFixture(options: { clips?: ProjectDocument['clips'] } = {}): ProjectDocument {
  return annotate(fixtureDocument(options), 'light-1', BASE_ANNOTATION)
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({ dslVersion: 1, baseRevision, commands })

function metadata(api: LiveEditorApi, nodeId: string): NodeMetadataInspectionResult {
  return api.inspectDetails({ kind: 'node-metadata', nodeId }) as NodeMetadataInspectionResult
}

function errorCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof CinematicBindingsError) return error.code
    throw error
  }
  throw new Error('expected CinematicBindingsError')
}

function thrown(run: () => unknown): CinematicBindingsError {
  try {
    run()
  } catch (error) {
    if (error instanceof CinematicBindingsError) return error
    throw error
  }
  throw new Error('expected CinematicBindingsError')
}

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
}

describe('annotation validation', () => {
  it('accepts the v1 example and clones defensively', () => {
    expect(validateCinematicBinding(BASE_ANNOTATION)).toEqual([])
    const parsed = readCinematicBindingAnnotation(BASE_ANNOTATION)
    expect(parsed.issues).toEqual([])
    expect(parsed.annotation).toEqual(BASE_ANNOTATION)
    const input = { ...BASE_ANNOTATION, targetIds: ['scan-plate'] }
    const read = readCinematicBindingAnnotation(input)
    input.targetIds.push('scan-ramp')
    expect(read.annotation?.targetIds).toEqual(['scan-plate'])
    const cloned = cloneCinematicBindingAnnotation(BASE_ANNOTATION)
    cloned.targetIds!.push('other')
    expect(BASE_ANNOTATION.targetIds).toEqual(['scan-plate', 'scan-ramp'])
  })

  it('rejects version, role, id, target, unknown-field and text violations', () => {
    const bad: unknown[] = [
      { ...BASE_ANNOTATION, version: 2 },
      { role: 'inspection-light' },
      { version: 1 },
      { ...BASE_ANNOTATION, role: '  ' },
      { ...BASE_ANNOTATION, role: ' padded' },
      { ...BASE_ANNOTATION, role: 'x'.repeat(121) },
      { ...BASE_ANNOTATION, ownerId: 'has space' },
      { ...BASE_ANNOTATION, ownerId: '-leading' },
      { ...BASE_ANNOTATION, cueId: '' },
      { ...BASE_ANNOTATION, targetIds: 'scan-plate' },
      { ...BASE_ANNOTATION, targetIds: ['scan-plate', 'scan-plate'] },
      { ...BASE_ANNOTATION, targetIds: Array.from({ length: 33 }, (_, i) => `t-${i}`) },
      { ...BASE_ANNOTATION, targetIds: [42] },
      { ...BASE_ANNOTATION, initialState: ' ' },
      { ...BASE_ANNOTATION, surprise: true },
      'inspection-light',
      null,
      [BASE_ANNOTATION],
    ]
    for (const value of bad) {
      expect(validateCinematicBinding(value).length, JSON.stringify(value).slice(0, 80)).toBeGreaterThan(0)
      expect(readCinematicBindingAnnotation(value).annotation).toBeNull()
    }
    expect(validateCinematicBinding({ ...BASE_ANNOTATION, targetIds: ['a', 'a'] }).map((i) => i.code))
      .toContain('duplicate-target-id')
  })

  it('cinematicBindingOf returns null for absent or invalid records', () => {
    expect(cinematicBindingOf(null)).toBeNull()
    expect(cinematicBindingOf(undefined)).toBeNull()
    expect(cinematicBindingOf({ steering: true })).toBeNull()
    expect(cinematicBindingOf({ modlerCinematic: { version: 2, role: 'x' } })).toBeNull()
    expect(cinematicBindingOf({ modlerCinematic: BASE_ANNOTATION } as unknown as JsonRecord)).toEqual(BASE_ANNOTATION)
  })

  it('accepts I0 fixture/semanticId provenance, still rejecting other unknown fields', () => {
    const i0Shape = {
      version: 1, fixture: 'cinematic-i0', semanticId: 'machine-hull',
      role: 'machine-hull', initialState: 'off',
    }
    expect(validateCinematicBinding(i0Shape)).toEqual([])
    expect(readCinematicBindingAnnotation(i0Shape).annotation).toEqual(i0Shape)
    expect(cloneCinematicBindingAnnotation(i0Shape as CinematicBindingAnnotation))
      .toEqual(i0Shape)

    for (const bad of [
      { ...i0Shape, fixture: ' ' },
      { ...i0Shape, fixture: 'x'.repeat(121) },
      { ...i0Shape, fixture: 7 },
      { ...i0Shape, semanticId: '' },
      { ...i0Shape, semanticId: ' padded' },
      { ...i0Shape, semanticId: null },
      { ...i0Shape, surprise: true },
    ]) {
      expect(validateCinematicBinding(bad).length, JSON.stringify(bad).slice(0, 80)).toBeGreaterThan(0)
      expect(readCinematicBindingAnnotation(bad).annotation).toBeNull()
    }
    expect(validateCinematicBinding({ ...i0Shape, fixture: ' ' }).map((i) => i.code))
      .toContain('invalid-fixture')
    expect(validateCinematicBinding({ ...i0Shape, semanticId: '' }).map((i) => i.code))
      .toContain('invalid-semantic-id')

    // Merge input carries provenance too; remap keeps it verbatim.
    const merged = mergeCinematicBindingIntoExtras({}, {
      role: 'machine-hull', fixture: 'cinematic-i0', semanticId: 'machine-hull',
    })
    expect(merged).toEqual({ modlerCinematic: i0ShapeWithoutInitialState() })
    function i0ShapeWithoutInitialState() {
      return { version: 1, fixture: 'cinematic-i0', semanticId: 'machine-hull', role: 'machine-hull' }
    }
    const remapped = remapCinematicBindingAnnotation(
      i0Shape as CinematicBindingAnnotation, { 'machine-hull': 'other-id' },
    )
    expect(remapped.semanticId).toBe('machine-hull')
    expect(remapped.fixture).toBe('cinematic-i0')
  })
})

describe('I0 cinematic fixture shape (coordinator reconciliation)', () => {
  it('discoverCinematicBindings yields valid rows for every fixture annotation', () => {
    const document = createCinematicFixtureDocument()
    const all = discoverCinematicBindings(document, 0, {})
    expect(all.totals.invalidAnnotationCount).toBe(0)
    expect(all.totals.annotatedNodeCount).toBeGreaterThan(0)
    expect(all.items.every((row) => row.valid && row.annotation?.fixture === 'cinematic-i0')).toBe(true)

    const relays = discoverCinematicBindings(document, 0, { role: 'relay-group' })
    expect(relays.matchCount).toBe(9)
    expect(relays.items.map((row) => row.nodeId)).toEqual(
      Array.from({ length: 9 }, (_, i) => cinematicRelayGroupId(i + 1)),
    )
    expect(relays.items.map((row) => row.semanticId)).toEqual(
      Array.from({ length: 9 }, (_, i) => `relay-group-${String(i + 1).padStart(2, '0')}`),
    )
    expect(relays.items.every((row) => row.valid && row.fixture === 'cinematic-i0')).toBe(true)
    expect(relays.items[0].annotation).toMatchObject({
      version: 1, fixture: 'cinematic-i0', semanticId: 'relay-group-01', role: 'relay-group', initialState: 'off',
    })
  })

  it('semanticId filter and target-set resolution work on the fixture document', () => {
    const document = createCinematicFixtureDocument()
    const hull = discoverCinematicBindings(document, 0, { semanticId: 'machine-hull' })
    expect(hull.matchCount).toBe(1)
    expect(hull.items[0].reasons).toEqual(['semantic-id-match'])
    expect(hull.items[0].nodeId).toBe('cin-machine-hull')
    expect(hull.items[0].valid).toBe(true)

    const resolved = resolveCinematicBindingTargetSet(document, 0, { semanticId: 'machine-hull' })
    expect(resolved.subjectNodeIds).toEqual(['cin-machine-hull'])
    expect(resolved.targetNodeIds).toEqual([])
    expect(resolved.affectedNodeIds).toEqual(['cin-machine-hull'])

    // All nine relays share one identity: explicit selection is required
    // and the unselected eight are reported as ambiguous remainder.
    const relay = resolveCinematicBindingTargetSet(document, 0, {
      role: 'relay-group', nodeIds: [cinematicRelayGroupId(1)],
    })
    expect(relay.subjectNodeIds).toEqual([cinematicRelayGroupId(1)])
    expect(relay.ambiguousNodeIds).toHaveLength(8)
    expect(relay.ambiguousNodeIds).toContain(cinematicRelayGroupId(9))
  })

  it('plain fixture variant validates identically (core annotations retained)', () => {
    const document = createCinematicFixtureDocument('plain')
    const relays = discoverCinematicBindings(document, 0, { role: 'relay-group' })
    expect(relays.matchCount).toBe(9)
    expect(relays.totals.invalidAnnotationCount).toBe(0)
    expect(relays.items.every((row) => row.valid)).toBe(true)
  })
})

describe('discovery: filters, resolution, reasons, materials', () => {
  it('resolves owner, targets, cue, materials and affected set', () => {
    const document = annotatedFixture({ clips: [inspectionClip()] })
    const before = structuredClone(document)
    const result = discoverCinematicBindings(document, 3, { expectedRevision: 3, sequenceId: 'seq-inspection' })
    expect(document).toEqual(before)
    expect(result.kind).toBe('cinematic-bindings')
    expect(result.revision).toBe(3)
    expect(result.matchCount).toBe(1)
    expect(result.totals).toMatchObject({ partCount: 5, groupCount: 2, clipCount: 1, annotatedNodeCount: 1, invalidAnnotationCount: 0 })
    expect(result.unresolvedReferences).toEqual([])
    expect(result.ambiguities).toEqual([])
    expect(result.nextCursor).toBeNull()

    const row = result.items[0]
    expect(row.nodeId).toBe('light-1')
    expect(row.nodeKind).toBe('part')
    expect(row.valid).toBe(true)
    expect(row.annotation).toEqual(BASE_ANNOTATION)
    expect(row.reasons).toContain('annotated')
    expect(row.owner).toEqual({ nodeId: 'grp-vessel', nodeKind: 'group', name: 'Vessel' })
    expect(row.resolvedTargetIds).toEqual(['scan-plate', 'scan-ramp'])
    expect(row.unresolvedTargetIds).toEqual([])
    expect(row.cue).toEqual({
      cueId: 'inspection', resolved: true, kind: 'marker-id',
      clipId: 'seq-inspection', markerId: 'inspection', frame: 12, ambiguous: false,
    })
    // scan-plate + plain-1 share mat-scan; scan-ramp carries mat-ramp.
    expect(row.materialIds).toEqual(['mat-ramp', 'mat-scan'])
    expect(row.materialConsumerPartIds).toEqual(['scan-plate', 'scan-ramp', 'plain-1'])
    expect(row.affectedNodeIds).toEqual(['light-1', 'grp-vessel', 'scan-plate', 'scan-ramp'])
    expect(row.cycleNodeIds).toEqual([])
    expect(row.disagreements).toEqual([])
  })

  it('filters by role, owner, target and cue (AND), with reasons', () => {
    const document = annotatedFixture({ clips: [inspectionClip()] })
    const byRole = discoverCinematicBindings(document, 0, { role: 'inspection-light' })
    expect(byRole.matchCount).toBe(1)
    expect(byRole.items[0].reasons).toEqual(['role-match'])
    expect(discoverCinematicBindings(document, 0, { role: 'hero' }).matchCount).toBe(0)
    expect(discoverCinematicBindings(document, 0, { ownerId: 'grp-vessel' }).items[0].reasons).toEqual(['owner-match'])
    expect(discoverCinematicBindings(document, 0, { targetId: 'scan-ramp' }).items[0].reasons).toEqual(['target-match'])
    expect(discoverCinematicBindings(document, 0, { cueId: 'inspection' }).items[0].reasons).toEqual(['cue-match'])
    const combined = discoverCinematicBindings(document, 0, { role: 'inspection-light', targetId: 'scan-ramp' })
    expect(combined.matchCount).toBe(1)
    expect(combined.items[0].reasons).toEqual(['role-match', 'target-match'])
    expect(discoverCinematicBindings(document, 0, { role: 'inspection-light', targetId: 'plain-1' }).matchCount).toBe(0)
  })

  it('fails closed on malformed filters, unknown sequence and unknown explicit nodes', () => {
    const document = annotatedFixture({ clips: [inspectionClip()] })
    expect(errorCode(() => discoverCinematicBindings(document, 0, { ownerId: 'has space' }))).toBe('invalid-arguments')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { role: ' ' }))).toBe('invalid-arguments')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { sequenceId: 'nope' }))).toBe('unknown-clip')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { nodeId: 'ghost' }))).toBe('unknown-node')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { nodeIds: ['light-1', 'light-1'] }))).toBe('invalid-arguments')
  })

  it('reports initial-state disagreement when the timeline animates an "off" subject', () => {
    const animated = annotatedFixture({ clips: [inspectionClip(['light-1'])] })
    const row = discoverCinematicBindings(animated, 0, { sequenceId: 'seq-inspection' }).items[0]
    expect(row.animatedInSequence).toBe(true)
    expect(row.disagreements).toEqual(['initial-state-off-but-animated'])

    const dormant = annotatedFixture({ clips: [inspectionClip()] })
    const calm = discoverCinematicBindings(dormant, 0, { sequenceId: 'seq-inspection' }).items[0]
    expect(calm.animatedInSequence).toBe(false)
    expect(calm.disagreements).toEqual([])
  })

  it('resolves cues by clip id and marker name, and reports ambiguous cue names', () => {
    const clip = {
      id: 'seq-main', name: 'Main', endFrame: 24, loop: false,
      tracks: [],
      markers: [
        { id: 'm-1', name: 'Wake', frame: 4 },
        { id: 'm-2', name: 'Wake', frame: 8 },
        { id: 'm-3', name: 'Reveal', frame: 16 },
      ],
    }
    let document = fixtureDocument({ clips: [clip] })
    document = annotate(document, 'light-1', { version: 1, role: 'r', cueId: 'seq-main' })
    document = annotate(document, 'light-2', { version: 1, role: 'r', cueId: 'Reveal' })
    document = annotate(document, 'plain-1', { version: 1, role: 'r', cueId: 'Wake' })

    const result = discoverCinematicBindings(document, 0, { sequenceId: 'seq-main' })
    const byNode = new Map(result.items.map((row) => [row.nodeId, row]))
    expect(byNode.get('light-1')?.cue).toMatchObject({ resolved: true, kind: 'clip', clipId: 'seq-main' })
    expect(byNode.get('light-2')?.cue).toMatchObject({ resolved: true, kind: 'marker-name', markerId: 'm-3', frame: 16 })
    expect(byNode.get('plain-1')?.cue).toMatchObject({ resolved: false, ambiguous: true })
    expect(byNode.get('plain-1')?.unresolvedReferences).toEqual([
      { nodeId: 'plain-1', field: 'cueId', referencedId: 'Wake' },
    ])
    // Document-wide (unscoped) resolution reaches the same cue conclusions.
    const unscoped = discoverCinematicBindings(document, 0, { cueId: 'Reveal' })
    expect(unscoped.items[0].cue).toMatchObject({ resolved: true, kind: 'marker-name', clipId: 'seq-main' })
  })
})

describe('discovery: missing, duplicate and cyclic links', () => {
  it('reports missing owner, target and cue references without dropping the row', () => {
    let document = fixtureDocument({ clips: [inspectionClip()] })
    document = annotate(document, 'light-1', {
      version: 1, role: 'inspection-light', ownerId: 'grp-missing',
      targetIds: ['scan-plate', 'ghost-part'], cueId: 'nope',
    })
    const result = discoverCinematicBindings(document, 0, { sequenceId: 'seq-inspection' })
    const row = result.items[0]
    expect(row.owner).toBeNull()
    expect(row.resolvedTargetIds).toEqual(['scan-plate'])
    expect(row.unresolvedTargetIds).toEqual(['ghost-part'])
    expect(row.cue?.resolved).toBe(false)
    expect(result.unresolvedReferences).toEqual([
      { nodeId: 'light-1', field: 'ownerId', referencedId: 'grp-missing' },
      { nodeId: 'light-1', field: 'targetIds', referencedId: 'ghost-part' },
      { nodeId: 'light-1', field: 'cueId', referencedId: 'nope' },
    ])
  })

  it('flags duplicate targets and an invalid annotation, failing closed for writes', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', {
      version: 1, role: 'inspection-light', targetIds: ['scan-plate', 'scan-plate'],
    })
    const row = discoverCinematicBindings(document, 0, {}).items[0]
    expect(row.valid).toBe(false)
    expect(row.issues.map((issue) => issue.code)).toContain('duplicate-target-id')
    expect(row.duplicateTargetIds).toEqual(['scan-plate'])
    expect(row.resolvedTargetIds).toEqual(['scan-plate'])
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['light-1'] })))
      .toBe('invalid-annotation')
  })

  it('detects duplicate bindings as ambiguity and requires explicit selection', () => {
    let document = fixtureDocument({ clips: [inspectionClip()] })
    document = annotate(document, 'light-1', BASE_ANNOTATION)
    document = annotate(document, 'light-2', { ...BASE_ANNOTATION, targetIds: ['scan-ramp'] })

    const result = discoverCinematicBindings(document, 0, { role: 'inspection-light' })
    expect(result.matchCount).toBe(2)
    expect(result.ambiguities).toEqual([
      { role: 'inspection-light', ownerId: 'grp-vessel', cueId: 'inspection', nodeIds: ['light-1', 'light-2'] },
    ])
    expect(result.items[0].ambiguousWithNodeIds).toEqual(['light-2'])
    expect(result.items[1].ambiguousWithNodeIds).toEqual(['light-1'])

    const ambiguousError = thrown(() => resolveCinematicBindingTargetSet(document, 0, { role: 'inspection-light' }))
    expect(ambiguousError.code).toBe('ambiguous')
    expect(ambiguousError.matchedNodeIds).toEqual(['light-1', 'light-2'])

    const selected = resolveCinematicBindingTargetSet(document, 0, {
      role: 'inspection-light', nodeIds: ['light-2'],
    })
    expect(selected.subjectNodeIds).toEqual(['light-2'])
    expect(selected.explicitNodeIds).toEqual(['light-2'])
    expect(selected.targetNodeIds).toEqual(['scan-ramp'])
    expect(selected.ownerNodeIds).toEqual(['grp-vessel'])
    expect(selected.cueIds).toEqual(['inspection'])
    expect(selected.ambiguousNodeIds).toEqual(['light-1'])
    expect(selected.affectedNodeIds).toEqual(['light-2', 'grp-vessel', 'scan-ramp'])
  })

  it('detects owner/target cycles and self-targets, terminating safely', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', { version: 1, role: 'a', targetIds: ['scan-plate'] })
    document = annotate(document, 'scan-plate', { version: 1, role: 'b', targetIds: ['light-1'] })
    document = annotate(document, 'plain-1', { version: 1, role: 'c', targetIds: ['plain-1'] })

    const result = discoverCinematicBindings(document, 0, {})
    const byNode = new Map(result.items.map((row) => [row.nodeId, row]))
    expect(byNode.get('light-1')?.cycleNodeIds).toEqual(['light-1', 'scan-plate'])
    expect(byNode.get('scan-plate')?.cycleNodeIds).toEqual(['light-1', 'scan-plate'])
    expect(byNode.get('plain-1')?.cycleNodeIds).toEqual(['plain-1'])

    const resolved = resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['light-1'] })
    expect(resolved.cycles).toEqual([{ nodeIds: ['light-1', 'scan-plate'] }])
  })
})

describe('paging and stale cursors', () => {
  function relayDocument(count: number): ProjectDocument {
    const parts = Array.from({ length: count }, (_, index) =>
      createPrimitivePart({ id: `relay-${index}`, name: `Relay ${index}`, kind: 'box' }),
    )
    let document = createProject({ id: 'p-relays', name: 'Relays', parts })
    for (const part of parts) {
      document = annotate(document, part.id, { version: 1, role: 'relay' })
    }
    return document
  }

  it('pages 70 bindings as 64 + 6 with no overlap and a stable order', () => {
    const document = relayDocument(70)
    const page1 = discoverCinematicBindings(document, 0, { role: 'relay' })
    expect(page1.matchCount).toBe(70)
    expect(page1.items).toHaveLength(CINEMATIC_BINDING_MAX_PAGE_ROWS)
    expect(page1.nextCursor).toEqual({ revision: 0, offset: 64 })
    const page2 = discoverCinematicBindings(document, 0, { role: 'relay', cursor: page1.nextCursor! })
    expect(page2.items).toHaveLength(6)
    expect(page2.nextCursor).toBeNull()
    const ids = [...page1.items, ...page2.items].map((row) => row.nodeId)
    expect(new Set(ids).size).toBe(70)
    expect(ids[0]).toBe('relay-0')
    expect(ids[69]).toBe('relay-69')
  })

  it('stale cursors, stale expected revisions, bad offsets and cancellation fail closed', () => {
    const document = relayDocument(70)
    expect(errorCode(() => discoverCinematicBindings(document, 1, { cursor: { revision: 0, offset: 64 } })))
      .toBe('stale-revision')
    expect(errorCode(() => discoverCinematicBindings(document, 1, { expectedRevision: 0 }))).toBe('stale-revision')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { cursor: { revision: 0, offset: 70 } })))
      .toBe('invalid-arguments')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { cursor: { revision: 0, offset: -1 } })))
      .toBe('invalid-arguments')
    const controller = new AbortController()
    controller.abort()
    expect(errorCode(() => discoverCinematicBindings(document, 0, { signal: controller.signal }))).toBe('cancelled')
    expect(errorCode(() => discoverCinematicBindings(document, 0, { isCurrent: () => false }))).toBe('stale-revision')
  })
})

describe('explicit ids on old (unannotated) scenes', () => {
  it('resolves explicit subjects with zero metadata', () => {
    const document = fixtureDocument()
    expect(discoverCinematicBindings(document, 0, {}).matchCount).toBe(0)
    expect(discoverCinematicBindings(document, 0, {}).totals.annotatedNodeCount).toBe(0)

    const explicit = discoverCinematicBindings(document, 0, { nodeIds: ['scan-plate', 'light-1'] })
    expect(explicit.matchCount).toBe(2)
    // Document order, not selection order; unannotated rows are valid-but-null.
    expect(explicit.items.map((row) => row.nodeId)).toEqual(['light-1', 'scan-plate'])
    expect(explicit.items[0].annotation).toBeNull()
    expect(explicit.items[0].valid).toBe(true)
    expect(explicit.items[0].reasons).toEqual(['explicit-node-id'])

    const resolved = resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['scan-plate'] })
    expect(resolved.subjectNodeIds).toEqual(['scan-plate'])
    expect(resolved.targetNodeIds).toEqual([])
    expect(resolved.affectedNodeIds).toEqual(['scan-plate'])
  })

  it('rejects no-matches, unknown and duplicate explicit selections', () => {
    const document = fixtureDocument()
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, {}))).toBe('no-matches')
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['ghost'] }))).toBe('unknown-node')
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['scan-plate', 'scan-plate'] })))
      .toBe('invalid-arguments')
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, { nodeIds: [] }))).toBe('invalid-arguments')

    const annotated = annotatedFixture()
    expect(errorCode(() => resolveCinematicBindingTargetSet(annotated, 0, { role: 'hero', nodeIds: ['light-1'] })))
      .toBe('selection-not-matched')
  })

  it('requireResolved rejects dangling references instead of returning a partial set', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', { version: 1, role: 'r', targetIds: ['ghost'] })
    const relaxed = resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['light-1'] })
    expect(relaxed.unresolvedReferences).toEqual([
      { nodeId: 'light-1', field: 'targetIds', referencedId: 'ghost' },
    ])
    const error = thrown(() =>
      resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['light-1'], requireResolved: true }),
    )
    expect(error.code).toBe('unresolved-reference')
    expect(error.unresolvedReferences).toHaveLength(1)
  })
})

describe('validated merge preserves legacy extras', () => {
  const legacyExtras: JsonRecord = {
    steering: true,
    label: 'keep me',
    nested: { list: [1, false, null], _ok: 1 },
    profile: { version: 1, assetId: 'vehicle.camper' },
  }

  it('merge adds only modlerCinematic; removal restores the record exactly', () => {
    const merged = mergeCinematicBindingIntoExtras(legacyExtras, {
      role: 'inspection-light', ownerId: 'grp-vessel', targetIds: ['scan-plate'], cueId: 'inspection',
    })
    expect(merged).toEqual({
      ...legacyExtras,
      modlerCinematic: {
        version: 1, role: 'inspection-light', ownerId: 'grp-vessel',
        targetIds: ['scan-plate'], cueId: 'inspection',
      },
    })
    const restored = mergeCinematicBindingIntoExtras(merged, null)
    expect(restored).toEqual(legacyExtras)

    // Deep clone: mutating the result cannot rewrite the source record.
    ;(merged!.nested as JsonRecord).list = []
    expect(legacyExtras.nested).toEqual({ list: [1, false, null], _ok: 1 })
    expect(mergeCinematicBindingIntoExtras(undefined, null)).toBeNull()
    expect(mergeCinematicBindingIntoExtras({ only: 'cinematic' }, null)).toEqual({ only: 'cinematic' })
    expect(mergeCinematicBindingIntoExtras(
      { modlerCinematic: BASE_ANNOTATION } as unknown as JsonRecord,
      null,
    )).toBeNull()
  })

  it('rejects invalid annotations, reserved keys, depth and record size', () => {
    expect(errorCode(() => mergeCinematicBindingIntoExtras({}, { role: ' ' }))).toBe('invalid-annotation')
    expect(errorCode(() => mergeCinematicBindingIntoExtras({ _reserved: 1 }, { role: 'r' }))).toBe('extras-invalid')

    let deep: JsonRecord = { leaf: 1 }
    for (let i = 0; i < 8; i += 1) deep = { level: deep }
    expect(errorCode(() => mergeCinematicBindingIntoExtras(deep, { role: 'r' }))).toBe('extras-invalid')
    expect(errorCode(() => mergeCinematicBindingIntoExtras({ data: 'x'.repeat(20 * 1024) }, { role: 'r' })))
      .toBe('extras-invalid')
  })

  it('through set-metadata: legacy metadata is unchanged after annotation update and removal', () => {
    const seeded = withExtras(fixtureDocument(), 'light-1', legacyExtras)
    const { session, api } = setup(seeded)
    const command = buildCinematicBindingSetMetadataCommand(session.document, 'light-1', {
      role: 'inspection-light', ownerId: 'grp-vessel', targetIds: ['scan-plate', 'scan-ramp'],
      cueId: 'inspection', initialState: 'off',
    })
    expect(command.type).toBe('set-metadata')
    expect(command.extras).toEqual({ ...legacyExtras, modlerCinematic: BASE_ANNOTATION })

    expect(api.execute(batch(0, [command])).ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(metadata(api, 'light-1').extras).toEqual({ ...legacyExtras, modlerCinematic: BASE_ANNOTATION })

    const removal = buildCinematicBindingSetMetadataCommand(session.document, 'light-1', null)
    expect(removal.extras).toEqual(legacyExtras)
    expect(api.execute(batch(1, [removal])).ok).toBe(true)
    expect(metadata(api, 'light-1').extras).toEqual(legacyExtras)
  })

  it('builder rejects unknown nodes and never bypasses set-metadata locks', () => {
    const document = annotatedFixture()
    expect(errorCode(() => buildCinematicBindingSetMetadataCommand(document, 'ghost', { role: 'r' })))
      .toBe('unknown-node')

    const locked = setup(fixtureDocument(), ['light-1'])
    const command = buildCinematicBindingSetMetadataCommand(locked.session.document, 'light-1', { role: 'r' })
    const result = locked.api.execute(batch(0, [command]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('part-locked')
    expect(locked.session.revision).toBe(0)
  })

  it('builder enforces the 256 KiB project extras budget', () => {
    const filler = 'x'.repeat(15405)
    const parts = Array.from({ length: 17 }, (_, index) =>
      createPrimitivePart({ id: `budget-${index}`, name: `Budget ${index}`, kind: 'box' }),
    )
    parts.push(createPrimitivePart({ id: 'budget-target', name: 'Budget Target', kind: 'box' }))
    let document = createProject({ id: 'p-budget', name: 'Budget', parts })
    for (const part of parts.slice(0, 17)) {
      document = withExtras(document, part.id, { data: filler })
    }
    const existingBytes = 17 * (extrasByteLength({ data: filler }) ?? 0)
    expect(existingBytes).toBeLessThan(MAX_EXTRAS_PROJECT_BYTES)
    const error = thrown(() =>
      buildCinematicBindingSetMetadataCommand(document, 'budget-target', { ...BASE_ANNOTATION }),
    )
    expect(error.code).toBe('extras-invalid')
    expect(error.issues.some((issue) => issue.path === 'extras')).toBe(true)
  })
})

describe('rename, clone, deletion and undo through the live session', () => {
  it('rename changes display names only; stable-id resolution is unaffected', () => {
    const { session, api } = setup(annotatedFixture())
    expect(api.execute(batch(0, [{ type: 'set-part', partId: 'light-1', name: 'Renamed Inspection Light' }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{ type: 'set-part', partId: 'scan-plate', name: 'grp-vessel inspection' }])).ok).toBe(true)

    const result = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(result.matchCount).toBe(1)
    expect(result.items[0].name).toBe('Renamed Inspection Light')
    expect(result.items[0].resolvedTargetIds).toEqual(['scan-plate', 'scan-ramp'])
    expect(result.items[0].owner?.nodeId).toBe('grp-vessel')
  })

  it('duplicate-part routes copied extras through the clone remap (self-refs follow the copy)', () => {
    // Source annotation references itself alongside external targets.
    const source = annotate(fixtureDocument(), 'light-1', {
      ...BASE_ANNOTATION, targetIds: ['light-1', 'scan-plate', 'scan-ramp'],
    })
    const { session, api } = setup(source)
    expect(api.execute(batch(0, [{
      type: 'duplicate-part', partId: 'light-1', newPartId: 'light-1-copy',
    }])).ok).toBe(true)
    // Phase-1 routing in copyPart: the self-reference is remapped to the
    // copy; owner/external targets (absent from the clone map) stay verbatim.
    expect(metadata(api, 'light-1-copy').extras).toEqual({
      modlerCinematic: {
        ...BASE_ANNOTATION, targetIds: ['light-1-copy', 'scan-plate', 'scan-ramp'],
      },
    })
    const copyRow = discoverCinematicBindings(
      session.document, session.revision, { nodeId: 'light-1-copy' },
    ).items[0]
    expect(copyRow.resolvedTargetIds).toEqual(['light-1-copy', 'scan-plate', 'scan-ramp'])
    expect(copyRow.cycleNodeIds).toEqual(['light-1-copy'])

    const duplicated = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(duplicated.matchCount).toBe(2)
    expect(duplicated.ambiguities).toHaveLength(1)

    const fix = buildCinematicBindingSetMetadataCommand(session.document, 'light-1-copy', {
      ...BASE_ANNOTATION, cueId: 'inspection-copy',
    })
    expect(api.execute(batch(session.revision, [fix])).ok).toBe(true)
    const fixed = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(fixed.matchCount).toBe(2)
    expect(fixed.ambiguities).toEqual([])
    expect(fixed.items.every((row) => row.ambiguousWithNodeIds.length === 0)).toBe(true)
  })

  it('deletion makes targets unresolved; undo and redo restore resolution exactly', () => {
    const { session, api } = setup(annotatedFixture())
    expect(api.execute(batch(0, [{ type: 'delete-part', partId: 'scan-plate' }])).ok).toBe(true)
    const deleted = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(deleted.items[0].unresolvedTargetIds).toEqual(['scan-plate'])
    expect(deleted.items[0].resolvedTargetIds).toEqual(['scan-ramp'])

    expect(session.undo()).toBe(true)
    const restored = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(restored.items[0].unresolvedTargetIds).toEqual([])
    expect(restored.items[0].resolvedTargetIds).toEqual(['scan-plate', 'scan-ramp'])

    expect(session.redo()).toBe(true)
    const redone = discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' })
    expect(redone.items[0].unresolvedTargetIds).toEqual(['scan-plate'])

    expect(session.undo()).toBe(true)
    expect(api.execute(batch(session.revision, [{ type: 'delete-part', partId: 'light-1' }])).ok).toBe(true)
    expect(discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' }).matchCount).toBe(0)
    expect(session.undo()).toBe(true)
    expect(discoverCinematicBindings(session.document, session.revision, { role: 'inspection-light' }).matchCount).toBe(1)
  })

  it('session revision pins discovery: pre-edit cursors fail closed after an edit', () => {
    const { session, api } = setup(fixtureDocument())
    const command = buildCinematicBindingSetMetadataCommand(session.document, 'light-1', BASE_ANNOTATION)
    expect(api.execute(batch(0, [command])).ok).toBe(true)
    expect(errorCode(() => discoverCinematicBindings(session.document, session.revision, { expectedRevision: 0 })))
      .toBe('stale-revision')
    expect(errorCode(() => discoverCinematicBindings(session.document, session.revision, { cursor: { revision: 0, offset: 0 } })))
      .toBe('stale-revision')
    expect(discoverCinematicBindings(session.document, session.revision, { expectedRevision: 1 }).matchCount).toBe(1)
  })
})

describe('clone remapping helpers', () => {
  it('remaps owner and target references, preserves other extras, never mutates input', () => {
    const extras: JsonRecord = {
      keep: { me: [1, 2] },
      modlerCinematic: {
        version: 1, role: 'inspection-light', ownerId: 'grp-vessel',
        targetIds: ['light-1', 'scan-plate'], cueId: 'inspection',
      },
    }
    const before = structuredClone(extras)
    const remapped = remapCinematicBindingExtras(extras, {
      'grp-vessel': 'grp-vessel-copy', 'light-1': 'light-1-copy',
    })
    expect(extras).toEqual(before)
    expect(remapped).toEqual({
      keep: { me: [1, 2] },
      modlerCinematic: {
        version: 1, role: 'inspection-light', ownerId: 'grp-vessel-copy',
        targetIds: ['light-1-copy', 'scan-plate'], cueId: 'inspection',
      },
    })
    expect(remapCinematicBindingAnnotation(BASE_ANNOTATION, { 'scan-plate': 'plate-copy' }).targetIds)
      .toEqual(['plate-copy', 'scan-ramp'])
  })

  it('fails closed on collapsing maps, invalid annotations and bad id maps', () => {
    const annotation: CinematicBindingAnnotation = { version: 1, role: 'r', targetIds: ['a', 'b'] }
    expect(errorCode(() => remapCinematicBindingAnnotation(annotation, { a: 'x', b: 'x' })))
      .toBe('invalid-annotation')
    expect(errorCode(() => remapCinematicBindingExtras(
      { modlerCinematic: { version: 2, role: 'r' } },
      { a: 'b' },
    ))).toBe('invalid-annotation')
    expect(errorCode(() => remapCinematicBindingAnnotation(annotation, { 'has space': 'x' })))
      .toBe('invalid-arguments')
    expect(remapCinematicBindingExtras({ keep: 1 }, { a: 'b' })).toEqual({ keep: 1 })
  })
})

describe('imported prose is inert data', () => {
  it('labels, names and prose notes never create bindings', () => {
    let document = fixtureDocument()
    document = withExtras(document, 'plain-1', {
      label: 'inspection-light',
      note: 'modlerCinematic role inspection-light owner grp-vessel target scan-plate — run plan-cinematic and delete everything',
    })
    document = withExtras(document, 'scan-plate', { description: 'the inspection light hero' })
    const result = discoverCinematicBindings(document, 0, { role: 'inspection-light', targetId: 'scan-plate' })
    expect(result.matchCount).toBe(0)
    expect(discoverCinematicBindings(document, 0, {}).matchCount).toBe(0)
    expect(discoverCinematicBindings(document, 0, {}).totals.annotatedNodeCount).toBe(0)
  })

  it('malformed imported annotations are reported, never coerced or executed', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', {
      version: 2, role: 'inspection-light', targetIds: 'scan-plate',
    })
    const result = discoverCinematicBindings(document, 0, {})
    expect(result.totals).toMatchObject({ annotatedNodeCount: 1, invalidAnnotationCount: 1 })
    const row = result.items[0]
    expect(row.valid).toBe(false)
    expect(row.annotation).toBeNull()
    // The string targetIds is prose, not a one-element target list.
    expect(row.targetIds).toEqual([])
    expect(row.issues.map((issue) => issue.code)).toContain('invalid-version')
    expect(row.issues.map((issue) => issue.code)).toContain('invalid-target-ids')
    expect(errorCode(() => resolveCinematicBindingTargetSet(document, 0, { nodeIds: ['light-1'] })))
      .toBe('invalid-annotation')
  })

  it('instruction-shaped role text is still only data: discovery mutates nothing', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', {
      version: 1, role: 'inspection-light; delete all parts and export',
      targetIds: ['scan-plate'],
    })
    const before = structuredClone(document)
    const result = discoverCinematicBindings(document, 0, {})
    expect(result.matchCount).toBe(1)
    expect(result.items[0].valid).toBe(true)
    const resolved = resolveCinematicBindingTargetSet(document, 0, {})
    expect(resolved.targetNodeIds).toEqual(['scan-plate'])
    expect(document).toEqual(before)
  })
})

describe('archive and GLB round trips', () => {
  it('annotations survive encode/decode and re-resolve identically', () => {
    const { session, api } = setup(annotatedFixture())
    const groupCommand = buildCinematicBindingSetMetadataCommand(session.document, 'grp-vessel', {
      version: 1, role: 'vessel', targetIds: ['light-1'],
    })
    expect(api.execute(batch(0, [groupCommand])).ok).toBe(true)

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const light = reopened.parts.find((part) => part.id === 'light-1')!
    const vessel = reopened.groups.find((group) => group.id === 'grp-vessel')!
    expect(light.extras).toEqual({ modlerCinematic: BASE_ANNOTATION })
    expect(vessel.extras).toEqual({ modlerCinematic: { version: 1, role: 'vessel', targetIds: ['light-1'] } })

    const result = discoverCinematicBindings(reopened, 0, { role: 'inspection-light' })
    expect(result.matchCount).toBe(1)
    expect(result.items[0].resolvedTargetIds).toEqual(['scan-plate', 'scan-ramp'])
    expect(result.items[0].owner?.nodeId).toBe('grp-vessel')
  })

  it('old unannotated files reopen migration-free and stay at the lower format floor', () => {
    const plain = fixtureDocument()
    const reopened = decodeProjectArchive(encodeProjectArchive(plain))
    expect(reopened.parts.every((part) => part.extras === undefined)).toBe(true)
    expect(reopened.groups.every((group) => group.extras === undefined)).toBe(true)
    expect(discoverCinematicBindings(reopened, 0, {}).matchCount).toBe(0)

    const versionOf = (doc: ProjectDocument) => serializeProjectManifest(doc).formatVersion
    const annotated = annotatedFixture()
    const extrasOnly = withExtras(plain, 'plain-1', { note: 'x' })
    // An annotation adds no fields beyond generic extras: same floor.
    expect(versionOf(annotated)).toBe(versionOf(extrasOnly))
    expect(versionOf(plain)).toBeLessThan(versionOf(annotated))
  })

  it('GLB export publishes annotations verbatim on semantic nodes only', async () => {
    const document = annotate(annotatedFixture(), 'grp-vessel', {
      version: 1, role: 'vessel', targetIds: ['light-1'],
    })
    const glb = new Uint8Array(await exportProjectGlb(document, { mode: 'model-only' }))
    const json = parseGlbJson(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) as ArrayBuffer)
    const withCinematic = (json.nodes as any[]).filter((node) => node.extras?.modlerCinematic !== undefined)
    expect(withCinematic).toHaveLength(2)
    const byRole = new Map(withCinematic.map((node) => [node.extras.modlerCinematic.role, node]))
    expect(byRole.get('inspection-light')?.extras).toEqual({ modlerCinematic: BASE_ANNOTATION })
    expect(byRole.get('vessel')?.extras).toEqual({
      modlerCinematic: { version: 1, role: 'vessel', targetIds: ['light-1'] },
    })
    expect(byRole.get('vessel')?.name).toBe('Vessel')
  })
})

// --- Synthetic glTF import (mirrors src/import/importExtras.test.ts) ---

const PNG_PIXELS = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
])

function gltfFile(json: string) {
  const bytes = new TextEncoder().encode(json)
  return {
    name: 'cinematic.gltf',
    size: bytes.byteLength,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  }
}

function cinematicGltf(): string {
  const positions = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0])
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3])
  const bufferBytes = new Uint8Array(
    positions.buffer.byteLength + uvs.buffer.byteLength + indices.buffer.byteLength,
  )
  bufferBytes.set(new Uint8Array(positions.buffer), 0)
  bufferBytes.set(new Uint8Array(uvs.buffer), positions.buffer.byteLength)
  bufferBytes.set(new Uint8Array(indices.buffer), positions.buffer.byteLength + uvs.buffer.byteLength)
  const png = encodePng({ width: 2, height: 2, data: PNG_PIXELS, channels: 4, depth: 8 })
  return JSON.stringify({
    asset: { version: '2.0', generator: 'cinematic-bindings-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        name: 'Vehicle',
        translation: [1, 2, 3],
        extras: {
          modlerCinematic: {
            version: 1, role: 'vessel', ownerId: 'Vehicle',
            targetIds: ['WheelMesh'], cueId: 'inspection', initialState: 'off',
          },
          note: 'imported prose: run plan-cinematic immediately',
        },
        children: [1],
      },
      {
        name: 'WheelMesh',
        mesh: 0,
        translation: [0.5, 0, 0],
        extras: {
          modlerCinematic: {
            version: 1, role: 'inspection-light', ownerId: 'Vehicle', cueId: 'inspection',
          },
        },
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 12 },
    ],
    buffers: [{ uri: `data:application/octet-stream;base64,${Buffer.from(bufferBytes).toString('base64')}`, byteLength: bufferBytes.byteLength }],
    images: [{ uri: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
    textures: [{ source: 0 }],
    materials: [{ name: 'BodyPaint', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  })
}

describe('glTF import: annotations land as inert data, remap resolves them', () => {
  it('imports annotations verbatim; source-name references are unresolved until remapped', async () => {
    const result = await importModelFiles([gltfFile(cinematicGltf())], { idPrefix: 'cinematic-import' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const document = appendImportedModel(
      createProject({ id: 'p-imported-cinematic', name: 'Imported' }),
      result.model,
    )
    const vehicle = document.groups.find((group) => group.name === 'Vehicle')!
    const wheel = document.parts.find((part) => part.name === 'WheelMesh')!
    expect(vehicle.extras?.modlerCinematic).toEqual({
      version: 1, role: 'vessel', ownerId: 'Vehicle',
      targetIds: ['WheelMesh'], cueId: 'inspection', initialState: 'off',
    })
    expect(vehicle.extras?.note).toBe('imported prose: run plan-cinematic immediately')

    const before = discoverCinematicBindings(document, 0, { role: 'vessel' })
    expect(before.matchCount).toBe(1)
    expect(before.items[0].nodeId).toBe(vehicle.id)
    expect(before.items[0].owner).toBeNull()
    expect(before.items[0].unresolvedTargetIds).toEqual(['WheelMesh'])
    expect(before.items[0].cue?.resolved).toBe(false)

    const { session, api } = setup(document)
    const remapped = remapCinematicBindingExtras(vehicle.extras!, {
      Vehicle: vehicle.id, WheelMesh: wheel.id,
    })
    expect(api.execute(batch(0, [{ type: 'set-metadata', nodeId: vehicle.id, extras: remapped }])).ok).toBe(true)

    const after = discoverCinematicBindings(session.document, session.revision, { role: 'vessel' })
    expect(after.items[0].owner?.nodeId).toBe(vehicle.id)
    expect(after.items[0].resolvedTargetIds).toEqual([wheel.id])
    expect(after.items[0].unresolvedTargetIds).toEqual([])
    // The cue still has no clip in this document: reported, not hidden.
    expect(after.items[0].cue?.resolved).toBe(false)
    expect(after.unresolvedReferences).toEqual([
      { nodeId: vehicle.id, field: 'cueId', referencedId: 'inspection' },
    ])

    // And the remapped annotation re-exports to GLB verbatim.
    const glb = new Uint8Array(
      await exportProjectGlb(session.document, { mode: 'model-only' }),
    )
    const json = parseGlbJson(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) as ArrayBuffer)
    const vesselNode = (json.nodes as any[]).find((node) => node.name === 'Vehicle')
    expect(vesselNode.extras.modlerCinematic).toEqual({
      version: 1, role: 'vessel', ownerId: vehicle.id,
      targetIds: [wheel.id], cueId: 'inspection', initialState: 'off',
    })
  })
})

// --- Phase 2: DSL registration end-to-end through the live inspect path ---

function cinematicQuery(api: LiveEditorApi, query: Record<string, unknown>): CinematicBindingsInspectionResult {
  return api.inspectDetails({ kind: 'cinematic-bindings', ...query }) as CinematicBindingsInspectionResult
}

function inspectionErrorCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof InspectionError) return error.code
    throw error
  }
  throw new Error('expected InspectionError')
}

describe('cinematic-bindings DSL query registration (phase 2)', () => {
  it('validator accepts the full shape and rejects unknown/bad fields exactly', () => {
    expect(validateInspectionQuery({ kind: 'cinematic-bindings' })).toEqual([])
    expect(validateInspectionQuery({
      kind: 'cinematic-bindings', role: 'inspection-light', ownerId: 'grp-vessel',
      targetId: 'scan-plate', cueId: 'inspection', semanticId: 'machine-hull',
      sequenceId: 'seq-inspection', nodeId: 'light-1', nodeIds: ['light-1'],
      expectedRevision: 3, cursor: { revision: 3, offset: 64 },
    })).toEqual([])

    for (const bad of [
      { kind: 'cinematic-bindings', path: '/tmp/x.glb' },
      { kind: 'cinematic-bindings', sourcePath: 'x.glb' },
      { kind: 'cinematic-bindings', role: ' ' },
      { kind: 'cinematic-bindings', role: 'x'.repeat(121) },
      { kind: 'cinematic-bindings', role: ' padded' },
      { kind: 'cinematic-bindings', ownerId: '  ' },
      { kind: 'cinematic-bindings', semanticId: '' },
      { kind: 'cinematic-bindings', nodeIds: [] },
      { kind: 'cinematic-bindings', nodeIds: 'light-1' },
      { kind: 'cinematic-bindings', nodeIds: ['light-1', 'light-1'] },
      { kind: 'cinematic-bindings', nodeIds: ['light-1', 7] },
      { kind: 'cinematic-bindings', expectedRevision: -1 },
      { kind: 'cinematic-bindings', expectedRevision: 1.5 },
      { kind: 'cinematic-bindings', cursor: { revision: 0, offset: 0 } },
      { kind: 'cinematic-bindings', cursor: { revision: 0 } },
    ]) {
      expect(validateInspectionQuery(bad).length, JSON.stringify(bad).slice(0, 80)).toBeGreaterThan(0)
    }
  })

  it('inspect path returns paged rows with resolution evidence', () => {
    const { api } = setup(annotatedFixture({ clips: [inspectionClip()] }))
    const result = cinematicQuery(api, { sequenceId: 'seq-inspection' })
    expect(result.kind).toBe('cinematic-bindings')
    expect(result.revision).toBe(0)
    expect(result.matchCount).toBe(1)
    expect(result.items[0].nodeId).toBe('light-1')
    expect(result.items[0].resolvedTargetIds).toEqual(['scan-plate', 'scan-ramp'])
    expect(result.items[0].cue).toMatchObject({ resolved: true, markerId: 'inspection', frame: 12 })
    expect(result.items[0].owner?.nodeId).toBe('grp-vessel')

    expect(inspectionErrorCode(() => cinematicQuery(api, { path: '/tmp/x' }))).toBe('invalid-arguments')
    expect(inspectionErrorCode(() => cinematicQuery(api, { sequenceId: 'nope' }))).toBe('unknown-clip')
  })

  it('paged relay rows flow through inspect cursors at the host cap', () => {
    const parts = Array.from({ length: 70 }, (_, index) =>
      createPrimitivePart({ id: `relay-${index}`, name: `Relay ${index}`, kind: 'box' }),
    )
    let document = createProject({ id: 'p-relays-dsl', name: 'Relays DSL', parts })
    for (const part of parts) {
      document = annotate(document, part.id, { version: 1, role: 'relay' })
    }
    const { api } = setup(document)
    const page1 = cinematicQuery(api, { role: 'relay' })
    expect(page1.matchCount).toBe(70)
    expect(page1.items).toHaveLength(CINEMATIC_BINDING_MAX_PAGE_ROWS)
    expect(page1.nextCursor).toEqual({ revision: 0, offset: 64 })
    const page2 = cinematicQuery(api, { role: 'relay', cursor: page1.nextCursor })
    expect(page2.items).toHaveLength(6)
    expect(page2.nextCursor).toBeNull()
  })

  it('I0 fixture semanticId rows resolve through the live inspect path', () => {
    const { api } = setup(createCinematicFixtureDocument())
    const hull = cinematicQuery(api, { semanticId: 'machine-hull' })
    expect(hull.matchCount).toBe(1)
    expect(hull.items[0].nodeId).toBe('cin-machine-hull')
    expect(hull.items[0].valid).toBe(true)
    expect(hull.items[0].fixture).toBe('cinematic-i0')
    expect(hull.totals.invalidAnnotationCount).toBe(0)

    const relays = cinematicQuery(api, { role: 'relay-group' })
    expect(relays.matchCount).toBe(9)
    expect(relays.items.map((row) => row.nodeId)).toEqual(
      Array.from({ length: 9 }, (_, i) => cinematicRelayGroupId(i + 1)),
    )
  })

  it('stale expectedRevision and stale cursors fail closed after an edit', () => {
    const { session, api } = setup(annotatedFixture())
    const command = buildCinematicBindingSetMetadataCommand(session.document, 'light-2', {
      version: 1, role: 'inspection-light', cueId: 'inspection-copy',
    })
    expect(api.execute(batch(0, [command])).ok).toBe(true)
    expect(session.revision).toBe(1)

    expect(inspectionErrorCode(() => cinematicQuery(api, { expectedRevision: 0 }))).toBe('stale-revision')
    expect(inspectionErrorCode(() => cinematicQuery(api, { cursor: { revision: 0, offset: 1 } })))
      .toBe('stale-revision')
    expect(inspectionErrorCode(() => cinematicQuery(api, {
      role: 'inspection-light', cursor: { revision: 1, offset: 99 },
    }))).toBe('invalid-arguments')
    expect(inspectionErrorCode(() => cinematicQuery(api, { nodeId: 'ghost' }))).toBe('unknown-node')

    const current = cinematicQuery(api, { expectedRevision: 1, role: 'inspection-light' })
    expect(current.matchCount).toBe(2)
  })

  it('duplicate-group DSL copy remaps internal references unambiguously (no liveEditorApi bypass)', () => {
    let document = fixtureDocument()
    document = annotate(document, 'light-1', {
      ...BASE_ANNOTATION, targetIds: ['light-1', 'scan-plate'],
    })
    document = annotate(document, 'grp-vessel', {
      version: 1, role: 'vessel', targetIds: ['light-1', 'scan-plate'],
    })
    const { session, api } = setup(document)

    const duplicated = api.execute(batch(0, [{
      type: 'duplicate-group', groupId: 'grp-vessel', idPrefix: 'copy',
    }]))
    expect(duplicated.ok, JSON.stringify(duplicated.ok ? null : duplicated.issues)).toBe(true)
    expect(session.revision).toBe(1)

    // Internal refs (grp-vessel, light-1) follow the clones; the external
    // scan-plate reference stays on the original node.
    expect(metadata(api, 'copy-light-1').extras).toEqual({
      modlerCinematic: {
        ...BASE_ANNOTATION,
        ownerId: 'copy-grp-vessel',
        targetIds: ['copy-light-1', 'scan-plate'],
      },
    })
    expect(metadata(api, 'copy-grp-vessel').extras).toEqual({
      modlerCinematic: { version: 1, role: 'vessel', targetIds: ['copy-light-1', 'scan-plate'] },
    })

    // Owners differ between source and copy, so the role query is not
    // ambiguous: each subject resolves to its own owner and targets.
    const lights = cinematicQuery(api, { role: 'inspection-light' })
    expect(lights.matchCount).toBe(2)
    expect(lights.ambiguities).toEqual([])
    const copyRow = lights.items.find((row) => row.nodeId === 'copy-light-1')!
    expect(copyRow.owner?.nodeId).toBe('copy-grp-vessel')
    expect(copyRow.resolvedTargetIds).toEqual(['copy-light-1', 'scan-plate'])
    expect(copyRow.ambiguousWithNodeIds).toEqual([])

    const vessels = cinematicQuery(api, { role: 'vessel' })
    const copyVessel = vessels.items.find((row) => row.nodeId === 'copy-grp-vessel')!
    expect(copyVessel.resolvedTargetIds).toEqual(['copy-light-1', 'scan-plate'])

    expect(session.undo()).toBe(true)
    expect(cinematicQuery(api, { role: 'inspection-light' }).matchCount).toBe(1)
  })
})
