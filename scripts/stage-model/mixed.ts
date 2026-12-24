/**
 * V2 mixed-family CLI: same `buildMixedFamilyPackage` planner as the
 * editor panel. Config JSON:
 * {
 *   familyId, exporterVersion?,
 *   sources: { "<sourceId>": "<path.lowpoly>" },
 *   models: [{id, profile:'rigid'|'skeletal', sourceId, mode?}],
 *   libraries: [{id, profile, sourceId, clipIds?}],
 *   modules: [{id, kind:'rigid'|'weighted'|'skeletal', sourceId, rootGroupId?, slotId?, anchorBinding?}],
 *   lod: [{id, sourceId, qualified, reason?}],       // qualified only
 *   consolidateRigid?: boolean,                        // O1 opt-in
 *   clips?: [...],                                     // derived when absent
 *   godot?: "<bin>", requireVerified?: boolean, gpuHost?: "supported"|"unsupported"|"unknown"
 * }
 * Output: models/, animations/, modules/, lod/, source/, manifest.json,
 * validation.json, report.json, receipt.json — atomically staged.
 * Usage: stage-model --mixed <config.json> --out <dir> [--godot <bin>] [--require-verified]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir, hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANIMATION_FPS } from '../../src/editor/animationTypes'
import type { ProjectDocument } from '../../src/editor/document'
import { exportProjectGlb, exportProjectGlbWithConsolidationReport } from '../../src/export/exportGlb'
import { buildMixedFamilyPackage, verifyMixedFamilyFiles, type FamilyClipMeta, type MixedFamilyConfig, type MixedModuleSpec, type PlannedArtifact } from '../../src/export/familyDelivery'
import { evaluateSharedRigClipEligibilities } from '../../src/export/sharedRigExport'
import { classifyClipDisplacement } from '../../src/scripting/gameDeliveryCheck'
import { decodeProjectArchive } from '../../src/storage/projectArchive'
import { projectModule } from './family.ts'
import { classifyDestination, countGlbModel, sha256Hex } from './pipeline.ts'
// @ts-expect-error plain-JS planner has no declarations
import { EXIT_CODES, FAMILY_EXIT_CODES, isSafeRelativePath } from './planner.mjs'
// @ts-expect-error plain-JS runner has no declarations
import { createSystemRunner, parseEngineVersion } from '../godot-roundtrip/runner.mjs'
// @ts-expect-error plain-JS planner has no declarations
import { discoverGodot } from '../godot-roundtrip/planner.mjs'

export const MIXED_USAGE = [
  'usage: stage-model --mixed <config.json> --out <dir> [--godot <bin>] [--require-verified]',
  '',
  'Publish a verified mixed family (rigid + skeletal models, shared',
  'libraries, rigid/weighted modules, optional O1 consolidation and',
  'qualified-only O2 LOD) through the shared familyDelivery planner.',
  'Old model-only (receipt v1) and --family rigid (receipt v2) modes unchanged.',
].join('\n')

export interface MixedConfigFile extends MixedFamilyConfig {
  sources: Record<string, string>
  godot?: string
  requireVerified?: boolean
  gpuHost?: 'supported' | 'unsupported' | 'unknown'
}

/** Honest importer probe: non-null string is NOT availability. Path bins must exist+be executable; bare names must run --version. */
export function probeGodotImporter(bin: string | null): 'available' | 'missing' | 'unknown' {
  if (!bin) return 'missing'
  if (bin.includes('/')) {
    if (!existsSync(bin)) return 'missing'
    try { accessSync(bin, fsConstants.X_OK) } catch { return 'missing' }
    const v = spawnSync(bin, ['--version'], { encoding: 'utf8' })
    return v.status === 0 && parseEngineVersion(String(v.stdout ?? v.stderr ?? '')) ? 'available' : 'missing'
  }
  const v = spawnSync(bin, ['--version'], { encoding: 'utf8' })
  if (v.error || v.status !== 0) return 'missing'
  return parseEngineVersion(String(v.stdout ?? v.stderr ?? '')) ? 'available' : 'missing'
}

