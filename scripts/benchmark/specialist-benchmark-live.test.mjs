import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { decode, encode } from 'fast-png'
import { describe, expect, it } from 'vitest'

import {
  HADAL_CONTEXT_CALL_QUOTAS,
  buildHadalHostBrief,
  buildHadalInputDocument,
  createDefaultHadalAdapter,
  defaultHadalCapabilityGap,
  discardHadalDisposableCopy,
  mapHadalFinishStatus,
  openHadalDisposableCopy,
  parseOpencodeLinesDetailed,
  provisionIsolatedWdioHost,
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
const WDIO_TEST_BUILD = path.join(ROOT, 'src-tauri', 'target', 'wdio', 'release')
const ISOLATED_BUILD_READY =
  existsSync(path.join(WDIO_TEST_BUILD, 'lowpoly-modler')) &&
  existsSync(path.join(WDIO_TEST_BUILD, 'modler-mcp'))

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

function brightCyanFramePngBase64(frame) {
  const image = decode(new Uint8Array(Buffer.from(framePngBase64(frame), 'base64')))
  const width = image.width
  const height = image.height
  const channels = image.channels ?? image.data.length / (width * height)
  const data = new Uint8Array(image.data)
  const backgroundAt = (x, y) => {
    const offset = (y * width + x) * channels
    return (
      Math.abs(data[offset] - 245) <= 18 &&
      Math.abs(data[offset + 1] - 245) <= 18 &&
      Math.abs(data[offset + 2] - 245) <= 18
    )
  }
  const nearBackground = (x, y) => {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        if (backgroundAt(nx, ny)) return true
      }
    }
    return false
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (backgroundAt(x, y) || nearBackground(x, y)) continue
      const offset = (y * width + x) * channels
      data[offset] = 112
      data[offset + 1] = 224
      data[offset + 2] = 238
      if (channels === 4) data[offset + 3] = 255
    }
  }
  const bytes = encode({ width, height, data, channels, depth: 8 })
  return Buffer.from(bytes).toString('base64')
}

function writePngBase64(filePath, base64) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, Buffer.from(base64, 'base64'))
}

const HADAL_OBSERVED_BOOLEAN_KEYS = [
  'baselineReferenceAvailable',
  'loopClosed',
  'visibleRefinement',
  'meaningfulRefinement',
]

