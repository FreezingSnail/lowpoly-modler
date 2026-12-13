import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLoftMesh, type LoftStation } from '../editor/primitives'
import {
  LOFT_CAP_TYPE_VALUES as BUILDER_CAP_TYPES,
  MAX_ROUND_CAP_STEPS as BUILDER_MAX_CAP_STEPS,
  MAX_OUTLINE_LOFT_SEGMENTS as BUILDER_MAX_SEGMENTS,
  MIN_ROUND_CAP_STEPS as BUILDER_MIN_CAP_STEPS,
  MIN_OUTLINE_LOFT_SEGMENTS as BUILDER_MIN_SEGMENTS,
  OUTLINE_LOFT_INTERPOLATION_VALUES,
  OUTLINE_LOFT_PROFILE_MODE,
} from '../editor/procedural/loftEnds'
import { validateEditBatch } from './editDsl'
import {
  LOFT_CAP_TYPE_VALUES as DECL_CAP_TYPES,
  MAX_OUTLINE_LOFT_SEGMENTS as DECL_MAX_SEGMENTS,
  MAX_ROUND_CAP_STEPS as DECL_MAX_CAP_STEPS,
  MIN_OUTLINE_LOFT_SEGMENTS as DECL_MIN_SEGMENTS,
  MIN_ROUND_CAP_STEPS as DECL_MIN_CAP_STEPS,
  OUTLINE_LOFT_INTERPOLATION_VALUES as DECL_INTERPOLATION_VALUES,
  OUTLINE_LOFT_PROFILE_MODE_VALUES,
} from './editBatchDeclarations'
import { createLiveEditorApi } from './liveEditorApi'

const CUSTOM_POINTS = [
  { x: -3, y: -2 },
  { x: 3.5, y: -1.5 },
  { x: 2, y: 1 },
  { x: 0.5, y: 3 },
  { x: -2.5, y: 1.5 },
]

function roundedStation(at: number, overrides: Record<string, unknown> = {}) {
  return {
    at,
    shape: 'rounded-rectangle',
    width: 8,
    height: 6,
    cornerRadii: [2, 1, 1, 2],
    ...overrides,
  }
}

// Demo: asymmetric custom section blends into a rounded rectangular body,
// pointed start, round end.
function demoCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'loft-profile',
    partId: 'body',
    position: { x: 0, y: 0, z: 0 },
    profileMode: 'outline',
    axis: 'z',
    segments: 16,
    interpolation: 'linear',
    subdivisions: 2,
    smoothShading: true,
    capStart: { type: 'point', depth: 3 },
    capEnd: { type: 'round', depth: 4, steps: 3 },
    stations: [
      { at: -10, shape: 'custom', points: CUSTOM_POINTS },
      roundedStation(0, { width: 7, height: 5, cornerRadii: [1.5, 1.5, 1, 1] }),
      roundedStation(10, { width: 6, height: 4.4, cornerRadii: [2, 0.5, 0.5, 2] }),
    ],
    ...overrides,
  }
}

function rect(w: number, h: number) {
  return [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ]
}

const DEMO_LEGACY_STATIONS: LoftStation[] = [
  { z: 0, points: rect(4, 3) },
  { z: 2, points: rect(3, 2) },
]

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function setup(document: ProjectDocument = createProject()) {
  const doc = document
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session })
  return { doc, session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }

function signedVolume(mesh: Mesh): number {
  const byId = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    for (let i = 1; i + 1 < pts.length; i += 1) {
      volume += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
    }
  }
  return volume
}