/** Re-verify a published package from disk: full sha256/byteLength/counts/final-byte GLB checks. */
export function verifyPublishedMixedPackage(outDir: string): { ok: boolean; failures: string[] } {
  const root = resolve(outDir)
  let receipt: any
  try { receipt = JSON.parse(readFileSync(join(root, 'receipt.json'), 'utf8')) } catch { return { ok: false, failures: ['receipt.json missing or undecodable'] } }
  const files = new Map<string, Uint8Array>()
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(join(d, e.name), p)
      else if (e.isFile()) files.set(p, new Uint8Array(readFileSync(join(d, e.name))))
    }
  }
  walk(root, '')
  return verifyMixedFamilyFiles(files, receipt, (b) => sha256Hex(b))
}

export function parseMixedArgs(args: string[]): { ok: true; options: { config: string; out: string; godot: string | null; requireVerified: boolean; help: boolean; verify: string } } | { ok: false; error: string } {
  const options = { config: '', out: '', godot: null as string | null, requireVerified: false, help: false, verify: '' }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const val = (flag: string) => { const v = args[i + 1]; if (!v || v.startsWith('--')) return null; i++; return v }
    if (a === '--help' || a === '-h') options.help = true
    else if (a === '--mixed') { const v = val(a); if (!v) return { ok: false, error: '--mixed requires a config path' }; options.config = v }
    else if (a === '--out') { const v = val(a); if (!v) return { ok: false, error: '--out requires a directory' }; options.out = v }
    else if (a === '--godot') { const v = val(a); if (!v) return { ok: false, error: '--godot requires a binary path' }; options.godot = v }
    else if (a === '--require-verified') options.requireVerified = true
    else if (a === '--verify') { const v = val(a); if (!v) return { ok: false, error: '--verify requires a package directory' }; options.verify = v }
    else if (a.startsWith('--mixed=')) options.config = a.slice(8)
    else if (a.startsWith('--')) return { ok: false, error: `unknown option: ${a}` }
    else return { ok: false, error: `unexpected argument: ${a}` }
  }
  if (options.help) return { ok: true, options }
  if (options.verify) return { ok: true, options }
  if (!options.config) return { ok: false, error: 'missing --mixed <config.json>' }
  if (!options.out) return { ok: false, error: 'missing --out <dir>' }
  return { ok: true, options }
}

function deriveClips(docs: ProjectDocument[]): FamilyClipMeta[] {
  const seen = new Set<string>(); const out: FamilyClipMeta[] = []
  for (const doc of docs) {
    let elig: ReturnType<typeof evaluateSharedRigClipEligibilities> = []
    try { elig = evaluateSharedRigClipEligibilities(doc) } catch { elig = [] }
    for (const clip of doc.clips ?? []) {
      if (seen.has(clip.id)) continue; seen.add(clip.id)
      const el = elig.find((e) => e.clipId === clip.id)
      out.push({
        clipId: clip.id, name: clip.name, runtimeName: el?.runtimeName ?? clip.name,
        fps: ANIMATION_FPS, endFrame: clip.endFrame, durationSeconds: clip.endFrame / ANIMATION_FPS,
        seconds: clip.endFrame / ANIMATION_FPS, loop: clip.loop,
        displacement: classifyClipDisplacement(clip),
        markers: (clip.markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, seconds: m.frame / ANIMATION_FPS })),
        eligible: el ? el.eligible : true, ineligibilityReason: el && !el.eligible ? el.reason : null,
      })
    }
  }
  return out.sort((a, b) => a.clipId.localeCompare(b.clipId))
}

const GODOT_PROJECT = `; Engine configuration file.
config_version=5

[application]
config/name="stage-model-mixed-family"

[importer_defaults]
scene={
"animation/fps": 120.0,
"animation/trimming": false,
"_subresources": {
"nodes": {
"PATH:AnimationPlayer": { "optimizer/enabled": false },
"AnimationPlayer": { "optimizer/enabled": false }
}
}
}
`

function fyLibrarySidecar(fileName: string): string {
  const dest = `res://.godot/imported/${fileName}.res`
  return `[remap]\n\nimporter="animation_library"\nimporter_version=1\ntype="AnimationLibrary"\npath="${dest}"\n\n[deps]\n\nsource_file="res://${fileName}"\ndest_files=["${dest}"]\n\n[params]\n\nnodes/root_type=""\nnodes/root_name=""\nmesh_library/use_node_names_as_mesh_names=false\nanimation/import=true\nanimation/fps=120.0\nanimation/trimming=false\nanimation/import_rest_as_RESET=false\nmaterials/extract=0\ngltf/naming_version=2\ngltf/embedded_image_handling=1\n`
}

