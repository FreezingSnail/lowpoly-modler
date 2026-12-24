#!/usr/bin/env node
/**
 * S0 standalone diagnostic entry (coordinator integrates launcher after R2).
 * Usage: node scripts/godot-roundtrip/skeletal-library-main.mjs [--godot <path>] [--out <report.json>] [--keep]
 * Builds payloads with installed Three GLTFExporter, validates bytes
 * (Khronos), imports in fresh Godot stage (base=Scene, libs=Animation
 * Library), probes tracks/rotation/CPU-deformed tip, prints JSON report.
 * Exit: 0 approved profile; 1 qualification failed (fallback=bundled); 2 usage/env; 3 godot import/probe failed.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSystemRunner, parseEngineVersion } from './runner.mjs'
import { discoverGodot } from './planner.mjs'
import {
  IMPORTER_PROFILE, buildPayloads, canonicalCompare, canonicalRig,
  chooseProfile, evaluatePayload, validateWithKhronos,
} from './skeletal-library.mjs'

export const LIBRARY_FILES = ['nodes-only.glb', 'skin-declared.glb', 'skin-stripped.glb', 'extra-hierarchy.glb', 'pivot-offset.glb']
export const PAYLOAD_ORDER = ['nodes-only', 'skin-declared', 'skin-stripped', 'extra-hierarchy', 'pivot-offset', 'bundled']

const PROJECT_GODOT = `; Engine configuration file.
config_version=5

[application]
config/name="godot-skeletal-s0"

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

export function parseGodotSkeletal(stdout) {
  const marker = 'GODOT_SKELETAL_JSON:'
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const i = line.indexOf(marker)
    if (i !== -1) found = line.slice(i + marker.length).trim()
  }
  if (!found) return null
  try { const p = JSON.parse(found); return p && typeof p === 'object' ? p : null } catch { return null }
}

/** Parse a .import sidecar: importer line + [params] key=value (values unquoted). */
export function parseImportSidecar(text) {
  const importer = (String(text ?? '').match(/^importer=(.*)$/mu) ?? [])[1]?.trim().replace(/^"|"$/gu, '') ?? null
  const params = {}
  let inParams = false
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const t = line.trim()
    if (t === '[params]') { inParams = true; continue }
    if (t.startsWith('[')) inParams = false
    if (inParams) { const eq = t.indexOf('='); if (eq > 0) params[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^"|"$/gu, '') }
  }
  return { importer, params }
}

/** Rewrite generated .import sidecar of a library file to animation_library importer. */
export function toAnimationLibrarySidecar(text) {
  if (!/^importer=.*$/mu.test(text)) throw new Error('sidecar has no importer= line')
  return text.replace(/^importer=.*$/mu, 'importer="animation_library"')
}

function clearImportedCache(stage, stem) {
  const dir = join(stage, '.godot', 'imported')
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir)) if (f.startsWith(stem)) rmSync(join(dir, f), { force: true })
}

