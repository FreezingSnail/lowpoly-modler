import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildPayloads, canonicalCompare, canonicalRig, chooseProfile, evaluateImportGate,
  evaluatePayload, parseGlb, rebuildGlb, stripSkinDeclaration, validateWithKhronos,
  vecNear, quatAngleDeg, SKELETAL,
} from './skeletal-library.mjs'
import { LIBRARY_FILES, parseGodotSkeletal, parseImportSidecar, runSkeletal, toAnimationLibrarySidecar } from './skeletal-library-main.mjs'

const GATE_PARAMS = {
  'animation/fps': '120.0', 'animation/import': 'true', 'animation/trimming': 'false',
  'animation/remove_immutable_tracks': 'true', 'animation/import_rest_as_RESET': 'false',
}
const goodGate = (over = {}) => ({
  engineVersion: '4.7.2.stable.official.ed1daf0bf', optimizerEnabled: false,
  libraries: { 'skin-declared.glb': { importer: 'animation_library', params: { ...GATE_PARAMS } } },
  ...over,
})
const FINAL_SIDECAR = `importer="animation_library"\n[params]\n${Object.entries(GATE_PARAMS).map(([k, v]) => `${k}=${v}`).join('\n')}\n`

const goodGodot = (file) => ({
  library: file, trackPath: 'Skeleton3D:elbow', resolved: true, clipDuration: 1,
  tip0s: [0, 2, 0], tip1s: [-1, 1, 0], rotationDeg: 90, elbowQuat1s: [0, 0, 0.7071068, 0.7071068],
  importerParams: { ...GATE_PARAMS },
})

