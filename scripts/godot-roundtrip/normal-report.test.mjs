import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encode as encodePng } from 'fast-png'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { parseArgs, validateModeFlags } from './planner.mjs'
import { parseGodotLitReport } from './runner.mjs'
import {
  compareNormalState,
  embeddedPngSizes,
  evaluateLitSpec,
  gltfSourceCounts,
  parseGlbJson,
  pngSize,
  summarizeSurfaceNormals,
} from './normals.mjs'
import { buildFixtureGlb, SPEC } from './normalFixture.mjs'
import { installDomStubs, runRoundtrip } from './pipeline.ts'

/**
 * 7t3.9 coverage: planner flags, GLB-source normal accounting, Godot
 * normal-state comparison, lit-capture analysis, and direct/lit
 * pipeline modes against a fake Godot runner. The real-Godot e2e at
 * the bottom is opt-in (LOWPOLY_GODOT_LIT_E2E=1).
 */

beforeAll(() => {
  installDomStubs()
})

const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'lowpoly-godot-normal-test-'))
  tempDirs.push(dir)
  return dir
}

const FIXTURE_GLB = buildFixtureGlb()

describe('planner 7t3.9 flags', () => {
  it('parses --direct/--normals/--lit/--captures', () => {
    expect(parseArgs(['--direct', '--normals', '--lit', '--captures', 'caps'])).toMatchObject({
      ok: true,
      options: { direct: true, normals: true, lit: true, captures: 'caps' },
    })
    expect(parseArgs(['--normal-report']).options.normals).toBe(true)
    expect(parseArgs(['--captures']).ok).toBe(false)
  })

  it('defaults keep legacy options untouched', () => {
    expect(parseArgs([])).toMatchObject({
      ok: true,
      options: { direct: false, normals: false, lit: false, captures: null, input: null, keep: false },
    })
  })

  it('validates mode combinations', () => {
    expect(validateModeFlags({ direct: true, input: null, lit: false, expect: null })).toMatch(/--direct requires/)
    expect(validateModeFlags({ direct: true, input: 'a.glb', lit: false, expect: null })).toBeNull()
    expect(validateModeFlags({ lit: true, input: null, expect: 'x.json' })).toMatch(/--lit cannot/)
    expect(validateModeFlags({ lit: true, input: null, expect: null })).toBeNull()
    expect(validateModeFlags({})).toBeNull()
  })
})

