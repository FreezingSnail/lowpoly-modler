import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ADAPTER_REL,
  checkStageMapping,
  checkSupportMatrix,
  checkSupportMatrixAt,
  parseMatrixTables,
  splitRow,
  SUPPORT_MATRIX_REL,
} from './check-support-matrix.mjs'

const FIXTURE_FILES = {
  'evidence/6.5.md': 'Status: TESTED. 4.7.2.stable.official.ed1daf0bf, godot-cinematic-adapter@1, contract v1, ed1daf0bf001b61586d9930840f2f1394092c079.',
  'evidence/6.6.md': 'Status: UNAVAILABLE. 2022.3.67f2, com.unity.cloud.gltfast@6.18.0, modler-unity-probe@1.',
  'evidence/6.7.md': 'Status: UNAVAILABLE. unreal-probe-runner@1, unreal-probe-contract@1.',
  'evidence/6.1.md': 'cinematic-delivery-manifest@1, schema v1, exact/baked/sidecar/omitted/error.',
  'evidence/6.2.md': 'runtime-sequence-bake@1.',
  'evidence/6.3.md': 'shot-camera-light-export@1, schema v1.',
  'evidence/6.4.md': 'prefab-family-delivery@1, schema v1.',
  'evidence/3.11.md': 'ART_PROFILE_LIBRARY_VERSION = 1.',
  'evidence/6.8.md': 'D8 consolidated evidence.',
  'docs/planning/2026-12-24-cinematics/evidence/6.8.md': 'D8 consolidated evidence.',
  'package.json': '"gltf-validator": "^2.0.0-dev.3.10", "version": "2.0.0-dev.3.10"',
  'src/export/cinematicDeliveryManifest.ts': "export const CINEMATIC_DELIVERY_PLANNER_VERSION = 'cinematic-delivery-manifest@1'",
  'src/export/runtimeSequenceBake.ts': "export const RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION = 'runtime-sequence-bake@1'",
  'src/export/shotCameraLightExport.ts': "export const SHOT_CAMERA_LIGHT_PLANNER_VERSION = 'shot-camera-light-export@1'",
  'src/export/prefabFamilyDelivery.ts': "export const PREFAB_FAMILY_PLANNER_VERSION = 'prefab-family-delivery@1'",
  'src/export/lightingLimitations.ts': 'summarizeNativeOnlyLightingEffects',
  'src/viewport/artProfiles.ts': 'export const ART_PROFILE_LIBRARY_VERSION = 1',
  [ADAPTER_REL]: `static func load_sidecars() -> Dictionary:
  var files := {
    "d1": "res://cinematic/manifest.json",
    "d2": "res://cinematic/runtime-bake.json",
    "d3": "res://cinematic/shot-camera-light.json",
    "d4": "res://cinematic/prefab-family.json"
  }
static func output_fps(sidecars: Dictionary) -> float:
  pass
writeFileSync(join(stage, 'fixture.glb'), glb)
load("res://fixture.glb")
const entry = process.argv[1]
else if (argv[i] === '--godot') opts.godot = ...
else if (argv[i] === '--out') opts.out = ...
else if (argv[i] === '--keep') opts.keep = true
else if (argv[i] === '--help') process.exit(0)
`,
}

