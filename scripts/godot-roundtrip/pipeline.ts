/**
 * Godot round-trip orchestration (E5): build/import a document through
 * the production Modler path (native archive encode/decode +
 * model-only GLB export), stage it in a fresh temp Godot project, run
 * the shipped report.gd headlessly, and compare counts/swatches.
 *
 * The Godot process runner is injectable so vitest covers success,
 * missing-exe, missing-companion, importer-refusal and cleanup with
 * fakes; only the env-gated e2e test touches a real binary.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encode as encodePng } from 'fast-png'
import { createGroup, createIdentityTransform, createProject, type ProjectDocument, type Rgba } from '../../src/editor/document'
import { createPrimitivePart } from '../../src/editor/primitives'
import { derivePartGeometry } from '../../src/viewport/meshGeometry'
import { countModelExport, exportProjectGlb } from '../../src/export/exportGlb'
import { CAR_CLIP_IDS, CAR_CLIP_NAMES, CAR_REST, CAR_RIG_PATHS, GODOT_WORKFLOW_TOLERANCES, createCarDocument } from '../../src/export/godotWorkflowFixture'
import { captureSharedRig } from '../../src/editor/sharedRig'
import { appendImportedModel, importModelFiles, type GltfImportFile } from '../../src/import/modelImport'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive'
// @ts-expect-error plain-JS modules have no declarations
import { compareReports, evaluateExpectations, evaluatePairReport } from './compare.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { discoverGodot, EXIT_CODES, gltfCompanionNames, LIT_LIGHTS, parseArgs, usageText, validateExpectation, validateModeFlags } from './planner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { createSystemRunner, parseEngineVersion, parseGodotLitReport, parseGodotPairReport, parseGodotReport } from './runner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { compareNormalState, decodePngPixels, embeddedPngSizes, evaluateLitSpec, gltfSourceCounts, parseGlbJson, summarizeSurfaceNormals } from './normals.mjs'

export interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
}

export type CommandRunner = (
  bin: string,
  args: string[],
  options?: { cwd?: string },
) => CommandResult

export interface RoundtripOptions {
  input: string | null
  out: string | null
  keep: boolean
  /** Expectation JSON path (B4); null = legacy behavior. */
  expect?: string | null
  /** Test injection: document to round-trip instead of building one. */
  documentOverride?: ProjectDocument
  /** 7t3.9: stage --input as-is in Godot, bypassing Modler re-import. */
  direct?: boolean
  /** 7t3.9: per-surface normal-state reporting + binding comparison. */
  normals?: boolean
  /** 7t3.9: opposing directional-light captures vs the fixture spec. */
  lit?: boolean
  /** Directory lit PNG captures are copied into (when set). */
  captures?: string | null
  /** Test injection: lit spec object (default: shipped fixture spec). */
  litSpec?: Record<string, unknown>
  /** R2: verify one animation library against both production car models. */
  pair?: boolean
}

export interface RoundtripDeps {
  godotBin: string
  runCommand: CommandRunner
}

export interface RoundtripOutcome {
  exitCode: number
  report?: Record<string, unknown>
  error?: string
  keptStage?: string
}

const PROJECT_GODOT = `; Engine configuration file.
; It's best edited using the editor UI and not directly.

config_version=5

[application]

config/name="godot-roundtrip"
`

/** Lit stages need the Compatibility GL renderer (windowed opengl3). */
const PROJECT_GODOT_LIT = `; Engine configuration file.
config_version=5

[application]

config/name="godot-roundtrip-lit"

[display]

window/size/viewport_width=640
window/size/viewport_height=640

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
`

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_LIT_INPUT = join(SCRIPT_DIR, 'fixtures', 'normal-lit-fixture.glb')
export const DEFAULT_LIT_SPEC = join(SCRIPT_DIR, 'fixtures', 'normal-fixture-spec.json')

/** Synthetic demo chair: 7 single-colour boxes (84 triangles), first swatch #9a6d48. */
export function syntheticChairDocument(): ProjectDocument {
  const colors: Rgba[] = [
    [154, 109, 72, 255],
    [92, 110, 140, 255],
    [64, 140, 96, 255],
  ]
  const parts = Array.from({ length: 7 }, (_, i) =>
    createPrimitivePart({
      id: `chair-part-${i}`,
      name: `Chair part ${i}`,
      kind: 'box',
      baseColor: colors[i % colors.length],
      transform: {
        ...createIdentityTransform(),
        position: { x: (i - 3) * 1.2, y: 0, z: 0 },
      },
    }),
  )
  return createProject({ id: 'godot-roundtrip-chair', name: 'Synthetic chair', parts })
}

function roundTripDocument(document: ProjectDocument): ProjectDocument {
  return decodeProjectArchive(encodeProjectArchive(document))
}

/**
 * Synthetic vehicle (B4): painted Body + 4 axle groups with wheels;
 * front axles carry steering extras. Material bound by stable id.
 */
