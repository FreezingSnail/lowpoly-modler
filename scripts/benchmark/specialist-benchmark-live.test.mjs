import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { encode } from 'fast-png'
import { describe, expect, it } from 'vitest'

import {
  buildHadalInputDocument,
  createDefaultHadalAdapter,
  defaultHadalCapabilityGap,
  discardHadalDisposableCopy,
  parseOpencodeLinesDetailed,
  runHadalLive,
  runHadalScenarioLive,
  scoreHadalBlindDirectory,
  stageHadalDisposableCopy,
} from './specialist-benchmark-live.mjs'
import {
  HADAL_APPROVED_FRAMES,
  checkHadalInputProvisioning,
  loadHadalScenario,
  sha256Hex,
  validateHadalReport,
} from './specialist-benchmark.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))
const TEST_BASE = path.join(ROOT, 'evidence', 'lowpoly-modler-4m0.18')
const SOURCE_ARCHIVE = path.join(ROOT, 'example', 'hadal-garden', 'Hadal-Garden.lowpoly')
const SCENARIO = loadHadalScenario()

function makeWorkspace(name) {
  mkdirSync(TEST_BASE, { recursive: true })
  return mkdtempSync(path.join(TEST_BASE, `test-${name}-`))
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

const PNG_CACHE = new Map()
function framePngBase64(frame) {
  if (PNG_CACHE.has(frame)) return PNG_CACHE.get(frame)
  const width = 512
  const height = 512
  const data = new Uint8Array(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3
      data[offset] = 245
      data[offset + 1] = 245
      data[offset + 2] = 245
    }
  }
  const palette = [
    [40, 80, 150],
    [200, 110, 30],
    [30, 150, 120],
    [120, 50, 160],
    [180, 60, 70],
    [60, 140, 190],
    [140, 140, 60],
    [90, 90, 90],
  ]
  const block = 40 + (frame % 5) * 8
  for (let by = 0; by < 4; by += 1) {
    for (let bx = 0; bx < 4; bx += 1) {
      const color = palette[(by * 4 + bx + frame) % palette.length]
      const startX = 80 + bx * block + (frame % 3)
      const startY = 80 + by * block
      for (let y = startY; y < startY + block - 6; y += 1) {
        for (let x = startX; x < startX + block - 6; x += 1) {
          const offset = (y * width + x) * 3
          data[offset] = color[0]
          data[offset + 1] = color[1]
          data[offset + 2] = color[2]
        }
      }
    }
  }
  const bytes = encode({ width, height, data, channels: 3, depth: 8 })
  const base64 = Buffer.from(bytes).toString('base64')
  PNG_CACHE.set(frame, base64)
  return base64
}

