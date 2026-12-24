/**
 * R7 family mode: deterministic rebuild, repeated module, traversal,
 * partial-write cleanup, changed-library and stripped-metadata
 * detection, legacy preservation, manifest/receipt/validation schema,
 * clip timing/marker metadata. Engine pair injected with fakes; a real
 * Godot e2e is opt-in (LOWPOLY_STAGE_FAMILY_E2E=1).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  FAMILY_EXIT_CODES,
  isSafeRelativePath,
  isSafeStableId,
  parseFamilyArgs,
} from './planner.mjs'
import {
  defaultRunEnginePair,
  evaluateStagedPairReport,
  runFamily,
  verifyStagedFamily,
  projectModule,
} from './family.ts'
import { countGlbModel } from './pipeline.ts'
import { installDomStubs, pairExpectedSpec } from '../godot-roundtrip/pipeline.ts'
import { createCarDocument } from '../../src/export/godotWorkflowFixture.ts'
import { captureSharedRig } from '../../src/editor/sharedRig.ts'
import { encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const here = dirname(fileURLToPath(import.meta.url))
const mainMjs = join(here, 'main.mjs')
const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function makeTempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `lowpoly-stage-family-${label}-`))
  tempDirs.push(dir)
  return dir
}
beforeAll(() => installDomStubs())
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

const fakePass = async (ctx) => ({
  status: 'pass',
  engineVersion: '4.7.2.stable.fake',
  failures: [],
  pairings: ctx.modelPaths.map((m) => ({ model: m, library: ctx.libraryPath, status: 'pass', failures: [] })),
})
const fakeUnavailable = async () => ({ status: 'unavailable', engineVersion: null, failures: ['godot engine unavailable'] })

/** Good pair.gd observation fabricated from the R2 expected spec (mirrors pair.test.mjs). */
function goodPairObserved(spec, files = ['model-0.glb', 'model-1.glb'], mutate = () => {}) {
  const models = files.map((file) => {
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
    mutate(model)
    return model
  })
  const observed = {
    library: {
      clips: Object.fromEntries(
        spec.clips.map((clip) => [clip, { duration: spec.duration, tracks: spec.tracks[clip].map((p) => `${p}:rotation`) }]),
      ),
    },
    models,
  }
  mutate(observed)
  return observed
}

const stagedClips = [
  { runtimeName: 'Drive', durationSeconds: 1 },
  { runtimeName: 'DoorOpen', durationSeconds: 1 },
]
const stagedModels = [
  { stagedPath: 'models/base.glb', file: 'model-0.glb' },
  { stagedPath: 'models/variant-1.glb', file: 'model-1.glb' },
]

