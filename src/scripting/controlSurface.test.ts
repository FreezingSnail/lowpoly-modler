import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  MAX_SURFACE_CONTROL_AXIS as DECL_MAX_AXIS,
  MAX_SURFACE_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_SURFACE_CONTROL_AXIS as DECL_MIN_AXIS,
  MIN_SURFACE_SEGMENTS as DECL_MIN_SEGMENTS,
  SURFACE_INTERPOLATION_VALUES as DECL_INTERPOLATION_VALUES,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_SURFACE_CONTROL_AXIS,
  MAX_SURFACE_SEGMENTS,
  MIN_SURFACE_CONTROL_AXIS,
  MIN_SURFACE_SEGMENTS,
  SURFACE_INTERPOLATION_VALUES,
} from '../editor/procedural/controlSurface'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

type Pt = [number, number, number]
const plane = (rows: number, cols: number, y = (_u: number, _v: number) => 0): Pt[][] =>
  Array.from({ length: rows }, (_, u) =>
    Array.from({ length: cols }, (_, v) => [v, y(u, v), u] as Pt),
  )

const sleeve: Pt[][] = [
  [
    [1, 0, 0],
    [0, 0, 1],
    [-1, 0, 0],
    [0, 0, -1],
  ],
  [
    [1, 2, 0],
    [0, 2, 1],
    [-1, 2, 0],
    [0, 2, -1],
  ],
]

function surfaceCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-surface',
    position: { x: 0, y: 0, z: 0 },
    points: plane(3, 3),
    uSegments: 4,
    vSegments: 8,
    ...overrides,
  }
}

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

