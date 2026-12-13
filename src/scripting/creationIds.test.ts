import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import {
  CREATION_PART_ID_KIND_BY_COMMAND,
  generatedCreationPartId,
  resolveCreationPartId,
  usedNodeIds,
} from '../editor/procedural/creationIds'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const RECT = [
  { x: -1, y: -1 },
  { x: 1, y: -1 },
  { x: 1, y: 1 },
  { x: -1, y: 1 },
]
const RECT_SMALL = RECT.map((p) => ({ x: p.x / 2, y: p.y / 2 }))

type CreationType =
  | 'add-mesh'
  | 'create-arc'
  | 'lathe-profile'
  | 'extrude-profile'
  | 'sweep-profile'
  | 'loft-profile'

const LEGACY_ID: Record<CreationType, string> = {
  'add-mesh': 'part-mesh-r0-0',
  'create-arc': 'part-arc-r0-0',
  'lathe-profile': 'part-lathe-r0-0',
  'extrude-profile': 'part-extrude-r0-0',
  'sweep-profile': 'part-sweep-r0-0',
  'loft-profile': 'part-loft-r0-0',
}

function creationCommand(
  type: CreationType,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type,
    position: { x: 0, y: 0, z: 0 },
  }
  switch (type) {
    case 'add-mesh':
      return {
        ...base,
        vertices: [[0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 1, 0]],
        faces: [{ indices: [0, 1, 2] }, { indices: [0, 2, 3] }],
        ...overrides,
      }
    case 'create-arc':
      return {
        ...base,
        radius: 2,
        tubeRadius: 0.5,
        spanDegrees: 90,
        arcSegments: 4,
        tubeSegments: 6,
        ...overrides,
      }
    case 'lathe-profile':
      return {
        ...base,
        profile: [
          { radius: 0, height: 0 },
          { radius: 1, height: 0 },
          { radius: 1, height: 2 },
        ],
        segments: 8,
        closed: true,
        ...overrides,
      }
    case 'extrude-profile':
      return { ...base, outline: RECT, offset: { x: 0, y: 0, z: 2 }, ...overrides }
    case 'sweep-profile':
      return {
        ...base,
        path: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 2 }],
        section: RECT,
        ...overrides,
      }
    case 'loft-profile':
      return {
        ...base,
        stations: [
          { z: 0, points: RECT },
          { z: 2, points: RECT_SMALL },
        ],
        ...overrides,
      }
  }
}

