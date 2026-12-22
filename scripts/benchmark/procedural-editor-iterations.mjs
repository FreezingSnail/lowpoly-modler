import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { deflateSync } from 'node:zlib'
import path from 'node:path'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'
import { EditorSession } from '../../src/editor/session.ts'
import { readGeneratedComponentMarker } from '../../src/editor/generatedComponent.ts'
import { encodeProjectArchive, decodeProjectArchive } from '../../src/storage/projectArchive.ts'
import { load } from '../headless/load.mjs'

const fixtures = [
  ['crate', 'scripts/headless/procedural-crate.ts'],
  ['miner', 'scripts/headless/procedural-miner.ts'],
  ['articulated-vehicle', 'scripts/headless/procedural-vehicle.ts'],
]
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const root = process.cwd()

function compile(file) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0) throw Error(`${file}: ${result.stderr.trim()}`)
  return JSON.parse(result.stdout)
}

function revisionOf(caseId, pkg) {
  const next = structuredClone(pkg)
  const targetKey = caseId === 'miner' ? 'drill-bit' : caseId === 'articulated-vehicle' ? 'rear-bed' : 'body'
  const command = next.chunks.flatMap(chunk => chunk.commands).find(item => item.partId === next.logicalIds[targetKey])
  if (!command) throw Error(`${caseId}: revision target ${targetKey} missing`)
  if (caseId === 'miner') {
    for (const vertex of command.vertices) { vertex[0] *= 1.05; vertex[1] *= 1.05 }
    for (const node of next.chunks.flatMap(chunk => chunk.commands)) {
      if (node.partId === next.logicalIds.body) {
        for (const vertex of node.vertices) vertex[2] *= 0.9
      }
      if (node.partId?.includes('-tread-')) node.position.x *= 0.95
    }
  }
  else if (caseId === 'articulated-vehicle') for (const vertex of command.vertices) vertex[2] *= 0.96
  else for (const vertex of command.vertices) vertex[0] *= 1.05
  return next
}

function faceIds(session, partId) {
  return session.committedDocument.parts.find(part => part.id === partId)?.mesh.faces.map(face => face.id) ?? []
}

function ordinaryColorEdit(api, session, partId, color) {
  const ids = faceIds(session, partId)
  return api.execute({ dslVersion: 1, baseRevision: session.revision, chunks: [{ commands: [{ type: 'recolor-faces', selector: { faceIds: ids }, color }] }] })
}

function addVehicleTrack(api, session, pkg) {
  if (pkg.modelKey !== 'articulated-vehicle') return null
  const groupId = pkg.logicalIds['front-module']
  const group = session.committedDocument.groups.find(node => node.id === groupId)
  if (!group) throw Error('vehicle animation target is missing')
  const clipId = 'benchmark-vehicle-motion'
  const result = api.execute({ dslVersion: 1, baseRevision: session.revision, chunks: [{ commands: [
    { type: 'create-clip', clipId, name: 'Benchmark articulation', endFrame: 24, loop: true },
    { type: 'set-key', clipId, nodeId: groupId, frame: 0, position: { ...group.position }, rotation: { ...group.rotation }, scale: { ...group.scale } },
    { type: 'set-key', clipId, nodeId: groupId, frame: 24, position: { x: group.position.x, y: group.position.y, z: group.position.z + 0.2 }, rotation: { ...group.rotation }, scale: { ...group.scale } },
  ] }] })
  if (!result.ok) throw Error(`vehicle animation setup failed: ${JSON.stringify(result.issues)}`)
  return structuredClone(session.committedDocument.clips)
}

