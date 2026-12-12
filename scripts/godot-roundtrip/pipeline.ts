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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encode as encodePng } from 'fast-png'
import { createGroup, createIdentityTransform, createProject, type ProjectDocument, type Rgba } from '../../src/editor/document'
import { createPrimitivePart } from '../../src/editor/primitives'
import { derivePartGeometry } from '../../src/viewport/meshGeometry'
import { countModelExport, exportProjectGlb } from '../../src/export/exportGlb'
import { appendImportedModel, importModelFiles, type GltfImportFile } from '../../src/import/modelImport'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive'
// @ts-expect-error plain-JS modules have no declarations
import { compareReports, evaluateExpectations } from './compare.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { discoverGodot, EXIT_CODES, gltfCompanionNames, parseArgs, usageText, validateExpectation } from './planner.mjs'
// @ts-expect-error plain-JS modules have no declarations
import { createSystemRunner, parseEngineVersion, parseGodotReport } from './runner.mjs'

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
  document: ProjectDocument
  kind: 'synthetic-chair' | 'synthetic-vehicle' | 'gltf'
  basename?: string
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
  const absolute = resolve(inputPath)
  const ext = extname(absolute).toLowerCase()
  if (ext !== '.glb' && ext !== '.gltf') {
    return { ok: false, exitCode: EXIT_CODES.USAGE_ENV, error: `unsupported input extension "${ext}" (expected .glb or .gltf)` }
  }
  if (!existsSync(absolute)) {
    return { ok: false, exitCode: EXIT_CODES.USAGE_ENV, error: `input not found: ${basename(absolute)}` }
  }

  const files: GltfImportFile[] = []
  files.push(nodeFile(basename(absolute), new Uint8Array(readFileSync(absolute))))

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
      files.push(nodeFile(basename(uri), new Uint8Array(readFileSync(companionPath))))
    }
  }

  const imported = await importModelFiles(files, { idPrefix: 'godot-roundtrip-import' })
  if (!imported.ok) {
    const detail = imported.errors.map((e) => e.message).join('; ')
    return { ok: false, exitCode: EXIT_CODES.IMPORT_FAIL, error: `Modler import refused: ${detail}` }
  }
  const base = createProject({ id: 'godot-roundtrip-import', name: 'Godot roundtrip import' })
  const document = roundTripDocument(appendImportedModel(base, imported.model))
  return { ok: true, prepared: { document, kind: 'gltf', basename: basename(absolute) } }
}

export async function runRoundtrip(
  options: RoundtripOptions,
  deps: RoundtripDeps,
): Promise<RoundtripOutcome> {
  let expectation: unknown
  if (options.expect !== null && options.expect !== undefined) {
    const loaded = loadExpectation(options.expect)
    if (!loaded.ok) {
      return { exitCode: EXIT_CODES.USAGE_ENV, error: loaded.error }
    }
    expectation = loaded.expectation
  }

  const preparedResult =
    options.documentOverride !== undefined
      ? {
          ok: true as const,
          prepared: {
            document: roundTripDocument(options.documentOverride),
            kind: 'synthetic-vehicle' as const,
          },
        }
      : options.input === null
        ? { ok: true as const, prepared: await prepareSynthetic() }
        : await prepareInput(options.input)
  if (!preparedResult.ok) {
    return { exitCode: preparedResult.exitCode, error: preparedResult.error }
  }
  const { document, kind, basename: inputBasename } = preparedResult.prepared

  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-roundtrip-'))
  const keptStage = options.keep ? stage : undefined
  try {
    const glbBytes = await exportProjectGlb(document, { mode: 'model-only' })
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    const reportScript = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'report.gd'))
    writeFileSync(join(stage, 'report.gd'), reportScript)
    writeFileSync(join(stage, 'model.glb'), new Uint8Array(glbBytes))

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
      '--headless', '--path', stage, '--script', 'report.gd', '--', 'model.glb',
    ])
    const godotReport = reportResult.status === 0 ? parseGodotReport(reportResult.stdout) : null
    if (godotReport === null) {
      return {
        exitCode: EXIT_CODES.IMPORT_FAIL,
        error: `godot report script refused (exit ${reportResult.status}): ${(reportResult.stderr || reportResult.stdout).trim().split('\n').slice(-1)[0] ?? 'no report'}`,
      }
    }

    const counts = countModelExport(document)
    const source = {
      meshes: counts.meshes,
      primitives: counts.primitives,
      triangles: counts.triangles,
      materials: counts.materials,
      swatches: sourceSwatches(document),
    }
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
    const report: Record<string, unknown> = {
      engineVersion,
      input:
        kind === 'gltf' ? { kind, path: inputBasename } : { kind },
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
