import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { deflateSync } from 'node:zlib'
import path from 'node:path'

const cases = [
  ['crate', 'scripts/headless/procedural-crate.ts'],
  ['miner', 'scripts/headless/procedural-miner.ts'],
  ['articulated-vehicle', 'scripts/headless/procedural-vehicle.ts'],
]
const sha = value => createHash('sha256').update(value).digest('hex')
const root = process.cwd()
const outputDir = path.resolve(process.argv[2] ?? 'evidence/procedural-authoring/offline')
await mkdir(outputDir, { recursive: true })

function compile(file) {
  const started = performance.now()
  const result = spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  const elapsedMs = performance.now() - started
  if (result.status !== 0) throw Error(`${file}: fixture compiler failed: ${result.stderr.trim()}`)
  const artifact = JSON.parse(result.stdout)
  const commands = artifact.chunks.flatMap(chunk => chunk.commands)
  const nativePreflight = preflight(artifact)
  return { artifact, commands, elapsedMs, sourceBytes: awaitImportSourceCache.get(file).byteLength, nativePreflight }
}

function preflight(artifact) {
  const preflight = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/headless/procedural-preflight.ts'], { cwd: root, input: JSON.stringify(artifact), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (preflight.status !== 0) throw Error(`native preflight runner failed: ${preflight.stderr.trim()}`)
  const nativePreflight = JSON.parse(preflight.stdout)
  if (!nativePreflight.ok) throw Error(`native preflight rejected fixture: ${JSON.stringify(nativePreflight.issues)}`)
  return nativePreflight
}

function revise(caseId, source) {
  const artifact = structuredClone(source)
  const commands = artifact.chunks.flatMap(chunk => chunk.commands)
  const changed = commands.find(command => command.type === 'add-mesh' && command.partId.includes(caseId === 'miner' ? 'drill-bit' : caseId === 'articulated-vehicle' ? 'rear-bed' : 'body'))
  if (!changed) throw Error(`${caseId}: fixture revision target missing`)
  if (caseId === 'miner') for (const vertex of changed.vertices) { vertex[0] *= 1.05; vertex[1] *= 1.05 }
  else if (caseId === 'articulated-vehicle') for (const vertex of changed.vertices) vertex[2] *= 1.04
  else changed.faces.forEach(face => { face.baseColor = [face.baseColor?.[0] ?? 100, 82, 58, 255] })
  return artifact
}

const awaitImportSourceCache = new Map()
for (const [, file] of cases) {
  awaitImportSourceCache.set(file, await readFile(path.resolve(file)))
}
const report = { schemaVersion: 1, kind: 'procedural-offline-compile-baseline', generatedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, architecture: process.arch }, caveat: 'Offline local compile and native preflight only. Native batch bytes are a deterministic direct-command request baseline; this is not an ordinary agent/MCP run. No model/token usage, visual quality, live transport, UI stalls, memory, undo, or save/reopen evidence is measured.', cases: [] }
for (const [caseId, file] of cases) {
  const firstBuildRuns = [], revisionRuns = []
  let baseline
  for (let i = 0; i < 6; i++) {
    const { artifact, commands, elapsedMs, sourceBytes, nativePreflight } = compile(file)
    const digest = sha(JSON.stringify(artifact))
    const compressed = deflateSync(Buffer.from(JSON.stringify(artifact)))
    if (baseline && digest !== baseline) throw Error(`${caseId}: non-deterministic package output`)
    baseline = digest
    const batchBytes = Buffer.byteLength(JSON.stringify({ dslVersion: 1, baseRevision: 0, chunks: artifact.chunks }))
    firstBuildRuns.push({ temperature: i === 0 ? 'cold' : 'warm', elapsedMs, packageBytes: Buffer.byteLength(JSON.stringify(artifact)), zlibBytes: compressed.length, base64Bytes: Buffer.byteLength(compressed.toString('base64')), nativeBatchRequestBytes: batchBytes, sourceBytes, commandCount: commands.length, chunkCount: artifact.chunks.length, faceCount: commands.reduce((n, c) => n + (c.type === 'add-mesh' ? c.faces.length : 0), 0), nativePreflight: { ok: nativePreflight.ok, commandCount: nativePreflight.commandCount, revision: nativePreflight.revision }, packageDigest: digest })
    const revisionStarted = performance.now()
    const revision = revise(caseId, artifact)
    const revisionCommands = revision.chunks.flatMap(chunk => chunk.commands)
    const revisionPreflight = preflight(revision)
    const revisionBytes = Buffer.byteLength(JSON.stringify(revision))
    const revisionCompressed = deflateSync(Buffer.from(JSON.stringify(revision)))
    const revisionBatchBytes = Buffer.byteLength(JSON.stringify({ dslVersion: 1, baseRevision: 0, chunks: revision.chunks }))
    revisionRuns.push({ temperature: i === 0 ? 'cold' : 'warm', elapsedMs: performance.now() - revisionStarted, packageBytes: revisionBytes, zlibBytes: revisionCompressed.length, base64Bytes: Buffer.byteLength(revisionCompressed.toString('base64')), nativeBatchRequestBytes: revisionBatchBytes, changedCommandCount: revisionCommands.length, nativePreflight: { ok: revisionPreflight.ok, commandCount: revisionPreflight.commandCount }, packageDigest: sha(JSON.stringify(revision)) })
  }
  report.cases.push({ caseId, fixture: file, deterministic: true, revisionMethod: 'offline fixture mutation followed by native generated preflight; not a live A9/A10 regeneration run', firstBuildRuns, revisionRuns })
}
const destination = path.join(outputDir, 'compile-baseline.json')
await writeFile(destination, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
process.stdout.write(`${destination}\n`)