export function runEditorIteration(caseId, pkg, temperature = 'cold', runIndex = 0) {
  const fingerprint = sha(Buffer.from(JSON.stringify(pkg)))
  const session = new EditorSession(load())
  const api = createLiveEditorApi({ session })
  const marker = { version: 1, modelKey: pkg.modelKey, instanceKey: pkg.instanceKey, generatorVersion: pkg.generatorVersion, packageFingerprint: fingerprint }
  const create = api.executeGeneratedComponent({ dslVersion: 1, baseRevision: session.revision, chunks: pkg.chunks }, marker, pkg.rootId, pkg)
  if (!create.ok) throw Error(`${caseId}: create failed: ${JSON.stringify(create.issues)}`)
  const animationBaseline = addVehicleTrack(api, session, pkg)
  const rootId = pkg.rootId
  const manualKey = caseId === 'articulated-vehicle' ? 'front-cab' : caseId === 'miner' ? 'cab' : 'body'
  const manualPartId = pkg.logicalIds[manualKey]
  const manualColor = [223, 38, 81, 255]
  const ordinary = ordinaryColorEdit(api, session, manualPartId, manualColor)
  if (!ordinary.ok) throw Error(`${caseId}: ordinary manual edit failed: ${JSON.stringify(ordinary.issues)}`)
  if (caseId === 'miner') {
    // Rebuild the editor from disk-format data, then update only one instance.
    const twin = JSON.parse(JSON.stringify(pkg).replaceAll(pkg.instanceKey, 'sibling-copy'))
    const other = api.executeGeneratedComponent({ dslVersion: 1, baseRevision: session.revision, chunks: twin.chunks },
      { ...marker, instanceKey: twin.instanceKey, packageFingerprint: sha(Buffer.from(JSON.stringify(twin))) },
      twin.rootId, twin)
    assert.equal(other.ok, true)
    const restored = new EditorSession(decodeProjectArchive(encodeProjectArchive(session.committedDocument)))
    return revise(caseId, pkg, restored, createLiveEditorApi({session:restored}), manualPartId, manualColor, animationBaseline, temperature, runIndex)
  }
  return revise(caseId, pkg, session, api, manualPartId, manualColor, animationBaseline, temperature, runIndex)
}

