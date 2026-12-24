import { beforeAll, describe, expect, it } from 'vitest'
import { parseArgs, validateModeFlags } from './planner.mjs'
import { evaluatePairReport, quaternionAngleDegrees, signedAngleDegrees } from './compare.mjs'
import { parseGodotPairReport } from './runner.mjs'
import { installDomStubs, pairExpectedSpec, runRoundtrip } from './pipeline.ts'

/**
 * R2 pair-mode coverage: planner flags, pure pair evaluation
 * (positive, missing-target binding, shifted-rest, duration/sample
 * drift), and pipeline orchestration against a fake Godot runner.
 * Real-Godot e2e is opt-in (LOWPOLY_GODOT_PAIR_E2E=1).
 */

beforeAll(() => {
  installDomStubs()
})

const CAR = 'car_Rig/car_Pivot'
const WHEEL = 'car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot'
const DOOR = 'car_Rig/car_Pivot/car_Contents/driver_door_Pivot'

function rotY(deg) {
  const h = (deg * Math.PI) / 180 / 2
  return [0, Math.sin(h), 0, Math.cos(h)]
}
function rotZ(deg) {
  const h = (deg * Math.PI) / 180 / 2
  return [0, 0, Math.sin(h), Math.cos(h)]
}

/** Fabricate a good pair.gd observation from the pipeline spec. */
function goodObserved(spec, mutateModel = () => {}) {
  const models = []
  for (const file of ['model-a.glb', 'model-b.glb', 'model-display-rename-b.glb', 'model-negative-binding-b.glb', 'model-negative-rest-b.glb']) {
    const model = { file, rests: structuredClone(spec.rests), resolved: {}, samples: {} }
    for (const clip of spec.clips) {
      model.resolved[clip] = {}
      model.samples[clip] = {}
      for (const path of spec.tracks[clip]) model.resolved[clip][path] = true
      for (const time of spec.times) {
        const key = Number.isInteger(time) ? `${time}.0` : String(time)
        model.samples[clip][key] = {}
        for (const path of spec.tracks[clip]) {
          const expected = spec.samples[clip][String(time)][path]
          model.samples[clip][key][path] = { position: [...expected.position], quaternion: [...expected.quaternion], scale: [1, 1, 1] }
        }
      }
    }
    mutateModel(model)
    models.push(model)
  }
  return {
    library: {
      clips: {
        Drive: { duration: 1, tracks: spec.tracks.Drive.map((p) => `${p}:rotation`) },
        DoorOpen: { duration: 1, tracks: spec.tracks.DoorOpen.map((p) => `${p}:rotation`) },
      },
    },
    models,
  }
}

