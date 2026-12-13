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
  MAX_CORNER_STEPS as DECL_MAX_STEPS,
  MAX_ROUNDED_LOOP_POINTS as DECL_MAX_LOOP,
  MIN_CORNER_STEPS as DECL_MIN_STEPS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_CORNER_STEPS,
  MAX_ROUNDED_LOOP_POINTS,
  MIN_CORNER_STEPS,
  countCornerWedgeGeometry,
  countRoundedBoxGeometry,
} from '../editor/procedural/cornerShapes'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function roundedCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'rounded-box',
    position: { x: 0, y: 0, z: 0 },
    width: 6,
    height: 4,
    depth: 2,
    cornerRadii: [0, 1, 1.5, 0.5],
    cornerSteps: 3,
    ...overrides,
  }
}

function wedgeCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'corner-wedge',
    position: { x: 0, y: 0, z: 0 },
    width: 6,
    depth: 4,
    cornerHeights: [1, 2, 4, 3],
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

describe('create-shape D05 DSL validation', () => {
  it('accepts minimal and full rounded-box and corner-wedge commands', () => {
    expect(validateEditBatch(batchOf([roundedCommand()]))).toEqual([])
    expect(validateEditBatch(batchOf([wedgeCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          roundedCommand({
            partId: 'panel',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Panel',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            cornerSteps: MIN_CORNER_STEPS,
            smoothShading: true,
          }),
          wedgeCommand({ cornerSteps: MAX_CORNER_STEPS }),
        ]),
      ),
    ).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[1].cornerSteps' }),
    )
    expect(
      validateEditBatch(
        batchOf([roundedCommand({ cornerSteps: MAX_CORNER_STEPS, cornerRadii: [2, 2, 2, 2] })]),
      ),
    ).toEqual([])
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_STEPS).toBe(MIN_CORNER_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_CORNER_STEPS)
    expect(DECL_MAX_LOOP).toBe(MAX_ROUNDED_LOOP_POINTS)
  })

  it('rejects missing variant fields and cross-variant fields', () => {
    for (const field of ['width', 'height', 'depth', 'cornerRadii', 'cornerSteps']) {
      const command = roundedCommand()
      delete command[field]
      expect(validateEditBatch(batchOf([command])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    for (const field of ['width', 'depth', 'cornerHeights']) {
      const command = wedgeCommand()
      delete command[field]
      expect(validateEditBatch(batchOf([command])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    // Cross-variant fields reject as unknown-field.
    const cross: Array<[Record<string, unknown>, string]> = [
      [roundedCommand({ cornerHeights: [1, 1, 1, 1] }), 'cornerHeights'],
      [roundedCommand({ segments: 8 }), 'segments'],
      [wedgeCommand({ height: 3 }), 'height'],
      [wedgeCommand({ cornerRadii: [0, 0, 0, 0] }), 'cornerRadii'],
      [wedgeCommand({ rings: 4 }), 'rings'],
    ]
    for (const [command, field] of cross) {
      expect(validateEditBatch(batchOf([command])), field).toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects bad radii, heights, steps, dimensions and overlap with structured codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ width: 0 }, 'invalid-dimensions', 'width'],
      [{ height: Number.NaN }, 'invalid-dimensions', 'height'],
      [{ depth: -1 }, 'invalid-dimensions', 'depth'],
      [{ cornerRadii: [1, 1, 1] }, 'invalid-corner-radius', 'cornerRadii'],
      [{ cornerRadii: [1, -1, 1, 1] }, 'invalid-corner-radius', 'cornerRadii[1]'],
      [{ cornerRadii: 'round' }, 'invalid-corner-radius', 'cornerRadii'],
      // Bottom overlap: 0 + 7 > width 6.
      [{ cornerRadii: [0, 7, 0, 0] }, 'invalid-corner-radius', 'cornerRadii'],
      [{ cornerSteps: 0 }, 'invalid-segments', 'cornerSteps'],
      [{ cornerSteps: MAX_CORNER_STEPS + 1 }, 'invalid-segments', 'cornerSteps'],
      [{ cornerSteps: 1.5 }, 'invalid-segments', 'cornerSteps'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([roundedCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field: field.split('[')[0],
        }),
      )
    }
    const wedgeCases: Array<[Record<string, unknown>, string, string]> = [
      [{ width: 0 }, 'invalid-dimensions', 'width'],
      [{ cornerHeights: [1, 2, 3] }, 'invalid-corner-height', 'cornerHeights'],
      [{ cornerHeights: [1, 0, 3, 4] }, 'invalid-corner-height', 'cornerHeights[1]'],
      [{ cornerHeights: [1, -2, 3, 4] }, 'invalid-corner-height', 'cornerHeights[1]'],
      [{ cornerHeights: [1, Number.POSITIVE_INFINITY, 3, 4] }, 'invalid-corner-height', 'cornerHeights[1]'],
    ]
    for (const [over, code, field] of wedgeCases) {
      const issues = validateEditBatch(batchOf([wedgeCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field: field.split('[')[0],
        }),
      )
    }
    // Unknown shape still invalid-shape now that more variants exist.
    expect(validateEditBatch(batchOf([roundedCommand({ shape: 'hyperboloid' })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
    )
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', 7]) {
      expect(validateEditBatch(batchOf([wedgeCommand({ partId })]))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })
})

describe('create-shape D05 planner', () => {
  it('demo: rounded panel with one square corner beside a four-height wedge, committed once, inspected', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf(
        [
          roundedCommand({ partId: 'panel', position: { x: -6, y: 0, z: 0 } }),
          wedgeCommand({ partId: 'wedge4', position: { x: 6, y: 0, z: 0 } }),
        ],
        { includeCompactResult: true },
      ),
    )
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['panel', 'wedge4'])
    const compact = (result as unknown as { compact?: { createdPartIds: string[] } }).compact
    expect(compact?.createdPartIds).toEqual(['panel', 'wedge4'])

    const panel = findPart(session.document, 'panel')
    expect(panel.name).toBe('Rounded Box')
    const counts = countRoundedBoxGeometry({
      width: 6,
      height: 4,
      depth: 2,
      cornerRadii: [0, 1, 1.5, 0.5],
      cornerSteps: 3,
    })
    expect(panel.mesh.vertices).toHaveLength(counts.vertices)
    expect(panel.mesh.faces).toHaveLength(counts.faces)
    // The square BL corner (-3,-2) exists exactly once per ring (no duplicated tangent endpoint).
    const squareCorners = panel.mesh.vertices.filter(
      (v) => v.position.x === -3 && v.position.y === -2,
    )
    expect(squareCorners).toHaveLength(2)

    const wedge = findPart(session.document, 'wedge4')
    expect(wedge.name).toBe('Corner Wedge')
    expect(wedge.mesh.vertices).toHaveLength(countCornerWedgeGeometry({
      width: 6,
      depth: 4,
      cornerHeights: [1, 2, 4, 3],
    }).vertices)
    expect(wedge.mesh.faces).toHaveLength(7)
    const topY = wedge.mesh.vertices
      .filter((v) => v.position.y > 0)
      .map((v) => v.position.y)
      .sort((a, b) => a - b)
    expect(topY).toEqual([1, 2, 3, 4])
    console.log(
      `demo D05: panel loop=${counts.loopPoints} panelFaces=${panel.mesh.faces.length} wedgeTopHeights=${topY.join(',')} wedgeFaces=${wedge.mesh.faces.length}`,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo?.()).toBe(true)
    expect(findPart(session.document, 'panel').mesh.vertices[0].id).toBe('panel-v0')
  })

  it('omitted partId keeps generated ids; caller id targetable same-batch; group parent works', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig' },
        roundedCommand({ parentGroupId: 'rig' }),
        wedgeCommand({ partId: 'named-wedge', position: { x: 9, y: 0, z: 0 } }),
        { type: 'transform-part', partId: 'named-wedge', position: { x: 12, y: 0, z: 0 } },
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-shape-r0-1', 'named-wedge'])
      expect(result.affected.groupIds).toEqual(['rig'])
    }
    expect(findPart(session.document, 'part-shape-r0-1').parentGroupId).toBe('rig')
    expect(findPart(session.document, 'named-wedge').position.x).toBe(12)
  })

  it('rejects duplicate ids, unknown/part parents and stale revisions with rollback', () => {
    const existing = createPart({ id: 'taken-part', name: 'Taken' })
    const group = createGroup({ id: 'taken-group', name: 'Taken group' })
    const start = createProject({ parts: [existing], groups: [group] })
    const { session, api } = setup(start)

    const dup = api.execute(batchOf([wedgeCommand({ partId: 'taken-part' })]))
    expect(issuesOf(dup)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].partId' }),
    )
    const unknownParent = api.execute(batchOf([roundedCommand({ partId: 'orphan', parentGroupId: 'no-group' })]))
    expect(issuesOf(unknownParent)).toContainEqual(
      expect.objectContaining({ code: 'unknown-group', path: 'commands[0].parentGroupId' }),
    )
    const partParent = api.execute(batchOf([wedgeCommand({ partId: 'orphan2', parentGroupId: 'taken-part' })]))
    expect(issuesOf(partParent)).toContainEqual(
      expect.objectContaining({ code: 'invalid-parent', path: 'commands[0].parentGroupId' }),
    )
    const stale = api.execute({ dslVersion: 1, baseRevision: 99, commands: [wedgeCommand()] })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision', revision: 0 })
    // A valid shape followed by an invalid late command publishes nothing.
    const mixed = api.execute(
      batchOf([roundedCommand({ partId: 'first' }), wedgeCommand({ partId: 'first' })]),
    )
    expect(mixed.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('legacy wedge and chamfered-box primitives via add-part are unchanged', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        { type: 'add-part', primitive: 'wedge', partId: 'legacy-wedge', position: { x: -3, y: 0, z: 0 } },
        { type: 'add-part', primitive: 'chamfered-box', partId: 'legacy-chamfer', position: { x: 3, y: 0, z: 0 } },
      ]),
    )
    expect(result.ok).toBe(true)
    const wedge = findPart(session.document, 'legacy-wedge')
    expect(wedge.mesh.vertices).toHaveLength(6)
    expect(wedge.mesh.faces).toHaveLength(5)
    const chamfer = findPart(session.document, 'legacy-chamfer')
    expect(chamfer.mesh.vertices).toHaveLength(24)
    expect(chamfer.mesh.faces).toHaveLength(26)
  })

  it('superellipsoid variant still works through the shared create-shape path', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        {
          type: 'create-shape',
          shape: 'superellipsoid',
          partId: 'ball',
          position: { x: 0, y: 0, z: 0 },
          width: 2,
          height: 2,
          depth: 2,
          segments: 8,
          rings: 4,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    expect(findPart(session.document, 'ball').name).toBe('Superellipsoid')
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

describe('create-shape D05 preview', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const SHAPE_BATCH = batchOf([
    roundedCommand({ partId: 'previewed-panel' }),
    wedgeCommand({ partId: 'previewed-wedge', position: { x: 8, y: 0, z: 0 } }),
  ])

  it('demo: previews both shapes, digest commits once, tampered digest rejects', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHAPE_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo D05 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('previewed-panel')).toBe(true)
    expect(renderer.partIds.has('previewed-wedge')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const tampered = batchOf([roundedCommand({ partId: 'previewed-panel', width: 9 })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...SHAPE_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['previewed-panel', 'previewed-wedge'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
