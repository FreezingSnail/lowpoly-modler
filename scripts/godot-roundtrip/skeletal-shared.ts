/**
 * S6: shared skeletal-library Godot round-trip pipeline.
 *
 * Builds the production exports through `exportProjectGlb`: two
 * differently shaped model-only GLBs (bound arm + sleeve: different
 * part ids, vertex counts and weights, same skin-v1 rig) and one
 * mesh-free skin-declared skeletal animation library, plus renamed /
 * stripped library mutations. Stages them in a fresh temp Godot
 * project (models as Scene, libraries rewritten to the S0-proven
 * `animation_library` importer profile: fps 120, trimming off,
 * optimizer off), runs `skeletal-shared-probe.gd`, and evaluates
 * actual bone names/rests/binds, track resolution and deformed points.
 * A missing Godot binary is an explicit unavailable result (exit 2),
 * never a pass.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPart, type ProjectDocument } from '../../src/editor/document'
import { armDocument, boundArmDocument } from '../../src/editor/partSkin.fixture'
import { applySkinBindPlan, planSkinBind } from '../../src/editor/partSkin'
import {
  compareSkeletalModelAndLibrary,
  describeGlbProfile,
  evaluateSkeletalImporterEvidence,
  exportProjectGlb,
  planSkeletalExport,
  skeletalLibraryExpectation,
  validateSkeletalLibraryBytes,
} from '../../src/export/exportGlb'
import { createAnimatedClips } from '../../src/export/projectAnimationExport'
import { installDomStubs } from './pipeline'
// @ts-expect-error plain-JS modules have no declarations
import { createSystemRunner, parseEngineVersion } from './runner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { discoverGodot } from './planner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { evaluateSkeletalSharedImporterGate, evaluateSkeletalSharedReport, parseGodotSkeletalShared, SHARED_CASES } from './skeletal-shared.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { parseGlb, rebuildGlb, stripSkinDeclaration } from './skeletal-library.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { parseImportSidecar, toAnimationLibrarySidecar } from './skeletal-library-main.mjs'

export interface SkeletalSharedDeps {
  godotBin: string | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runCommand: (bin: string, args: string[], options?: any) => { status: number | null; stdout: string; stderr: string }
}

export interface SkeletalSharedOutcome {
  exitCode: number
  report?: Record<string, unknown>
  error?: string
  stage?: string
}

export const SHARED_LIBRARY_FILES = ['library.glb', 'library-renamed.glb', 'library-stripped.glb'] as const

/** Sleeve variant: different part id/counts/weights, same skin-v1 rig. */
export function createSleeveDocument(): ProjectDocument {
  const doc = armDocument()
  const sleeve = createPart({
    id: 'part-sleeve',
    name: 'Sleeve',
    parentGroupId: null,
    mesh: {
      vertices: [
        { id: 's-base', position: { x: 1, y: 0, z: 0 } },
        { id: 's-mid-l', position: { x: -0.2, y: 1, z: 0 } },
        { id: 's-mid-r', position: { x: 0.2, y: 1, z: 0 } },
        { id: 's-tip', position: { x: 0, y: 2, z: 0 } },
        { id: 's-side', position: { x: 0.3, y: 1.5, z: 0 } },
      ],
      faces: [
        { id: 's-f1', vertexIds: ['s-base', 's-mid-l', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
        { id: 's-f2', vertexIds: ['s-mid-l', 's-mid-r', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
        { id: 's-f3', vertexIds: ['s-mid-r', 's-side', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
  const swapped: ProjectDocument = { ...doc, parts: [sleeve], skins: [] }
  const plan = planSkinBind(swapped, 'part-sleeve', [
    { vertexId: 's-base', influences: [{ bindingName: 'shoulder', weight: 1 }] },
    { vertexId: 's-mid-l', influences: [{ bindingName: 'elbow', weight: 1 }] },
    { vertexId: 's-mid-r', influences: [{ bindingName: 'shoulder', weight: 0.5 }, { bindingName: 'elbow', weight: 0.5 }] },
    { vertexId: 's-tip', influences: [{ bindingName: 'shoulder', weight: 0.25 }, { bindingName: 'elbow', weight: 0.75 }] },
    { vertexId: 's-side', influences: [{ bindingName: 'elbow', weight: 1 }] },
  ])
  return applySkinBindPlan(swapped, plan)
}

const PROJECT_GODOT = `; Engine configuration file.
config_version=5

[application]
config/name="godot-skeletal-shared-s6"

[importer_defaults]
scene={
"animation/fps": 120.0,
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

function renamedLibrary(bytes: Uint8Array): Uint8Array {
  const { json, bin } = parseGlb(bytes)
  const node = (json.nodes ?? []).find((n: { name?: string }) => n.name === 'elbow')
  if (!node) throw new Error('library has no elbow node to rename')
  node.name = 'elbow_renamed'
  return rebuildGlb(json, bin)
}

function clearImportedCache(stage: string, stem: string): void {
  const dir = join(stage, '.godot', 'imported')
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir)) if (f.includes(stem)) rmSync(join(dir, f), { force: true })
}

export async function runSkeletalShared(
  options: { keep?: boolean; out?: string | null } = {},
  deps: SkeletalSharedDeps,
): Promise<SkeletalSharedOutcome> {
  if (!deps.godotBin) {
    return { exitCode: 2, error: 'godot binary not found (pass --godot, set GODOT_BIN, or install Godot)' }
  }
  installDomStubs()
  const arm = boundArmDocument()
  const sleeve = createSleeveDocument()
  const armModel = new Uint8Array(await exportProjectGlb(arm, { profile: 'skeletal', mode: 'model-only' }))
  const sleeveModel = new Uint8Array(await exportProjectGlb(sleeve, { profile: 'skeletal', mode: 'model-only' }))
  const library = new Uint8Array(await exportProjectGlb(arm, {
    profile: 'skeletal',
    mode: 'animation-library',
    clipIds: ['bend'],
  }))
  const libraryRenamed = renamedLibrary(library)
  const libraryStripped = stripSkinDeclaration(library)

  // Expected canonical binds/rests/tracks from the production plan, so a
  // wrong bind, wrong track path or wrong timing in the final bytes fails.
  const plan = planSkeletalExport(arm)
  const expected = skeletalLibraryExpectation(
    plan,
    ['Bend'],
    createAnimatedClips(arm, { clipIds: new Set(['bend']) }),
  )
  const byteChecks = {
    library: validateSkeletalLibraryBytes(library, expected),
    armPair: compareSkeletalModelAndLibrary(armModel, library, { model: 'arm.glb', library: 'library.glb' }),
    sleevePair: compareSkeletalModelAndLibrary(sleeveModel, library, { model: 'sleeve.glb', library: 'library.glb' }),
    renamedPair: compareSkeletalModelAndLibrary(armModel, libraryRenamed, { model: 'arm.glb', library: 'library-renamed.glb' }),
  }
  const byteFailures: string[] = []
  if (!byteChecks.library.ok) byteFailures.push(...byteChecks.library.issues)
  if (!byteChecks.armPair.ok) byteFailures.push(...byteChecks.armPair.issues)
  if (!byteChecks.sleevePair.ok) byteFailures.push(...byteChecks.sleevePair.issues)
  if (byteChecks.renamedPair.ok) byteFailures.push('renamed library unexpectedly passed pair comparison against arm.glb (binding "elbow" must be reported)')

  const here = dirname(fileURLToPath(import.meta.url))
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-skeletal-shared-'))
  const keep = options.keep === true
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    writeFileSync(join(stage, 'skeletal-shared-probe.gd'), readFileSync(join(here, 'skeletal-shared-probe.gd')))
    writeFileSync(join(stage, 'arm.glb'), armModel)
    writeFileSync(join(stage, 'sleeve.glb'), sleeveModel)
    writeFileSync(join(stage, 'library.glb'), library)
    writeFileSync(join(stage, 'library-renamed.glb'), libraryRenamed)
    writeFileSync(join(stage, 'library-stripped.glb'), libraryStripped)
    writeFileSync(
      join(stage, 'cases.json'),
      JSON.stringify(SHARED_CASES.map((c: { label: string; model: string; library: string; expectMismatch: boolean; points: unknown }) => ({
        label: c.label,
        model: c.model,
        library: c.library,
        points: c.points,
      }))),
    )

    const versionRes = deps.runCommand(deps.godotBin, ['--version'])
    const engineVersion = versionRes.status === 0 ? parseEngineVersion(versionRes.stdout) : null
    if (!engineVersion) {
      return { exitCode: 3, error: `godot --version failed: ${versionRes.stderr || versionRes.stdout}`, stage: keep ? stage : undefined }
    }
    let r = deps.runCommand(deps.godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) {
      return {
        exitCode: 3,
        error: `godot import (1) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    for (const file of SHARED_LIBRARY_FILES) {
      const side = join(stage, `${file}.import`)
      if (!existsSync(side)) {
        return { exitCode: 3, error: `no .import sidecar generated for ${file}`, stage: keep ? stage : undefined }
      }
      writeFileSync(side, toAnimationLibrarySidecar(readFileSync(side, 'utf8')))
      clearImportedCache(stage, file.replace(/\.glb$/, ''))
    }
    r = deps.runCommand(deps.godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) {
      return {
        exitCode: 3,
        error: `godot import (2) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    const finalSidecars: Record<string, unknown> = {}
    const observedLibraries: Record<string, unknown> = {}
    for (const file of SHARED_LIBRARY_FILES) {
      const text = readFileSync(join(stage, `${file}.import`), 'utf8')
      const parsed = parseImportSidecar(text)
      finalSidecars[file] = parsed
      observedLibraries[file] = { importer: parsed.importer, params: parsed.params }
    }
    // Full importer gate on the FINAL post-rewrite sidecars (all fields,
    // missing = fail) plus the staged optimizer setting — not only
    // engine+importer+fps.
    const projectGodotText = readFileSync(join(stage, 'project.godot'), 'utf8')
    const optimizerEnabled = /"optimizer\/enabled":\s*false/u.test(projectGodotText) ? false
      : /"optimizer\/enabled":\s*true/u.test(projectGodotText) ? true : null
    const importerGate = evaluateSkeletalSharedImporterGate({
      engineVersion,
      optimizerEnabled,
      libraries: observedLibraries,
    })
    const gateFailures: string[] = [...importerGate.failures]
    // Same evidence through the exporter-side gate (primary library).
    const primary = (observedLibraries['library.glb'] ?? {}) as { importer?: string | null; params?: Record<string, string> }
    const evidenceIssues = evaluateSkeletalImporterEvidence({
      engineVersion,
      importer: primary.importer ?? null,
      fps: primary.params?.['animation/fps'] ?? null,
      animationImport: primary.params?.['animation/import'] ?? null,
      trimming: primary.params?.['animation/trimming'] ?? null,
      removeImmutableTracks: primary.params?.['animation/remove_immutable_tracks'] ?? null,
      importRestAsReset: primary.params?.['animation/import_rest_as_RESET'] ?? null,
      optimizerEnabled,
    })
    for (const issue of evidenceIssues) {
      if (!gateFailures.some((f) => f.includes(issue.replace(/^unsupported importer/u, '').trim().slice(0, 24)))) {
        gateFailures.push(`library.glb: ${issue}`)
      }
    }

    const probe = deps.runCommand(deps.godotBin, ['--headless', '--path', stage, '--script', 'skeletal-shared-probe.gd'])
    const godot = probe.status === 0 ? parseGodotSkeletalShared(probe.stdout) : null
    if (!godot) {
      return {
        exitCode: 3,
        error: `godot skeletal-shared probe failed exit ${probe.status}: ${(probe.stderr || probe.stdout).trim().split('\n').slice(-3).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    const evaluation = evaluateSkeletalSharedReport(godot)
    const failures = [...byteFailures, ...gateFailures, ...evaluation.failures]
    const report = {
      ok: failures.length === 0,
      bead: 'lowpoly-modler-g833.12',
      step: 'S6',
      engineVersion,
      artifacts: {
        arm: describeGlbProfile(armModel),
        sleeve: describeGlbProfile(sleeveModel),
        library: describeGlbProfile(library),
        libraryRenamed: describeGlbProfile(libraryRenamed),
        libraryStripped: describeGlbProfile(libraryStripped),
      },
      byteChecks: {
        library: { ok: byteChecks.library.ok, issues: byteChecks.library.issues },
        armPair: byteChecks.armPair,
        sleevePair: byteChecks.sleevePair,
        renamedPair: byteChecks.renamedPair,
      },
      finalSidecars,
      importerGate,
      evaluation: { pass: evaluation.pass, failures: evaluation.failures, checks: evaluation.checks },
      failures,
      godot,
    }
    if (options.out) writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + '\n')
    return { exitCode: failures.length === 0 ? 0 : 1, report, stage: keep ? stage : undefined }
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
      console.log('usage: node scripts/godot-roundtrip/skeletal-shared-main.mjs [--godot <path>] [--out <report.json>] [--keep]')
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
  const outcome = await runSkeletalShared(opts, { godotBin, runCommand: createSystemRunner() })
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
