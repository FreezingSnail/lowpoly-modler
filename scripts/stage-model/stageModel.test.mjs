/**
 * stage-model CLI (W2): receipt v1 staging of a native source + model-only
 * GLB export. Pure planner/receipt/count tests plus spawned-CLI
 * integration in temp dirs (mirrors godot-roundtrip staging conventions).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { EXIT_CODES, parseArgs, usageText } from './planner.mjs'
import {
  buildReceipt,
  classifyDestination,
  cleanupStagedOutputs,
  countGlbModel,
  runStage,
  serializeReceipt,
  sha256Hex,
} from './pipeline.ts'
import { createSampleDocument } from '../../src/editor/document.fixtures.ts'
import { encodeProjectArchive } from '../../src/storage/projectArchive.ts'
import { countModelExport } from '../../src/export/exportGlb.ts'
import { installDomStubs } from '../godot-roundtrip/pipeline.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const mainMjs = join(here, 'main.mjs')

const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `lowpoly-stage-model-${label}-`))
  tempDirs.push(dir)
  return dir
}

beforeAll(() => {
  installDomStubs()
})

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function runCli(args) {
  return spawnSync('node', [mainMjs, ...args], { encoding: 'utf8' })
}

/** Minimal hand-built GLB: 2 meshes (2+1 primitives), idx 6 + non-idx 9. */
function syntheticGlb() {
  const json = {
    asset: { version: '2.0' },
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 1 } },
          { indices: 0 },
        ],
      },
      { primitives: [{ indices: 0, attributes: { POSITION: 1 } }] },
    ],
    accessors: [
      { count: 6 },
      { count: 9 },
    ],
    materials: [{ name: 'A' }],
    textures: [{ source: 0 }, { source: 0 }],
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const binBytes = new Uint8Array(0)
  const total =
    12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength
  const bytes = new Uint8Array(total)
  const view = new DataView(bytes.buffer)
  bytes.set(new TextEncoder().encode('glTF'), 0)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonBytes.byteLength, true)
  bytes.set(new TextEncoder().encode('JSON'), 16)
  bytes.set(jsonBytes, 20)
  view.setUint32(20 + jsonBytes.byteLength, binBytes.byteLength, true)
  bytes.set(new TextEncoder().encode('BIN\0'), 24 + jsonBytes.byteLength)
  return bytes
}

describe('planner', () => {
  it('parses positional input + --out (+ = and -h forms)', () => {
    expect(parseArgs(['in.lowpoly', '--out', 'out'])).toEqual({
      ok: true,
      options: { input: 'in.lowpoly', out: 'out', help: false },
    })
    expect(parseArgs(['--out=out', 'in.lowpoly']).options.out).toBe('out')
    expect(parseArgs(['--help']).options.help).toBe(true)
  })

  it('rejects missing input/out and unknown flags', () => {
    expect(parseArgs([]).ok).toBe(false)
    expect(parseArgs(['--out', 'x']).ok).toBe(false)
    expect(parseArgs(['in.lowpoly']).ok).toBe(false)
    expect(parseArgs(['in.lowpoly', '--out']).ok).toBe(false)
    expect(parseArgs(['in.lowpoly', '--out', 'x', 'extra']).ok).toBe(false)
    expect(parseArgs(['in.lowpoly', '--bogus', '--out', 'x']).ok).toBe(false)
    expect(usageText()).toContain('stage-model <input.lowpoly> --out <dir>')
  })

  it('defines the documented exit codes', () => {
    expect(EXIT_CODES).toEqual({
      OK: 0,
      IO: 1,
      USAGE: 2,
      MALFORMED: 3,
      DESTINATION: 4,
      EXPORT_FAIL: 5,
    })
  })
})

