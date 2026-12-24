/**
 * S5: bundled skeletal-model Godot round-trip pipeline.
 *
 * Builds the two-joint arm document (S3 bound fixture + rigid cuff under
 * the elbow joint), exports it through the production skeletal GLB path
 * (`profile: 'skeletal'`), stages it in a fresh temp Godot project,
 * imports headlessly, runs `skeletal-model-probe.gd`, and compares the
 * CPU-deformed tip/side/cuff against analytic S2 expectations.
 *
 * The Godot process runner is injectable for unit tests; a missing
 * binary is an explicit unavailable result (exit 2), never a pass.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createIdentityTransform, createPart, type ProjectDocument } from '../../src/editor/document'
import { boundArmDocument } from '../../src/editor/partSkin.fixture'
import { exportProjectGlb, summarizeSkeletalExport } from '../../src/export/exportGlb'
import { installDomStubs } from './pipeline'
// @ts-expect-error plain-JS modules have no declarations
import { createSystemRunner, parseEngineVersion } from './runner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { discoverGodot } from './planner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { evaluateSkeletalModelReport, parseGodotSkeletalModel } from './skeletal-model.mjs'

export interface SkeletalModelDeps {
  godotBin: string | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runCommand: (bin: string, args: string[], options?: any) => { status: number | null; stdout: string; stderr: string }
  exportGlb?: (doc: ProjectDocument) => Promise<ArrayBuffer>
}

export interface SkeletalModelOutcome {
  exitCode: number
  report?: Record<string, unknown>
  error?: string
  stage?: string
}

/** Bound two-joint arm + rigid cuff under the elbow joint contents. */
export function createSkeletalArmDocument(): ProjectDocument {
  const doc = boundArmDocument()
  const cuff = createPart({
    id: 'part-cuff',
    name: 'Cuff',
    parentGroupId: 'g-elbow',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.25, z: 0 } },
    mesh: {
      vertices: [
        { id: 'c-a', position: { x: 0.1, y: 0, z: 0 } },
        { id: 'c-b', position: { x: -0.1, y: 0, z: 0 } },
        { id: 'c-c', position: { x: 0, y: 0.1, z: 0 } },
      ],
      faces: [
        { id: 'c-front', vertexIds: ['c-a', 'c-b', 'c-c'], baseColor: [40, 40, 200, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
  return { ...doc, parts: [...doc.parts, cuff] }
}

const PROJECT_GODOT = `; Engine configuration file.
config_version=5

[application]
config/name="godot-skeletal-model-s5"

[importer_defaults]
scene={
"animation/fps": 120.0,
"animation/remove_immutable_tracks": false,
"_subresources": {
"nodes": {
"PATH:AnimationPlayer": {
"optimizer/enabled": false
},
"AnimationPlayer": {
"optimizer/enabled": false
}
}
}
}
`

export async function runSkeletalModel(
  options: { keep?: boolean; out?: string | null } = {},
  deps: SkeletalModelDeps,
): Promise<SkeletalModelOutcome> {
  if (!deps.godotBin) {
    return { exitCode: 2, error: 'godot binary not found (pass --godot, set GODOT_BIN, or install Godot)' }
  }
  installDomStubs()
  const exportGlb = deps.exportGlb ?? ((doc: ProjectDocument) => exportProjectGlb(doc, { profile: 'skeletal' }))
  const document = createSkeletalArmDocument()
  const counts = summarizeSkeletalExport(document)
  const bytes = new Uint8Array(await exportGlb(document))
  const here = dirname(fileURLToPath(import.meta.url))
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-skeletal-model-'))
  const keep = options.keep === true
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    writeFileSync(join(stage, 'skeletal-model-probe.gd'), readFileSync(join(here, 'skeletal-model-probe.gd')))
    writeFileSync(join(stage, 'bundled.glb'), bytes)

    const versionRes = deps.runCommand(deps.godotBin, ['--version'])
    const engineVersion = versionRes.status === 0 ? parseEngineVersion(versionRes.stdout) : null
    if (!engineVersion) {
      return { exitCode: 3, error: `godot --version failed: ${versionRes.stderr || versionRes.stdout}`, stage: keep ? stage : undefined }
    }
    let r = deps.runCommand(deps.godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) {
      return {
        exitCode: 3,
        error: `godot skeletal import failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    const probe = deps.runCommand(deps.godotBin, [
      '--headless', '--path', stage, '--script', 'skeletal-model-probe.gd', '--', 'bundled.glb',
    ])
    const godot = probe.status === 0 ? parseGodotSkeletalModel(probe.stdout) : null
    if (!godot) {
      return {
        exitCode: 3,
        error: `godot skeletal-model probe failed exit ${probe.status}: ${(probe.stderr || probe.stdout).trim().split('\n').slice(-3).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    const evaluation = evaluateSkeletalModelReport(godot)
    const report = {
      ok: evaluation.pass,
      bead: 'lowpoly-modler-g833.11',
      step: 'S5',
      engineVersion,
      counts,
      glbBytes: bytes.byteLength,
      evaluation: { pass: evaluation.pass, failures: evaluation.failures, checks: evaluation.checks },
      godot,
    }
    if (options.out) writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + '\n')
    return { exitCode: evaluation.pass ? 0 : 1, report, stage: keep ? stage : undefined }
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const opts: { keep: boolean; out: string | null; godot: string | null } = { keep: false, out: null, godot: null }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--keep') opts.keep = true
    else if (argv[i] === '--out') opts.out = argv[++i] ?? null
    else if (argv[i] === '--godot') opts.godot = argv[++i] ?? null
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/godot-roundtrip/skeletal-model-main.mjs [--godot <path>] [--out <report.json>] [--keep]')
      return
    } else {
      console.error(`error: unknown argument "${argv[i]}"`)
      process.exitCode = 2
      return
    }
  }
  const godotBin = discoverGodot({
    flag: opts.godot,
    envBin: process.env.GODOT_BIN ?? null,
    platform: process.platform,
    pathExists: existsSync,
    commandExists: () => spawnSync('which', ['godot'], { encoding: 'utf8' }).status === 0,
  })
  installDomStubs()
  const outcome = await runSkeletalModel(opts, { godotBin, runCommand: createSystemRunner() })
  if (outcome.report) console.log(JSON.stringify(outcome.report, null, 2))
  else console.error(`error: ${outcome.error}`)
  if (outcome.stage) console.error(`kept stage: ${outcome.stage}`)
  process.exitCode = outcome.exitCode
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null
if (entry && entry === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    process.exitCode = 3
  })
}