describe('S0 skeletal payload bytes (installed Three GLTFExporter)', () => {
  it('builds two-joint payloads; skin-declared has skin+inverse binds, no mesh; nodes-only has neither', async () => {
    const p = await buildPayloads()
    const base = canonicalRig(p.get('base'))
    const nodesOnly = canonicalRig(p.get('nodes-only'))
    const declared = canonicalRig(p.get('skin-declared'))
    const bundled = canonicalRig(p.get('bundled'))
    expect(base.skin.joints).toEqual(['arm', 'elbow'])
    expect(base.skin.inverseBinds[0]).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
    expect(base.skin.inverseBinds[1].slice(12, 15)).toEqual([0, -1, 0])
    expect(nodesOnly.hasSkin).toBe(false)
    expect(nodesOnly.meshes).toBe(0)
    expect(nodesOnly.channels).toEqual([expect.objectContaining({ node: expect.any(Number), nodeName: 'elbow', path: 'rotation', nodeResolved: true })])
    expect(declared.hasSkin).toBe(true)
    expect(declared.meshes).toBe(0)
    expect(declared.skin.joints).toEqual(['arm', 'elbow'])
    expect(bundled.meshes).toBe(1)
    expect(canonicalCompare(base, declared).pass).toBe(true)
    expect(canonicalCompare(base, nodesOnly).pass).toBe(false)
    expect(parseGlb(p.get('skin-declared')).json.skins[0].joints).toHaveLength(2)
  })

  it('stripSkinDeclaration models optimizer skin loss', async () => {
    const p = await buildPayloads()
    const stripped = canonicalRig(stripSkinDeclaration(p.get('skin-declared')))
    expect(stripped.hasSkin).toBe(false)
    expect(stripped.channels[0].nodeName).toBe('elbow')
  })

  it('extra hierarchy and pivot offset fail canonical compare', async () => {
    const p = await buildPayloads()
    const base = canonicalRig(p.get('base'))
    const extra = canonicalCompare(base, canonicalRig(p.get('extra-hierarchy')))
    const pivot = canonicalCompare(base, canonicalRig(p.get('pivot-offset')))
    expect(extra.pass).toBe(false); expect(extra.issues.join(' ')).toMatch(/parent mismatch/)
    expect(pivot.pass).toBe(false); expect(pivot.issues.join(' ')).toMatch(/rest translation mismatch/)
  })

  it('negative mutations: corrupted inverse-bind bytes, skeleton target, channel target/path all fail canonical', async () => {
    const p = await buildPayloads()
    const base = canonicalRig(p.get('base'))
    const src = p.get('skin-declared')
    // (a) corrupt inverse-bind BIN bytes: elbow matrix translation Y (element 13)
    {
      const { json, bin } = parseGlb(src)
      const binCopy = Uint8Array.from(bin)
      const acc = json.accessors[json.skins[0].inverseBindMatrices]
      const bv = json.bufferViews[acc.bufferView]
      const off = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0) + 16 * 4 + 13 * 4
      new DataView(binCopy.buffer).setFloat32(off, 5, true)
      const rig = canonicalRig(rebuildGlb(json, binCopy))
      const cmp = canonicalCompare(base, rig)
      expect(cmp.pass).toBe(false); expect(cmp.issues.join(' ')).toMatch(/inverseBind\[1\]/)
      expect(rig.skin.inverseBinds[1][13]).toBeCloseTo(5, 6)
    }
    // (b) corrupted skeleton target -> elbow instead of arm
    {
      const { json, bin } = parseGlb(src)
      json.skins[0].skeleton = json.skins[0].joints[1]
      const cmp = canonicalCompare(base, canonicalRig(rebuildGlb(json, bin)))
      expect(cmp.pass).toBe(false); expect(cmp.issues.join(' ')).toMatch(/skin skeleton/)
    }
    // (c) wrong/unresolved channel targets and paths
    for (const [label, mutate, re] of [
      ['unresolved node', (j) => { j.animations[0].channels[0].target.node = 999 }, /target unresolved/],
      ['wrong node (arm)', (j) => { j.animations[0].channels[0].target.node = j.skins[0].joints[0] }, /no rotation channel on elbow/],
      ['wrong path', (j) => { j.animations[0].channels[0].target.path = 'translation' }, /no rotation channel on elbow/],
      ['invalid path', (j) => { j.animations[0].channels[0].target.path = 'bogus' }, /target path invalid/],
    ]) {
      const { json, bin } = parseGlb(src)
      mutate(json)
      const cmp = canonicalCompare(base, canonicalRig(rebuildGlb(json, bin)))
      expect(cmp.pass, label).toBe(false); expect(cmp.issues.join(' '), label).toMatch(re)
    }
    // evidence present on good payload
    const good = canonicalRig(src)
    expect(good.skin.skeletonName).toBe('arm')
    expect(good.skin.inverseBindAccessor).toMatchObject({ componentType: 5126, type: 'MAT4', count: 2 })
    expect(good.channels[0]).toMatchObject({ nodeName: 'elbow', path: 'rotation', nodeResolved: true })
  })

  it('Khronos validator: zero errors on skin-declared and bundled', async () => {
    const p = await buildPayloads()
    for (const n of ['skin-declared', 'bundled', 'nodes-only']) {
      const v = await validateWithKhronos(p.get(n))
      expect(v.errors, `${n}: ${v.messages.join(';')}`).toBe(0)
    }
  })
})