const ALL_TYPES = Object.keys(LEGACY_ID) as CreationType[]

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function setup(document: ProjectDocument = createProject()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function issuesOf(result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>) {
  return result.ok ? [] : result.issues
}

describe('creationIds pure helpers (D01)', () => {
  it('maps exactly the six creation commands to their legacy fallback kinds', () => {
    expect(CREATION_PART_ID_KIND_BY_COMMAND).toEqual({
      'add-mesh': 'mesh',
      'create-arc': 'arc',
      'lathe-profile': 'lathe',
      'extrude-profile': 'extrude',
      'sweep-profile': 'sweep',
      'loft-profile': 'loft',
    })
  })

  it('generated fallback ids are byte-identical to the legacy scheme', () => {
    for (const type of ALL_TYPES) {
      const kind = CREATION_PART_ID_KIND_BY_COMMAND[type]
      expect(generatedCreationPartId([], kind, 0, 0)).toBe(LEGACY_ID[type])
      expect(generatedCreationPartId([], kind, 7, 3)).toBe(`part-${kind}-r7-3`)
    }
    // Deterministic collision suffixing, as legacy generatePartId.
    expect(generatedCreationPartId(['part-loft-r0-0'], 'loft', 0, 0)).toBe('part-loft-r0-0-1')
    expect(
      generatedCreationPartId(['part-loft-r0-0', 'part-loft-r0-0-1'], 'loft', 0, 0),
    ).toBe('part-loft-r0-0-2')
  })

  it('resolves caller ids verbatim and reports duplicates without generating', () => {
    expect(
      resolveCreationPartId({ partId: 'hull', usedNodeIds: [], kind: 'loft', baseRevision: 0, commandIndex: 0 }),
    ).toEqual({ ok: true, id: 'hull', callerSupplied: true })
    expect(
      resolveCreationPartId({ partId: undefined, usedNodeIds: ['taken'], kind: 'mesh', baseRevision: 2, commandIndex: 5 }),
    ).toEqual({ ok: true, id: 'part-mesh-r2-5', callerSupplied: false })
    expect(
      resolveCreationPartId({ partId: 'taken', usedNodeIds: ['taken'], kind: 'loft', baseRevision: 0, commandIndex: 1 }),
    ).toEqual({ ok: false, reason: 'duplicate-id', partId: 'taken' })
  })

  it('usedNodeIds collects both part and group namespaces', () => {
    const doc = {
      groups: [{ id: 'g1' }],
      parts: [{ id: 'p1' }],
    }
    expect([...usedNodeIds(doc)].sort()).toEqual(['g1', 'p1'])
  })
})

describe('D01 DSL shape: optional partId on the six creation commands', () => {
  it('accepts a stable partId on every creation command', () => {
    for (const type of ALL_TYPES) {
      expect(validateEditBatch(batchOf([creationCommand(type, { partId: 'named-one' })])), type).toEqual([])
    }
  })

  it('rejects malformed partIds with invalid-id on partId for every command', () => {
    for (const type of ALL_TYPES) {
      for (const partId of ['', 'bad id!', '-leading-dash', 'x'.repeat(129), 7, null]) {
        const issues = validateEditBatch(batchOf([creationCommand(type, { partId })]))
        expect(issues, `${type} ${JSON.stringify(partId)}`).toContainEqual(
          expect.objectContaining({
            code: 'invalid-id',
            path: 'commands[0].partId',
            commandIndex: 0,
            field: 'partId',
          }),
        )
      }
    }
  })
})

describe('D01 planner: named creation + same-batch targeting', () => {
  it.each(ALL_TYPES)('%s: named part created, transformed later in batch, affected stable', (type) => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      creationCommand(type, { partId: 'named-one' }),
      { type: 'transform-part', partId: 'named-one', position: { x: 5, y: 0, z: 0 } },
    ]))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (result.ok) expect(result.affected.partIds).toEqual(['named-one'])
    const created = findPart(session.document, 'named-one')
    expect(created.position).toEqual({ x: 5, y: 0, z: 0 })
    // Element ids derive from the caller id, not a generated prefix.
    expect(created.mesh.vertices[0].id).toMatch(/^named-one-(vertex|v)/)
    expect(created.mesh.faces[0].id).toMatch(/^named-one-(face|f)/)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
  })

  it.each(ALL_TYPES)('%s: omitted partId keeps the exact legacy generated id', (type) => {
    const { session, api } = setup()
    const result = api.execute(batchOf([creationCommand(type)]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual([LEGACY_ID[type]])
    expect(findPart(session.document, LEGACY_ID[type])).toBeDefined()
  })

  it('demo: named loft transformed in one batch, compact result names it', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      creationCommand('loft-profile', { partId: 'hull' }),
      { type: 'transform-part', partId: 'hull', position: { x: 1, y: 2, z: 3 } },
    ], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const compact = (result as unknown as { compact?: { createdPartIds: string[]; added: { partCount: number } } }).compact
    expect(compact?.createdPartIds).toEqual(['hull'])
    expect(compact?.added.partCount).toBe(1)
    expect(findPart(session.document, 'hull').position).toEqual({ x: 1, y: 2, z: 3 })
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo?.()).toBe(true)
    expect(findPart(session.document, 'hull').position).toEqual({ x: 1, y: 2, z: 3 })
  })

  it('resolves a group created earlier in the batch as parent, affecting both', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      { type: 'create-group', groupId: 'rig', name: 'Rig' },
      creationCommand('loft-profile', { partId: 'hull', parentGroupId: 'rig' }),
      { type: 'transform-part', partId: 'hull', position: { x: 0, y: 4, z: 0 } },
    ]))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['hull'])
      expect(result.affected.groupIds).toEqual(['rig'])
    }
    const created = findPart(session.document, 'hull')
    expect(created.parentGroupId).toBe('rig')
    expect(created.position).toEqual({ x: 0, y: 4, z: 0 })
  })

  it('assignment order: mixed named/omitted creations keep command-order affected ids', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      creationCommand('loft-profile', { partId: 'first' }),
      creationCommand('add-mesh'),
      creationCommand('create-arc', { partId: 'third' }),
    ]))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['first', 'part-mesh-r0-1', 'third'])
    }
    expect(findPart(session.document, 'part-mesh-r0-1').mesh.vertices[0].id).toBe('part-mesh-r0-1-v0')
    expect(findPart(session.document, 'first').mesh.vertices[0].id).toBe('first-vertex-ring-0-0')
  })
})

