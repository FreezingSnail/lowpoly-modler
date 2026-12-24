import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type GroupRecord,
  type JsonValue,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { analyzeAsset, AssetCheckError } from './assetCheck'
import { countModelExport, exportProjectGlb } from '../export/exportGlb'
import { createCarDocument } from '../export/godotWorkflowFixture'
import { scopeDocumentToGroup } from './sceneExport'
import { validateInspectionQuery } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  assetCheckRootOptions,
  summarizeAssetCheck,
  summarizeAssetCheckCoverage,
} from '../ui/glbExportDialogModel'
import GlbExportDialog from '../ui/GlbExportDialog'

function tf(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function profile(overrides: Record<string, unknown> = {}): Record<string, JsonValue> {
  return {
    version: 1,
    assetId: 'splitter',
    family: 'aero',
    units: 'meters',
    up: '+Y',
    forward: '+X',
    right: '+Z',
    origin: { position: [0, 0, 0], label: 'origin' },
    ...overrides,
  } as unknown as Record<string, JsonValue>
}

function rootGroup(overrides: {
  id?: string
  transform?: Transform
  extras?: Record<string, JsonValue>
} = {}): GroupRecord {
  return createGroup({
    id: overrides.id ?? 'root-asset',
    name: overrides.id ?? 'Splitter',
    transform: overrides.transform ?? tf(),
    extras: overrides.extras ?? { assetProfile: profile() },
  })
}

function socketGroup(
  id: string,
  name: string,
  role: string,
  spanM: number | undefined,
  position: { x: number; y: number; z: number },
  parentGroupId: string | null = 'root-asset',
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: tf({ position }),
    extras: {
      socket: {
        version: 1,
        name,
        role,
        ...(spanM !== undefined ? { spanM } : {}),
      },
    },
  })
}

function boxPart(id: string, parentGroupId: string | null = 'root-asset'): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    parentGroupId,
    transform: tf(),
  })
}

