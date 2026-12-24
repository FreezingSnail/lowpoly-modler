import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluateSkeletalSharedImporterGate, evaluateSkeletalSharedReport, parseGodotSkeletalShared } from './skeletal-shared.mjs'
import { runSkeletalShared } from './skeletal-shared.ts'
import { installDomStubs } from './pipeline.ts'

/**
 * S6 shared-library probe: pure evaluation + honest engine-unavailable
 * handling + injectable fake-runner wiring. The real Godot run is
 * env-gated:
 *   LOWPOLY_SKELETAL_SHARED_E2E=1 npx vitest run scripts/godot-roundtrip/skeletal-shared.test.mjs
 */

function positiveCase(label, points0, points1) {
  return {
    label,
    trackPaths: ['Arm_Rig/Skeleton3D:shoulder', 'Arm_Rig/Skeleton3D:elbow'],
    resolved: true,
    boneNames: ['shoulder', 'elbow'],
    bindBones: [0, 1],
    clipDuration: 1,
    points0,
    points1,
    rotationDeg: 90,
    error: null,
  }
}

const goodReport = {
  engine: '4.7.2.stable.official',
  cases: [
    positiveCase('arm+library', { tip: [0, 2, 0], side: [1, 1, 0] }, { tip: [-0.5, 1.5, 0], side: [0, 2, 0] }),
    positiveCase('sleeve+library', { tip: [0, 2, 0], base: [1, 0, 0] }, { tip: [-0.75, 1.25, 0], base: [1, 0, 0] }),
    {
      label: 'arm+renamed-library',
      trackPaths: ['Arm_Rig/Skeleton3D:shoulder', 'Arm_Rig/Skeleton3D:elbow_renamed'],
      resolved: false,
      boneNames: ['shoulder', 'elbow'],
      clipDuration: 1,
      points0: {},
      points1: {},
      rotationDeg: 0,
      error: null,
    },
    {
      label: 'arm+stripped-library',
      trackPaths: [],
      resolved: false,
      boneNames: ['shoulder', 'elbow'],
      clipDuration: null,
      points0: {},
      points1: {},
      rotationDeg: 0,
      error: 'library load failed or not AnimationLibrary',
    },
  ],
}

describe('skeletal-shared probe evaluation', () => {
  it('parses the marker and passes both variants plus reported negatives', () => {
    const parsed = parseGodotSkeletalShared(`noise\nGODOT_SKELETAL_SHARED_JSON:${JSON.stringify(goodReport)}\n`)
    expect(parsed).toEqual(goodReport)
    const ev = evaluateSkeletalSharedReport(parsed)
    expect(ev.pass).toBe(true)
    expect(ev.failures).toEqual([])
  })

  it('fails naming the sleeve tip when the second variant does not deform', () => {
    const bad = structuredClone(goodReport)
    bad.cases[1].points1.tip = [0, 2, 0]
    const ev = evaluateSkeletalSharedReport(bad)
    expect(ev.pass).toBe(false)
    expect(ev.failures.join(' ')).toMatch(/sleeve\+library: tip@1s/)
  })

  it('fails when a renamed binding stays silently still instead of being reported', () => {
    const bad = structuredClone(goodReport)
    bad.cases[2] = {
      ...bad.cases[2],
      trackPaths: ['Arm_Rig/Skeleton3D:elbow'],
      resolved: true,
      rotationDeg: 0,
    }
    const ev = evaluateSkeletalSharedReport(bad)
    expect(ev.pass).toBe(false)
    expect(ev.failures.join(' ')).toMatch(/mismatched binding "elbow" was not reported/)
  })

  it('importer gate passes only full observed evidence and fails each mismatch/missing field', () => {
    const goodParams = {
      'animation/fps': '120.0',
      'animation/import': 'true',
      'animation/trimming': 'false',
      'animation/remove_immutable_tracks': 'true',
      'animation/import_rest_as_RESET': 'false',
    }
    const good = {
      engineVersion: '4.7.2.stable.official',
      optimizerEnabled: false,
      libraries: { 'library.glb': { importer: 'animation_library', params: { ...goodParams } } },
    }
    expect(evaluateSkeletalSharedImporterGate(good).pass).toBe(true)

    const mutations = [
      ['trimming on', (o) => { o.libraries['library.glb'].params['animation/trimming'] = 'true' }, /trimming/],
      ['remove-immutable off', (o) => { o.libraries['library.glb'].params['animation/remove_immutable_tracks'] = 'false' }, /remove_immutable_tracks/],
      ['rest-as-RESET on', (o) => { o.libraries['library.glb'].params['animation/import_rest_as_RESET'] = 'true' }, /import_rest_as_RESET/],
      ['optimizer on', (o) => { o.optimizerEnabled = true }, /optimizer/],
      ['missing trimming field', (o) => { delete o.libraries['library.glb'].params['animation/trimming'] }, /trimming/],
      ['missing sidecars', (o) => { o.libraries = {} }, /no observed library sidecars/],
      ['wrong engine', (o) => { o.engineVersion = '4.6.2.stable' }, /unsupported engine/],
      ['scene importer', (o) => { o.libraries['library.glb'].importer = 'scene' }, /animation_library/],
      ['fps 24', (o) => { o.libraries['library.glb'].params['animation/fps'] = '24' }, /animation\/fps/],
    ]
    for (const [label, mutate, pattern] of mutations) {
      const bad = structuredClone(good)
      mutate(bad)
      const gate = evaluateSkeletalSharedImporterGate(bad)
      expect(gate.pass, label).toBe(false)
      expect(gate.failures.join(' '), label).toMatch(pattern)
    }
  })

  it('rejects missing reports honestly (never a pass)', () => {
    expect(evaluateSkeletalSharedReport(null).pass).toBe(false)
    expect(parseGodotSkeletalShared('no marker')).toBeNull()
  })
})

