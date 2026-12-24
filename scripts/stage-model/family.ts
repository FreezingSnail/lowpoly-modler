/**
 * R7 family staging: opt-in `--family` mode beside receipt-v1 model-only.
 * Builds native sources + per-variant model-only GLBs + one shared
 * animation-library GLB + standalone module projections, validates the
 * FINAL staged bytes (R3 rig compare, decoded-GLB library bindings, R6
 * delivery planner, R2 Godot pair when available), then publishes
 * atomically (fresh staging dir -> rename). Validation/engine-pair
 * failure publishes nothing.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANIMATION_FPS } from '../../src/editor/animationTypes'
import type { ProjectDocument } from '../../src/editor/document'
import {
  canonicalizeRigFamily,
  compareRigFamilies,
  layoutDigestOf,
  requiredSlotsDigestOf,
  rigFamilySourceFromDocument,
  serializeCanonicalRigFamily,
  type CanonicalRigFamily,
} from '../../src/editor/sharedRigCompare'
import { slotOccupancyOf } from '../../src/editor/componentReplacement'
import { exportProjectGlb } from '../../src/export/exportGlb'
import { evaluateSharedRigClipEligibilities } from '../../src/export/sharedRigExport'
import { classifyClipDisplacement, planGameDeliveryCheck } from '../../src/scripting/gameDeliveryCheck'
import { decodeProjectArchive } from '../../src/storage/projectArchive'
import { installDomStubs, pairExpectedSpec } from '../godot-roundtrip/pipeline.ts'
// @ts-expect-error plain-JS compare has no declarations
import { evaluatePairReport } from '../godot-roundtrip/compare.mjs'
import { createSystemRunner, parseEngineVersion, parseGodotPairReport } from '../godot-roundtrip/runner.mjs'
import { discoverGodot } from '../godot-roundtrip/planner.mjs'
import { classifyDestination, countGlbModel, sha256Hex, type ModelCounts } from './pipeline.ts'
// @ts-expect-error plain-JS planner has no declarations
import {
  EXIT_CODES,
  FAMILY_EXIT_CODES,
  familyUsageText,
  isSafeRelativePath,
  parseFamilyArgs,
} from './planner.mjs'

export interface EnginePairResult {
  status: 'pass' | 'fail' | 'unavailable'
  engineVersion: string | null
  failures: string[]
  pairings?: { model: string; library: string; status: string; failures: string[] }[]
}

export interface FamilyDeps {
  exportModel?: (doc: ProjectDocument) => Promise<Uint8Array>
  exportLibrary?: (doc: ProjectDocument, clipIds: string[]) => Promise<Uint8Array>
  runEnginePair?: (ctx: {
    stagingDir: string
    libraryPath: string
    modelPaths: string[]
    clips: { runtimeName: string; durationSeconds: number }[]
    godotBin: string | null
    spec?: Record<string, any>
    runCommand?: EngineCommandRunner
  }) => Promise<EnginePairResult>
  /** Test hook: called before each staged write; throw to simulate partial write. */
  writeHook?: (relativePath: string) => void
}

export interface FamilyOutcome {
  exitCode: number
  error?: string
  failedPairing?: string
}

interface GlbJson {
  nodes?: { name?: string }[]
  meshes?: unknown[]
  animations?: {
    name?: string
    channels?: { target?: { node?: number; path?: string } }[]
    samplers?: unknown[]
  }[]
  skins?: unknown[]
  accessors?: { count?: number }[]
}

export function parseGlbJson(bytes: Uint8Array): GlbJson {
  if (bytes.byteLength < 20) throw new Error('GLB too short.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'glTF') {
    throw new Error('GLB magic is not "glTF".')
  }
  const jsonLength = view.getUint32(12, true)
  if (String.fromCharCode(bytes[16], bytes[17], bytes[18], bytes[19]) !== 'JSON') {
    throw new Error('GLB JSON chunk missing.')
  }
  if (20 + jsonLength > bytes.byteLength) throw new Error('GLB JSON chunk truncated.')
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as GlbJson
}

export function countLibraryGlb(bytes: Uint8Array) {
  const json = parseGlbJson(bytes)
  let channels = 0
  for (const a of json.animations ?? []) channels += (a.channels ?? []).length
  return {
    animations: (json.animations ?? []).length,
    channels,
    nodes: (json.nodes ?? []).length,
    meshes: (json.meshes ?? []).length,
    skins: (json.skins ?? []).length,
  }
}

/** Animation channel target node names in a decoded library GLB. */
export function libraryTargetNodeNames(bytes: Uint8Array): string[] {
  const json = parseGlbJson(bytes)
  const names = new Set<string>()
  for (const anim of json.animations ?? []) {
    for (const ch of anim.channels ?? []) {
      const idx = ch.target?.node
      const name = idx === undefined ? undefined : json.nodes?.[idx]?.name
      if (name !== undefined) names.add(name)
    }
  }
  return [...names].sort()
}