describe('create-surface DSL validation (S01 strict creation command)', () => {
  it('accepts minimal and full open/wrapped commands', () => {
    expect(validateEditBatch(batchOf([surfaceCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          surfaceCommand({
            partId: 'sleeve',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 2, z: 1 },
            name: 'Sleeve',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            points: sleeve,
            uSegments: 1,
            vSegments: 8,
            wrapV: true,
            interpolation: 'catmull-rom',
            smoothShading: true,
          }),
        ]),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(
        batchOf([surfaceCommand({ uSegments: MIN_SURFACE_SEGMENTS, vSegments: MAX_SURFACE_SEGMENTS })]),
      ),
    ).toEqual([])
  })

  it('requires position, points and both segment fields', () => {
    for (const field of ['position', 'points', 'uSegments', 'vSegments']) {
      const command = surfaceCommand()
      delete command[field]
      const issues = validateEditBatch(batchOf([command]))
      expect(issues, field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
  })

  it('rejects ragged nets, bad axis counts, malformed triples and NaNs on points', () => {
    const cases: Array<[unknown, string]> = [
      [[[[0, 0, 0], [1, 0, 0]], [[0, 1, 0]]], 'commands[0].points[1]'],
      [plane(1, 3), 'commands[0].points'],
      [plane(3, 1), 'commands[0].points[0]'],
      [plane(MAX_SURFACE_CONTROL_AXIS + 1, 2), 'commands[0].points'],
      [[[[0, 0, 0], [1, 0]]], 'commands[0].points'],
      [
        [
          [
            [0, 0, 0],
            [Number.NaN, 0, 0],
          ],
          [
            [0, 1, 0],
            [1, 1, 0],
          ],
        ],
        'commands[0].points[0][1][0]',
      ],
      ['not-a-grid', 'commands[0].points'],
    ]
    for (const [points, path] of cases) {
      const issues = validateEditBatch(batchOf([surfaceCommand({ points })]))
      expect(issues, JSON.stringify(points)).toContainEqual(
        expect.objectContaining({ code: 'invalid-surface-points', path }),
      )
    }
  })

  it('rejects bad segment counts, wrap misuse, unsupported interpolation and stray fields', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ uSegments: 0 }, 'invalid-segments', 'uSegments'],
      [{ vSegments: MAX_SURFACE_SEGMENTS + 1 }, 'invalid-segments', 'vSegments'],
      [{ uSegments: 2.5 }, 'invalid-segments', 'uSegments'],
      [{ vSegments: 'many' }, 'invalid-segments', 'vSegments'],
      [{ wrapU: 'yes' }, 'invalid-surface-wrap', 'wrapU'],
      [{ wrapV: 1 }, 'invalid-surface-wrap', 'wrapV'],
      [{ points: plane(2, 2), wrapU: true }, 'invalid-surface-wrap', 'wrapU'],
      [{ points: plane(3, 2), wrapV: true }, 'invalid-surface-wrap', 'wrapV'],
      [{ wrapV: true, vSegments: 2 }, 'invalid-surface-wrap', 'wrapV'],
      [{ wrapU: true, uSegments: 2 }, 'invalid-surface-wrap', 'wrapU'],
      [{ interpolation: 'smooth' }, 'invalid-surface-interpolation', 'interpolation'],
      [{ interpolation: 'bezier' }, 'invalid-surface-interpolation', 'interpolation'],
      [{ interpolation: 7 }, 'invalid-surface-interpolation', 'interpolation'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
      [{ segments: 8 }, 'unknown-field', 'segments'],
      [{ bogus: true }, 'unknown-field', 'bogus'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([surfaceCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}`, commandIndex: 0, field }),
      )
    }
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', '-leading-dash', 'x'.repeat(129), 7, null]) {
      const issues = validateEditBatch(batchOf([surfaceCommand({ partId })]))
      expect(issues, JSON.stringify(partId)).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })

  it('declaration caps and interpolation values mirror the builder', () => {
    expect(DECL_MIN_AXIS).toBe(MIN_SURFACE_CONTROL_AXIS)
    expect(DECL_MAX_AXIS).toBe(MAX_SURFACE_CONTROL_AXIS)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_SURFACE_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_SURFACE_SEGMENTS)
    expect(DECL_INTERPOLATION_VALUES).toEqual(SURFACE_INTERPOLATION_VALUES)
  })
})

describe('create-surface planner (S01)', () => {
  it('demo: waved sheet plus cylindrical sleeve commit once; seam edge shared by exactly two faces', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const waved = plane(3, 3, (u, v) => (u === 1 && v === 1 ? 1.5 : 0))
    const result = api.execute(
      batchOf([
        surfaceCommand({
          partId: 'waved-sheet',
          position: { x: -4, y: 0, z: 0 },
          points: waved,
          uSegments: 4,
          vSegments: 4,
        }),
        surfaceCommand({
          partId: 'sleeve',
          position: { x: 4, y: 0, z: 0 },
          points: sleeve,
          uSegments: 1,
          vSegments: 8,
          wrapV: true,
          interpolation: 'catmull-rom',
          smoothShading: true,
        }),
      ]),
    )
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['waved-sheet', 'sleeve'])

    const sheet = findPart(session.document, 'waved-sheet')
    expect(sheet.mesh.vertices).toHaveLength(25)
    expect(sheet.mesh.vertices.some((v) => v.position.y > 1)).toBe(true)
    // Open sheet retains both boundary rows.
    expect(sheet.mesh.vertices.filter((v) => v.position.z === 0)).toHaveLength(5)
    expect(sheet.mesh.vertices.filter((v) => v.position.z === 2)).toHaveLength(5)

    const tube = findPart(session.document, 'sleeve')
    expect(tube.name).toBe('Surface')
    expect(tube.mesh.vertices).toHaveLength(16)
    // Welded seam: no duplicated positions.
    const positions = tube.mesh.vertices.map(
      (v) => `${v.position.x},${v.position.y},${v.position.z}`,
    )
    expect(new Set(positions).size).toBe(positions.length)
    // Seam edge (bottom v0 `sleeve-v0` to top v0 `sleeve-v8`) in exactly two faces.
    const seamFaces = tube.mesh.faces.filter((face) => {
      const ids = face.vertexIds
      return ids.some(
        (id, i) =>
          (id === 'sleeve-v0' && ids[(i + 1) % ids.length] === 'sleeve-v8') ||
          (id === 'sleeve-v8' && ids[(i + 1) % ids.length] === 'sleeve-v0'),
      )
    })
    expect(seamFaces).toHaveLength(2)
    expect(tube.mesh.faces.every((f) => f.smoothShading === true)).toBe(true)
    console.log(
      `demo S01 sleeve: vertices=${tube.mesh.vertices.length} faces=${tube.mesh.faces.length} seamFaces=${seamFaces.length} sheetVertices=${sheet.mesh.vertices.length}`,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo?.()).toBe(true)
    expect(findPart(session.document, 'sleeve').mesh.vertices[0].id).toBe('sleeve-v0')
  })

  it('acceptance counts: 45 open, 40 wrapped-V, 32 doubly wrapped vertices', () => {
    const { session, api } = setup()
    const torusControls: Pt[][] = Array.from({ length: 4 }, (_, u) =>
      Array.from({ length: 4 }, (_, v) => {
        const a = (u / 4) * Math.PI * 2
        const b = (v / 4) * Math.PI * 2
        const r = 3 + Math.cos(b)
        return [r * Math.cos(a), Math.sin(b), r * Math.sin(a)] as Pt
      }),
    )
    const result = api.execute(
      batchOf([
        surfaceCommand({ partId: 'open', uSegments: 4, vSegments: 8 }),
        surfaceCommand({ partId: 'wrapv', points: sleeve, uSegments: 4, vSegments: 8, wrapV: true }),
        surfaceCommand({
          partId: 'torus',
          points: torusControls,
          uSegments: 4,
          vSegments: 8,
          wrapU: true,
          wrapV: true,
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(findPart(session.document, 'open').mesh.vertices).toHaveLength(45)
    expect(findPart(session.document, 'wrapv').mesh.vertices).toHaveLength(40)
    expect(findPart(session.document, 'torus').mesh.vertices).toHaveLength(32)
  })

  it('omitted partId keeps the generated surface id; caller id is stable and targetable', () => {
    const { session, api } = setup()
    const generated = api.execute(batchOf([surfaceCommand()]))
    expect(generated.ok).toBe(true)
    if (generated.ok) expect(generated.affected.partIds).toEqual(['part-surface-r0-0'])
    expect(findPart(session.document, 'part-surface-r0-0').mesh.vertices[0].id).toBe(
      'part-surface-r0-0-v0',
    )

    const named = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        surfaceCommand({ partId: 'sheet', position: { x: 9, y: 0, z: 0 } }),
        { type: 'transform-part', partId: 'sheet', position: { x: 12, y: 0, z: 0 } },
      ],
    })
    expect(named).toMatchObject({ ok: true, revision: 2 })
    if (named.ok) expect(named.affected.partIds).toEqual(['sheet'])
    expect(findPart(session.document, 'sheet').position.x).toBe(12)
  })

  it('resolves a group created earlier in the batch as parent, affecting both', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig' },
        surfaceCommand({ partId: 'child', parentGroupId: 'rig' }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['child'])
      expect(result.affected.groupIds).toEqual(['rig'])
    }
    expect(findPart(session.document, 'child').parentGroupId).toBe('rig')
  })

  it('rejects duplicate caller ids, unknown parents and part-as-parent with rollback', () => {
    const existing = createPart({ id: 'taken-part', name: 'Taken' })
    const group = createGroup({ id: 'taken-group', name: 'Taken group' })
    const start = createProject({ parts: [existing], groups: [group] })
    const { session, api } = setup(start)
    const duplicateCases: Array<{ commands: Record<string, unknown>[]; index: number }> = [
      { commands: [surfaceCommand({ partId: 'fresh' }), surfaceCommand({ partId: 'taken-part' })], index: 1 },
      { commands: [surfaceCommand({ partId: 'taken-group' })], index: 0 },
      { commands: [surfaceCommand({ partId: 'twice' }), surfaceCommand({ partId: 'twice' })], index: 1 },
    ]
    for (const { commands, index } of duplicateCases) {
      const result = api.execute(batchOf(commands))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({
          code: 'duplicate-id',
          path: `commands[${index}].partId`,
          commandIndex: index,
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }

    const unknown = api.execute(batchOf([surfaceCommand({ partId: 'orphan', parentGroupId: 'no-group' })]))
    expect(issuesOf(unknown)).toContainEqual(
      expect.objectContaining({ code: 'unknown-group', path: 'commands[0].parentGroupId' }),
    )
    const partParent = api.execute(batchOf([surfaceCommand({ partId: 'orphan2', parentGroupId: 'taken-part' })]))
    expect(issuesOf(partParent)).toContainEqual(
      expect.objectContaining({ code: 'invalid-parent', path: 'commands[0].parentGroupId' }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('over-budget worst-case splits reject before allocation, publishing nothing', () => {
    const start = createProject()
    const { session, api } = setup(start)
    // 64x64 cells = 4096 cells; worst-case splits charge 8192 faces against
    // the 4096 per-command cap, rejected on uSegments at its own index.
    const result = api.execute(
      batchOf([surfaceCommand({ uSegments: 64, vSegments: 64 })]),
    )
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[0].uSegments',
        commandIndex: 0,
        field: 'uSegments',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('collapsed and reversed cells reject with surface codes and full rollback', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const collapsed: Pt[][] = [
      [
        [0, 0, 0],
        [0, 0, 0],
      ],
      [
        [0, 1, 0],
        [1, 1, 0],
      ],
    ]
    const collapsedResult = api.execute(
      batchOf([
        surfaceCommand({ partId: 'fine' }),
        surfaceCommand({ partId: 'bad', points: collapsed, uSegments: 1, vSegments: 1 }),
      ]),
    )
    expect(issuesOf(collapsedResult)).toContainEqual(
      expect.objectContaining({
        code: 'collapsed-surface-cell',
        path: 'commands[1].points',
        commandIndex: 1,
      }),
    )
    expect(session.document).toBe(start)

    const reversed: Pt[][] = [
      [
        [0, 0, 0],
        [2, 0, 0],
      ],
      [
        [2, 1, 0],
        [0, 1, 0],
      ],
    ]
    const reversedResult = api.execute(
      batchOf([surfaceCommand({ points: reversed, uSegments: 1, vSegments: 1 })]),
    )
    expect(issuesOf(reversedResult)).toContainEqual(
      expect.objectContaining({
        code: 'reversed-surface-cell',
        path: 'commands[0].points',
        commandIndex: 0,
      }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('stale revision rejects untouched; huge coordinates reject via the mesh gate', () => {
    const { session, api } = setup()
    const stale = api.execute({ dslVersion: 1, baseRevision: 99, commands: [surfaceCommand()] })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision', revision: 0 })
    expect(session.document.parts).toHaveLength(0)

    const huge = plane(2, 2, () => 0)
    huge[1][1] = [2_000_000, 3_000_000, 0]
    const result = api.execute(batchOf([surfaceCommand({ points: huge, uSegments: 1, vSegments: 1 })]))
    expect(issuesOf(result).length).toBeGreaterThan(0)
    expect(session.document.parts).toHaveLength(0)
    expect(session.canUndo).toBe(false)
  })

  it('smoothShading true tags every face; default leaves flags omitted', () => {
    const smooth = setup()
    expect(smooth.api.execute(batchOf([surfaceCommand({ smoothShading: true })])).ok).toBe(true)
    const smoothPart = smooth.session.document.parts[0]
    expect(smoothPart.mesh.faces.every((face) => face.smoothShading === true)).toBe(true)

    const flat = setup()
    expect(flat.api.execute(batchOf([surfaceCommand()])).ok).toBe(true)
    for (const face of flat.session.document.parts[0].mesh.faces) {
      expect(face.smoothShading).toBeUndefined()
    }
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

describe('create-surface preview (S01)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const SURFACE_BATCH = batchOf([
    surfaceCommand({
      partId: 'previewed',
      points: plane(3, 3, (u, v) => (u === 1 && v === 1 ? 1 : 0)),
      position: { x: 2, y: 0, z: 0 },
    }),
  ])

  it('demo: previews the waved sheet, digest commits it once, one undo restores', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SURFACE_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo S01 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('previewed')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(doc.parts).toHaveLength(0)

    const tampered = batchOf([surfaceCommand({ partId: 'previewed', vSegments: 9 })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...SURFACE_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['previewed'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('rejects stale and busy surface previews before planning', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const stale = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...SURFACE_BATCH, baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    session.begin()
    const busy = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: SURFACE_BATCH,
    })
    expect(busy).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!busy.ok) expect(busy.message).toContain('busy')
    session.cancel()

    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })
})
