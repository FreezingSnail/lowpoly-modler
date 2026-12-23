import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import profile from '../../docs/planning/2026-12-21-salt-widow/research/timing-profile.json'
import { createGroup, createPart, createProject, type Rgba } from '../../src/editor/document'
import { EditorSession } from '../../src/editor/session'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi'
import { createBoxMesh } from '../../src/editor/primitives'
import { validateInspectionQuery, validateEditBatch } from '../../src/scripting/editDsl'
import compact from '../../src-tauri/crates/modler-mcp/schema/compact-tools.schema.json'
import manifest from '../../package.json'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const FULL_TRACK_COUNT = 129
const FULL_TARGET_KEYS = 13219
const RUN_FULL_BENCHMARK = process.env.LOWPOLY_SALT_WIDOW === '1'

const sourceDigest = createHash('sha256')
for (const file of ['src/editor/animationEdits.ts', 'src/editor/animationPose.ts', 'src/editor/session.ts',
  'src/scripting/liveEditorApi.ts', 'src/scripting/editDsl.ts', 'src/scripting/solidPalette.ts',
  'scripts/benchmark/saltWidowD1.test.ts', 'src-tauri/crates/modler-mcp/schema/compact-tools.schema.json']) {
  sourceDigest.update(file).update(readFileSync(file))
}
const buildId = sourceDigest.digest('hex')

function pose(index: number, frame: number) {
  return { frame, rotation: identity, position: { x: index * 0.01, y: (frame % 120) / 120, z: 0 } }
}

function motionFixture(trackLimit = FULL_TRACK_COUNT) {
  const selected = profile.tracks.slice(0, trackLimit)
  const tracks = selected.map(({ index, sourceFrames }) => ({
    nodeId: `node-${index}`,
    keys: sourceFrames.map((frame) => pose(index, frame)),
  }))
  const source = { id: 'short', name: 'Short', endFrame: 120, loop: true, tracks }
  const document = createProject({
    id: 'redacted-motion-fixture', name: 'Generated motion fixture', clips: [source],
    groups: tracks.map(({ nodeId }) => createGroup({ id: nodeId, name: nodeId })),
  })
  const keysByTrack = selected.map((record, i) => {
    const frames = record.explicitTargetFrames ?? [
      ...[0, 120, 240, 360].flatMap((start) => record.sourceFrames.filter((frame) => frame < 120).map((frame) => start + frame)),
      480,
    ]
    return { nodeId: tracks[i].nodeId, index: record.index, keys: frames.map((frame) => pose(record.index, frame)) }
  })
  const create = { type: 'create-clip', clipId: 'long', name: 'Long', endFrame: 480, loop: true }
  const newCommands = [
    create,
    ...profile.partitions.map((_, partition) => ({
      type: 'repeat-node-tracks', sourceClipId: 'short', clipId: 'long', cycles: 4,
      nodeIds: selected.filter((record) => record.repeatPartition === partition).map((record) => `node-${record.index}`),
    })).filter((command) => command.nodeIds.length > 0),
    ...selected.flatMap((record) => (record.explicitTargetFrames ?? []).map((frame) => ({
      type: 'set-key', clipId: 'long', nodeId: `node-${record.index}`, ...pose(record.index, frame),
    }))),
  ]
  const baselineCommands = [create, ...keysByTrack.flatMap(({ nodeId, keys }) => keys.map((key) => ({
    type: 'set-key', clipId: 'long', nodeId, ...key,
  })))]
  return { document, newCommands, baselineCommands, sourceKeys: tracks.reduce((sum, track) => sum + track.keys.length, 0) }
}

function chunked(commands: unknown[]) {
  const chunked = Array.from({ length: Math.ceil(commands.length / 64) }, (_, index) => ({
    commands: commands.slice(index * 64, index * 64 + 64),
  }))
  return Array.from({ length: Math.ceil(chunked.length / 4) }, (_, index) => chunked.slice(index * 4, index * 4 + 4))
}