function makeFakePairRunner(spec, { mutateModel, versionOk = true } = {}) {
  const calls = []
  const runCommand = (bin, args) => {
    calls.push({ bin, args })
    if (args.includes('--version')) {
      return versionOk
        ? { status: 0, stdout: '4.7.2.stable.official.fake\n', stderr: '' }
        : { status: null, stdout: '', stderr: 'spawn godot ENOENT' }
    }
    if (args.includes('--editor')) return { status: 0, stdout: '', stderr: '' }
    if (args.includes('pair.gd')) {
      return { status: 0, stdout: `GODOT_PAIR_JSON:${JSON.stringify(goodObserved(spec, mutateModel))}\n`, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runCommand, calls }
}

/** Realistic defects for the two negative scenario files. */
function negativeMutations(model) {
  if (model.file === 'model-negative-binding-b.glb') {
    for (const clip of ['Drive', 'DoorOpen']) {
      model.resolved[clip][DOOR] = false
      for (const bucket of Object.values(model.samples[clip])) bucket[DOOR] = {}
    }
  }
  if (model.file === 'model-negative-rest-b.glb') {
    model.rests[DOOR].position = [model.rests[DOOR].position[0] + 0.25, ...model.rests[DOOR].position.slice(1)]
    for (const clip of ['Drive', 'DoorOpen']) {
      for (const bucket of Object.values(model.samples[clip])) {
        bucket[DOOR].position = [bucket[DOOR].position[0] + 0.25, ...bucket[DOOR].position.slice(1)]
      }
    }
  }
}

describe('planner --pair', () => {
  it('parses --pair and defaults pair:false', () => {
    expect(parseArgs(['--pair']).options.pair).toBe(true)
    expect(parseArgs([]).options.pair).toBe(false)
  })

  it('rejects conflicting combinations', () => {
    expect(validateModeFlags({ pair: true, direct: true })).toMatch(/--pair cannot.*--direct/)
    expect(validateModeFlags({ pair: true, lit: true })).toMatch(/--pair cannot.*--lit/)
    expect(validateModeFlags({ pair: true, input: 'a.glb' })).toMatch(/--pair cannot.*--input/)
    expect(validateModeFlags({ pair: true, expect: 'x.json' })).toMatch(/--pair cannot.*--expect/)
    expect(validateModeFlags({ pair: true })).toBeNull()
  })
})

describe('quaternion helpers', () => {
  it('angle treats q and -q equal; signed angle keeps axis sign', () => {
    expect(quaternionAngleDegrees(rotY(-22.5), rotY(-22.5).map((v) => -v))).toBeCloseTo(0, 5)
    expect(quaternionAngleDegrees(rotZ(180), [0, 0, 0, 1])).toBeCloseTo(180, 4)
    expect(signedAngleDegrees(rotY(-60), [0, 1, 0])).toBeCloseTo(-60, 4)
    expect(signedAngleDegrees(rotY(-45), [0, 1, 0])).toBeCloseTo(-45, 4)
  })
})

describe('evaluatePairReport', () => {
  const spec = pairExpectedSpec()

  it('passes a fully good observation (integer times as "1.0" accepted)', () => {
    expect(evaluatePairReport(spec, goodObserved(spec))).toEqual([])
  })

  it('missing door target fails localized as missing-target naming driver_door_Pivot', () => {
    const observed = goodObserved(spec, (model) => {
      if (model.file !== 'model-a.glb') return
      for (const clip of ['Drive', 'DoorOpen']) {
        model.resolved[clip][DOOR] = false
        for (const bucket of Object.values(model.samples[clip])) bucket[DOOR] = {}
      }
    })
    const failures = evaluatePairReport(spec, observed)
    const hits = failures.filter((f) => f.kind === 'missing-target')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((f) => f.path === DOOR && f.message.includes('driver_door_Pivot'))).toBe(true)
    // body/wheel still sampled fine: no sample failures for them
    expect(failures.some((f) => f.path === WHEEL || f.path === CAR)).toBe(false)
  })

  it('same path with shifted door rest fails localized to rest position field', () => {
    const observed = goodObserved(spec, (model) => {
      if (model.file !== 'model-a.glb') return
      model.rests[DOOR].position[0] += 0.25
    })
    const failures = evaluatePairReport(spec, observed)
    const hits = failures.filter((f) => f.kind === 'rest-mismatch')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ path: DOOR, field: 'position', model: 'model-a.glb' })
  })

  it('flags duration, missing track and wrong door sample', () => {
    const observed = goodObserved(spec, (model) => {
      if (model.file !== 'model-a.glb') return
      model.samples.DoorOpen['1.0'][DOOR].quaternion = [0, 0, 0, 1]
    })
    observed.library.clips.Drive.duration = 0.5
    observed.library.clips.Drive.tracks = observed.library.clips.Drive.tracks.filter((t) => !t.includes('driver_door'))
    const failures = evaluatePairReport(spec, observed)
    expect(failures.some((f) => f.kind === 'duration-mismatch')).toBe(true)
    expect(failures.some((f) => f.kind === 'missing-track' && f.path === DOOR)).toBe(true)
    const sample = failures.find((f) => f.kind === 'sample-rotation-mismatch' && f.clip === 'DoorOpen')
    expect(sample).toMatchObject({ path: DOOR, time: 1 })
  })
})

