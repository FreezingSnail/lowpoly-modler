import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { compareReports, sortedUniqueSwatches } from './compare.mjs'
import {
  discoverGodot,
  EXIT_CODES,
  gltfCompanionNames,
  parseArgs,
} from './planner.mjs'
import { parseEngineVersion, parseGodotReport } from './runner.mjs'
import {
  installDomStubs,
  runRoundtrip,
  syntheticChairDocument,
} from './pipeline.ts'

/**
 * Unit coverage for the Godot round-trip diagnostic with a fake runner;
 * the real-Godot e2e at the bottom is env-gated
 * (LOWPOLY_GODOT_ROUNDTRIP_E2E=1) and skipped in normal CI.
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
  const dir = mkdtempSync(join(tmpdir(), 'lowpoly-godot-roundtrip-test-'))
  tempDirs.push(dir)
  return dir
}

const CHAIR_GODOT_REPORT = {
  meshes: 7,
  surfaces: 7,
  triangles: 84,
  aabb: { min: [-4.1, -0.5, -0.5], max: [4.1, 0.5, 0.5] },
  swatches: ['#9a6d48', '#408c60', '#5c6e8c'],
}

function makeFakeRunner({
  versionStatus = 0,
  importStatus = 0,
  reportStatus = 0,
  report = CHAIR_GODOT_REPORT,
  reportStdout,
} = {}) {
  const calls = []
  const runCommand = (bin, args) => {
    calls.push({ bin, args })
    if (args.includes('--version')) {
      return {
        status: versionStatus,
        stdout: versionStatus === 0 ? '4.7.2.stable.official.fake\n' : '',
        stderr: versionStatus === 0 ? '' : 'no such executable',
      }
    }
    if (args.includes('--editor')) {
      return { status: importStatus, stdout: '', stderr: importStatus === 0 ? '' : 'import refused' }
    }
    return {
      status: reportStatus,
      stdout: reportStdout ?? `Godot Engine\nGODOT_REPORT_JSON:${JSON.stringify(report)}\n`,
      stderr: '',
    }
  }
  return { runCommand, calls }
}

const NO_KEEP = { input: null, out: null, keep: false }

describe('planner', () => {
  it('parses flags and rejects unknown/missing values', () => {
    expect(parseArgs([])).toMatchObject({ ok: true, options: { input: null, keep: false } })
    expect(parseArgs(['--input', 'a.glb', '--keep', '--out', 'r.json'])).toMatchObject({
      ok: true,
      options: { input: 'a.glb', keep: true, out: 'r.json' },
    })
    expect(parseArgs(['--bogus']).ok).toBe(false)
    expect(parseArgs(['--input']).ok).toBe(false)
    expect(parseArgs(['--input', '--keep']).ok).toBe(false)
  })

  it('discovers godot in flag > env > bundle > PATH order', () => {
    const none = () => false
    const yes = () => true
    expect(discoverGodot({ flag: '/x/godot', envBin: '/y/godot', platform: 'darwin', pathExists: yes, commandExists: yes })).toBe('/x/godot')
    expect(discoverGodot({ envBin: '/y/godot', platform: 'darwin', pathExists: yes, commandExists: yes })).toBe('/y/godot')
    expect(discoverGodot({ platform: 'darwin', pathExists: yes, commandExists: none })).toBe(
      '/Applications/Godot.app/Contents/MacOS/Godot',
    )
    expect(discoverGodot({ platform: 'darwin', pathExists: none, commandExists: yes })).toBe('godot')
    expect(discoverGodot({ platform: 'linux', pathExists: none, commandExists: none })).toBeNull()
  })

  it('lists gltf companions, skipping data URIs and duplicates', () => {
    const text = JSON.stringify({
      buffers: [{ uri: 'model.bin' }, { uri: 'data:application/octet-stream;base64,AA==' }],
      images: [{ uri: 'paint.png' }, { uri: 'model.bin' }],
    })
    expect(gltfCompanionNames(text)).toEqual(['model.bin', 'paint.png'])
    expect(gltfCompanionNames('not json')).toBeNull()
  })
})

describe('runner parsing', () => {
  it('parses engine version and the last report marker', () => {
    expect(parseEngineVersion('\n4.7.2.stable.official.x\n')).toBe('4.7.2.stable.official.x')
    expect(parseGodotReport('noise\nGODOT_REPORT_JSON:{"meshes":1}\n')).toEqual({ meshes: 1 })
    expect(parseGodotReport('no marker here')).toBeNull()
    expect(parseGodotReport('GODOT_REPORT_JSON:not-json')).toBeNull()
  })
})

describe('compareReports', () => {
  const source = {
    meshes: 7, primitives: 7, triangles: 84, materials: 3,
    swatches: ['#408c60', '#5c6e8c', '#9a6d48'],
  }

  it('passes exact counts and ≤1-byte swatch drift', () => {
    const failures = compareReports({
      source,
      godot: {
        ...CHAIR_GODOT_REPORT,
        swatches: ['#9a6d49', '#408c60', '#5c6e8d'],
      },
      syntheticChair: true,
    })
    expect(failures).toEqual([])
  })

  it('fails on >1-byte drift (the #ccaf91 regression shape)', () => {
    const failures = compareReports({
      source: { ...source, swatches: ['#9a6d48'] },
      godot: { ...CHAIR_GODOT_REPORT, meshes: 7, surfaces: 1, triangles: 84, swatches: ['#ccaf91'] },
      syntheticChair: false,
    })
    expect(failures.some((f) => f.includes('drift'))).toBe(true)
  })

  it('lists every count mismatch and chair expectation failure', () => {
    const failures = compareReports({
      source: { ...source, primitives: 6, triangles: 80 },
      godot: { ...CHAIR_GODOT_REPORT, meshes: 6, surfaces: 8, triangles: 12, aabb: { min: [0, 0, 0], max: [Number.NaN, 1, 1] } },
      syntheticChair: true,
    })
    expect(failures.length).toBeGreaterThanOrEqual(5)
    expect(failures.some((f) => f.includes('expected 7'))).toBe(true)
    expect(failures.some((f) => f.includes('expected 84'))).toBe(true)
    expect(failures.some((f) => f.includes('aabb'))).toBe(true)
  })

  it('normalizes swatches sorted-unique lowercase', () => {
    expect(sortedUniqueSwatches(['#9A6D48', '#9a6d48', '#408C60'])).toEqual(['#408c60', '#9a6d48'])
  })
})

describe('runRoundtrip (fake runner)', () => {
  it('synthetic chair succeeds end-to-end and cleans the stage', async () => {
    const { runCommand, calls } = makeFakeRunner()
    const outcome = await runRoundtrip(NO_KEEP, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(EXIT_CODES.OK)
    expect(outcome.report).toMatchObject({
      engineVersion: '4.7.2.stable.official.fake',
      input: { kind: 'synthetic-chair' },
      source: { meshes: 7, primitives: 7, triangles: 84, materials: 3 },
      godot: { meshes: 7, surfaces: 7, triangles: 84 },
      verdict: { pass: true, failures: [] },
    })
    expect(outcome.report.source.swatches).toContain('#9a6d48')
    const stage = calls.find((c) => c.args.includes('--editor')).args.at(-1)
    expect(existsSync(stage)).toBe(false)
  })

  it('compare mismatch exits 1 and reports the drift', async () => {
    const { runCommand } = makeFakeRunner({
      report: { ...CHAIR_GODOT_REPORT, swatches: ['#ccaf91', '#408c60', '#5c6e8c'] },
    })
    const outcome = await runRoundtrip(NO_KEEP, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(EXIT_CODES.COMPARE_FAIL)
    expect(outcome.report.verdict.pass).toBe(false)
    expect(outcome.report.verdict.failures.some((f) => f.includes('#ccaf91') || f.includes('drift'))).toBe(true)
  })

  it('missing companion preflights with exit 2 before any runner call', async () => {
    const dir = makeTempDir()
    const gltfPath = join(dir, 'model.gltf')
    writeFileSync(gltfPath, JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'missing.bin', byteLength: 4 }],
    }))
    const { runCommand, calls } = makeFakeRunner()
    const outcome = await runRoundtrip(
      { input: gltfPath, out: null, keep: false },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(EXIT_CODES.USAGE_ENV)
    expect(outcome.error).toContain('missing.bin')
    expect(calls).toHaveLength(0)
  })

  it('godot import refusal exits 3 and still cleans up', async () => {
    const { runCommand, calls } = makeFakeRunner({ importStatus: 1 })
    const outcome = await runRoundtrip(NO_KEEP, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(EXIT_CODES.IMPORT_FAIL)
    expect(outcome.error).toContain('import failed')
    const stage = calls.find((c) => c.args.includes('--editor')).args.at(-1)
    expect(existsSync(stage)).toBe(false)
  })

  it('garbage report output exits 3 (importer refusal shape)', async () => {
    const { runCommand } = makeFakeRunner({ reportStdout: 'SCRIPT ERROR: parse exploded\n' })
    const outcome = await runRoundtrip(NO_KEEP, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(EXIT_CODES.IMPORT_FAIL)
  })

  it('missing executable surfaces as exit 3 from the version probe', async () => {
    const { runCommand } = makeFakeRunner({ versionStatus: null })
    const outcome = await runRoundtrip(NO_KEEP, { godotBin: '/nope/godot', runCommand })
    expect(outcome.exitCode).toBe(EXIT_CODES.IMPORT_FAIL)
  })

  it('--keep retains the stage directory', async () => {
    const { runCommand, calls } = makeFakeRunner()
    const outcome = await runRoundtrip(
      { input: null, out: null, keep: true },
      { godotBin: '/fake/godot', runCommand },
    )
    expect(outcome.exitCode).toBe(EXIT_CODES.OK)
    expect(outcome.keptStage).toBeDefined()
    expect(existsSync(outcome.keptStage)).toBe(true)
    const stage = calls.find((c) => c.args.includes('--editor')).args.at(-1)
    expect(stage).toBe(outcome.keptStage)
    rmSync(outcome.keptStage, { recursive: true, force: true })
  })

  it('synthetic chair fixture itself matches the demo expectations', () => {
    const document = syntheticChairDocument()
    expect(document.parts).toHaveLength(7)
    expect(document.parts[0].mesh.faces[0].baseColor).toEqual([154, 109, 72, 255])
  })
})

describe.skipIf(process.env.LOWPOLY_GODOT_ROUNDTRIP_E2E !== '1')(
  'real Godot round-trip (opt-in)',
  () => {
    it('synthetic chair survives a real headless Godot import', async () => {
      const { spawnSync } = await import('node:child_process')
      const godotBin = discoverGodot({
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: (command) =>
          spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' }).status === 0,
      })
      expect(godotBin).not.toBeNull()
      const { createSystemRunner } = await import('./runner.mjs')
      const outcome = await runRoundtrip(NO_KEEP, {
        godotBin,
        runCommand: createSystemRunner(),
      })
      expect(outcome.error).toBeUndefined()
      expect(outcome.report.engineVersion).toMatch(/\S/)
      expect(outcome.report.godot.surfaces).toBe(7)
      expect(outcome.report.godot.triangles).toBe(84)
      expect(outcome.report.godot.swatches).toContain('#9a6d48')
      expect(outcome.report.verdict).toEqual({ pass: true, failures: [] })
      expect(outcome.exitCode).toBe(0)
    }, 300_000)
  },
)