export function modelNodeNames(bytes: Uint8Array): string[] {
  const json = parseGlbJson(bytes)
  return (json.nodes ?? []).map((n) => n.name ?? '').filter((n) => n.length > 0).sort()
}

/**
 * Standalone module projection: subtree rooted at `rootGroupId`
 * (whole document when null), ids remapped under the module id,
 * root re-parented to scene root keeping its authored local transform
 * (= mount transform), clips/shared rig stripped, materials/textures
 * carried self-contained.
 */
export function projectModule(
  doc: ProjectDocument,
  rootGroupId: string | null,
  moduleId: string,
): { document: ProjectDocument; mount: { position: unknown; rotation: unknown; scale: unknown; pivot: unknown }; sourceRootId: string } {
  const remap = (id: string) => `${moduleId}-${id}`
  let project = doc
  let rootId = rootGroupId
  if (rootId === null) {
    const partParents = new Set(doc.parts.map((p) => p.parentGroupId).filter(Boolean) as string[])
    rootId =
      doc.groups.find((g) => g.parentGroupId === null && partParents.has(g.id))?.id ??
      doc.groups.find((g) => g.parentGroupId === null)?.id ??
      null
    if (rootId === null) throw new Error('module document has no root group to project')
  }
  const root = doc.groups.find((g) => g.id === rootId)
  if (root === undefined) throw new Error(`module root group not found: ${rootGroupId}`)
  const owned = new Set<string>([rootId])
  let grew = true
  while (grew) {
    grew = false
    for (const g of doc.groups) {
      if (g.parentGroupId !== null && owned.has(g.parentGroupId) && !owned.has(g.id)) {
        owned.add(g.id)
        grew = true
      }
    }
  }
  const groups = doc.groups
    .filter((g) => owned.has(g.id))
    .map((g) => ({
      ...g,
      id: remap(g.id),
      parentGroupId: g.parentGroupId !== null && owned.has(g.parentGroupId) ? remap(g.parentGroupId) : null,
    }))
  const parts = doc.parts
    .filter((p) => p.parentGroupId !== null && owned.has(p.parentGroupId))
    .map((p) => ({ ...p, id: remap(p.id), parentGroupId: remap(p.parentGroupId as string) }))
  if (parts.length === 0) throw new Error('module projection contains no parts')
  project = {
    ...structuredClone(doc),
    id: `${doc.id}:${moduleId}`,
    groups: groups as ProjectDocument['groups'],
    parts: parts as ProjectDocument['parts'],
    clips: [],
    sharedRig: undefined,
    cameras: undefined,
  }
  return {
    document: project,
    mount: {
      position: { ...root.position },
      rotation: { ...root.rotation },
      scale: { ...root.scale },
      pivot: { ...root.pivot },
    },
    sourceRootId: rootId,
  }
}

function readExporterVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.trim().length > 0 ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

const enc = (s: string) => new TextEncoder().encode(s)
const jsonBytes = (v: unknown) => enc(`${JSON.stringify(v, null, 2)}\n`)

interface StagedFile {
  path: string
  role: string
  id: string
  bytes: Uint8Array
  counts?: ModelCounts | ReturnType<typeof countLibraryGlb>
}

const GODOT_PROJECT = `; Engine configuration file.
config_version=5

[application]

config/name="stage-model-family-pair"

[importer_defaults]
scene={
"animation/fps": 120.0,
"animation/trimming": false,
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

function libraryImportSidecar(): string {
  return `[remap]

importer="animation_library"
importer_version=1
type="AnimationLibrary"
path="res://.godot/imported/animations.glb-pair.res"

[deps]

source_file="res://animations.glb"
dest_files=["res://.godot/imported/animations.glb-pair.res"]

[params]