export function syntheticVehicleDocument(): ProjectDocument {
  const bodyPaint = { id: 'mat-body-paint', name: 'Roadliner_BodyPaint', color: [154, 109, 72, 255] as Rgba }
  const axle = (name: string, x: number, z: number, steering: boolean) => ({
    group: {
      ...createGroup({
        id: `group-${name.toLowerCase()}`,
        name,
        transform: {
          ...createIdentityTransform(),
          position: { x, y: 0, z },
        },
      }),
      ...(steering ? { extras: { steering: true } as ProjectDocument['groups'][number]['extras'] } : {}),
    },
    wheel: {
      ...createPrimitivePart({
        id: `part-wheel-${name.toLowerCase()}`,
        name: `Wheel${name.slice(4)}`,
        kind: 'box',
        baseColor: [40, 40, 44, 255],
        parentGroupId: `group-${name.toLowerCase()}`,
        transform: {
          ...createIdentityTransform(),
          position: { x: 0, y: 0.35, z: 0 },
        },
      }),
    },
  })
  const axles = [
    axle('AxleFL', -1.2, 0.9, true),
    axle('AxleFR', 1.2, 0.9, true),
    axle('AxleRL', -1.2, -0.9, false),
    axle('AxleRR', 1.2, -0.9, false),
  ]
  const bodyBase = createPrimitivePart({
    id: 'part-body',
    name: 'Body',
    kind: 'box',
    baseColor: [154, 109, 72, 255],
    transform: {
      ...createIdentityTransform(),
      position: { x: 0, y: 0.7, z: 0 },
    },
  })
  const body = {
    ...bodyBase,
    mesh: {
      vertices: bodyBase.mesh.vertices,
      faces: bodyBase.mesh.faces.map((face) => ({ ...face, materialId: bodyPaint.id })),
    },
  }
  return createProject({
    id: 'godot-roundtrip-vehicle',
    name: 'Synthetic vehicle',
    groups: axles.map((a) => a.group),
    parts: [body, ...axles.map((a) => a.wheel)],
    materials: [bodyPaint],
  })
}

/** Shipped expectation for {@link syntheticVehicleDocument} (examples/synthetic-expectation.json). */
export function syntheticExpectation(): Record<string, unknown> {
  return {
    nodes: [
      { name: 'Body', position: [0, 0.7, 0] },
      { name: 'AxleFL', position: [-1.2, 0, 0.9], extras: { steering: true } },
      { name: 'AxleFR', position: [1.2, 0, 0.9], extras: { steering: true } },
      { name: 'AxleRL', position: [-1.2, 0, -0.9] },
      { name: 'AxleRR', position: [1.2, 0, -0.9] },
    ],
    materials: [{ name: 'Roadliner_BodyPaint', surfaces: 1 }],
  }
}

function sourceSwatches(document: ProjectDocument): string[] {
  const seen = new Set<string>()
  for (const part of document.parts) {
    const derived = derivePartGeometry(part, document.materials)
    for (const info of derived.materials) {
      if (info.textureId !== null) continue
      const hex = (byte: number) => byte.toString(16).padStart(2, '0')
      seen.add(`#${hex(info.baseColor[0])}${hex(info.baseColor[1])}${hex(info.baseColor[2])}`)
    }
    derived.geometry.dispose()
  }
  return [...seen].sort()
}

function nodeFile(name: string, bytes: Uint8Array): GltfImportFile {
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  }
}

interface PreparedInput {
  document?: ProjectDocument
  kind: 'synthetic-chair' | 'synthetic-vehicle' | 'gltf'
  basename?: string
  /** Direct mode: files staged verbatim (basename -> bytes). */
  stagedFiles?: { name: string; bytes: Uint8Array }[]
  /** Direct mode: counts decoded from the source file itself. */
  sourceCounts?: ReturnType<typeof gltfSourceCounts>
  direct?: boolean
}

type CollectedFiles =
  | { ok: true; files: { name: string; bytes: Uint8Array }[]; ext: string; absolute: string }
  | { ok: false; exitCode: number; error: string }

/** Read --input bytes plus .gltf companions (preflighted), by basename. */
function collectInputFiles(inputPath: string): CollectedFiles {
  const absolute = resolve(inputPath)
  const ext = extname(absolute).toLowerCase()
  if (ext !== '.glb' && ext !== '.gltf') {
    return { ok: false, exitCode: EXIT_CODES.USAGE_ENV, error: `unsupported input extension "${ext}" (expected .glb or .gltf)` }
  }
  if (!existsSync(absolute)) {
    return { ok: false, exitCode: EXIT_CODES.USAGE_ENV, error: `input not found: ${basename(absolute)}` }
  }
  const files = [{ name: basename(absolute), bytes: new Uint8Array(readFileSync(absolute)) }]
  if (ext === '.gltf') {
    const text = readFileSync(absolute, 'utf8')
    const companions = gltfCompanionNames(text)
    if (companions === null) {
      return { ok: false, exitCode: EXIT_CODES.IMPORT_FAIL, error: 'input .gltf is not valid JSON' }
    }
    for (const uri of companions) {
      const companionPath = resolve(dirname(absolute), uri)
      if (!existsSync(companionPath)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.USAGE_ENV,
          error: `missing companion: ${uri} (referenced by ${basename(absolute)})`,
        }
      }
      files.push({ name: basename(uri), bytes: new Uint8Array(readFileSync(companionPath)) })
    }
  }
  return { ok: true, files, ext, absolute }
}

/**
 * Direct mode (7t3.9): stage the exported file as-is; Modler import and
 * re-export are bypassed so outbound GLB defects cannot be masked.
 */