function fakeGroups() {
  return [
    { id: 'abyss', name: 'Abyss', parentGroupId: null, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'nereid', name: 'Nereid vessel', parentGroupId: 'abyss', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'skin', name: 'Hull skin', parentGroupId: 'nereid', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'access-deck', name: 'Foredeck service panels', parentGroupId: 'nereid', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'garden', name: 'The Hadal Garden', parentGroupId: 'abyss', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'grotto', name: 'The Hadal Garden Trench', parentGroupId: 'abyss', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'outpost', name: 'East Wall Dock Control', parentGroupId: 'abyss', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'outpost.rail', name: 'Access deck safety rail', parentGroupId: 'outpost', position: { x: 0.1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    { id: 'outpost.railpost.0', name: 'Safety rail stanchion', parentGroupId: 'outpost.rail', position: { x: 0.1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
  ]
}

function fakeParts() {
  const row = (id, name, parentGroupId, x = 0) => ({
    id,
    name,
    parentGroupId,
    position: { x, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
    bounds: { min: { x: x - 0.1, y: -0.1, z: -0.1 }, max: { x: x + 0.1, y: 0.1, z: 0.1 } },
  })
  return [
    row('pressure-hull', 'Double hull envelope', 'skin', 0),
    row('access-deck-panels', 'Twenty service panels', 'access-deck', 0.2),
    row('access-deck-markings', 'Panel registration marks', 'access-deck', 0.3),
    row('garden-lantern-1', 'Turquoise lantern 1', 'garden', 0.4),
    row('grotto-reef-1', 'Basalt reef', 'grotto', 0.5),
    row('outpost-rail', 'Access deck safety rail', 'outpost.rail', 0.6),
    row('outpost-railpost-0', 'Safety rail stanchion', 'outpost.railpost.0', 0.7),
  ]
}

function fakeSheets(mutateNormals = false) {
  const ids = [
    ...Array.from({ length: 20 }, (_, index) => `nereid-hatch-lid-${index + 1}-surface`),
    'anechoic-port',
    'anechoic-starboard',
  ]
  return ids.map((textureId, index) => {
    const normalDigest =
      mutateNormals && index === 0 ? sha256Hex('changed-normal') : sha256Hex(`normal-${index + 1}`)
    return {
      textureId,
      ownerPartId: index < 20 ? 'access-deck-panels' : 'pressure-hull',
      width: 128,
      height: 128,
      kind: 'atlas',
      faceCount: 1,
      mappedFaceCount: 1,
      mappedArea: 0.1,
      normalMappedFaceCount: 1,
      normalMappedArea: 0.1,
      normalMap: {
        kind: 'png',
        stored: true,
        enabled: true,
        strength: 1,
        width: 128,
        height: 128,
        effective: true,
      },
      evidence: {
        status: 'measured',
        reason: null,
        cached: false,
        color: { digest: sha256Hex(`color-${index + 1}`), width: 128, height: 128 },
        normal: {
          digest: normalDigest,
          width: 128,
          height: 128,
          enabled: true,
          effective: true,
        },
      },
    }
  })
}

function fakeClip() {
  return {
    clipId: 'abyss-drift',
    name: 'Abyss drift',
    endFrame: 192,
    loop: true,
    trackCount: 114,
    loopClosed: true,
    loopMismatches: [],
  }
}

function makeFakeHost(options = {}) {
  const state = { revision: 0, runId: null }
  const adapter = {
    name: 'local-fake-host',
    maxActiveTurns: 0,
    activeTurns: 0,
    turns: [],
    openedCopies: [],
    discardedCopies: [],
    helperClients: 0,
    async readHostIdentity() {
      return {
        name: 'opencode',
        version: '2.5.1',
        runtime: 'opencode-cli',
        runtimeVersion: '2.5.1',
        platform: 'darwin',
        architecture: 'arm64',
        osVersion: '27.2.1',
      }
    },
    async readEditorIdentity() {
      return {
        appBinarySha256: 'a'.repeat(64),
        appVersion: '0.1.0',
        bundleVersion: '1',
        bundleIdentifier: 'dev.lowpolymodler.desktop',
        gitHead: 'b'.repeat(40),
      }
    },
    async capabilities() {
      if (options.capabilityFailure) return options.capabilityFailure
      return { ok: true, supported: true }
    },
    async probeHelper(_helperPath, args, expected) {
      if (options.probeFailure) throw new Error(options.probeFailure)
      let role = null
      const configIndex = args.indexOf('--specialist-config')
      if (configIndex >= 0) {
        const configPath = args[configIndex + 1]
        const config = JSON.parse(readFileSync(configPath, 'utf8'))
        role = config.role ?? null
      }
      const toolNames = role
        ? role === 'reviewer'
          ? [
              'inspect_scene',
              'inspect_object',
              'review_model',
              'render_scene',
              'render_preview',
              'snapshot_project',
              'export_scene',
              'specialist_brief',
              'specialist_resume',
              'specialist_review',
              'get_modeling_reference',
            ]
          : [
              'inspect_scene',
              'apply_edits',
              'render_scene',
              'save_project',
              'inspect_object',
              'review_model',
              'specialist_brief',
              'specialist_handoff',
              'get_modeling_reference',
            ]
        : [
            'inspect_scene',
            'apply_edits',
            'render_scene',
            'export_scene',
            'save_project',
            'snapshot_project',
            'new_project',
            'open_project',
            'get_modeling_reference',
            'render_preview',
            'inspect_object',
            'review_model',
            'create_part',
            'repeat',
            'assemble',
            'build_assembly',
            'style_parts',
            'bake_surface_normals',
            'assign_normal_map',
            'import_model',
            'insert_component',
          ]
      const readOnlyByTool = {}
      for (const name of toolNames) {
        readOnlyByTool[name] = role === 'reviewer' ? true : name !== 'apply_edits' && name !== 'style_parts'
      }
      const guided = configIndex >= 0 && role === null
      const toolCount = role ? toolNames.length : guided ? 25 : 21
      const wireBytes = role ? toolNames.length * 1500 : guided ? 66747 : 57435
      return {
        serverName: 'lowpoly-modler',
        serverVersion: '0.1.0',
        protocolVersion: '2025-11-25',
        buildId: expected.buildId,
        catalogFingerprint: expected.fingerprint,
        profile: 'release',
        catalogProfile: 'compact',
        schemaFingerprint: null,
        binarySha256: expected.binarySha256,
        toolCount,
        toolsListWireBytes: wireBytes,
        toolNames,
        readOnlyByTool,
        specialistMeta: null,
        expectedCatalogFingerprint: expected.fingerprint,
        identityStatus: 'match',
        verified: true,
        verifiedWith: 'local-fake-host',
      }
    },
    async openProject({ copyPath, scenario, expectedRevision }) {
      const runMatch = /\/runs\/([^/]+)\//.exec(copyPath)
      const runId = runMatch ? runMatch[1] : 'unknown'
      const failure = options.openFailures?.[runId]
      if (failure) {
        const error = new Error(failure.message ?? 'grant interrupted')
        error.code = failure.code ?? 'grant-interrupted'
        throw error
      }
      if (!existsSync(copyPath)) throw new Error('disposable copy missing')
      const copyBytes = readFileSync(copyPath)
      if (sha256Buffer(copyBytes) !== scenario.source.sha256) {
        throw new Error('disposable copy digest mismatch')
      }
      adapter.openedCopies.push({ runId, copyPath })
      state.runId = runId
      state.revision = 0
      if (options.blankReset) {
        return {
          summary: {
            revision: expectedRevision,
            projectName: 'Untitled project',
            generation: 'gen-blank',
            totals: { partCount: 0, groupCount: 0, faceCount: 0, clipCount: 0 },
          },
          elapsedMs: 1,
          inspectElapsedMs: 1,
        }
      }
      return {
        summary: {
          revision: expectedRevision,
          projectName: 'Untitled project',
          generation: 'gen-hadal',
          totals: {
            partCount: 240,
            groupCount: 20,
            faceCount: 1000,
            clipCount: 1,
            materialCount: 11,
            paintableFaceCount: 22,
          },
        },
        elapsedMs: 12,
        inspectElapsedMs: 3,
        requestBytes: 48,
        responseBytes: 320,
        inspectRequestBytes: 24,
        inspectResponseBytes: 260,
      }
    },
    async runTurn(params) {
      adapter.turns.push({
        armId: params.armId,
        role: params.role,
        contextKind: params.contextKind,
        prompt: params.prompt,
      })
      if (adapter.activeTurns !== 0) adapter.maxActiveTurns = Math.max(adapter.maxActiveTurns, adapter.activeTurns + 1)
      adapter.activeTurns += 1
      adapter.maxActiveTurns = Math.max(adapter.maxActiveTurns, adapter.activeTurns)
      try {
        await Promise.resolve()
        const failure =
          typeof options.turnFailure === 'function'
            ? options.turnFailure(params, state)
            : options.turnFailure?.[params.armId] ?? options.turnFailure?.[state.runId]
        if (failure) {
          const error = new Error(failure.message ?? 'provider call failed')
          error.code = failure.code ?? 'turn-failed'
          throw error
        }
        const base = Date.now()
        const role = params.role
        const armId = params.armId
        let revision = state.revision
        if (armId === 'A' || armId === 'B') revision = 8
        else if (role === 'blockout') revision = 2
        else if (role === 'geometry') revision = 4
        else if (role === 'surface') revision = 6
        else if (role === 'animation') revision = 8
        state.revision = Math.max(state.revision, revision)
        const sessionId =
          armId === 'A' || armId === 'B'
            ? `${armId}-${role}-session`
            : `C-${role}-${params.contextIndex ?? 1}-session`
        const lines = []
        const push = (event) => lines.push(JSON.stringify(event))
        const toolEvent = (seq, tool, input, output) => {
          push({
            type: 'tool_use',
            sessionID: sessionId,
            timestamp: base + seq * 10,
            part: {
              id: `${sessionId}-tool-${seq}`,
              tool,
              state: {
                status: 'completed',
                input,
                output: JSON.stringify(output),
                time: { start: base + seq * 10, end: base + seq * 10 + 5 },
              },
            },
          })
        }
        const sideChannel =
          typeof options.sideChannel === 'function'
            ? options.sideChannel(params, state)
            : options.sideChannel?.[armId] === true
        const truncated =
          typeof options.truncate === 'function'
            ? options.truncate(params, state)
            : options.truncate?.[armId] === true
        if (truncated) {
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 0 })
          if (sideChannel) {
            toolEvent(2, 'read', { filePath: 'project.json' }, { ok: true, text: 'hidden' })
          }
          const raw = `${lines.join('\n')}\n{"type":"step_finish","part":{"tokens":{"input":12`
          return {
            startedAtMs: base,
            startedAt: new Date(base).toISOString(),
            endedAt: new Date(base + 20).toISOString(),
            elapsedMs: 20,
            exitCode: 0,
            signal: null,
            killedReason: null,
            toolCount: 1,
            stderr: '',
            rawText: raw,
          }
        }
        if (armId === 'A') {
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 0 })
          toolEvent(2, 'lowpoly_modler_apply_edits', { baseRevision: 0, commands: [] }, { ok: true, revision: 8 })
        } else if (armId === 'B') {
          toolEvent(1, 'lowpoly_modler_specialist_brief', { role: 'director' }, { ok: true, stage: 'director' })
          toolEvent(
            2,
            'lowpoly_modler_specialist_handoff',
            { fromRole: 'director', nextRole: 'blockout', baseline: { revision: 0 } },
            { accepted: true, fromRole: 'director', nextRole: 'blockout', baseline: { revision: 0 } },
          )
          toolEvent(3, 'lowpoly_modler_apply_edits', { baseRevision: 0, commands: [] }, { ok: true, revision: 8 })
        } else if (role === 'reviewer') {
          toolEvent(1, 'lowpoly_modler_review_model', { baseRevision: revision }, { ok: true, revision })
          toolEvent(
            2,
            'lowpoly_modler_render_scene',
            { baseRevision: revision, cameraId: 'garden-view', frame: 0 },
            { ok: true, revision },
          )
        } else if (role === 'director') {
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 0 })
        } else {
          toolEvent(
            1,
            'lowpoly_modler_apply_edits',
            { baseRevision: state.revision - 2, commands: [] },
            { ok: true, revision },
          )
        }
        if (sideChannel) {
          toolEvent(4, 'read', { filePath: 'project.json' }, { ok: true, text: 'hidden' })
        }
        push({
          type: 'step_finish',
          sessionID: sessionId,
          timestamp: base + 80,
          part: {
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 0, write: 0 } },
            cost: 0,
          },
        })
        push({ type: 'text', sessionID: sessionId, timestamp: base + 90, part: { text: 'complete' } })
        return {
          startedAtMs: base,
          startedAt: new Date(base).toISOString(),
          endedAt: new Date(base + 100).toISOString(),
          elapsedMs: 100,
          exitCode: 0,
          signal: null,
          killedReason: null,
          toolCount: 3,
          stderr: '',
          rawText: `${lines.join('\n')}\n`,
        }
      } finally {
        adapter.activeTurns -= 1
      }
    },
    createHelperClient() {
      adapter.helperClients += 1
      const records = []
      const client = {
        records,
        closed: false,
        async initialize() {},
        close() {
          client.closed = true
        },
        async callTool(tool, args) {
          if (tool === 'render_scene') {
            const frame = args.frame ?? 0
            records.push({ tool, inputBytes: 40, outputBytes: 600, elapsedMs: 4, errorCode: null })
            return {
              isError: false,
              errorCode: null,
              structuredContent: { ok: true, revision: args.baseRevision },
              text: JSON.stringify({ ok: true, revision: args.baseRevision }),
              images: [{ mimeType: 'image/png', data: framePngBase64(frame) }],
            }
          }
          const query = args?.query ?? {}
          records.push({ tool, inputBytes: 32, outputBytes: 120, elapsedMs: 2, errorCode: null })
          if (tool !== 'inspect_scene') {
            return {
              isError: true,
              errorCode: 'unsupported-tool',
              structuredContent: null,
              text: 'unsupported',
              images: [],
            }
          }
          if (query.kind === 'summary') {
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'summary',
                revision: state.revision,
                projectName: 'Untitled project',
                generation: 'gen-hadal',
                selection: { partIds: [], groupIds: [], faceIds: [] },
                totals: {
                  partCount: 240,
                  groupCount: 20,
                  faceCount: 1000,
                  clipCount: 1,
                  materialCount: 11,
                  paintableFaceCount: 22,
                },
                groups: [],
                nextCursor: null,
              },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'parts') {
            return {
              isError: false,
              errorCode: null,
              structuredContent: { kind: 'parts', revision: state.revision, items: fakeParts(), nextCursor: null },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'groups') {
            return {
              isError: false,
              errorCode: null,
              structuredContent: { kind: 'groups', revision: state.revision, items: fakeGroups(), nextCursor: null },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'clips') {
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'clips',
                revision: state.revision,
                fps: 24,
                items: [fakeClip()],
                nextCursor: null,
              },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'surface-analysis') {
            const mutateNormals = Boolean(options.mutateNormals) && state.revision !== 0
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'surface-analysis',
                revision: state.revision,
                scope: { groupId: null, partId: null, includeDescendants: false },
                sheetCount: 22,
                sheets: fakeSheets(mutateNormals),
                coverage: { normalMapped: { faceCount: 22, fraction: 1, denominator: 0.1 } },
                nextCursor: null,
              },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'motion-analysis') {
            if (options.railUnavailable) {
              return {
                isError: true,
                errorCode: 'motion-unavailable',
                structuredContent: null,
                text: 'motion unavailable',
                images: [],
              }
            }
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'motion-analysis',
                revision: state.revision,
                clipId: query.clipId,
                status: 'complete',
                measured: true,
                evaluatedFrameCount: 193,
                targets: [
                  {
                    targetId: query.targetIds?.[0] ?? 'nereid',
                    nodeKind: 'group',
                    measured: true,
                    travelM: 0.42,
                    endpointClosure: { positionDeltaM: 0, maxCornerDeltaM: 0 },
                  },
                ],
              },
              text: '{}',
              images: [],
            }
          }
          return {
            isError: true,
            errorCode: 'unknown-query',
            structuredContent: null,
            text: 'unknown query',
            images: [],
          }
        },
      }
      return client
    },
  }
  return adapter
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