async function runGodotMixedVerify(ctx: { files: Map<string, Uint8Array>; config: MixedFamilyConfig; godotBin: string | null; exportReplacement?: (m: MixedModuleSpec) => Promise<Uint8Array | null> }): Promise<{ status: 'pass' | 'fail' | 'unavailable'; engineVersion?: string | null; failures?: string[] }> {
  const run = createSystemRunner()
  if (ctx.godotBin && probeGodotImporter(ctx.godotBin) !== 'available') return { status: 'unavailable', failures: [`godot importer unavailable: ${ctx.godotBin} (missing, non-executable, or --version failed)`] }
  const bin = ctx.godotBin ?? discoverGodot({ flag: null, envBin: process.env.GODOT_BIN ?? null, platform: process.platform, pathExists: (p: string) => existsSync(p), commandExists: (c: string) => spawnSync('which', [c], { encoding: 'utf8' }).status === 0 })
  if (!bin) return { status: 'unavailable', failures: ['godot engine unavailable (probe: missing importer/engine)'] }
  const ver = run(bin, ['--version'])
  const engineVersion = ver.status === 0 ? parseEngineVersion(ver.stdout) : null
  if (!engineVersion) return { status: 'unavailable', failures: ['godot engine unavailable'] }
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-mixed-godot-'))
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    writeFileSync(join(stage, 'project.godot'), GODOT_PROJECT)
    writeFileSync(join(stage, 'mixed-probe.gd'), readFileSync(join(here, '..', 'godot-roundtrip', 'mixed-probe.gd')))
    const spec: any = { libraries: [], models: [], modules: [], clips: (ctx.config.clips ?? []).map((c) => c.runtimeName ?? c.name) }
    for (const a of ctx.config.models ?? []) { const f = `model-${a.id}.glb`; writeFileSync(join(stage, f), ctx.files.get(`models/${a.id}.glb`)!); spec.models.push(f) }
    for (const l of ctx.config.libraries) { const f = `library-${l.id}.glb`; writeFileSync(join(stage, f), ctx.files.get(`animations/${l.id}.glb`)!); writeFileSync(join(stage, `${f}.import`), fyLibrarySidecar(f)); spec.libraries.push({ file: f, profile: l.profile }) }
    for (const m of ctx.config.modules ?? []) {
      const f = `module-${m.id}.glb`; writeFileSync(join(stage, f), ctx.files.get(`modules/${m.id}.glb`)!)
      const entry: any = { file: f, anchor: m.anchorBinding ?? '' }
      // Real second candidate for hot-swap replacement (variant export, probe-only).
      const repl = m.replacement ? await ctx.exportReplacement?.(m).catch(() => null) : null
      if (repl) { const f2 = `module-${m.id}-replacement.glb`; writeFileSync(join(stage, f2), repl); entry.file2 = f2 }
      spec.modules.push(entry)
    }
    writeFileSync(join(stage, 'mixed-spec.json'), JSON.stringify(spec))
    const imp = run(bin, ['--headless', '--editor', '--import', '--path', stage])
    if (imp.status !== 0) return { status: 'fail', engineVersion, failures: [`godot import failed (exit ${imp.status})`] }
    const probe = run(bin, ['--headless', '--path', stage, '--script', 'mixed-probe.gd'])
    const line = String(probe.stdout ?? '').split(/\r?\n/).find((l) => l.includes('GODOT_MIXED_JSON:'))
    if (!line) return { status: 'fail', engineVersion, failures: [`godot mixed probe produced no report (exit ${probe.status})`] }
    const report = JSON.parse(line.slice(line.indexOf('GODOT_MIXED_JSON:') + 'GODOT_MIXED_JSON:'.length))
    return report.ok ? { status: 'pass', engineVersion } : { status: 'fail', engineVersion, failures: report.failures ?? ['godot mixed probe failed'] }
  } catch (e) {
    return { status: 'fail', engineVersion, failures: [`godot mixed verify error: ${e instanceof Error ? e.message : String(e)}`] }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export async function runMixedFamily(options: { configPath: string; out: string; godot: string | null; requireVerified: boolean }): Promise<{ exitCode: number; error?: string; status?: string }> {
  const configPath = resolve(options.configPath)
  let cfg: MixedConfigFile
  try { cfg = JSON.parse(readFileSync(configPath, 'utf8')) } catch { return { exitCode: EXIT_CODES.MALFORMED, error: `config.json unreadable or malformed: ${basename(configPath)}` } }
  const cfgDir = dirname(configPath)
  const resolveSource = (p: string) => resolve(cfgDir, p)
  const docs = new Map<string, ProjectDocument>(); const sourceBytesMap = new Map<string, Uint8Array>()
  for (const [id, path] of Object.entries(cfg.sources ?? {})) {
    if (!isSafeRelativePath(path) && !path.startsWith('/')) return { exitCode: 2, error: `unsafe source path for ${id}: ${path}` }
    try {
      const bytes = new Uint8Array(readFileSync(resolveSource(path)))
      sourceBytesMap.set(id, bytes); docs.set(id, decodeProjectArchive(bytes))
    } catch { return { exitCode: EXIT_CODES.IO, error: `source "${id}" unreadable or not a native archive: ${path}` } }
  }
  const outDir = resolve(options.out)
  if (classifyDestination(outDir) === 'nonempty') return { exitCode: EXIT_CODES.DESTINATION, error: `output destination already exists and is not empty: ${options.out}` }
  if (!cfg.clips) cfg.clips = deriveClips(cfg.libraries.map((l) => docs.get(l.sourceId)!).filter(Boolean))
  if (!cfg.exporterVersion) { try { cfg.exporterVersion = (JSON.parse(readFileSync(join(cfgDir, '..', 'package.json'), 'utf8')) as any).version ?? 'unknown' } catch { cfg.exporterVersion = 'unknown' } }
  const godotBin = options.godot ?? cfg.godot ?? null
  const requireVerified = options.requireVerified || cfg.requireVerified === true

  const exportArtifact = async (a: PlannedArtifact): Promise<Uint8Array> => {
    const doc = docs.get(a.sourceId)
    if (!doc) throw new Error(`${a.destination}: known source "${a.sourceId}" missing`)
    try {
      if (a.role === 'animation-library') {
        const spec = cfg.libraries.find((l) => l.id === a.id)
        return new Uint8Array(await exportProjectGlb(doc, { profile: a.profile ?? 'rigid', mode: 'animation-library', clipIds: spec?.clipIds ?? doc.clips.map((c) => c.id) }))
      }
      if (a.role === 'module') {
        const spec = cfg.modules?.find((m) => m.id === a.id)
        if (a.kind === 'rigid') { const proj = projectModule(doc, spec?.rootGroupId ?? null, a.id); return new Uint8Array(await exportProjectGlb(proj.document, { profile: 'rigid', mode: 'model-only' })) }
        return new Uint8Array(await exportProjectGlb(doc, { profile: 'skeletal', mode: 'model-only' }))
      }
      if (a.profile === 'skeletal') return new Uint8Array(await exportProjectGlb(doc, { profile: 'skeletal', mode: a.kind === 'model-with-animations' ? 'model-with-animations' : 'model-only' }))
      if (a.consolidateRigid) { const r = await exportProjectGlbWithConsolidationReport(doc, { profile: 'rigid', mode: 'model-only', consolidateRigidGeometry: true }); return new Uint8Array(r.buffer) }
      return new Uint8Array(await exportProjectGlb(doc, { profile: 'rigid', mode: 'model-only' }))
    } catch (e) { throw new Error(`${a.destination}: export failed (${e instanceof Error ? e.message : String(e)})`) }
  }

  const exportReplacement = async (m: MixedModuleSpec): Promise<Uint8Array | null> => {
    if (!m.replacement) return null
    const doc = docs.get(m.replacement.sourceId)
    if (!doc) return null
    if ((m.replacement.kind ?? m.kind) === 'rigid') {
      const proj = projectModule(doc, m.replacement.rootGroupId ?? null, `${m.id}-replacement`)
      return new Uint8Array(await exportProjectGlb(proj.document, { profile: 'rigid', mode: 'model-only' }))
    }
    return new Uint8Array(await exportProjectGlb(doc, { profile: 'skeletal', mode: 'model-only' }))
  }
  let importerProbe: 'available' | 'missing' | 'unknown' | null = null
  const probeImporter = () => {
    if (importerProbe !== null) return importerProbe
    const bin = godotBin ?? discoverGodot({ flag: null, envBin: process.env.GODOT_BIN ?? null, platform: process.platform, pathExists: (p: string) => existsSync(p), commandExists: (c: string) => spawnSync('which', [c], { encoding: 'utf8' }).status === 0 })
    importerProbe = bin ? probeGodotImporter(bin) : 'missing'
    return importerProbe
  }

  // Pre-export bytes for engine verifier via a first pass exporter cache.
  const cache = new Map<string, Uint8Array>()
  const parent = dirname(outDir); mkdirSync(parent, { recursive: true })
  const stagingDir = mkdtempSync(join(parent, '.stage-mixed-'))
  try {
    const result = await buildMixedFamilyPackage(cfg, {
      exportArtifact: async (a) => { const b = await exportArtifact(a); cache.set(a.destination, b); return b },
      sourceBytes: (id) => { const b = sourceBytesMap.get(id); if (!b) throw new Error(`source missing: ${id}`); return b },
      hashBytes: (b) => sha256Hex(b),
      knownSourceIds: new Set(Object.keys(cfg.sources ?? {})),
      probeImporter,
      probeGpu: () => cfg.gpuHost ?? 'unknown',
      verifyEngine: async () => runGodotMixedVerify({ files: cache, config: cfg, godotBin, exportReplacement }),
      host: hostname(),
      writeFile: (dest, bytes) => { const p = join(stagingDir, ...dest.split('/')); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, bytes) },
      rollback: () => rmSync(stagingDir, { recursive: true, force: true }),
    })
    if (result.status === 'fail' || result.status === 'write-failed') { rmSync(stagingDir, { recursive: true, force: true }); const failMsgs = ((result.validation as any).checks ?? []).filter((c: any) => c.status === 'fail').map((c: any) => c.message); return { exitCode: result.status === 'write-failed' ? EXIT_CODES.IO : FAMILY_EXIT_CODES.VALIDATION_FAIL, error: result.failedArtifacts.length ? `failed artifact(s): ${result.failedArtifacts.join(', ')}${failMsgs.length ? ` — ${failMsgs.join('; ')}` : ''}` : (failMsgs[0] ?? result.error ?? 'mixed family validation failed'), status: result.status } }
    if (requireVerified && !result.verified) { rmSync(stagingDir, { recursive: true, force: true }); return { exitCode: FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL, error: `not verified (status ${result.status}); nothing published (--require-verified)`, status: result.status } }
    if (classifyDestination(outDir) === 'nonempty') { rmSync(stagingDir, { recursive: true, force: true }); return { exitCode: EXIT_CODES.DESTINATION, error: `output destination already exists and is not empty: ${options.out}` } }
    if (existsSync(outDir)) rmdirSync(outDir)
    renameSync(stagingDir, outDir)
    console.log(`staged mixed family (${result.status}): ${options.out}`)
    return { exitCode: EXIT_CODES.OK, status: result.status }
  } catch (e) {
    rmSync(stagingDir, { recursive: true, force: true })
    return { exitCode: EXIT_CODES.IO, error: `could not write staged mixed family to: ${options.out}` }
  }
}

export async function mainMixed(args: string[]): Promise<number> {
  const parsed = parseMixedArgs(args)
  if (!parsed.ok) { console.error(`error: ${parsed.error}\n\n${MIXED_USAGE}`); return EXIT_CODES.USAGE }
  if (parsed.options.help) { console.log(MIXED_USAGE); return EXIT_CODES.OK }
  if (parsed.options.verify) {
    const v = verifyPublishedMixedPackage(parsed.options.verify)
    if (!v.ok) { console.error(`error: package verification failed: ${v.failures.join('; ')}`); return FAMILY_EXIT_CODES.VALIDATION_FAIL }
    console.log(`package verified (full hash/final-byte recompute): ${parsed.options.verify}`)
    return EXIT_CODES.OK
  }
  const { installDomStubs } = await import('../godot-roundtrip/pipeline.ts')
  installDomStubs()
  const outcome = await runMixedFamily({ configPath: parsed.options.config, out: parsed.options.out, godot: parsed.options.godot, requireVerified: parsed.options.requireVerified })
  if (outcome.error) console.error(`error: ${outcome.error}`)
  return outcome.exitCode
}

const entry = process.argv[1]
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  void mainMixed(process.argv.slice(2)).then((c) => { process.exitCode = c })
}