function prepareDirect(
  inputPath: string,
): { ok: true; prepared: PreparedInput } | { ok: false; exitCode: number; error: string } {
  const collected = collectInputFiles(inputPath)
  if (!collected.ok) return collected
  const main = collected.files[0]
  let json: unknown
  let imageSizes: ReturnType<typeof embeddedPngSizes> = null
  if (collected.ext === '.glb') {
    json = parseGlbJson(main.bytes)
    if (json === null) {
      return { ok: false, exitCode: EXIT_CODES.IMPORT_FAIL, error: 'input .glb is not valid GLB (bad JSON chunk)' }
    }
    imageSizes = embeddedPngSizes(main.bytes)
  } else {
    try {
      json = JSON.parse(new TextDecoder().decode(main.bytes))
    } catch {
      return { ok: false, exitCode: EXIT_CODES.IMPORT_FAIL, error: 'input .gltf is not valid JSON' }
    }
  }
  return {
    ok: true,
    prepared: {
      kind: 'gltf',
      basename: main.name,
      stagedFiles: collected.files,
      sourceCounts: gltfSourceCounts(json, imageSizes),
      direct: true,
    },
  }
}

async function prepareSynthetic(): Promise<PreparedInput> {
  return { document: roundTripDocument(syntheticChairDocument()), kind: 'synthetic-chair' }
}