describe('receipt + hashing + GLB counts', () => {
  it('sha256Hex matches known vectors', () => {
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('counts decoded GLB: meshes/primitives/triangles/materials/textures', () => {
    expect(countGlbModel(syntheticGlb())).toEqual({
      meshes: 2,
      primitives: 3,
      triangles: 7,
      materials: 1,
      textures: 2,
    })
    expect(() => countGlbModel(new Uint8Array([1, 2, 3]))).toThrow()
  })

  it('builds receipt v1 in fixed field order with no paths or timestamps', () => {
    const source = new TextEncoder().encode('archive-bytes')
    const model = syntheticGlb()
    const receipt = buildReceipt({
      sourceBytes: source,
      modelBytes: model,
      counts: countGlbModel(model),
      exporterVersion: '9.9.9-test',
    })
    expect(Object.keys(receipt)).toEqual([
      'version', 'mode', 'exporterVersion', 'source', 'model', 'counts',
    ])
    expect(receipt.version).toBe(1)
    expect(receipt.mode).toBe('model-only')
    expect(receipt.exporterVersion).toBe('9.9.9-test')
    expect(receipt.source).toEqual({
      sha256: sha256(source),
      byteLength: source.byteLength,
    })
    expect(receipt.model).toEqual({
      sha256: sha256(model),
      byteLength: model.byteLength,
    })
    expect(Object.keys(receipt.counts)).toEqual([
      'meshes', 'primitives', 'triangles', 'materials', 'textures',
    ])
    const text = serializeReceipt(receipt)
    expect(text.endsWith('\n')).toBe(true)
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    expect(text).not.toContain('/')
    expect(JSON.parse(text)).toEqual(receipt)
  })

  it('classifies destination missing/empty/nonempty/file', () => {
    const base = makeTempDir('classify')
    const missing = join(base, 'missing')
    const empty = join(base, 'empty')
    const nonempty = join(base, 'nonempty')
    const file = join(base, 'afile')
    writeFileSync(file, 'x')
    mkdirSync(empty)
    mkdirSync(nonempty)
    writeFileSync(join(nonempty, 'sentinel.txt'), 'keep me')
    expect(classifyDestination(missing)).toBe('missing')
    expect(classifyDestination(empty)).toBe('empty')
    expect(classifyDestination(nonempty)).toBe('nonempty')
    expect(classifyDestination(file)).toBe('nonempty')
  })

  it('cleanup removes the trio and the CLI-created dir only when empty', () => {
    const base = makeTempDir('cleanup')
    const created = join(base, 'created')
    mkdirSync(created)
    for (const name of ['source.lowpoly', 'model.glb', 'receipt.json']) {
      writeFileSync(join(created, name), name)
    }
    cleanupStagedOutputs(created, true)
    expect(existsSync(created)).toBe(false)

    const preexisting = join(base, 'preexisting')
    mkdirSync(preexisting)
    writeFileSync(join(preexisting, 'model.glb'), 'partial')
    cleanupStagedOutputs(preexisting, false)
    expect(readdirSync(preexisting)).toEqual([])
    expect(existsSync(preexisting)).toBe(true)
  })
})

describe('runStage in-process failures', () => {
  it('maps exporter failure to EXPORT_FAIL with no outputs', async () => {
    const base = makeTempDir('exportfail')
    const input = join(base, 'in.lowpoly')
    writeFileSync(input, encodeProjectArchive(createSampleDocument()))
    const out = join(base, 'out')
    const outcome = await runStage(
      { input, out },
      {
        exportModel: async () => {
          throw new Error('boom /secret/path')
        },
      },
    )
    expect(outcome.exitCode).toBe(EXIT_CODES.EXPORT_FAIL)
    expect(existsSync(out)).toBe(false)
    expect(outcome.error).not.toContain('/secret/path')
  })
})

describe('CLI integration', () => {
  function texturedInput(dir) {
    const doc = createSampleDocument()
    const bytes = encodeProjectArchive(doc)
    const input = join(dir, 'chair.lowpoly')
    writeFileSync(input, bytes)
    return { doc, bytes, input }
  }

  it('stages byte-identical artifacts twice with a truthful receipt', () => {
    const dir = makeTempDir('demo')
    const { doc, bytes, input } = texturedInput(dir)
    const out1 = join(dir, 'stage1')
    const out2 = join(dir, 'stage2')

    const run1 = runCli([input, '--out', out1])
    expect(run1.status, run1.stderr).toBe(0)
    const run2 = runCli([input, '--out', out2])
    expect(run2.status, run2.stderr).toBe(0)

    const names = ['source.lowpoly', 'model.glb', 'receipt.json']
    for (const name of names) {
      const a = readFileSync(join(out1, name))
      const b = readFileSync(join(out2, name))
      expect(sha256(a)).toBe(sha256(b))
      expect(a.equals(b)).toBe(true)
    }
    // Source copied byte-exactly; input untouched.
    expect(readFileSync(join(out1, 'source.lowpoly')).equals(bytes)).toBe(true)
    expect(readFileSync(input).equals(bytes)).toBe(true)

    const receipt = JSON.parse(readFileSync(join(out1, 'receipt.json'), 'utf8'))
    const modelBytes = readFileSync(join(out1, 'model.glb'))
    expect(receipt.source.sha256).toBe(sha256(bytes))
    expect(receipt.model.sha256).toBe(sha256(modelBytes))
    expect(receipt.model.byteLength).toBe(modelBytes.byteLength)
    expect(receipt.counts).toEqual(countGlbModel(new Uint8Array(modelBytes)))
    // Cross-check against the document-derived counter where they agree:
    // triangles must match exactly; GLB may merge/split meshes/materials.
    expect(receipt.counts.triangles).toBe(countModelExport(doc).triangles)
    expect(receipt.exporterVersion).toBeTruthy()
    const receiptText = readFileSync(join(out1, 'receipt.json'), 'utf8')
    expect(receiptText).not.toContain(dir)
    expect(receiptText).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    expect(run1.stdout).toContain('model-only')
  })

  it('rejects malformed archive: exit 3, no output dir, input untouched', () => {
    const dir = makeTempDir('malformed')
    const good = encodeProjectArchive(createSampleDocument())
    const truncated = good.subarray(0, Math.floor(good.byteLength / 2))
    const input = join(dir, 'bad.lowpoly')
    writeFileSync(input, truncated)
    const before = sha256(readFileSync(input))
    const out = join(dir, 'out')
    const run = runCli([input, '--out', out])
    expect(run.status).toBe(EXIT_CODES.MALFORMED)
    expect(existsSync(out)).toBe(false)
    expect(sha256(readFileSync(input))).toBe(before)
  })

  it('rejects an existing nonempty destination, sentinel untouched', () => {
    const dir = makeTempDir('occupied')
    const { input } = texturedInput(dir)
    const out = join(dir, 'out')
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'sentinel.txt'), 'keep me')
    const run = runCli([input, '--out', out])
    expect(run.status).toBe(EXIT_CODES.DESTINATION)
    expect(readFileSync(join(out, 'sentinel.txt'), 'utf8')).toBe('keep me')
    expect(readdirSync(out)).toEqual(['sentinel.txt'])
  })

  it('missing input and missing args fail without creating anything', () => {
    const dir = makeTempDir('missing')
    const out = join(dir, 'out')
    const missing = runCli([join(dir, 'nope.lowpoly'), '--out', out])
    expect(missing.status).toBe(EXIT_CODES.IO)
    expect(existsSync(out)).toBe(false)

    const usage = runCli([])
    expect(usage.status).toBe(EXIT_CODES.USAGE)
    expect(usage.stderr).toContain('usage:')
    const help = runCli(['--help'])
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('stage-model <input.lowpoly> --out <dir>')
  })
})