nodes/root_type=""
nodes/root_name=""
nodes/root_script=null
mesh_library/use_node_names_as_mesh_names=false
array_mesh/deduplicate_surfaces=true
nodes/apply_root_scale=true
nodes/root_scale=1.0
nodes/import_as_skeleton_bones=false
nodes/use_name_suffixes=true
nodes/use_node_type_suffixes=true
meshes/ensure_tangents=true
meshes/generate_lods=true
meshes/create_shadow_meshes=true
meshes/light_baking=1
meshes/lightmap_texel_size=0.2
meshes/force_disable_compression=false
skins/use_named_skins=true
animation/import=true
animation/fps=120.0
animation/trimming=false
animation/remove_immutable_tracks=true
animation/import_rest_as_RESET=false
import_script/path=""
materials/extract=0
materials/extract_format=0
materials/extract_path=""
_subresources={
"nodes": {
"AnimationPlayer": {
"optimizer/enabled": false
},
"PATH:AnimationPlayer": {
"optimizer/enabled": false
}
}
}
gltf/naming_version=2
gltf/embedded_image_handling=1
gltf/texture_map_mode=1
`
}

export type EngineCommandRunner = (
  bin: string,
  args: string[],
) => { status: number | null; stdout: string; stderr: string }

export interface StagedPairEvaluation {
  failures: string[]
  pairings: { model: string; library: string; status: string; failures: string[] }[]
}

/**
 * R2 parity for the final staged pair: delegate to
 * `evaluatePairReport` (compare.mjs) against the car expected spec
 * (`pairExpectedSpec`, tolerances from godotWorkflowFixture: duration
 * 1ms, rests + sampled transforms per clip/track/time). A library with
 * same clip names/durations/targets but altered keys, a dropped
 * track/channel, a shifted rest, or a >1ms duration drift fails here.
 * Clips that do not match the expected spec never fall back to a weak
 * presence-only check: they fail explicitly (engine-absent callers
 * still take the honest `unavailable` path before this runs).
 * `models` maps each staged model path to the file name used in the
 * Godot stage dir (pair.gd reports that name).
 */
export function evaluateStagedPairReport(args: {
  clips: { runtimeName: string; durationSeconds: number }[]
  observed: any
  libraryPath?: string
  models: { stagedPath: string; file: string }[]
  spec?: Record<string, any>
}): StagedPairEvaluation {
  const spec = (args.spec ?? pairExpectedSpec()) as Record<string, any>
  const tolSeconds = Number(spec.tolerances?.seconds ?? 0.001)
  const failures: string[] = []
  const specClips = [...(spec.clips as string[])].sort()
  const ctxClips = args.clips.map((c) => c.runtimeName).sort()
  const clipsMatch =
    JSON.stringify(ctxClips) === JSON.stringify(specClips) &&
    args.clips.every(
      (c) => Number.isFinite(c.durationSeconds) && Math.abs(c.durationSeconds - Number(spec.duration)) <= tolSeconds,
    )
  if (!clipsMatch) {
    const msg = `family engine pair: clips ${JSON.stringify(args.clips)} do not match R2 expected pair spec clips ${JSON.stringify(specClips)} at duration ${spec.duration}s ±${tolSeconds}; refusing presence-only check`
    return {
      failures: [msg],
      pairings: args.models.map((m) => ({
        model: m.stagedPath,
        library: args.libraryPath ?? 'animations/library.glb',
        status: 'fail',
        failures: [msg],
      })),
    }
  }
  const structured = evaluatePairReport(spec, args.observed) as {
    kind: string
    model: string | null
    clip?: string
    time?: number
    path: string
    field?: string
    message: string
  }[]
  const byFile = new Map<string, string[]>()
  for (const f of structured) {
    if (f.model === null) {
      failures.push(f.message)
    } else {
      const own = byFile.get(f.model) ?? []
      own.push(f.message)
      byFile.set(f.model, own)
    }
  }
  const pairings: StagedPairEvaluation['pairings'] = []
  for (const m of args.models) {
    const own = [...(byFile.get(m.file) ?? [])]
    if (!(args.observed?.models ?? []).some((x: any) => x?.file === m.file)) {
      own.push(`model ${m.stagedPath} missing from Godot pair report`)
    }
    pairings.push({
      model: m.stagedPath,
      library: args.libraryPath ?? 'animations/library.glb',
      status: own.length === 0 ? 'pass' : 'fail',
      failures: own,
    })
    failures.push(...own)
  }
  for (const file of byFile.keys()) {
    if (!args.models.some((m) => m.file === file)) failures.push(`unexpected model in Godot pair report: ${file}`)
  }
  return { failures, pairings }
}

/** Default R2 pair check on final staged files (pair.gd + evaluatePairReport parity). */
export async function defaultRunEnginePair(ctx: {
  stagingDir: string
  libraryPath: string
  modelPaths: string[]
  clips: { runtimeName: string; durationSeconds: number }[]
  godotBin: string | null
  spec?: Record<string, any>
  runCommand?: EngineCommandRunner
}): Promise<EnginePairResult> {
  const runCommand = ctx.runCommand ?? createSystemRunner()
  const godotBin =
    ctx.godotBin ??
    discoverGodot({
      flag: null,
      envBin: process.env.GODOT_BIN ?? null,
      platform: process.platform,
      pathExists: (p: string) => existsSync(p),
      commandExists: (c: string) => spawnSync('which', [c], { encoding: 'utf8' }).status === 0,
    })
  if (godotBin === null) {
    return { status: 'unavailable', engineVersion: null, failures: ['godot engine unavailable'] }
  }
  const version = runCommand(godotBin, ['--version'])
  const engineVersion = version.status === 0 ? parseEngineVersion(version.stdout) : null
  if (engineVersion === null) {
    return { status: 'unavailable', engineVersion: null, failures: ['godot engine unavailable'] }
  }
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-stage-family-godot-'))
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    writeFileSync(join(stage, 'project.godot'), GODOT_PROJECT)
    writeFileSync(join(stage, 'pair.gd'), readFileSync(join(here, '..', 'godot-roundtrip', 'pair.gd')))
    writeFileSync(join(stage, 'animations.glb.import'), libraryImportSidecar())
    writeFileSync(join(stage, 'animations.glb'), readFileSync(join(ctx.stagingDir, ctx.libraryPath)))
    const modelNames: string[] = []
    ctx.modelPaths.forEach((p, i) => {
      const name = `model-${i}.glb`
      writeFileSync(join(stage, name), readFileSync(join(ctx.stagingDir, p)))
      modelNames.push(name)
    })
    const imp = runCommand(godotBin, ['--headless', '--editor', '--import', '--path', stage])
    if (imp.status !== 0) {
      return { status: 'fail', engineVersion, failures: [`godot import failed for library animations.glb (exit ${imp.status})`] }
    }
    const pair = runCommand(godotBin, [
      '--headless', '--path', stage, '--script', 'pair.gd', '--', 'animations.glb', ...modelNames,
    ])
    const observed = pair.status === 0 ? (parseGodotPairReport(pair.stdout) as Record<string, any> | null) : null
    if (observed === null) {
      return { status: 'fail', engineVersion, failures: [`godot pair script produced no report (exit ${pair.status})`] }
    }
    const { failures, pairings } = evaluateStagedPairReport({
      clips: ctx.clips,
      observed,
      libraryPath: ctx.libraryPath,
      models: ctx.modelPaths.map((stagedPath, i) => ({ stagedPath, file: modelNames[i] })),
      spec: ctx.spec,
    })
    return { status: failures.length === 0 ? 'pass' : 'fail', engineVersion, failures, pairings }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function fail(code: number, error: string, extra?: Partial<FamilyOutcome>): FamilyOutcome {
  return { exitCode: code, error, ...extra }
}

export async function runFamily(
  options: {
    input: string
    out: string
    variants: string[]
    modules: { input: string; rootGroupId: string | null }[]
    familyId: string | null
    godot: string | null
    requireEngine: boolean
  },
  deps: FamilyDeps = {},
): Promise<FamilyOutcome> {
  const exportModel =
    deps.exportModel ??
    (async (doc: ProjectDocument) => new Uint8Array(await exportProjectGlb(doc, { mode: 'model-only' })))
  const exportLibrary =
    deps.exportLibrary ??
    (async (doc: ProjectDocument, clipIds: string[]) =>
      new Uint8Array(await exportProjectGlb(doc, { mode: 'animation-library', clipIds })))
  const runEnginePair = deps.runEnginePair ?? defaultRunEnginePair

  const load = (path: string): { bytes: Uint8Array; doc: ProjectDocument } | { error: FamilyOutcome } => {
    const resolved = resolve(path)
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync(resolved))
    } catch {
      return { error: fail(EXIT_CODES.IO, `input not readable: ${basename(resolved)}`) }
    }
    try {
      return { bytes, doc: decodeProjectArchive(bytes) }
    } catch {
      return { error: fail(EXIT_CODES.MALFORMED, `input is not a valid native project archive: ${basename(resolved)}`) }
    }
  }

  const baseLoaded = load(options.input)
  if ('error' in baseLoaded) return baseLoaded.error
  const variantLoaded: { bytes: Uint8Array; doc: ProjectDocument }[] = []
  for (const v of options.variants) {
    const l = load(v)
    if ('error' in l) return l.error
    variantLoaded.push(l)
  }
  const moduleLoaded: { bytes: Uint8Array; doc: ProjectDocument; rootGroupId: string | null }[] = []
  for (const m of options.modules) {
    const l = load(m.input)
    if ('error' in l) return l.error
    moduleLoaded.push({ ...l, rootGroupId: m.rootGroupId })
  }

  const outDir = resolve(options.out)
  if (classifyDestination(outDir) === 'nonempty') {
    return fail(EXIT_CODES.DESTINATION, `output destination already exists and is not empty: ${options.out}`)
  }

  const baseSource = rigFamilySourceFromDocument(baseLoaded.doc)
  if (baseSource === null) {
    return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, 'base document declares no Shared Rig; family staging requires one (rigid profile)')
  }
  const canonical: CanonicalRigFamily = canonicalizeRigFamily(baseSource)
  const layoutDigest = layoutDigestOf(canonical)
  const familyId =
    options.familyId ??
    `${baseSource.rig.exportNamespace.replace(/[^A-Za-z0-9._-]+/g, '-')}-family`
  const exporterVersion = readExporterVersion()

  // R3 compare every variant + module donor against base.
  const compareChecks: { id: string; status: string; message: string }[] = []
  const variantsMeta: Record<string, unknown>[] = []
  const allVariantDocs = [baseLoaded.doc, ...variantLoaded.map((v) => v.doc)]
  for (let i = 1; i < allVariantDocs.length; i += 1) {
    const src = rigFamilySourceFromDocument(allVariantDocs[i])
    const vid = `variant-${i}`
    if (src === null) {
      return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, `${vid} declares no Shared Rig`)
    }
    const cmp = compareRigFamilies(baseSource, src)
    const errors = cmp.diagnostics.filter((d) => d.severity === 'error')
    compareChecks.push({
      id: `rig-compare/${vid}`,
      status: errors.length === 0 ? 'pass' : 'fail',
      message:
        errors.length === 0
          ? `${vid} rig compatible with base (layout ${layoutDigestOf(canonicalizeRigFamily(src)).slice(0, 12)}…)`
          : `${vid} rig incompatible: ${errors.map((d) => `${d.kind} ${d.bindingName ?? ''} ${d.message}`).join('; ')}`,
    })
    if (errors.length > 0) {
      return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, compareChecks[compareChecks.length - 1].message)
    }
    variantsMeta.push({
      id: vid,
      path: `models/${vid}.glb`,
      sourcePath: `source/${vid}.lowpoly`,
      layoutDigest: layoutDigestOf(canonicalizeRigFamily(src)),
      compatible: true,
    })
  }

  // Clips: eligible only enter the library; excluded named explicitly.
  const eligibilities = evaluateSharedRigClipEligibilities(baseLoaded.doc)
  const bindingByGroupId = new Map<string, string>()
  for (const c of baseSource.rig.controls) bindingByGroupId.set(c.groupId, c.bindingName)
  const rootGroupId = baseSource.rig.rootGroupId
  const clipRecords: Record<string, unknown>[] = []
  const excludedClips: Record<string, unknown>[] = []
  const libraryClipIds: string[] = []
  for (const clip of baseLoaded.doc.clips) {
    const el = eligibilities.find((e) => e.clipId === clip.id)
    const record = {
      clipId: clip.id,
      name: clip.name,
      runtimeName: el?.runtimeName ?? null,
      fps: ANIMATION_FPS,
      endFrame: clip.endFrame,
      durationSeconds: clip.endFrame / ANIMATION_FPS,
      loop: clip.loop,
      rootBinding: bindingByGroupId.get(rootGroupId) ?? null,
      displacement: classifyClipDisplacement(clip),
      markers: (clip.markers ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        frame: m.frame,
        seconds: m.frame / ANIMATION_FPS,
      })),
      unsupported: {
        textureTracks: (clip.textureKeys ?? []).length,
        cameraTracks: (clip.cameraTracks ?? []).length,
        unregisteredTargetNodeIds:
          el?.reason === 'unregistered-target' && el.nodeId !== undefined ? [el.nodeId] : [],
      },
    }
    if (el?.eligible === true) {
      libraryClipIds.push(clip.id)
      clipRecords.push(record)
    } else {
      excludedClips.push({ ...record, ineligibilityReason: el?.reason ?? 'unknown' })
    }
  }
  if (libraryClipIds.length === 0) {
    return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, 'base document has no library-eligible clips')
  }

  // Exports (before any write).
  let staged: StagedFile[] = []
  try {
    staged.push({ path: 'source/base.lowpoly', role: 'source', id: 'base', bytes: baseLoaded.bytes })
    const baseGlb = await exportModel(baseLoaded.doc)
    staged.push({ path: 'models/base.glb', role: 'model', id: 'base', bytes: baseGlb, counts: countGlbModel(baseGlb) })
    for (let i = 0; i < variantLoaded.length; i += 1) {
      const vid = `variant-${i + 1}`
      staged.push({ path: `source/${vid}.lowpoly`, role: 'source', id: vid, bytes: variantLoaded[i].bytes })
      const glb = await exportModel(variantLoaded[i].doc)
      staged.push({ path: `models/${vid}.glb`, role: 'model', id: vid, bytes: glb, counts: countGlbModel(glb) })
    }
    const libraryBytes = await exportLibrary(baseLoaded.doc, libraryClipIds)
    const libCounts = countLibraryGlb(libraryBytes)
    if (libCounts.animations !== libraryClipIds.length || libCounts.channels === 0) {
      return fail(
        FAMILY_EXIT_CODES.VALIDATION_FAIL,
        `animation library GLB failed final-byte check: expected ${libraryClipIds.length} animations with channels, decoded ${libCounts.animations} animations/${libCounts.channels} channels (stripped metadata?)`,
      )
    }
    staged.push({ path: 'animations/library.glb', role: 'animation-library', id: 'library', bytes: libraryBytes, counts: libCounts })

    // Library channel targets must resolve by node NAME in every model.
    const targets = libraryTargetNodeNames(libraryBytes)
    for (const f of staged.filter((s) => s.role === 'model')) {
      const names = new Set(modelNodeNames(f.bytes))
      const missing = targets.filter((t) => !names.has(t))
      if (missing.length > 0) {
        return fail(
          FAMILY_EXIT_CODES.VALIDATION_FAIL,
          `library binding mismatch: ${f.path} lacks target node(s) ${missing.join(', ')} named by animations/library.glb`,
        )
      }
    }

    const modulesMeta: Record<string, unknown>[] = []
    const baseSlots = canonical.requiredSlots.concat(canonical.optionalSlots)
    for (let i = 0; i < moduleLoaded.length; i += 1) {
      const mid = `module-${i + 1}`
      const m = moduleLoaded[i]
      let projection: ReturnType<typeof projectModule>
      try {
        projection = projectModule(m.doc, m.rootGroupId, mid)
      } catch (e) {
        return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, `${mid}: ${e instanceof Error ? e.message : 'projection failed'}`)
      }
      const glb = await exportModel(projection.document)
      const counts = countGlbModel(glb)
      if (counts.meshes === 0 || counts.triangles === 0) {
        return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, `${mid} projection decoded with no geometry`)
      }
      staged.push({ path: `source/${mid}.lowpoly`, role: 'source', id: mid, bytes: m.bytes })
      staged.push({ path: `modules/${mid}.glb`, role: 'module', id: mid, bytes: glb, counts })
      const srcRoot = m.doc.groups.find((g) => g.id === projection.sourceRootId)
      const occupancy = srcRoot !== undefined ? slotOccupancyOf(srcRoot) : null
      const rootBinding = bindingByGroupId.get(projection.sourceRootId) ?? null
      const slot =
        (occupancy !== null ? baseSlots.find((s) => s.id === occupancy.slotId) : undefined) ??
        (rootBinding !== null ? baseSlots.find((s) => s.anchorBinding === rootBinding) : undefined)
      modulesMeta.push({
        id: mid,
        path: `modules/${mid}.glb`,
        sourcePath: `source/${mid}.lowpoly`,
        mount: projection.mount,
        slotId: slot?.id ?? occupancy?.slotId ?? null,
        anchorBinding: slot?.anchorBinding ?? rootBinding,
        slot: slot ?? null,
      })
    }

    // All artifact paths are generated here; assert the contract anyway.
    for (const f of staged) {
      if (!isSafeRelativePath(f.path)) {
        return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, `unsafe artifact path: ${f.path}`)
      }
    }

    const manifest = {
      version: 1,
      familyId,
      familyVersion: baseSource.rig.family?.revision ?? 1,
      layoutDigest,
      requiredSlotsDigest: requiredSlotsDigestOf(canonical),
      canonicalRig: serializeCanonicalRigFamily(canonical),
      namespace: canonical.namespace,
      profile: canonical.profile.exportProfile,
      units: canonical.profile.units,
      up: canonical.profile.up,
      exporterVersion,
      controls: canonical.controls,
      slots: { required: canonical.requiredSlots, optional: canonical.optionalSlots },
      clips: clipRecords,
      excludedClips,
      variants: [{ id: 'base', path: 'models/base.glb', sourcePath: 'source/base.lowpoly', layoutDigest, compatible: true }, ...variantsMeta],
      modules: modulesMeta,
      artifacts: staged
        .map((f) => ({
          path: f.path,
          role: f.role,
          id: f.id,
          sha256: sha256Hex(f.bytes),
          byteLength: f.bytes.byteLength,
          ...(f.counts === undefined ? {} : { counts: f.counts }),
        }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    }

    // Stage into a fresh temp dir beside the destination, validate final
    // files on disk, run engine pair, then publish by rename.
    const parent = dirname(outDir)
    mkdirSync(parent, { recursive: true })
    const stagingDir = mkdtempSync(join(parent, '.stage-family-'))
    try {
      const writeStaged = (f: StagedFile) => {
        deps.writeHook?.(f.path)
        const dest = join(stagingDir, ...f.path.split('/'))
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, f.bytes)
      }
      for (const f of staged) writeStaged(f)

      // Re-verify from disk (final files, not in-memory bytes).
      const diskChecks: { id: string; status: string; message: string }[] = []
      for (const f of staged) {
        const onDisk = new Uint8Array(readFileSync(join(stagingDir, ...f.path.split('/'))))
        if (sha256Hex(onDisk) !== sha256Hex(f.bytes)) {
          throw new Error(`staged file hash mismatch: ${f.path}`)
        }
        if (f.role === 'model' || f.role === 'module') countGlbModel(onDisk)
        if (f.role === 'animation-library') countLibraryGlb(onDisk)
      }
      diskChecks.push({ id: 'final-bytes-decode', status: 'pass', message: 'all staged GLBs decode from disk' })

      const engine = await runEnginePair({
        stagingDir,
        libraryPath: 'animations/library.glb',
        modelPaths: staged.filter((s) => s.role === 'model').map((s) => s.path),
        clips: clipRecords.map((c) => ({
          runtimeName: String(c.runtimeName),
          durationSeconds: Number(c.durationSeconds),
        })),
        godotBin: options.godot,
      })
      if (engine.status === 'fail') {
        const failedPairing = engine.failures[0] ?? 'engine pair failed'
        throw fail(FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL, `validation failed before publication: ${failedPairing}`, {
          failedPairing,
        })
      }
      if (engine.status === 'unavailable' && options.requireEngine) {
        throw fail(FAMILY_EXIT_CODES.ENGINE_PAIR_FAIL, 'validation failed before publication: godot engine unavailable (--require-engine)', {
          failedPairing: 'engine unavailable',
        })
      }

      const delivery = planGameDeliveryCheck({
        document: baseLoaded.doc,
        profile: 'game',
        mode: 'animation-library',
        engineVerified: engine.status === 'pass',
      })
      const checks = [
        ...compareChecks.map((c) => ({ ...c, required: true })),
        { id: 'library-final-bytes', status: 'pass', required: true, message: `library decoded: ${libCounts.animations} animations, ${libCounts.channels} channels` },
        { id: 'library-bindings', status: 'pass', required: true, message: `all ${targets.length} library target node names resolve in every model` },
        ...diskChecks.map((c) => ({ ...c, required: true })),
        {
          id: 'engine-pair',
          status: engine.status === 'pass' ? 'pass' : engine.status === 'fail' ? 'fail' : 'unavailable',
          required: true,
          message:
            engine.status === 'pass'
              ? `godot pair pass (${engine.engineVersion ?? 'unknown version'})`
              : engine.status === 'fail'
                ? (engine.failures[0] ?? 'engine pair fail')
                : 'godot unavailable; pair fabricated as unverified, never pass',
        },
        {
          id: 'excluded-clips',
          status: excludedClips.length === 0 ? 'pass' : 'incomplete',
          required: false,
          message: excludedClips.length === 0 ? 'no excluded clips' : `${excludedClips.length} clip(s) excluded from library (named in manifest)`,
        },
        {
          id: 'game-delivery',
          status: delivery.verdict === 'pass' ? 'pass' : delivery.verdict === 'fail' ? 'fail' : 'incomplete',
          required: false,
          message: `game delivery verdict ${delivery.verdict} (engineVerified=${engine.status === 'pass'})`,
        },
      ]
      const hasFail = checks.some((c) => c.status === 'fail')
      const status = hasFail ? 'fail' : engine.status !== 'pass' ? 'unverified' : checks.some((c) => c.status === 'incomplete') ? 'incomplete' : 'pass'
      const validation = {
        version: 1,
        familyId,
        layoutDigest,
        status,
        engine: {
          status: engine.status,
          engineVersion: engine.engineVersion,
          required: options.requireEngine,
          failures: engine.failures,
          pairings: engine.pairings ?? staged.filter((s) => s.role === 'model').map((s) => ({
            model: s.path,
            library: 'animations/library.glb',
            status: engine.status,
            failures: engine.failures,
          })),
        },
        delivery: {
          verdict: delivery.verdict,
          counts: delivery.counts,
          issueCodes: delivery.issues.map((i) => i.code),
        },
        checks,
      }
      if (hasFail) {
        throw fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, `validation failed before publication: ${checks.find((c) => c.status === 'fail')?.message ?? 'unknown'}`)
      }
      writeStaged({ path: 'manifest.json', role: 'manifest', id: 'manifest', bytes: jsonBytes(manifest) })
      writeStaged({ path: 'validation.json', role: 'validation', id: 'validation', bytes: jsonBytes(validation) })

      const receiptFiles = [...staged, { path: 'manifest.json', role: 'manifest', id: 'manifest', bytes: new Uint8Array(readFileSync(join(stagingDir, 'manifest.json'))) }, { path: 'validation.json', role: 'validation', id: 'validation', bytes: new Uint8Array(readFileSync(join(stagingDir, 'validation.json'))) }]
        .map((f) => ({ path: f.path, role: f.role, id: f.id, sha256: sha256Hex(f.bytes), byteLength: f.bytes.byteLength }))
        .sort((a, b) => a.path.localeCompare(b.path))
      const receipt = {
        version: 2,
        mode: 'family',
        exporterVersion,
        familyId,
        layoutDigest,
        files: receiptFiles,
      }
      writeStaged({ path: 'receipt.json', role: 'receipt', id: 'receipt', bytes: jsonBytes(receipt) })

      // Publish atomically: destination must still be missing or empty.
      if (classifyDestination(outDir) === 'nonempty') {
        throw fail(EXIT_CODES.DESTINATION, `output destination already exists and is not empty: ${options.out}`)
      }
      if (existsSync(outDir)) rmdirSync(outDir)
      renameSync(stagingDir, outDir)
      return { exitCode: EXIT_CODES.OK }
    } catch (e) {
      if (e instanceof Error && (e.message.startsWith('validation failed') || e.message.startsWith('library'))) {
        // unreachable fallthrough guard
      }
      const outcome = e instanceof Error && 'exitCode' in (e as any) ? (e as FamilyOutcome) : undefined
      void outcome
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch { /* best effort */ }
      if (
        e !== null &&
        typeof e === 'object' &&
        'exitCode' in e &&
        typeof (e as FamilyOutcome).exitCode === 'number'
      ) {
        return e as FamilyOutcome
      }
      // FamilyOutcome objects thrown/returned above use return, not throw;
      // anything reaching here is an IO/write failure during staging.
      return fail(EXIT_CODES.IO, `could not write staged family outputs to: ${options.out}`)
    }
  } catch (e) {
    if (
      e !== null &&
      typeof e === 'object' &&
      'exitCode' in e &&
      typeof (e as FamilyOutcome).exitCode === 'number'
    ) {
      return e as FamilyOutcome
    }
    void statSync
    return fail(FAMILY_EXIT_CODES.VALIDATION_FAIL, 'family export failed.')
  }
}

/** Recompute hashes/counts of a published family dir; detect tampering/stripping. */
export function verifyStagedFamily(dir: string): { ok: boolean; failures: string[] } {
  const failures: string[] = []
  let receipt: any
  let manifest: any
  try {
    receipt = JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'))
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  } catch {
    return { ok: false, failures: ['receipt/manifest unreadable'] }
  }
  if (receipt.version !== 2 || receipt.mode !== 'family') failures.push('receipt is not family v2')
  const paths = (receipt.files ?? []).map((f: any) => f.path)
  if (paths.includes('receipt.json')) failures.push('receipt contains its own hash')
  if (JSON.stringify(paths) !== JSON.stringify([...paths].sort())) failures.push('receipt files not in stable sorted order')
  for (const f of receipt.files ?? []) {
    if (!isSafeRelativePath(f.path)) {
      failures.push(`unsafe path in receipt: ${f.path}`)
      continue
    }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync(join(dir, ...f.path.split('/'))))
    } catch {
      failures.push(`missing staged file: ${f.path}`)
      continue
    }
    if (sha256Hex(bytes) !== f.sha256) failures.push(`hash mismatch: ${f.path}`)
    if (bytes.byteLength !== f.byteLength) failures.push(`byteLength mismatch: ${f.path}`)
  }
  for (const a of manifest.artifacts ?? []) {
    const entry = (receipt.files ?? []).find((f: any) => f.path === a.path)
    if (entry === undefined || entry.sha256 !== a.sha256) failures.push(`manifest/receipt artifact mismatch: ${a.path}`)
  }
  return { ok: failures.length === 0, failures }
}

export async function mainFamily(args: string[]): Promise<number> {
  const parsed = parseFamilyArgs(args)
  if (!parsed.ok) {
    console.error(`error: ${parsed.error}\n\n${familyUsageText()}`)
    return EXIT_CODES.USAGE
  }
  if (parsed.options.help) {
    console.log(familyUsageText())
    return EXIT_CODES.OK
  }
  installDomStubs()
  const outcome = await runFamily(parsed.options)
  if (outcome.failedPairing !== undefined) {
    console.error(`failed pairing: ${outcome.failedPairing}`)
  }
  if (outcome.error !== undefined) console.error(`error: ${outcome.error}`)
  if (outcome.exitCode === EXIT_CODES.OK) {
    console.log(`staged family: ${parsed.options.out}`)
  }
  return outcome.exitCode
}

const entryPoint = process.argv[1]
if (
  entryPoint !== undefined &&
  resolve(entryPoint) === fileURLToPath(import.meta.url) &&
  process.argv.slice(2).includes('--family')
) {
  void mainFamily(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