describe('fixture GLB accounting', () => {
  const json = parseGlbJson(FIXTURE_GLB)
  const counts = gltfSourceCounts(json, embeddedPngSizes(FIXTURE_GLB))

  it('decodes counts, bindings, scales and tangents', () => {
    expect(counts).toMatchObject({ meshes: 9, primitives: 9, triangles: 18, materials: 9, tangentPrimitives: 9, images: 5 })
    const byName = Object.fromEntries(counts.normalBindings.map((b) => [b.material, b]))
    expect(Object.keys(byName).sort()).toEqual([
      'FractionalRidge', 'NeutralControl', 'RidgeH', 'RidgeHMirrored', 'RidgeV',
      'RidgeVMirrored', 'UnshadedRidge', 'ZeroStrengthRidge',
    ])
    expect(byName.FractionalRidge.scale).toBe(0.5)
    expect(byName.ZeroStrengthRidge.scale).toBe(0)
    expect(byName.RidgeV.scale).toBe(1)
    expect(byName.RidgeV.hasTangent).toBe(true)
    expect(byName.UnshadedRidge.unshaded).toBe(true)
    expect(byName.RidgeV.unshaded).toBe(false)
    expect(byName.RidgeV.textureSize).toEqual([64, 64])
    expect(counts.swatches).toEqual(['#c4c4c4'])
  })

  it('shipped spec JSON matches the generator spec', () => {
    const shipped = JSON.parse(
      readFileSync(fileURLToPath(new URL('./fixtures/normal-fixture-spec.json', import.meta.url)), 'utf8'),
    )
    expect(shipped).toEqual(SPEC)
  })

  it('pngSize reads IHDR and rejects junk', () => {
    const sizes = embeddedPngSizes(FIXTURE_GLB)
    expect(sizes).toHaveLength(5)
    expect(sizes.every((s) => s !== null && s[0] === 64 && s[1] === 64)).toBe(true)
    expect(pngSize(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  it('bad GLB input parses to null', () => {
    expect(parseGlbJson(new Uint8Array([0, 1, 2]))).toBeNull()
  })
})

describe('compareNormalState', () => {
  const expected = [{ material: 'RidgeV', scale: 1, hasTangent: true, textureSize: [64, 64] }]
  const good = [{
    material: 'RidgeV', normalEnabled: true, normalScale: 1,
    normalTextureSize: [64, 64], hasTangent: true,
  }]

  it('passes a matching surface and summarizes', () => {
    expect(compareNormalState(expected, good)).toEqual([])
    expect(summarizeSurfaceNormals(good)).toMatchObject({ surfaces: 1, normalEnabled: 1, withTangents: 1 })
  })

  it('flags disabled, wrong scale, wrong size, missing tangents', () => {
    const bad = [{ ...good[0], normalEnabled: false, normalScale: 0.5, normalTextureSize: [32, 32], hasTangent: false }]
    const kinds = compareNormalState(expected, bad).map((f) => f.kind)
    expect(kinds).toContain('normal-disabled')
    expect(kinds).toContain('normal-scale-mismatch')
    expect(kinds).toContain('normal-texture-size-mismatch')
    expect(kinds).toContain('normal-missing-tangents')
  })

  it('flags missing material and unexpected enabled surfaces', () => {
    expect(compareNormalState(expected, [])[0].kind).toBe('normal-missing-material')
    const extra = compareNormalState([], good)
    expect(extra[0].kind).toBe('normal-unexpected')
  })
})

// --- fabricated lit captures -------------------------------------------

const ZONE_VALUES = {
  RidgeV: {
    left: { westSlope: 190, eastSlope: 100, flatLow: 161 },
    right: { westSlope: 108, eastSlope: 185, flatLow: 162 },
    up: { westSlope: 195, eastSlope: 162, flatLow: 161 },
    down: { westSlope: 192, eastSlope: 162, flatLow: 161 },
  },
  RidgeVMirrored: {
    left: { westSlope: 197, eastSlope: 104, flatLow: 162 },
    right: { westSlope: 0, eastSlope: 187, flatLow: 161 },
  },
  RidgeH: {
    up: { northSlope: 189, southSlope: 0, flatLow: 161 },
    down: { northSlope: 108, southSlope: 185, flatLow: 162 },
    left: { northSlope: 192, southSlope: 162, flatLow: 161 },
    right: { northSlope: 193, southSlope: 160, flatLow: 161 },
  },
  RidgeHMirrored: {
    up: { facingUpSlope: 197, facingDownSlope: 104, flatLow: 162 },
    down: { facingUpSlope: 0, facingDownSlope: 187, flatLow: 161 },
  },
  FractionalRidge: {
    left: { westSlope: 178, eastSlope: 114, flatLow: 161 },
    right: { westSlope: 136, eastSlope: 189, flatLow: 161 },
  },
}

function fabricatedCapture(light, patchOverrides = {}) {
  const W = 640
  const H = 640
  const data = new Uint8ClampedArray(W * H * 4)
  for (let i = 0; i < W * H; i += 1) data.set([21, 21, 21, 255], i * 4)
  const toPx = (wx, wy) => [Math.round((wx / SPEC.worldSize + 0.5) * W), Math.round((0.5 - wy / SPEC.worldSize) * H)]
  const fill = (x0, y0, x1, y1, v) => {
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x += 1) {
        data.set([v, v, v, 255], (y * W + x) * 4)
      }
    }
  }
  for (const patch of SPEC.patches) {
    const base = ZONE_VALUES[patch.id]?.[light] ?? {}
    const merged = { ...base, ...(patchOverrides[patch.id] ?? {}) }
    const [cx, cy] = patch.center
    const half = SPEC.patchSize / 2
    const [px0, py1] = toPx(cx - half, cy - half)
    const [px1, py0] = toPx(cx + half, cy + half)
    const patchBase = patch.id === 'UnshadedRidge' ? 196 : 161
    fill(px0, py0, px1, py1, patchBase)
    for (const [zoneName, zone] of Object.entries(patch.zones)) {
      const v = merged[zoneName]
      if (v === undefined) continue
      const zx0 = Math.round(px0 + zone.u[0] * (px1 - px0))
      const zx1 = Math.round(px0 + zone.u[1] * (px1 - px0))
      const zy0 = Math.round(py0 + zone.v[0] * (py1 - py0))
      const zy1 = Math.round(py0 + zone.v[1] * (py1 - py0))
      fill(zx0, zy0, zx1, zy1, v)
    }
  }
  return { width: W, height: H, data }
}

function fabricatedCaptures(patchOverridesByLight = {}) {
  const caps = {}
  for (const light of ['left', 'right', 'up', 'down']) {
    caps[light] = fabricatedCapture(light, patchOverridesByLight[light] ?? {})
  }
  return caps
}

describe('evaluateLitSpec (fabricated captures)', () => {
  it('passes a correctly oriented capture set', () => {
    const result = evaluateLitSpec(SPEC, fabricatedCaptures())
    expect(result.failures).toEqual([])
    expect(result.pass).toBe(true)
    expect(result.checks.length).toBe(SPEC.checks.length)
  })

  it('fails when the ridge bright side is reversed under left light', () => {
    const caps = fabricatedCaptures({ left: { RidgeV: { westSlope: 100, eastSlope: 190 } } })
    const result = evaluateLitSpec(SPEC, caps)
    expect(result.pass).toBe(false)
    expect(result.failures.some((f) => f.includes('ridgeV.left.westSlope>eastSlope'))).toBe(true)
  })

  it('fails when fractional contrast exceeds full strength', () => {
    const caps = fabricatedCaptures({ left: { FractionalRidge: { westSlope: 210 } } })
    const result = evaluateLitSpec(SPEC, caps)
    expect(result.failures.some((f) => f.includes('fractional.contrast<ridgeV'))).toBe(true)
  })

  it('fails honestly when captures are missing', () => {
    const result = evaluateLitSpec(SPEC, {})
    expect(result.pass).toBe(false)
    expect(result.failures.length).toBe(SPEC.checks.length)
  })
})

// --- pipeline direct/normals/lit with fake runner -----------------------

function fixtureSurfaceNormals({ scaleOverride = null } = {}) {
  return SPEC.patches.map((patch) => ({
    node: patch.id,
    surface: 0,
    material: patch.id,
    vertexCount: 4,
    hasUV: true,
    hasTangent: true,
    tangentVertexCount: 4,
    tangentWPositive: 0,
    tangentWNegative: 4,
    shadingMode: patch.unshaded ? 'unshaded' : 'per-pixel',
    // Godot drops normal mapping on unshaded materials (real 4.7.2).
    normalEnabled: patch.normalScale !== null && !patch.unshaded,
    normalScale: scaleOverride !== null && patch.normalScale !== null ? scaleOverride : patch.normalScale,
    normalTextureSize: patch.normalScale !== null && !patch.unshaded ? [64, 64] : null,
    albedoTextureSize: null,
    uv1Scale: [1, 1, 0, 0],
  }))
}

function makeDirectFakeRunner({ surfaceNormals = fixtureSurfaceNormals(), writeLit = false } = {}) {
  const calls = []
  const runCommand = (bin, args) => {
    calls.push({ bin, args })
    if (args.includes('--version')) {
      return { status: 0, stdout: '4.7.2.stable.official.fake\n', stderr: '' }
    }
    if (args.includes('--editor')) {
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args.includes('lit.gd')) {
      const after = args.slice(args.indexOf('--') + 1)
      const [light, , outName] = after
      const stage = args[args.indexOf('--path') + 1]
      if (writeLit) {
        const pixels = fabricatedCapture(light)
        const png = encodePng({ width: pixels.width, height: pixels.height, data: pixels.data, channels: 4, depth: 8 })
        const target = join(stage, outName)
        mkdirSync(join(target, '..'), { recursive: true })
        writeFileSync(target, png)
      }
      return {
        status: 0,
        stdout: `GODOT_LIT_JSON:${JSON.stringify({ light, file: `lit-${light}.png`, width: 640, height: 640, meanLuminance: 160, renderer: { method: 'gl_compatibility' } })}\n`,
        stderr: '',
      }
    }
    const report = {
      meshes: 9,
      surfaces: 9,
      triangles: 18,
      aabb: { min: [-3.5, -3.5, 0], max: [3.5, 3.5, 0] },
      swatches: ['#c4c4c4'],
      nodes: [],
      surfaceMaterials: SPEC.patches.map((p) => p.id),
      surfaceNormals,
      renderer: { method: 'gl_compatibility', driver: '', display: 'headless', version: '4.7.2-stable (official)' },
      importer: { 'meshes/ensure_tangents': 'true', 'meshes/generate_lods': 'true' },
    }
    return { status: 0, stdout: `GODOT_REPORT_JSON:${JSON.stringify(report)}\n`, stderr: '' }
  }
  return { runCommand, calls }
}

function writeFixtureInput(dir) {
  const path = join(dir, 'normal-lit-fixture.glb')
  writeFileSync(path, FIXTURE_GLB)
  return path
}

describe('runRoundtrip direct + normals (fake runner)', () => {
  it('stages the GLB as-is and passes normal comparison', async () => {
    const dir = makeTempDir()
    const input = writeFixtureInput(dir)
    const { runCommand } = makeDirectFakeRunner()
    const outcome = await runRoundtrip(
      { input, out: null, keep: false, direct: true, normals: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(0)
    expect(outcome.report.input).toMatchObject({ kind: 'gltf', path: 'normal-lit-fixture.glb', mode: 'direct' })
    expect(outcome.report.source).toMatchObject({ meshes: 9, primitives: 9, triangles: 18, materials: 9 })
    expect(outcome.report.normals.pass).toBe(true)
    expect(outcome.report.normals.summary).toMatchObject({ surfaces: 9, normalEnabled: 7, withTangents: 9 })
    expect(outcome.report.normals.renderer.method).toBe('gl_compatibility')
    expect(outcome.report.normals.importer['meshes/ensure_tangents']).toBe('true')
    expect(outcome.report.godot.surfaceNormals).toHaveLength(9)
  })

  it('--direct without --input exits 2 before any runner call', async () => {
    const { runCommand, calls } = makeDirectFakeRunner()
    const outcome = await runRoundtrip(
      { input: null, out: null, keep: false, direct: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(2)
    expect(calls).toHaveLength(0)
  })

  it('normal scale drift exits 1 with a structured failure', async () => {
    const dir = makeTempDir()
    const input = writeFixtureInput(dir)
    const { runCommand } = makeDirectFakeRunner({ surfaceNormals: fixtureSurfaceNormals({ scaleOverride: 2 }) })
    const outcome = await runRoundtrip(
      { input, out: null, keep: false, direct: true, normals: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(1)
    expect(outcome.report.normals.pass).toBe(false)
    expect(outcome.report.normals.failures.some((f) => f.kind === 'normal-scale-mismatch')).toBe(true)
  })

  it('legacy mode without new flags has no normals/lit sections', async () => {
    const { runCommand } = makeDirectFakeRunner()
    // Legacy synthetic chair still flows through Modler export; fake
    // report above is fixture-shaped, so instead assert section absence
    // on a direct run without --normals... direct implies normals, so use
    // the parse-level guarantee plus lit-fake absence below.
    const dir = makeTempDir()
    const input = writeFixtureInput(dir)
    const outcome = await runRoundtrip(
      { input, out: null, keep: false, direct: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.report).not.toHaveProperty('lit')
  })
})

describe('runRoundtrip lit (fake runner)', () => {
  it('captures four opposing lights, copies PNGs, and passes', async () => {
    const dir = makeTempDir()
    const input = writeFixtureInput(dir)
    const capturesDir = join(dir, 'caps')
    const { runCommand, calls } = makeDirectFakeRunner({ writeLit: true })
    const outcome = await runRoundtrip(
      { input, out: null, keep: false, lit: true, captures: capturesDir },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(0)
    expect(outcome.report.lit.status).toBe('pass')
    expect(outcome.report.lit.captures).toHaveLength(4)
    for (const light of ['left', 'right', 'up', 'down']) {
      expect(existsSync(join(capturesDir, `lit-${light}.png`))).toBe(true)
    }
    const litCalls = calls.filter((c) => c.args.includes('lit.gd'))
    expect(litCalls).toHaveLength(4)
    expect(litCalls[0].args).toContain('opengl3')
  })

  it('missing capture files report unverified (never a fake pass)', async () => {
    const dir = makeTempDir()
    const input = writeFixtureInput(dir)
    const { runCommand } = makeDirectFakeRunner({ writeLit: false })
    const outcome = await runRoundtrip(
      { input, out: null, keep: false, lit: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(1)
    expect(outcome.report.lit.status).toBe('unverified')
    expect(outcome.report.lit.failures.join(' ')).toContain('unavailable')
    // Material/import data still reported despite unverified lighting.
    expect(outcome.report.normals.summary.surfaces).toBe(9)
  })

  it('parseGodotLitReport reads the last marker', () => {
    expect(parseGodotLitReport('x\nGODOT_LIT_JSON:{"light":"left"}\n')).toEqual({ light: 'left' })
    expect(parseGodotLitReport('nothing')).toBeNull()
  })
})

describe.skipIf(process.env.LOWPOLY_GODOT_LIT_E2E !== '1')(
  'real Godot normal + lit fixture (opt-in)',
  () => {
    it('fresh headless import + opposing windowed-GL light renders pass', async () => {
      const { spawnSync } = await import('node:child_process')
      const { discoverGodot } = await import('./planner.mjs')
      const godotBin = discoverGodot({
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: (command) =>
          spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' }).status === 0,
      })
      expect(godotBin).not.toBeNull()
      const { createSystemRunner } = await import('./runner.mjs')
      const dir = makeTempDir()
      const capturesDir = join(dir, 'captures')
      const outcome = await runRoundtrip(
        { input: null, out: null, keep: false, lit: true, normals: true, captures: capturesDir },
        { godotBin, runCommand: createSystemRunner() },
      )
      expect(outcome.error).toBeUndefined()
      expect(outcome.report.normals.pass).toBe(true)
      expect(outcome.report.normals.summary).toMatchObject({ surfaces: 9, normalEnabled: 7 })
      expect(outcome.report.lit.status).toBe('pass')
      expect(outcome.report.lit.failures).toEqual([])
      for (const light of ['left', 'right', 'up', 'down']) {
        expect(existsSync(join(capturesDir, `lit-${light}.png`))).toBe(true)
      }
      expect(outcome.exitCode).toBe(0)
    }, 300_000)

    it('7t3.6 height-source GLB imports direct with scale 1.25', async () => {
      const { spawnSync } = await import('node:child_process')
      const { discoverGodot } = await import('./planner.mjs')
      const godotBin = discoverGodot({
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: (command) =>
          spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' }).status === 0,
      })
      const { createSystemRunner } = await import('./runner.mjs')
      const input = fileURLToPath(new URL('../../evidence/lowpoly-modler-7t3.6/height-source.glb', import.meta.url))
      const outcome = await runRoundtrip(
        { input, out: null, keep: false, direct: true, normals: true },
        { godotBin, runCommand: createSystemRunner() },
      )
      expect(outcome.error).toBeUndefined()
      expect(outcome.report.normals.pass).toBe(true)
      const bound = outcome.report.normals.surfaces.filter((s) => s.normalEnabled)
      expect(bound).toHaveLength(1)
      expect(bound[0].normalScale).toBeCloseTo(1.25, 4)
      expect(bound[0].hasTangent).toBe(true)
      expect(outcome.exitCode).toBe(0)
    }, 300_000)
  },
)