function loadExpectation(
  expectPath: string,
): { ok: true; expectation: unknown } | { ok: false; error: string } {
  const absolute = resolve(expectPath)
  if (!existsSync(absolute)) {
    return { ok: false, error: `expectation file not found: ${basename(absolute)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absolute, 'utf8'))
  } catch {
    return { ok: false, error: `expectation file is not valid JSON: ${basename(absolute)}` }
  }
  const issues = validateExpectation(parsed)
  if (issues.length > 0) {
    return { ok: false, error: `invalid expectation: ${issues.join('; ')}` }
  }
  return { ok: true, expectation: parsed }
}

async function prepareInput(
  inputPath: string,
): Promise<{ ok: true; prepared: PreparedInput } | { ok: false; exitCode: number; error: string }> {
  const collected = collectInputFiles(inputPath)
  if (!collected.ok) return collected
  const { files: collectedFiles, absolute } = collected
  const files: GltfImportFile[] = collectedFiles.map((f) => nodeFile(f.name, f.bytes))

  const imported = await importModelFiles(files, { idPrefix: 'godot-roundtrip-import' })
  if (!imported.ok) {
    const detail = imported.errors.map((e) => e.message).join('; ')
    return { ok: false, exitCode: EXIT_CODES.IMPORT_FAIL, error: `Modler import refused: ${detail}` }
  }
  const base = createProject({ id: 'godot-roundtrip-import', name: 'Godot roundtrip import' })
  const document = roundTripDocument(appendImportedModel(base, imported.model))
  return { ok: true, prepared: { document, kind: 'gltf', basename: basename(absolute) } }
}

interface LitScenarioDeps {
  deps: RoundtripDeps
  stage: string
  stagedBasename: string
  spec?: Record<string, unknown>
  capturesDir: string | null
}

/**
 * Opposing-light captures (7t3.9): one windowed opengl3 run per light
 * via lit.gd, PNGs decoded and compared against the fixture spec.
 * Missing captures (e.g. no windowed GL driver) yield status
 * 'unverified' with the exact reason — never a fabricated pass.
 */
function runLitScenario({ deps, stage, stagedBasename, spec, capturesDir }: LitScenarioDeps): Record<string, unknown> {
  let litSpec: Record<string, unknown>
  try {
    litSpec = spec ?? (JSON.parse(readFileSync(DEFAULT_LIT_SPEC, 'utf8')) as Record<string, unknown>)
  } catch {
    return {
      status: 'unverified',
      failures: ['lit spec could not be loaded (fixtures/normal-fixture-spec.json)'],
      captures: [],
      checks: [],
    }
  }
  const captures: Record<string, unknown>[] = []
  const decoded: Record<string, ReturnType<typeof decodePngPixels>> = {}
  const captureFailures: string[] = []
  let renderer: unknown = null
  for (const light of LIT_LIGHTS) {
    const outName = `captures/lit-${light}.png`
    const result = deps.runCommand(deps.godotBin, [
      '--path', stage, '--script', 'lit.gd',
      '--rendering-driver', 'opengl3', '--resolution', '640x640',
      '--', light, stagedBasename, outName,
    ])
    const marker = result.status === 0 ? parseGodotLitReport(result.stdout) : null
    if (marker !== null && renderer === null) renderer = marker.renderer ?? null
    const pngPath = join(stage, outName)
    const bytes = existsSync(pngPath) ? new Uint8Array(readFileSync(pngPath)) : null
    const pixels = bytes !== null ? decodePngPixels(bytes) : null
    if (marker === null || pixels === null) {
      const reason = result.status !== 0
        ? `exit ${result.status}: ${(result.stderr || result.stdout).trim().split('\n').slice(-1)[0] ?? 'no marker'}`
        : marker === null
          ? 'no GODOT_LIT_JSON marker (windowed GL driver unavailable?)'
          : 'capture PNG missing or undecodable'
      captureFailures.push(`lit capture ${light} unavailable: ${reason}`)
      captures.push({ light, file: `lit-${light}.png`, ok: false })
      continue
    }
    decoded[light] = pixels
    captures.push({
      light,
      file: `lit-${light}.png`,
      ok: true,
      width: pixels.width,
      height: pixels.height,
      meanLuminance: typeof marker.meanLuminance === 'number' ? marker.meanLuminance : null,
    })
    if (capturesDir !== null) {
      mkdirSync(capturesDir, { recursive: true })
      writeFileSync(join(capturesDir, `lit-${light}.png`), bytes as Uint8Array)
    }
  }
  if (captureFailures.length > 0) {
    return { status: 'unverified', failures: captureFailures, captures, checks: [], renderer }
  }
  const evaluated = evaluateLitSpec(litSpec, decoded)
  return {
    status: evaluated.pass ? 'pass' : 'fail',
    failures: evaluated.failures,
    captures,
    checks: evaluated.checks,
    renderer,
  }
}

// --- R2 model/library pair verification (--pair) ---

export const PAIR_TIMES = [0, 0.25, 0.5, 0.75, 1] as const
export const PAIR_LIBRARY_FILE = 'animations.glb'
const [CAR_PATH, WHEEL_PATH, DOOR_PATH] = CAR_RIG_PATHS

export const PAIR_IMPORTER_PROFILE = {
  engine: '4.7.2',
  libraryImportMode: 'animation_library',
  modelImportMode: 'scene',
  animationFps: 120,
  optimizerEnabled: false,
  trimming: false,
} as const

export interface PairScenarioSpec {
  id: string
  file: string
  expected: 'pass' | 'fail'
  requiredFailureKind?: string
  requiredPathIncludes?: string
  requiredField?: string
}

export const PAIR_SCENARIOS: PairScenarioSpec[] = [
  { id: 'model-a', file: 'model-a.glb', expected: 'pass' },
  { id: 'model-b', file: 'model-b.glb', expected: 'pass' },
  { id: 'display-rename-b', file: 'model-display-rename-b.glb', expected: 'pass' },
  {
    id: 'negative-binding-b', file: 'model-negative-binding-b.glb', expected: 'fail',
    requiredFailureKind: 'missing-target', requiredPathIncludes: 'driver_door_Pivot',
  },
  {
    id: 'negative-rest-b', file: 'model-negative-rest-b.glb', expected: 'fail',
    requiredFailureKind: 'rest-mismatch', requiredPathIncludes: 'driver_door_Pivot', requiredField: 'position',
  },
]

function rotAxisQuat(axis: 'x' | 'y' | 'z', degrees: number): [number, number, number, number] {
  const half = (degrees * Math.PI) / 180 / 2
  const s = Math.sin(half)
  const c = Math.cos(half)
  return axis === 'x' ? [s, 0, 0, c] : axis === 'y' ? [0, s, 0, c] : [0, 0, s, c]
}

/** Expected-spec for compare.mjs, derived from the production car fixture. */
export function pairExpectedSpec(): Record<string, unknown> {
  const identity: [number, number, number, number] = [0, 0, 0, 1]
  const rests: Record<string, unknown> = {
    [CAR_PATH]: { position: [CAR_REST.car.x, CAR_REST.car.y, CAR_REST.car.z], quaternion: identity, scale: [1, 1, 1] },
    [WHEEL_PATH]: { position: [CAR_REST.wheel.x, CAR_REST.wheel.y, CAR_REST.wheel.z], quaternion: identity, scale: [1, 1, 1] },
    [DOOR_PATH]: { position: [CAR_REST.door.x, CAR_REST.door.y, CAR_REST.door.z], quaternion: identity, scale: [1, 1, 1] },
  }
  const samples: Record<string, Record<string, Record<string, unknown>>> = {
    [CAR_CLIP_NAMES.drive]: {},
    [CAR_CLIP_NAMES.door]: {},
  }
  for (const time of PAIR_TIMES) {
    const key = String(time)
    const bodyY = CAR_REST.car.y + (time <= 0.5 ? 0.2 * time : 0.2 * (1 - time))
    samples[CAR_CLIP_NAMES.drive][key] = {
      [CAR_PATH]: { position: [CAR_REST.car.x, bodyY, CAR_REST.car.z], quaternion: identity },
      [WHEEL_PATH]: { position: [CAR_REST.wheel.x, CAR_REST.wheel.y, CAR_REST.wheel.z], quaternion: rotAxisQuat('z', 360 * time) },
      [DOOR_PATH]: { position: [CAR_REST.door.x, CAR_REST.door.y, CAR_REST.door.z], quaternion: rotAxisQuat('y', -45 * time) },
    }
    samples[CAR_CLIP_NAMES.door][key] = {
      [CAR_PATH]: { position: [CAR_REST.car.x, CAR_REST.car.y, CAR_REST.car.z], quaternion: identity },
      [WHEEL_PATH]: { position: [CAR_REST.wheel.x, CAR_REST.wheel.y, CAR_REST.wheel.z], quaternion: identity },
      [DOOR_PATH]: { position: [CAR_REST.door.x, CAR_REST.door.y, CAR_REST.door.z], quaternion: rotAxisQuat('y', -60 * time) },
    }
  }
  return {
    clips: [CAR_CLIP_NAMES.drive, CAR_CLIP_NAMES.door],
    duration: 1,
    times: [...PAIR_TIMES],
    tolerances: {
      metres: GODOT_WORKFLOW_TOLERANCES.metres,
      degrees: GODOT_WORKFLOW_TOLERANCES.degrees,
      seconds: GODOT_WORKFLOW_TOLERANCES.seconds,
      scale: GODOT_WORKFLOW_TOLERANCES.scale,
    },
    rests,
    tracks: {
      [CAR_CLIP_NAMES.drive]: [...CAR_RIG_PATHS],
      [CAR_CLIP_NAMES.door]: [...CAR_RIG_PATHS],
    },
    samples,
  }
}

function cloneCarVariant(variant: 'a' | 'b'): ProjectDocument {
  return structuredClone(createCarDocument(variant)) as ProjectDocument
}

function stripRig(document: ProjectDocument): ProjectDocument {
  const clone = structuredClone(document) as ProjectDocument
  delete clone.sharedRig
  return clone
}

function renameGroup(document: ProjectDocument, groupId: string, name: string): ProjectDocument {
  return {
    ...document,
    groups: document.groups.map((g) => (g.id === groupId ? { ...g, name } : g)),
  }
}

/**
 * Scenario documents: positives (a, b, display-rename-after-capture) and
 * negatives built from variant b — Pilot Door renamed BEFORE an
 * independent recapture under namespace `car` (binding becomes
 * pilot_door, so the library's driver_door_Pivot misses), and same-path
 * door rest shifted +0.25x then recaptured (paths intact, rest wrong).
 */
export function buildPairScenarioDocuments(): { id: string; file: string; document: ProjectDocument }[] {
  const displayRename = renameGroup(cloneCarVariant('b'), 'g-door-b', 'Pilot Door')
  const negativeBindingRaw = renameGroup(stripRig(cloneCarVariant('b')), 'g-door-b', 'Pilot Door')
  const negativeBinding = captureSharedRig(negativeBindingRaw, 'g-car-b', 'car')
  const restBase = stripRig(cloneCarVariant('b'))
  const negativeRestRaw: ProjectDocument = {
    ...restBase,
    groups: restBase.groups.map((g) =>
      g.id === 'g-door-b'
        ? { ...g, position: { ...g.position, x: g.position.x + 0.25 } }
        : g,
    ),
  }
  const negativeRest = captureSharedRig(negativeRestRaw, 'g-car-b', 'car')
  return [
    { id: 'model-a', file: 'model-a.glb', document: createCarDocument('a') },
    { id: 'model-b', file: 'model-b.glb', document: createCarDocument('b') },
    { id: 'display-rename-b', file: 'model-display-rename-b.glb', document: displayRename },
    { id: 'negative-binding-b', file: 'model-negative-binding-b.glb', document: negativeBinding },
    { id: 'negative-rest-b', file: 'model-negative-rest-b.glb', document: negativeRest },
  ]
}

const PROJECT_GODOT_PAIR = `; Engine configuration file.
config_version=5

[application]

config/name="godot-roundtrip-pair"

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

/** Pre-written .import sidecar forcing animation-library import. */
function libraryImportSidecar(): string {
  return `[remap]

importer="animation_library"
importer_version=1
type="AnimationLibrary"
path="res://.godot/imported/${PAIR_LIBRARY_FILE}-pair.res"

[deps]

source_file="res://${PAIR_LIBRARY_FILE}"
dest_files=["res://.godot/imported/${PAIR_LIBRARY_FILE}-pair.res"]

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

interface PairFailure { kind: string; model: string | null; clip?: string; time?: number; path: string; field?: string; message: string }

export async function runPairRoundtrip(
  options: RoundtripOptions,
  deps: RoundtripDeps,
): Promise<RoundtripOutcome> {
  if (options.documentOverride !== undefined) {
    return { exitCode: EXIT_CODES.USAGE_ENV, error: '--pair cannot be combined with a document override (pair mode generates its own fixtures)' }
  }
  const versionResult = deps.runCommand(deps.godotBin, ['--version'])
  const engineVersion = versionResult.status === 0 ? parseEngineVersion(versionResult.stdout) : null
  if (engineVersion === null) {
    const report = {
      mode: 'pair',
      status: 'unavailable',
      engineVersion: null,
      importerProfile: PAIR_IMPORTER_PROFILE,
      scenarios: [],
      library: null,
      verdict: { pass: false, failures: [`godot engine unavailable: ${(versionResult.stderr || versionResult.stdout).trim().split('\n')[0] ?? 'unknown error'}`] },
    }
    return { exitCode: EXIT_CODES.USAGE_ENV, report, error: report.verdict.failures[0] }
  }

  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-pair-'))
  const keptStage = options.keep ? stage : undefined
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT_PAIR)
    writeFileSync(join(stage, 'pair.gd'), readFileSync(join(SCRIPT_DIR, 'pair.gd')))
    writeFileSync(join(stage, `${PAIR_LIBRARY_FILE}.import`), libraryImportSidecar())
    const master = createCarDocument('a')
    const libraryBytes = await exportProjectGlb(master, {
      mode: 'animation-library',
      clipIds: [CAR_CLIP_IDS.drive, CAR_CLIP_IDS.door],
    })
    writeFileSync(join(stage, PAIR_LIBRARY_FILE), new Uint8Array(libraryBytes))
    for (const scenario of buildPairScenarioDocuments()) {
      const document = roundTripDocument(scenario.document)
      const bytes = await exportProjectGlb(document, { mode: 'model-only' })
      writeFileSync(join(stage, scenario.file), new Uint8Array(bytes))
    }

    const importResult = deps.runCommand(deps.godotBin, [
      '--headless', '--editor', '--import', '--path', stage,
    ])
    if (importResult.status !== 0) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot editor import failed (exit ${importResult.status}): ${importResult.stderr.trim().split('\n').slice(-1)[0] ?? ''}`,
        report: { mode: 'pair', status: 'fail', engineVersion, importerProfile: PAIR_IMPORTER_PROFILE, scenarios: [], library: null, verdict: { pass: false, failures: ['godot editor import failed'] } },
        keptStage,
      }
    }
    const modelFiles = PAIR_SCENARIOS.map((s) => s.file)
    const pairResult = deps.runCommand(deps.godotBin, [
      '--headless', '--path', stage, '--script', 'pair.gd', '--', PAIR_LIBRARY_FILE, ...modelFiles,
    ])
    const observed = pairResult.status === 0 ? parseGodotPairReport(pairResult.stdout) : null
    if (observed === null) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot pair script refused (exit ${pairResult.status}): ${(pairResult.stderr || pairResult.stdout).trim().split('\n').slice(-1)[0] ?? 'no pair report'}`,
        report: { mode: 'pair', status: 'fail', engineVersion, importerProfile: PAIR_IMPORTER_PROFILE, scenarios: [], library: null, verdict: { pass: false, failures: ['godot pair script produced no parseable report'] } },
        keptStage,
      }
    }

    const failures = evaluatePairReport(pairExpectedSpec(), observed) as PairFailure[]
    const libraryFailures = failures.filter((f) => f.model === null)
    const modelsByFile = new Map(((observed.models ?? []) as { file: string }[]).map((m) => [m.file, m]))
    const scenarios = PAIR_SCENARIOS.map((spec) => {
      const own = failures.filter((f) => f.model === spec.file)
      const present = modelsByFile.has(spec.file)
      let detected = false
      if (spec.expected === 'fail') {
        detected = own.some((f) =>
          f.kind === spec.requiredFailureKind &&
          (spec.requiredPathIncludes === undefined || f.path.includes(spec.requiredPathIncludes)) &&
          (spec.requiredField === undefined || f.field === spec.requiredField))
      }
      const pass = spec.expected === 'pass' ? (present && own.length === 0) : detected
      const model = modelsByFile.get(spec.file) as Record<string, unknown> | undefined
      const sampleAt = (clip: string, time: string, path: string) => {
        const byClip = (model?.samples as Record<string, Record<string, Record<string, unknown>>> | undefined)?.[clip]
        return byClip?.[time]?.[path] ?? byClip?.[time === '1' ? '1.0' : time]?.[path] ?? null
      }
      return {
        id: spec.id,
        file: spec.file,
        expected: spec.expected,
        status: pass ? 'pass' : 'fail',
        pass,
        detected: spec.expected === 'fail' ? detected : undefined,
        failures: own,
        evidence: {
          driveDoorQuaternionAt0_5s: sampleAt(CAR_CLIP_NAMES.drive, '0.5', DOOR_PATH),
          driveWheelQuaternionAt0_5s: sampleAt(CAR_CLIP_NAMES.drive, '0.5', WHEEL_PATH),
          doorOpenDoorQuaternionAt1s: sampleAt(CAR_CLIP_NAMES.door, '1', DOOR_PATH),
          driveCarPositionAt0_5s: sampleAt(CAR_CLIP_NAMES.drive, '0.5', CAR_PATH),
          doorResolved: (model?.resolved as Record<string, Record<string, boolean>> | undefined)?.[CAR_CLIP_NAMES.door]?.[DOOR_PATH] ?? null,
          doorRest: (model?.rests as Record<string, unknown> | undefined)?.[DOOR_PATH] ?? null,
        },
      }
    })
    const allScenariosPass = scenarios.every((s) => s.pass)
    const pass = allScenariosPass && libraryFailures.length === 0
    const verdictFailures = [
      ...libraryFailures.map((f) => f.message),
      ...scenarios.filter((s) => !s.pass).map((s) =>
        s.expected === 'fail'
          ? `scenario ${s.id}: negative case was NOT detected (expected localized ${PAIR_SCENARIOS.find((p) => p.id === s.id)?.requiredFailureKind} failure) — silent pass is a harness failure`
          : `scenario ${s.id}: ${s.failures[0]?.message ?? 'model missing from Godot report'}`),
    ]
    const report: Record<string, unknown> = {
      mode: 'pair',
      status: pass ? 'pass' : 'fail',
      engineVersion,
      importerProfile: PAIR_IMPORTER_PROFILE,
      library: observed.library ?? null,
      scenarios,
      verdict: { pass, failures: verdictFailures },
    }
    return { exitCode: pass ? EXIT_CODES.OK : EXIT_CODES.COMPARE_FAIL, report, keptStage }
  } finally {
    if (!options.keep) {
      rmSync(stage, { recursive: true, force: true })
    }
  }
}

export async function runRoundtrip(
  options: RoundtripOptions,
  deps: RoundtripDeps,
): Promise<RoundtripOutcome> {
  const modeError = validateModeFlags(options)
  if (modeError !== null) {
    return { exitCode: EXIT_CODES.USAGE_ENV, error: modeError }
  }
  if (options.pair === true) {
    return runPairRoundtrip(options, deps)
  }
  const wantsDirect = options.direct === true || options.lit === true
  if (wantsDirect && options.documentOverride !== undefined) {
    return { exitCode: EXIT_CODES.USAGE_ENV, error: '--direct/--lit cannot be combined with a document override (no outbound file to stage)' }
  }
  let expectation: unknown
  if (options.expect !== null && options.expect !== undefined) {
    const loaded = loadExpectation(options.expect)
    if (!loaded.ok) {
      return { exitCode: EXIT_CODES.USAGE_ENV, error: loaded.error }
    }
    expectation = loaded.expectation
  }

  // --lit without --input defaults to the shipped synthetic fixture.
  const effectiveInput =
    options.lit === true && options.input === null && options.documentOverride === undefined
      ? DEFAULT_LIT_INPUT
      : options.input
  const preparedResult =
    options.documentOverride !== undefined
      ? {
          ok: true as const,
          prepared: {
            document: roundTripDocument(options.documentOverride),
            kind: 'synthetic-vehicle' as const,
          },
        }
      : wantsDirect
        ? prepareDirect(effectiveInput ?? DEFAULT_LIT_INPUT)
        : effectiveInput === null
          ? { ok: true as const, prepared: await prepareSynthetic() }
          : await prepareInput(effectiveInput)
  if (!preparedResult.ok) {
    return { exitCode: preparedResult.exitCode, error: preparedResult.error }
  }
  const prepared = preparedResult.prepared
  const { document, kind, basename: inputBasename } = prepared
  const isDirect = prepared.direct === true
  const stagedBasename = isDirect ? (inputBasename ?? 'model.glb') : 'model.glb'
  const wantNormals = options.normals === true || options.lit === true || isDirect

  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-roundtrip-'))
  const keptStage = options.keep ? stage : undefined
  try {
    writeFileSync(join(stage, 'project.godot'), options.lit === true ? PROJECT_GODOT_LIT : PROJECT_GODOT)
    const reportScript = readFileSync(join(SCRIPT_DIR, 'report.gd'))
    writeFileSync(join(stage, 'report.gd'), reportScript)
    if (options.lit === true) {
      writeFileSync(join(stage, 'lit.gd'), readFileSync(join(SCRIPT_DIR, 'lit.gd')))
    }
    if (isDirect) {
      for (const file of prepared.stagedFiles ?? []) {
        writeFileSync(join(stage, file.name), file.bytes)
      }
    } else {
      const glbBytes = await exportProjectGlb(document as ProjectDocument, { mode: 'model-only' })
      writeFileSync(join(stage, 'model.glb'), new Uint8Array(glbBytes))
    }

    const versionResult = deps.runCommand(deps.godotBin, ['--version'])
    const engineVersion = versionResult.status === 0 ? parseEngineVersion(versionResult.stdout) : null
    if (engineVersion === null) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot --version failed: ${(versionResult.stderr || versionResult.stdout).trim().split('\n')[0] ?? 'unknown error'}`,
      }
    }

    const importResult = deps.runCommand(deps.godotBin, [
      '--headless', '--editor', '--import', '--path', stage,
    ])
    if (importResult.status !== 0) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot editor import failed (exit ${importResult.status}): ${importResult.stderr.trim().split('\n').slice(-1)[0] ?? ''}`,
      }
    }

    const reportResult = deps.runCommand(deps.godotBin, [
      '--headless', '--path', stage, '--script', 'report.gd', '--', stagedBasename,
    ])
    const godotReport = reportResult.status === 0 ? parseGodotReport(reportResult.stdout) : null
    if (godotReport === null) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot report script refused (exit ${reportResult.status}): ${(reportResult.stderr || reportResult.stdout).trim().split('\n').slice(-1)[0] ?? 'no report'}`,
      }
    }

    const source = isDirect && prepared.sourceCounts !== undefined
      ? {
          meshes: prepared.sourceCounts.meshes,
          primitives: prepared.sourceCounts.primitives,
          triangles: prepared.sourceCounts.triangles,
          materials: prepared.sourceCounts.materials,
          swatches: prepared.sourceCounts.swatches,
        }
      : (() => {
          const counts = countModelExport(document as ProjectDocument)
          return {
            meshes: counts.meshes,
            primitives: counts.primitives,
            triangles: counts.triangles,
            materials: counts.materials,
            swatches: sourceSwatches(document as ProjectDocument),
          }
        })()
    const godot = {
      meshes: godotReport.meshes,
      surfaces: godotReport.surfaces,
      triangles: godotReport.triangles,
      aabb: godotReport.aabb,
      swatches: godotReport.swatches ?? [],
      nodes: godotReport.nodes ?? [],
      surfaceMaterials: godotReport.surfaceMaterials ?? [],
    }
    const failures = compareReports({ source, godot, syntheticChair: kind === 'synthetic-chair' })
    let driftFailures: { kind: string; path: string; message: string }[] = []
    if (expectation !== undefined) {
      driftFailures = evaluateExpectations(expectation, {
        nodes: godot.nodes,
        surfaces: godot.surfaceMaterials.map((material: unknown) => ({ material })),
      })
      failures.push(...driftFailures.map((f) => f.message))
    }

    // --- 7t3.9 normal-state reporting (new modes only; legacy shape kept) ---
    const surfaceNormals: Record<string, unknown>[] = godotReport.surfaceNormals ?? []
    let normalsSection: Record<string, unknown> | undefined
    if (wantNormals) {
      const expected = isDirect
        ? (prepared.sourceCounts?.normalBindings ?? []).map((b) => ({
            material: b.material,
            scale: b.scale,
            hasTangent: b.hasTangent,
            unshaded: b.unshaded ?? false,
            textureSize: b.textureSize ?? undefined,
          }))
        : []
      const normalFailures = compareNormalState(expected, surfaceNormals)
      failures.push(...normalFailures.map((f: { message: string }) => f.message))
      normalsSection = {
        pass: normalFailures.length === 0,
        failures: normalFailures,
        summary: summarizeSurfaceNormals(surfaceNormals),
        surfaces: surfaceNormals,
        renderer: godotReport.renderer ?? null,
        importer: godotReport.importer ?? {},
      }
      Object.assign(godot, { surfaceNormals })
    }

    // --- 7t3.9 directional lighting fixture ---
    let litSection: Record<string, unknown> | undefined
    if (options.lit === true) {
      litSection = runLitScenario({
        deps,
        stage,
        stagedBasename,
        spec: options.litSpec,
        capturesDir: options.captures ?? null,
      })
      failures.push(...((litSection.failures as string[]) ?? []))
    }

    const report: Record<string, unknown> = {
      engineVersion,
      input:
        kind === 'gltf'
          ? { kind, path: inputBasename, ...(isDirect ? { mode: 'direct' as const } : {}) }
          : { kind },
      source,
      godot,
      verdict: { pass: failures.length === 0, failures },
      ...(expectation === undefined
        ? {}
        : {
            expectations: {
              pass: driftFailures.length === 0,
              failures: driftFailures,
            },
          }),
      ...(normalsSection === undefined ? {} : { normals: normalsSection }),
      ...(litSection === undefined ? {} : { lit: litSection }),
    }
    return {
      exitCode: failures.length === 0 ? EXIT_CODES.OK : EXIT_CODES.COMPARE_FAIL,
      report,
      keptStage,
    }
  } finally {
    if (!options.keep) {
      rmSync(stage, { recursive: true, force: true })
    }
  }
}