/** Valid splitter: profile root, mount span 1.8, two ground contacts on plane. */
function splitterDocument(mountSpan = 1.8): ProjectDocument {
  return createProject({
    groups: [
      rootGroup(),
      socketGroup('socket-mount', 'mount-main', 'mount', mountSpan, { x: 0, y: 0.4, z: 0 }),
      socketGroup('socket-ground-l', 'contact-l', 'ground-contact', undefined, { x: -1, y: 0, z: 0 }),
      socketGroup('socket-ground-r', 'contact-r', 'ground-contact', undefined, { x: 1, y: 0, z: 0 }),
    ],
    parts: [boxPart('part-body')],
  })
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

const check = (result: ReturnType<typeof analyzeAsset>, id: string) =>
  result.checks.find((c) => c.id === id)!

describe('analyzeAsset core', () => {
  it('demo splitter passes at span 1.8 with limit 1.8', () => {
    const doc = splitterDocument(1.8)
    const result = analyzeAsset(doc, 'root-asset', { maxSpanM: 1.8 })
    expect(result.pass).toBe(true)
    expect(result.assetId).toBe('splitter')
    expect(check(result, 'ground-contacts').status).toBe('pass')
    expect(check(result, 'span-range').status).toBe('pass')
    expect(check(result, 'footprint').status).toBe('pass')
    expect(check(result, 'named-descendants').status).toBe('pass')
    expect(check(result, 'unique-sockets').status).toBe('pass')
  })

  it('demo splitter at span 2.1 fails naming the mount socket', () => {
    const doc = splitterDocument(2.1)
    const result = analyzeAsset(doc, 'root-asset', { maxSpanM: 1.8 })
    expect(result.pass).toBe(false)
    const span = check(result, 'span-range')
    expect(span.status).toBe('fail')
    expect(span.nodeIds).toContain('socket-mount')
    expect(span.message).toContain('2.1')
  })

  it('floating wheel contact 5mm above plane fails; 0.5mm passes', () => {
    const mk = (y: number) =>
      createProject({
        groups: [
          rootGroup(),
          socketGroup('socket-ground', 'contact', 'ground-contact', undefined, { x: 0, y, z: 0 }),
        ],
        parts: [boxPart('part-body')],
      })
    const floating = analyzeAsset(mk(0.005), 'root-asset')
    expect(check(floating, 'ground-contacts').status).toBe('fail')
    expect(check(floating, 'ground-contacts').nodeIds).toContain('socket-ground')

    const settled = analyzeAsset(mk(0.0005), 'root-asset')
    expect(check(settled, 'ground-contacts').status).toBe('pass')
  })

  it('tilted root: plane through transformed origin — near contact passes, far fails', () => {
    const angle = (2 * Math.PI) / 180
    const root = rootGroup({
      transform: tf({
        rotation: { x: 0, y: 0, z: Math.sin(angle / 2), w: Math.cos(angle / 2) },
      }),
      extras: {
        assetProfile: profile({
          origin: { position: [1, 0, 0], label: 'origin' },
        }),
      },
    })
    const doc = createProject({
      groups: [
        root,
        socketGroup('socket-near', 'contact-near', 'ground-contact', undefined, { x: 1, y: 0, z: 0 }),
        socketGroup('socket-far', 'contact-far', 'ground-contact', undefined, { x: -1, y: 0, z: 0 }),
      ],
      parts: [boxPart('part-body')],
    })
    const result = analyzeAsset(doc, 'root-asset')
    const ground = check(result, 'ground-contacts')
    expect(ground.status).toBe('fail')
    expect(ground.nodeIds).toContain('socket-far')
    expect(ground.nodeIds).not.toContain('socket-near')
  })

  it('no ground sockets -> skipped with diagnostic, pass unaffected', () => {
    const doc = createProject({
      groups: [
        rootGroup(),
        socketGroup('socket-mount', 'mount-main', 'mount', 1.8, { x: 0, y: 0.4, z: 0 }),
      ],
      parts: [boxPart('part-body')],
    })
    const result = analyzeAsset(doc, 'root-asset')
    expect(check(result, 'ground-contacts').status).toBe('skipped')
    expect(result.pass).toBe(true)
    expect(result.diagnostics.some((d) => d.code === 'no-ground-contacts')).toBe(true)
  })

  it('absent profile -> ground check skipped with absent-metadata, not fail', () => {
    const doc = createProject({
      groups: [
        rootGroup({ extras: {} }),
        socketGroup('socket-ground', 'contact', 'ground-contact', undefined, { x: 0, y: 5, z: 0 }),
      ],
      parts: [boxPart('part-body')],
    })
    const result = analyzeAsset(doc, 'root-asset')
    expect(result.assetId).toBeNull()
    expect(check(result, 'ground-contacts').status).toBe('skipped')
    expect(
      result.diagnostics.some((d) => d.code === 'absent-metadata'),
    ).toBe(true)
    expect(result.pass).toBe(true)
  })

  it('duplicate socket names (hand-crafted) fail unique-sockets naming both', () => {
    const doc = splitterDocument()
    const dup: ProjectDocument = {
      ...doc,
      groups: [
        ...doc.groups,
        socketGroup('socket-mount-2', 'mount-main', 'mount', 1.0, { x: 0.5, y: 0.4, z: 0 }),
      ],
    }
    const result = analyzeAsset(dup, 'root-asset')
    const unique = check(result, 'unique-sockets')
    expect(unique.status).toBe('fail')
    expect(unique.message).toContain('mount-main')
    expect(unique.nodeIds).toEqual(
      expect.arrayContaining(['socket-mount', 'socket-mount-2']),
    )
  })

  it('invalid footprint: vertical plane subtree fails; empty subtree fails distinctly', () => {
    const wall = createPart({
      id: 'part-wall',
      name: 'Wall',
      parentGroupId: 'root-asset',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: -1, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'v2', position: { x: 1, y: 2, z: 0 } },
          { id: 'v3', position: { x: -1, y: 2, z: 0 } },
        ],
        faces: [
          {
            id: 'face-wall',
            vertexIds: ['v0', 'v1', 'v2', 'v3'],
            baseColor: [10, 20, 30, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const wallDoc = createProject({
      groups: [rootGroup()],
      parts: [wall],
    })
    const wallResult = analyzeAsset(wallDoc, 'root-asset')
    expect(check(wallResult, 'footprint').status).toBe('fail')

    const emptyDoc = createProject({ groups: [rootGroup()] })
    const emptyResult = analyzeAsset(emptyDoc, 'root-asset')
    expect(check(emptyResult, 'footprint').status).toBe('fail')
    expect(check(emptyResult, 'footprint').message).toMatch(/empty/i)
  })

  it('excess surfaces fail with actual/limit counts', () => {
    const base = splitterDocument()
    const doc: ProjectDocument = {
      ...base,
      parts: [...base.parts, boxPart('part-extra')],
    }
    const result = analyzeAsset(doc, 'root-asset', { maxSurfaces: 1 })
    const exportCheck = check(result, 'export-limits')
    expect(exportCheck.status).toBe('fail')
    expect(exportCheck.message).toMatch(/surfaces/i)
    // Without limits the check is skipped.
    const noLimits = analyzeAsset(doc, 'root-asset')
    expect(check(noLimits, 'export-limits').status).toBe('skipped')
  })

  it('unnamed descendant fails naming the node; unknown root and part root reject', () => {
    const doc = splitterDocument()
    const unnamed: ProjectDocument = {
      ...doc,
      parts: doc.parts.map((part) =>
        part.id === 'part-body' ? { ...part, name: '   ' } : part,
      ),
    }
    const result = analyzeAsset(unnamed, 'root-asset')
    const named = check(result, 'named-descendants')
    expect(named.status).toBe('fail')
    expect(named.nodeIds).toContain('part-body')
    expect(result.pass).toBe(false)

    expect(() => analyzeAsset(doc, 'root-missing')).toThrow(AssetCheckError)
    try {
      analyzeAsset(doc, 'root-missing')
    } catch (error) {
      expect((error as AssetCheckError).code).toBe('unknown-group')
    }
    try {
      analyzeAsset(doc, 'part-body')
    } catch (error) {
      expect((error as AssetCheckError).code).toBe('unknown-part')
      expect((error as Error).message).toMatch(/part/i)
    }
  })

  it('analysis is read-only (document deep-equal afterwards)', () => {
    const doc = splitterDocument(2.1)
    const before = structuredClone(doc)
    const result = analyzeAsset(doc, 'root-asset', { maxSpanM: 1.8 })
    expect(result.pass).toBe(false)
    expect(doc).toEqual(before)
  })
})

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

/** Mesh/primitive counts decoded from actual model-only GLB bytes. */
async function decodedModelCounts(document: ProjectDocument) {
  vi.stubGlobal('FileReader', TestFileReader)
  let bytes: ArrayBuffer
  try {
    bytes = await exportProjectGlb(document, { mode: 'model-only' })
  } finally {
    vi.unstubAllGlobals()
  }
  const view = new DataView(bytes)
  expect(view.getUint32(0, true)).toBe(0x46546c67) // glTF
  const jsonLength = view.getUint32(12, true)
  const json = JSON.parse(
    new TextDecoder().decode(bytes.slice(20, 20 + jsonLength)),
  ) as { meshes: { primitives: unknown[] }[] }
  return {
    meshes: json.meshes.length,
    surfaces: json.meshes.reduce((sum, mesh) => sum + mesh.primitives.length, 0),
  }
}

describe('Shared Rig geometry measurement (R1)', () => {
  it.each([
    ['a', 3, 3],
    ['b', 4, 4],
  ] as const)(
    'car %s measures %i/%i at 100/100 and matches the decoded model-only GLB',
    async (variant, meshes, surfaces) => {
      const doc = createCarDocument(variant)
      const root = doc.sharedRig!.rootGroupId
      const result = analyzeAsset(doc, root, {
        maxMeshes: 100,
        maxSurfaces: 100,
      })
      expect(result.pass).toBe(true)
      expect(result.coverage).toBe('full')
      expect(result.measurement).toMatchObject({
        state: 'measured',
        scope: 'delivered-document',
        meshes,
        surfaces,
        deliveredMeshes: meshes,
        deliveredSurfaces: surfaces,
        exceededFields: [],
      })
      expect(check(result, 'export-limits').status).toBe('pass')
      expect(check(result, 'export-limits').message).toContain(
        `meshes ${meshes}`,
      )
      // Measurement equals the independently decoded delivered file.
      expect(await decodedModelCounts(doc)).toEqual({ meshes, surfaces })
      expect(countModelExport(doc)).toMatchObject({
        meshes,
        primitives: surfaces,
      })
    },
  )

  it('exact limits pass; one below fails naming the exceeded field (both cars)', () => {
    for (const [variant, meshes, surfaces] of [
      ['a', 3, 3],
      ['b', 4, 4],
    ] as const) {
      const doc = createCarDocument(variant)
      const root = doc.sharedRig!.rootGroupId

      const exact = analyzeAsset(doc, root, {
        maxMeshes: meshes,
        maxSurfaces: surfaces,
      })
      expect(exact.pass).toBe(true)
      expect(check(exact, 'export-limits').status).toBe('pass')
      expect(exact.measurement.exceededFields).toEqual([])

      const belowMeshes = analyzeAsset(doc, root, {
        maxMeshes: meshes - 1,
        maxSurfaces: surfaces,
      })
      expect(belowMeshes.pass).toBe(false)
      expect(check(belowMeshes, 'export-limits').status).toBe('fail')
      expect(check(belowMeshes, 'export-limits').message).toContain('maxMeshes')
      expect(belowMeshes.measurement.exceededFields).toEqual(['maxMeshes'])
      expect(belowMeshes.measurement.state).toBe('measured')

      const belowSurfaces = analyzeAsset(doc, root, {
        maxMeshes: meshes,
        maxSurfaces: surfaces - 1,
      })
      expect(belowSurfaces.pass).toBe(false)
      expect(check(belowSurfaces, 'export-limits').message).toContain(
        'maxSurfaces',
      )
      expect(belowSurfaces.measurement.exceededFields).toEqual(['maxSurfaces'])
    }
  })

  it('absent profile skips ground contacts but export geometry is still measured', () => {
    const doc = createCarDocument('a')
    const result = analyzeAsset(doc, doc.sharedRig!.rootGroupId, {
      maxMeshes: 100,
      maxSurfaces: 100,
    })
    expect(result.assetId).toBeNull()
    expect(check(result, 'ground-contacts').status).toBe('skipped')
    expect(
      result.diagnostics.some((d) => d.code === 'absent-metadata'),
    ).toBe(true)
    expect(result.measurement.state).toBe('measured')
    expect(result.measurement.meshes).toBe(3)
    expect(result.pass).toBe(true)
  })

  it('no limits -> measurement skipped (not measured, not failed)', () => {
    const doc = createCarDocument('a')
    const result = analyzeAsset(doc, doc.sharedRig!.rootGroupId)
    expect(check(result, 'export-limits').status).toBe('skipped')
    expect(result.measurement.state).toBe('skipped')
    expect(result.measurement.meshes).toBeNull()
  })

  it('partial rig cut: measured read-only, incomplete, guard still rejects static slicing', () => {
    const doc = createCarDocument('a')
    const rigRoot = doc.sharedRig!.rootGroupId
    const wheelGroupId = doc.sharedRig!.controls.find((c) =>
      c.bindingName.includes('wheel'),
    )!.groupId

    const result = analyzeAsset(doc, wheelGroupId, {
      maxMeshes: 100,
      maxSurfaces: 100,
    })
    expect(result.coverage).toBe('partial')
    expect(result.measurement).toMatchObject({
      state: 'measured',
      scope: 'selected-root',
      meshes: 1,
      surfaces: 1,
      deliveredMeshes: 3,
      deliveredSurfaces: 3,
    })
    expect(check(result, 'export-limits').status).toBe('incomplete')
    expect(
      result.diagnostics.some((d) => d.code === 'partial-shared-rig'),
    ).toBe(true)
    expect(
      result.diagnostics.some((d) => d.code === 'partial-coverage'),
    ).toBe(true)
    expect(summarizeAssetCheckCoverage(result)).toContain('partial')

    // A measured overage on the cut still fails as a measured violation.
    const over = analyzeAsset(doc, wheelGroupId, { maxMeshes: 0 })
    expect(check(over, 'export-limits').status).toBe('fail')
    expect(over.measurement.exceededFields).toEqual(['maxMeshes'])

    // The file-producing guard is intact for both the cut and the rig root.
    expect(() => scopeDocumentToGroup(doc, wheelGroupId)).toThrow(
      /Shared Rig/,
    )
    expect(() => scopeDocumentToGroup(doc, rigRoot)).toThrow(/Shared Rig/)
  })

  it('unrelated root measures its own subtree with partial-coverage diagnostics; static scope still allowed', () => {
    const car = createCarDocument('a')
    const doc: ProjectDocument = {
      ...car,
      groups: [
        ...car.groups,
        createGroup({ id: 'g-prop', name: 'Prop' }),
      ],
      parts: [...car.parts, boxPart('part-prop', 'g-prop')],
    }
    const result = analyzeAsset(doc, 'g-prop', {
      maxMeshes: 100,
      maxSurfaces: 100,
    })
    expect(result.coverage).toBe('partial')
    expect(result.measurement).toMatchObject({
      state: 'measured',
      scope: 'selected-root',
      meshes: 1,
      surfaces: 1,
      deliveredMeshes: 4,
      deliveredSurfaces: 4,
    })
    expect(check(result, 'export-limits').status).toBe('pass')
    const partial = result.diagnostics.find(
      (d) => d.code === 'partial-coverage',
    )
    expect(partial).toBeDefined()
    expect(partial!.message).toContain('delivered')
    expect(summarizeAssetCheckCoverage(result)).toContain('partial')
    // Unrelated static scope remains exportable (guard untouched).
    expect(scopeDocumentToGroup(doc, 'g-prop').parts).toHaveLength(1)
  })

  it('empty subtree with limits -> measurement unavailable, distinct from fail/skipped', () => {
    const doc = createProject({
      groups: [createGroup({ id: 'g-empty', name: 'Empty' })],
    })
    const result = analyzeAsset(doc, 'g-empty', { maxMeshes: 10 })
    expect(result.measurement.state).toBe('unavailable')
    expect(result.measurement.reason).toMatch(/no parts/)
    expect(check(result, 'export-limits').status).toBe('unavailable')
    expect(check(result, 'footprint').status).toBe('fail')
  })

  it('inspection query exposes coverage + measurement for a rigged asset', () => {
    const doc = createCarDocument('b')
    const { api, session } = setup(doc)
    const result = api.inspectDetails({
      kind: 'asset-check',
      rootGroupId: doc.sharedRig!.rootGroupId,
      limits: { maxMeshes: 100, maxSurfaces: 100 },
    })
    expect(result).toMatchObject({
      kind: 'asset-check',
      revision: session.revision,
      pass: true,
      coverage: 'full',
      measurement: {
        state: 'measured',
        scope: 'delivered-document',
        meshes: 4,
        surfaces: 4,
      },
    })
  })

  it('dialog SSR shows the coverage line for a rigged document', () => {
    const doc = createCarDocument('a')
    const markup = renderToStaticMarkup(
      createElement(GlbExportDialog, {
        snapshot: { document: doc, generation: 0 },
        onClose: vi.fn(),
        onStatus: vi.fn(),
        onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
      }),
    )
    expect(markup).toContain('data-asset-check-coverage=""')
    expect(markup).toContain('data-asset-check-coverage-state="full"')
    expect(markup).toContain('data-asset-check-measurement-state="skipped"')
    expect(markup).toContain('Coverage: full')
  })
})

describe('asset-check inspection query', () => {
  it('returns bounded report; revision/history unchanged', () => {
    const doc = splitterDocument(2.1)
    const { session, api } = setup(doc)
    const result = api.inspectDetails({
      kind: 'asset-check',
      rootGroupId: 'root-asset',
      limits: { maxSpanM: 1.8 },
    })
    expect(result).toMatchObject({
      kind: 'asset-check',
      revision: 0,
      rootGroupId: 'root-asset',
      assetId: 'splitter',
      pass: false,
    })
    if (result.kind === 'asset-check') {
      const span = result.checks.find((c) => c.id === 'span-range')!
      expect(span.status).toBe('fail')
      expect(span.nodeIds).toContain('socket-mount')
    }
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(doc)
  })

  it('unknown root and part root map to inspection errors', () => {
    const { api } = setup(splitterDocument())
    expect(() =>
      api.inspectDetails({ kind: 'asset-check', rootGroupId: 'root-missing' }),
    ).toThrow()
    expect(() =>
      api.inspectDetails({ kind: 'asset-check', rootGroupId: 'part-body' }),
    ).toThrow()
  })

  it('validator accepts limits and rejects bad shapes / unknown fields', () => {
    expect(
      validateInspectionQuery({
        kind: 'asset-check',
        rootGroupId: 'root-asset',
        limits: { maxSpanM: 1.8, maxMeshes: 4, maxSurfaces: 16 },
      }),
    ).toEqual([])
    for (const query of [
      { kind: 'asset-check', rootGroupId: 'r', limits: { maxSpanM: -1 } },
      { kind: 'asset-check', rootGroupId: 'r', limits: { maxMeshes: 1.5 } },
      { kind: 'asset-check', rootGroupId: 'r', limits: { bogus: 1 } },
      { kind: 'asset-check', rootGroupId: 'r', extra: true },
    ]) {
      const issues = validateInspectionQuery(query)
      expect(issues.length, JSON.stringify(query)).toBeGreaterThan(0)
      expect(issues[0].code).toBe('invalid-arguments')
    }
  })
})

describe('GLB dialog asset-check model + SSR', () => {
  it('root options prefer profiled top-level groups, fall back to all top-level', () => {
    const doc = splitterDocument()
    expect(assetCheckRootOptions(doc)).toEqual(['root-asset'])

    const bare = createProject({
      groups: [
        createGroup({ id: 'g1', name: 'One' }),
        createGroup({ id: 'g2', name: 'Two', parentGroupId: 'g1' }),
      ],
      parts: [boxPart('part-body', null)],
    })
    expect(assetCheckRootOptions(bare)).toEqual(['g1'])
  })

  it('summarize renders one concise line per check', () => {
    const result = analyzeAsset(splitterDocument(2.1), 'root-asset', {
      maxSpanM: 1.8,
    })
    const lines = summarizeAssetCheck(result)
    expect(lines).toHaveLength(result.checks.length)
    expect(lines.some((l) => l.includes('span-range') && l.includes('FAIL'))).toBe(true)
    expect(lines.some((l) => l.includes('ground-contacts') && l.includes('PASS'))).toBe(true)
  })

  it('dialog SSR contains the asset-check section with roots and refresh', () => {
    const doc = splitterDocument()
    const markup = renderToStaticMarkup(
      createElement(GlbExportDialog, {
        snapshot: { document: doc, generation: 0 },
        onClose: vi.fn(),
        onStatus: vi.fn(),
        onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
      }),
    )
    expect(markup).toContain('data-asset-check=""')
    expect(markup).toContain('data-asset-check-root=""')
    expect(markup).toContain('data-asset-check-refresh=""')
    expect(markup).toContain('root-asset')
  })
})
