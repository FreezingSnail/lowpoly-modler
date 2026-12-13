import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createIdentityTransform, createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch, type EditCommand } from './editDsl'
import {
  MAX_TAPER_PROFILE_KNOTS,
  MIN_TAPER_PROFILE_KNOTS,
  TAPER_PART_DECLARATION,
} from './editBatchDeclarations'
import {
  MAX_TAPER_PROFILE_KNOTS as PURE_MAX_KNOTS,
  MIN_TAPER_PROFILE_KNOTS as PURE_MIN_KNOTS,
} from '../editor/procedural/profileTaper'

type Session = EditorSession

function boxSetup(lockedPartIds: string[] = []) {
  const hull = createPrimitivePart({
    id: 'part-hull',
    name: 'Hull',
    kind: 'box',
    transform: createIdentityTransform(),
  })
  const doc = createProject({ id: 'project-m01', name: 'M01', parts: [hull] })
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api, start: doc }
}

const batchOf = (commands: unknown[], over: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...over,
})

const profileTaper = (over: Record<string, unknown> = {}) => ({
  type: 'taper-part',
  partId: 'part-hull',
  axis: 'y',
  profile: [
    { t: 0, scale: [1, 1] },
    { t: 1, scale: [0.25, 0.25] },
  ],
  ...over,
})

function vertexAt(session: Session, partId: string, x: number, y: number, z: number) {
  const part = session.document.parts.find((candidate) => candidate.id === partId)
  return part?.mesh.vertices.find(
    (vertex) =>
      Math.abs(vertex.position.x - x) < 1e-9 &&
      Math.abs(vertex.position.y - y) < 1e-9 &&
      Math.abs(vertex.position.z - z) < 1e-9,
  )
}

function positionsOf(session: Session, partId: string) {
  const part = session.document.parts.find((candidate) => candidate.id === partId)!
  return part.mesh.vertices.map((vertex) => ({ ...vertex.position }))
}