describe('D01 planner: duplicates, conflicts, forward refs, rollback', () => {
  it('rejects a caller id colliding with an existing part, rolling back the batch', () => {
    const start = createProject({ parts: [createPart({ id: 'taken-part', name: 'Taken' })] })
    const { session, api } = setup(start)
    const result = api.execute(batchOf([
      creationCommand('loft-profile', { partId: 'fresh' }),
      creationCommand('add-mesh', { partId: 'taken-part' }),
    ]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'duplicate-id', path: 'commands[1].partId', commandIndex: 1, field: 'partId',
    }))
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a caller id colliding with an existing group', () => {
    const group = createGroup({ id: 'taken-group', name: 'Taken group' })
    const start = createProject({ groups: [group] })
    const { session, api } = setup(start)
    for (const type of ALL_TYPES) {
      const result = api.execute(batchOf([creationCommand(type, { partId: 'taken-group' })]))
      expect(issuesOf(result), type).toContainEqual(expect.objectContaining({
        code: 'duplicate-id', path: 'commands[0].partId', commandIndex: 0, field: 'partId',
      }))
      expect(session.document).toBe(start)
    }
    expect(session.canUndo).toBe(false)
  })

  it('rejects duplicate named creations and group-after-part conflicts in one batch', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const dup = api.execute(batchOf([
      creationCommand('loft-profile', { partId: 'twice' }),
      creationCommand('sweep-profile', { partId: 'twice' }),
    ]))
    expect(issuesOf(dup)).toContainEqual(expect.objectContaining({
      code: 'duplicate-id', path: 'commands[1].partId', commandIndex: 1, field: 'partId',
    }))
    expect(session.document).toBe(start)

    const conflict = api.execute(batchOf([
      creationCommand('extrude-profile', { partId: 'shared' }),
      { type: 'create-group', groupId: 'shared', name: 'Shared' },
    ]))
    expect(conflict.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a group created then reused as a creation partId in the same batch', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(batchOf([
      { type: 'create-group', groupId: 'shared-id', name: 'Shared' },
      creationCommand('lathe-profile', { partId: 'shared-id' }),
    ]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'duplicate-id', path: 'commands[1].partId', commandIndex: 1,
    }))
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects forward references: transform before the named creation', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'later', position: { x: 1, y: 0, z: 0 } },
      creationCommand('loft-profile', { partId: 'later' }),
    ]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'unknown-part', path: 'commands[0].partId', commandIndex: 0, field: 'partId',
    }))
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown and part-as-parent parents, rolling back named creations', () => {
    const existing = createPart({ id: 'host-part', name: 'Host' })
    const start = createProject({ parts: [existing] })
    const { session, api } = setup(start)
    const unknown = api.execute(batchOf([
      creationCommand('loft-profile', { partId: 'orphan', parentGroupId: 'no-group' }),
    ]))
    expect(issuesOf(unknown)).toContainEqual(expect.objectContaining({
      code: 'unknown-group', path: 'commands[0].parentGroupId', field: 'parentGroupId',
    }))
    const partParent = api.execute(batchOf([
      creationCommand('add-mesh', { partId: 'orphan2', parentGroupId: 'host-part' }),
    ]))
    expect(issuesOf(partParent)).toContainEqual(expect.objectContaining({
      code: 'invalid-parent', path: 'commands[0].parentGroupId', field: 'parentGroupId',
    }))
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('mixed-batch rollback: later locked-part failure discards the named creation', () => {
    const locked = createPart({ id: 'locked-part', name: 'Locked' })
    const start = createProject({ parts: [locked] })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['locked-part'] }),
    })
    const result = api.execute(batchOf([
      creationCommand('sweep-profile', { partId: 'fresh-sweep' }),
      { type: 'transform-part', partId: 'locked-part', position: { x: 9, y: 0, z: 0 } },
    ]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'part-locked', path: 'commands[1].partId', commandIndex: 1,
    }))
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('count limits still preflight before a named creation publishes anything', () => {
    const start = createProject()
    const { session, api } = setup(start)
    // 256 x 64 arc faces alone exceed the per-command expansion cap.
    const result = api.execute(batchOf([
      creationCommand('create-arc', {
        partId: 'huge-arc',
        spanDegrees: 360,
        arcSegments: 256,
        tubeSegments: 64,
      }),
    ]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({
      code: 'expansion-budget-exceeded', path: 'commands[0].arcSegments', commandIndex: 0,
    }))
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('stale revision rejects named creations untouched', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 99,
      commands: [creationCommand('loft-profile', { partId: 'hull' })],
    })
    expect(result).toMatchObject({ ok: false, code: 'stale-revision', revision: 0 })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

// --- Preview (renderScene with previewBatch): trimmed stub renderer. ---
class StubRenderer {
  readonly partIds = new Set<string>()
  outputColorSpace = ''
  signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    let signature = 0
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && typeof object.userData.partId === 'string') {
        this.partIds.add(object.userData.partId)
      }
      if (!(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      for (const candidate of materials) {
        const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
        signature = (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
      }
    })
    this.signature = signature
  }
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
      out[offset] = this.signature
      out[offset + 1] = 40
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

describe('D01 preview: named loft + transform in a single preview, then apply and undo', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function previewSetup() {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const doc = createProject()
    const session = new EditorSession(doc)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })
    return { doc, session, renderer, api }
  }

  const LOFT_BATCH = batchOf([
    creationCommand('loft-profile', { partId: 'hull' }),
    { type: 'transform-part', partId: 'hull', position: { x: 3, y: 1, z: 0 } },
  ])

  it('demo: previews the named transformed loft, digest commits it, one undo restores', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: LOFT_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo D01 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('hull')).toBe(true)
    // Preview touched nothing committed.
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(doc.parts).toHaveLength(0)

    // Tampered batch + old digest rejects atomically.
    const tampered = batchOf([
      creationCommand('loft-profile', { partId: 'hull', name: 'Other' }),
      { type: 'transform-part', partId: 'hull', position: { x: 3, y: 1, z: 0 } },
    ])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...LOFT_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['hull'])
    expect(findPart(session.document, 'hull').position).toEqual({ x: 3, y: 1, z: 0 })

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })

  it('rejects stale and busy named-loft previews before planning', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const stale = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...LOFT_BATCH, baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    session.begin()
    const busy = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: LOFT_BATCH,
    })
    expect(busy).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!busy.ok) expect(busy.message).toContain('busy')
    session.cancel()

    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })

  it('a failing later command discards the whole named-loft preview candidate', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const failing = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: batchOf([
        creationCommand('loft-profile', { partId: 'hull' }),
        { type: 'transform-part', partId: 'part-missing', position: { x: 1, y: 0, z: 0 } },
      ]),
    })
    expect(failing.ok).toBe(false)
    if (!failing.ok) expect(failing.message).toContain('commands[1].partId')
    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })
})