// --- Minimal DOM stubs so GLTFExporter/GLTFLoader run under plain node ---

class StubImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}

class StubCanvasContext {
  private image: StubImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: StubImageData): void {
    this.image = image
  }
  drawImage(): void {}
  encode(): Uint8Array {
    if (this.image === null) throw new Error('stub canvas has no image')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class StubCanvas {
  width = 1
  height = 1
  private readonly context = new StubCanvasContext()
  getContext(): StubCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class StubFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

/** Install minimal DOM globals (FileReader/canvas) GLTFExporter needs under node. */
export function installDomStubs(): void {
  const globals = globalThis as Record<string, unknown>
  globals.self ??= globalThis
  globals.FileReader ??= StubFileReader
  globals.ImageData ??= StubImageData
  globals.document ??= {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected DOM element "${tag}"`)
      return new StubCanvas()
    },
  }
  globals.createImageBitmap ??= async () => ({ width: 1, height: 1, close: () => {} })
}

// --- CLI entry (main.mjs bootstraps this file under tsx) ---

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2))
  if (!parsed.ok) {
    console.error(`error: ${parsed.error}\n\n${usageText()}`)
    process.exitCode = EXIT_CODES.USAGE_ENV
    return
  }
  if (parsed.options.help) {
    console.log(usageText())
    return
  }

  const { spawnSync } = await import('node:child_process')
  const godotBin = discoverGodot({
    flag: parsed.options.godot,
    envBin: process.env.GODOT_BIN ?? null,
    platform: process.platform,
    pathExists: (candidate: string) => existsSync(candidate),
    commandExists: (command: string) =>
      spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' }).status === 0,
  })
  if (godotBin === null) {
    if (parsed.options.pair === true) {
      const report = {
        mode: 'pair',
        status: 'unavailable',
        engineVersion: null,
        importerProfile: PAIR_IMPORTER_PROFILE,
        scenarios: [],
        library: null,
        verdict: { pass: false, failures: ['godot executable not found (pass --godot <path>, set GODOT_BIN, install /Applications/Godot.app, or put godot on PATH)'] },
      }
      console.log(JSON.stringify(report, null, 2))
      if (parsed.options.out !== null) {
        writeFileSync(parsed.options.out, `${JSON.stringify(report, null, 2)}\n`)
      }
    }
    console.error(
      'error: Godot executable not found (pass --godot <path>, set GODOT_BIN, install /Applications/Godot.app, or put godot on PATH)',
    )
    process.exitCode = EXIT_CODES.USAGE_ENV
    return
  }

  installDomStubs()
  const outcome = await runRoundtrip(parsed.options, {
    godotBin,
    runCommand: createSystemRunner(),
  })
  if (outcome.report !== undefined) {
    const text = JSON.stringify(outcome.report, null, 2)
    console.log(text)
    if (parsed.options.out !== null) {
      writeFileSync(parsed.options.out, `${text}\n`)
    }
  }
  if (outcome.error !== undefined) {
    console.error(`error: ${outcome.error}`)
  }
  if (outcome.keptStage !== undefined) {
    console.error(`kept stage: ${outcome.keptStage}`)
  }
  process.exitCode = outcome.exitCode
}

const entryPoint = process.argv[1]
if (entryPoint !== undefined && resolve(entryPoint) === fileURLToPath(import.meta.url)) {
  void main()
}
