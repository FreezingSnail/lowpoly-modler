/**
 * M2: equip modules on the same Godot actor (lowpoly-modler-g833.17).
 *
 * Builds production exports (`exportProjectGlb`, skeletal profile):
 * the bound arm model doubles as actor + arm gear, the sleeve model is
 * the second gear, plus one mesh-free skin-declared library. Gear
 * mutations are byte-level GLB rewrites of the production sleeve/arm
 * exports: absent bone (renamed joint node), bad inverse bind
 * (offset IBM), reversed local bind order (skin joints + IBM blocks
 * reversed, JOINTS_0 remapped). Stages a fresh Godot project, imports
 * (library rewritten to the S0-proven animation_library profile),
 * runs equip-probe.gd (adapter: equip-adapter.gd) and evaluates the
 * report with equip.mjs. Missing Godot = exit 2, never a pass.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { boundArmDocument } from '../../src/editor/partSkin.fixture'
import {
  compareSkeletalModelAndLibrary,
  describeGlbProfile,
  exportProjectGlb,
  validateSkeletalLibraryBytes,
  planSkeletalExport,
  skeletalLibraryExpectation,
  familyJointRestMatrices,
} from '../../src/export/exportGlb'
import { createAnimatedClips } from '../../src/export/projectAnimationExport'
import { installDomStubs } from './pipeline'
import { createSleeveDocument } from './skeletal-shared.ts'
import { evaluateEquipReport, GEAR_POINTS } from './equip.mjs'
import { parseGlb, rebuildGlb } from './skeletal-library.mjs'
import { evaluateSkeletalSharedImporterGate } from './skeletal-shared.mjs'
import { parseImportSidecar, toAnimationLibrarySidecar } from './skeletal-library-main.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { createSystemRunner, parseEngineVersion } from './runner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { discoverGodot } from './planner.mjs'

export interface EquipDeps {
  godotBin: string | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runCommand: (bin: string, args: string[], options?: any) => { status: number | null; stdout: string; stderr: string }
}
export interface EquipOutcome {
  exitCode: number
  report?: Record<string, unknown>
  error?: string
  stage?: string
}

const PROJECT_GODOT = `; Engine configuration file.
config_version=5

[application]
config/name="godot-equip-m2"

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

// --- GLB mutation helpers (in-place on a bin copy; same sizes) ---

function accessorSpan(json: Record<string, unknown>, bin: Uint8Array, idx: number): { start: number; count: number; componentType: number } {
  const acc = (json.accessors as Array<Record<string, number>>)[idx]
  const bv = (json.bufferViews as Array<Record<string, number>>)[acc.bufferView]
  if (!acc || !bv) throw new Error(`accessor ${idx} missing`)
  void bin
  return { start: (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0), count: acc.count, componentType: acc.componentType }
}

function floatView(bin: Uint8Array): DataView {
  return new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
}

/** Rename the elbow joint node: the module then references an absent bone. */
export function absentBoneVariant(bytes: Uint8Array): Uint8Array {
  const { json, bin } = parseGlb(bytes)
  const node = ((json.nodes ?? []) as Array<{ name?: string }>).find((n) => n.name === 'elbow')
  if (!node) throw new Error('absent-bone variant: no elbow node')
  node.name = 'elbow_absent'
  return rebuildGlb(json, bin)
}

/** Offset the elbow inverse-bind translation: rest space no longer matches. */
export function badBindVariant(bytes: Uint8Array): Uint8Array {
  const { json, bin } = parseGlb(bytes)
  const out = new Uint8Array(bin)
  const skin = ((json.skins ?? []) as Array<Record<string, unknown>>)[0]
  if (!skin) throw new Error('bad-bind variant: no skin')
  const { start } = accessorSpan(json, out, skin.inverseBindMatrices as number)
  const v = floatView(out)
  const yOff = start + (16 + 13) * 4 // second MAT4, translation-y element
  v.setFloat32(yOff, v.getFloat32(yOff, true) + 0.5, true)
  return rebuildGlb(json, out)
}