describe('Hadal live runner reset, capabilities and local fake host', () => {
  it('documents the release reset open capability gap without reusing blank kiosk reset', async () => {
    const gap = defaultHadalCapabilityGap()
    expect(gap).toMatchObject({
      ok: false,
      code: 'reset-open-scripted-path-unavailable',
      capability: 'scripted-open-at-revision-zero',
    })
    expect(gap.detail).toContain('native file-picker')
    expect(JSON.stringify(gap)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    const adapter = createDefaultHadalAdapter()
    const capabilities = await adapter.capabilities()
    expect(capabilities.ok).toBe(false)
    expect(capabilities.code).toBe('reset-open-scripted-path-unavailable')
    await expect(
      adapter.openProject({ scenario: SCENARIO, expectedRevision: 0 }),
    ).rejects.toMatchObject({ code: 'reset-open-scripted-path-unavailable' })
  })

  it('stages a disposable copy, keeps the source immutable and rejects altered sources', () => {
    const workspace = makeWorkspace('reset')
    try {
      const source = path.join(workspace, 'source.lowpoly')
      const scratch = path.join(workspace, 'scratch')
      const bytes = Buffer.from('pinned-hadal-fixture-bytes')
      writeFileSync(source, bytes)
      const sha = sha256Buffer(bytes)
      const scenarioDoc = {
        ...SCENARIO,
        source: { ...SCENARIO.source, sha256: sha },
      }
      const staged = stageHadalDisposableCopy({
        scenario: scenarioDoc,
        scratchRoot: scratch,
        runId: 'A-r1',
        sourcePath: source,
      })
      expect(staged.copySha256).toBe(sha)
      expect(staged.sourceSha256Before).toBe(sha)
      expect(readFileSync(staged.copyPath)).toEqual(bytes)
      writeFileSync(staged.copyPath, 'mutated disposable copy')
      expect(sha256Buffer(readFileSync(source))).toBe(sha)
      expect(() =>
        discardHadalDisposableCopy({
          copyDir: staged.copyDir,
          sourcePath: source,
          expectedSha256: sha,
          scratchRoot: scratch,
        }),
      ).not.toThrow()
      expect(existsSync(staged.copyDir)).toBe(false)
      expect(sha256Buffer(readFileSync(source))).toBe(sha)

      writeFileSync(source, 'altered source bytes')
      expect(() =>
        stageHadalDisposableCopy({
          scenario: scenarioDoc,
          scratchRoot: scratch,
          runId: 'A-r2',
          sourcePath: source,
        }),
      ).toThrowError('source input digest mismatch')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('parses truncated logs explicitly instead of inventing complete events', () => {
    const parsed = parseOpencodeLinesDetailed(
      '{"type":"tool_use"}\n{"type":"step_finish","part":{"tokens":',
    )
    expect(parsed.events).toHaveLength(1)
    expect(parsed.malformedLines).toBe(1)
    expect(parsed.complete).toBe(false)
  })

  it('rejects a blank-project reset instead of reusing kiosk reset', async () => {
    const workspace = makeWorkspace('blank-reset')
    try {
      const adapter = makeFakeHost({ blankReset: true })
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--sequence',
          'A,B,C',
          '--evidence-dir',
          path.join(workspace, 'evidence'),
          '--scratch-root',
          path.join(workspace, 'scratch'),
          '--report-out',
          path.join(workspace, 'report.json'),
        ],
        { stdout: { write() {} } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(1)
      const failures = readJson(path.join(workspace, 'evidence', 'arm-failures.json'))
      expect(failures.armFailures[0]).toMatchObject({
        armId: 'A',
        code: 'reset-not-archive-copy',
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('records capability failure clearly with no report emitted', async () => {
    const workspace = makeWorkspace('capability')
    try {
      const adapter = makeFakeHost({
        capabilityFailure: {
          ok: false,
          code: 'reset-open-scripted-path-unavailable',
          capability: 'scripted-open-at-revision-zero',
          detail: 'fake host cannot open disposable archive',
          unblocks: 'provide scripted reset adapter',
        },
      })
      const reportOut = path.join(workspace, 'report.json')
      await expect(
        runHadalLive(
          [
            '--hadal',
            '--app',
            '/fake/Lowpoly Modler.app',
            '--evidence-dir',
            path.join(workspace, 'evidence'),
            '--scratch-root',
            path.join(workspace, 'scratch'),
            '--report-out',
            reportOut,
          ],
          { stdout: { write() {} } },
          { adapter, scenario: SCENARIO },
        ),
      ).rejects.toMatchObject({ code: 'reset-open-scripted-path-unavailable' })
      expect(existsSync(reportOut)).toBe(false)
      const gap = readJson(path.join(workspace, 'evidence', 'capability-gap.json'))
      expect(gap).toMatchObject({
        kind: 'specialist-benchmark-hadal-capability-gap',
        status: 'unavailable',
        code: 'reset-open-scripted-path-unavailable',
        capability: 'scripted-open-at-revision-zero',
      })
      expect(adapter.turns).toHaveLength(0)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('runs matched A/B/C through a local fake host and emits a validated live Hadal report', async () => {
    const workspace = makeWorkspace('matched')
    try {
      const sourceBefore = sha256Buffer(readFileSync(SOURCE_ARCHIVE))
      const adapter = makeFakeHost()
      const reportOut = path.join(workspace, 'report.json')
      const evidenceDir = path.join(workspace, 'evidence')
      const scratchRoot = path.join(workspace, 'scratch')
      const output = []
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--sequence',
          'A,B,C',
          '--evidence-dir',
          evidenceDir,
          '--scratch-root',
          scratchRoot,
          '--report-out',
          reportOut,
        ],
        { stdout: { write(text) { output.push(text) } } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(0)
      expect(output.join('')).toContain('captured live Hadal report')
      const report = readJson(reportOut)
      expect(validateHadalReport(report, SCENARIO)).toEqual(report)
      expect(report.kind).toBe('specialist-benchmark-hadal-report')
      expect(report.reportKind).toBe('model-run')
      expect(report.synthetic).toBe(false)
      expect(report.simulated).toBe(false)
      expect(report.matched).toBe(true)
      expect(report.evidenceStatus).toBe('real-evidence')
      expect(report.summary).toMatchObject({
        armsTotal: 3,
        armsAvailable: 3,
        armsUnavailable: 0,
        armsNativeOnlyEligible: 3,
        claimedWin: null,
      })
      expect(report.arms.map((arm) => arm.armId)).toEqual(['A', 'B', 'C'])
      expect(report.inputProvisioning).toMatchObject({
        status: 'verified',
        archiveSha256: SCENARIO.source.sha256,
      })
      for (const arm of report.arms) {
        expect(arm.status).toBe('available')
        expect(arm.budget).toEqual(SCENARIO.budget)
        expect(arm.harnessSetup.status).toBe('recorded')
        expect(arm.harnessSetup.events.every((event) => event.phase === 'harness-setup')).toBe(true)
        expect(arm.nativeOnlyAudit.passed).toBe(true)
        expect(arm.blindedScore.status).toBe('scored')
        expect(arm.blindedScore.nativeOnlyEligible).toBe(true)
        expect(Object.keys(arm.blindedScore.verdicts).sort()).toEqual(
          SCENARIO.blindedScoringRubric.criteria.map((criterion) => criterion.id).sort(),
        )
        expect(arm.finish.actualRevision).toBe(8)
        expect(arm.finish.revisionStatus).toBe('matched')
        expect(arm.renders.status).toBe('complete')
        expect(arm.renders.viewId).toBe('garden-view')
        expect(arm.renders.matchedFrames).toEqual(HADAL_APPROVED_FRAMES)
        expect(arm.renders.frames.every((frame) => frame.width === 512 && frame.height === 512)).toBe(true)
        expect(arm.railTravel).toMatchObject({
          status: 'measured',
          startFrame: 0,
          endFrame: 192,
          maxDisplacementMeters: 0.42,
        })
        expect(arm.protectedAudit).toMatchObject({
          normalMaps: { expected: 22, preserved: 22, digestMatch: true },
          loopPreserved: true,
          hatchDetailsPreserved: true,
          caveCompositionPreserved: true,
          railMountsPreserved: true,
          status: 'preserved',
        })
      }
      const armA = report.arms.find((arm) => arm.armId === 'A')
      const armB = report.arms.find((arm) => arm.armId === 'B')
      const armC = report.arms.find((arm) => arm.armId === 'C')
      expect(armA.sessions).toHaveLength(1)
      expect(armB.sessions).toHaveLength(1)
      expect(armC.sessions).toHaveLength(6)
      expect(new Set(armC.stages.map((stage) => stage.sessionId)).size).toBe(6)
      const reviewer = armC.sessions.find((session) => session.role === 'reviewer')
      expect(reviewer).toMatchObject({
        independent: true,
        contextKind: 'fresh',
        capabilities: { catalogRole: 'reviewer', readOnly: true },
      })
      expect(armC.sessions.every((session) => session.contextKind === 'fresh')).toBe(true)
      expect(adapter.maxActiveTurns).toBe(1)
      expect(adapter.openedCopies).toHaveLength(3)
      expect(adapter.turns).toHaveLength(1 + 1 + 6)
      const prompts = adapter.turns.map((turn) => turn.prompt)
      expect(prompts[0]).toBe(SCENARIO.refinementBrief.prompt)
      expect(prompts[1]).toContain('guided single-context staged work')
      expect(prompts.slice(2).join('\n')).toContain('garden-view')
      expect(prompts.slice(2).join('\n')).toContain('90 cm')
      expect(sha256Buffer(readFileSync(SOURCE_ARCHIVE))).toBe(sourceBefore)
      expect(readJson(path.join(evidenceDir, 'captured-hadal-input.json')).arms).toHaveLength(3)
      expect(JSON.stringify(report)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('records interrupted grant and failed arm as unavailable arms in a partial matched report', async () => {
    const workspace = makeWorkspace('unavailable')
    try {
      const adapter = makeFakeHost({
        openFailures: {
          'B-r1': { code: 'grant-interrupted', message: 'grant was interrupted during reset' },
        },
      })
      const reportOut = path.join(workspace, 'report.json')
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--evidence-dir',
          path.join(workspace, 'evidence'),
          '--scratch-root',
          path.join(workspace, 'scratch'),
          '--report-out',
          reportOut,
        ],
        { stdout: { write() {} } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(0)
      const report = readJson(reportOut)
      expect(validateHadalReport(report, SCENARIO)).toEqual(report)
      expect(report.evidenceStatus).toBe('partial-real-evidence')
      expect(report.summary).toMatchObject({
        armsAvailable: 2,
        armsUnavailable: 1,
        nativeOnlyEligible: true,
      })
      const armB = report.arms.find((arm) => arm.armId === 'B')
      expect(armB).toMatchObject({
        status: 'unavailable',
        model: null,
        unavailable: {
          code: 'grant-interrupted',
          attemptedRealCalls: 0,
          claimedResult: null,
        },
        blindedScore: { status: 'unavailable', meanScore: null, nativeOnlyEligible: false },
      })
      expect(armB.sessions).toEqual([])
      expect(armB.tokens.totalTokens).toBeNull()
      expect(report.missingTelemetry).toContain('arm-unavailable:B:grant-interrupted')

      const failedWorkspace = makeWorkspace('failed-arm')
      try {
        const failedAdapter = makeFakeHost({
          turnFailure: {
            'B-r1': { code: 'turn-failed', message: 'provider call failed' },
          },
        })
        const failedReportOut = path.join(failedWorkspace, 'report.json')
        const failedStatus = await runHadalLive(
          [
            '--hadal',
            '--app',
            '/fake/Lowpoly Modler.app',
            '--evidence-dir',
            path.join(failedWorkspace, 'evidence'),
            '--scratch-root',
            path.join(failedWorkspace, 'scratch'),
            '--report-out',
            failedReportOut,
          ],
          { stdout: { write() {} } },
          { adapter: failedAdapter, scenario: SCENARIO },
        )
        expect(failedStatus).toBe(0)
        const failedReport = readJson(failedReportOut)
        expect(validateHadalReport(failedReport, SCENARIO)).toEqual(failedReport)
        const failedArm = failedReport.arms.find((arm) => arm.armId === 'B')
        expect(failedArm).toMatchObject({
          status: 'unavailable',
          unavailable: { code: 'arm-run-failed', attemptedRealCalls: 1, claimedResult: null },
        })
      } finally {
        rmSync(failedWorkspace, { recursive: true, force: true })
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('handles truncated logs and disqualifies agent side-channel events', async () => {
    const workspace = makeWorkspace('truncated-sidechannel')
    try {
      const adapter = makeFakeHost({
        truncate: { B: true },
        sideChannel: { A: true },
      })
      const reportOut = path.join(workspace, 'report.json')
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--evidence-dir',
          path.join(workspace, 'evidence'),
          '--scratch-root',
          path.join(workspace, 'scratch'),
          '--report-out',
          reportOut,
        ],
        { stdout: { write() {} } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(0)
      const report = readJson(reportOut)
      expect(validateHadalReport(report, SCENARIO)).toEqual(report)
      expect(report.summary).toMatchObject({
        armsAvailable: 3,
        armsDisqualified: 1,
        sideChannelEvents: 1,
      })
      const armA = report.arms.find((arm) => arm.armId === 'A')
      expect(armA.nativeOnlyAudit).toMatchObject({
        passed: false,
        nativeOnlyEligible: false,
        sideChannelEventCount: 1,
        disqualifications: ['filesystem-inspection'],
      })
      expect(armA.blindedScore).toMatchObject({
        status: 'disqualified',
        nativeOnlyEligible: false,
        meanScore: null,
        verdicts: null,
      })
      const armB = report.arms.find((arm) => arm.armId === 'B')
      expect(armB.blindedScore.status).toBe('scored')
      expect(armB.tokens.status).toBe('unavailable')
      expect(armB.tokens.totalTokens).toBeNull()
      expect(armB.missingTelemetry).toEqual(
        expect.arrayContaining([
          'arm:B:tokens:unavailable',
          'arm:B:cost:unavailable',
          'session:B:B-director-session:inputTokens:unavailable',
        ]),
      )
      const rawB = readJson(path.join(workspace, 'evidence', 'runs', 'B-r1', 'run.json'))
      expect(rawB.logIntegrity).toMatchObject({ status: 'truncated', malformedLines: 1 })
      expect(rawB.runLive.completion.logIntegrity.status).toBe('truncated')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('records a changed protected normal-map audit honestly', async () => {
    const workspace = makeWorkspace('protected-audit')
    try {
      const adapter = makeFakeHost({ mutateNormals: true })
      const reportOut = path.join(workspace, 'report.json')
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--evidence-dir',
          path.join(workspace, 'evidence'),
          '--scratch-root',
          path.join(workspace, 'scratch'),
          '--report-out',
          reportOut,
        ],
        { stdout: { write() {} } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(0)
      const report = readJson(reportOut)
      expect(validateHadalReport(report, SCENARIO)).toEqual(report)
      for (const arm of report.arms) {
        expect(arm.protectedAudit).toMatchObject({
          normalMaps: { expected: 22, preserved: 21, digestMatch: false },
          status: 'changed',
        })
      }
      expect(report.summary.armsAvailable).toBe(3)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('records helper identity drift as a capability gap before any arm run', async () => {
    const workspace = makeWorkspace('helper-drift')
    try {
      const adapter = makeFakeHost({ probeFailure: 'helper build id drift' })
      const reportOut = path.join(workspace, 'report.json')
      await expect(
        runHadalLive(
          [
            '--hadal',
            '--app',
            '/fake/Lowpoly Modler.app',
            '--evidence-dir',
            path.join(workspace, 'evidence'),
            '--scratch-root',
            path.join(workspace, 'scratch'),
            '--report-out',
            reportOut,
          ],
          { stdout: { write() {} } },
          { adapter, scenario: SCENARIO },
        ),
      ).rejects.toMatchObject({ code: 'helper-identity-drift' })
      expect(existsSync(reportOut)).toBe(false)
      expect(readJson(path.join(workspace, 'evidence', 'capability-gap.json'))).toMatchObject({
        code: 'helper-identity-drift',
        capability: 'helper-build-identity',
      })
      expect(adapter.turns).toHaveLength(0)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('emits an explicit unavailable report when the pinned archive is unavailable', async () => {
    const workspace = makeWorkspace('provisioning')
    try {
      const scenarioDoc = {
        ...SCENARIO,
        source: {
          ...SCENARIO.source,
          archivePath: 'example/hadal-garden/does-not-exist.lowpoly',
        },
      }
      const reportOut = path.join(workspace, 'report.json')
      const status = await runHadalScenarioLive(
        {
          app: '/fake/Lowpoly Modler.app',
          helper: null,
          brief: '',
          sequence: 'A,B,C',
          designLabel: null,
          evidenceDir: path.join(workspace, 'evidence'),
          reportOut,
          scratchRoot: path.join(workspace, 'scratch'),
          hadal: true,
          useExisting: false,
          skipBlinded: false,
          expectedBuildId: '233110c79ab64148',
          expectedFingerprint: '01c49a8bbb3301d2',
          expectedBinarySha256:
            '6d1a76de2609386483bebf20d435803d1a5b7c2da97cbeaf374df68e77f2e0de',
        },
        { stdout: { write() {} } },
        { adapter: makeFakeHost(), scenario: scenarioDoc },
      )
      expect(status).toBe(1)
      const report = readJson(reportOut)
      expect(report.evidenceStatus).toBe('unavailable')
      expect(report.synthetic).toBe(false)
      expect(report.summary.armsAvailable).toBe(0)
      expect(validateHadalReport(report, scenarioDoc)).toEqual(report)
      expect(checkHadalInputProvisioning({ scenarioDoc }).status).toBe('unavailable')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('keeps local blinded scoring anonymized and explicitly missing frames unmeasured', () => {
    const workspace = makeWorkspace('blind')
    try {
      const blindDir = path.join(workspace, 'blind')
      const unitDir = path.join(blindDir, 'unit-abc123')
      mkdirSync(unitDir, { recursive: true })
      writeFileSync(
        path.join(unitDir, 'garden-view-frame-0.png'),
        Buffer.from(framePngBase64(0), 'base64'),
      )
      const scored = scoreHadalBlindDirectory({ blindDir, scenario: SCENARIO })
      expect(scored.units['unit-abc123'].status).toBe('partial')
      expect(scored.units['unit-abc123'].verdicts).toMatchObject({
        silhouette: 'partial',
        animationReadability: 'fail',
      })
      expect(scored.units['unit-abc123'].observed).toMatchObject({
        measuredFrames: 1,
        requiredFrames: 5,
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('builds matched Hadal input with unavailable arms kept open', () => {
    const input = buildHadalInputDocument({
      scenario: SCENARIO,
      rawRuns: [],
      armFailures: [
        { armId: 'A', code: 'grant-interrupted', attemptedRealCalls: 0 },
        { armId: 'B', code: 'arm-run-failed', attemptedRealCalls: 1 },
        { armId: 'C', code: 'arm-not-run', attemptedRealCalls: 0 },
      ],
    })
    expect(input.kind).toBe('specialist-benchmark-hadal-model-run')
    expect(input.synthetic).toBe(false)
    expect(input.attemptedRealCalls).toBe(0)
    expect(input.arms.map((arm) => arm.status)).toEqual([
      'unavailable',
      'unavailable',
      'unavailable',
    ])
    expect(input.arms[1].unavailable).toMatchObject({
      code: 'arm-run-failed',
      attemptedRealCalls: 1,
      claimedResult: null,
    })
  })
})