describe('parseGodotPairReport', () => {
  it('parses marker line among noise, rejects junk', () => {
    expect(parseGodotPairReport('noise\nGODOT_PAIR_JSON:{"a":1}\n')).toEqual({ a: 1 })
    expect(parseGodotPairReport('nothing')).toBeNull()
  })
})

describe('runRoundtrip --pair (fake runner)', () => {
  const spec = pairExpectedSpec()

  it('passes when positives pass and both negatives are detected', async () => {
    const { runCommand, calls } = makeFakePairRunner(spec, { mutateModel: negativeMutations })
    const outcome = await runRoundtrip({ pair: true, input: null, out: null, keep: false }, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.report).toMatchObject({ mode: 'pair', status: 'pass', engineVersion: '4.7.2.stable.official.fake' })
    expect(outcome.report.importerProfile).toMatchObject({ libraryImportMode: 'animation_library', animationFps: 120, optimizerEnabled: false, trimming: false })
    const byId = Object.fromEntries(outcome.report.scenarios.map((s) => [s.id, s]))
    expect(byId['model-a'].pass).toBe(true)
    expect(byId['model-b'].pass).toBe(true)
    expect(byId['display-rename-b'].pass).toBe(true)
    expect(byId['negative-binding-b'].detected).toBe(true)
    expect(byId['negative-binding-b'].failures[0]).toMatchObject({ kind: 'missing-target', path: DOOR })
    expect(byId['negative-rest-b'].detected).toBe(true)
    expect(byId['negative-rest-b'].failures.some((f) => f.kind === 'rest-mismatch' && f.field === 'position')).toBe(true)
    const pairCall = calls.find((c) => c.args.includes('pair.gd'))
    expect(pairCall.args).toContain('animations.glb')
    expect(pairCall.args).toContain('model-a.glb')
    expect(pairCall.args).toContain('model-b.glb')
  })

  it('silent negative pass fails the harness (exit 1)', async () => {
    const { runCommand } = makeFakePairRunner(spec)
    const outcome = await runRoundtrip({ pair: true, input: null, out: null, keep: false }, { godotBin: '/fake/godot', runCommand })
    expect(outcome.exitCode).toBe(1)
    expect(outcome.report.status).toBe('fail')
    expect(outcome.report.verdict.failures.some((f) => f.includes('NOT detected'))).toBe(true)
  })

  it('unavailable engine reports status unavailable (exit 2), never a pass', async () => {
    const { runCommand } = makeFakePairRunner(spec, { versionOk: false })
    const outcome = await runRoundtrip({ pair: true, input: null, out: null, keep: false }, { godotBin: '/missing/godot', runCommand })
    expect(outcome.exitCode).toBe(2)
    expect(outcome.report).toMatchObject({ mode: 'pair', status: 'unavailable', engineVersion: null })
    expect(outcome.report.verdict.pass).toBe(false)
  })
})

const shouldRunPairE2e = process.env.LOWPOLY_GODOT_PAIR_E2E === '1'
describe.skipIf(!shouldRunPairE2e)('real Godot pair e2e (opt-in LOWPOLY_GODOT_PAIR_E2E=1)', () => {
  it('verifies both car models against one library and detects both negatives', async () => {
    const [{ spawnSync }, { existsSync }] = await Promise.all([import('node:child_process'), import('node:fs')])
    const { discoverGodot } = await import('./planner.mjs')
    const { createSystemRunner } = await import('./runner.mjs')
    const godotBin = discoverGodot({
      flag: process.env.GODOT_BIN ?? null,
      envBin: null,
      platform: process.platform,
      pathExists: (p) => existsSync(p),
      commandExists: (c) => spawnSync('which', [c], { encoding: 'utf8' }).status === 0,
    })
    expect(godotBin).not.toBeNull()
    const outcome = await runRoundtrip(
      { pair: true, input: null, out: null, keep: false },
      { godotBin, runCommand: createSystemRunner() },
    )
    expect(outcome.error ?? '').toBe('')
    expect(outcome.report.engineVersion).toMatch(/^4\.7\.2/)
    expect(outcome.report.status).toBe('pass')
    expect(outcome.exitCode).toBe(0)
  }, 180_000)
})