const fixtureReader = (rel) => FIXTURE_FILES[rel] ?? null
const repoReader = (rel) => {
  const path = join(process.cwd(), rel)
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

const ENGINE_ROWS = [
  '| Godot 4.7.2 | TESTED | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` | host | `evidence/6.5.md` | quantization |',
  '| Unity 2022.3.67f2 | UNAVAILABLE | `2022.3.67f2`, `modler-unity-probe@1` | none | `evidence/6.6.md` | contract-only |',
  '| Unreal | UNAVAILABLE | `unreal-probe-runner@1` | none | `evidence/6.7.md` | -NullRHI |',
]

const FEATURE_ROWS = [
  '| Named clips | `portable-glb` | exact | bundled | `evidence/6.1.md` | `cinematic-delivery-manifest@1` |',
  '| Rigid TRS animation | `godot-cinematic-adapter@1` | baked | quantized | `evidence/6.5.md` | `godot-cinematic-adapter@1` |',
  '| Camera cuts | `portable-glb` | sidecar | spans | `evidence/6.3.md` | `shot-camera-light-export@1` |',
  '| Camera lens | `plain-import-glb` | omitted | none | `evidence/6.3.md` | `schema v1` |',
  '| Punctual lights | `portable-glb` | omitted | native-only | `evidence/6.1.md`, `src/export/lightingLimitations.ts` | `cinematic-delivery-manifest@1` |',
  '| Area lights | all | omitted | no point downgrade | `evidence/6.3.md` | `shot-camera-light-export@1` |',
  '| Animated emissive / opacity | `godot-cinematic-adapter@1` | sidecar | linear | `evidence/6.5.md` | `godot-cinematic-adapter@1` |',
  '| Fog / dither / glow | all | sidecar | coverage data | `evidence/3.11.md` | `ART_PROFILE_LIBRARY_VERSION = 1` |',
  '| Prefab LOD | `portable-glb` | sidecar | manifests | `evidence/6.4.md` | `prefab-family-delivery@1` |',
  '| Events / markers | `portable-glb` | sidecar | terminal hold | `evidence/6.2.md` | `runtime-sequence-bake@1` |',
]

const STAGE_ROWS = [
  '| `cinematic-manifest.json` | `cinematic/manifest.json` | project D1 |',
  '| `cinematic/runtime-bake.json` | `cinematic/runtime-bake.json` | copy D2 |',
  '| `cinematic/camera-cuts.json`, `cinematic/lighting.json`, `cinematic/atmosphere.json` | `cinematic/shot-camera-light.json` | merge D3 |',
  '| `prefabs/prefab-families.json`, `prefabs/<familyId>.json` | `cinematic/prefab-family.json` | D4 plan shape |',
  '| `models/model.glb` | `fixture.glb` | copy GLB |',
]

function fixtureMarkdown({ engine = ENGINE_ROWS, features = FEATURE_ROWS, stage = STAGE_ROWS, extra = '' } = {}) {
  return [
    '# Support matrix',
    '## Per-target engine support',
    '| Target | Status | Version pins | Host / adapter | Evidence | Known differences |',
    '| --- | --- | --- | --- | --- | --- |',
    ...engine,
    '',
    '## Portable and contract-only evidence',
    '| Evidence kind | Scope | Version pins | Evidence | What it proves / does not prove |',
    '| --- | --- | --- | --- | --- |',
    '| glTF structural validator | GLB bytes | `2.0.0-dev.3.10` | `package.json` | file portability only |',
    '',
    '## Feature matrix',
    '| Feature | Profile | Result | Loss / reconstruction | Evidence | Version pins |',
    '| --- | --- | --- | --- | --- | --- |',
    ...features,
    '',
    '## Landed-package → adapter stage translation',
    '| Landed destination | Adapter stage file | Translation |',
    '| --- | --- | --- |',
    ...stage,
    '',
    'The CLI has no `--fixture` option; it reproduces the synthetic fixture via `buildSyntheticFixture`; inject a real stage via `runCinematicAdapter`.',
    '',
    '## Explicitly unavailable tests',
    'None observed on unavailable hosts. Probe protocol +4 s retime per delivery.md.',
    extra,
  ].join('\n')
}

describe('delivery-check/check-support-matrix', () => {
  it('passes on the real landed matrix with honest host statuses', () => {
    const result = checkSupportMatrixAt(process.cwd())
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.counts.engineRows).toBe(3)
    expect(result.counts.featureRows).toBeGreaterThanOrEqual(30)
    expect(result.counts.stageMappingRows).toBe(5)
    expect(result.claims.stageMapping.stage).toEqual([
      'cinematic/manifest.json',
      'cinematic/runtime-bake.json',
      'cinematic/shot-camera-light.json',
      'cinematic/prefab-family.json',
      'fixture.glb',
    ])
    expect(result.claims.engine.filter((c) => c.status === 'TESTED').map((c) => c.target))
      .toEqual(['Godot 4.7.2'])
    expect(result.claims.engine.filter((c) => c.status === 'UNAVAILABLE')).toHaveLength(2)
    expect(new Set(result.claims.feature.map((c) => c.result)))
      .toEqual(new Set(['exact', 'baked', 'sidecar', 'omitted']))
    expect(checkStageMapping(repoReader(SUPPORT_MATRIX_REL), { readFile: repoReader }).ok).toBe(true)
  })

  it('parses GFM tables and ignores fenced code blocks', () => {
    const md = fixtureMarkdown({ extra: '```md\n| Fake | Status | Version pins | Host / adapter | Evidence | Known differences |\n| --- | --- | --- | --- | --- | --- |\n| Fake | TESTED | `x@9` | none | `evidence/missing.md` | nope |\n```\n' })
    const tables = parseMatrixTables(md)
    expect(tables).toHaveLength(4)
    expect(splitRow('| a | b |')).toEqual(['a', 'b'])
    expect(checkSupportMatrix(md, { readFile: fixtureReader }).ok).toBe(true)
  })

  it('rejects a fabricated TESTED Unity row lacking a host report', () => {
    const engine = [
      ENGINE_ROWS[0],
      '| Unity 2022.3.67f2 | TESTED | `2022.3.67f2`, `modler-unity-probe@1` | none | `evidence/6.6.md` | fake |',
      ENGINE_ROWS[2],
    ]
    const result = checkSupportMatrix(fixtureMarkdown({ engine }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('host report does not record TESTED'))).toBe(true)
  })

  it('rejects a TESTED row with no host evidence file at all', () => {
    const engine = [
      ENGINE_ROWS[0],
      '| Unity 2022.3.67f2 | TESTED | `2022.3.67f2` | none | `evidence/6.8.md` | fake |',
      ENGINE_ROWS[2],
    ]
    const result = checkSupportMatrix(fixtureMarkdown({ engine }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('lacks Godot host report evidence/6.5.md'))).toBe(true)
  })

  it('rejects an UNAVAILABLE row without a target probe report', () => {
    const engine = [ENGINE_ROWS[0], '| Unity | UNAVAILABLE | `2022.3.67f2` | none | `evidence/6.1.md` | none |', ENGINE_ROWS[2]]
    const result = checkSupportMatrix(fixtureMarkdown({ engine }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('lacks a target probe report'))).toBe(true)
  })

  it('rejects feature claims citing nonexistent evidence files', () => {
    const features = [...FEATURE_ROWS]
    features[0] = '| Named clips | `portable-glb` | exact | bundled | `evidence/9.9.md` | `cinematic-delivery-manifest@1` |'
    const result = checkSupportMatrix(fixtureMarkdown({ features }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('cites missing file evidence/9.9.md'))).toBe(true)
  })

  it('rejects unknown feature results outside the D1 vocabulary', () => {
    const features = [...FEATURE_ROWS]
    features[3] = '| Camera lens | `plain-import-glb` | approximate | none | `evidence/6.3.md` | `schema v1` |'
    const result = checkSupportMatrix(fixtureMarkdown({ features }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('invalid result "approximate"'))).toBe(true)
  })

  it('rejects an unverified version pin', () => {
    const features = [...FEATURE_ROWS]
    features[0] = '| Named clips | `portable-glb` | exact | bundled | `evidence/6.1.md` | `cinematic-delivery-manifest@99` |'
    const result = checkSupportMatrix(fixtureMarkdown({ features }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('version pin "cinematic-delivery-manifest@99" not found'))).toBe(true)
  })

  it('rejects missing required feature topics and missing D8 evidence', () => {
    const features = FEATURE_ROWS.filter((row) => !/Area lights/.test(row))
    const result = checkSupportMatrix(fixtureMarkdown({ features }), {
      readFile: (rel) => (rel.endsWith('6.8.md') ? null : fixtureReader(rel)),
    })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('missing required topic: area lights'))).toBe(true)
    expect(result.errors.some((e) => e.includes('missing consolidated D8 evidence report'))).toBe(true)
  })

  it('fails cleanly when the matrix document is absent', () => {
    const result = checkSupportMatrixAt('/private/var/folders/jg/8jm42wy11_v5r99zyc44s2s40000gn/T/opencode')
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes(SUPPORT_MATRIX_REL))).toBe(true)
  })

  it('detects a stale adapter stage file in the documented translation', () => {
    const stage = [...STAGE_ROWS]
    stage[0] = '| `cinematic-manifest.json` | `cinematic/stale-manifest.json` | project D1 |'
    const result = checkSupportMatrix(fixtureMarkdown({ stage }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('stage mapping has stale adapter stage file cinematic/stale-manifest.json'))).toBe(true)
    expect(result.errors.some((e) => e.includes('stage mapping missing adapter stage file cinematic/manifest.json'))).toBe(true)
  })

  it('detects a missing landed destination in the documented translation', () => {
    const stage = STAGE_ROWS.filter((row) => !/models\/model\.glb/.test(row))
    const result = checkSupportMatrix(fixtureMarkdown({ stage }), { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('stage mapping missing landed destination models/model.glb'))).toBe(true)
  })

  it('detects missing stage mapping table or no---fixture boundary statement', () => {
    const withoutMapping = fixtureMarkdown({ stage: [] }).replace(
      '| Landed destination | Adapter stage file | Translation |\n| --- | --- | --- |\n',
      '',
    )
    const missingTable = checkSupportMatrix(withoutMapping, { readFile: fixtureReader })
    expect(missingTable.ok).toBe(false)
    expect(missingTable.errors.some((e) => e.includes('missing landed-package → adapter stage mapping table'))).toBe(true)

    const md = fixtureMarkdown().replace('no `--fixture` option', 'a `--fixture` option')
    const result = checkSupportMatrix(md, { readFile: fixtureReader })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('must state explicitly that the adapter CLI has no --fixture option'))).toBe(true)
  })

  it('detects adapter load_sidecars drift and unexpected CLI --fixture flag', () => {
    const drifted = FIXTURE_FILES[ADAPTER_REL].replace('cinematic/manifest.json', 'cinematic/other.json')
    const result = checkSupportMatrix(fixtureMarkdown(), {
      readFile: (rel) => (rel === ADAPTER_REL ? drifted : fixtureReader(rel)),
    })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e) => e.includes('adapter load_sidecars expects'))).toBe(true)

    const withFlag = FIXTURE_FILES[ADAPTER_REL] + "\nelse if (argv[i] === '--fixture') opts.fixture = ...\n"
    const cliResult = checkStageMapping(fixtureMarkdown(), {
      readFile: (rel) => (rel === ADAPTER_REL ? withFlag : fixtureReader(rel)),
    })
    expect(cliResult.ok).toBe(false)
    expect(cliResult.errors.some((e) => e.includes('adapter CLI gained --fixture'))).toBe(true)
  })
})