function fakeGroups() {
  return [
    { id: 'abyss', name: 'ABYSS   /   Nereid 07   •   Hex miniature', parentGroupId: null, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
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

function fakeMaterials(mutate = false) {
  const rows = [
    {
      id: 'base.pulse',
      name: 'Approach flash',
      color: [255, 229, 165, 255],
      emissive: [1, 0.58, 0.16],
      emissiveStrength: 1.55,
      unlit: false,
      faceCount: 168,
      partCount: 6,
      metallic: 0,
      roughness: 1,
    },
    {
      id: 'hadal.steel',
      name: 'Brushed steel',
      color: [96, 112, 128, 255],
      emissive: [0, 0, 0],
      emissiveStrength: 0,
      unlit: false,
      faceCount: 420,
      partCount: 12,
      metallic: 0.7,
      roughness: 0.35,
    },
  ]
  if (mutate) {
    rows.push({
      id: 'nereid.bridge-glow',
      name: 'Bridge glacial glow',
      color: [112, 224, 238, 255],
      emissive: [0.14, 0.7, 0.86],
      emissiveStrength: 1.75,
      unlit: false,
      faceCount: 24,
      partCount: 2,
      metallic: 0.05,
      roughness: 0.32,
    })
  }
  return rows
}

function fakeLighting(mutate = false) {
  return {
    kind: 'lighting',
    authored: {
      ambient: { color: [119, 155, 204], intensity: 0.08 },
      directional: {
        color: [228, 238, 255],
        direction: { x: -0.69, y: 0.53, z: 0.49 },
        intensity: 1.15,
      },
      ditheredLighting: true,
      glow: true,
    },
    effective: {
      ambient: { color: [119, 155, 204], intensity: 0.08 },
      directional: {
        color: [228, 238, 255],
        direction: { x: -0.69, y: 0.53, z: 0.49 },
        intensity: 1.15,
      },
      glow: true,
      enabled: true,
      pointLights: mutate
        ? [{ color: [112, 224, 238], intensity: 0.8, position: { x: 0, y: 0.2, z: 0 } }]
        : [],
    },
  }
}

function makeFakeHost(options = {}) {
  const state = {
    revision: 0,
    runId: null,
    currentRunId: null,
    currentPurpose: null,
    loadedSummary: null,
  }
  const adapter = {
    name: 'local-fake-host',
    maxActiveTurns: 0,
    activeTurns: 0,
    turns: [],
    openedCopies: [],
    discardedCopies: [],
    closedHosts: [],
    helperClients: 0,
    async closeHost(scope = {}) {
      adapter.closedHosts.push(scope.runId ?? null)
    },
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
      const wireBytes = role ? toolNames.length * 1500 : guided ? 66747 : 65799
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
      const copySha256 = sha256Buffer(copyBytes)
      if (copySha256 !== scenario.source.sha256) {
        throw new Error('disposable copy digest mismatch')
      }
      adapter.openedCopies.push({ runId, copyPath })
      state.runId = runId
      state.currentRunId = runId
      const freshRevision = options.freshRevision ?? scenario.resetPolicy.freshSessionRevision ?? 0
      const freshGeneration = options.freshGeneration ?? 'gen-fresh'
      const freshSummary = {
        kind: 'summary',
        revision: freshRevision,
        projectName: options.freshProjectName ?? 'Untitled project',
        generation: freshGeneration,
        selection: { partIds: [], groupIds: [], faceIds: [] },
        totals: {
          partCount: options.freshPartCount ?? 0,
          groupCount: options.freshGroupCount ?? 0,
          faceCount: 0,
          clipCount: options.freshClipCount ?? 0,
          materialCount: 0,
          paintableFaceCount: 0,
        },
        groups: [],
        nextCursor: null,
      }
      const loadedRevision = options.loadedRevision ?? expectedRevision ?? 1
      const loadedGeneration = options.loadedGeneration ?? 'gen-hadal'
      const loadedSummary = {
        kind: 'summary',
        revision: loadedRevision,
        projectName: options.loadedProjectName ?? 'Untitled project',
        generation: loadedGeneration,
        selection: { partIds: [], groupIds: [], faceIds: [] },
        totals: {
          partCount: options.loadedPartCount ?? (options.blankReset ? 0 : 240),
          groupCount: options.loadedGroupCount ?? (options.blankReset ? 0 : 20),
          faceCount: options.blankReset ? 0 : 1000,
          clipCount: options.loadedClipCount ?? (options.blankReset ? 0 : 1),
          materialCount: options.blankReset ? 0 : 11,
          paintableFaceCount: options.blankReset ? 0 : 22,
        },
        groups: [],
        nextCursor: null,
      }
      state.revision = loadedRevision
      state.loadedSummary = loadedSummary
      const defaultTransition = {
        outcome: options.transitionOutcome ?? 'opened',
        freshRevision: freshSummary.revision,
        loadedRevision,
        freshGeneration,
        loadedGeneration,
        terminalRevision: loadedRevision,
        terminalGeneration: loadedGeneration,
        savedRevision: options.savedRevision ?? loadedRevision,
        dirty: options.dirty ?? false,
        projectReplacedReacquired: options.projectReplacedReacquired ?? true,
        projectReplacedCount: 1,
        reacquiredRevision: loadedRevision,
        reacquiredGeneration: loadedGeneration,
        copyBasename: path.basename(copyPath),
        copySha256,
      }
      const transition = Object.prototype.hasOwnProperty.call(options, 'transition')
        ? options.transition
        : defaultTransition
      const setupEvents = Object.prototype.hasOwnProperty.call(options, 'setupEvents')
        ? options.setupEvents
        : [
            {
              seq: 0,
              tool: 'open_project',
              phase: 'harness-setup',
              requestBytes: 48,
              responseBytes: 180,
              elapsedMs: 5,
              offsetMs: 0,
              errorCode: null,
            },
            {
              seq: 1,
              tool: 'open_project',
              phase: 'harness-setup',
              requestBytes: 40,
              responseBytes: 180,
              elapsedMs: 4,
              offsetMs: 5,
              errorCode: 'project-replaced',
            },
            {
              seq: 2,
              tool: 'inspect_scene',
              phase: 'harness-setup',
              baseRevision: loadedRevision,
              revision: loadedRevision,
              requestBytes: 24,
              responseBytes: 260,
              elapsedMs: 2,
              offsetMs: 9,
              errorCode: null,
            },
            {
              seq: 3,
              tool: 'open_project',
              phase: 'harness-setup',
              requestBytes: 40,
              responseBytes: 200,
              elapsedMs: 4,
              offsetMs: 11,
              errorCode: null,
            },
            {
              seq: 4,
              tool: 'inspect_scene',
              phase: 'harness-setup',
              baseRevision: loadedRevision,
              revision: loadedRevision,
              requestBytes: 24,
              responseBytes: 260,
              elapsedMs: 2,
              offsetMs: 15,
              errorCode: null,
            },
          ]
      return {
        summary: loadedSummary,
        freshSummary,
        transition,
        setupEvents,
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
        cwd: params.cwd,
        agent: params.agent,
        env: params.env ?? null,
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
        if (armId === 'A' || armId === 'B') revision = 9
        else if (role === 'blockout') revision = 3
        else if (role === 'geometry') revision = 5
        else if (role === 'surface') revision = 7
        else if (role === 'animation') revision = 9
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
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 1 })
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
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 1 })
          toolEvent(2, 'lowpoly_modler_apply_edits', { baseRevision: 1, commands: [] }, { ok: true, revision: 9 })
        } else if (armId === 'B') {
          toolEvent(1, 'lowpoly_modler_specialist_brief', { role: 'director' }, { ok: true, stage: 'director' })
          toolEvent(
            2,
            'lowpoly_modler_specialist_handoff',
            { fromRole: 'director', nextRole: 'blockout', baseline: { revision: 1 } },
            { accepted: true, fromRole: 'director', nextRole: 'blockout', baseline: { revision: 1 } },
          )
          toolEvent(3, 'lowpoly_modler_apply_edits', { baseRevision: 1, commands: [] }, { ok: true, revision: 9 })
        } else if (role === 'reviewer') {
          toolEvent(1, 'lowpoly_modler_review_model', { baseRevision: revision }, { ok: true, revision })
          toolEvent(
            2,
            'lowpoly_modler_render_scene',
            { baseRevision: revision, cameraId: 'garden-view', frame: 0 },
            { ok: true, revision },
          )
        } else if (role === 'director') {
          toolEvent(1, 'lowpoly_modler_inspect_scene', { query: { kind: 'summary' } }, { ok: true, revision: 1 })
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
    createHelperClient(params = {}) {
      adapter.helperClients += 1
      if (params?.purpose) state.currentPurpose = params.purpose
      if (params?.runId) state.currentRunId = params.runId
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
            const base = state.loadedSummary ?? {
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
            }
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'summary',
                revision: state.revision,
                projectName: base.projectName,
                generation: base.generation,
                selection: { partIds: [], groupIds: [], faceIds: [] },
                totals: { ...base.totals },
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
            const groups = fakeGroups()
            if (options.mutateCave && state.currentPurpose !== 'baseline') {
              groups[4].position = { x: 0.5, y: 0, z: 0 }
            }
            return {
              isError: false,
              errorCode: null,
              structuredContent: { kind: 'groups', revision: state.revision, items: groups, nextCursor: null },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'materials') {
            const mutate =
              options.mutateMaterials !== false &&
              state.currentPurpose !== 'baseline' &&
              !options.unchangedGoals
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'materials',
                revision: state.revision,
                items: fakeMaterials(mutate),
                nextCursor: null,
              },
              text: '{}',
              images: [],
            }
          }
          if (query.kind === 'lighting') {
            const mutate =
              options.mutateMaterials !== false &&
              state.currentPurpose !== 'baseline' &&
              !options.unchangedGoals
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                ...fakeLighting(mutate),
                revision: state.revision,
              },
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
            const baselineMismatch =
              Array.isArray(options.baselineMismatchRuns) &&
              options.baselineMismatchRuns.includes(state.currentRunId) &&
              state.currentPurpose === 'baseline'
            const mutateNormals =
              (Boolean(options.mutateNormals) && state.currentPurpose !== 'baseline') ||
              baselineMismatch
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
            const range = query.frameRange ?? { start: 0, end: 192, step: 16 }
            if (range.start === 0 && range.end === 0) {
              const scale =
                state.currentPurpose === 'baseline' || options.unchangedGoals ? 1 : 0.9
              return {
                isError: false,
                errorCode: null,
                structuredContent: {
                  kind: 'motion-analysis',
                  revision: state.revision,
                  clipId: query.clipId,
                  status: 'complete',
                  measured: true,
                  evaluatedFrameCount: 1,
                  targets: [
                    {
                      targetId: query.targetIds?.[0] ?? 'nereid',
                      nodeKind: 'group',
                      measured: true,
                      bounds: {
                        min: { x: -0.1 * scale, y: -0.05 * scale, z: -0.5 * scale },
                        max: { x: 0.1 * scale, y: 0.05 * scale, z: 0.5 * scale },
                      },
                    },
                  ],
                },
                text: '{}',
                images: [],
              }
            }
            const evaluatedFrames = []
            for (let frame = range.start; frame <= range.end; frame += range.step) {
              evaluatedFrames.push(frame)
            }
            const truncated = options.railTruncatedOnce && !state.railTruncatedOnce
            if (truncated) state.railTruncatedOnce = true
            return {
              isError: false,
              errorCode: null,
              structuredContent: {
                kind: 'motion-analysis',
                revision: state.revision,
                clipId: query.clipId,
                status: truncated ? 'partial' : 'complete',
                measured: !truncated,
                evaluatedFrameCount: truncated ? 2 : evaluatedFrames.length,
                evaluatedFrames: truncated ? evaluatedFrames.slice(0, 2) : evaluatedFrames,
                truncation: truncated ? { reason: 'vertex-budget', budget: 250000 } : null,
                work: {
                  vertexSampleBudget: 250000,
                  vertexSamples: truncated ? 244000 : 148226,
                },
                targets: truncated
                  ? []
                  : [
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

const HADAL_BRIEF_KEYS = [
  'approvedCheckpoints',
  'baseline',
  'objective',
  'palette',
  'protectedLandmarks',
  'stableIds',
  'stage',
  'units',
  'userIntent',
  'version',
  'viewReferences',
]

function assertIsolatedHadalModelTurn(turn, { expectRoleConfig = false } = {}) {
  const configPath = path.join(turn.cwd, 'opencode.json')
  expect(turn.env).toMatchObject({
    OPENCODE_CONFIG: configPath,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    XDG_CONFIG_HOME: path.join(turn.cwd, '.opencode-config'),
  })
  const config = readJson(configPath)
  expect(turn.agent).not.toBe('build')
  expect(config.agents?.[turn.agent]).toMatchObject({
    mode: 'primary',
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'lowpoly_modler_*', resource: '*', effect: 'allow' },
    ],
  })
  expect(config.agents?.[turn.agent]?.system).toContain(
    'requested finish revision 9 means the final committed document revision must be exactly 9',
  )
  expect(config.agents?.[turn.agent]?.system).toContain('dslVersion')
  expect(config.agents?.[turn.agent]?.system).toContain('never replay a stale-revision write')
  const command = config.mcp?.servers?.lowpoly_modler?.command
  expect(Array.isArray(command)).toBe(true)
  const configIndex = command.indexOf('--specialist-config')
  if (!expectRoleConfig) {
    expect(configIndex).toBe(-1)
    return
  }
  expect(configIndex).toBeGreaterThan(0)
  const hostConfig = readJson(command[configIndex + 1])
  if (hostConfig.role === undefined) {
    expect(Object.keys(hostConfig).sort()).toEqual(['brief', 'version'])
  } else {
    expect(Object.keys(hostConfig).sort()).toEqual([
      'brief',
      'delegation',
      'role',
      'version',
    ])
    expect(hostConfig.delegation).toMatchObject({
      runId: expect.stringMatching(/^run-/),
      specialistId: expect.stringMatching(/^specialist-/),
    })
  }
  expect(Object.keys(hostConfig.brief).sort()).toEqual(HADAL_BRIEF_KEYS)
  expect(hostConfig.brief).toMatchObject({
    version: 1,
    userIntent: SCENARIO.refinementBrief.prompt,
    units: { length: 'meters', up: '+Y', forward: '+Z' },
    palette: [],
    stage: 'director',
    objective: SCENARIO.stages[0].objective,
    protectedLandmarks: SCENARIO.protectedProperties.properties.map((property) => ({
      id: property.id,
      description: property.label,
    })),
    stableIds: [],
    approvedCheckpoints: [{ id: 'brief-approved', label: 'User brief approved' }],
    viewReferences: [{ id: 'garden-view', view: 'garden-view' }],
    baseline: {
      projectName: 'Untitled project',
      generation: 'gen-hadal',
      revision: 1,
    },
  })
}

function processesMatching(fragment) {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  if (result.status !== 0) return []
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes(fragment))
    .map((line) => {
      const match = /^(\d+)\s+(.*)$/.exec(line)
      return match ? { pid: Number(match[1]), command: match[2] } : null
    })
    .filter(Boolean)
}

async function waitForNoProcess(fragment, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (processesMatching(fragment).length === 0) return []
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return processesMatching(fragment)
}

function snapshotPathState(paths) {
  const snapshot = {}
  for (const target of paths) {
    try {
      const stat = statSync(target)
      const entry = {
        exists: true,
        directory: stat.isDirectory(),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }
      if (stat.isDirectory()) {
        const entries = []
        const walk = (directory, prefix = '') => {
          for (const name of readdirSync(directory).sort()) {
            const full = path.join(directory, name)
            let childStat
            try {
              childStat = statSync(full)
            } catch {
              continue
            }
            entries.push(
              `${prefix}${name}:${childStat.isDirectory() ? 'd' : 'f'}:${childStat.size}:${childStat.mtimeMs}`,
            )
            if (childStat.isDirectory()) walk(full, `${prefix}${name}/`)
          }
        }
        walk(target)
        entry.entries = entries
      }
      snapshot[target] = entry
    } catch {
      snapshot[target] = { exists: false }
    }
  }
  return snapshot
}

function shortSocketDirs() {
  try {
    return readdirSync(path.join(tmpdir(), 'opencode'))
      .filter((name) => name.startsWith('lm-'))
      .sort()
  } catch {
    return []
  }
}

async function runSingleFailure(options) {
  const workspace = makeWorkspace('failure')
  try {
    const adapter = makeFakeHost(options)
    const status = await runHadalLive(
      [
        '--hadal',
        '--app',
        '/fake/Lowpoly Modler.app',
        '--sequence',
        'A',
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
    const partial = readJson(
      path.join(workspace, 'evidence', 'captured-hadal-partial.json'),
    )
    const identities = readJson(
      path.join(workspace, 'evidence', 'baseline-identities.json'),
    )
    return {
      status,
      armFailures: partial.armFailures,
      identities,
      closedHosts: [...adapter.closedHosts],
      turns: adapter.turns.length,
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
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
        expect(arm.finish.actualRevision).toBe(9)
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
          step: 16,
          evaluatedFrameCount: 13,
        })
        expect(arm.goalVerification).toMatchObject({
          vesselLength: {
            status: 'measured',
            baselineMeters: 1,
            finalMeters: 0.9,
            targetMeters: 0.9,
            ratio: 0.9,
            withinTolerance: true,
          },
          bridgeIllumination: {
            status: 'measured',
            detected: true,
            lightingChanged: true,
          },
        })
        expect(arm.blindedScore.meanScore).toBeLessThan(1)
        expect(arm.blindedScore.observed).toMatchObject({
          measuredFrames: 5,
          requiredFrames: 5,
          baselineReferenceAvailable: true,
        })
        expect(Object.keys(arm.blindedScore.observed).sort()).toEqual(
          [
            'baselineBrightPixels',
            'baselineCyanPixels',
            'baselineEdgeContrast',
            'baselineLuminance',
            'baselineReferenceAvailable',
            'baselineWideColors',
            'distinctFrameHashes',
            'loopClosed',
            'loopFrameDelta',
            'maxNonLoopFrameDelta',
            'maxQuantizedColors',
            'meanBrightPixels',
            'meanChangedFromBaseline',
            'meanCyanPixels',
            'meanEdgeContrast',
            'meanLuminance',
            'meanWideColors',
            'meaningfulRefinement',
            'measuredFrames',
            'requiredFrames',
            'visibleRefinement',
          ].sort(),
        )
        for (const key of HADAL_OBSERVED_BOOLEAN_KEYS) {
          expect(typeof arm.blindedScore.observed[key]).toBe('boolean')
        }
        expect(arm.blindedScore.reconciliation).toMatchObject({
          objectivePreservation: 'preserved',
          finishRevisionMatched: true,
        })
        expect(arm.blindedScore.reconciliation.consistent).toBe(false)
        expect(arm.blindedScore.reconciliation.conflicts).toContain(
          'blind-preservation-not-pass-objective-audit-preserved',
        )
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
      expect(adapter.closedHosts).toEqual(['A-r1', 'B-r1', 'C-r1'])
      const baselineIdentities = readJson(path.join(evidenceDir, 'baseline-identities.json'))
      expect(baselineIdentities).toMatchObject({
        kind: 'specialist-benchmark-hadal-baseline-identities',
        exactMatch: true,
        sourceSha256: SCENARIO.source.sha256,
      })
      expect(baselineIdentities.arms).toHaveLength(3)
      expect(
        baselineIdentities.arms.every(
          (entry) => entry.status === 'captured' && entry.digest === baselineIdentities.firstDigest,
        ),
      ).toBe(true)
      for (const arm of report.arms) {
        expect(arm.stages[0].baselineRevision).toBe(1)
      }
      const rawA = readJson(path.join(evidenceDir, 'runs', 'A-r1', 'run.json'))
      expect(rawA.armInput.baselineIdentity.digest).toBe(baselineIdentities.firstDigest)
      expect(rawA.transition).toMatchObject({
        outcome: 'opened',
        freshRevision: 0,
        loadedRevision: 1,
        savedRevision: 1,
        dirty: false,
      })
      const prompts = adapter.turns.map((turn) => turn.prompt)
      expect(prompts[0]).toBe(SCENARIO.refinementBrief.prompt)
      expect(prompts[1]).toContain('guided single-context staged work')
      expect(prompts[1]).toMatch(/EIGHT successful committed apply_edits batches/)
      expect(prompts[1]).toContain('stale-revision')
      expect(prompts[1]).toContain('transform-group')
      expect(prompts.slice(2).join('\n')).toContain('garden-view')
      expect(prompts.slice(2).join('\n')).toContain('90 cm')
      expect(prompts.slice(2).join('\n')).toMatch(/TWO committed apply_edits batches/)
      expect(prompts.slice(2).join('\n')).toMatch(/THREE committed apply_edits batches/)
      for (const turn of adapter.turns) {
        assertIsolatedHadalModelTurn(turn, {
          expectRoleConfig: turn.armId !== 'A',
        })
      }
      const roleConfigs = adapter.turns
        .filter((turn) => turn.armId === 'C')
        .map((turn) => {
          const config = readJson(path.join(turn.cwd, 'opencode.json'))
          const command = config.mcp.servers.lowpoly_modler.command
          return readJson(command[command.indexOf('--specialist-config') + 1])
        })
      expect(roleConfigs.map((config) => config.role)).toEqual(SCENARIO.stages.map((stage) => stage.role))
      expect(sha256Buffer(readFileSync(SOURCE_ARCHIVE))).toBe(sourceBefore)
      expect(readJson(path.join(evidenceDir, 'captured-hadal-input.json')).arms).toHaveLength(3)
      const blindRoots = readdirSync(path.join(evidenceDir, 'blind'))
      expect(blindRoots).toHaveLength(1)
      const scoresPath = path.join(evidenceDir, 'blind', blindRoots[0], 'scores.json')
      const blindScores = readJson(scoresPath)
      expect(Object.keys(blindScores)).toHaveLength(3)
      for (const [unitId, unitScore] of Object.entries(blindScores)) {
        expect(unitId).toMatch(/^unit-[A-Za-z0-9._-]+$/)
        expect(unitScore.status).toBe('scored')
        expect(Object.keys(unitScore.verdicts).sort()).toEqual(
          SCENARIO.blindedScoringRubric.criteria.map((criterion) => criterion.id).sort(),
        )
        expect(unitScore.observed.baselineReferenceAvailable).toBe(true)
        for (const key of ['baselineReferenceAvailable', 'loopClosed', 'visibleRefinement', 'meaningfulRefinement']) {
          expect(typeof unitScore.observed[key]).toBe('boolean')
        }
        expect(Number.isFinite(unitScore.observed.meanChangedFromBaseline)).toBe(true)
      }
      const blindScoresText = readFileSync(scoresPath, 'utf8')
      expect(blindScoresText).not.toMatch(/A-r1|B-r1|C-r1/)
      expect(blindScoresText).not.toMatch(/\/(Users|home|private|tmp|var)\//)
      expect(JSON.stringify(report)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('reports intentionally changed cave composition and unchanged goal controls honestly', async () => {
    const run = async (options, name) => {
      const workspace = makeWorkspace(name)
      try {
        const adapter = makeFakeHost(options)
        const reportOut = path.join(workspace, 'report.json')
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
            reportOut,
          ],
          { stdout: { write() {} } },
          { adapter, scenario: SCENARIO },
        )
        expect(status).toBe(0)
        const report = readJson(reportOut)
        expect(validateHadalReport(report, SCENARIO)).toEqual(report)
        return report
      } finally {
        rmSync(workspace, { recursive: true, force: true })
      }
    }
    const changedCave = await run({ mutateCave: true }, 'cave-control')
    for (const arm of changedCave.arms) {
      expect(arm.protectedAudit).toMatchObject({
        caveCompositionPreserved: false,
        hatchDetailsPreserved: true,
        railMountsPreserved: true,
        loopPreserved: true,
        status: 'changed',
      })
      expect(arm.blindedScore.reconciliation).toMatchObject({
        objectivePreservation: 'changed',
      })
      expect(arm.goalVerification.vesselLength.withinTolerance).toBe(true)
    }
    const unchanged = await run({ unchangedGoals: true }, 'unchanged-control')
    for (const arm of unchanged.arms) {
      expect(arm.protectedAudit.status).toBe('preserved')
      expect(arm.goalVerification).toMatchObject({
        vesselLength: {
          status: 'measured',
          finalMeters: 1,
          targetMeters: 0.9,
          withinTolerance: false,
        },
        bridgeIllumination: {
          status: 'measured',
          detected: false,
          lightingChanged: false,
        },
      })
      expect(arm.blindedScore.meanScore).toBeLessThan(1)
      expect(arm.blindedScore.reconciliation).toMatchObject({
        objectivePreservation: 'preserved',
        finishRevisionMatched: true,
        consistent: false,
      })
      expect(arm.blindedScore.reconciliation.conflicts).toContain(
        'blind-preservation-not-pass-objective-audit-preserved',
      )
    }
  })

  it('bounds rail travel sampling and coarsens after a vertex-budget truncation', async () => {
    const workspace = makeWorkspace('rail-bounds')
    try {
      const adapter = makeFakeHost({ railTruncatedOnce: true })
      const status = await runHadalLive(
        [
          '--hadal',
          '--app',
          '/fake/Lowpoly Modler.app',
          '--sequence',
          'A',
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
      expect(status).toBe(0)
      const raw = readJson(
        path.join(workspace, 'evidence', 'runs', 'A-r1', 'run.json'),
      )
      expect(raw.evaluator.railTravel).toMatchObject({
        status: 'measured',
        startFrame: 0,
        endFrame: 192,
        maxDisplacementMeters: 0.42,
        step: 192,
        evaluatedFrameCount: 2,
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('accounts call budget stops separately and keeps bounded per-context quotas', () => {
    expect(mapHadalFinishStatus({ killedReason: 'budget-exceeded' })).toBe('budget-exceeded')
    expect(mapHadalFinishStatus({ killedReason: 'timeout' })).toBe('timeout')
    expect(mapHadalFinishStatus({ error: 'provider failed' })).toBe('failed')
    expect(mapHadalFinishStatus({ killedReason: null, exitCode: 0 })).toBe('completed')
    const quotas = SCENARIO.stages.map((stage) => HADAL_CONTEXT_CALL_QUOTAS[stage.id])
    expect(quotas.every((quota) => Number.isSafeInteger(quota) && quota > 0)).toBe(true)
    expect(quotas.reduce((sum, quota) => sum + quota, 0)).toBeLessThanOrEqual(
      SCENARIO.budget.maxCalls,
    )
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
          expectedBuildId: 'd481a18341690ae2',
          expectedFingerprint: 'fbd74137e733888e',
          expectedBinarySha256:
            '9250051e3ef804ec7e190d15c5f5f66d027d1016fa30f096fb86409227d32309',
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

  it('scores changed frames against baseline reference and rejects broken loops', () => {
    const workspace = makeWorkspace('blind-reference')
    try {
      const referenceFrame = (frame) => framePngBase64(frame === 192 ? 0 : frame)
      const scoreBlind = (name, unitFrameBase64) => {
        const blindDir = path.join(workspace, name)
        for (const frame of HADAL_APPROVED_FRAMES) {
          writePngBase64(
            path.join(blindDir, 'reference', `garden-view-frame-${frame}.png`),
            referenceFrame(frame),
          )
          writePngBase64(
            path.join(blindDir, 'unit-ref', `garden-view-frame-${frame}.png`),
            unitFrameBase64(frame),
          )
        }
        return scoreHadalBlindDirectory({ blindDir, scenario: SCENARIO })
      }
      const positive = scoreBlind(
        'positive',
        (frame) => brightCyanFramePngBase64(frame === 192 ? 0 : frame),
      )
      const positiveUnit = positive.units['unit-ref']
      expect(positiveUnit.status).toBe('scored')
      expect(positiveUnit.observed).toMatchObject({
        measuredFrames: 5,
        requiredFrames: 5,
        baselineReferenceAvailable: true,
        loopClosed: true,
        visibleRefinement: true,
        meaningfulRefinement: true,
      })
      expect(positiveUnit.observed.meanChangedFromBaseline).toBeGreaterThanOrEqual(0.008)
      expect(positiveUnit.observed.meanBrightPixels).toBeGreaterThan(
        positiveUnit.observed.baselineBrightPixels,
      )
      expect(positiveUnit.observed.meanCyanPixels).toBeGreaterThan(
        positiveUnit.observed.baselineCyanPixels,
      )
      expect(positiveUnit.observed.meanEdgeContrast).toBe(
        positiveUnit.observed.baselineEdgeContrast,
      )
      expect(positiveUnit.verdicts.finish).toBe('pass')
      expect(positiveUnit.verdicts.animationReadability).toBe('pass')
      expect(positiveUnit.verdicts.preservation).toBe('pass')

      const negative = scoreBlind(
        'negative',
        (frame) => brightCyanFramePngBase64(frame === 192 ? 64 : frame),
      )
      const negativeUnit = negative.units['unit-ref']
      expect(negativeUnit.status).toBe('scored')
      expect(negativeUnit.observed).toMatchObject({
        measuredFrames: 5,
        requiredFrames: 5,
        baselineReferenceAvailable: true,
        loopClosed: false,
      })
      expect(negativeUnit.observed.meanChangedFromBaseline).toBeGreaterThanOrEqual(0.008)
      expect(negativeUnit.verdicts.animationReadability).not.toBe('pass')
      expect(negativeUnit.verdicts.preservation).not.toBe('pass')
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

  it('enforces fresh and loaded revisions, scene identity and saved transition evidence', async () => {
    const cases = [
      { options: { freshRevision: 1 }, code: 'reset-revision-mismatch' },
      { options: { loadedRevision: 2 }, code: 'reset-revision-mismatch' },
      { options: { loadedProjectName: 'Wrong project' }, code: 'reset-scene-identity-mismatch' },
      { options: { loadedPartCount: 239 }, code: 'reset-scene-identity-mismatch' },
      { options: { loadedGroupCount: 19 }, code: 'reset-scene-identity-mismatch' },
      { options: { loadedClipCount: 2 }, code: 'reset-scene-identity-mismatch' },
      { options: { loadedGeneration: 'gen-fresh' }, code: 'reset-transition-mismatch' },
      { options: { dirty: true }, code: 'reset-transition-mismatch' },
      { options: { savedRevision: 0 }, code: 'reset-transition-mismatch' },
      { options: { freshPartCount: 1 }, code: 'reset-transition-mismatch' },
      { options: { transitionOutcome: 'pending' }, code: 'reset-transition-mismatch' },
      { options: { transition: null }, code: 'reset-transition-mismatch' },
      { options: { transition: { outcome: 'opened' } }, code: 'reset-transition-mismatch' },
    ]
    for (const entry of cases) {
      const result = await runSingleFailure(entry.options)
      expect(result.status).toBe(0)
      expect(result.armFailures[0]).toMatchObject({ armId: 'A', code: entry.code })
      expect(result.turns).toBe(0)
      expect(result.closedHosts).toEqual(['A-r1'])
      expect(result.identities.arms).toEqual([
        { runId: 'A-r1', armId: 'A', status: 'unavailable', code: entry.code },
      ])
    }
  })

  it('preserves stale open errors and bounded open timeouts without retry or model turns', async () => {
    for (const code of [
      'stale-revision',
      'invalid-arguments',
      'stale',
      'confirmation-required',
      'failed',
      'reset-open-timeout',
    ]) {
      const result = await runSingleFailure({
        openFailures: { 'A-r1': { code, message: `${code} during reset open` } },
      })
      expect(result.status).toBe(0)
      expect(result.armFailures[0]).toMatchObject({ armId: 'A', code })
      expect(result.turns).toBe(0)
      expect(result.closedHosts).toEqual(['A-r1'])
    }
  })

  it('rejects a mismatched baseline identity across arms and records exact identities', async () => {
    const workspace = makeWorkspace('baseline-mismatch')
    try {
      const evidenceDir = path.join(workspace, 'evidence')
      const adapter = makeFakeHost({ baselineMismatchRuns: ['B-r1'] })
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
          path.join(workspace, 'scratch'),
          '--report-out',
          path.join(workspace, 'report.json'),
        ],
        { stdout: { write() {} } },
        { adapter, scenario: SCENARIO },
      )
      expect(status).toBe(0)
      const report = readJson(path.join(workspace, 'report.json'))
      expect(validateHadalReport(report, SCENARIO)).toEqual(report)
      expect(report.evidenceStatus).toBe('partial-real-evidence')
      expect(report.summary).toMatchObject({
        armsAvailable: 2,
        armsUnavailable: 1,
        claimedWin: null,
      })
      const armB = report.arms.find((entry) => entry.armId === 'B')
      expect(armB.status).toBe('unavailable')
      expect(armB.unavailable).toMatchObject({ code: 'baseline-identity-mismatch' })
      expect(armB.blindedScore.nativeOnlyEligible).toBe(false)
      const identities = readJson(path.join(evidenceDir, 'baseline-identities.json'))
      expect(identities.exactMatch).toBe(false)
      expect(identities.arms.map((entry) => [entry.runId, entry.status])).toEqual([
        ['A-r1', 'captured'],
        ['B-r1', 'mismatch'],
        ['C-r1', 'captured'],
      ])
      const [armAIdentity, armBIdentity, armCIdentity] = identities.arms
      expect(armAIdentity.digest).toBe(armCIdentity.digest)
      expect(armBIdentity.digest).not.toBe(armAIdentity.digest)
      expect(armAIdentity.identity).toMatchObject({
        revision: 1,
        projectName: 'Untitled project',
        generation: 'gen-hadal',
        sourceSha256: SCENARIO.source.sha256,
        copySha256: SCENARIO.source.sha256,
      })
      expect(JSON.stringify(identities)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
      const rawA = readJson(path.join(evidenceDir, 'runs', 'A-r1', 'run.json'))
      expect(rawA.armInput.baselineIdentity.digest).toBe(armAIdentity.digest)
      expect(rawA.transition.outcome).toBe('opened')
      expect(adapter.closedHosts).toEqual(['A-r1', 'B-r1', 'C-r1'])
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('reports a typed capability gap for a missing or invalid isolated wdio test build', async () => {
    const workspace = makeWorkspace('wdio-gap')
    try {
      const scratchRoot = path.join(workspace, 'scratch')
      const missing = path.join(workspace, 'missing-build')
      const adapter = createDefaultHadalAdapter({ wdioTestBuild: missing, scratchRoot })
      const capabilities = await adapter.capabilities()
      expect(capabilities).toMatchObject({
        ok: false,
        supported: false,
        code: 'wdio-test-build-invalid',
        capability: 'isolated-wdio-test-host',
      })
      const badBuild = path.join(workspace, 'bad-build')
      mkdirSync(badBuild)
      writeFileSync(path.join(badBuild, 'lowpoly-modler'), 'not-a-wdio-test-build')
      writeFileSync(path.join(badBuild, 'modler-mcp'), 'not-a-helper')
      chmodSync(path.join(badBuild, 'lowpoly-modler'), 0o755)
      chmodSync(path.join(badBuild, 'modler-mcp'), 0o755)
      const badAdapter = createDefaultHadalAdapter({
        wdioTestBuild: badBuild,
        scratchRoot: path.join(workspace, 'scratch-bad'),
      })
      const badCapabilities = await badAdapter.capabilities()
      expect(badCapabilities).toMatchObject({
        ok: false,
        code: 'wdio-test-build-invalid',
        capability: 'isolated-wdio-test-host',
      })
      expect(badCapabilities.detail).toContain('scripted open marker')

      const evidenceDir = path.join(workspace, 'evidence')
      const reportOut = path.join(workspace, 'report.json')
      await expect(
        runHadalLive(
          [
            '--hadal',
            '--wdio-test-build',
            missing,
            '--evidence-dir',
            evidenceDir,
            '--scratch-root',
            path.join(workspace, 'scratch-run'),
            '--report-out',
            reportOut,
          ],
          { stdout: { write() {} } },
          { scenario: SCENARIO },
        ),
      ).rejects.toMatchObject({ code: 'wdio-test-build-invalid' })
      expect(existsSync(reportOut)).toBe(false)
      const gap = readJson(path.join(evidenceDir, 'capability-gap.json'))
      expect(gap).toMatchObject({
        kind: 'specialist-benchmark-hadal-capability-gap',
        status: 'unavailable',
        code: 'wdio-test-build-invalid',
        capability: 'isolated-wdio-test-host',
      })
      expect(JSON.stringify(gap)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('builds a strict valid Hadal modeling brief for guided and role configs', () => {
    const brief = buildHadalHostBrief(SCENARIO, {
      projectName: 'Untitled project',
      generation: 'project#1.1.1.1',
      revision: 1,
    })
    expect(Object.keys(brief).sort()).toEqual(HADAL_BRIEF_KEYS)
    expect(brief).toMatchObject({
      version: 1,
      userIntent: SCENARIO.refinementBrief.prompt,
      units: { length: 'meters', up: '+Y', forward: '+Z' },
      palette: [],
      stage: 'director',
      objective: SCENARIO.stages[0].objective,
      protectedLandmarks: SCENARIO.protectedProperties.properties.map((property) => ({
        id: property.id,
        description: property.label,
      })),
      stableIds: [],
      approvedCheckpoints: [{ id: 'brief-approved', label: 'User brief approved' }],
      viewReferences: [{ id: 'garden-view', view: 'garden-view' }],
      baseline: {
        projectName: 'Untitled project',
        generation: 'project#1.1.1.1',
        revision: 1,
      },
    })
  })

  it.skipIf(!ISOLATED_BUILD_READY)(
    'release helper accepts the strict Hadal guided and role host configurations',
    () => {
      const workspace = makeWorkspace('host-config')
      try {
        const helperPath = path.join(WDIO_TEST_BUILD, 'modler-mcp')
        const brief = buildHadalHostBrief(SCENARIO, {
          projectName: 'Untitled project',
          generation: 'project#1.1.1.1',
          revision: 1,
        })
        const configs = [
          { name: 'guided', doc: { version: 1, brief } },
          ...SCENARIO.stages.map((stage) => ({
            name: stage.role,
            doc: {
              version: 1,
              role: stage.role,
              delegation: {
                runId: 'run-R-r1',
                specialistId: `specialist-${stage.role}`,
              },
              brief,
            },
          })),
        ]
        const input = [
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'hadal-config-test', version: '1' },
            },
          }),
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized',
            params: {},
          }),
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        ].join('\n') + '\n'
        for (const entry of configs) {
          const configPath = path.join(workspace, `${entry.name}.json`)
          writeFileSync(configPath, `${JSON.stringify(entry.doc, null, 2)}\n`, 'utf8')
          const result = spawnSync(
            helperPath,
            ['--profile', 'compact', '--specialist-config', configPath],
            { input, encoding: 'utf8', timeout: 10000 },
          )
          expect(result.error).toBeUndefined()
          expect(result.stderr).not.toContain('invalid-host-config')
          expect(result.status).toBe(0)
          expect(result.stdout).toContain('"modler/buildIdentity"')
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(!ISOLATED_BUILD_READY)(
    'runs a real isolated WDIO reset through the scripted open route and cleans up',
    async () => {
      const workspace = makeWorkspace('isolated-reset')
      const scratchRoot = path.join(workspace, 'scratch')
      let adapter = null
      try {
        const sourceBefore = sha256Buffer(readFileSync(SOURCE_ARCHIVE))
        const uid = typeof process.getuid === 'function' ? process.getuid() : 0
        const userPaths = [
          path.join('/tmp', `lowpoly-modler-${uid}`),
          path.join(homedir(), 'Library', 'WebKit', 'dev.lowpolymodler.desktop'),
          path.join(homedir(), 'Library', 'WebKit', 'lowpoly-modler'),
          path.join(homedir(), 'Library', 'Application Support', 'dev.lowpolymodler.desktop'),
          path.join(homedir(), 'Library', 'Preferences', 'dev.lowpolymodler.desktop.plist'),
        ]
        const userBefore = snapshotPathState(userPaths)
        const socketsBefore = shortSocketDirs()
        const copy = stageHadalDisposableCopy({
          scenario: SCENARIO,
          scratchRoot,
          runId: 'R-r1',
        })
        const copyBefore = sha256Buffer(readFileSync(copy.copyPath))
        const host = provisionIsolatedWdioHost({
          testBuildDir: WDIO_TEST_BUILD,
          scratchRoot,
        })
        expect(host.markerVerified).toBe(true)
        expect(existsSync(host.binaryPath)).toBe(true)
        expect(existsSync(host.helperPath)).toBe(true)
        expect(
          readFileSync(path.join(host.appPath, 'Contents', 'Info.plist'), 'utf8'),
        ).toContain('dev.lowpolymodler.desktop')
        adapter = createDefaultHadalAdapter({
          wdioTestBuild: WDIO_TEST_BUILD,
          scratchRoot,
          isolatedHost: host,
        })
        const capabilities = await adapter.capabilities({ scenario: SCENARIO })
        expect(capabilities).toMatchObject({
          ok: true,
          supported: true,
          isolatedHost: true,
          markerVerified: true,
        })
        const opened = await openHadalDisposableCopy({
          adapter,
          copyPath: copy.copyPath,
          helperPath: host.helperPath,
          scenario: SCENARIO,
          appPath: host.appPath,
          runId: 'R-r1',
        })
        expect(opened.freshSummary).toMatchObject({
          revision: 0,
          generation: 'project#1.0.0.0',
        })
        expect(opened.freshSummary.totals).toMatchObject({
          partCount: 0,
          groupCount: 0,
          clipCount: 0,
        })
        expect(opened.summary).toMatchObject({
          revision: 1,
          projectName: 'Untitled project',
          generation: 'project#1.1.1.1',
        })
        expect(opened.summary.totals).toMatchObject({
          partCount: 240,
          groupCount: 20,
          clipCount: 1,
        })
        expect(opened.summary.generation).not.toBe(opened.freshSummary.generation)
        expect(opened.transition).toMatchObject({
          outcome: 'opened',
          freshRevision: 0,
          loadedRevision: 1,
          savedRevision: 1,
          dirty: false,
          projectReplacedReacquired: true,
          copyBasename: SCENARIO.source.archiveName,
          copySha256: SCENARIO.source.sha256,
        })
        expect(
          opened.setupEvents.every((event) => event.phase === 'harness-setup'),
        ).toBe(true)
        expect(
          opened.setupEvents.some(
            (event) => event.tool === 'open_project' && event.errorCode === 'project-replaced',
          ),
        ).toBe(true)
        expect(opened.setupEvents.some((event) => event.tool === 'inspect_scene')).toBe(true)
        expect(JSON.stringify(opened.setupEvents)).not.toMatch(
          /\/(Users|home|private|tmp|var)\//,
        )
        expect(processesMatching(host.binaryPath).length).toBeGreaterThan(0)
        await adapter.closeHost()
        expect(await waitForNoProcess(host.binaryPath)).toEqual([])
        expect(existsSync(host.hostRoot)).toBe(false)
        expect(existsSync(path.join(scratchRoot, 'runs', 'R-r1', 'isolated'))).toBe(false)
        expect(shortSocketDirs()).toEqual(socketsBefore)
        expect(snapshotPathState(userPaths)).toEqual(userBefore)
        expect(sha256Buffer(readFileSync(SOURCE_ARCHIVE))).toBe(sourceBefore)
        expect(sha256Buffer(readFileSync(copy.copyPath))).toBe(copyBefore)
        discardHadalDisposableCopy({
          copyDir: copy.copyDir,
          sourcePath: copy.sourcePath,
          expectedSha256: copy.expectedSha256,
          scratchRoot,
        })
        expect(existsSync(copy.copyDir)).toBe(false)
        expect(sha256Buffer(readFileSync(SOURCE_ARCHIVE))).toBe(sourceBefore)
      } finally {
        try {
          await adapter?.closeHost?.()
        } catch {
          // Ignore cleanup failure in test teardown.
        }
        rmSync(workspace, { recursive: true, force: true })
      }
    },
  )
})