describe('S0 pure verdict logic', () => {
  it('quatAngleDeg + vecNear', () => {
    expect(quatAngleDeg([0, 0, Math.SQRT1_2, Math.SQRT1_2])).toBeCloseTo(90, 3)
    expect(vecNear([-1, 1, 0], SKELETAL.expectedTipAt1s)).toBe(true)
    expect(vecNear([-1, 1.5, 0], SKELETAL.expectedTipAt1s)).toBe(false)
  })
  it('evaluate + chooseProfile approve skin-declared, reject stripped/nodes-only', () => {
    const ok = evaluatePayload({ canonicalPass: true, canonical: { issues: [] }, godot: goodGodot('skin-declared.glb'), validatorErrors: 0 })
    expect(ok.pass).toBe(true)
    const bad = evaluatePayload({ canonicalPass: false, canonical: { issues: ['library has no skin declaration'] }, godot: { ...goodGodot('x'), trackPath: 'arm/elbow', resolved: false, rotationDeg: 0, tip1s: [0, 2, 0], tip0s: [0, 2, 0] }, validatorErrors: 0 })
    expect(bad.pass).toBe(false)
    const choice = chooseProfile({ 'skin-declared': ok, 'nodes-only': bad }, goodGate())
    expect(choice.approved).toBe(true); expect(choice.profile).toBe('mesh-free-skin-declared-library')
    expect(choice.reason).toContain('4.7.2.stable.official.ed1daf0bf')
    const none = chooseProfile({ 'skin-declared': bad }, goodGate())
    expect(none.approved).toBe(false); expect(none.fallback).toBe('bundled')
    const noGate = chooseProfile({ 'skin-declared': ok })
    expect(noGate.approved).toBe(false); expect(noGate.profile).toBe('unsupported'); expect(noGate.fallback).toBe('bundled')
  })
  it('import gate: wrong engine/profile/optimizer/importer/fps all fail with unsupported+fallback', () => {
    expect(evaluateImportGate(goodGate()).pass).toBe(true)
    const cases = [
      ['engine 4.6.x', goodGate({ engineVersion: '4.6.1.stable.official.x' }), /unsupported engine/],
      ['engine missing', goodGate({ engineVersion: '' }), /unsupported engine/],
      ['optimizer on', goodGate({ optimizerEnabled: true }), /optimizer/],
      ['optimizer missing', goodGate({ optimizerEnabled: null }), /optimizer/],
      ['scene importer', goodGate({ libraries: { 'skin-declared.glb': { importer: 'scene', params: { ...GATE_PARAMS } } } }), /not animation_library/],
      ['fps 30', goodGate({ libraries: { 'skin-declared.glb': { importer: 'animation_library', params: { ...GATE_PARAMS, 'animation/fps': '30.0' } } } }), /fps != 120/],
      ['trimming on', goodGate({ libraries: { 'skin-declared.glb': { importer: 'animation_library', params: { ...GATE_PARAMS, 'animation/trimming': 'true' } } } }), /trimming != false/],
    ]
    for (const [label, obs, re] of cases) {
      const g = evaluateImportGate(obs)
      expect(g.pass, label).toBe(false); expect(g.failures.join(' '), label).toMatch(re)
      const choice = chooseProfile({ 'skin-declared': { pass: true, failures: [] } }, obs)
      expect(choice.approved, label).toBe(false); expect(choice.profile, label).toBe('unsupported'); expect(choice.fallback, label).toBe('bundled')
    }
  })
  it('sidecar rewrite + parse + probe marker parse', () => {
    const parsed = parseImportSidecar(FINAL_SIDECAR)
    expect(parsed.importer).toBe('animation_library'); expect(parsed.params['animation/fps']).toBe('120.0')
    expect(toAnimationLibrarySidecar('importer="scene"\n[params]\n')).toContain('importer="animation_library"')
    expect(parseGodotSkeletal('x\nGODOT_SKELETAL_JSON:{"cases":[]}\n').cases).toEqual([])
    expect(parseGodotSkeletal('garbage')).toBeNull()
  })
})