describe('outline loft constants', () => {
  it('declaration mirrors pin the builder constants equal', () => {
    expect(DECL_MIN_SEGMENTS).toBe(BUILDER_MIN_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(BUILDER_MAX_SEGMENTS)
    expect(DECL_MIN_CAP_STEPS).toBe(BUILDER_MIN_CAP_STEPS)
    expect(DECL_MAX_CAP_STEPS).toBe(BUILDER_MAX_CAP_STEPS)
    expect(BUILDER_MIN_CAP_STEPS).toBe(2)
    expect(BUILDER_MAX_CAP_STEPS).toBe(8)
    expect([...DECL_CAP_TYPES]).toEqual([...BUILDER_CAP_TYPES])
    expect([...DECL_INTERPOLATION_VALUES]).toEqual([...OUTLINE_LOFT_INTERPOLATION_VALUES])
    expect([...OUTLINE_LOFT_PROFILE_MODE_VALUES]).toEqual([OUTLINE_LOFT_PROFILE_MODE])
    expect(OUTLINE_LOFT_PROFILE_MODE).toBe('outline')
  })
})

describe('outline loft DSL validation', () => {
  const issuesOf = (commands: unknown[]) => validateEditBatch(batchOf(commands))

  it('accepts the demo outline loft and the unchanged legacy/parametric forms', () => {
    expect(issuesOf([demoCommand()])).toEqual([])
    expect(issuesOf([{
      type: 'loft-profile',
      position: { x: 0, y: 0, z: 0 },
      stations: DEMO_LEGACY_STATIONS,
    }])).toEqual([])
    expect(issuesOf([{
      type: 'loft-profile',
      position: { x: 0, y: 0, z: 0 },
      profileMode: 'parametric',
      segments: 8,
      stations: [
        { at: 0, width: 4, height: 2 },
        { at: 1, width: 2, height: 1 },
      ],
    }])).toEqual([])
  })

  it('rejects mode mismatches in both directions', () => {
    // Outline mode with legacy station records.
    expect(issuesOf([demoCommand({ stations: DEMO_LEGACY_STATIONS })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-outline-station' }),
    )
    // Outline fields without the mode (segments already requires parametric or outline).
    const noMode = demoCommand()
    delete (noMode as Record<string, unknown>).profileMode
    expect(issuesOf([noMode])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-profile-mode', path: 'commands[0].profileMode' }),
    )
    // Bogus mode value.
    expect(issuesOf([demoCommand({ profileMode: 'explicit' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-profile-mode' }),
    )
    // Bézier is not an outline interpolation (no handle outlines in v1).
    expect(issuesOf([demoCommand({ interpolation: 'bezier' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-interpolation', path: 'commands[0].interpolation' }),
    )
    expect(issuesOf([demoCommand({ axis: 'w' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-axis', path: 'commands[0].axis' }),
    )
  })

  it('requires segments (3-32), divisible by 4 with rounded stations', () => {
    const noSegments = demoCommand()
    delete (noSegments as Record<string, unknown>).segments
    expect(issuesOf([noSegments])).toContainEqual(
      expect.objectContaining({ code: 'missing-field', path: 'commands[0].segments' }),
    )
    for (const segments of [2, 33, 4.5]) {
      expect(issuesOf([demoCommand({ segments })])).toContainEqual(
        expect.objectContaining({ code: 'invalid-segments', path: 'commands[0].segments' }),
      )
    }
    expect(issuesOf([demoCommand({ segments: 14 })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-segments', path: 'commands[0].segments' }),
    )
    // All-custom lofts accept any segment count in range.
    expect(issuesOf([demoCommand({
      segments: 13,
      stations: [
        { at: -10, shape: 'custom', points: CUSTOM_POINTS },
        { at: 10, shape: 'custom', points: rect(4, 3) },
      ],
    })])).toEqual([])
  })

  it('rejects clockwise and non-simple custom outlines; different authored counts pass', () => {
    const clockwise = [...CUSTOM_POINTS].reverse()
    expect(issuesOf([demoCommand({
      stations: [
        { at: -10, shape: 'custom', points: clockwise },
        roundedStation(10),
      ],
    })])).toContainEqual(
      expect.objectContaining({ code: 'clockwise-loft-section', path: 'commands[0].stations[0].points' }),
    )
    const bowtie = [
      { x: 0, y: 0 }, { x: 3, y: 3 }, { x: 3, y: 0 }, { x: 0, y: 2 },
    ]
    expect(issuesOf([demoCommand({
      stations: [
        { at: -10, shape: 'custom', points: bowtie },
        roundedStation(10),
      ],
    })])).toContainEqual(
      expect.objectContaining({ code: 'self-intersecting-loft-section' }),
    )
    // Different authored point counts (5 custom + triangle) resample to segments.
    expect(issuesOf([demoCommand({
      stations: [
        { at: -10, shape: 'custom', points: CUSTOM_POINTS },
        { at: 10, shape: 'custom', points: rect(4, 3).slice(0, 3) },
      ],
    })])).toEqual([])
  })

  it('rejects malformed caps and cap overrides', () => {
    const capIssue = (overrides: Record<string, unknown>) =>
      issuesOf([demoCommand(overrides)])
    expect(capIssue({ capEnd: 'round' })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capEnd' }),
    )
    expect(capIssue({ capStart: { type: 'point', depth: 0 } })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capStart.depth' }),
    )
    expect(capIssue({ capEnd: { type: 'round', depth: 2, steps: 9 } })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capEnd.steps' }),
    )
    expect(capIssue({ capEnd: { type: 'point', depth: 2, steps: 3 } })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capEnd.steps' }),
    )
    expect(capIssue({ capStart: 'dome' })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capStart' }),
    )
    // Legacy boolean caps are rejected in outline mode (simultaneous caps / override).
    expect(capIssue({ caps: true })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].caps' }),
    )
    expect(capIssue({ caps: false })).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].caps' }),
    )
    // Explicit caps are outline-only in v1: legacy and parametric reject them.
    expect(issuesOf([{
      type: 'loft-profile',
      position: { x: 0, y: 0, z: 0 },
      stations: DEMO_LEGACY_STATIONS,
      capStart: 'point',
    }])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capStart' }),
    )
    expect(issuesOf([{
      type: 'loft-profile',
      position: { x: 0, y: 0, z: 0 },
      profileMode: 'parametric',
      segments: 8,
      capEnd: { type: 'round', depth: 1, steps: 2 },
      stations: [
        { at: 0, width: 4, height: 2 },
        { at: 1, width: 2, height: 1 },
      ],
    }])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-cap', path: 'commands[0].capEnd' }),
    )
    // Legacy boolean caps keep working untouched (validated clean).
    expect(issuesOf([{
      type: 'loft-profile',
      position: { x: 0, y: 0, z: 0 },
      stations: DEMO_LEGACY_STATIONS,
      caps: false,
    }])).toEqual([])
  })
})

describe('outline loft planner', () => {
  it('demo: asymmetric custom → rounded body, point start and round end, closed volume, one undo', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([demoCommand()]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['body'])
    const part = findPart(session.document, 'body')
    // 5 rings x 16 + 1 start pole + round end (2 rings x 16 + pole) = 114.
    expect(part.mesh.vertices).toHaveLength(114)
    expect(part.mesh.vertices[0].id).toBe('body-v0')
    // Seam: ring 0 vertex 0 is the authored custom corner zero verbatim.
    expect(part.mesh.vertices[0].position).toEqual({ x: -3, y: -2, z: -10 })
    // No duplicate poles: exactly one vertex at each pole position.
    expect(part.mesh.vertices.filter((v) => v.position.z === -13)).toHaveLength(1)
    expect(part.mesh.vertices.filter((v) => v.position.z === 14)).toHaveLength(1)
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    console.log(
      `demo S03: vertices=${part.mesh.vertices.length} faces=${part.mesh.faces.length} startPoleZ=-13 endPoleZ=14 volume=${signedVolume(part.mesh).toFixed(3)}`,
    )
    const idsBefore = part.mesh.vertices.map((v) => v.id)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'body').mesh.vertices.map((v) => v.id)).toEqual(idsBefore)
  })

  it('open vs point vs round ends compared in one batch', () => {
    const { session, api } = setup()
    const ends = (partId: string, capStart: unknown, capEnd: unknown) =>
      demoCommand({ partId, capStart, capEnd, subdivisions: 1 })
    const result = api.execute(batchOf([
      ends('openEnds', 'open', 'open'),
      ends('pointEnds', { type: 'point', depth: 2 }, { type: 'point', depth: 2 }),
      ends('roundEnds', { type: 'round', depth: 2, steps: 2 }, { type: 'round', depth: 2, steps: 2 }),
      ends('flatEnds', 'flat', 'flat'),
    ]))
    expect(result.ok).toBe(true)
    // 3 rings x 16 = 48 side vertices for every variant.
    expect(findPart(session.document, 'openEnds').mesh.vertices).toHaveLength(48)
    const pointPart = findPart(session.document, 'pointEnds')
    expect(pointPart.mesh.vertices).toHaveLength(50)
    expect(pointPart.mesh.vertices.filter((v) => v.position.z === -12)).toHaveLength(1)
    expect(pointPart.mesh.vertices.filter((v) => v.position.z === 12)).toHaveLength(1)
    expect(signedVolume(pointPart.mesh)).toBeGreaterThan(0)
    const roundPart = findPart(session.document, 'roundEnds')
    expect(roundPart.mesh.vertices).toHaveLength(48 + 2 * 17)
    expect(roundPart.mesh.vertices.filter((v) => v.position.z === -12)).toHaveLength(1)
    expect(roundPart.mesh.vertices.filter((v) => v.position.z === 12)).toHaveLength(1)
    expect(signedVolume(roundPart.mesh)).toBeGreaterThan(0)
    const flatPart = findPart(session.document, 'flatEnds')
    // Flat ends are centre-vertex fans: 48 ring vertices + 2 centres.
    expect(flatPart.mesh.vertices).toHaveLength(50)
    expect(flatPart.mesh.vertices.filter((v) => v.position.z === -10)).toHaveLength(17)
    expect(signedVolume(flatPart.mesh)).toBeGreaterThan(0)
    // Open shell stays open: no 16-gon caps.
    expect(findPart(session.document, 'openEnds').mesh.faces.every((f) => f.vertexIds.length <= 4)).toBe(true)
  })

  it('legacy boolean caps and parametric caps keep their exact legacy forms', () => {
    const { session, api } = setup()
    const legacy = api.execute(batchOf([{
      type: 'loft-profile',
      partId: 'roof',
      position: { x: 0, y: 0, z: 0 },
      stations: DEMO_LEGACY_STATIONS,
    }]))
    expect(legacy.ok).toBe(true)
    const part = findPart(session.document, 'roof')
    const direct = createLoftMesh({ idPrefix: 'roof', stations: DEMO_LEGACY_STATIONS })
    expect(part.mesh.vertices.map((v) => [v.id, v.position])).toEqual(
      direct.vertices.map((v) => [v.id, v.position]),
    )
    expect(part.mesh.faces.map((f) => [f.id, f.vertexIds])).toEqual(
      direct.faces.map((f) => [f.id, f.vertexIds]),
    )
    expect(signedVolume(part.mesh)).toBeCloseTo(53 / 3, 9)

    const param = setup()
    const paramResult = param.api.execute(batchOf([{
      type: 'loft-profile',
      partId: 'hullish',
      position: { x: 0, y: 0, z: 0 },
      profileMode: 'parametric',
      segments: 8,
      caps: false,
      stations: [
        { at: 0, width: 4, height: 2 },
        { at: 1, width: 2, height: 1 },
      ],
    }]))
    expect(paramResult.ok).toBe(true)
    expect(findPart(param.session.document, 'hullish').mesh.faces.every((f) => f.vertexIds.length !== 8)).toBe(true)
  })

  it('rejects duplicate partId and unknown parent without publishing; rolls back earlier work', () => {
    const dup = setup()
    const dupResult = dup.api.execute(batchOf([demoCommand(), demoCommand()]))
    expect(dupResult.ok).toBe(false)
    if (!dupResult.ok) {
      expect(dupResult.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', path: 'commands[1].partId' }),
      )
    }
    expect(dup.session.document.parts).toHaveLength(0)
    expect(dup.session.revision).toBe(0)

    const orphan = setup()
    const orphanResult = orphan.api.execute(batchOf([demoCommand({ parentGroupId: 'nope' })]))
    expect(orphanResult.ok).toBe(false)
    expect(orphan.session.document.parts).toHaveLength(0)

    const rollback = setup()
    const rollbackResult = rollback.api.execute(batchOf([
      demoCommand(),
      { type: 'transform-part', partId: 'missing', position: { x: 1, y: 0, z: 0 } },
    ]))
    expect(rollbackResult.ok).toBe(false)
    expect(rollback.session.document.parts).toHaveLength(0)
    expect(rollback.session.revision).toBe(0)
  })

  it('over-budget outline grid rejects on stations before sampling (mesh caps, budget+overflow)', () => {
    const { session, api } = setup()
    // 257 rings x 32 segments = 8224 vertices > 8192 generated-mesh cap.
    const result = api.execute(batchOf([demoCommand({
      segments: 32,
      subdivisions: 256,
      stations: [
        { at: -10, shape: 'custom', points: CUSTOM_POINTS },
        roundedStation(10),
      ],
      capStart: 'open',
      capEnd: 'open',
    })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[0].stations',
        }),
      )
    }
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
  })

  it('generated part id when partId omitted; same-batch transform targets the named body', () => {
    const generated = setup()
    const command = demoCommand()
    delete (command as Record<string, unknown>).partId
    expect(generated.api.execute(batchOf([command])).ok).toBe(true)
    expect(generated.session.document.parts[0].id).toBe('part-loft-r0-0')

    const named = setup()
    const result = named.api.execute(batchOf([
      demoCommand(),
      { type: 'transform-part', partId: 'body', position: { x: 5, y: 0, z: 0 } },
    ]))
    expect(result.ok).toBe(true)
    expect(findPart(named.session.document, 'body').position.x).toBe(5)
    expect(named.session.undo()).toBe(true)
    expect(named.session.document.parts).toHaveLength(0)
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

describe('outline loft preview (S03)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('demo body: previews from front/side/three-quarter stub views, digest commits once, one undo', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const batch = batchOf([demoCommand()])
    const views = [
      { name: 'front', yawDegrees: 0, tiltDegrees: -20 },
      { name: 'side', yawDegrees: 90, tiltDegrees: -20 },
      { name: 'three-quarter', yawDegrees: 45, tiltDegrees: -35 },
    ] as const
    let digest = ''
    for (const view of views) {
      renderer.partIds.clear()
      const preview = await api.renderScene({
        baseRevision: 0,
        width: 64,
        height: 64,
        yawDegrees: view.yawDegrees,
        tiltDegrees: view.tiltDegrees,
        previewBatch: batch,
      })
      expect(preview.ok, `${view.name}: ${preview.ok ? '' : preview.code}`).toBe(true)
      if (!preview.ok) continue
      expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
      digest = preview.previewDigest ?? ''
      expect(renderer.partIds.has('body'), view.name).toBe(true)
    }
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(doc.parts).toHaveLength(0)
    console.log(
      `demo S03 preview: vertices=114 caps=point+round digest=${digest} views=${views.map((v) => v.name).join(',')}`,
    )

    const tampered = batchOf([demoCommand({ segments: 12 })])
    const mismatch = api.execute({ ...tampered, previewDigest: digest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...batch, previewDigest: digest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['body'])
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
  })

  it('rejects stale outline previews before planning', async () => {
    const { session, renderer, api } = previewSetup()
    const stale = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: { ...batchOf([demoCommand()]), baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(renderer.partIds.size).toBe(0)
    expect(session.document.parts).toHaveLength(0)
  })
})