function revise(caseId, pkg, session, api, manualPartId, manualColor, animationBaseline, temperature, runIndex) {
  const rootId = pkg.rootId
  const before = structuredClone(session.committedDocument)
  const desired = revisionOf(caseId, pkg)
  const desiredFingerprint = sha(Buffer.from(JSON.stringify(desired)))
  const beforeRevision = session.revision
  const preview = api.regenerateGeneratedComponent(desired, rootId, desiredFingerprint, false)
  if (!preview.ok || session.revision !== beforeRevision) throw Error(`${caseId}: regeneration preview mutated or failed`)
  const applied = api.regenerateGeneratedComponent(desired, rootId, desiredFingerprint, true)
  if (!applied.ok || session.revision !== beforeRevision + 1) throw Error(`${caseId}: regeneration did not commit exactly once: ${JSON.stringify(applied.issues)}`)
  const after = structuredClone(session.committedDocument)
  if (caseId === 'miner') {
    const sibling = doc => [...doc.groups, ...doc.parts].filter(node => node.id.includes('sibling-copy'))
    assert.ok(sibling(before).length > 0)
    assert.deepEqual(sibling(after), sibling(before))
    for (const key of ['body', 'drill-bit', 'left-tread-0']) {
      const part = doc => doc.parts.find(node => node.id === pkg.logicalIds[key])
      assert.notDeepEqual(part(before), part(after))
    }
  }
  const preservedColor = session.committedDocument.parts.find(part => part.id === manualPartId)?.mesh.faces.map(face => face.baseColor)
  if (preservedColor?.some(color => JSON.stringify(color) !== JSON.stringify(manualColor))) throw Error(`${caseId}: manual color override was not retained`)
  const animationPreserved = animationBaseline === null || JSON.stringify(session.committedDocument.clips) === JSON.stringify(animationBaseline)
  if (!animationPreserved) throw Error(`${caseId}: authored vehicle animation changed during regeneration`)
  const generatedIds = Object.values(pkg.logicalIds).sort()
  const afterIds = [...session.committedDocument.groups, ...session.committedDocument.parts].filter(node => generatedIds.includes(node.id)).map(node => node.id).sort()
  if (JSON.stringify(generatedIds) !== JSON.stringify(afterIds)) throw Error(`${caseId}: stable node IDs changed`)
  const saveBytes = encodeProjectArchive(session.committedDocument)
  const reopened = decodeProjectArchive(saveBytes)
  if (!readGeneratedComponentMarker(reopened, rootId)) throw Error(`${caseId}: generated ownership missing after save/reopen`)
  if (animationBaseline && JSON.stringify(reopened.clips) !== JSON.stringify(animationBaseline)) throw Error(`${caseId}: vehicle animation changed after save/reopen`)
  const revision = session.revision
  if (!session.undo() || session.revision !== revision + 1) throw Error(`${caseId}: undo did not publish exactly one revision`)
  assert.deepEqual(session.committedDocument, before)
  if (!session.redo()) throw Error(`${caseId}: redo failed`)
  if (animationBaseline && JSON.stringify(session.committedDocument.clips) !== JSON.stringify(animationBaseline)) throw Error(`${caseId}: vehicle animation changed across undo/redo`)
  const noOpRevision = session.revision
  assert.deepEqual(session.committedDocument, after)
  const noOp = api.regenerateGeneratedComponent(desired, rootId, desiredFingerprint, true)
  if (!noOp.ok || session.revision !== noOpRevision) throw Error(`${caseId}: identical rerun changed history`)

  const conflictPackage = structuredClone(desired)
  const conflictCommand = conflictPackage.chunks.flatMap(chunk => chunk.commands).find(item => item.partId === manualPartId)
  conflictCommand.faces.forEach(face => { face.baseColor = [18, 205, 90, 255] })
  const conflictRevision = session.revision
  const conflictFingerprint = sha(Buffer.from(JSON.stringify(conflictPackage)))
  const conflict = api.regenerateGeneratedComponent(conflictPackage, rootId, conflictFingerprint, true)
  if (conflict.ok || session.revision !== conflictRevision) throw Error(`${caseId}: divergent color conflict was not blocked atomically`)

  return {
    caseId,
    runId: `${caseId}-local-editor-${runIndex + 1}`,
    temperature,
    provenance: 'local-editor-session',
    liveDesktop: false,
    hostEvidence: 'unavailable: no configured Codex debug or OpenCode release helper evidence captured',
    firstBuild: { commandCount: pkg.chunks.reduce((sum, chunk) => sum + chunk.commands.length, 0), packageBytes: Buffer.byteLength(JSON.stringify(pkg)), zlibBytes: deflateSync(Buffer.from(JSON.stringify(pkg))).length, base64Bytes: Buffer.byteLength(deflateSync(Buffer.from(JSON.stringify(pkg))).toString('base64')), nativeBatchRequestBytes: Buffer.byteLength(JSON.stringify({ dslVersion: 1, baseRevision: 0, chunks: pkg.chunks })), createRevision: 1 },
    revision: { packageBytes: Buffer.byteLength(JSON.stringify(desired)), nativeBatchRequestBytes: Buffer.byteLength(JSON.stringify({ dslVersion: 1, baseRevision: beforeRevision, chunks: desired.chunks })), previewReadOnly: true, appliedOnce: true, preservedManualColor: true, stableNodeIds: true, savedAndReopened: true, undoRedo: true, identicalRerunNoOp: true, divergentConflictBlocked: true, vehicleAnimationPreserved: animationBaseline ? animationPreserved : null, siblingIsolation: caseId === "miner" ? true : null, conflictIssueCount: conflict.issues?.length ?? 0 },
    measured: { localApiCalls: animationBaseline || caseId === "miner" ? 7 : 6, modelTokens: null, wallClockMs: null, timeToPreviewMs: null, uiStallMs: null, memoryBytes: null, liveCalls: null, reason: 'provider usage, desktop timing and resource telemetry are unavailable in this offline runner' },
  }
}

export async function runAllEditorIterations(outputPath) {
  const runs = []
  for (const [caseId, file] of fixtures) {
    const pkg = compile(file)
    for (let index = 0; index < 6; index++) runs.push(runEditorIteration(caseId, pkg, index === 0 ? 'cold' : 'warm', index))
  }
  const report = { schemaVersion: 1, kind: 'procedural-local-editor-iteration-report', generatedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, architecture: process.arch }, unsupported: ['provider token counts', 'real compact-agent authoring', 'matched rendered preview quality', 'desktop preview latency', 'UI stalls and memory', 'Codex debug host', 'OpenCode release host'], runs }
  if (outputPath) {
    const destination = path.resolve(outputPath)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  }
  return report
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const output = process.argv[2] ?? 'evidence/procedural-authoring/local-editor-iterations.json'
  const report = await runAllEditorIterations(output)
  process.stdout.write(`${path.resolve(output)}\n${report.runs.map(run => `${run.runId} (${run.temperature}): local EditorSession first build + revision passed; host evidence unavailable`).join('\n')}\n`)
}