describe('S0 runSkeletal with fake Godot runner', () => {
  it('approves skin-declared end-to-end (fake probe)', async () => {
    const payloads = await buildPayloads()
    let importCount = 0
    const fake = (bin, args) => {
      if (args[0] === '--version') return { status: 0, stdout: '4.7.2.stable.official.fake\n', stderr: '' }
      const stage = args[args.indexOf('--path') + 1]
      if (args.includes('--import')) {
        importCount += 1
        for (const f of LIBRARY_FILES) {
          const side = join(stage, `${f}.import`)
          if (importCount === 1) { if (!existsSync(side)) writeFileSync(side, 'importer="scene"\n[params]\n') }
          else writeFileSync(side, FINAL_SIDECAR) // final post-rewrite sidecar Godot would leave
        }
        return { status: 0, stdout: '', stderr: '' }
      }
      const files = args.slice(args.indexOf('--') + 1)
      const cases = files.slice(1).map((f) => {
        if (f === 'skin-declared.glb' || f === 'bundled.glb') return goodGodot(f)
        if (f === 'nodes-only.glb' || f === 'skin-stripped.glb') return { ...goodGodot(f), trackPath: 'arm/elbow', resolved: false, rotationDeg: 0, tip1s: [0, 2, 0] }
        if (f === 'extra-hierarchy.glb') return goodGodot(f) // godot plays, canonical must still fail
        return { ...goodGodot(f), tip1s: [-1, 1.5, 0] } // pivot-offset
      })
      return { status: 0, stdout: `GODOT_SKELETAL_JSON:${JSON.stringify({ engine: 'fake', cases })}\n`, stderr: '' }
    }
    const res = await runSkeletal({}, {
      godotBin: '/fake/godot', runCommand: fake, payloads,
      validateBytes: async () => ({ errors: 0, warnings: 0, messages: [] }),
    })
    expect(res.error).toBeUndefined()
    expect(res.report.profile.approved).toBe(true)
    expect(res.report.payloads['skin-declared'].pass).toBe(true)
    expect(res.report.payloads['skin-stripped'].pass).toBe(false)
    expect(res.report.payloads['extra-hierarchy'].pass).toBe(false)
    expect(res.report.payloads['pivot-offset'].pass).toBe(false)
    expect(res.report.payloads['bundled'].pass).toBe(true)
    // post-rewrite evidence recorded (not pre-rewrite scene sidecars)
    expect(res.report.sidecars.postRewrite['skin-declared.glb'].importer).toBe('animation_library')
    expect(res.report.sidecars.postRewrite['skin-declared.glb'].importerLine).toContain('animation_library')
    expect(res.report.sidecars.preRewriteImporterLines['skin-declared.glb']).toContain('scene')
    expect(res.report.importerGate.pass).toBe(true)
    expect(res.report.payloads['skin-declared'].rig.skin.inverseBinds[1][13]).toBeCloseTo(-1, 6)
    expect(res.report.payloads['skin-declared'].rig.skin.skeletonName).toBe('arm')
    expect(res.report.payloads['skin-declared'].rig.channels[0]).toMatchObject({ nodeName: 'elbow', path: 'rotation' })
  })
})

describe.skipIf(!process.env.LOWPOLY_SKELETAL_E2E)('S0 real Godot e2e (opt-in LOWPOLY_SKELETAL_E2E=1)', () => {
  it('runs real Godot 4.7.2 skeletal probe and approves a profile or reports unsupported with evidence', async () => {
    const bin = process.env.GODOT_BIN ?? '/Applications/Godot.app/Contents/MacOS/Godot'
    const res = await runSkeletal({}, { godotBin: bin })
    expect(res.error, res.error ?? '').toBeUndefined()
    // print matrix into test output on failure for diagnosis
    const matrix = Object.fromEntries(Object.entries(res.report.payloads).map(([k, v]) => [k, { pass: v.pass, failures: v.failures, track: v.godot?.trackPath, rot: v.godot?.rotationDeg, tip1s: v.godot?.tip1s }]))
    console.log('SKELETAL_MATRIX', JSON.stringify(matrix), 'engine=', res.report.engineVersion)
    expect(res.report.engineVersion).toMatch(/4\.7\.2/)
    expect(res.report.payloads['skin-declared'].pass, JSON.stringify(matrix)).toBe(true)
    expect(res.report.payloads['bundled'].pass).toBe(true)
    expect(res.report.payloads['nodes-only'].pass).toBe(false)
    expect(res.report.payloads['skin-stripped'].pass).toBe(false)
    expect(res.report.payloads['extra-hierarchy'].pass, JSON.stringify(matrix)).toBe(false)
    expect(res.report.payloads['extra-hierarchy'].failures.join(' ')).toMatch(/parent mismatch/)
    expect(res.report.payloads['pivot-offset'].pass, JSON.stringify(matrix)).toBe(false)
    expect(res.report.payloads['pivot-offset'].failures.join(' ')).toMatch(/rest translation mismatch/)
    expect(res.report.profile.approved).toBe(true)
    expect(res.report.importerGate.pass).toBe(true)
    expect(res.report.sidecars.postRewrite['skin-declared.glb'].importer).toBe('animation_library')
    expect(res.report.sidecars.postRewrite['skin-declared.glb'].params['animation/fps']).toBe('120.0')
    expect(res.report.payloads['skin-declared'].rig.skin.skeletonName).toBe('arm')
    expect(res.report.payloads['skin-declared'].rig.skin.inverseBindAccessor).toMatchObject({ componentType: 5126, type: 'MAT4', count: 2 })
  }, 180_000)
})