/**
 * Reverse the module's local skin order: skin.joints reversed, IBM
 * blocks swapped in place, and every JOINTS_0 index remapped
 * (v -> count-1-v) so mesh data stays consistent with the new order.
 */
export function reversedBindVariant(bytes: Uint8Array): Uint8Array {
  const { json, bin } = parseGlb(bytes)
  const out = new Uint8Array(bin)
  const skins = (json.skins ?? []) as Array<Record<string, unknown>>
  const skin = skins[0]
  if (!skin) throw new Error('reversed variant: no skin')
  const joints = [...(skin.joints as number[])].reverse()
  skin.joints = joints
  const { start, count } = accessorSpan(json, out, skin.inverseBindMatrices as number)
  const v = floatView(out)
  const blocks: number[][] = []
  for (let i = 0; i < count; i++) {
    blocks.push(Array.from({ length: 16 }, (_, c) => v.getFloat32(start + (i * 16 + c) * 4, true)))
  }
  blocks.reverse().forEach((block, i) => {
    block.forEach((f, c) => v.setFloat32(start + (i * 16 + c) * 4, f, true))
  })
  const meshes = (json.meshes ?? []) as Array<{ primitives?: Array<{ attributes?: Record<string, number> }> }>
  for (const mesh of meshes) {
    for (const prim of mesh.primitives ?? []) {
      const jIdx = prim.attributes?.JOINTS_0
      if (jIdx === undefined) continue
      const span = accessorSpan(json, out, jIdx)
      const compSize = span.componentType === 5123 ? 2 : span.componentType === 5121 ? 1 : 0
      if (!compSize) throw new Error(`reversed variant: JOINTS_0 componentType ${span.componentType} unsupported`)
      const total = span.count * 4
      for (let k = 0; k < total; k++) {
        const off = span.start + k * compSize
        const cur = compSize === 2 ? v.getUint16(off, true) : v.getUint8(off)
        const next = count - 1 - cur
        if (compSize === 2) v.setUint16(off, next, true)
        else v.setUint8(off, next)
      }
    }
  }
  return rebuildGlb(json, out)
}

/** 32-bit FNV-1a hex — must agree with equip-adapter.gd `_fnv1a`. */
export function fnv1aHex(s: string): string {
  let h = 2166136261
  for (const b of new TextEncoder().encode(s)) {
    h = (h ^ b) >>> 0
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * Family contract from the production plan (definition.family when the
 * shared rig declares one, else exported namespace/profile/revision 1)
 * plus a rigid slot mount anchored to the root joint. Joints carry
 * canonical parentage and family global-rest origins
 * (familyJointRestMatrices); layoutDigest is FNV-1a over
 * profile|namespace|revision|name^parent^origin joined in joint order —
 * the same canonical string equip-adapter.gd recomputes from a live
 * Skeleton3D.
 */
export function buildEquipContract(plan: ReturnType<typeof planSkeletalExport>): Record<string, unknown> {
  const def = plan.definition as unknown as {
    exportNamespace: string
    profile?: string
    family?: { namespace?: string; revision?: number; profile?: string; layoutDigest?: string }
    slots?: Array<Record<string, unknown>>
  }
  const familyMeta = def.family ?? {}
  const namespace = familyMeta.namespace ?? def.exportNamespace
  const profile = familyMeta.profile ?? def.profile ?? 'skin-v1'
  const revision = familyMeta.revision ?? 1
  const worlds = familyJointRestMatrices([...plan.joints])
  const joints = plan.joints.map((j, i) => {
    const e = worlds[i]!.elements
    return {
      name: j.bindingName,
      parent: j.parentBinding ?? '',
      origin: [round3(e[12]!), round3(e[13]!), round3(e[14]!)],
    }
  })
  const canonical = `${profile}|${namespace}|${revision}|${joints.map((j) => `${j.name}^${j.parent}^${j.origin.map(fmt3).join(',')}`).join(';')}`
  const declaredSlot = (def.slots ?? []).find((s) => Array.isArray(s.kinds) && (s.kinds as string[]).includes('skin'))
  const slotId = typeof declaredSlot?.id === 'string' ? declaredSlot.id : 'GearSlot'
  return {
    slot: slotId,
    parentPath: '.',
    allowedCandidates: ['sleeve', 'arm'],
    anchor: {
      path: slotId,
      kind: 'Node3D',
      parentPath: '.',
      anchorBinding: typeof declaredSlot?.anchorBinding === 'string' ? declaredSlot.anchorBinding : (plan.joints[0]?.bindingName ?? 'shoulder'),
      kinds: ['skin'],
      required: true,
    },
    family: {
      namespace,
      profile,
      revision,
      layoutDigest: familyMeta.layoutDigest ?? fnv1aHex(canonical),
      canonical,
      jointOrder: joints.map((j) => j.name),
      joints,
    },
  }
}

function round3(v: number): number { return Math.round(v * 1000) / 1000 }
function fmt3(v: number): string { return v.toFixed(3) }

function clearImportedCache(stage: string, stem: string): void {
  const dir = join(stage, '.godot', 'imported')
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir)) if (f.includes(stem)) rmSync(join(dir, f), { force: true })
}