describe('taper-part profile form (M01)', () => {
  it('linear profile endpoints reproduce the legacy taper exactly', () => {
    const legacy = boxSetup()
    expect(
      legacy.api.execute(
        batchOf([{ type: 'taper-part', partId: 'part-hull', axis: 'y', startFactor: 1, endFactor: 0.25 }]),
      ).ok,
    ).toBe(true)
    const profiled = boxSetup()
    expect(profiled.api.execute(batchOf([profileTaper()])).ok).toBe(true)
    expect(positionsOf(profiled.session, 'part-hull')).toEqual(
      positionsOf(legacy.session, 'part-hull'),
    )
  })

  it('defaults interpolation to linear and scales about the transverse centre', () => {
    const { session, api } = boxSetup()
    expect(api.execute(batchOf([profileTaper({
      axis: 'x',
      profile: [
        { t: 0, scale: [0.5, 2] },
        { t: 1, scale: [2, 0.5] },
      ],
    })])).ok).toBe(true)
    // axis x: transverse order [y, z]; min end (x=-0.5) gets scale [0.5, 2].
    expect(vertexAt(session, 'part-hull', -0.5, -0.25, -1)).toBeDefined()
    expect(vertexAt(session, 'part-hull', 0.5, 1, -0.25)).toBeDefined()
  })

  it('applies asymmetric factors per S02 axis permutation on every axis', () => {
    const cases: Array<{ axis: string; want: [number, number, number] }> = [
      // axis z: [x, y] scaled [2, 3] at the min end.
      { axis: 'z', want: [1, 1.5, -0.5] },
      // axis x: [y, z] scaled [2, 3] at the min end.
      { axis: 'x', want: [-0.5, 1, 1.5] },
      // axis y: [z, x] scaled [2, 3] at the min end.
      { axis: 'y', want: [1.5, -0.5, 1] },
    ]
    for (const { axis, want } of cases) {
      const { session, api } = boxSetup()
      const result = api.execute(batchOf([profileTaper({
        axis,
        profile: [
          { t: 0, scale: [2, 3] },
          { t: 1, scale: [1, 1] },
        ],
      })]))
      expect(result.ok, axis).toBe(true)
      expect(vertexAt(session, 'part-hull', want[0], want[1], want[2]), axis).toBeDefined()
    }
  })

  it('preserves painted corners: face ids, UVs, texture/slot and face references', () => {
    const { session, api } = boxSetup()
    const beforePart = session.document.parts[0]
    const beforeFaces = beforePart.mesh.faces
    expect(api.execute(batchOf([profileTaper({
      profile: [
        { t: 0, scale: [1.5, 0.75] },
        { t: 0.5, scale: [2, 1] },
        { t: 1, scale: [1, 1] },
      ],
    })])).ok).toBe(true)
    const afterPart = session.document.parts[0]
    expect(afterPart.mesh.faces).toBe(beforeFaces)
    expect(afterPart.mesh.faces).toEqual(beforeFaces)
    expect(afterPart.mesh.faces.map((f) => f.id)).toEqual(beforeFaces.map((f) => f.id))
    expect(afterPart.mesh.vertices.map((vtx) => vtx.id)).toEqual(
      beforePart.mesh.vertices.map((vtx) => vtx.id),
    )
    // One undo restores the exact starting document.
    expect(session.undo()).toBe(true)
    expect(session.document.parts[0].mesh.vertices).toEqual(beforePart.mesh.vertices)
  })

  it('identity profile and zero-span axis are exact no-ops returning the identical document', () => {
    const identity = boxSetup()
    const result = identity.api.execute(batchOf([profileTaper({
      profile: [
        { t: 0, scale: [1, 1] },
        { t: 0.5, scale: [1, 1] },
        { t: 1, scale: [1, 1] },
      ],
    })]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(identity.session.document).toBe(identity.start)
    expect(identity.session.canUndo).toBe(false)

    const plane = createPrimitivePart({
      id: 'part-plane',
      name: 'Plane',
      kind: 'plane',
      transform: createIdentityTransform(),
    })
    const flatDoc = createProject({ id: 'project-m01-flat', name: 'Flat', parts: [plane] })
    const flatSession = new EditorSession(flatDoc)
    const flatApi = createLiveEditorApi({ session: flatSession })
    // The plane primitive lies in the XZ plane (zero extent along y):
    // a profile taper along y is a no-op.
    const flatResult = flatApi.execute(batchOf([{
      type: 'taper-part',
      partId: 'part-plane',
      axis: 'y',
      profile: [
        { t: 0, scale: [2, 2] },
        { t: 1, scale: [0.5, 0.5] },
      ],
    }]))
    expect(flatResult.ok).toBe(true)
    expect(flatSession.document).toBe(flatDoc)
    expect(flatSession.canUndo).toBe(false)
  })

  it('locked and unknown parts reject atomically; stale revisions reject before planning', () => {
    const locked = boxSetup(['part-hull'])
    expect(locked.api.execute(batchOf([profileTaper()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = boxSetup()
    const unknown = api.execute(batchOf([profileTaper({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([profileTaper()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('a failing profile command rolls back the whole batch', () => {
    const { session, api, start } = boxSetup()
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-hull', position: { x: 5, y: 0, z: 0 } },
      profileTaper({
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 1, scale: [0, 1] },
        ],
      }),
    ]))
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('nonfinite overflow rejects with collapsed-geometry on profile, atomically', () => {
    const { session, api, start } = boxSetup()
    const result = api.execute(batchOf([profileTaper({
      profile: [
        { t: 0, scale: [1e308, 1e308] },
        { t: 1, scale: [1e308, 1e308] },
      ],
    })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'profile' }),
      )
    }
    expect(session.document).toBe(start)
  })
})

describe('taper-part mixed forms and profile validation (M01)', () => {
  it('rejects profile combined with legacy factors on the legacy fields', () => {
    for (const field of ['startFactor', 'endFactor'] as const) {
      const issues = validateEditBatch(batchOf([profileTaper({ [field]: 1 })]))
      expect(
        issues.some((i) => i.code === 'invalid-taper-form' && i.field === field),
        field,
      ).toBe(true)
    }
    const { session, api, start } = boxSetup()
    expect(api.execute(batchOf([profileTaper({ startFactor: 1, endFactor: 1 })])).ok).toBe(false)
    expect(session.document).toBe(start)
  })

  it('rejects interpolation and region without a profile', () => {
    const legacy = { type: 'taper-part', partId: 'part-hull', axis: 'y', startFactor: 1, endFactor: 2 }
    const withInterpolation = validateEditBatch(batchOf([{ ...legacy, interpolation: 'smooth' }]))
    expect(withInterpolation.some(
      (i) => i.code === 'invalid-taper-form' && i.field === 'interpolation',
    )).toBe(true)
    const withRegion = validateEditBatch(batchOf([
      { ...legacy, region: { axis: 'y', min: -0.5, max: 0.5, falloff: 0 } },
    ]))
    expect(withRegion.some(
      (i) => i.code === 'invalid-taper-form' && i.field === 'region',
    )).toBe(true)
  })

  it('rejects malformed profiles by indexed path', () => {
    const cases: Array<{ profile: unknown; path: string }> = [
      { profile: [{ t: 0, scale: [1, 1] }], path: 'commands[0].profile' },
      {
        profile: [
          { t: 0.2, scale: [1, 1] },
          { t: 1, scale: [1, 1] },
        ],
        path: 'commands[0].profile',
      },
      {
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 0.5, scale: [1, 1] },
          { t: 0.5, scale: [1, 1] },
          { t: 1, scale: [1, 1] },
        ],
        path: 'commands[0].profile[2].t',
      },
      {
        profile: [
          { t: 0, scale: [0, 1] },
          { t: 1, scale: [1, 1] },
        ],
        path: 'commands[0].profile[0].scale[0]',
      },
      {
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 1, scale: [1, -1] },
        ],
        path: 'commands[0].profile[1].scale[1]',
      },
      {
        profile: [
          { t: 0, scale: [1] },
          { t: 1, scale: [1, 1] },
        ],
        path: 'commands[0].profile[0].scale',
      },
      {
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 1, scale: [1, 1], frobnicate: 1 },
        ],
        path: 'commands[0].profile[1].frobnicate',
      },
    ]
    for (const { profile, path } of cases) {
      const issues = validateEditBatch(batchOf([profileTaper({ profile })]))
      expect(issues.some((i) => i.code === 'invalid-taper-profile' && i.path === path), path).toBe(true)
    }
    const tooMany = validateEditBatch(batchOf([profileTaper({
      profile: Array.from({ length: 65 }, (_, i) => ({ t: i / 64, scale: [1, 1] })),
    })]))
    expect(tooMany.some((i) => i.code === 'invalid-taper-profile')).toBe(true)
  })

  it('rejects unknown interpolation and bezier profiles missing handles', () => {
    const badMode = validateEditBatch(batchOf([profileTaper({ interpolation: 'cubic' })]))
    expect(badMode.some(
      (i) => i.code === 'invalid-taper-interpolation' && i.field === 'interpolation',
    )).toBe(true)
    const missingHandles = validateEditBatch(batchOf([profileTaper({
      interpolation: 'bezier',
      profile: [
        { t: 0, scale: [1, 1] },
        { t: 1, scale: [2, 2] },
      ],
    })]))
    expect(missingHandles.some(
      (i) => i.code === 'invalid-taper-profile' && i.path === 'commands[0].profile[0].out',
    )).toBe(true)
  })

  it('rejects malformed regions by field path', () => {
    const cases: Array<{ region: unknown; path: string }> = [
      { region: { axis: 'y', min: 0.5, max: 0.5 }, path: 'commands[0].region.max' },
      { region: { axis: 'y', min: 1, max: 0 }, path: 'commands[0].region.max' },
      { region: { axis: 'y', min: -1, max: 1, falloff: 1.5 }, path: 'commands[0].region.falloff' },
      { region: { axis: 'y', min: -1, max: 1, falloff: -0.5 }, path: 'commands[0].region.falloff' },
      { region: { axis: 'w', min: -1, max: 1 }, path: 'commands[0].region.axis' },
      { region: { axis: 'y', max: 1 }, path: 'commands[0].region.min' },
      { region: { axis: 'y', min: -1, max: 1, extra: 1 }, path: 'commands[0].region.extra' },
    ]
    for (const { region, path } of cases) {
      const issues = validateEditBatch(batchOf([profileTaper({ region })]))
      expect(issues.some((i) => i.code === 'invalid-taper-region' && i.path === path), path).toBe(true)
    }
  })

  it('declaration pins knot bounds equal to the pure module bounds', () => {
    expect(MIN_TAPER_PROFILE_KNOTS).toBe(PURE_MIN_KNOTS)
    expect(MAX_TAPER_PROFILE_KNOTS).toBe(PURE_MAX_KNOTS)
    const fields = new Map(TAPER_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('profile')?.required).toBe(false)
    expect(fields.get('interpolation')?.required).toBe(false)
    expect(fields.get('region')?.required).toBe(false)
    expect(fields.get('startFactor')?.required).toBe(false)
    expect(fields.get('endFactor')?.required).toBe(false)
    expect(TAPER_PART_DECLARATION.atLeastOneOf).toEqual([
      ['startFactor', 'endFactor'],
      ['profile'],
    ])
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

function previewApi(session: Session) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
  const renderer = new StubRenderer()
  const api = createLiveEditorApi({
    session,
    renderOptions: {
      rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
    },
  })
  return { renderer, api }
}

describe('taper-part profile preview (M01 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, start } = boxSetup()
    const { renderer, api } = previewApi(session)
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([profileTaper()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-hull')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const tampered = batchOf([profileTaper({
      profile: [
        { t: 0, scale: [1, 1] },
        { t: 1, scale: [0.5, 0.5] },
      ],
    })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([profileTaper()]), previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    expect(vertexAt(session, 'part-hull', 0.125, 0.5, 0.125)).toBeDefined()

    const stale = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: { ...batchOf([profileTaper()]), baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
  })
})

describe('M01 demo: four scale controls on a named loft', () => {
  const loftCommand = {
    type: 'loft-profile',
    partId: 'demo-hull',
    position: { x: 0, y: 0, z: 0 },
    profileMode: 'parametric',
    axis: 'z',
    segments: 24,
    interpolation: 'catmull-rom',
    subdivisions: 12,
    smoothShading: true,
    stations: [
      { at: -90, shape: 'superellipse', width: 24, upperHeight: 6, lowerHeight: 6, offsetY: 0, exponent: 0.75 },
      { at: -45, shape: 'superellipse', width: 36, upperHeight: 5, lowerHeight: 10, offsetY: 0, exponent: 0.75 },
      { at: 0, shape: 'superellipse', width: 32, upperHeight: 5, lowerHeight: 9, offsetY: 0.5, exponent: 0.75 },
      { at: 45, shape: 'superellipse', width: 20, upperHeight: 4, lowerHeight: 6, offsetY: 2, exponent: 0.75 },
      { at: 90, shape: 'superellipse', width: 4, upperHeight: 2, lowerHeight: 2, offsetY: 4, exponent: 0.75 },
    ],
  }

  function ringExtent(session: Session, partId: string, at: number) {
    const part = session.document.parts.find((c) => c.id === partId)!
    const ring = part.mesh.vertices.filter((vtx) => Math.abs(vtx.position.z - at) < 1e-9)
    const extent = (key: 'x' | 'y') =>
      Math.max(...ring.map((vtx) => vtx.position[key])) -
      Math.min(...ring.map((vtx) => vtx.position[key]))
    return { width: extent('x'), height: extent('y'), count: ring.length }
  }

  it('changing width and height across four controls is inspected in bounds', () => {
    const session = new EditorSession(createProject({
      id: 'project-m01-demo',
      name: 'M01 demo',
    }))
    const api = createLiveEditorApi({ session })
    expect(api.execute(batchOf([loftCommand])).ok).toBe(true)
    const before45 = ringExtent(session, 'demo-hull', -45)
    const before45Pos = ringExtent(session, 'demo-hull', 45)
    expect(before45).toMatchObject({ width: 36, count: 24 })
    expect(before45Pos.width).toBeCloseTo(20, 9)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'taper-part',
        partId: 'demo-hull',
        axis: 'z',
        // Four scale controls (default linear interpolation): identity ends,
        // wider/flatter at t=0.25 (z=-45), narrower/taller at t=0.75 (z=45).
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 0.25, scale: [1.5, 0.8] },
          { t: 0.75, scale: [0.7, 1.4] },
          { t: 1, scale: [1, 1] },
        ],
      }] as unknown as EditCommand[],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['demo-hull'])

    const afterNeg = ringExtent(session, 'demo-hull', -45)
    const afterPos = ringExtent(session, 'demo-hull', 45)
    // Width 36 -> 54 at z=-45; height extent (5+10)/2=7.5 -> 6 (scaled by 0.8).
    expect(afterNeg.width).toBeCloseTo(54, 9)
    expect(afterNeg.height).toBeCloseTo(6, 9)
    // Width 20 -> 14 at z=45.
    expect(afterPos.width).toBeCloseTo(14, 9)
    // Axial coordinates are retained verbatim.
    const part = session.document.parts.find((c) => c.id === 'demo-hull')!
    expect(part.mesh.vertices).toHaveLength(49 * 24)
    console.log(
      `demo M01: ring z=-45 width ${before45.width}->${afterNeg.width}, ` +
      `ring z=45 width ${before45Pos.width}->${afterPos.width}`,
    )
    expect(session.undo()).toBe(true)
    expect(ringExtent(session, 'demo-hull', -45).width).toBeCloseTo(36, 9)
  })

  it('region fade pins rings outside the region and blends inside it', () => {
    const session = new EditorSession(createProject({
      id: 'project-m01-region',
      name: 'M01 region',
    }))
    const api = createLiveEditorApi({ session })
    expect(api.execute(batchOf([{ ...loftCommand, subdivisions: 1 }])).ok).toBe(true)
    const before = positionsOf(session, 'demo-hull')
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'taper-part',
        partId: 'demo-hull',
        axis: 'z',
        profile: [
          { t: 0, scale: [2, 2] },
          { t: 1, scale: [2, 2] },
        ],
        region: { axis: 'z', min: -45, max: 45, falloff: 45 },
      }] as unknown as EditCommand[],
    })
    expect(result.ok).toBe(true)
    const part = session.document.parts.find((c) => c.id === 'demo-hull')!
    part.mesh.vertices.forEach((vertex, i) => {
      const z = before[i].z
      if (Math.abs(z) === 45 || Math.abs(z) === 90) {
        // Fade boundaries and outside: pinned exactly.
        expect(vertex.position).toEqual(before[i])
      }
    })
    // Centre ring (z=0, weight 1) doubles about the transverse centre.
    expect(ringExtent(session, 'demo-hull', 0).width).toBeCloseTo(64, 9)
    expect(ringExtent(session, 'demo-hull', -45).width).toBeCloseTo(36, 9)
    if (result.ok) {
      const movedIds = part.mesh.vertices
        .filter((vertex, i) =>
          vertex.position.x !== before[i].x ||
          vertex.position.y !== before[i].y ||
          vertex.position.z !== before[i].z)
        .map((vertex) => vertex.id)
      expect(result.affected.vertexIds).toEqual(movedIds)
      expect(movedIds.length).toBeGreaterThan(0)
    }
  })

  it('catmull-rom overshoot below zero rejects with collapsed-geometry atomically', () => {
    const session = new EditorSession(createProject({
      id: 'project-m01-overshoot',
      name: 'M01 overshoot',
    }))
    const api = createLiveEditorApi({ session })
    expect(api.execute(batchOf([loftCommand])).ok).toBe(true)
    const start = session.document
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'taper-part',
        partId: 'demo-hull',
        axis: 'z',
        interpolation: 'catmull-rom',
        profile: [
          { t: 0, scale: [1, 1] },
          { t: 0.5, scale: [0.01, 0.01] },
          { t: 1, scale: [0.01, 0.01] },
        ],
      }] as unknown as EditCommand[],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'profile' }),
      )
    }
    expect(session.document).toBe(start)
  })
})