describe('skeletal-shared runner engine handling', () => {
  it('reports engine-unavailable (exit 2) without a godot binary', async () => {
    installDomStubs()
    const outcome = await runSkeletalShared({}, {
      godotBin: null,
      runCommand: () => { throw new Error('must not run') },
    })
    expect(outcome.exitCode).toBe(2)
    expect(outcome.error).toMatch(/godot binary not found/)
    expect(outcome.report).toBeUndefined()
  })

  it('wires import -> animation_library rewrite -> probe through an injected runner', async () => {
    installDomStubs()
    let imports = 0
    const runCommand = (_bin, args) => {
      if (args.includes('--version')) return { status: 0, stdout: '4.7.2.stable.official.ed1daf0bf\n', stderr: '' }
      if (args.includes('--script')) {
        return { status: 0, stdout: `GODOT_SKELETAL_SHARED_JSON:${JSON.stringify(goodReport)}\n`, stderr: '' }
      }
      // --import runs: create Scene sidecars on the first pass.
      const stage = args[args.indexOf('--path') + 1]
      imports += 1
      if (imports === 1) {
        for (const f of ['library.glb', 'library-renamed.glb', 'library-stripped.glb']) {
          writeFileSync(join(stage, `${f}.import`), 'importer="fbx2gltf"\n[params]\nanimation/fps=120.0\n')
        }
      } else {
        for (const f of ['library.glb', 'library-renamed.glb', 'library-stripped.glb']) {
          writeFileSync(join(stage, `${f}.import`), 'importer="animation_library"\n[params]\nanimation/fps=120.0\nanimation/import=true\nanimation/trimming=false\nanimation/remove_immutable_tracks=true\nanimation/import_rest_as_RESET=false\n')
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    const outcome = await runSkeletalShared({}, { godotBin: '/fake/Godot', runCommand })
    expect(outcome.error ?? null).toBeNull()
    expect(outcome.exitCode).toBe(0)
    expect(outcome.report?.evaluation?.failures).toEqual([])
    expect(outcome.report?.byteChecks?.renamedPair?.ok).toBe(false)
  })

  it.skipIf(process.env.LOWPOLY_SKELETAL_SHARED_E2E !== '1')(
    'imports one library and two model variants in real Godot 4.7.2',
    async () => {
      installDomStubs()
      const { discoverGodot } = await import('./planner.mjs')
      const { createSystemRunner } = await import('./runner.mjs')
      const { existsSync } = await import('node:fs')
      const { spawnSync } = await import('node:child_process')
      const godotBin = discoverGodot({
        flag: process.env.GODOT_BIN ?? null,
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: () => spawnSync('which', ['godot'], { encoding: 'utf8' }).status === 0,
      })
      const outcome = await runSkeletalShared({}, { godotBin, runCommand: createSystemRunner() })
      expect(outcome.error ?? null).toBeNull()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.report?.failures).toEqual([])
    },
    300_000,
  )
})
