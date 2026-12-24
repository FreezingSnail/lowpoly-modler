/**
 * Stage-model orchestration (W2): read a saved native `.lowpoly`
 * (production decode/validation), export it model-only through the
 * existing serializer, count the DECODED GLB, and stage the receipt v1
 * trio (source.lowpoly, model.glb, receipt.json) under a fresh output
 * directory. Everything is validated before anything is written; writes
 * are per-file temp-then-rename, receipt last, with partial cleanup.
 *
 * Receipt v1 fields are exactly: version, mode, exporterVersion,
 * source {sha256, byteLength}, model {sha256, byteLength},
 * counts {meshes, primitives, triangles, materials, textures}.
 * No timestamps, paths or gameplay ids ever enter the receipt.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeProjectArchive } from '../../src/storage/projectArchive'
import { exportProjectGlb } from '../../src/export/exportGlb'
import { installDomStubs } from '../godot-roundtrip/pipeline.ts'
// @ts-expect-error plain-JS planner has no declarations
import { EXIT_CODES, parseArgs, usageText } from './planner.mjs'

export interface ModelCounts {
  meshes: number
  primitives: number
  triangles: number
  materials: number
  textures: number
}

export interface ReceiptV1 {
  version: 1
  mode: 'model-only'
  exporterVersion: string
  source: { sha256: string; byteLength: number }
  model: { sha256: string; byteLength: number }
  counts: ModelCounts
}

export interface StageOptions {
  input: string
  out: string
}

export interface StageDeps {
  /** Test injection: model-only exporter (defaults to exportProjectGlb). */
  exportModel?: (
    document: ReturnType<typeof decodeProjectArchive>,
  ) => Promise<Uint8Array>
}

export interface StageOutcome {
  exitCode: number
  receipt?: ReceiptV1
  error?: string
}

const STAGED_NAMES = ['source.lowpoly', 'model.glb', 'receipt.json'] as const

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Count a serialized GLB by decoding its JSON chunk (the receipt truth):
 * meshes = glTF meshes, primitives = Σ mesh.primitives, triangles =
 * Σ (indices ?? POSITION).count / 3, materials = glTF materials length,
 * textures = unique glTF texture entries length.
 */
export function countGlbModel(bytes: Uint8Array): ModelCounts {
  if (bytes.byteLength < 20) {
    throw new Error('GLB is too short to contain a JSON chunk.')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (magic !== 'glTF') {
    throw new Error('GLB magic is not "glTF".')
  }
  const jsonLength = view.getUint32(12, true)
  const jsonType = String.fromCharCode(bytes[16], bytes[17], bytes[18], bytes[19])
  if (jsonType !== 'JSON' || 20 + jsonLength > bytes.byteLength) {
    throw new Error('GLB JSON chunk is missing or truncated.')
  }
  const json = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)),
  ) as {
    meshes?: { primitives?: Record<string, unknown>[] }[]
    materials?: unknown[]
    textures?: unknown[]
    accessors?: { count?: number }[]
  }
  const accessors = json.accessors ?? []
  let primitives = 0
  let triangles = 0
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      primitives += 1
      const indices = primitive['indices']
      const attributes = primitive['attributes'] as
        | { POSITION?: number }
        | undefined
      const accessorIndex =
        typeof indices === 'number' ? indices : attributes?.POSITION
      const count =
        accessorIndex === undefined ? undefined : accessors[accessorIndex]?.count
      if (count === undefined) {
        throw new Error('GLB primitive references a missing accessor count.')
      }
      triangles += count / 3
    }
  }
  if (!Number.isInteger(triangles)) {
    throw new Error('GLB triangle counts are not whole triangles.')
  }
  return {
    meshes: (json.meshes ?? []).length,
    primitives,
    triangles,
    materials: (json.materials ?? []).length,
    textures: (json.textures ?? []).length,
  }
}

export function buildReceipt(args: {
  sourceBytes: Uint8Array
  modelBytes: Uint8Array
  counts: ModelCounts
  exporterVersion: string
}): ReceiptV1 {
  if (args.exporterVersion.trim().length === 0) {
    throw new Error('exporterVersion must be a nonblank string.')
  }
  // Literal construction fixes the serialized key order.
  return {
    version: 1,
    mode: 'model-only',
    exporterVersion: args.exporterVersion,
    source: {
      sha256: sha256Hex(args.sourceBytes),
      byteLength: args.sourceBytes.byteLength,
    },
    model: {
      sha256: sha256Hex(args.modelBytes),
      byteLength: args.modelBytes.byteLength,
    },
    counts: {
      meshes: args.counts.meshes,
      primitives: args.counts.primitives,
      triangles: args.counts.triangles,
      materials: args.counts.materials,
      textures: args.counts.textures,
    },
  }
}

export function serializeReceipt(receipt: ReceiptV1): string {
  return `${JSON.stringify(receipt, null, 2)}\n`
}

export type DestinationState = 'missing' | 'empty' | 'nonempty'

export function classifyDestination(outDir: string): DestinationState {
  if (!existsSync(outDir)) {
    return 'missing'
  }
  const stat = statSync(outDir)
  if (!stat.isDirectory()) {
    return 'nonempty'
  }
  return readdirSync(outDir).length === 0 ? 'empty' : 'nonempty'
}