export async function runEquip(
  options: { keep?: boolean; out?: string | null } = {},
  deps: EquipDeps,
): Promise<EquipOutcome> {
  if (!deps.godotBin) {
    return { exitCode: 2, error: 'godot binary not found (pass --godot, set GODOT_BIN, or install Godot)' }
  }
  installDomStubs()
  const arm = boundArmDocument()
  const sleeve = createSleeveDocument()
  const armModel = new Uint8Array(await exportProjectGlb(arm, { profile: 'skeletal', mode: 'model-only' }))
  const sleeveModel = new Uint8Array(await exportProjectGlb(sleeve, { profile: 'skeletal', mode: 'model-only' }))
  const library = new Uint8Array(await exportProjectGlb(arm, { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] }))
  const gearAbsent = absentBoneVariant(sleeveModel)
  const gearBadBind = badBindVariant(sleeveModel)
  const gearReversed = reversedBindVariant(sleeveModel)

  const plan = planSkeletalExport(arm)
  const expected = skeletalLibraryExpectation(plan, ['Bend'], createAnimatedClips(arm, { clipIds: new Set(['bend']) }))
  const byteChecks = {
    library: validateSkeletalLibraryBytes(library, expected),
    sleevePair: compareSkeletalModelAndLibrary(sleeveModel, library, { model: 'gear-sleeve.glb', library: 'library.glb' }),
    armPair: compareSkeletalModelAndLibrary(armModel, library, { model: 'arm.glb', library: 'library.glb' }),
  }
  const byteFailures: string[] = []
  if (!byteChecks.library.ok) byteFailures.push(...byteChecks.library.issues)
  if (!byteChecks.sleevePair.ok) byteFailures.push(...byteChecks.sleevePair.issues)
  if (!byteChecks.armPair.ok) byteFailures.push(...byteChecks.armPair.issues)
  // Mutations must actually break pair compatibility where expected.
  if (compareSkeletalModelAndLibrary(gearAbsent, library, { model: 'gear-absent.glb', library: 'library.glb' }).ok) {
    byteFailures.push('gear-absent.glb unexpectedly pair-compatible (renamed elbow must be reported)')
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-equip-'))
  const keep = options.keep === true
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    writeFileSync(join(stage, 'equip-probe.gd'), readFileSync(join(here, 'equip-probe.gd')))
    writeFileSync(join(stage, 'equip-adapter.gd'), readFileSync(join(here, 'equip-adapter.gd')))
    writeFileSync(join(stage, 'arm.glb'), armModel)
    writeFileSync(join(stage, 'gear-arm.glb'), armModel)
    writeFileSync(join(stage, 'gear-sleeve.glb'), sleeveModel)
    writeFileSync(join(stage, 'gear-absent.glb'), gearAbsent)
    writeFileSync(join(stage, 'gear-badbind.glb'), gearBadBind)
    writeFileSync(join(stage, 'gear-sleeve-reversed.glb'), gearReversed)
    writeFileSync(join(stage, 'library.glb'), library)
    const contract = buildEquipContract(plan)
    writeFileSync(join(stage, 'contract.json'), JSON.stringify(contract, null, 2) + '\n')

    const versionRes = deps.runCommand(deps.godotBin, ['--version'])
    const engineVersion = versionRes.status === 0 ? parseEngineVersion(versionRes.stdout) : null
    if (!engineVersion) {
      return { exitCode: 3, error: `godot --version failed: ${versionRes.stderr || versionRes.stdout}`, stage: keep ? stage : undefined }
    }
    let r = deps.runCommand(deps.godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) {
      return { exitCode: 3, error: `godot import (1) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`, stage: keep ? stage : undefined }
    }
    const side = join(stage, 'library.glb.import')
    if (!existsSync(side)) return { exitCode: 3, error: 'no .import sidecar generated for library.glb', stage: keep ? stage : undefined }
    writeFileSync(side, toAnimationLibrarySidecar(readFileSync(side, 'utf8')))
    clearImportedCache(stage, 'library')
    r = deps.runCommand(deps.godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) {
      return { exitCode: 3, error: `godot import (2) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`, stage: keep ? stage : undefined }
    }
    const parsed = parseImportSidecar(readFileSync(side, 'utf8'))
    const projectGodotText = readFileSync(join(stage, 'project.godot'), 'utf8')
    const optimizerEnabled = /"optimizer\/enabled":\s*false/u.test(projectGodotText) ? false
      : /"optimizer\/enabled":\s*true/u.test(projectGodotText) ? true : null
    const importerGate = evaluateSkeletalSharedImporterGate({
      engineVersion,
      optimizerEnabled,
      libraries: { 'library.glb': { importer: parsed.importer, params: parsed.params } },
    })

    const probe = deps.runCommand(deps.godotBin, ['--headless', '--path', stage, '--script', 'equip-probe.gd'])
    const { parseGodotEquip } = await import('./equip.mjs')
    const godot = probe.status === 0 ? parseGodotEquip(probe.stdout) : null
    if (!godot) {
      return {
        exitCode: 3,
        error: `godot equip probe failed exit ${probe.status}: ${(probe.stderr || probe.stdout).trim().split('\n').slice(-4).join(' | ')}`,
        stage: keep ? stage : undefined,
      }
    }
    const evaluation = evaluateEquipReport(godot)
    const failures = [...byteFailures, ...importerGate.failures, ...evaluation.failures]
    const report = {
      ok: failures.length === 0,
      bead: 'lowpoly-modler-g833.17',
      step: 'M2',
      engineVersion,
      gearExpected: GEAR_POINTS,
      artifacts: {
        arm: describeGlbProfile(armModel),
        sleeve: describeGlbProfile(sleeveModel),
        library: describeGlbProfile(library),
        gearAbsent: describeGlbProfile(gearAbsent),
        gearBadBind: describeGlbProfile(gearBadBind),
        gearReversed: describeGlbProfile(gearReversed),
      },
      contract,
      byteChecks: {
        library: { ok: byteChecks.library.ok, issues: byteChecks.library.issues },
        sleevePair: byteChecks.sleevePair,
        armPair: byteChecks.armPair,
      },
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
      console.log('usage: node scripts/godot-roundtrip/equip-main.mjs [--godot <path>] [--out <report.json>] [--keep]')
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
  const outcome = await runEquip(opts, { godotBin, runCommand: createSystemRunner() })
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