function runMotion(mode: 'explicit-set-key' | 'repeat-tracks', scale: 'small' | 'full') {
  const fixture = motionFixture(scale === 'small' ? 12 : FULL_TRACK_COUNT)
  const sourceSha256 = createHash('sha256').update(JSON.stringify(fixture.document)).digest('hex')
  const session = new EditorSession(fixture.document)
  const api = createLiveEditorApi({ session })
  const commands = mode === 'explicit-set-key' ? fixture.baselineCommands : fixture.newCommands
  const calls = mode === 'explicit-set-key' ? chunked(commands) : [Array.from({ length: Math.ceil(commands.length / 64) }, (_, index) => ({
    commands: commands.slice(index * 64, index * 64 + 64),
  }))]
  const started = performance.now()
  let fullRequestBytes = 0
  for (const chunks of calls) {
    const request = {
      dslVersion: 1,
      baseRevision: session.revision,
      chunks,
    }
    fullRequestBytes += new TextEncoder().encode(JSON.stringify(request)).length
    const result = api.execute(request)
    if (!result.ok) throw new Error(`motion ${mode} failed at revision ${session.revision}: ${JSON.stringify(result).slice(0, 500)}`)
  }
  const elapsedMs = performance.now() - started
  const target = session.document.clips.find((clip) => clip.id === 'long')
  const retainedKeys = target?.tracks.reduce((sum, track) => sum + track.keys.length, 0) ?? 0
  const storedBytes = new TextEncoder().encode(JSON.stringify(target)).length
  const committedRevision = session.revision
  let undoSteps = 0
  while (session.undo()) undoSteps += 1
  return {
    elapsedMs,
    transactions: calls.length,
    commands: commands.length,
    commandArrayBytes: new TextEncoder().encode(JSON.stringify(commands)).length,
    fullRequestBytes,
    storedClipBytes: storedBytes,
    retainedKeys,
    undoSteps,
    committedRevision,
    sourceSha256, buildId,
  }
}

function paletteFixture(faceCounts: readonly number[] = [2570, 2571]) {
  const mappings = Array.from({ length: 48 }, (_, i) => {
    const red = Math.round((i + 16) * 1.32 + 19)
    return {
      from: [16 + i, 22 + i, 31 + i, 255] as Rgba,
      to: (i < 46 ? [red, red + 6, red + 15, 255] : [red, red - 6, red - 15, 255]) as Rgba,
    }
  })
  const parts = faceCounts.map((facesPerSail, side) => {
    const id = `sail-${side}`
    const vertices = Array.from({ length: 2 * (facesPerSail + 1) }, (_, i) => ({
      id: `${id}-v${i}`, position: { x: Math.floor(i / 2), y: i % 2, z: side },
    }))
    const faces = Array.from({ length: facesPerSail }, (_, i) => ({
      id: `${id}-f${i}`,
      vertexIds: (side ? [1, 3, 2, 0] : [0, 2, 3, 1]).map((index) => vertices[2 * i + index].id),
      baseColor: i < Math.min(2180, facesPerSail) ? mappings[i % 48].from : [90, 42, 22, 255] as Rgba,
      textureId: null, slot: null, uvs: null,
    }))
    return createPart({ id, name: id, mesh: { vertices, faces } })
  })
  return { mappings, parts, document: createProject({ id: 'redacted-palette-fixture', name: 'Generated palette fixture', parts }) }
}

function runPalette(mode: 'explicit-face-baseline' | 'palette-remap', scale: 'small' | 'full') {
  const fixture = paletteFixture(scale === 'small' ? [160, 161] : [2570, 2571])
  const sourceSha256 = createHash('sha256').update(JSON.stringify(fixture.document)).digest('hex')
  const session = new EditorSession(fixture.document)
  const api = createLiveEditorApi({ session })
  const explicitCommands = fixture.mappings.map((mapping, mappingIndex) => ({
    type: 'recolor-faces',
    selector: { faceIds: fixture.parts.flatMap((part) => part.mesh.faces.flatMap((face, faceIndex) =>
      faceIndex < Math.min(2180, part.mesh.faces.length) && face.baseColor.every((channel, i) => channel === mapping.from[i])
        ? [face.id] : [])) },
    color: mapping.to,
  }))
  const command = {
    commands: fixture.parts.map((part) => ({ type: 'remap-solid-palette', selector: { partId: part.id }, mappings: fixture.mappings })),
  }
  const explicitPatch = fixture.parts.flatMap((part) => part.mesh.faces.flatMap((face) => {
    const mappingIndex = fixture.mappings.findIndex((mapping) => mapping.from.every((channel, i) => channel === face.baseColor[i]))
    return mappingIndex < 0 ? [] : [{ faceId: face.id, to: fixture.mappings[mappingIndex].to }]
  }))
  const baselineRequest = { dslVersion: 1, baseRevision: 0, chunks: [{ commands: explicitCommands }] }
  const request = mode === 'palette-remap'
    ? { dslVersion: 1, baseRevision: 0, chunks: [{ commands: command.commands }] }
    : baselineRequest
  const started = performance.now()
  if (mode === 'palette-remap') {
    const result = api.execute(request)
    if (!result.ok) throw new Error(`palette remap failed: ${JSON.stringify(result).slice(0, 500)}`)
  } else {
    const result = api.execute(request)
    if (!result.ok) throw new Error(`explicit face baseline failed: ${JSON.stringify(result).slice(0, 500)}`)
  }
  const elapsedMs = performance.now() - started
  const after = session.document
  const changedFaces = after.parts.reduce((sum, part) => sum + part.mesh.faces.filter((face) => {
    const original = fixture.parts.find((item) => item.id === part.id)?.mesh.faces.find((item) => item.id === face.id)
    return original !== undefined && JSON.stringify(original.baseColor) !== JSON.stringify(face.baseColor)
  }).length, 0)
  const commandBytes = new TextEncoder().encode(JSON.stringify(mode === 'palette-remap' ? command.commands : explicitCommands)).length
  const committedRevision = session.revision
  let undoSteps = 0
  while (session.undo()) undoSteps += 1
  return { elapsedMs, commands: mode === 'palette-remap' ? command.commands.length : explicitCommands.length,
    commandBytes, fullRequestBytes: new TextEncoder().encode(JSON.stringify(request)).length,
    explicitFacePayloadBytes: new TextEncoder().encode(JSON.stringify(explicitPatch)).length,
    changedFaces, undoSteps, committedRevision, sourceSha256, buildId,
    retainedFaceCount: after.parts.reduce((sum, part) => sum + part.mesh.faces.length, 0) }
}