/** Fake Godot runner for defaultRunEnginePair: version/import ok, pair.gd returns `observed`. */
function fakePairRunCommand(observed) {
  return (bin, args) => {
    if (args.includes('--version')) return { status: 0, stdout: '4.7.2.stable.official.fake\n', stderr: '' }
    if (args.includes('--editor')) return { status: 0, stdout: '', stderr: '' }
    if (args.includes('pair.gd')) return { status: 0, stdout: `GODOT_PAIR_JSON:${JSON.stringify(observed)}\n`, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
}

function fakeStageFiles(dir) {
  mkdirSync(join(dir, 'animations'), { recursive: true })
  mkdirSync(join(dir, 'models'), { recursive: true })
  writeFileSync(join(dir, 'animations', 'library.glb'), 'fake-library')
  writeFileSync(join(dir, 'models', 'base.glb'), 'fake-base')
  writeFileSync(join(dir, 'models', 'variant-1.glb'), 'fake-variant')
}

function carInputs(dir, { marker = false } = {}) {
  const a = createCarDocument('a')
  if (marker) {
    a.clips[0].markers = [{ id: 'm-half', name: 'halfway', frame: 12 }]
  }
  const inputA = join(dir, 'car-a.lowpoly')
  writeFileSync(inputA, encodeProjectArchive(a))
  const inputB = join(dir, 'car-b.lowpoly')
  writeFileSync(inputB, encodeProjectArchive(createCarDocument('b')))
  return { inputA, inputB, docA: a }
}

function baseOptions(dir, over = {}) {
  const { inputA, inputB } = carInputs(dir)
  return {
    input: inputA,
    out: join(dir, 'family-out'),
    variants: [inputB],
    modules: [{ input: inputA, rootGroupId: 'g-wheel' }],
    familyId: 'car-family',
    godot: null,
    requireEngine: false,
    ...over,
  }
}

describe('family planner', () => {
  it('parses family mode with variants/modules/godot', () => {
    const parsed = parseFamilyArgs([
      '--family', 'base.lowpoly', '--out', 'out', '--variant', 'b.lowpoly',
      '--module', 'm.lowpoly@g-wheel', '--module', 'plain.lowpoly',
      '--family-id', 'car-family', '--godot', '/bin/godot', '--require-engine',
    ])
    expect(parsed.ok).toBe(true)
    expect(parsed.options.variants).toEqual(['b.lowpoly'])
    expect(parsed.options.modules).toEqual([
      { input: 'm.lowpoly', rootGroupId: 'g-wheel' },
      { input: 'plain.lowpoly', rootGroupId: null },
    ])
    expect(parsed.options.requireEngine).toBe(true)
  })

  it('rejects unsafe ids, traversal artifact paths, unknown flags, duplicates', () => {
    expect(parseFamilyArgs(['--family', 'b.lowpoly', '--out', 'o', '--family-id', '../evil']).ok).toBe(false)
    expect(parseFamilyArgs(['--family', 'b.lowpoly', '--out', 'o', '--family-id', 'a/b']).ok).toBe(false)
    expect(parseFamilyArgs(['--family', 'b.lowpoly', '--out', 'o', '--bogus']).ok).toBe(false)
    expect(parseFamilyArgs(['--family', 'b.lowpoly', '--out', 'o', '--out', 'o2']).ok).toBe(false)
    expect(isSafeStableId('car-family')).toBe(true)
    expect(isSafeStableId('..evil')).toBe(false)
    expect(isSafeRelativePath('models/base.glb')).toBe(true)
    expect(isSafeRelativePath('../escape.glb')).toBe(false)
    expect(isSafeRelativePath('/abs.glb')).toBe(false)
    expect(isSafeRelativePath('models\\base.glb')).toBe(false)
    expect(FAMILY_EXIT_CODES).toEqual({ VALIDATION_FAIL: 6, ENGINE_PAIR_FAIL: 7 })
  })
})

describe('evaluateStagedPairReport (R2 parity on final staged pair)', () => {
  const spec = pairExpectedSpec()
  const evalWith = (observed) => evaluateStagedPairReport({ clips: stagedClips, observed, models: stagedModels, spec })

  it('spec tolerances pin duration to 1ms', () => {
    expect(spec.tolerances.seconds).toBe(0.001)
    expect(spec.clips).toEqual(['Drive', 'DoorOpen'])
  })

  it('passes a good injected report for both models', () => {
    const { failures, pairings } = evalWith(goodPairObserved(spec))
    expect(failures).toEqual([])
    expect(pairings.map((p) => [p.model, p.status])).toEqual([
      ['models/base.glb', 'pass'],
      ['models/variant-1.glb', 'pass'],
    ])
  })

  it('rejects changed library: altered sampled keys with same tracks/duration/targets', () => {
    const door = 'car_Rig/car_Pivot/car_Contents/driver_door_Pivot'
    const observed = goodPairObserved(spec, undefined, (modelOrObserved) => {
      if (modelOrObserved.file !== 'model-0.glb') return
      modelOrObserved.samples.DoorOpen['1.0'][door].quaternion = [0, 0, 0, 1]
    })
    const { failures, pairings } = evalWith(observed)
    expect(failures.join('\n')).toMatch(/sample-rotation|rotation mismatch/)
    expect(failures.join('\n')).toContain('driver_door_Pivot')
    expect(pairings[0].status).toBe('fail')
    expect(pairings[1].status).toBe('pass')
  })

  it('rejects dropped track/channel and shifted rest', () => {
    const door = 'car_Rig/car_Pivot/car_Contents/driver_door_Pivot'
    const dropped = goodPairObserved(spec, undefined, (o) => {
      if (o.library) o.library.clips.Drive.tracks = o.library.clips.Drive.tracks.filter((t) => !t.includes('driver_door'))
    })
    expect(evalWith(dropped).failures.join('\n')).toMatch(/no track for/)
    expect(evalWith(dropped).failures.join('\n')).toContain(door)

    const shifted = goodPairObserved(spec, undefined, (model) => {
      if (model.file !== 'model-1.glb') return
      model.rests[door].position[0] += 0.25
    })
    const { failures, pairings } = evalWith(shifted)
    expect(failures.join('\n')).toMatch(/rest position mismatch/)
    expect(pairings[1].status).toBe('fail')
  })

  it('rejects duration drift beyond 1ms (1.5ms) that a 2ms check passed', () => {
    const observed = goodPairObserved(spec, undefined, (o) => {
      if (o.library) o.library.clips.Drive.duration = spec.duration + 0.0015
    })
    expect(evalWith(observed).failures.join('\n')).toMatch(/duration expected/)
    const within = goodPairObserved(spec, undefined, (o) => {
      if (o.library) o.library.clips.Drive.duration = spec.duration + 0.0005
    })
    expect(evalWith(within).failures).toEqual([])
  })

  it('rejects missing clip, missing model and non-spec clips (no presence-only fallback)', () => {
    const noClip = goodPairObserved(spec, undefined, (o) => {
      if (o.library) delete o.library.clips.DoorOpen
    })
    expect(evalWith(noClip).failures.join('\n')).toMatch(/DoorOpen.*not found/)
    const noModel = goodPairObserved(spec, ['model-0.glb'])
    expect(evalWith(noModel).failures.join('\n')).toContain('models/variant-1.glb missing')
    const alien = evaluateStagedPairReport({
      clips: [{ runtimeName: 'Walk', durationSeconds: 2 }],
      observed: goodPairObserved(spec),
      models: stagedModels,
      spec,
    })
    expect(alien.failures.join('\n')).toMatch(/do not match R2 expected pair spec/)
    expect(alien.pairings.every((p) => p.status === 'fail')).toBe(true)
  })
})

describe('runFamily', () => {
  it('builds deterministic package twice, byte-identical, with truthful receipt/manifest/validation', async () => {
    const dir = makeTempDir('build')
    const opts = baseOptions(dir)
    const out1 = opts.out
    const res1 = await runFamily(opts, { runEnginePair: fakePass })
    expect(res1.exitCode, res1.error).toBe(0)
    const out2 = join(dir, 'family-out-2')
    const res2 = await runFamily({ ...opts, out: out2 }, { runEnginePair: fakePass })
    expect(res2.exitCode, res2.error).toBe(0)

    const files = [
      'manifest.json', 'validation.json', 'receipt.json',
      'source/base.lowpoly', 'source/variant-1.lowpoly', 'source/module-1.lowpoly',
      'models/base.glb', 'models/variant-1.glb', 'animations/library.glb', 'modules/module-1.glb',
    ]
    for (const f of files) {
      const a = readFileSync(join(out1, ...f.split('/')))
      const b = readFileSync(join(out2, ...f.split('/')))
      expect(a.equals(b), f).toBe(true)
    }

    const receipt = JSON.parse(readFileSync(join(out1, 'receipt.json'), 'utf8'))
    expect(Object.keys(receipt)).toEqual(['version', 'mode', 'exporterVersion', 'familyId', 'layoutDigest', 'files'])
    expect(receipt.version).toBe(2)
    expect(receipt.mode).toBe('family')
    expect(receipt.files.map((f) => f.path)).not.toContain('receipt.json')
    expect(receipt.files.map((f) => f.path)).toEqual([...receipt.files.map((f) => f.path)].sort())
    for (const f of receipt.files) {
      const bytes = readFileSync(join(out1, ...f.path.split('/')))
      expect(f.sha256).toBe(sha256(bytes))
      expect(f.byteLength).toBe(bytes.byteLength)
    }
    const receiptText = readFileSync(join(out1, 'receipt.json'), 'utf8')
    expect(receiptText).not.toContain(dir)
    expect(receiptText).not.toMatch(/\d{4}-\d{2}-\d{2}T/)

    const manifest = JSON.parse(readFileSync(join(out1, 'manifest.json'), 'utf8'))
    expect(manifest.layoutDigest).toBe(receipt.layoutDigest)
    expect(manifest.profile).toBe('rigid-v1')
    expect(manifest.units).toBe('meters')
    expect(manifest.controls.length).toBeGreaterThan(0)
    expect(manifest.artifacts.map((a) => a.path)).toEqual([...manifest.artifacts.map((a) => a.path)].sort())
    const baseModel = manifest.artifacts.find((a) => a.path === 'models/base.glb')
    expect(baseModel.counts).toEqual(countGlbModel(new Uint8Array(readFileSync(join(out1, 'models', 'base.glb')))))
    expect(baseModel.counts.meshes).toBe(3)
    const variantModel = manifest.artifacts.find((a) => a.path === 'models/variant-1.glb')
    expect(variantModel.counts.meshes).toBe(4)
    const library = manifest.artifacts.find((a) => a.path === 'animations/library.glb')
    expect(library.counts.animations).toBe(2)
    expect(library.counts.channels).toBeGreaterThan(0)
    expect(manifest.clips.map((c) => c.runtimeName)).toEqual(['Drive', 'DoorOpen'])
    expect(manifest.modules[0].mount.position).toEqual({ x: 0.8, y: 0.55, z: 0.9 })
    expect(manifest.modules[0].path).toBe('modules/module-1.glb')

    const validation = JSON.parse(readFileSync(join(out1, 'validation.json'), 'utf8'))
    expect(validation.status).toBe('pass')
    expect(validation.engine.status).toBe('pass')
    expect(validation.engine.pairings.map((p) => p.model)).toEqual(['models/base.glb', 'models/variant-1.glb'])
    expect(verifyStagedFamily(out1)).toEqual({ ok: true, failures: [] })
  })

  it('records clip fps/end frame/duration/loop/root/displacement/markers in seconds', async () => {
    const dir = makeTempDir('clips')
    const { inputA, inputB } = carInputs(dir, { marker: true })
    const out = join(dir, 'out')
    const res = await runFamily(
      { input: inputA, out, variants: [inputB], modules: [], familyId: null, godot: null, requireEngine: false },
      { runEnginePair: fakePass },
    )
    expect(res.exitCode, res.error).toBe(0)
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    const drive = manifest.clips.find((c) => c.runtimeName === 'Drive')
    expect(drive).toMatchObject({ fps: 24, endFrame: 24, durationSeconds: 1, loop: false })
    expect(drive.markers).toEqual([{ id: 'm-half', name: 'halfway', frame: 12, seconds: 0.5 }])
    expect(drive.unsupported).toEqual({ textureTracks: 0, cameraTracks: 0, unregisteredTargetNodeIds: [] })
    expect(manifest.excludedClips).toEqual([])
  })

  it('repeated module produces two standalone projections with distinct paths', async () => {
    const dir = makeTempDir('repeatmod')
    const opts = baseOptions(dir)
    const mod = { input: opts.input, rootGroupId: 'g-wheel' }
    const res = await runFamily({ ...opts, modules: [mod, mod] }, { runEnginePair: fakePass })
    expect(res.exitCode, res.error).toBe(0)
    const a = readFileSync(join(opts.out, 'modules', 'module-1.glb'))
    const b = readFileSync(join(opts.out, 'modules', 'module-2.glb'))
    expect(a.equals(b)).toBe(true)
    const manifest = JSON.parse(readFileSync(join(opts.out, 'manifest.json'), 'utf8'))
    expect(manifest.modules.map((m) => m.id)).toEqual(['module-1', 'module-2'])
  })

  it('missing engine is unverified (never pass) but artifacts publish; --require-engine refuses', async () => {
    const dir = makeTempDir('engmiss')
    const opts = baseOptions(dir)
    const res = await runFamily(opts, { runEnginePair: fakeUnavailable })
    expect(res.exitCode, res.error).toBe(0)
    const validation = JSON.parse(readFileSync(join(opts.out, 'validation.json'), 'utf8'))
    expect(validation.status).toBe('unverified')
    expect(validation.engine.status).toBe('unavailable')

    const dir2 = makeTempDir('engreq')
    const opts2 = baseOptions(dir2)
    opts2.requireEngine = true
    const res2 = await runFamily(opts2, { runEnginePair: fakeUnavailable })
    expect(res2.exitCode).toBe(FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL)
    expect(existsSync(opts2.out)).toBe(false)
  })

  it('failed engine pairing is named and nothing is published', async () => {
    const dir = makeTempDir('engfail')
    const opts = baseOptions(dir)
    const res = await runFamily(opts, {
      runEnginePair: async () => ({
        status: 'fail',
        engineVersion: '4.7.2.fake',
        failures: ['model models/variant-1.glb clip DoorOpen unresolved track target car_Rig/car_Pivot/car_Contents/driver_door_Pivot'],
      }),
    })
    expect(res.exitCode).toBe(FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL)
    expect(res.failedPairing).toContain('driver_door_Pivot')
    expect(existsSync(opts.out)).toBe(false)
    expect(readdirSync(dir).some((n) => n.startsWith('.stage-family-'))).toBe(false)
  })

  it('changed library (altered keys, injected pair report) is rejected and publishes nothing', async () => {
    const dir = makeTempDir('changedlib')
    const opts = baseOptions(dir)
    const spec = pairExpectedSpec()
    const door = 'car_Rig/car_Pivot/car_Contents/driver_door_Pivot'
    const res = await runFamily(opts, {
      runEnginePair: async (ctx) => {
        const observed = goodPairObserved(spec, ctx.modelPaths.map((_, i) => `model-${i}.glb`), (model) => {
          if (!model.samples) return
          model.samples.DoorOpen['1.0'][door].quaternion = [0, 0, 0, 1]
        })
        const { failures, pairings } = evaluateStagedPairReport({ clips: ctx.clips, observed, libraryPath: ctx.libraryPath, models: ctx.modelPaths.map((stagedPath, i) => ({ stagedPath, file: `model-${i}.glb` })), spec })
        return { status: failures.length === 0 ? 'pass' : 'fail', engineVersion: '4.7.2.fake', failures, pairings }
      },
    })
    expect(res.exitCode).toBe(FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL)
    expect(res.failedPairing).toContain('driver_door_Pivot')
    expect(existsSync(opts.out)).toBe(false)
    expect(readdirSync(dir).some((n) => n.startsWith('.stage-family-'))).toBe(false)
  })

  it('defaultRunEnginePair (fake runner) passes good report and rejects altered injected report', async () => {
    const spec = pairExpectedSpec()
    for (const [label, mutate, expected] of [
      ['good', () => {}, 'pass'],
      ['altered', (model) => { if (!model.samples) return; model.samples.Drive['0.5']['car_Rig/car_Pivot'].position[1] += 0.5 }, 'fail'],
    ]) {
      const stageDir = makeTempDir(`defpair-${label}`)
      fakeStageFiles(stageDir)
      const observed = goodPairObserved(spec, ['model-0.glb', 'model-1.glb'], mutate)
      const result = await defaultRunEnginePair({
        stagingDir: stageDir,
        libraryPath: 'animations/library.glb',
        modelPaths: ['models/base.glb', 'models/variant-1.glb'],
        clips: stagedClips,
        godotBin: '/fake/godot',
        runCommand: fakePairRunCommand(observed),
      })
      expect(result.status, label).toBe(expected)
      if (expected === 'fail') expect(result.failures.join('\n')).toMatch(/position mismatch|no sampled/)
    }
    // Unavailable stays honest: no binary discovered -> unavailable, never pass.
    const gone = await defaultRunEnginePair({
      stagingDir: makeTempDir('defpair-none'),
      libraryPath: 'animations/library.glb',
      modelPaths: [],
      clips: stagedClips,
      godotBin: '/no/such/godot-binary',
      runCommand: () => ({ status: null, stdout: '', stderr: 'ENOENT' }),
    }).catch((e) => e)
    expect(gone.status === 'unavailable' || gone instanceof Error).toBe(true)
  })

  it('mismatched binding variant fails R3 compare before publication', async () => {
    const dir = makeTempDir('binding')
    const { inputA } = carInputs(dir)
    const raw = structuredClone(createCarDocument('b'))
    delete raw.sharedRig
    raw.groups = raw.groups.map((g) => (g.id === 'g-door-b' ? { ...g, name: 'Pilot Door' } : g))
    const bad = captureSharedRig(raw, 'g-car-b', 'car')
    const inputBad = join(dir, 'car-bad.lowpoly')
    writeFileSync(inputBad, encodeProjectArchive(bad))
    const out = join(dir, 'out')
    const res = await runFamily(
      { input: inputA, out, variants: [inputBad], modules: [], familyId: null, godot: null, requireEngine: false },
      { runEnginePair: fakePass },
    )
    expect(res.exitCode).toBe(FAMILY_EXIT_CODES.VALIDATION_FAIL)
    expect(res.error).toMatch(/driver_door|pilot_door|incompatible/)
    expect(existsSync(out)).toBe(false)
  })

  it('stripped library metadata (no animations in final GLB) is detected', async () => {
    const dir = makeTempDir('stripped')
    const opts = baseOptions(dir)
    const res = await runFamily(opts, {
      runEnginePair: fakePass,
      exportLibrary: async (doc) => {
        const { exportProjectGlb } = await import('../../src/export/exportGlb.ts')
        // Model-only bytes have no animations: simulates a postprocessor strip.
        return new Uint8Array(await exportProjectGlb(doc, { mode: 'model-only' }))
      },
    })
    expect(res.exitCode).toBe(FAMILY_EXIT_CODES.VALIDATION_FAIL)
    expect(res.error).toMatch(/stripped|final-byte/)
    expect(existsSync(opts.out)).toBe(false)
  })

  it('tampered staged file is detected by verifyStagedFamily', async () => {
    const dir = makeTempDir('tamper')
    const opts = baseOptions(dir)
    const res = await runFamily(opts, { runEnginePair: fakePass })
    expect(res.exitCode, res.error).toBe(0)
    const modelPath = join(opts.out, 'models', 'base.glb')
    const bytes = readFileSync(modelPath)
    bytes[bytes.length - 1] ^= 0xff
    writeFileSync(modelPath, bytes)
    const verify = verifyStagedFamily(opts.out)
    expect(verify.ok).toBe(false)
    expect(verify.failures.join(' ')).toContain('models/base.glb')
  })

  it('partial write cleans staging and publishes nothing', async () => {
    const dir = makeTempDir('partial')
    const opts = baseOptions(dir)
    let writes = 0
    const res = await runFamily(opts, {
      runEnginePair: fakePass,
      writeHook: () => {
        writes += 1
        if (writes === 3) throw new Error('simulated disk failure')
      },
    })
    expect(res.exitCode).toBe(1)
    expect(existsSync(opts.out)).toBe(false)
    expect(readdirSync(dir).some((n) => n.startsWith('.stage-family-'))).toBe(false)
  })

  it('invalid module root and nonempty destination fail atomically', async () => {
    const dir = makeTempDir('badmod')
    const opts = baseOptions(dir)
    const res = await runFamily({ ...opts, modules: [{ input: opts.input, rootGroupId: 'no-such-group' }] }, { runEnginePair: fakePass })
    expect(res.exitCode).toBe(FAMILY_EXIT_CODES.VALIDATION_FAIL)
    expect(existsSync(opts.out)).toBe(false)

    const dir2 = makeTempDir('occupied')
    const opts2 = baseOptions(dir2)
    mkdirSync(opts2.out, { recursive: true })
    writeFileSync(join(opts2.out, 'sentinel.txt'), 'keep')
    const res2 = await runFamily(opts2, { runEnginePair: fakePass })
    expect(res2.exitCode).toBe(4)
    expect(readFileSync(join(opts2.out, 'sentinel.txt'), 'utf8')).toBe('keep')
  })

  it('projectModule remaps ids, re-roots keeping mount transform, strips rig/clips', () => {
    const doc = createCarDocument('a')
    const { document, mount } = projectModule(doc, 'g-wheel', 'module-1')
    expect(document.clips).toEqual([])
    expect(document.sharedRig).toBeUndefined()
    expect(document.groups).toHaveLength(1)
    expect(document.groups[0].id).toBe('module-1-g-wheel')
    expect(document.groups[0].parentGroupId).toBeNull()
    expect(document.parts[0].parentGroupId).toBe('module-1-g-wheel')
    expect(mount.position).toEqual({ x: 0.8, y: 0.55, z: 0.9 })
    expect(() => projectModule(doc, 'part-wheel', 'module-1')).toThrow()
  })
})

describe('family CLI', () => {
  it('--help documents family mode; unknown flag exits 2', () => {
    const help = spawnSync('node', [mainMjs, '--family', '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('--family')
    expect(help.stdout).toContain('6 family validation failure')
    const bad = spawnSync('node', [mainMjs, '--family', 'x.lowpoly', '--out', 'o', '--bogus'], { encoding: 'utf8' })
    expect(bad.status).toBe(2)
  })

  it('real CLI builds a family with injected-unavailable engine path (--godot missing)', () => {
    const dir = makeTempDir('cli')
    const opts = baseOptions(dir)
    const run = spawnSync('node', [
      mainMjs, opts.input, '--out', opts.out, '--family',
      '--variant', opts.variants[0],
      '--module', `${opts.input}@g-wheel`,
      '--family-id', 'car-family',
      '--godot', join(dir, 'no-such-godot'),
    ], { encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0)
    const validation = JSON.parse(readFileSync(join(opts.out, 'validation.json'), 'utf8'))
    expect(validation.status).toBe('unverified')
    expect(validation.engine.status).toBe('unavailable')
  })
})

const shouldRunE2e = process.env.LOWPOLY_STAGE_FAMILY_E2E === '1'
describe.skipIf(!shouldRunE2e)('real Godot family e2e (opt-in LOWPOLY_STAGE_FAMILY_E2E=1)', () => {
  it('plays same clips on both variants in headless Godot 4.7.2', async () => {
    const dir = makeTempDir('e2e')
    const opts = baseOptions(dir)
    opts.godot = '/Applications/Godot.app/Contents/MacOS/Godot'
    const res = await runFamily(opts, {})
    expect(res.exitCode, res.error).toBe(0)
    const validation = JSON.parse(readFileSync(join(opts.out, 'validation.json'), 'utf8'))
    expect(validation.engine.version ?? validation.engine.engineVersion).toMatch(/^4\.7\.2/)
    expect(validation.engine.status).toBe('pass')
    expect(validation.status).toBe('pass')
  }, 240_000)
})