export async function runSkeletal(options = {}, deps = {}) {
  const runCommand = deps.runCommand ?? createSystemRunner()
  const godotBin = deps.godotBin ?? options.godotBin ?? null
  if (!godotBin) return { exitCode: 2, error: 'godot binary not found (pass --godot or set GODOT_BIN)' }
  const validateFn = deps.validateBytes ?? ((b) => validateWithKhronos(b))
  const payloads = deps.payloads ?? (await buildPayloads())
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-skeletal-'))
  const keep = options.keep === true
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    writeFileSync(join(stage, 'skeletal-probe.gd'), readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'skeletal-probe.gd')))
    const fileOf = {}
    for (const [name, bytes] of payloads) {
      const file = name === 'base' ? 'base.glb' : `${name}.glb`
      fileOf[name] = file
      writeFileSync(join(stage, file), bytes)
    }
    const versionRes = runCommand(godotBin, ['--version'])
    const engineVersion = versionRes.status === 0 ? parseEngineVersion(versionRes.stdout) : null
    if (!engineVersion) return { exitCode: 3, error: `godot --version failed: ${versionRes.stderr || versionRes.stdout}` }

    let r = runCommand(godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) return { exitCode: 3, error: `godot import (1) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' | ')}`, stage: keep ? stage : undefined }

    // Switch library sidecars to Animation Library importer, clear their caches, reimport.
    const observedSidecars = {}
    for (const file of LIBRARY_FILES) {
      const side = join(stage, `${file}.import`)
      if (!existsSync(side)) return { exitCode: 3, error: `no .import sidecar generated for ${file}`, stage: keep ? stage : undefined }
      observedSidecars[file] = readFileSync(side, 'utf8')
      writeFileSync(side, toAnimationLibrarySidecar(observedSidecars[file]))
      clearImportedCache(stage, file.replace(/\.glb$/, ''))
      // also catch hashed names containing stem
      const dir = join(stage, '.godot', 'imported')
      if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.includes(file.replace('.glb', ''))) rmSync(join(dir, f), { force: true })
    }
    r = runCommand(godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (r.status !== 0) return { exitCode: 3, error: `godot import (2) failed exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' | ')}`, stage: keep ? stage : undefined }

    // Post-rewrite evidence: re-read FINAL sidecars after the animation_library reimport.
    const finalSidecarText = {}
    const finalSidecars = {}
    for (const file of LIBRARY_FILES) {
      const side = join(stage, `${file}.import`)
      finalSidecarText[file] = existsSync(side) ? readFileSync(side, 'utf8') : ''
      finalSidecars[file] = parseImportSidecar(finalSidecarText[file])
    }
    const projectGodotText = readFileSync(join(stage, 'project.godot'), 'utf8')
    const optimizerEnabled = /"optimizer\/enabled":\s*false/u.test(projectGodotText) ? false
      : /"optimizer\/enabled":\s*true/u.test(projectGodotText) ? true : null

    const probeArgs = ['--headless', '--path', stage, '--script', 'skeletal-probe.gd', '--', 'base.glb',
      ...LIBRARY_FILES, 'bundled.glb']
    const probe = runCommand(godotBin, probeArgs)
    const skeletal = probe.status === 0 ? parseGodotSkeletal(probe.stdout) : null
    if (!skeletal) return { exitCode: 3, error: `godot probe failed exit ${probe.status}: ${(probe.stderr || probe.stdout).trim().split('\n').slice(-3).join(' | ')}`, stage: keep ? stage : undefined }

    const godotByFile = new Map((skeletal.cases ?? []).map((c) => [c.library, c]))
    const baseRig = canonicalRig(payloads.get('base'))
    const results = {}
    const payloadReports = {}
    for (const name of PAYLOAD_ORDER) {
      const bytes = payloads.get(name)
      const rig = canonicalRig(bytes)
      const val = await validateFn(bytes)
      // bundled: its own rig is reference; canonical vs base still meaningful (same joints+skin)
      const canonical = canonicalCompare(baseRig, rig)
      const godot = godotByFile.get(fileOf[name]) ?? null
      const ev = { canonicalPass: canonical.pass, canonical, godot, validatorErrors: val.errors }
      const verdict = evaluatePayload(ev)
      results[name] = verdict
      payloadReports[name] = {
        file: fileOf[name], bytes: bytes.byteLength,
        validator: val, canonical: { pass: canonical.pass, issues: canonical.issues },
        rig: { hasSkin: rig.hasSkin, skin: rig.skin, skinJoints: rig.skin?.joints ?? null, joints: rig.nodes.filter((n) => ['arm', 'elbow', 'extra'].includes(n.name)).map((n) => ({ name: n.name, parent: n.parentName, translation: n.translation })), channels: rig.channels, meshes: rig.meshes },
        godot, pass: verdict.pass, failures: verdict.failures,
      }
    }
    // Gate on FINAL post-rewrite sidecars + probe-observed params + staged optimizer setting.
    const gateLibraries = {}
    for (const file of LIBRARY_FILES) {
      const probeParams = godotByFile.get(file)?.importerParams ?? {}
      gateLibraries[file] = {
        importer: finalSidecars[file]?.importer ?? null,
        params: { ...(finalSidecars[file]?.params ?? {}), ...Object.fromEntries(Object.entries(probeParams).map(([k, v]) => [k, String(v).replace(/^"|"$/gu, '')])) },
        finalSidecarParams: finalSidecars[file]?.params ?? {},
        probeParams,
      }
    }
    const observedGate = { engineVersion, optimizerEnabled, libraries: gateLibraries }
    const choice = chooseProfile(results, observedGate)
    const report = {
      ok: choice.approved, exitCode: choice.approved ? 0 : 1,
      bead: 'lowpoly-modler-g833.6', step: 'S0',
      engineVersion, importerProfile: IMPORTER_PROFILE,
      sidecars: {
        preRewriteImporterLines: Object.fromEntries(Object.entries(observedSidecars).map(([k, v]) => [k, (v.match(/^importer=.*$/m) ?? [])[0] ?? null])),
        postRewrite: Object.fromEntries(LIBRARY_FILES.map((f) => [f, { importer: finalSidecars[f]?.importer ?? null, importerLine: (finalSidecarText[f].match(/^importer=.*$/m) ?? [])[0] ?? null, params: finalSidecars[f]?.params ?? {} }])),
      },
      observedSidecarImporterLines: Object.fromEntries(LIBRARY_FILES.map((f) => [f, (finalSidecarText[f].match(/^importer=.*$/m) ?? [])[0] ?? null])),
      optimizerEnabled,
      importerGate: choice.gate,
      baseRig: { skinJoints: baseRig.skin?.joints ?? null, hasSkin: baseRig.hasSkin, skin: baseRig.skin },
      payloads: payloadReports, profile: choice,
    }
    if (options.out) writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + '\n')
    return { exitCode: report.exitCode, report, stage: keep ? stage : undefined }
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true })
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const opts = { keep: false, out: null, godotBin: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keep') opts.keep = true
    else if (argv[i] === '--out') opts.out = argv[++i] ?? null
    else if (argv[i] === '--godot') opts.godotBin = argv[++i] ?? null
    else if (argv[i] === '--help' || argv[i] === '-h') { console.log('usage: node scripts/godot-roundtrip/skeletal-library-main.mjs [--godot <path>] [--out <report.json>] [--keep]'); process.exit(0) }
    else { console.error(`error: unknown argument "${argv[i]}"`); process.exit(2) }
  }
  const godotBin = discoverGodot({ flag: opts.godotBin, envBin: process.env.GODOT_BIN ?? null, platform: process.platform, pathExists: existsSync, commandExists: () => spawnSync('which', ['godot'], { encoding: 'utf8' }).status === 0 })
  const res = await runSkeletal({ ...opts, godotBin })
  if (res.report) console.log(JSON.stringify(res.report, null, 2))
  else console.error(`error: ${res.error}`)
  if (res.stage) console.error(`kept stage: ${res.stage}`)
  process.exit(res.exitCode)
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null
if (entry && entry === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`error: ${e?.stack ?? e}`); process.exit(3) })
}