export function assembleSaltWidowD1Report(rows: unknown[]) {
  type Run = { sourceSha256: string; buildId: string; fullRequestBytes: number; elapsedMs: number; undoSteps: number }
  const typedRows = rows as Array<{ domain: string; scale: string; mode: string; cold: Run; repeat: Run }>
  for (const row of typedRows) {
    for (const run of [row.cold, row.repeat]) {
      if (run?.buildId !== buildId) throw new Error('Mixed or missing benchmark build identity')
      if (!Number.isFinite(run.elapsedMs) || run.fullRequestBytes <= 0 || !Number.isSafeInteger(run.fullRequestBytes) ||
          !Number.isSafeInteger(run.undoSteps)) throw new Error('Missing measurement')
    }
    if (row.cold.sourceSha256 !== row.repeat.sourceSha256) throw new Error('Changed fixture during repeat')
  }
  const fixtureHash = createHash('sha256').update(JSON.stringify(profile)).digest('hex')
  const pairChecks = []
  for (const domain of ['motion', 'palette']) {
    for (const scale of ['small', 'full']) {
      const baseline = typedRows.find((row) => row.domain === domain && row.scale === scale && row.mode === (domain === 'motion' ? 'explicit-set-key' : 'explicit-face-baseline'))
      const candidate = typedRows.find((row) => row.domain === domain && row.scale === scale && row.mode === (domain === 'motion' ? 'repeat-tracks' : 'palette-remap'))
      const baselineHash = baseline?.cold?.sourceSha256
      const candidateHash = candidate?.cold?.sourceSha256
      if (rows.length && (!baselineHash || baselineHash !== candidateHash)) throw new Error('Unpaired source fixtures')
      pairChecks.push({ domain, scale, sameSourceFixture: typeof baselineHash === 'string' && baselineHash === candidateHash })
    }
  }
  return {
    kind: 'salt-widow-independent-benchmark', version: 1,
    build: { packageVersion: manifest.version, buildId, fixtureSha256: fixtureHash, runtime: process.version, platform: process.platform, architecture: process.arch },
    provenance: 'generated public fixtures only; no private project ids, artwork, geometry, transforms, face ids or keys in this report',
    timingDefinition: { cold: 'first operation on a fresh EditorSession in this process after module initialization', repeat: 'second operation on a separately recreated identical fixture in the same process; not a cold process launch' },
    reproduction: 'LOWPOLY_SALT_WIDOW=1 npx vitest run scripts/benchmark/saltWidowD1.test.mjs',
    sourceProfile: { sourceKeys: profile.sourceKeys, targetKeys: profile.targetKeys, originalCommands: profile.originalModelCommands, originalTransactions: profile.originalTransactions, proposedCommands: profile.proposedModelCommands },
    visualEvidence: 'unavailable, no live user project or image capture',
    unavailable: { rendererCadence: 'no WebGL host in this benchmark process', gpuTime: 'no GPU timer query', instrumentationOverhead: 'no paired instrumented/uninstrumented pass', archiveReopen: 'not measured by this independent comparison' },
    buildMatch: { baselineAndCandidateSameProcess: true, profileHash: fixtureHash, comparedWithPublishedBuild: false, reason: 'no immutable release build id is available in this execution context', pairedSourceFixtures: pairChecks },
    rows,
  }
}

export function runSaltWidowD1Benchmark() {
  const rows: unknown[] = []
  for (const scale of ['small', 'full'] as const) {
    for (const mode of ['explicit-set-key', 'repeat-tracks'] as const) {
      const cold = runMotion(mode, scale)
      const repeat = runMotion(mode, scale)
      rows.push({ domain: 'motion', scale, mode, cold, repeat, retainedKeyCount: repeat.retainedKeys })
    }
    for (const mode of ['explicit-face-baseline', 'palette-remap'] as const) {
      const cold = runPalette(mode, scale)
      const repeat = runPalette(mode, scale)
      rows.push({ domain: 'palette', scale, mode, cold, repeat })
    }
  }
  const report = assembleSaltWidowD1Report(rows)
  return report
}