/**
 * Remove any staged trio files; remove the directory itself only when
 * this run created it and it is now empty. Best-effort by design.
 */
export function cleanupStagedOutputs(outDir: string, createdOutDir: boolean): void {
  for (const name of STAGED_NAMES) {
    try {
      rmSync(join(outDir, name), { force: true })
    } catch {
      // best-effort cleanup
    }
  }
  if (createdOutDir) {
    try {
      if (existsSync(outDir) && readdirSync(outDir).length === 0) {
        rmdirSync(outDir)
      }
    } catch {
      // best-effort cleanup
    }
  }
}

let tempCounter = 0
function writeAtomically(outDir: string, name: string, bytes: Uint8Array): void {
  tempCounter += 1
  const tmp = join(outDir, `.tmp-${name}-${process.pid}-${tempCounter}`)
  writeFileSync(tmp, bytes)
  renameSync(tmp, join(outDir, name))
}

function readExporterVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(
      readFileSync(join(here, '..', '..', 'package.json'), 'utf8'),
    ) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.trim().length > 0
      ? pkg.version
      : 'unknown'
  } catch {
    return 'unknown'
  }
}

const sanitizedBasename = (path: string): string => basename(path)

export async function runStage(
  options: StageOptions,
  deps: StageDeps = {},
): Promise<StageOutcome> {
  const exportModel =
    deps.exportModel ??
    (async (document) =>
      new Uint8Array(await exportProjectGlb(document, { mode: 'model-only' })))

  const inputPath = resolve(options.input)
  let sourceBytes: Uint8Array
  try {
    sourceBytes = new Uint8Array(readFileSync(inputPath))
  } catch {
    return {
      exitCode: EXIT_CODES.IO,
      error: `input not readable: ${sanitizedBasename(inputPath)}`,
    }
  }

  let document: ReturnType<typeof decodeProjectArchive>
  try {
    document = decodeProjectArchive(sourceBytes)
  } catch {
    return {
      exitCode: EXIT_CODES.MALFORMED,
      error: `input is not a valid native project archive: ${sanitizedBasename(inputPath)}`,
    }
  }

  const outDir = resolve(options.out)
  const destination = classifyDestination(outDir)
  if (destination === 'nonempty') {
    return {
      exitCode: EXIT_CODES.DESTINATION,
      error: `output destination already exists and is not empty: ${options.out}`,
    }
  }

  let modelBytes: Uint8Array
  let counts: ModelCounts
  try {
    modelBytes = await exportModel(document)
    counts = countGlbModel(modelBytes)
  } catch {
    return {
      exitCode: EXIT_CODES.EXPORT_FAIL,
      error: 'model-only export failed.',
    }
  }

  const receipt = buildReceipt({
    sourceBytes,
    modelBytes,
    counts,
    exporterVersion: readExporterVersion(),
  })
  const receiptBytes = new TextEncoder().encode(serializeReceipt(receipt))

  const createdOutDir = destination === 'missing'
  try {
    mkdirSync(outDir, { recursive: true })
    writeAtomically(outDir, 'source.lowpoly', sourceBytes)
    writeAtomically(outDir, 'model.glb', modelBytes)
    writeAtomically(outDir, 'receipt.json', receiptBytes)
  } catch {
    cleanupStagedOutputs(outDir, createdOutDir)
    return {
      exitCode: EXIT_CODES.IO,
      error: `could not write staged outputs to: ${options.out}`,
    }
  }

  return { exitCode: EXIT_CODES.OK, receipt }
}

// --- CLI entry (main.mjs bootstraps this file under tsx) ---

async function main(): Promise<void> {
  if (process.argv.slice(2).some((a) => a === '--mixed' || a.startsWith('--mixed=') || a === '--verify')) {
    const { mainMixed } = await import('./mixed.ts')
    process.exitCode = await mainMixed(process.argv.slice(2))
    return
  }
  if (process.argv.slice(2).includes('--family')) {
    const { mainFamily } = await import('./family.ts')
    process.exitCode = await mainFamily(process.argv.slice(2))
    return
  }
  const parsed = parseArgs(process.argv.slice(2))
  if (!parsed.ok) {
    console.error(`error: ${parsed.error}\n\n${usageText()}`)
    process.exitCode = EXIT_CODES.USAGE
    return
  }
  if (parsed.options.help) {
    console.log(usageText())
    return
  }
  installDomStubs()
  const outcome = await runStage({
    input: parsed.options.input,
    out: parsed.options.out,
  })
  if (outcome.exitCode === EXIT_CODES.OK && outcome.receipt !== undefined) {
    const c = outcome.receipt.counts
    console.log(
      `staged model-only export: ${c.meshes} meshes, ${c.primitives} primitives, ` +
        `${c.triangles} triangles, ${c.materials} materials, ${c.textures} textures; ` +
        `source sha256 ${outcome.receipt.source.sha256.slice(0, 12)}…, ` +
        `model sha256 ${outcome.receipt.model.sha256.slice(0, 12)}…`,
    )
    console.log(`receipt: ${join(parsed.options.out, 'receipt.json')}`)
  }
  if (outcome.error !== undefined) {
    console.error(`error: ${outcome.error}`)
  }
  process.exitCode = outcome.exitCode
}

const entryPoint = process.argv[1]
if (entryPoint !== undefined && resolve(entryPoint) === fileURLToPath(import.meta.url)) {
  void main()
}