it('keeps benchmark contracts redacted and reports missing counters explicitly', () => {
  const shell = assembleSaltWidowD1Report([])
  expect(JSON.stringify(shell)).not.toMatch(/node-\d+|sail-[01]-f\d+|\"position\"|\"rotation\"/)
  expect(shell.unavailable.rendererCadence).toContain('no WebGL host')
  expect(shell.unavailable.gpuTime).toContain('no GPU timer')
  expect(shell.buildMatch.pairedSourceFixtures.every((pair) => !pair.sameSourceFixture)).toBe(true)
})

it.skipIf(!RUN_FULL_BENCHMARK)('records redacted cold/repeat baseline and native generated-fixture comparisons', () => {
  const report = runSaltWidowD1Benchmark()
  const redacted = JSON.stringify(report)
  expect(redacted).not.toMatch(/redacted-motion-fixture|redacted-palette-fixture|node-\d+|sail-[01]-f\d+/)
  expect(report.rows).toHaveLength(8)
  const fullBaseline = report.rows.find((row) => row.domain === 'motion' && row.scale === 'full' && row.mode === 'explicit-set-key') as { cold: { commands: number; transactions: number; retainedKeys: number; undoSteps: number } }
  expect(fullBaseline.cold).toMatchObject({ commands: 13220, transactions: 52, retainedKeys: FULL_TARGET_KEYS, undoSteps: 52 })
  const paletteBaseline = report.rows.find((row) => row.domain === 'palette' && row.scale === 'full' && row.mode === 'explicit-face-baseline') as { cold: { changedFaces: number } }
  const paletteNative = report.rows.find((row) => row.domain === 'palette' && row.scale === 'full' && row.mode === 'palette-remap') as { cold: { changedFaces: number } }
  expect(paletteBaseline.cold.changedFaces).toBe(4360)
  expect(paletteNative.cold.changedFaces).toBe(4360)
  const outputDirectory = path.resolve('evidence/lowpoly-modler-f9o3.8')
  mkdirSync(outputDirectory, { recursive: true })
  writeFileSync(path.join(outputDirectory, 'salt-widow-independent-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`)
}, 120000)

it('rejects a mixed build or incomplete timing counters', () => {
  expect(() => assembleSaltWidowD1Report([{ cold: { buildId: 'other' } }])).toThrow(/build identity/)
  expect(() => assembleSaltWidowD1Report([{ cold: { buildId } }])).toThrow(/measurement/)
})

it('executes the agent examples against a disposable session and checks compact discovery', () => {
  const text = readFileSync('docs/planning/2026-12-21-salt-widow/implementation/workflows.md', 'utf8')
  const examples = text.split('```json\n').slice(1).map(section => JSON.parse(section.split('\n```')[0]))
  expect(examples).toHaveLength(5)
  const mesh = createBoxMesh({ idPrefix: 'sail' })
  mesh.faces[0].baseColor = [31, 35, 43, 255]
  const session = new EditorSession(createProject({
    id: 'demo', name: 'Demo',
    groups: [createGroup({ id: 'hull', name: 'Hull' })],
    parts: [createPart({ id: 'sail', name: 'Sail', mesh })],
    clips: [{ id: 'short', name: 'Short', loop: true, endFrame: 120,
      tracks: [{ nodeId: 'hull', keys: [pose(0, 0), pose(0, 60), pose(0, 120)] }] }],
  }))
  const api = createLiveEditorApi({ session })
  const apply = compact.tools.find(tool => tool.name === 'apply_edits')
  for (const example of examples) {
    if (example.query) {
      expect(validateInspectionQuery(example.query)).toEqual([])
      const result = api.inspectDetails(example.query)
      expect(result.kind).toBe(example.query.kind)
      if (result.kind === 'viewport-stats') expect(result.playback?.completedFrameHz).toBeNull()
      continue
    }
    expect(validateEditBatch(example)).toEqual([])
    for (const command of example.commands) {
      expect(apply?.inputSchema.properties.commands?.items.properties.type.enum).toContain(command.type)
    }
    const { baseRevision, commands } = example
    expect(api.inspectDetails({ kind: 'edit-batch-preflight', baseRevision, commands })).toMatchObject({ ok: true })
    expect(api.execute(example).ok).toBe(true)
  }
  expect(session.document.clips[1].tracks[0].keys).toHaveLength(9)
  expect(session.document.parts[0].mesh.faces[0].baseColor).toEqual([60, 66, 75, 255])
})
